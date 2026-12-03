import { setTimeout as delay } from 'node:timers/promises';

function number(value, label, { integer = false, zero = false } = {}) {
    if (
        !Number.isFinite(value) ||
        (zero ? value < 0 : value <= 0) ||
        (integer && !Number.isSafeInteger(value))
    ) {
        throw Error(label + ' 数值无效');
    }
    return value;
}

export function validateLoadPlan(plan) {
    if (
        !plan ||
        !Array.isArray(plan.accounts) ||
        !plan.accounts.length ||
        plan.accounts.some((user) => typeof user !== 'string' || !user.trim()) ||
        new Set(plan.accounts).size !== plan.accounts.length
    )
        throw Error('请选择互不重复的账号');
    for (const key of ['url', 'excel', 'case', 'role']) {
        if (typeof plan[key] !== 'string' || !plan[key].trim()) throw Error('缺少 ' + key);
    }
    for (const value of Object.values(plan.passwordEnv ?? {})) {
        if (!/^FALCON_LOAD_PASSWORD_[A-Z0-9_]+$/.test(value))
            throw Error('密码变量名需要使用 FALCON_LOAD_PASSWORD_ 前缀');
    }
    const url = new URL(plan.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw Error('测试地址无效');
    if (plan.prerequisite !== undefined) {
        const setup = plan.prerequisite;
        if (!setup || plan.passwordReplay || typeof setup.excel !== 'string' || !setup.excel.trim() ||
            typeof setup.case !== 'string' || !setup.case.trim() ||
            !['account', 'round'].includes(setup.frequency ?? 'account') ||
            (setup.excel === plan.excel && setup.case === plan.case))
            throw Error('前置用例或执行频率无效');
        if (setup.waitSeconds !== undefined)
            number(setup.waitSeconds, '前置检查等待时间（秒）', { integer: true });
        const target = new URL(setup.url ?? plan.url);
        if (target.origin !== url.origin || target.username || target.password) throw Error('前置用例不属于当前站点');
    }
    if (plan.pageTimeout !== undefined) number(plan.pageTimeout, '页面等待毫秒数', {integer:true});
    number(plan.concurrency, '并发数', { integer: true });
    if (plan.concurrency > plan.accounts.length) throw Error('并发数超过已选账号数');
    number(plan.slaSeconds, '响应时间目标');
    if (plan.performanceAcceptance !== undefined && typeof plan.performanceAcceptance !== 'boolean')
        throw Error('性能验收配置无效');
    if (!Array.isArray(plan.phases) || !plan.phases.length) throw Error('请配置执行阶段');
    for (const phase of plan.phases) {
        if (!phase.name?.trim()) throw Error('请填写阶段名称');
        if (phase.rounds !== undefined) {
            number(phase.rounds, '总轮数', { integer: true });
            if (phase.durationSeconds !== undefined || phase.perHour !== undefined)
                throw Error('同一阶段只能选择一种执行模式');
        } else {
            number(phase.durationSeconds, '阶段时长');
            number(phase.perHour, '目标笔/小时');
        }
    }
    if (plan.wholeWorkbook && (plan.passwordReplay || plan.phases.length !== 1 ||
        plan.phases[0].rounds !== plan.accounts.length ||
        plan.prerequisite?.excel === plan.excel))
        throw Error('整份工作簿需要每个账号执行一次，前置用例请选择其他工作簿');
    for (const [key, rule] of Object.entries(plan.steps ?? {})) {
        if (!/^[1-9]\d*$/.test(key) || !rule || typeof rule !== 'object')
            throw Error('步骤序号无效');
        if (rule.thinkSeconds != null) number(rule.thinkSeconds, '思考时间', { zero: true });
        if (rule.slaSeconds != null) number(rule.slaSeconds, '步骤响应目标');
        for (const field of ['name', 'readySelector'])
            if (rule[field] != null && typeof rule[field] !== 'string') throw Error('步骤配置无效');
    }
    if (plan.passwordReplay !== undefined && (
        typeof plan.passwordReplay !== 'string' || !/^[0-9a-f]{64}$/.test(plan.passwordReplay) ||
        plan.allowWrite !== true || plan.phases.length !== 1 ||
        plan.phases[0].rounds !== plan.accounts.length || Object.keys(plan.steps ?? {}).length
    )) throw Error('改密回放需要允许写入，每个账号只执行一次。');
    return plan;
}

// Each lane owns one account at a time. Slots alternate across lanes and accounts.
// Missed pacing slots expire rather than generating a burst after a slow transaction.
export async function schedulePhase(plan, phase, execute, { signal, progress = () => {} } = {}) {
    const started = performance.now();
    const startedAt = Date.now();
    const windowMs = phase.durationSeconds * 1000;
    const period = 3600000 / phase.perHour;
    const count = phase.rounds ?? Math.ceil(windowMs / period);
    const rounds = [];
    let active = 0;
    const lanes = Array.from({ length: Math.min(count, plan.concurrency) }, async (_, lane) => {
        const accounts = plan.accounts.filter((_, i) => i % plan.concurrency === lane);
        let used = 0;
        for (let i = lane; i < count; i += plan.concurrency) {
            if (signal?.aborted) break;
            if (!phase.rounds) {
                const due = i * period;
                const elapsed = performance.now() - started;
                if (elapsed >= windowMs) break;
                if (elapsed >= due + period * plan.concurrency) continue;
                if (due > elapsed) await delay(due - elapsed, undefined, { signal });
                if (performance.now() - started >= windowMs) break;
            }
            const account = accounts[used++ % accounts.length];
            const round = {
                number: i + 1,
                account,
                startMs: performance.now() - started,
                steps: [],
            };
            rounds.push(round);
            active++;
            try {
                progress({ phase: phase.name, round: i + 1, active, count });
                Object.assign(round, await execute(account, round, lane));
            } catch (error) {
                round.ok = false;
                round.reason = error.message;
            } finally {
                round.endMs = performance.now() - started;
                active--;
            }
        }
    });
    const settled = await Promise.allSettled(lanes);
    for (const result of settled)
        if (result.status === 'rejected' && !signal?.aborted) throw result.reason;
    if (!phase.rounds && !signal?.aborted) {
        await delay(Math.max(0, windowMs - (performance.now() - started)), undefined, {
            signal,
        }).catch((error) => {
            if (!signal?.aborted) throw error;
        });
    }
    const elapsedMs = performance.now() - started;
    return {
        name: phase.name,
        target: phase,
        startedAt,
        elapsedMs,
        measurementMs: phase.rounds || signal?.aborted ? elapsedMs : windowMs,
        cancelled: Boolean(signal?.aborted),
        rounds: rounds.sort((a, b) => a.number - b.number),
    };
}
