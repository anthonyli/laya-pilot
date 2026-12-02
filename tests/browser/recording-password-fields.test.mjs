import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';
import { captureRecording } from '../../scripts/lib/recording-capture.mjs';
import { generateRecordedCases } from '../../scripts/lib/recording-cases.mjs';
import { compilePasswordChangeScenario } from '../../scripts/lib/password-change-scenario.mjs';
import {
    passwordForm,
    resolvePasswordField,
} from '../../scripts/lib/recording-password-fields.mjs';

test('same-page sign-in then two indistinguishable password fields: confirm roles at finish', async (t) => {
    const server = http.createServer((_, res) =>
        res.writeHead(200, { 'content-type': 'text/html' }).end(`
        <form id="login"><input placeholder="Enter the login account"><input type="password"><button>Login</button></form>
        <form id="change" hidden><input type="password"><input type="password"><button>Modify</button></form>
        <script>
        login.onsubmit=e=>{e.preventDefault();login.hidden=true;change.hidden=false};
        change.onsubmit=e=>{e.preventDefault();change.hidden=true};
        </script>`),
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
    });
    let calls = 0;
    const recorded = await captureRecording({
        playwright: { chromium },
        headless: true,
        url: 'http://127.0.0.1:' + server.address().port,
        decideRecordingField: () => {
            calls++;
            throw Error('no discriminating evidence');
        },
        async onReady(page) {
            await page.getByPlaceholder('Enter the login account').fill('sample-account');
            await page.locator('#login input[type=password]').fill('fixture-current-secret');
            await page.getByRole('button', { name: 'Login' }).click();
            await page.locator('#change input').nth(0).fill('fixture-next-secret');
            await page.locator('#change input').nth(1).fill('fixture-next-secret');
            await page.getByRole('button', { name: 'Modify' }).click();
            await page.getByRole('button', { name: '完成录制' }).click();
            await page
                .getByRole('group', { name: /第 1\/2 个密码框/ })
                .getByRole('radio', { name: '新密码', exact: true })
                .check();
            await page
                .getByRole('group', { name: /第 2\/2 个密码框/ })
                .getByRole('radio', { name: '确认新密码', exact: true })
                .check();
            await page.getByRole('button', { name: '保存用途并完成' }).click();
        },
    });
    assert.equal(calls, 0);
    assert.deepEqual(
        recorded.actions.flatMap((a) => (a.passwordField ? [a.passwordField] : [])),
        [
            { position: 1, count: 1, purpose: 'current', source: 'rule' },
            { position: 1, count: 2, purpose: 'new', source: 'user' },
            { position: 2, count: 2, purpose: 'confirm', source: 'user' },
        ],
    );
    assert.ok(recorded.actions.every((a) => a.kind !== 'check'));
    assert.doesNotMatch(JSON.stringify(recorded), /fixture-(?:current|next)-secret/);
    const exported = generateRecordedCases(recorded);
    assert.equal(exported.cases.length, 1);
    const scenario = compilePasswordChangeScenario(exported.cases[0], {
        origin: recorded.url,
        recordedPages: exported.pages,
    });
    assert.equal(scenario.kind, 'first-login');
    assert.deepEqual(
        scenario.change.fields.map((field) => field.binding),
        ['newPassword', 'newPassword'],
    );
});

test('only categorical metadata enters the recording decision and a weak decision needs review', async () => {
    const form = passwordForm({
        position: 1,
        fields: [['replacement', 'sensitive-label'], ['confirm']],
        form: ['change', 'sensitive-button'],
        hasIdentity: false,
        other: 'private',
    });
    const choose = async (state) => {
        assert.doesNotMatch(state, /sensitive|private/);
        return {
            choice: '新密码',
            probabilities: { 当前密码: 0.05, 新密码: 0.9, 确认新密码: 0.05, 无法判断: 0 },
        };
    };
    assert.deepEqual(await resolvePasswordField(form, choose), {
        position: 1,
        count: 2,
        purpose: 'new',
        source: 'model',
    });
    assert.equal((await resolvePasswordField(form)).source, 'review');
    assert.equal(
        (
            await resolvePasswordField(form, async () => {
                throw Error('unavailable');
            })
        ).source,
        'review',
    );
    assert.equal(
        (
            await resolvePasswordField(form, async () => ({
                choice: '新密码',
                probabilities: { 当前密码: 0, 新密码: 0.51, 确认新密码: 0.49, 无法判断: 0 },
            }))
        ).source,
        'review',
    );
    const alternatives = {
        position: 2,
        fields: [['current'], ['new'], ['new', 'confirm']],
        form: ['change'],
    };
    const never = () => {
        throw Error('unexpected call');
    };
    const resolved = await Promise.all(
        [1, 2, 3].map((position) => resolvePasswordField({ ...alternatives, position }, never)),
    );
    assert.deepEqual(
        resolved.map((x) => [x.purpose, x.source]),
        [
            ['current', 'rule'],
            ['new', 'rule'],
            ['confirm', 'rule'],
        ],
    );
});

