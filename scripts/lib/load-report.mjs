import fs from 'node:fs/promises';
import path from 'node:path';
import { loadTraces, loadIssueTable } from './load-trace.mjs';
import { publishLatestReport, writeReportSheets } from './run-index.mjs';

function summarizeStep(def, phase, performanceAcceptance) {
    const rounds = phase.rounds;
    const samples = rounds.flatMap((r) => r.steps.filter((s) => s.index === def.index));
    const successful = samples.filter(s => s.ok);
    const navigation = samples.some(s => Object.hasOwn(s, 'responseMs'));
    const times = successful
        .map(s => navigation ? s.responseMs : s.durationMs)
        .filter(Number.isFinite)
        .sort((a, b) => a - b);
    const average = times.length ? times.reduce((sum, t) => sum + t, 0) / times.length : null;
    const limit = def.slaSeconds * 1000;
    const aboveTarget = times.filter(t => t > limit).length;
    const inWindow = samples.filter(
        (sample) => sample.ok && sample.at <= phase.startedAt + phase.measurementMs,
    ).length;
    const perHour = phase.measurementMs ? (inWindow * 3600000) / phase.measurementMs : 0;
    return {
        ...def,
        perHour,
        tps: perHour / 3600,
        inWindow,
        success: successful.length,
        failures: samples.length - successful.length,
        navigation,
        measured: times.length,
        missing: successful.length - times.length,
        totalAverageMs: successful.length ? successful.reduce((sum, s) => sum + s.durationMs, 0) / successful.length : null,
        averageMs: average,
        p95Ms: times[Math.ceil(times.length * 0.95) - 1] ?? null,
        maxMs: times.at(-1) ?? null,
        aboveTarget,
        status: !successful.length ? '无有效样本' : aboveTarget ? (performanceAcceptance ? '未达标' : '耗时警告') :
            times.length < successful.length ? (times.length ? '部分未测得页面显示时间' : '未测得页面显示时间') : '通过',
    };
}

export function summarizeLoad(result) {
    return result.phases.map((p) => {
        const success = p.rounds.filter((r) => r.ok);
        const completed = success.filter((r) => r.endMs <= p.measurementMs).length;
        const hours = p.measurementMs / 3600000;
        const perHour = hours ? completed / hours : 0;
        const steps = result.steps.map((def) => summarizeStep(def, p, result.performanceAcceptance));
        const events = p.rounds
            .flatMap((r) => [
                [r.startMs, 1],
                [r.endMs, -1],
            ])
            .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        let active = 0,
            peakActive = 0;
        const timeline = events.map(([ms, change]) => {
            active += change;
            peakActive = Math.max(peakActive, active);
            return { ms, active };
        });
        const peakOnline = p.online.reduce((peak, e) => Math.max(peak, e.count), 0);
        const volumeOk = p.target.rounds
            ? completed >= p.target.rounds
            : perHour + 1e-8 >= p.target.perHour;
        const ok =
            !p.cancelled &&
            volumeOk &&
            (Boolean(p.target.rounds) || peakOnline >= result.concurrency) &&
            p.rounds.length > 0 &&
            success.length === p.rounds.length &&
            steps.length > 0 &&
            steps.every(s => s.success > 0 && !s.failures && (!result.performanceAcceptance || (!s.aboveTarget && !s.missing)));
        return {
            name: p.name,
            startedAt: p.startedAt,
            measurementMs: p.measurementMs,
            target: p.target,
            targetConcurrency: result.concurrency,
            peakOnline,
            peakActive,
            attempts: p.rounds.length,
            successful: success.length,
            failed: p.rounds.length - success.length,
            completedInWindow: completed,
            late: success.length - completed,
            perHour,
            tps: perHour / 3600,
            volumeOk,
            ok,
            steps,
            timeline,
            status: p.cancelled ? '已取消' : ok ? '通过' : '未通过',
        };
    });
}

