import { describe, lines, parseData, variables } from './language.mjs';

export const loginAccountName =
    /^(?:(?:请输入|请填写)\s*)?(?:登录)?(?:账号|账户|用户名|邮箱)$|^(?:(?:enter|input)\s+(?:the\s+)?)?(?:(?:login|sign in)\s+)?(?:account|username|user name|e-?mail)$/i;
export const loginButtonName = /^(?:登\s*录|login|log in|sign in)$/i;

// Run in the page. Return the exact element so a rerender cannot redirect an identity fill.
export function findReplayLoginInput(input, { origin, accountName, buttonName, recordedSubmit }) {
    if (!(input instanceof HTMLInputElement)) return null;
    const group = (el) =>
        el.form || el.closest('form,[role=form],dialog,[role=dialog]') || el.getRootNode();
    const form = group(input);
    const visible = (selector) =>
        [...input.getRootNode().querySelectorAll(selector)].filter(
            (el) => group(el) === form && el.getClientRects().length && el.checkVisibility(),
        );
    const names = (el) => [
        el.getAttribute('aria-label'),
        el.placeholder,
        el.name,
        el.id,
        ...[...(el.labels || [])].map((label) => label.textContent),
        ...(el.getAttribute('aria-labelledby') || '')
            .split(/\s+/)
            .filter(Boolean)
            .map((id) => el.getRootNode().getElementById(id)?.textContent),
    ];
    const identities = visible('input').filter(
        (el) =>
            ['email', 'text', 'tel'].includes(el.type) &&
            (recordedSubmit || el.matches('[autocomplete~=username i]') ||
                names(el).some((name) => accountName.test(name?.trim() || ''))),
    );
    if (!identities.includes(input)) return null;
    const passwords = visible('input[type=password]');
    if (passwords.length !== 1 || visible('[autocomplete~=new-password i]').length) return null;
    const formButtons = visible('button,[role=button],input[type=submit],input[type=button]');
    const namedLogin = formButtons.filter((el) =>
        [el.getAttribute('aria-label'), el.textContent, el.tagName === 'INPUT' && el.value].some(
            (label) => typeof label === 'string' && (recordedSubmit ? label.trim() === recordedSubmit : buttonName.test(label.trim())),
        ),
    );
    const semanticLogin =
        input.matches('[autocomplete~=username i]') &&
        passwords[0].matches('[autocomplete~=current-password i]');
    const submits =
        !recordedSubmit && !namedLogin.length && semanticLogin
            ? formButtons.filter((el) => el.type === 'submit')
            : namedLogin;
    if (!submits.length) return null;
    const action = submits[0].getAttribute('formaction') ?? input.form?.getAttribute('action');
    if (identities.length !== 1 || submits.length !== 1) return 'ambiguous';
    if (
        location.origin !== origin ||
        new URL(action || location.href, document.baseURI).origin !== origin
    )
        return 'other-origin';
    return input;
}

// Both the recorder and the replay assertion use the login field matcher. Only a
// boolean crosses the browser boundary. No input value is needed for this check.
export const loginFormProbe = `document.querySelector('input[type=password]') !== null &&
    Array.from(document.querySelectorAll('input:not([type]),input[type=text],input[type=email],input[type=tel]'))
    .some(input => (${findReplayLoginInput})(input, {
        origin: location.origin, accountName: ${loginAccountName}, buttonName: ${loginButtonName}
    }) === input)`;

export function endedAtLogin(action) {
    return (
        action?.kind === 'click' &&
        /^(?:log\s*out|sign\s*(?:out|off)|退出(?:登录|系统)?|登出|注销(?:登录)?)$/i.test(
            action.target?.name || '',
        ) &&
        !action.before?.loginFormVisible &&
        action.after?.loginFormVisible
    );
}

