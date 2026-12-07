import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { saveAuthState } from './auth-state.mjs';
import { saveLoginCredentials } from './credentials.mjs';
import { writePrivateJson } from './run-state.mjs';

const passwordHints = ['id', 'name', 'placeholder', 'aria-label'].flatMap((attribute) =>
    ['password', 'passwd', '密码', '口令'].map((word) => `[${attribute}*="${word}" i]`),
);
export const loginPasswordSelector = [
    'input[type=password]',
    'input[autocomplete~="current-password" i]',
    `input:is([type=text],:not([type])):is(${passwordHints.join(',')})`,
].join(',');

const digest = (value) => createHash('sha256').update(value).digest('hex');
function authDirectory(root, url) {
    return path.join(root, '.auth', 'recordings', digest(new URL(url).origin));
}

export async function findRecordingAuth(root, url, user = '', { projectSession = false } = {}) {
    if (!root || !url) return null;
    const dir = authDirectory(root, url);
    const files = await fs.readdir(dir).catch((error) => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    let matches = files.filter(
        (name) => /^[0-9a-f]{64}\.json$/.test(name) && (!user || name === digest(user) + '.json'),
    );
    if (!matches.length) return null;
    if (matches.length > 1) {
        if (!projectSession) throw Error('此站点保存了多个账号，请用 --user 选择本次账号。');
        const current = await fs.readFile(path.join(dir, 'current.json'), 'utf8').catch(error => {
            if (error.code !== 'ENOENT') throw error;
            return 'null';
        });
        const active = JSON.parse(current);
        if (!matches.includes(active)) return null;
        matches = [active];
    }
    const authState = path.join(dir, matches[0]);
    let saved;
    try {
        saved = JSON.parse(await fs.readFile(authState, 'utf8'));
    } catch {
        throw Error('此站点的登录态文件无法读取，请使用 --auth-reset 重新登录。');
    }
    const info = saved?.recordedLogin;
    if (
        !info ||
        saved.schemaVersion !== 1 ||
        !Array.isArray(saved.storageState?.cookies) ||
        !Array.isArray(saved.storageState?.origins) ||
        typeof saved.account !== 'string' ||
        matches[0] !== digest(saved.account) + '.json' ||
        saved.origin !== new URL(url).origin ||
        [info.loginUrl, info.landingUrl].some(
            (address) => !URL.canParse(address) || new URL(address).origin !== saved.origin,
        ) ||
        typeof info.check !== 'string' ||
        !info.check
    )
        throw Error('此站点的录制登录态信息无效，请使用 --auth-reset 重新登录。');
    return { authState, account: saved.account, savedAt: saved.savedAt, info };
}

export function authRoute(address) {
    const url = new URL(address);
    const hashRoute = /^#!?\//.test(url.hash) ? url.hash.split('?')[0] : '';
    return url.origin + url.pathname + hashRoute;
}

export async function recordedLandingProof(page, login, configuredCheck) {
    const origin = new URL(login.url).origin;
    const proof = await page
        .evaluate(
            ({ origin, configuredCheck, publicLabels, loginPasswordSelector, confirmedSubmit, loginUrl }) => {
                if (location.origin !== origin) return null;
                const visible = (element) =>
                    element.getClientRects().length &&
                    getComputedStyle(element).visibility !== 'hidden';
                if (
                    [
                        ...document.querySelectorAll(
                            loginPasswordSelector + ',input[autocomplete~=one-time-code i]',
                        ),
                    ].some(visible)
                )
                    return null;
                const rejected =
                    /invalid credentials|incorrect (?:password|credentials)|authentication failed|login failed|access denied|unauthorized|登录失败|密码错误|账号或密码错误/i;
                if (
                    [...document.querySelectorAll('[role=alert],h1,h2,[role=heading]')].some(
                        (el) => visible(el) && rejected.test(el.innerText || el.textContent),
                    )
                )
                    return null;
                const pending = /^(?:loading|redirecting|please wait|加载中|正在跳转|请稍候)[.。… ]*$/i;
                if (confirmedSubmit && /\b(?:forbidden|unauthorized|access denied|page not found)\b|无权访问|访问被拒绝/i.test(document.title))
                    return null;
                const checks = [];
                if (configuredCheck) checks.push(configuredCheck);
                else {
                    for (const el of document.querySelectorAll(
                        'nav a[href],a[href],[role=tab],h1,h2,[role=heading],button',
                    )) {
                        const label = (
                            el.getAttribute('aria-label') ||
                            el.textContent ||
                            ''
                        ).trim();
                        if (
                            !visible(el) ||
                            el.closest('[data-laya-recording-tools]') ||
                            !label ||
                            label.length > 80 ||
                            publicLabels.includes(label) ||
                            /login|sign in|password|登录|密码|error|错误|验证码/i.test(label) ||
                            (confirmedSubmit && pending.test(label))
                        )
                            continue;
                        const role =
                            el.getAttribute('role') ||
                            { A: 'link', H1: 'heading', H2: 'heading', BUTTON: 'button' }[
                                el.tagName
                            ];
                        if (role) {
                            checks.push('role=' + role + '[name=' + JSON.stringify(label) + 's]');
                            if (checks.length === 24) break;
                        }
                    }
                }
                const route = location.origin + location.pathname +
                    (/^#!?\//.test(location.hash) ? location.hash.split('?')[0] : '');
                if (confirmedSubmit && !configuredCheck && route !== loginUrl) {
                    for (const selector of ['main', '[role=main]', 'table', '[role=grid]', '[role=tabpanel]', '.ant-layout-content']) {
                        const regions = [...document.querySelectorAll(selector)].filter(visible);
                        const content = regions.length === 1 && regions[0].innerText.trim();
                        if (content && !pending.test(content) && !rejected.test(content) &&
                            !regions[0].closest('[aria-busy=true]')) checks.push(selector + ':visible');
                    }
                }
                return { checks: [...new Set(checks)], landingUrl: location.href };
            },
            {
                origin,
                configuredCheck,
                publicLabels: login.publicLabels || [],
                confirmedSubmit: login.confirmedSubmit === true,
                loginUrl: authRoute(login.url),
                loginPasswordSelector,
            },
        )
        .catch(() => null);
    if (!proof) return false;
    let check;
    for (const candidate of proof.checks) {
        const locator = page.locator(candidate);
        if ((await locator.count()) === 1 && (await locator.isVisible())) {
            check = candidate;
            break;
        }
    }
    if (!check) return false;
    const info = { loginUrl: authRoute(login.url), landingUrl: authRoute(proof.landingUrl), check };
    return page.url() === proof.landingUrl ? { info, url: proof.landingUrl } : null;
}

export async function rememberRecordingAuth(
    root,
    context,
    page,
    login,
    configuredCheck,
    isCurrent = () => true,
    { interactive = false, stateFile, projectLogin = false } = {},
) {
    if (!login || (!login.account && !interactive) || !root || page.isClosed()) return false;
    const proof = await recordedLandingProof(page, login, configuredCheck);
    if (!proof || !(await isCurrent())) return false;
    const { info, url: landingUrl } = proof;
    const authState =
        stateFile || path.join(authDirectory(root, login.url), digest(login.account) + '.json');
    const saved = await saveAuthState(context, page, {
        url: login.url,
        user: login.account,
        authState,
        authSessionStorage: true,
        recordedLogin: info,
        validateBeforeSave: async () => page.url() === landingUrl && (await isCurrent()),
    });
    if (saved && (projectLogin || interactive && process.env.LAYA_DESKTOP_PROJECT_SESSION === '1') &&
        authState === path.join(authDirectory(root, login.url), digest(login.account) + '.json')) {
        writePrivateJson(path.join(path.dirname(authState), 'current.json'), path.basename(authState));
    }
    if (saved && login.credentials && (await isCurrent()) && page.url() === landingUrl) {
        await saveLoginCredentials(root, login.url, login.account, {
            ...login.credentials,
            loginUrl: info.loginUrl,
            landingUrl: info.landingUrl,
            check: info.check,
        });
    }
    return saved;
}