const number = (value, digits = 2) => (value == null ? null : Number(value.toFixed(digits)));
function accountReport(result) {
    const rounds = result.phases.flatMap(phase => phase.rounds);
    return {
        title: '按账号结果', statusColumn: '主用例执行结果', link: 8,
        header: ['账号', result.prerequisite ? (result.prerequisite.login ? '登录前置检查' : '前置用例结果') : '账号会话', '主用例执行结果',
            '主用例开始轮数', '主用例通过轮数', '调度轮数', '失败原因', '页面提示', '证据', ...(result.workbook ? ['工作簿进度', '退出登录'] : [])],
        rows: result.accounts.map(account => {
            const own = rounds.filter(round => round.account === account);
            const checked = own.filter(round => round.prerequisite);
            const verified = checked.filter(round => round.prerequisite.ok).length;
            const started = own.filter(round => round.businessStarted ?? (round.ok || round.steps.length > 0)).length;
            const passed = own.filter(round => round.ok).length;
            const failed = own.find(round => !round.ok);
            const captured = own.find(round => round.prerequisite?.evidence) ?? failed;
            const sessionStatus = own.find(r => r.authentication)?.authentication;
            const auth = { reused: '已复用', 'logged-in': '已登录', verified:'已验证' }[sessionStatus] || sessionStatus || '未验证';
            return [account, !result.prerequisite ? auth : !checked.length ? '未执行' : !verified ? '未通过' : verified === checked.length ? '通过' : '部分通过',
                !started ? '未执行' : passed === own.length ? '通过' : passed ? '部分通过' : '未通过',
                started, passed, own.length, failed?.reason, captured?.notice ?? captured?.prerequisite?.notice, captured?.evidence,
                ...(result.workbook ? [result.workbook.map((row, i) => {
                    const sample = own[0]?.cases?.[i];
                    return row.title + ' · ' + (!sample || sample.skipped ? '未执行' : sample.ok ? '通过' : '未通过');
                }).join(' / '), own.some(r => r.loggedOut) ? '已确认退出' : '未确认'] : [])];
        }),
    };
}

