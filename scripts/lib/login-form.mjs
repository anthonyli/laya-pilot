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
