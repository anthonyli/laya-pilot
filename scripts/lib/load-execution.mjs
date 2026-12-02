import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { authRoot, codeRoot, dataRoot, venvPython } from './entry.mjs';
import { projectRunsDirectory, uniqueRunDirectory, logFile } from './run-layout.mjs';
import { loadLocalEnvironment, resolveModuleRoutes } from './project-config.mjs';
import { Laya } from './model.mjs';
import { Engine } from './engine.mjs';
import { Workflow, readReplayFile, workbookCommand } from './workflow.mjs';
import { enforceReplayPolicy } from './workflow-policy.mjs';
import {
    restoreRecordedCase,
    restoreNavigationDestinations,
    legacyLoginSetup,
    assessNavigationHealth,
} from './recording-cases.mjs';
import { BrowserDiagnostics, safeText } from './diagnostics.mjs';
import { ensureAuthentication, loadAuthState, restoreSessionStorage } from './auth-state.mjs';
import { findRecordingAuth } from './recording-auth.mjs';
import { loadLoginCredentials } from './credentials.mjs';
import { schedulePhase, validateLoadPlan } from './load-plan.mjs';
import { replayPasswordAccounts, requestReplayPassword, selectedPasswordRecording } from './recorded-password-accounts.mjs';
import { applyReplayInputs } from './recorded-replay-inputs.mjs';
import { writeLoadReport } from './load-report.mjs';
import { describe, lines, parseData } from './language.mjs';

async function readCase(plan, config, model) {
    const file = path.resolve(plan.excel);
    const { format } = await workbookCommand(config, 'detect', { path: file });
    let cases;
    if (format === 'structured') {
        const input = await readReplayFile({ ...config, caseFile: file });
        if (new URL(input.moduleUrl).pathname !== new URL(plan.url).pathname)
            throw Error('测试地址与用例模块路径不一致');
        cases = input.cases;
    } else {
        const input = await model.request({ action: 'read_excel', path: file });
        cases = restoreNavigationDestinations(
            applyReplayInputs(input.cases, plan.replayInputs).map((c) => restoreRecordedCase(c, plan.url)),
            plan.url,
        );
    }
    const matches = cases.filter((c) => c.key === plan.case || c.id === plan.case);
    if (matches.length !== 1) throw Error('请选择工作簿中唯一的一条用例（编号或 sheet:row）');
    const item = matches[0];
    let login = false;
    if (format === 'structured') enforceReplayPolicy({ cases: [item] }, config);
    else {
        if (lines(item.steps).some((step) => describe(step).verb === 'manualPassword'))
            throw Error('此用例含手动密码输入，请在可见窗口回放。');
        const scene = parseData(item.data).recordedScene;
        const legacy = legacyLoginSetup(item);
        if (legacy && !legacy.setupOnly) throw Error('请把登录与业务操作拆成独立用例后再并发执行');
        login = scene?.kind === 'login' || Boolean(legacy?.setupOnly);
    }
    const length = login
        ? 1
        : format === 'structured'
          ? item.steps.length
          : lines(item.steps).length;
    if (Object.keys(plan.steps ?? {}).some((key) => Number(key) > length))
        throw Error('配置的步骤序号超过用例步骤数');
    return { item, format, login };
}

function stepTiming(plan, round, signal) {
    return {
        async ready(page, index) {
            const selector = plan.steps?.[index]?.readySelector;
            if (selector) await page.locator(selector).waitFor({ state: 'visible' });
        },
        async record(index, label, durationMs, ok) {
            const rule = plan.steps?.[index] || {};
            round.steps.push({
                index,
                name: rule.name || safeText(label),
                durationMs,
                ok,
                slaSeconds: rule.slaSeconds ?? plan.slaSeconds,
                thinkSeconds: rule.thinkSeconds || 0,
                at: Date.now(),
            });
            if (ok && rule.thinkSeconds)
                await delay(rule.thinkSeconds * 1000, undefined, { signal });
        },
    };
}