function reportTables(result, summary, traces) {
    const prefix = [result.role, result.title];
    const locations = new Map(traces.map(({round, problems}) => [round,
        problems.map(issue => [issue.caseLabel, issue.location, issue.stage].filter(Boolean).join(' · ')).join(' / ')]));
    const showSearchName = result.phases.some(phase => phase.rounds.some(round =>
        round.cases?.some(row => row.searchName)));
    return [
        {
            title: '业务负载',
            header: [
                '账号分组',
                '业务功能',
                '阶段',
                '开始时间',
                '测量秒数',
                '目标并发',
                '在线峰值',
                '执行中峰值',
                '目标轮数',
                '目标笔/小时',
                '尝试',
                '成功',
                '失败',
                '窗口内成功',
                '窗口后成功',
                '实测笔/小时',
                '实测 TPS',
                '吞吐或轮数达标',
                '结果',
            ],
            rows: summary.map((s) => [
                ...prefix,
                s.name,
                new Date(s.startedAt).toISOString(),
                number(s.measurementMs / 1000),
                result.concurrency,
                s.peakOnline,
                s.peakActive,
                s.target.rounds,
                s.target.perHour,
                s.attempts,
                s.successful,
                s.failed,
                s.completedInWindow,
                s.late,
                number(s.perHour),
                number(s.tps, 4),
                s.volumeOk ? '是' : '否',
                s.status,
            ]),
        },
        {
            title: '步骤响应',
            header: [
                '账号分组',
                '业务功能',
                '阶段',
                '步骤',
                '名称',
                '响应目标（秒）',
                '思考（秒）',
                '有效样本',
                '失败样本',
                '窗口内成功',
                '实测步骤/小时',
                '实测步骤/秒',
                '平均（秒）',
                'P95（秒）',
                '最慢（秒）',
                '超过目标次数',
                '超过目标占比（%）',
                '结果',
                '计时口径',
                '计时样本',
                '未测得次数',
                '平均步骤总耗时（秒）',
            ],
            rows: summary.flatMap((s) =>
                s.steps.map((step) => [
                    ...prefix,
                    s.name,
                    step.index,
                    step.name,
                    step.slaSeconds,
                    step.thinkSeconds,
                    step.success,
                    step.failures,
                    step.inWindow,
                    number(step.perHour),
                    number(step.tps, 4),
                    ...[step.averageMs, step.p95Ms, step.maxMs].map((ms) =>
                        ms == null ? null : number(ms / 1000, 3),
                    ),
                    step.aboveTarget,
                    (step.measured ?? step.success) ? number(100 * step.aboveTarget / (step.measured ?? step.success)) : null,
                    step.status,
                    step.navigation ? '目标内容可见' : '步骤总耗时',
                    step.measured ?? step.success,
                    step.missing ?? 0,
                    step.success ? number((step.totalAverageMs ?? step.averageMs) / 1000, 3) : null,
                ]),
            ),
        },
        ...(result.prerequisite || result.workbook || result.loginCase ? [accountReport(result)] : []),
        ...(result.workbook ? [{
            title: '逐条用例结果', link: 6,
            header: ['账号', '用例编号', '用例名称', '结果', '原因', '页面提示', '证据', ...(showSearchName ? ['本次搜索名称'] : [])],
            rows: result.phases.flatMap(phase => phase.rounds.flatMap(round =>
                result.workbook.map((item, index) => {
                    const row = round.cases?.[index];
                    return [round.account, item.id, item.title, !row || row.skipped ? '未执行' : row.ok ? '通过' : '未通过',
                        row?.reason ?? (row && !row.ok ? round.reason : undefined), row?.notice, row?.evidence,
                        ...(showSearchName ? [row?.searchName] : [])];
                }))),
        }] : []),
        {
            title: '执行明细', link: result.prerequisite ? 14 : 8,
            header: [
                '阶段',
                '轮次',
                '账号',
                '开始偏移（秒）',
                '结束偏移（秒）',
                '结果',
                ...(result.prerequisite ? ['前置用例', '前置耗时（秒）', '前置结果'] : []),
                ...(result.prerequisite ? ['前置检查等待（秒）', '失败页面', '页面提示'] : []),
                '问题位置',
                '原因',
                '证据',
            ],
            rows: result.phases.flatMap((p) =>
                p.rounds.map((r) => [
                    p.name,
                    r.number,
                    r.account,
                    number(r.startMs / 1000),
                    number(r.endMs / 1000),
                    r.ok ? '通过' : '失败',
                    ...(result.prerequisite ? [result.prerequisite.title, r.prerequisite && number(r.prerequisite.durationMs / 1000),
                        r.prerequisite ? (r.prerequisite.ok ? '通过' : '失败') : '本轮未执行'] : []),
                    ...(result.prerequisite ? [result.prerequisite.waitSeconds, r.pageUrl ?? r.prerequisite?.pageUrl, [r.notice ?? r.prerequisite?.notice, r.screenshotError ?? r.prerequisite?.screenshotError].filter(Boolean).join(' · ')] : []),
                    locations.get(r) || undefined,
                    r.reason,
                    r.evidence,
                ]),
            ),
        },
    ];
}

const escape = (s) =>
    String(s ?? '—').replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
function htmlTable(table) {
    return (
        '<section><h2>' +
        escape(table.title) +
        '</h2><div class="scroll"><table><thead><tr>' +
        table.header.map((h) => '<th>' + escape(h) + '</th>').join('') +
        '</tr></thead><tbody>' +
        table.rows
            .map(
                (row) =>
                    '<tr>' +
                    row
                        .map((v, i) => {
                            const link =
                                table.header[i] === '证据' &&
                                typeof v === 'string' &&
                                /^samples[\\/]/.test(v) &&
                                !v.includes('..');
                            return (
                                '<td>' +
                                (link
                                    ? '<a href="' + escape(v.replaceAll('\\', '/')) + '">截图</a>'
                                    : escape(v)) +
                                '</td>'
                            );
                        })
                        .join('') +
                    '</tr>',
            )
            .join('') +
        '</tbody></table></div></section>'
    );
}

