import { safeUrl } from './diagnostics.mjs';

// Inspect only visible page state. A manually changed password and a change made
// during a replay use the same login path.
export function loginInterruption() {
    const visible = el => el.getClientRects().length > 0 && el.checkVisibility();
    const passwords = [...document.querySelectorAll('input[type=password]')].filter(visible);
    const notices = [...document.querySelectorAll(
        '[role=alert],[aria-live],.ant-message-notice-content,.ant-notification-notice-description,' +
        '.ant-form-item-explain-error,h1,h2',
    )].filter(visible);
    const rejected = /login failed|sign[- ]?in failed|invalid (?:credentials|password)|incorrect (?:password|credentials)|authentication failed|account (?:is )?locked|登录失败|登录未获准|账号或密码错误|密码错误|账号已锁定/i;
    for (const el of notices) {
        const match = (el.innerText || '').match(rejected);
        if (match) return '站点提示：' + match[0];
    }
    const changeForm = passwords.some(el => el.autocomplete.split(/\s+/).includes('new-password')) ||
        passwords.length >= 2;
    if (changeForm && /(?:modify|change|reset)\s+(?:(?:the|your|initial)\s+)*password|修改(?:初始|登录)?密码|重置密码/i.test(document.body?.innerText || ''))
        return '站点要求修改密码，尚未进入系统';
    return '';
}

export async function submitRecordedLogin(page, button, { timeout }) {
    const entry = page.url();
    const origin = new URL(entry).origin;
    const responses = new Set();
    let failedDocument;
    const observe = response => {
        const request = response.request();
        if (request.isNavigationRequest() && response.frame() === page.mainFrame())
            failedDocument = response.status() >= 400 ? response : undefined;
        if (request.method() === 'POST' && ['document', 'fetch', 'xhr'].includes(request.resourceType()) &&
            new URL(response.url()).origin === origin && responses.size < 4)
            responses.add('POST ' + safeUrl(response.url()) + ' (HTTP ' + response.status() + ')');
    };
    page.on('response', observe);
    try {
        await button.click({ timeout });
        await waitForLoginDeparture(page, entry, timeout);
        if (failedDocument && safeUrl(failedDocument.url()) === safeUrl(page.url()))
            throw Error('登录后页面返回 HTTP ' + failedDocument.status());
        return true;
    } catch (error) {
        if (responses.size) throw Error(error.message + '。提交期间收到：' + [...responses].join('，'), { cause: error });
        throw error;
    } finally {
        page.off('response', observe);
    }
}

async function waitForLoginDeparture(page, entryUrl, timeout) {
    const entry = new URL(entryUrl);
    const deadline = Date.now() + timeout;
    do {
        if (page.isClosed()) throw Error('登录验证期间页面已关闭');
        const notice = await page.evaluate(loginInterruption).catch(() => '');
        if (notice) throw Error(notice);
        const current = new URL(page.url());
        if (current.origin === entry.origin && current.href !== entry.href) {
            // Some systems switch screens using only a query parameter or a fragment.
            // A parameter update on a still-visible login form is the same login page.
            const leftForm = await page.evaluate(() =>
                ![...document.querySelectorAll('input[type=password],input[autocomplete~=one-time-code i]')].some(el => el.checkVisibility())
            ).catch(() => false);
            if (leftForm && page.url() === current.href) return true;
        }
        await page.waitForTimeout(100);
    } while (Date.now() < deadline);
    throw Error('登录已提交，仍停留在登录页 URL');
}
