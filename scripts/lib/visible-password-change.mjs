import { passwordFormGroups, waitForRecordedPassword } from './recorded-password-input.mjs';
import { withRecordedLoginForm } from './login-form.mjs';
import { hasReplayPasswordSource, takeReplayPassword } from './interactive-replay.mjs';

// Keep element references inside the original document. Only the values explicitly supplied by
// the operator travel into the page. Values read from its inputs never travel back to Falcon.
function recordedSubmit(page, scenario) {
    const { submit } = scenario.change;
    const dialog = scenario.openers?.at(-1)?.dialog;
    let scope = page;
    if (dialog || submit.scope === 'dialog') {
        const dialogs = page.getByRole('dialog').or(page.getByRole('alertdialog'));
        scope = dialog
            ? page
                  .getByRole('dialog', { name: dialog, exact: true })
                  .or(page.getByRole('alertdialog', { name: dialog, exact: true }))
                  .or(
                      dialogs.filter({
                          has: page.getByRole('heading', { name: dialog, exact: true }),
                      }),
                  )
            : dialogs;
        scope = scope.filter({ visible: true });
    }
    return scope.getByRole('button', { name: submit.name, exact: true }).filter({ visible: true });
}

async function bindChangeForm(page, scenario, origin) {
    const { change } = scenario;
    const submit = recordedSubmit(page, scenario);
    await submit.first().waitFor();
    const reader = await page.evaluateHandle(`(${passwordFormGroups})`);
    let button;
    try {
        if ((await submit.count()) !== 1) throw Error('改密提交按钮无法唯一定位。');
        button = await submit.elementHandle();
        return await page.evaluateHandle(
            ({ reader, button, fields, origin, inDialog }) => {
                const boundary = inDialog
                    ? button.closest('dialog,[role=dialog],[role=alertdialog]')
                    : document;
                const groups = () =>
                    reader().filter(
                        (group) =>
                            group.fields.length === fields[0].count &&
                            group.fields.every((input) => boundary?.contains(input)),
                    );
                const matches = groups();
                if (matches.length !== 1)
                    throw Error('当前页面的密码框与录制不符，无法唯一定位表单。');
                const { scope, fields: inputs } = matches[0];
                const byRole = Object.fromEntries(
                    fields.map(({ role, position }) => [role, inputs[position - 1]]),
                );
                const scoped = (element) =>
                    element.form ||
                    element.closest('form,[role=form],[role=dialog],[role=alertdialog],dialog') ||
                    document;
                function validate() {
                    const current = groups();
                    if (
                        location.origin !== origin ||
                        current.length !== 1 ||
                        current[0].scope !== scope ||
                        !button?.isConnected ||
                        !button.checkVisibility() ||
                        scoped(button) !== scope ||
                        !inputs.every(
                            (el, i) => el.type === 'password' && el === current[0].fields[i],
                        )
                    )
                        throw Error('改密表单已变化，无法核实录制的密码框或提交按钮。');
                    const action =
                        button.getAttribute('formaction') ||
                        button.form?.getAttribute('action') ||
                        location.href;
                    if (new URL(action, document.baseURI).origin !== origin)
                        throw Error('改密表单的提交地址不属于当前项目。');
                }
                validate();
                function set(element, value) {
                    const setter = Object.getOwnPropertyDescriptor(
                        HTMLInputElement.prototype,
                        'value',
                    ).set;
                    element.focus();
                    setter.call(element, value);
                    element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                    element.dispatchEvent(new Event('change', { bubbles: true }));
                    validate();
                    if (element.value !== value) throw Error('页面没有保留密码输入，请核对表单。');
                }
                return {
                    validate,
                    field(role) {
                        validate();
                        return byRole[role];
                    },
                    fill(role, value) {
                        validate();
                        set(byRole[role], value);
                    },
                    confirm() {
                        validate();
                        if (!byRole.new.value) throw Error('新密码框为空，请核对表单。');
                        set(byRole.confirm, byRole.new.value);
                    },
                    checkSubmit(element, expected) {
                        validate();
                        if (
                            element !== button ||
                            !byRole.new.value ||
                            byRole.new.value !== byRole.confirm.value ||
                            (expected !== undefined && byRole.new.value !== expected)
                        )
                            throw Error('改密提交控件或两次密码输入已变化，请核对表单。');
                    },
                };
            },
            {
                reader,
                button,
                fields: change.fields,
                origin,
                inDialog: change.submit.scope === 'dialog' || !!scenario.openers?.at(-1)?.dialog,
            },
        );
    } finally {
        await button?.dispose();
        await reader.dispose();
    }
}