function concurrencyChart(phase, stats) {
    const width = 720,
        height = 80,
        max = Math.max(1, stats.peakActive, stats.peakOnline);
    const x = (ms) => Math.min(width, Math.max(0, (width * ms) / phase.elapsedMs)).toFixed(1);
    const y = (n) => (height - 6 - ((height - 12) * n) / max).toFixed(1);
    const line = (events) =>
        'M0 ' + y(0) + events.map(([ms, n]) => ' H' + x(ms) + ' V' + y(n)).join('') + ' H' + width;
    return (
        '<figure><figcaption>' +
        escape(phase.name) +
        ' · 在线账号（蓝）与执行中轮次（绿），横轴 0 至 ' +
        number(phase.elapsedMs / 1000) +
        ' 秒，纵轴 0 至 ' +
        max +
        '</figcaption><svg role="img" aria-label="并发变化" viewBox="0 0 720 80"><path d="' +
        line(phase.online.map((e) => [e.at - phase.startedAt, e.count])) +
        '" stroke="#2563aa"/><path d="' +
        line(stats.timeline.map((e) => [e.ms, e.active])) +
        '" stroke="#087753"/></svg></figure>'
    );
}

export async function writeLoadReport(out, result, python) {
    const summary = summarizeLoad(result);
    const passed = !result.cancelled && summary.length > 0 && summary.every((s) => s.ok);
    const verdict = result.cancelled ? '已取消' : passed ? '通过' : '未通过';
    await fs.writeFile(
        path.join(out, 'results.json'),
        JSON.stringify({ ...result, summary, verdict }),
        { mode: 0o600 },
    );
    await writeLoadViews(out, result, summary, verdict, python);
    publishLatestReport(out, process.cwd(), {
        verdict,
        total: summary.length,
        passed: summary.filter((s) => s.ok).length,
        failed: summary.filter((s) => !s.ok).length,
    });
    return passed;
}

const cardStyles = `
body{max-width:1200px;margin:clamp(16px,3vw,48px) auto;padding:0 clamp(12px,2vw,28px);background:#f8fafc}
h1{margin-bottom:0}.context{color:#475569;margin-top:4px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:12px}
.tile{background:white;border:1px solid #d3dce4;border-radius:12px;padding:16px;min-width:0;overflow-wrap:anywhere}
.tile h3,.tile p{margin:0}.tile p{margin-top:6px}.tile strong{display:block;font-size:24px}
.tile h3{font-size:16px}.login-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.badge{border-radius:5px;padding:2px 7px;font-size:13px;font-weight:600;white-space:nowrap}
.good{color:#116446;background:#e9f6ee}.bad{color:#962e24;background:#fff0ed}.muted{color:#495766;background:#edf1f5}
.warn{color:#805214}.tile .badge{align-self:flex-start}.tile details{margin-top:8px}.tile summary{cursor:pointer}
`;

function summaryCards(result, summary, verdict, loginAccounts) {
    const attempts = summary.reduce((sum, phase) => sum + phase.attempts, 0);
    const successful = summary.reduce((sum, phase) => sum + phase.successful, 0);
    const slow = summary.flatMap(phase => phase.steps).reduce((sum, step) => sum + step.aboveTarget, 0);
    const metrics = [
        ['本次结果', verdict, result.performanceAcceptance ? '性能验收已开启' : '耗时超标仅提醒'],
        result.loginCase
            ? ['登录成功账号', [...loginAccounts.values()].filter(rounds => rounds.length && rounds.every(r => r.ok)).length + ' / ' + loginAccounts.size, '所选账号']
            : ['执行成功轮数', successful + ' / ' + attempts, '实际执行轮数'],
        [result.performanceAcceptance ? '耗时超标' : '耗时警告', slow + ' 次', '按每次步骤的响应目标统计'],
        ['实际峰值并发', Math.max(0, ...summary.map(p => p.peakActive)), '配置并发数 ' + result.concurrency],
    ];
    return '<section class="cards" aria-label="执行结果">' + metrics.map(([label, value, detail]) =>
        '<article class="tile"><small>' + escape(label) + '</small><strong>' + escape(value) +
        '</strong><small>' + escape(detail) + '</small></article>').join('') + '</section>';
}

