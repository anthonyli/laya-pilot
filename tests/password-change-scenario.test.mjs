import assert from 'node:assert/strict';
import test from 'node:test';
import { generateRecordedCases, recordedPasswordStep } from '../scripts/lib/recording-cases.mjs';
import { compilePasswordChangeScenario } from '../scripts/lib/password-change-scenario.mjs';

const origin = 'https://identity.example.test';
const entry = origin + '/session/start';
const landing = origin + '/signed-in/home';
const accountLiteral = 'recorded-identity-307';
const field = (step, purpose, position, count, source = 'rule') => ({
    step,
    purpose,
    position,
    count,
    source,
});
const phrase = (passwordField) => recordedPasswordStep({ passwordField });
const request = (method, endpoint, status = 200) => ({ method, endpoint, status, outcome: '完成' });
function orderedRow() {
    const fields = [
        field(2, 'current', 1, 1),
        field(4, 'new', 2, 2, 'user'),
        field(5, 'confirm', 1, 2, 'model'),
    ];
    const steps = [
        `在「Identifiant」输入框中输入「${accountLiteral}」`,
        phrase(fields[0]),
        '点击「Continuer」按钮',
        phrase(fields[1]),
        phrase(fields[2]),
        '在弹窗中点击标签为「Enregistrer」的按钮',
    ];
    return {
        id: 'REC-004',
        steps: steps.join('\n'),
        url: entry,
        data: JSON.stringify({ recordedEntry: { url: entry }, recordedPasswordFields: fields }),
        expected: '已到达录制页面「' + landing + '」',
        clickSteps: [
            { index: 3, step: steps[2], requests: [request('POST', origin + '/identity/session')] },
            {
                index: 6,
                step: steps[5],
                requests: [request('PATCH', origin + '/self/security', 204)],
            },
        ],
    };
}
function compile(row, pages) {
    return compilePasswordChangeScenario(row, { origin, recordedPages: pages });
}
test('compiles recorded form roles, reordered positions, names, scope and per-submit evidence', () => {
    const scenario = compile(orderedRow(), [entry, landing]);
    assert.equal(scenario.kind, 'first-login');
    assert.equal(scenario.entryUrl, entry);
    assert.equal(scenario.landingUrl, landing);
    assert.deepEqual(scenario.login.account, {
        step: 1,
        name: 'Identifiant',
        role: 'textbox',
        scope: 'page',
    });
    assert.equal(scenario.login.field.binding, 'currentPassword');
    assert.deepEqual(scenario.login.submit, {
        step: 3,
        name: 'Continuer',
        role: 'button',
        scope: 'page',
        requests: [{ method: 'POST', endpoint: origin + '/identity/session', status: 200 }],
    });
    assert.deepEqual(scenario.change.fields, [
        { step: 4, role: 'new', position: 2, count: 2, binding: 'newPassword' },
        { step: 5, role: 'confirm', position: 1, count: 2, binding: 'newPassword' },
    ]);
    assert.deepEqual(scenario.change.submit, {
        step: 6,
        name: 'Enregistrer',
        role: 'button',
        scope: 'dialog',
        requests: [{ method: 'PATCH', endpoint: origin + '/self/security', status: 204 }],
    });
    assert.deepEqual(scenario.success, [{ kind: 'navigation-url', target: landing }]);
    assert.ok(!JSON.stringify(scenario).includes(accountLiteral));
});
test('rejects mismatched evidence, role collisions, unfinished steps and cross-site routing', () => {
    const mutations = [
        (row) => (row.steps = row.steps.replace('共 2 个密码框', '共 5 个密码框')),
        (row) => (row.steps += '\n点击「删除条目」按钮'),
        (row) => (row.steps = row.steps.replace('确认密码', '新密码')),
        (row) => (row.data = row.data.replace('"source":"model"', '"source":"review"')),
        (row) => (row.url = origin + '/different'),
        (row) => (row.expected = '已到达录制页面「https://outside.test/end」'),
        (row) => (row.expected = '已到达录制页面「' + entry + '?sessionId=private」'),
        (row) => (row.expected = '页面显示「欢迎 ' + accountLiteral + '」'),
        (row) => (row.clickSteps[1].step = '点击「Unrelated」按钮'),
        (row) => row.clickSteps[1].requests.push(request('POST', 'https://outside.test/write')),
        (row) => (row.steps = row.steps.replace('点击「Continuer」按钮', '点击「Continuer」链接')),
    ];
    for (const mutate of mutations) {
        const row = orderedRow();
        mutate(row);
        assert.equal(compile(row), null);
    }
    assert.equal(compile(orderedRow(), [entry]), null);
});
function recording(options = {}) {
    const { session = true, current = false, samePage = false, withCheckpoint = false } = options;
    const start = session ? entry : origin + '/settings/#/security';
    const before = { url: start },
        after = { url: samePage ? start : landing };
    const fieldAction = (role, position, count) => ({
        kind: 'unsupported',
        reason: 'sensitive',
        passwordField: {
            purpose: role,
            position,
            count,
            source: 'user',
            value: 'never-export-this',
        },
        before,
        after: before,
    });
    const click = (name, after, method, path) => ({
        kind: 'click',
        target: { role: 'button', name },
        before,
        after,
        clickRequests: [request(method, origin + path)],
    });
    const count = current ? 3 : 2;
    return {
        url: start,
        pages: samePage ? [start] : [start, landing],
        actions: [
            { kind: 'goto', url: start },
            ...(session
                ? [
                      {
                          kind: 'fill',
                          value: accountLiteral,
                          target: { name: '员工编号', role: 'textbox' },
                          before,
                          after: before,
                      },
                      fieldAction('current', 1, 1),
                      click('登录', before, 'POST', '/api/session'),
                  ]
                : []),
            ...(current ? [fieldAction('current', 2, count)] : []),
            fieldAction('new', 1, count),
            fieldAction('confirm', count, count),
            click('修改', after, 'POST', '/api/profile/confirm'),
            ...(withCheckpoint
                ? [
                      {
                          kind: 'assert',
                          assertion: 'visible',
                          target: { name: '密码已更新', role: 'status' },
                          before: after,
                          after,
                      },
                  ]
                : []),
        ],
    };
}
test('new ordered and split exports keep login and password change together and record observed landing', () => {
    for (const splitCases of [false, true]) {
        const capture = recording();
        const result = generateRecordedCases(capture, { splitCases });
        assert.equal(result.cases.length, 1);
        const [row] = result.cases;
        assert.equal(result.requiresWrite, true);
        assert.equal(row.title, '修改密码');
        assert.ok(!JSON.stringify(row).includes('never-export-this'));
        const compiled = compile(row, result.pages);
        assert.equal(compiled.kind, 'first-login');
        assert.equal(compiled.login.account.step, 2);
        assert.equal(compiled.landingUrl, landing);
        assert.equal(compiled.change.submit.requests[0].method, 'POST');
    }
});
test('single-form captures compile with optional current password, same page success, and hash routes', () => {
    for (const current of [false, true]) {
        const capture = recording({
            session: false,
            current,
            samePage: true,
            withCheckpoint: true,
        });
        const { cases, pages } = generateRecordedCases(capture);
        const scenario = compile(cases[0], pages);
        assert.equal(scenario.kind, 'change-password');
        assert.equal(scenario.entryUrl, capture.url);
        assert.equal(scenario.login, null);
        assert.equal(scenario.landingUrl, null);
        assert.deepEqual(
            scenario.change.fields.map((f) => f.binding),
            [...(current ? ['currentPassword'] : []), 'newPassword', 'newPassword'],
        );
        assert.deepEqual(scenario.success, [
            { kind: 'visible', target: '密码已更新', scope: 'page' },
        ]);
    }
});
test('recording unrelated business actions does not turn them into a password-only scenario', () => {
    const capture = recording();
    const state = { url: landing };
    capture.actions.push({
        kind: 'click',
        target: { name: '删除', role: 'button' },
        before: state,
        after: state,
    });
    const { cases } = generateRecordedCases(capture);
    assert.ok(cases.every((row) => JSON.parse(row.data).recordedScene.kind !== 'password-change'));
});

