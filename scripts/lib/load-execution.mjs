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
import { readCases, executeCase } from './workbook-replay-case.mjs';
import { BrowserDiagnostics, eventLabel, informationalEmptyRead, safeText, safeUrl } from './diagnostics.mjs';
import { captureFailureScreenshot, ensureAuthentication, loadAuthState, restoreSessionStorage } from './auth-state.mjs';
import { authRoute, findRecordingAuth, recordedLandingProof, rememberRecordingAuth } from './recording-auth.mjs';
import { loginInterruption } from './login-result.mjs';
import { loadLoginCredentials } from './credentials.mjs';
import { schedulePhase, validateLoadPlan } from './load-plan.mjs';
import { replayPasswordAccounts, requestReplayPassword, selectedPasswordRecording } from './recorded-password-accounts.mjs';
import { writeLoadReport } from './load-report.mjs';
import { lines, parseData } from './language.mjs';

// Keep transient alerts from the current document, including messages that disappear
// before the success-marker wait expires. Never collect form values.
function observePrerequisiteNotices(origin) {
    if (location.origin !== origin || window.top !== window) return;
    const selector = '[role="alert"],.ant-message-notice-content,.ant-notification-notice-description,.ant-form-item-explain-error,.ant-form-explain,.ant-modal-title,[aria-live="assertive"]';
    const notes = new Set();
    const collect = () => {
        for (const el of document.querySelectorAll(selector)) {
            if (!el.getClientRects().length) continue;
            const text = el.innerText?.trim().slice(0, 300);
            if (text) notes.add(text);
            if (notes.size > 8) notes.delete(notes.values().next().value);
        }
    };
    new MutationObserver(collect).observe(document, {childList:true, subtree:true, characterData:true});
    window.__falconPrerequisiteNotices = () => { collect(); return [...notes]; };
}

async function failureEvidence(page, directory, out, filename) {
    const notes = await page.evaluate(() => window.__falconPrerequisiteNotices?.() ?? []).catch(() => []);
    const notice = notes.map(text => safeText(text, 300)).join(' · ') || '未捕获到页面提示';
    const pageUrl = safeUrl(page.url());
    const file = path.join(directory, filename);
    try {
        await fs.mkdir(directory, { recursive: true });
        if (await captureFailureScreenshot(page, file))
            return { notice, pageUrl, evidence: path.relative(out, file) };
    } catch { /* Preserve the original failure even if screenshot storage is unavailable. */ }
    return { notice, pageUrl, screenshotError: '未能保存失败截图' };
}