function loginAccountCards(accounts, result) {
    const target = result.steps[0]?.slaSeconds ?? result.slaSeconds;
    return '<h2>按账号查看登录结果</h2><section class="cards">' + [...accounts].map(([account, rounds]) => {
        const passed = rounds.filter(r => r.ok).length;
        const status = !rounds.length ? '未执行' : passed === rounds.length ? '登录成功' : passed ? '部分成功' : '登录失败';
        const tone = !rounds.length ? 'muted' : passed === rounds.length ? 'good' : 'bad';
        const details = rounds.map(r => {
            const step = r.steps[0];
            const limit = step?.slaSeconds ?? target;
            const duration = Number.isFinite(step?.durationMs) ? number(step.durationMs / 1000) + ' 秒' : '';
            const slow = step?.ok && step.durationMs > limit * 1000;
            return '<p>' + escape([rounds.length > 1 && ('第 ' + r.number + ' 轮'), r.authentication, duration].filter(Boolean).join(' · ')) +
                '</p>' + (slow ? '<p class="warn">' + (result.performanceAcceptance ? '性能未达标' : '耗时警告') + ' · 超过 ' + escape(limit) + ' 秒</p>' : '') +
                (!r.ok ? '<p class="problem">' + escape([r.reason, r.notice ?? r.prerequisite?.notice].filter(Boolean).join(' · ') || '登录未完成') +
                    evidenceLink(r.evidence ?? r.prerequisite?.evidence) + '</p>' : '');
        }).join('');
        return '<article class="tile"><div class="login-heading"><h3>' + escape(account) +
            '</h3><span class="badge ' + tone + '">' + status + '</span></div>' +
            (rounds.length > 1 ? '<details><summary>' + passed + '/' + rounds.length + ' 轮成功</summary>' + details + '</details>' : details) + '</article>';
    }).join('') + '</section>';
}

