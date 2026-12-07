import fs from 'node:fs/promises';
import path from 'node:path';
import { readCases, executeCase } from './workbook-replay-case.mjs';
import { ensureAuthentication } from './auth-state.mjs';
import { authRoute, recordedLandingProof, rememberRecordingAuth } from './recording-auth.mjs';
import { loadLoginCredentials } from './credentials.mjs';
import { attachReplayLogin, detachReplayLogin, navigateReplayPage } from './interactive-replay.mjs';
import { lines, expectation } from './language.mjs';
import { waitForReady } from './readiness.mjs';
import { resolveModuleRoutes } from './project-config.mjs';
import { safeText } from './diagnostics.mjs';
import { logFile } from './run-layout.mjs';
import { writePrivateJson } from './run-state.mjs';

function siteUrl(value, origin) {
    const url = new URL(value, origin);
    if (url.origin !== origin || url.username || url.password)
        throw Error('前置用例的地址不属于当前项目站点。');
    return url.href;
}

async function prepareLogin(selected, page, context, settings, session, model, readSecret) {
    const { form, item } = selected;
    const origin = new URL(settings.url).origin;
    const entry = siteUrl(
        form?.entryUrl || settings.recordedLogin?.loginUrl || item.url || settings.url,
        origin,
    );
    const account = settings.authAccount || settings.user || form?.account;
    const login = { url: entry, account };
    const expected = lines(item.expected)
        .map(expectation)
        .find((spec) => spec.kind === 'visible');
    const marker = form ? settings.explicitAuthCheck :
        settings.explicitAuthCheck ||
        settings.recordedLogin?.check ||
        (expected && 'text=' + JSON.stringify(expected.target));
    const visits = selected.recordedPages || [];
    const from = visits.findIndex(
        (url) => URL.canParse(url) && authRoute(url) === authRoute(entry),
    );
    const landing =
        settings.recordedLogin?.landingUrl ||
        (from >= 0 &&
            visits
                .slice(from + 1)
                .find(
                    (url) =>
                        URL.canParse(url) &&
                        new URL(url).origin === origin &&
                        authRoute(url) !== authRoute(entry),
                ));
    const probe = siteUrl(landing || settings.businessUrl, origin);
    await page.goto(probe, { waitUntil: 'domcontentloaded' });
    await waitForReady(page, { timeout: settings.pageTimeout });
    if (new URL(page.url()).origin !== origin) throw Error('登录验证尚未返回当前站点。');
    if (
        (marker || (landing && authRoute(page.url()) === authRoute(landing))) &&
        (await recordedLandingProof(page, login, marker))
    )
        return '项目已登录，已复用会话';

    if (!form) {
        attachReplayLogin(page, context, settings);
        await ensureAuthentication(page, settings, readSecret, undefined, false);
        if (!(await recordedLandingProof(page, login, marker)))
            throw Error('未能验证登录后的业务页面。');
        return '登录状态已验证';
    }
    await page.goto(entry, { waitUntil: 'domcontentloaded' });
    await waitForReady(page, { timeout: settings.pageTimeout });
    if (
        authRoute(page.url()) !== authRoute(entry) &&
        (await recordedLandingProof(page, login, marker))
    )
        return '项目已登录，已复用会话';
    const stored = await loadLoginCredentials(settings.credentialRoot, entry, account);
    const password =
        stored && authRoute(stored.loginUrl) === authRoute(entry)
            ? stored.password
            : settings.user && account === settings.user
              ? process.env.TEST_PASSWORD
              : undefined;
    const result = await executeCase(
        page,
        selected,
        session,
        model,
        {
            ...settings,
            url: entry,
            ownedLogin: { ...form, account, bindEntryRoute: true },
            ...(password && { loadLoginPassword: () => password }),
        },
        true,
    );
    if (result.status !== '通过') throw Error(result.reason || result.status);
    login.confirmedSubmit = true;
    if (!(await recordedLandingProof(page, login, marker)))
        throw Error('登录提交后未能验证业务页面。');
    if (!settings.freshSession && !settings.authReset)
        await rememberRecordingAuth(
            settings.credentialRoot,
            context,
            page,
            login,
            marker,
            undefined,
            { projectLogin: process.env.LAYA_DESKTOP_BATCH !== '1', stateFile: settings.authState },
        );
    return '登录前置已通过';
}

export async function runReplayPrerequisites({
    page,
    context,
    config,
    model,
    diagnostics,
    readSecret,
}) {
    const file = process.env.LAYA_DESKTOP_PREREQUISITES;
    if (!file) return;
    const plan = JSON.parse(await fs.readFile(file, 'utf8'));
    const progress = plan.map((step) => ({
        name: step.name,
        title: step.row.title,
        status: '等待执行',
    }));
    const record = () => writePrivateJson(logFile(config.out, 'prerequisites.json'), progress);
    let verifiedLogin = false;
    record();
    for (const [index, step] of plan.entries()) {
        const current = progress[index];
        try {
            config.signal?.throwIfAborted();
            const origin = new URL(config.url).origin;
            const url = siteUrl(step.url, origin);
            const settings = {
                ...config,
                url,
                origins: [origin],
                cases: [],
                journal: undefined,
                ownedLogin: undefined,
                privatePasswordRow: undefined,
                businessUrl: config.url,
                moduleRoutes: resolveModuleRoutes(step.moduleRoutes, url),
                out: path.join(config.out, 'prerequisites', String(index + 1)),
                randomDropdown: step.randomDropdown,
                randomText: step.randomText,
                readOnly: !config.allowWrite,
            };
            const [selected] = await readCases(step, settings, model);
            const session = { diagnostics };
            current.status = '执行中';
            record();
            console.log('前置用例 ' + step.name + ' · ' + step.row.title);
            if (selected.login) {
                config.replayLoginActive = true;
                current.detail = await prepareLogin(
                    selected,
                    page,
                    context,
                    settings,
                    session,
                    model,
                    readSecret,
                );
                config.replayLoginActive = false;
                verifiedLogin = true;
            } else {
                const entry = siteUrl(selected.item.url || url, origin);
                const checkUrl = siteUrl(settings.recordedLogin?.landingUrl || entry, origin);
                const authSettings = { ...settings, url: checkUrl };
                attachReplayLogin(page, context, authSettings);
                await navigateReplayPage(page, checkUrl);
                await waitForReady(page, { timeout: config.pageTimeout });
                await ensureAuthentication(
                    page,
                    authSettings,
                    readSecret,
                    undefined,
                    verifiedLogin || !!settings.recordedLogin,
                );
                if (page.url() !== entry) {
                    await navigateReplayPage(page, entry);
                    await waitForReady(page, { timeout: config.pageTimeout });
                }
                const result = await executeCase(page, selected, session, model, settings, true);
                if (result.status !== '通过' && result.status !== '已验证')
                    throw Error(result.reason || result.status);
            }
            current.status = '通过';
            console.log('前置通过 ' + (current.detail || step.row.title));
        } catch (error) {
            current.status = '未通过';
            current.detail = safeText(error.message);
            throw Error(
                '前置用例「' +
                    step.name +
                    ' · ' +
                    step.row.title +
                    '」未通过，主用例未执行。' +
                    current.detail,
            );
        } finally {
            detachReplayLogin(page);
            record();
        }
    }
    return verifiedLogin;
}
