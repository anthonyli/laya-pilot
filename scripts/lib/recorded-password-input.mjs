// Serialized into both the recorder and the visible replay. Never inspect field values here.
export function passwordFormGroups(knownFields) {
    const groups = new Map();
    for (const el of document.querySelectorAll('input')) {
        if (
            !['password', 'text'].includes(el.type) ||
            el.matches(':disabled,[aria-disabled=true],[readonly],[aria-readonly=true]') ||
            el.closest('[inert],[aria-hidden=true]') ||
            !el.getClientRects().length ||
            getComputedStyle(el).visibility !== 'visible'
        )
            continue;
        const labelledBy = (el.getAttribute('aria-labelledby') || '')
            .split(/\s+/)
            .map((id) => id && el.getRootNode().getElementById(id)?.textContent);
        const hints = [
            el.name,
            el.id,
            el.autocomplete,
            el.placeholder,
            el.getAttribute('aria-label'),
            ...[...(el.labels || [])].map((label) => label.textContent),
            ...labelledBy,
        ].join(' ');
        if (
            /one[-_ ]?time|(?:^|[^a-z])(?:otp|mfa|2fa|totp)(?:[^a-z]|$)|verification.?code|authenticator.?code|captcha|token|api.?key|secret.?key|credit.?card|cvv|cvc|cc-|验证码|动态(?:码|口令)|密钥|银行卡/i.test(
                hints,
            )
        )
            continue;
        if (el.type === 'password') knownFields?.add(el);
        else if (!knownFields?.has(el) && !/password|passwd|密码|口令/i.test(hints)) continue;
        const scope =
            el.form ||
            el.closest('[role=form],[role=dialog],[role=alertdialog],dialog') ||
            document;
        if (!groups.has(scope)) groups.set(scope, []);
        groups.get(scope).push(el);
    }
    return [...groups].map(([scope, fields]) => ({ scope, fields }));
}

export async function waitForRecordedPassword(page, position, count, purpose, origin, target, account, loginButton) {
    const labels = { current: '当前密码', new: '新密码', confirm: '确认密码' };
    const label = labels[purpose];
    if (
        !label ||
        !Number.isSafeInteger(count) ||
        !Number.isSafeInteger(position) ||
        position < 1 ||
        position > count
    )
        throw Error('录制的密码框位置无效。');
    // After login the same document may replace its form asynchronously.
    await page.waitForFunction(
        `(${passwordFormGroups})().some(group => group.fields.length === ${count})`,
    );
    const groupReader = await page.evaluateHandle(`(${passwordFormGroups})`);
    try {
        const result = await page.evaluate(
            ({ position, count, label, readGroups, origin, target, account, loginButton }) => {
                const knownFields = new WeakSet();
                const candidates = () =>
                    readGroups(knownFields)
                        .map((group) => group.fields)
                        .filter((fields) => fields.length === count && (!target || fields[position - 1] === target));
                const forms = candidates();
                if (forms.length !== 1) return '当前页面的密码框与录制不符，无法唯一定位表单。';
                const field = forms[0][position - 1];
                const trustedForm = () => {
                    if (!origin) return true;
                    if (location.origin !== origin) return false;
                    const actions = [field.form?.action || location.href];
                    for (const button of document.querySelectorAll('[formaction]')) {
                        if (field.form && button.form === field.form)
                            actions.push(button.getAttribute('formaction'));
                    }
                    return actions.every(
                        (action) => new URL(action, document.baseURI).origin === origin,
                    );
                };
                if (!trustedForm()) return '密码表单或其提交地址不属于当前项目。';
                const panel = document.createElement('aside');
                const shadow = panel.attachShadow({ mode: 'open' });
                const style = document.createElement('style');
                style.textContent =
                    ':host{position:fixed;inset:auto 12px 12px auto;z-index:2147483647;background:#192536;color:white;padding:12px;border-radius:8px;font:14px system-ui} button{margin-inline-start:8px;font:inherit}';
                const hint = document.createElement('span');
                hint.setAttribute('role', 'status');
                const confirmSubmission = Boolean(target && label === '确认密码');
                hint.textContent = (account ? '账号 ' + account + ' · ' : '') + (confirmSubmission
                    ? '已填写新密码和确认密码，请核对后提交。'
                    : '请在页面第 ' + position + ' 个密码框中输入' + label + '。');
                const done = document.createElement('button');
                done.type = 'button';
                done.textContent = confirmSubmission ? '确认提交' : '已填写，继续';
                const cancel = document.createElement('button');
                cancel.type = 'button';
                cancel.textContent = '取消回放';
                shadow.append(style, hint, done, cancel);
                (field.closest('dialog:modal') || document.body).append(panel);
                field.focus();
                return new Promise((resolve) => {
                    function finish(message) {
                        clearTimeout(timer);
                        listeners.abort();
                        panel.remove();
                        resolve(message);
                    }
                    const listeners = new AbortController();
                    const timer = setTimeout(() => finish('密码输入等待超时。'), 300000);
                    cancel.onclick = (event) => {
                        if (event.isTrusted) finish('已取消密码输入。');
                    };
                    const confirm = (event) => {
                        if (!event.isTrusted) return;
                        const matches = candidates();
                        if (matches.length !== 1 || matches[0][position - 1] !== field)
                            return finish('密码表单已变化，请核对当前页面。');
                        if (!trustedForm()) return finish('密码表单或其提交地址不属于当前项目。');
                        if (!field.value.length) {
                            hint.textContent = '请先在页面填写' + label + '。';
                            field.focus();
                            return;
                        }
                        finish('');
                    };
                    done.onclick = confirm;
                    if (loginButton) {
                        // Forward a native login click or Enter to the recorded submit step exactly once.
                        const nativeSubmit = (event) => {
                            if (!event.isTrusted) return;
                            event.preventDefault();
                            event.stopImmediatePropagation();
                            confirm(event);
                        };
                        const options = { capture: true, signal: listeners.signal };
                        window.addEventListener('click', event => {
                            if (event.composedPath().includes(loginButton)) nativeSubmit(event);
                        }, options);
                        window.addEventListener('keydown', event => {
                            if (event.target === field && event.key === 'Enter' && !event.isComposing)
                                nativeSubmit(event);
                        }, options);
                    }
                });
            },
            { position, count, label, readGroups: groupReader, origin, target, account, loginButton },
        );
        if (result) throw Error(result);
    } finally {
        await groupReader.dispose();
    }
}