export async function writeLoadViews(out, result, summary, verdict, python) {
    const traces = loadTraces(result);
    const tables = reportTables(result, summary, traces);
    await writeReportSheets(out, [loadIssueTable(traces), ...tables], python);
    const charts = result.phases.map((p, i) => concurrencyChart(p, summary[i])).join('');
    const loginAccounts = new Map();
    if (result.loginCase) {
        for (const account of result.accounts) loginAccounts.set(account, []);
        for (const {round} of traces) loginAccounts.get(round.account)?.push(round);
    }
    const html =
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>并发压测报告</title><style>body{font:15px/1.5 system-ui;margin:clamp(16px,3vw,48px);color:#192b3a}h1{font-size:28px}h2{font-size:19px;margin-top:2em}.scroll{overflow:auto}table{border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{text-align:left;border-bottom:1px solid #cad4de;padding:8px 12px;white-space:nowrap}th{background:#eef3f7}a{color:#145d99}svg{width:min(100%,720px);display:block;background:#f2f6f8}svg path{fill:none;stroke-width:2}figure{margin:20px 0}.issue,.account{border:1px solid #cbd5df;border-radius:8px;padding:12px 16px;margin:8px 0}.issue{border-left:4px solid #b66b12}.issue p,.account p{margin:.35em 0}.account summary,.metrics summary{cursor:pointer;font-weight:600}.account:has(:target){outline:2px solid #4979ae}.account td,.account th{white-space:normal;overflow-wrap:anywhere}.account td:first-child{min-width:6em}.account ol{padding-left:1.3em}.problem{color:#903d14}summary:focus-visible,a:focus-visible{outline:2px solid #245693}.metrics{margin:1.5em 0}small{color:#475569}' + cardStyles + '</style><h1>' +
        escape(result.title) +
        ' · ' +
        verdict +
        '</h1><p class="context">' +
        escape(result.role) +
        ' · ' +
        result.accounts.length +
        ' 个已选账号 · ' +
        result.concurrency +
        ' 个并发名额</p>' +
        summaryCards(result, summary, verdict, loginAccounts) +
        (result.loginCase ? loginAccountCards(loginAccounts, result) : '') +
        diagnosisHtml(result, traces, summary) +
        '<p><a href="results.xlsx">下载 Excel 报告</a> · <a href="results.json">原始数据</a></p>' +
        '<details class="metrics"><summary>性能指标与执行明细</summary>' +
        htmlTable(tables[0]) + charts + tables.slice(1).map(htmlTable).join('') + '</details>' +
        '</html>';
    await fs.writeFile(path.join(out, 'index.html'), html);
}

function evidenceLink(file) {
    return typeof file === 'string' && /^samples[\\/]/.test(file) && !file.includes('..')
        ? ' · <a href="' + escape(file.replaceAll('\\', '/')) + '">查看截图</a>' : '';
}

function diagnosisHtml(result, traces, summary) {
    const groups = new Map();
    for (const trace of traces) {
        for (const issue of trace.problems) {
            const key = JSON.stringify([issue.caseLabel, issue.location, issue.stage, issue.check, issue.reason]);
            if (!groups.has(key)) groups.set(key, {issue, accounts:new Map()});
            groups.get(key).accounts.set(trace.round.account, trace.anchor);
        }
    }
    const issues = [...groups.values()].map(({issue, accounts}) => {
        const who = [...accounts].map(([account, anchor]) => result.workbook
            ? '<a href="#' + anchor + '">' + escape(account) + '</a>' : escape(account));
        return '<article class="issue"><strong>' + escape([issue.caseLabel, issue.location, issue.stage].filter(Boolean).join(' · ')) +
            '</strong><p>' + escape([issue.check, issue.reason].filter(Boolean).join('：')) + evidenceLink(issue.evidence) +
            '</p><small>' + accounts.size + ' 个账号 · ' + who.join('、') + '</small></article>';
    });
    const overview = [];
    const warnings = traces.flatMap(trace => trace.warnings.map(warning => {
        const account = result.workbook ? '<a href="#' + trace.anchor + '">' + escape(trace.round.account) + '</a>' : escape(trace.round.account);
        return '<li>' + account + ' · ' + escape([trace.phase, '第 ' + trace.round.number + ' 轮', warning.caseLabel, warning.location, warning.reason].join(' · ')) + '</li>';
    }));
    if (result.prerequisite?.login) {
        const checked = traces.filter(t => t.round.prerequisite);
        const passed = new Set(checked.filter(t => t.round.prerequisite.ok).map(t => t.round.account));
        overview.push('登录前置通过 ' + passed.size + '/' + result.accounts.length + ' 个账号');
    }
    const attempted = traces.flatMap(t => t.round.steps);
    overview.push('操作成功 ' + attempted.filter(s => s.ok).length + '/' + attempted.length + ' 次');
    if (result.workbook) overview.push('整份用例通过 ' + traces.filter(t => t.round.ok).length + '/' + traces.length + ' 轮');
    if (traces.some(t => t.round.loggedOut)) overview.push('确认退出 ' +
        new Set(traces.filter(t => t.round.loggedOut).map(t => t.round.account)).size + ' 个账号');
    const perf = summary.flatMap(phase => phase.steps.filter(step => step.aboveTarget > 0)
        .map(step => '<li>' + escape(phase.name) + ' · 第 ' + step.index + ' 步 ' + escape(step.name) +
            '，' + step.aboveTarget + '/' + (step.measured ?? step.success) + ' 次超标，平均 ' + number(step.averageMs / 1000) + ' 秒，目标 ' + escape(step.slaSeconds) + ' 秒。</li>'));
    const unmeasured = summary.flatMap(phase => phase.steps.filter(step => step.missing > 0)
        .map(step => '<li>' + escape(phase.name) + ' · 第 ' + step.index + ' 步 ' + escape(step.name) +
            '，' + step.missing + '/' + step.success + ' 次成功操作未测得页面显示时间。</li>'));
    const timelines = result.workbook ? '<h2>按账号查看回放</h2>' + traces.map(t => {
        const round = t.round;
        const heading = [round.account, ...(result.phases.length > 1 ? [t.phase] : []), '第 ' + round.number + ' 轮',
            ...(round.prerequisite ? [(result.prerequisite?.login ? '登录' : '前置') + (round.prerequisite.ok ? '通过' : '未通过')] : []),
            t.rows.filter(r => r.status === '通过').length + '/' + t.rows.length + ' 条用例通过',
            ...(t.warnings.length ? [t.warnings.length + ' 条脚本警告'] : []),
            ...(round.loggedOut ? ['已退出登录'] : [])];
        const cases = t.rows.map(({item, sample, steps, status, issues}) => {
            const actions = steps.map(({def, run}) => '<li>第 ' + def.index + ' 步 · ' + escape(run?.name || def.name) +
                ' · ' + (run ? (run.ok ? '操作成功' : '操作失败') +
                (Object.hasOwn(run, 'responseMs') ? ' · ' + (run.responseMs == null ? '未测得页面显示时间' :
                    '目标内容可见 ' + number(run.responseMs / 1000, 3) + ' 秒') : '') +
                ' · 步骤总耗时 ' + number(run.durationMs / 1000, 3) + ' 秒' : '无执行记录') + '</li>');
            return '<tr><td>' + escape(item.id) + '<br>' + escape(status) + '</td><td><strong>' + escape(item.label) +
                '</strong>' + (sample?.searchName ? '<p>搜索名称 · ' + escape(sample.searchName) + '</p>' : '') +
                (actions.length ? '<ul>' + actions.join('') + '</ul>' : '') +
                (sample?.warnings || []).map(w => '<p>脚本警告 · ' +
                    (w.step ? '第 ' + w.step + ' 步 · ' : '') + escape(w.message) + '</p>').join('') +
                issues.map(i => '<p class="problem">' + escape([i.location, i.stage, i.check, i.reason].filter(Boolean).join(' · ')) +
                    evidenceLink(i.evidence) + '</p>').join('') +
                (sample?.network?.length ? '<details><summary>接口记录</summary><ul>' + sample.network.map(event =>
                    '<li>' + (event.step ? '第 ' + event.step + ' 步 · ' : '') + escape(event.message) + '</li>').join('') + '</ul></details>' : '') +
                (sample?.skipped ? '<p>' + escape(sample.reason) + '</p>' : '') + '</td></tr>';
        });
        return '<details class="account"><summary>' + escape(heading.join(' · ')) +
            '</summary><table id="' + t.anchor + '"><tbody>' + cases.join('') + '</tbody></table></details>';
    }).join('') : '';
    return (result.loginCase ? '' : '<h2>执行结果</h2><p>' + escape(overview.join(' · ')) + '</p>') +
        (issues.length ? '<h2>哪里未通过</h2>' + issues.join('') : '') +
        (warnings.length ? '<h2>脚本警告</h2><ul>' + warnings.join('') + '</ul>' : '') +
        (perf.length ? '<h2>' + (result.performanceAcceptance ? '性能验收未达标' : '响应时间警告') + '</h2><ul>' + perf.join('') + '</ul>' : '') +
        (unmeasured.length ? '<h2>未测得页面显示时间</h2><ul>' + unmeasured.join('') + '</ul>' : '') + timelines;
}