export class VisiblePasswordChange {
    constructor(scenario, config, rowKey) {
        this.scenario = scenario;
        this.origin = new URL(scenario.entryUrl).origin;
        this.config = config;
        this.rowKey = rowKey;
    }

    async input(page, step, spec) {
        const { login, change } = this.scenario;
        if (new URL(page.url()).origin !== this.origin) throw Error('密码输入页面不属于当前项目。');
        if (login?.field.step === step) {
            const account = this.config.replayLoginUser || this.config.user;
            if (this.config.fixedLoginPassword && this.config.privatePasswordRow === this.rowKey) {
                if (!account || this.loginInput?.value !== account) throw Error('登录账号与本次回放不一致。');
                await withRecordedLoginForm(page, {
                    entryUrl: this.scenario.entryUrl, bindEntryRoute: true,
                    account, accountField: login.account.name, submit: login.submit.name,
                }, 'click', async ({ secret }) => {
                    const value = await takeReplayPassword(this.origin, this.rowKey, 'currentPassword');
                    if (!value) throw Error('无法取得此用例的登录旧密码。');
                    await secret.fill(value);
                });
            } else {
                await waitForRecordedPassword(page, spec.position, spec.count, 'current', this.origin, undefined, account);
            }
            this.interactiveLogin = true;
            return;
        }
        const field = change.fields.find((f) => f.step === step);
        if (
            !field ||
            field.role !== spec.purpose ||
            field.count !== spec.count ||
            field.position !== spec.position
        )
            throw Error('密码用途或位置与录制不一致。');
        this.form ??= await bindChangeForm(page, this.scenario, this.origin);
        if (field.role === 'confirm') {
            if (!this.newEntered) throw Error('尚未填写本次回放的新密码。');
            await this.form.evaluate((form) => form.confirm());
            if (this.config.confirmedNewPassword) {
                const target = await this.form.evaluateHandle((form) => form.field('confirm'));
                try {
                    await waitForRecordedPassword(page, field.position, field.count, 'confirm', this.origin, target, this.config.user);
                } finally {
                    await target.dispose();
                }
            }
            return;
        }
        if (field.role === 'new' && this.config.confirmedNewPassword) {
            await this.form.evaluate((form, value) => form.fill('new', value), this.config.confirmedNewPassword);
            this.newEntered = true;
            return;
        }
        const prepared =
            this.config.privatePasswordRow === this.rowKey && hasReplayPasswordSource();
        if (
            prepared &&
            !(this.scenario.kind === 'first-login'
                ? this.interactiveLogin && field.role === 'new'
                : !this.config.freshSession && this.config.authenticated)
        ) {
            throw Error(
                '尚未验证当前网页的登录态。请登录此项目并配置登录成功标记，然后重新开始改密。',
            );
        }
        const secret = prepared
            ? await takeReplayPassword(this.origin, this.rowKey, field.binding)
            : null;
        if (prepared && (typeof secret !== 'string' || !secret.length))
            throw Error('本次运行未取得所选用例的私密输入，请重新开始改密。');
        if (typeof secret === 'string' && secret.length) {
            await this.form.evaluate((form, { role, secret }) => form.fill(role, secret), {
                role: field.role,
                secret,
            });
        } else {
            const target = await this.form.evaluateHandle(
                (form, role) => form.field(role),
                field.role,
            );
            try {
                await waitForRecordedPassword(
                    page,
                    field.position,
                    field.count,
                    field.role,
                    this.origin,
                    target,
                );
                await this.form.evaluate((form) => form.validate());
            } finally {
                await target.dispose();
            }
        }
        if (field.role === 'new') this.newEntered = true;
    }

    async submitButton(page) {
        if (!this.form) throw Error('尚未填写本次回放的改密表单。');
        const locator = recordedSubmit(page, this.scenario);
        if ((await locator.count()) !== 1) throw Error('改密提交按钮无法唯一定位。');
        const button = await locator.elementHandle();
        try {
            await this.form.evaluate(
                (form, { button, expected }) => form.checkSubmit(button, expected),
                { button, expected: this.config.confirmedNewPassword },
            );
            return button;
        } catch (error) {
            await button?.dispose();
            throw error;
        }
    }

    async dispose() {
        await this.form?.dispose().catch(() => {});
    }
}