test('an opener must have a recorded matching transition, no writes, and a dialog-scoped submit', () => {
    const capture = recording({
        session: false,
        current: true,
        samePage: true,
        withCheckpoint: true,
    });
    const closed = { url: capture.url, dialogs: [] },
        open = { url: capture.url, dialogs: ['Security settings'] };
    const opener = {
        kind: 'click',
        target: { role: 'button', name: 'Preferences' },
        before: closed,
        after: open,
        clickRequests: [],
    };
    capture.actions.splice(1, 0, opener);
    for (const action of capture.actions.slice(2)) {
        action.before = open;
        if (action.kind === 'click') action.target.scope = '弹窗';
    }
    const [row] = generateRecordedCases(capture).cases;
    assert.equal(compile(row).openers[0].name, 'Preferences');
    for (const mutate of [
        (c) => {
            const d = JSON.parse(c.data);
            delete d.recordedPasswordFormOpeners;
            c.data = JSON.stringify(d);
        },
        (c) => {
            c.clickSteps[0].requests.push(request('POST', origin + '/unrelated'));
        },
        (c) => {
            c.steps = c.steps.replace('在弹窗中点击', '点击');
        },
    ]) {
        const changed = structuredClone(row);
        mutate(changed);
        assert.equal(compile(changed), null);
    }
    opener.clickRequests.push(request('DELETE', origin + '/unrelated'));
    assert.ok(
        generateRecordedCases(capture).cases.every(
            (c) => JSON.parse(c.data).recordedScene.kind !== 'password-change',
        ),
    );
});