function stepTiming(plan, round, signal, offset = 0) {
    return {
        async ready(page, index) {
            const selector = plan.steps?.[offset + index]?.readySelector;
            if (selector) await page.locator(selector).waitFor({ state: 'visible' });
        },
        async record(index, label, durationMs, ok, responseMs) {
            index += offset;
            const rule = plan.steps?.[index] || {};
            round.steps.push({
                index,
                name: rule.name || safeText(label),
                durationMs,
                ...(responseMs !== undefined && {responseMs}),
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

// Rendering the landing page and publishing browser storage can finish after the
// login redirect. Only retry reading that state, never the form submission.
async function persistLoadLogin(root, context, page, login, config, check, verified) {
    const deadline = performance.now() + Math.min(config.pageTimeout, 8000);
    do {
        config.signal?.throwIfAborted();
        if (page.isClosed()) throw Error('保存登录会话时页面已关闭');
        const interruption = await page.evaluate(loginInterruption).catch(() => '');
        if (interruption) throw Error(interruption);
        try {
            if (await rememberRecordingAuth(root, context, page, login, check)) return true;
        } catch (error) {
            if (['ENOSPC', 'EACCES', 'EROFS', 'EPERM'].includes(error.code)) return false;
            if (!/execution context was destroyed|navigation|登录态保存期间站点已改变/i.test(error.message)) throw error;
        }
        if (verified) return false; // A previously verified snapshot is already available.
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        await delay(Math.min(200, remaining), undefined, { signal: config.signal });
    } while (true);
    if (new URL(page.url()).origin !== new URL(login.url).origin ||
        await page.locator('input[type=password]:visible').count())
        throw Error('登录后又返回了认证页面，会话未建立');
    return false;
}

// Every candidate belongs to the selected project, origin and account. Discard
// its entire browser context before trying a different snapshot or a fresh login.
async function openSavedLogin(browser, roots, account, entry, config) {
    const viewport = { width: 1500, height: 980 };
    for (const root of roots) {
        config.signal?.throwIfAborted();
        let context, keep = false;
        try {
            const record = await findRecordingAuth(root, entry, account);
            if (!record) continue;
            const saved = await loadAuthState({ url: entry, authAccount: account, authState: record.authState });
            if (!saved) continue;
            context = await browser.newContext({ storageState: saved.storageState, viewport });
            const page = await context.newPage();
            const restore = await restoreSessionStorage(page, saved, { authSessionStorage: true });
            const timeout = config.pageTimeout;
            let response;
            try {
                response = await page.goto(record.info.landingUrl, { waitUntil: 'domcontentloaded', timeout });
            } finally {
                await restore?.dispose();
            }
            if (new URL(page.url()).origin !== saved.origin) continue;
            const marker = page.locator(record.info.check);
            const password = page.locator('input[type=password]:visible');
            const login = { url: entry, account, confirmedSubmit: true };
            if (response?.ok())
                await marker.or(password).first().waitFor({ state: 'visible', timeout: Math.min(timeout, 5000) }).catch(() => {});
            const onLanding = page.url() !== entry && authRoute(page.url()) === authRoute(record.info.landingUrl);
            const verified = response?.ok() && (
                await recordedLandingProof(page, login, record.info.check) ||
                (onLanding && authRoute(page.url()) !== authRoute(entry) && await recordedLandingProof(page, login))
            );
            if (!verified) {
                // The account may now land on a different module. Let its own login
                // entry redirect it there, without submitting the credentials again.
                if (await password.count()) continue;
                response = await page.goto(entry, { waitUntil: 'domcontentloaded', timeout });
                if (!response?.ok()) continue;
                await Promise.race([
                    page.waitForURL(url => url.href !== entry, { waitUntil: 'commit', timeout: Math.min(timeout, 5000) }),
                    password.first().waitFor({ state: 'visible', timeout: Math.min(timeout, 5000) }),
                ]).catch(() => {});
                if (new URL(page.url()).origin !== saved.origin || page.url() === entry || await password.count() ||
                    !await recordedLandingProof(page, login)) continue;
            }
            keep = true;
            return { page, context, record, root, saved };
        } catch (error) {
            if (config.signal?.aborted || !browser.isConnected()) throw error;
            // Missing, expired or unreadable state can still be recovered through the login form.
        } finally {
            if (!keep) await context?.close().catch(() => {});
        }
    }
    return null;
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
        pageTimeout: plan.pageTimeout ?? (plan.wholeWorkbook ? 60000 : 18000),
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
        performanceAcceptance: plan.performanceAcceptance === true,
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
        const sequence = await readCases(plan, config, model);
        const { item, format, login } = sequence[0];
        if (login && !plan.pageTimeout) config.pageTimeout = 60000;
        const cacheRoot = path.join(authRoot, 'load-sessions');
        if (sequence.slice(1).some(row => row.login))
            throw Error('整份工作簿中的登录用例应放在第一行');
        if (plan.wholeWorkbook) results.workbook = sequence.map(({item, length}) => ({
            id: item.id, title: item.title, stepCount: length,
        }));
        results.loginCase = login && sequence.length === 1;
        const setup = plan.prerequisite;
        const setupConfig = setup && {
            ...config,
            assertTimeout: (setup.waitSeconds ?? 5) * 1000,
            pageTimeout: setup.waitSeconds ? Math.max(config.pageTimeout, setup.waitSeconds * 1000) : config.pageTimeout,
            url: setup.url ?? plan.url,
            moduleRoutes: resolveModuleRoutes(setup.moduleRoutes ?? plan.moduleRoutes, setup.url ?? plan.url),
            randomText: setup.randomText ?? config.randomText,
            randomDropdown: setup.randomDropdown ?? config.randomDropdown,
        };
        const before = setup && (await readCases({ ...setup, url: setupConfig.url }, setupConfig, model))[0];
        if (setup) results.prerequisite = { title: before.item.title, login: before.login, frequency: setup.frequency ?? 'account', waitSeconds: setup.waitSeconds ?? 5 };
        const setupFailures = new Map();
        results.title = plan.wholeWorkbook ? (plan.workbookTitle || path.basename(plan.excel)) : item.title;
        const labels = sequence.flatMap(({ item, format, login }) =>
            login ? ['登录'] : format === 'structured' ? item.steps.map(step => step.target?.name || step.kind) : lines(item.steps));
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
            const key = setup ? account : lane;
            const previous = sessions.get(key);
            if (setup && previous && !(before.login && setup.frequency === 'round')) return previous;
            if (!setup && !login && previous?.account === account) return previous;
            if (previous) {
                sessions.delete(key);
                trackOnline();
                await previous.context.close();
            }
            const loginEntry = !setup && login && (sequence[0].form?.entryUrl || item.url || plan.url);
            const cached = loginEntry ? null : await findRecordingAuth(cacheRoot, plan.url, account);
            const managed = login || before?.login ? null : cached || await findRecordingAuth(authRoot, plan.url, account);
            const businessProbe = !login && !before?.login && !plan.authCheck && managed?.info.loginUrl;
            const entryToProbe = loginEntry || businessProbe;
            const probeStarted = performance.now();
            const reused = entryToProbe && await openSavedLogin(browser, [cacheRoot, authRoot], account, entryToProbe, config);
            const probeMs = loginEntry ? performance.now() - probeStarted : 0;
            const settings = {
                ...config,
                user: account,
                url: managed?.info.landingUrl || plan.url,
                authAccount: account,
                authSessionStorage: true,
                acceptLoginLanding: !plan.authCheck,
                authState: managed?.authState,
                authCheck: plan.authCheck || managed?.info.check || '',
                recordedLogin: managed?.info,
            };
            const saved = reused?.saved || (!entryToProbe && await loadAuthState(settings));
            const creds = reused ? null : await loadLoginCredentials(authRoot, plan.url, account);
            if (
                !reused && !saved &&
                !creds &&
                !(plan.passwordEnv?.[account] && process.env[plan.passwordEnv[account]])
            )
                throw Error('此账号缺少已保存的登录态或凭据');
            const context = reused?.context || await browser.newContext({
                storageState: saved?.storageState,
                viewport: { width: 1500, height: 980 },
            });
            try {
                await context.addInitScript(observePrerequisiteNotices, new URL(plan.url).origin);
                const session = {
                    account,
                    context,
                    page: reused?.page,
                    verified: Boolean(reused),
                    authStatus: reused ? 'reused' : undefined,
                    loginProbeMs: probeMs,
                    cacheFile: reused?.root === cacheRoot ? reused.record.authState : cached?.authState,
                    cachedAt: reused?.root === cacheRoot ? reused.record.savedAt : cached?.savedAt,
                    settings,
                    diagnostics: new BrowserDiagnostics(context, { checkBusinessResponses: true }),
                };
                session.authenticate = async (page, authSettings = settings) => {
                    try {
                        await page.goto((saved && managed?.info.landingUrl) || creds?.loginUrl || plan.url, {
                            waitUntil: 'domcontentloaded',
                        });
                        const status = await ensureAuthentication(
                            page,
                            authSettings,
                            () => {
                                const password = process.env[plan.passwordEnv?.[account]];
                                if (!password) throw Error('此账号缺少登录凭据');
                                return password;
                            },
                            undefined,
                            Boolean(saved),
                        );
                        session.authStatus = status;
                        if (status === 'not-required') throw Error('未能验证该账号已登录');
                        session.verified = true;
                        trackOnline();
                    } catch (error) {
                        error.authEvidence = await failureEvidence(page, path.join(out, 'samples', 'authentication', randomUUID()), out, 'login-failure.png');
                        throw error;
                    }
                };
                if (plan.wholeWorkbook && !login && !before?.login) {
                    session.page ??= await context.newPage();
                    const restore = await restoreSessionStorage(session.page, saved, settings);
                    try {
                        if (!reused) await session.authenticate(session.page);
                    } finally {
                        await restore?.dispose();
                    }
                } else if (!login && !before?.login) {
                    const page = session.page ?? await context.newPage();
                    try {
                        await restoreSessionStorage(page, saved, settings);
                        if (!reused) await session.authenticate(page);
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
                        session.page = undefined;
                    }
                }
                if (setup || login || plan.wholeWorkbook) {
                    session.page ??= await context.newPage();
                    session.password = () => {
                        const password = creds?.password || process.env[plan.passwordEnv?.[account]];
                        if (!password) throw Error('此账号缺少登录凭据');
                        return password;
                    };
                }
                sessions.set(key, session);
                trackOnline();
                return session;
            } catch (error) {
                await context.close().catch(() => {});
                throw error;
            }
        }
        async function prepareAccount(selected, settings, directory, session) {
            const page = session.page;
            if (selected.login && !selected.form) {
                await session.authenticate(page, { ...session.settings, assertTimeout: settings.assertTimeout, pageTimeout: settings.pageTimeout });
                return;
            }
            const scene = selected.format !== 'structured' && parseData(selected.item.data).recordedScene;
            const entry = selected.form?.entryUrl || scene?.url || selected.item.url || settings.url;
            if (new URL(entry, settings.url).origin !== new URL(settings.url).origin)
                throw Error('前置用例不属于当前站点');
            await page.goto(entry, { waitUntil: 'domcontentloaded' });
            const ownedLogin = selected.form && { ...selected.form, account: session.account, bindEntryRoute: true, followEntryRedirect: true };
            const prepared = await executeCase(page, selected, session, model, {
                ...settings,
                url: entry,
                out: path.join(directory, 'prerequisite'),
                runId: randomUUID(),
                headless: true,
                ...(selected.form && {
                    ownedLogin,
                    loadLoginPassword: session.password,
                    explicitAuthCheck: plan.authCheck,
                }),
            }, true);
            if (prepared.status !== '通过') throw Error(prepared.reason || prepared.status);
            if (selected.login) {
                session.loginFormUrl = ownedLogin?.formUrl;
                if (!selected.form) await page.locator('input[type=password]:visible').first().waitFor({
                    state: 'hidden', timeout: settings.pageTimeout,
                });
                session.verified = true;
                trackOnline();
            }
        }
        for (const [phaseIndex, phase] of plan.phases.entries()) {
            if (signal?.aborted) break;
            const laneCount = Math.min(phase.rounds ?? Infinity, plan.concurrency);
            const failures = new Map();
            if (!login && !setup)
                await Promise.all(
                    plan.accounts.slice(0, laneCount).map(async (account, lane) => {
                        try {
                            await connect(account, lane);
                        } catch (error) {
                            failures.set(account, { ok: false, businessStarted: false, reason: safeText(error.message), ...error.authEvidence });
                        }
                    }),
                );
            online = [];
            trackOnline();
            const phaseResult = await schedulePhase(
                plan,
                phase,
                async (account, round, lane) => {
                    if (failures.has(account)) return failures.get(account);
                    if (setupFailures.has(account)) throw Error(setupFailures.get(account));
                    let session;
                    try {
                        session = await connect(account, lane);
                    } catch (error) {
                        if (!setup) return { ok: false, businessStarted: false, reason: safeText(error.message), ...error.authEvidence };
                        const reason = '前置用例准备失败：' + safeText(error.message);
                        if (setup.frequency !== 'round') setupFailures.set(account, reason);
                        throw Error(reason);
                    }
                    const page = session.page ?? await session.context.newPage();
                    const timing = stepTiming(plan, round, signal);
                    const directory = path.join(
                        out,
                        'samples',
                        String(phaseIndex + 1),
                        String(round.number),
                    );
                    try {
                        if (before && (!session.prepared || setup.frequency === 'round')) {
                            const started = performance.now();
                            session.prepared = false;
                            try {
                                await prepareAccount(before, setupConfig, directory, session);
                                session.prepared = true;
                            } catch (error) {
                                const reason = '前置用例失败：' + safeText(error.message);
                                if (setup.frequency !== 'round') setupFailures.set(account, reason);
                                const details = await failureEvidence(page, directory, out, 'prerequisite-failure.png');
                                round.prerequisite = details;
                                return { ok: false, reason, evidence: details.evidence };
                            } finally {
                                round.prerequisite = { ...round.prerequisite, ok: session.prepared === true, durationMs: performance.now() - started };
                            }
                        }
                        round.businessStarted = true;
                        round.authentication = before?.login ? '登录前置' : session.authStatus;
                        round.cases = [];
                        let offset = 0;
                        let firstFailure;
                        for (const [index, selected] of sequence.entries()) {
                            signal?.throwIfAborted();
                            const { item: current, format: kind } = selected;
                            const sample = { id: current.id, title: current.title, ok: false };
                            round.cases.push(sample);
                            const scene = kind !== 'structured' && parseData(current.data).recordedScene;
                            const entry = scene?.url || current.url || plan.url;
                            const dependency = scene?.previous && round.cases.slice(0, -1).find(row => row.id === scene.previous);
                            if (dependency && !dependency.ok) {
                                sample.skipped = true;
                                sample.reason = '依赖用例 ' + dependency.id + ' 未通过';
                                offset += selected.length;
                                continue;
                            }
                            if (new URL(entry, plan.url).origin !== new URL(plan.url).origin)
                                throw Error('业务用例不属于当前站点');
                            if (selected.login) {
                                const started = performance.now();
                                let loginDuration;
                                try {
                                    const alreadyLoggedIn = session.verified;
                                    if (!alreadyLoggedIn)
                                        await prepareAccount(selected, { ...config, assertTimeout: config.pageTimeout }, directory, session);
                                    loginDuration = session.loginProbeMs + performance.now() - started;
                                    const loginUrl = session.loginFormUrl || selected.form?.entryUrl || session.settings.recordedLogin?.loginUrl || entry;
                                    const saved = await persistLoadLogin(cacheRoot, session.context, page,
                                        { url: loginUrl, account, confirmedSubmit: Boolean(selected.form) }, config, plan.authCheck, alreadyLoggedIn);
                                    if (saved) {
                                        const cached = await findRecordingAuth(cacheRoot, plan.url, account);
                                        session.cacheFile = cached.authState;
                                        session.cachedAt = cached.savedAt;
                                    } else if (!alreadyLoggedIn && !selected.form) {
                                        throw Error('登录完成，但未能验证可保存的账号会话');
                                    }
                                    round.authentication = alreadyLoggedIn ? '已复用账号会话' : saved ? '已登录并保存' : '已登录，会话未保存';
                                    sample.ok = true;
                                } finally {
                                    await timing.record(1, '登录', loginDuration ?? (session.loginProbeMs + performance.now() - started), sample.ok);
                                }
                            } else {
                                const target = setup || plan.wholeWorkbook ? entry : plan.url;
                                const continuation = index > 0 && round.cases[index - 1].ok &&
                                    (page.url() === target || scene?.previous === sequence[index - 1].item.id);
                                if (!continuation) await page.goto(target, { waitUntil: 'domcontentloaded' });
                                if (await page.locator('input[type=password]:visible').count()) {
                                    if (before?.login || index > 0) throw Error('打开业务页面时会话已失效');
                                    await session.authenticate(page);
                                    round.authentication = session.authStatus;
                                    await page.goto(target, { waitUntil: 'domcontentloaded' });
                                }
                                const settings = { ...config, out: plan.wholeWorkbook ? path.join(directory, 'row-' + (index + 1)) : directory, runId: randomUUID(),
                                    loadTiming: stepTiming(plan, round, signal, offset) };
                                const result = await executeCase(page, selected, session, model, settings, false, continuation);
                                sample.ok = result.status === '通过';
                                const warnings = (result.browser_events ?? []).filter(event => event.severity === 'warning');
                                if (warnings.length) sample.warnings = warnings.map(event => ({
                                    step: event.step?.index ? offset + event.step.index : undefined,
                                    message: safeText(eventLabel(event)),
                                }));
                                if (!sample.ok) {
                                    sample.checks = (result.assertions ?? []).filter(check => check.status !== '通过' && check.severity !== 'warning')
                                        .map(check => ({ text: safeText(check.text), status: check.status, reason: safeText(check.reason) }));
                                    const network = (result.browser_events ?? []).filter(event =>
                                        event.severity !== 'info' && !informationalEmptyRead(event, result.health_checks) &&
                                        ['http','requestfailed','requestcancelled','api-body'].includes(event.kind));
                                    if (network.length) sample.network = network.map(event => ({
                                        step: event.step?.index ? offset + event.step.index : undefined,
                                        message: safeText(eventLabel(event)),
                                    }));
                                }
                                const selection = result.actions?.find(action => action.action === 'sample-visible-row');
                                if (selection) sample.searchName = safeText(selection.name);
                                if (result.assertions?.some(check => check.kind === 'login-form' && check.status === '通过')) {
                                    round.loggedOut = true;
                                    if (session.cacheFile) {
                                        const snapshot = await loadAuthState({ ...session.settings, authState: session.cacheFile });
                                        if (snapshot?.savedAt === session.cachedAt)
                                            await fs.rm(session.cacheFile, {force:true});
                                    }
                                    session.verified = false;
                                    trackOnline();
                                }
                                if (!sample.ok) {
                                    const reason = safeText((plan.wholeWorkbook ? current.title + '：' : '') + result.reason);
                                    if (!setup && !plan.wholeWorkbook) {
                                        const file = result.screenshot || (typeof result.evidence === 'string' && result.evidence);
                                        return { ok: false, reason, evidence: file ? path.relative(out, path.join(directory, file)) : undefined };
                                    }
                                    if (!plan.wholeWorkbook) throw Error(reason);
                                    Object.assign(sample, { reason }, await failureEvidence(page, settings.out, out, 'business-failure.png'));
                                    firstFailure ??= sample;
                                    session.createdRecord = undefined;
                                }
                            }
                            offset += selected.length;
                        }
                        if (firstFailure) {
                            const { reason, notice, pageUrl, evidence, screenshotError } = firstFailure;
                            return { ok: false, reason, notice, pageUrl, evidence, screenshotError };
                        }
                        return { ok: true };
                    } catch (error) {
                        const details = (setup || login || plan.wholeWorkbook) && await failureEvidence(page, directory, out, 'business-failure.png');
                        return { ok: false, reason: safeText(error.message), ...details };
                    } finally {
                        if (round.loggedOut || login || plan.wholeWorkbook) {
                            sessions.delete(setup ? account : lane);
                            await session.context.close().catch(() => {});
                            trackOnline();
                        } else if (!setup) await page.close().catch(() => {});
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
    if (plan.prerequisite?.excel)
        plan.prerequisite.excel = path.resolve(path.dirname(path.resolve(values.plan)), plan.prerequisite.excel);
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