export async function runLoad(
    plan,
    out,
    signal,
    progress = (event) => console.log('LOAD ' + JSON.stringify(event)),
) {
    validateLoadPlan(plan);
    await fs.mkdir(out, { recursive: true });
    const config = {
        python: plan.python || process.env.LAYA_PYTHON || venvPython,
        url: plan.url,
        out,
        origins: [new URL(plan.url).origin],
        moduleRoutes: resolveModuleRoutes(plan.moduleRoutes, plan.url),
        credentialRoot: authRoot,
        readOnly: plan.allowWrite !== true,
        allowWrite: plan.allowWrite === true,
        randomText: plan.randomText === true,
        randomDropdown: plan.randomDropdown !== false,
        language: plan.language || 'auto',
        data: {},
        pageTimeout: 18000,
        assertTimeout: 5000,
        minProbability: 0.68,
        minMargin: 0.18,
        maxSteps: 200,
        delay: 0,
        confirmedDelay: 0,
        decisionStrategy: plan.decisionStrategy || 'off',
        signal,
    };
    const model = new Laya(
        config.python,
        path.join(codeRoot, 'scripts', 'worker.py'),
        process.env.LAYA_MODEL,
        logFile(out, 'decisions.ndjson'),
        {
            provider: process.env.LAYA_PROVIDER || 'api',
            decisionStrategy: config.decisionStrategy,
            base: process.env.LAYA_API_BASE,
            model: process.env.LAYA_API_MODEL,
            key: process.env.LAYA_API_KEY,
        },
    );
    const results = {
        schemaVersion: 1,
        role: plan.role,
        case: plan.case,
        accounts: plan.accounts,
        concurrency: plan.concurrency,
        slaSeconds: plan.slaSeconds,
        phases: [],
    };
    let browser;
    const stop = () => {
        void browser?.close().catch(() => {});
    };
    signal?.addEventListener('abort', stop, { once: true });
    try {
        if (plan.passwordReplay) {
            const workbook = await model.request({ action: 'read_excel', path: path.resolve(plan.excel) });
            const recording = selectedPasswordRecording(workbook, plan);
            const newPassword = await requestReplayPassword(signal);
            browser = await chromium.launch({ headless: false, channel: plan.browserChannel || undefined });
            signal?.throwIfAborted();
            return await replayPasswordAccounts({ browser, config, model, plan, ...recording, newPassword, signal, progress });
        }
        const { item, format, login } = await readCase(plan, config, model);
        results.title = item.title;
        const labels = login
            ? ['登录']
            : format === 'structured'
              ? item.steps.map((step) => step.target?.name || step.kind)
              : lines(item.steps);
        results.steps = labels.map((label, i) => ({
            index: i + 1,
            name: plan.steps?.[i + 1]?.name || safeText(label),
            slaSeconds: plan.steps?.[i + 1]?.slaSeconds ?? plan.slaSeconds,
            thinkSeconds: plan.steps?.[i + 1]?.thinkSeconds || 0,
        }));

        signal?.throwIfAborted();
        browser = await chromium.launch({
            headless: true,
            channel: plan.browserChannel || process.env.BROWSER_CHANNEL || undefined,
        });
        const sessions = new Map();
        let online = [];
        const trackOnline = () =>
            online.push({
                at: Date.now(),
                count: [...sessions.values()].filter((s) => s.verified).length,
            });

        async function connect(account, lane) {
            const previous = sessions.get(lane);
            if (!login && previous?.account === account) return previous;
            if (previous) {
                sessions.delete(lane);
                trackOnline();
                await previous.context.close();
            }
            const managed = login ? null : await findRecordingAuth(authRoot, plan.url, account);
            const settings = {
                ...config,
                user: account,
                url: managed?.info.landingUrl || plan.url,
                authAccount: account,
                authSessionStorage: true,
                authState: managed?.authState,
                authCheck: plan.authCheck || managed?.info.check || '',
                recordedLogin: managed?.info,
            };
            const saved = await loadAuthState(settings);
            const creds = await loadLoginCredentials(authRoot, plan.url, account);
            if (
                !saved &&
                !creds &&
                !(plan.passwordEnv?.[account] && process.env[plan.passwordEnv[account]])
            )
                throw Error('此账号缺少已保存的登录态或凭据');
            const context = await browser.newContext({
                storageState: saved?.storageState,
                viewport: { width: 1500, height: 980 },
            });
            try {
                const session = {
                    account,
                    context,
                    settings,
                    diagnostics: new BrowserDiagnostics(context, { checkBusinessResponses: true }),
                };
                session.authenticate = async (page) => {
                    await page.goto(managed?.info.landingUrl || creds?.loginUrl || plan.url, {
                        waitUntil: 'domcontentloaded',
                    });
                    const status = await ensureAuthentication(
                        page,
                        settings,
                        () => {
                            const password = process.env[plan.passwordEnv?.[account]];
                            if (!password) throw Error('此账号缺少登录凭据');
                            return password;
                        },
                        undefined,
                        Boolean(saved),
                    );
                    if (status === 'not-required') throw Error('未能验证该账号已登录');
                    session.verified = true;
                    trackOnline();
                };
                if (!login) {
                    const page = await context.newPage();
                    try {
                        await restoreSessionStorage(page, saved, settings);
                        await session.authenticate(page);
                        const origin = new URL(plan.url).origin;
                        const sessionStorage = await page.evaluate((expected) => {
                            if (location.origin !== expected) throw Error('登录后站点不匹配');
                            const entries = Object.fromEntries(
                                Object.entries(window.sessionStorage),
                            );
                            delete entries.__laya_auth_restored__;
                            return entries;
                        }, origin);
                        await restoreSessionStorage(context, { origin, sessionStorage }, settings);
                    } finally {
                        await page.close();
                    }
                }
                sessions.set(lane, session);
                trackOnline();
                return session;
            } catch (error) {
                await context.close().catch(() => {});
                throw error;
            }
        }
        for (const [phaseIndex, phase] of plan.phases.entries()) {
            if (signal?.aborted) break;
            const laneCount = Math.min(phase.rounds ?? Infinity, plan.concurrency);
            const failures = new Map();
            if (!login)
                await Promise.all(
                    plan.accounts.slice(0, laneCount).map(async (account, lane) => {
                        try {
                            await connect(account, lane);
                        } catch (error) {
                            failures.set(account, safeText(error.message));
                        }
                    }),
                );
            online = [];
            trackOnline();
            const phaseResult = await schedulePhase(
                plan,
                phase,
                async (account, round, lane) => {
                    if (failures.has(account)) throw Error(failures.get(account));
                    const session = await connect(account, lane);
                    const page = await session.context.newPage();
                    const timing = stepTiming(plan, round, signal);
                    const directory = path.join(
                        out,
                        'samples',
                        String(phaseIndex + 1),
                        String(round.number),
                    );
                    try {
                        if (login) {
                            const started = performance.now();
                            let ok = false;
                            try {
                                await session.authenticate(page);
                                await timing.ready(page, 1);
                                ok = true;
                            } finally {
                                await timing.record(1, '登录', performance.now() - started, ok);
                            }
                            return { ok: true };
                        }
                        const settings = {
                            ...config,
                            url: plan.url,
                            out: directory,
                            runId: randomUUID(),
                            loadTiming: timing,
                        };
                        await page.goto(plan.url, { waitUntil: 'domcontentloaded' });
                        if (await page.locator('input[type=password]:visible').count()) {
                            await session.authenticate(page);
                            await page.goto(plan.url, { waitUntil: 'domcontentloaded' });
                        }
                        let result;
                        if (format === 'structured') {
                            const workflow = new Workflow(
                                page,
                                model,
                                settings,
                                'execute',
                                session.diagnostics,
                            );
                            [result] = await workflow.replay({ cases: [item] });
                        } else {
                            const engine = new Engine(page, model, settings, session.diagnostics);
                            const scene = parseData(item.data).recordedScene;
                            result = await engine.runCase(
                                { ...item, url: scene?.url || item.url || plan.url },
                                { useRecordedStepCount: Boolean(scene?.kind) },
                            );
                            assessNavigationHealth(item, result);
                        }
                        return {
                            ok: result.status === '通过',
                            reason: result.status === '通过' ? '' : safeText(result.reason),
                            evidence:
                                result.screenshot ||
                                (result.evidence && typeof result.evidence === 'string')
                                    ? path.relative(
                                          out,
                                          path.join(
                                              directory,
                                              result.screenshot || result.evidence,
                                          ),
                                      )
                                    : undefined,
                        };
                    } catch (error) {
                        return { ok: false, reason: safeText(error.message) };
                    } finally {
                        await page.close().catch(() => {});
                    }
                },
                { signal, progress },
            );
            phaseResult.online = online;
            results.phases.push(phaseResult);
            await fs.writeFile(path.join(out, 'load-results.json'), JSON.stringify(results), {
                mode: 0o600,
            });
        }
        results.cancelled = Boolean(signal?.aborted);
        return results;
    } finally {
        signal?.removeEventListener('abort', stop);
        await browser?.close().catch(() => {});
        model.close();
    }
}