// Identify the explicit login steps before startup authentication can consume the login page.
export function recordedLoginCase(row, baseUrl, overrides = {}, selectedCount = 1) {
    if (!row || !URL.canParse(baseUrl)) return null;
    let steps, entryUrl, recordedEntry;
    try {
        const data = parseData(row.data);
        // Split recordings use their login scene as setup for the following business rows.
        if (selectedCount > 1 && data.recordedScene?.kind === 'login') return null;
        recordedEntry = row.url || data.recordedEntry?.url || data.recordedScene?.url || baseUrl;
        entryUrl = new URL(recordedEntry, baseUrl).href;
        if (new URL(entryUrl).origin !== new URL(baseUrl).origin) return null;
        steps = lines(variables(row.steps, { ...data, ...overrides, ...row.replayInputValues }));
    } catch {
        return null;
    }
    if (steps[0] === '打开网址 ' + recordedEntry) steps.shift();
    if (steps.length !== 3) return null;
    const [account, password, submit] = steps.map(describe);
    if (
        account.verb !== 'fill' ||
        !loginAccountName.test(account.target) ||
        !account.value ||
        password.verb !== 'manualPassword' ||
        password.purpose !== 'current' ||
        password.position !== 1 ||
        password.count !== 1 ||
        submit.verb !== 'click' ||
        !loginButtonName.test(submit.target)
    )
        return null;
    return {
        entryUrl,
        account: account.value,
        accountField: account.target,
        submit: submit.target,
    };
}

// Rebind exact controls for each step. The handles cannot retarget onto another page during a redirect.
export async function withRecordedLoginForm(page, login, verb, operate) {
    const exact = { exact: true };
    const account = page
        .getByRole('textbox', { name: login.accountField, ...exact })
        .or(page.getByPlaceholder(login.accountField, exact))
        .filter({ visible: true });
    const submit = page
        .getByRole('button', { name: login.submit, ...exact })
        .filter({ visible: true });
    const password = page.locator('input[type=password]:visible');
    const locators = [account, password, submit];
    const handles = [];
    try {
        await account.first().waitFor({ state: 'visible', timeout: 5000 });
        for (const locator of locators) {
            if ((await locator.count()) !== 1)
                throw Error('无法唯一定位登录表单的账号、密码或提交按钮。');
            handles.push(await locator.elementHandle());
        }
        const [identity, secret, button] = handles;
        // A configured entry can redirect to a form. Bind all later steps to the
        // same observed form route, and always validate its configured origin.
        if (login.followEntryRedirect && verb === 'fill') login.formUrl = page.url();
        const formUrl = new URL(login.formUrl || login.entryUrl);
        const valid = await page.evaluate(
            ({ identity, secret, button, origin, expected, verifyAccount, entryRoute }) => {
                const group = (el) =>
                    el.form || el.closest('form,[role=form],dialog,[role=dialog]') || document;
                const action =
                    button.getAttribute('formaction') ||
                    button.form?.getAttribute('action') ||
                    location.href;
                return (
                    location.origin === origin &&
                    (!entryRoute || location.pathname + location.hash.split('?')[0] === entryRoute) &&
                    new URL(action, document.baseURI).origin === origin &&
                    [identity, secret, button].every(
                        (el) => el.isConnected && el.checkVisibility(),
                    ) &&
                    ['text', 'email', 'tel'].includes(identity.type) &&
                    secret.type === 'password' &&
                    !secret.matches('[autocomplete~=new-password i]') &&
                    group(identity) === group(secret) &&
                    group(identity) === group(button) &&
                    (!verifyAccount || identity.value === expected)
                );
            },
            {
                identity,
                secret,
                button,
                origin: new URL(login.entryUrl).origin,
                expected: login.account,
                entryRoute: login.bindEntryRoute
                    ? formUrl.pathname + formUrl.hash.split('?')[0]
                    : null,
                verifyAccount: verb !== 'fill',
            },
        );
        if (!valid) throw Error('当前页面的登录表单或账号与这条用例不一致。');
        return await operate({ identity, secret, button });
    } finally {
        await Promise.allSettled(handles.map((handle) => handle.dispose()));
    }
}