test('record a weakly labelled form through the provider, and preserve pending review when disabled', async (t) => {
    const html =
        '<form><label>Replacement for private-marker<input type="password"></label><label>Confirm new password<input type="password"></label><button>Change</button></form>';
    const server = http.createServer((_, res) =>
        res.writeHead(200, { 'content-type': 'text/html' }).end(html),
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
    });
    const url = 'http://127.0.0.1:' + server.address().port;
    let calls = 0;
    for (const enabled of [true, false]) {
        const recording = await captureRecording({
            playwright: { chromium },
            url,
            headless: true,
            decideRecordingField: enabled
                ? async (state) => {
                      assert.doesNotMatch(state, /private-marker|fixture-credential|127\.0\.0\.1/);
                      assert.match(state, /替换/);
                      calls++;
                      return {
                          choice: '新密码',
                          probabilities: {
                              当前密码: 0.02,
                              新密码: 0.93,
                              确认新密码: 0.03,
                              无法判断: 0.02,
                          },
                      };
                  }
                : undefined,
            async onReady(page) {
                await page.locator('input').nth(0).fill('fixture-credential');
                await page.locator('input').nth(1).fill('fixture-credential');
                await page.getByRole('button', { name: '完成录制' }).click();
            },
        });
        assert.equal(calls, 1);
        assert.doesNotMatch(JSON.stringify(recording), /fixture-credential|private-marker/);
        assert.deepEqual(
            recording.actions
                .filter((a) => a.passwordField)
                .map((a) => [a.passwordField.purpose, a.passwordField.source]),
            [
                [enabled ? 'new' : 'unknown', enabled ? 'model' : 'review'],
                ['confirm', 'rule'],
            ],
        );
    }
});

test('guided replay scopes eligible password inputs and rejects an ambiguous second form', async (t) => {
    const { waitForRecordedPassword, passwordFormGroups } =
        await import('../../scripts/lib/recorded-password-input.mjs');
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
        <form><input type="password" placeholder="Current password"></form>
        <div role="dialog"><div role="form">
          <input type="password" readonly><input type="password" aria-hidden="true">
          <label>One-time code<input type="password"></label><input type="password" name="apiKey">
          <input id="showing" type="text" aria-label="New password"><input id="again" type="password" autocomplete="new-password">
        </div></div>`);
    assert.deepEqual(
        await page.evaluate(`(${passwordFormGroups})().map(g => g.fields.length)`),
        [1, 2],
    );
    const step = waitForRecordedPassword(page, 2, 2, 'confirm');
    const done = page.getByRole('button', { name: '已填写，继续' });
    await done.waitFor();
    assert.equal(
        await page.locator('#again').evaluate((el) => el === document.activeElement),
        true,
    );
    await page.locator('#again').evaluate((el) => (el.type = 'text'));
    await page.locator('#again').fill('fixture-replay');
    await done.click();
    await step;
    await page.locator('form').evaluate((el) => {
        const i = document.createElement('input');
        i.type = 'password';
        el.append(i);
    });
    await assert.rejects(waitForRecordedPassword(page, 1, 2, 'new'), /无法唯一定位/);
});

test('captures an account-page dialog opener, three password roles and an explicit save checkpoint', async (t) => {
    const server = http.createServer((_req, res) =>
        res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' }).end(`
        <button id="options">Préférences</button>
        <dialog aria-label="Sécurité"><form>
        <input type="password" aria-label="Current password" autocomplete="current-password">
        <input type="password" aria-label="New password" autocomplete="new-password">
        <input type="password" aria-label="Confirm password" autocomplete="new-password">
        <button>Enregistrer</button></form></dialog>
        <p id="saved" hidden>Paramètres enregistrés</p>
        <script>
        const panel=document.querySelector('dialog');
        options.onclick=()=>panel.showModal();
        document.querySelector('form').onsubmit=e=>{e.preventDefault();panel.close();saved.hidden=false};
        </script>`),
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
    });
    const recorded = await captureRecording({
        playwright: { chromium },
        headless: true,
        url: `http://127.0.0.1:${server.address().port}/espace`,
        async onReady(page) {
            await page.getByRole('button', { name: 'Préférences' }).click();
            await page.getByLabel('Current password', { exact: true }).fill('local-current-secret');
            await page.getByLabel('New password', { exact: true }).fill('local-new-secret');
            await page.getByLabel('Confirm password', { exact: true }).fill('local-new-secret');
            await page.getByRole('button', { name: 'Enregistrer' }).click();
            await page.getByRole('button', { name: '添加检查点' }).click();
            await page.getByText('Paramètres enregistrés', { exact: true }).click();
            await page.getByRole('button', { name: '完成录制' }).click();
        },
    });
    for (const splitCases of [false, true]) {
        const result = generateRecordedCases(recorded, { splitCases });
        assert.equal(result.cases.length, 1);
        const scenario = compilePasswordChangeScenario(result.cases[0], {
            origin: recorded.url,
            recordedPages: result.pages,
        });
        assert.equal(scenario?.kind, 'change-password');
        assert.equal(scenario.openers[0]?.name, 'Préférences');
        assert.equal(scenario.openers[0]?.dialog, 'Sécurité');
        assert.deepEqual(
            scenario.change.fields.map((field) => field.binding),
            ['currentPassword', 'newPassword', 'newPassword'],
        );
        assert.deepEqual(scenario.success, [
            { kind: 'visible', target: 'Paramètres enregistrés', scope: 'page' },
        ]);
        assert.doesNotMatch(JSON.stringify(result), /local-(?:current|new)-secret/);
    }
});