export async function runLoadCommand(args) {
    const { values } = parseArgs({
        args,
        options: { plan: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean' } },
    });
    if (values.help) {
        console.log('fa load-test --plan PLAN.json [--out DIRECTORY]');
        return 0;
    }
    if (!values.plan) throw Error('请使用 --plan 指定压测配置 JSON');
    await loadLocalEnvironment(dataRoot);
    const plan = JSON.parse(await fs.readFile(values.plan, 'utf8'));
    plan.excel = path.resolve(path.dirname(path.resolve(values.plan)), plan.excel);
    const out = path.resolve(values.out || uniqueRunDirectory(projectRunsDirectory()));
    const controller = new AbortController();
    const stop = () => controller.abort();
    const onMessage = (message) => {
        if (message?.type === 'cancel') stop();
    };
    if (process.send) process.on('message', onMessage);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
        const result = await runLoad(plan, out, controller.signal);
        if (result.kind === 'recorded-password-replay') return result.verdict === '通过' ? 0 : controller.signal.aborted ? 130 : 1;
        const passed = await writeLoadReport(
            out,
            result,
            plan.python || process.env.LAYA_PYTHON || venvPython,
        );
        console.log('压测报告 ' + path.join(out, 'index.html'));
        return result.cancelled ? 130 : passed ? 0 : 1;
    } finally {
        process.off('message', onMessage);
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
    }
}
