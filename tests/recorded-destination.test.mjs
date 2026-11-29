import test from 'node:test';
import assert from 'node:assert/strict';
import { HEALTH_EXPECTATIONS } from '../scripts/lib/diagnostics.mjs';
import { lines, expectation } from '../scripts/lib/language.mjs';
import {
    generateRecordedCases,
    restoreNavigationDestinations,
    recordedBusinessEntry,
    assessNavigationHealth,
    canReuseSplitRecordingPage,
} from '../scripts/lib/recording-cases.mjs';

const origin = 'https://navigation.example.test';
const start = origin + '/dashboard';
const end = origin + '/indicators?tab=edit';
const pending = '业务结果待补充（录制时未设置预期）';
const urlCheck = `已到达录制页面「${end}」`;
const areaCheck = '已选中录制区域「Edit Area」';
const legacy = {
    id: 'REC-001',
    steps: `1. 打开网址 ${start}\n2. 展开「Tools」导航菜单\n3. 点击「Indicators」链接\n4. 切换到「Edit Area」区域`,
    data: JSON.stringify({ recordedScene: { kind: 'navigate', account: 'tester' } }),
    expected: [...Object.values(HEALTH_EXPECTATIONS), pending].join('\n'),
};
const next = {
    id: 'REC-002',
    steps: '点击「Add」按钮',
    data: JSON.stringify({
        recordedScene: { kind: 'create', previous: 'REC-001', account: 'tester', url: end },
    }),
};

test('split case handoff requires a completed recorded navigation or its verified new row', () => {
    const from = {
        id: 'REC-001',
        sheet: '测试用例',
        url: start,
        steps: `打开网址 ${start}\n点击「Reports」链接`,
        stepsCompleted: true,
        status: '通过',
        actions: [{ action: 'click', url: end }],
        assertions: [{ kind: 'url', status: '通过' }],
    };
    const to = {
        id: 'REC-002',
        sheet: from.sheet,
        url: end,
        steps: `打开网址 ${end}\n切换到「Edit」区域`,
    };
    const pages = [start, end];
    const reuse = (overrides = {}, target = to, url = end, history = pages) =>
        canReuseSplitRecordingPage({ ...from, ...overrides }, target, url, history, origin);
    assert.equal(reuse(), true);
    assert.equal(reuse({}, to, end + '#elsewhere'), false);
    assert.equal(reuse({}, to, end, []), false);
    assert.equal(reuse({ status: '失败' }), false);
    assert.equal(reuse({ stepsCompleted: false }), false);
    assert.equal(reuse({ steps: '点击「Save」按钮' }), false);
    assert.equal(reuse({}, { ...to, id: 'REC-003' }), false);
    assert.equal(reuse({}, { ...to, steps: `打开网址 ${start}\n切换到「Edit」区域` }), false);
    assert.equal(reuse({ actions: [{ url: start }] }), false);
    assert.equal(canReuseSplitRecordingPage(null, to, end, pages, origin), false);

    const saved = { ...from, url: end, assertions: [{ kind: 'recorded-create', status: '通过' }] };
    const dependent = { ...to, steps: `打开网址 ${end}\n点击本轮刚新增记录的「details」操作图标` };
    assert.equal(canReuseSplitRecordingPage(saved, dependent, end, pages, origin), false);
    assert.equal(
        canReuseSplitRecordingPage(saved, dependent, end, pages, origin, { key: 'A', url: start }),
        false,
    );
    assert.equal(
        canReuseSplitRecordingPage(saved, dependent, end, pages, origin, { key: 'A', url: end }),
        true,
    );
});

test('new recordings derive target URL and final selected area only from pure navigation', () => {
    const click = (role, name, from, to) => ({
        kind: 'click',
        target: { role, name },
        before: { url: from },
        after: { url: to },
    });
    const actions = [
        click('link', 'Indicators', start, origin + '/indicators'),
        click('tab', 'Edit Area', origin + '/indicators', end),
    ];
    const generate = (actions) => generateRecordedCases({ url: start, actions }).cases[0];
    const entry = generate(actions);
    assert.deepEqual(
        lines(entry.expected).filter((text) => expectation(text).kind.startsWith('navigation-')),
        [urlCheck, areaCheck],
    );
    assert.ok(!entry.expected.includes(pending));
    const checkpoint = generate([
        ...actions,
        { kind: 'assert', assertion: 'visible', target: { role: 'heading', name: 'Area ready' } },
    ]);
    assert.ok(checkpoint.expected.includes('录制设置的步骤预期全部满足'));
    assert.ok(!checkpoint.expected.includes(areaCheck));
    assert.ok(generate([click('link', 'Indicators', start, start)]).expected.includes(pending));
    assert.ok(generate([click('link', 'Delete', start, end)]).expected.includes(pending));
    assert.ok(
        generate([...actions, { kind: 'unsupported', reason: 'unknown' }]).expected.includes(
            pending,
        ),
    );
    assert.ok(
        generate([
            click('link', 'Indicators', start, 'https://other.example.test/x'),
        ]).expected.includes(pending),
    );
});

test('old workbooks keep explicit assertions and only use a matching dependent entry as the landing page', () => {
    const input = { ...legacy, expected: legacy.expected + '\n页面显示「Customer count」' };
    const [upgraded] = restoreNavigationDestinations([input, next], origin);
    assert.ok(!upgraded.expected.includes(pending));
    assert.deepEqual(lines(upgraded.expected).slice(-3), [
        '页面显示「Customer count」',
        urlCheck,
        areaCheck,
    ]);
    assert.deepEqual(JSON.parse(upgraded.data).recordedScene.destination, {
        url: end,
        area: 'Edit Area',
        automaticApi: HEALTH_EXPECTATIONS.api,
    });
    const [alone] = restoreNavigationDestinations([input], origin);
    assert.ok(alone.expected.includes(areaCheck));
    assert.ok(!alone.expected.includes(urlCheck));
    for (const different of [
        { recordedScene: { kind: 'create', previous: 'unrelated', account: 'tester', url: end } },
        { recordedScene: { kind: 'create', previous: legacy.id, account: 'other', url: end } },
        {
            recordedScene: {
                kind: 'create',
                previous: legacy.id,
                account: 'tester',
                url: 'https://other.example.test/x',
            },
        },
    ]) {
        const [entry] = restoreNavigationDestinations(
            [input, { ...next, data: JSON.stringify(different) }],
            origin,
        );
        assert.deepEqual(JSON.parse(entry.data).recordedScene.destination, {
            area: 'Edit Area',
            automaticApi: HEALTH_EXPECTATIONS.api,
        });
    }
    assert.deepEqual(
        restoreNavigationDestinations(
            [{ ...legacy, steps: legacy.steps + '\n5. 点击「保存」按钮' }, next],
            origin,
        )[0].expected,
        legacy.expected,
    );
});

test('only autogenerated read diagnostics become informational, and a failed explicit assertion still gates the case', () => {
    const [entry] = restoreNavigationDestinations([legacy, next], origin);
    const api = {
        text: HEALTH_EXPECTATIONS.api,
        kind: 'api',
        status: '失败',
        reason: '400001 No data',
    };
    const result = () => ({
        status: '失败',
        stepsCompleted: true,
        health_checks: [{ ...api }],
        network_errors: [],
        assertions: [
            { kind: 'navigation-url', text: urlCheck, status: '通过' },
            { kind: 'navigation-area', text: areaCheck, status: '通过' },
            { ...api },
        ],
        browser_events: [
            { kind: 'api-body', method: 'GET', status: 200, detail: '400001 No data' },
        ],
    });
    const withExplicit = result();
    withExplicit.assertions.push({ text: '页面显示「badge」', status: '失败', reason: '缺失' });
    assessNavigationHealth(entry, withExplicit);
    assert.equal(withExplicit.status, '失败');
    assert.equal(withExplicit.browser_events[0].severity, 'info');
    assert.match(withExplicit.reason, /badge/);
    for (const patch of [
        { method: 'POST' },
        { kind: 'http', status: 503 },
        { detail: '403001：权限不足' },
        { detail: 'Session expired' },
    ]) {
        const failed = result();
        Object.assign(failed.browser_events[0], patch);
        assessNavigationHealth(entry, failed);
        assert.equal(failed.status, '失败');
        assert.equal(failed.browser_events[0].severity, undefined);
    }
    const silent = result();
    assessNavigationHealth({ ...entry, data: next.data }, silent);
    assert.equal(silent.status, '失败');
    assert.equal(silent.browser_events[0].severity, undefined);
    const pending = result();
    pending.status = '部分验证';
    Object.assign(pending.health_checks[0], {
        status: '未验证',
        reason: '有接口请求未观察到成功响应。',
    });
    Object.assign(pending.assertions.at(-1), pending.health_checks[0]);
    assessNavigationHealth(entry, pending);
    assert.equal(pending.status, '部分验证');
    assert.equal(pending.health_checks[0].status, '未验证');
});

test('business entry stores the clicked destination, preserves later tabs and requires a linked business test', () => {
    const [old] = restoreNavigationDestinations([legacy, next], origin);
    const plan = recordedBusinessEntry(old, next, origin);
    assert.equal(plan.url, end);
    assert.deepEqual(plan.prefix, lines(legacy.steps).slice(0, 3));
    assert.equal(plan.anchor, 'Edit Area');
    const auto = { ...old, title: '区域切换' };
    assert.equal(recordedBusinessEntry(auto, next, origin).resetAtEntry, true);
    for (const overrides of [{ title: 'Edit Area' }, { preconditions: '页面显示「Tools」' }])
        assert.equal(
            recordedBusinessEntry({ ...auto, ...overrides }, next, origin).resetAtEntry,
            false,
        );
    assert.equal(recordedBusinessEntry(old, null, origin), null);
    assert.equal(
        recordedBusinessEntry(
            { ...old, expected: old.expected + '\n页面显示「Tools」' },
            next,
            origin,
        ),
        null,
    );
    assert.equal(
        recordedBusinessEntry(
            { ...old, steps: old.steps + '\n检查步骤预期：页面显示「Tools」' },
            next,
            origin,
        ),
        null,
    );
    const direct = origin + '/indicators#list';
    const captured = generateRecordedCases({
        url: start,
        actions: [
            {
                kind: 'click',
                target: { role: 'link', name: 'Indicators' },
                before: { url: start },
                after: { url: direct },
            },
            {
                kind: 'click',
                target: { role: 'tab', name: 'Edit Area' },
                before: { url: direct },
                after: { url: end },
            },
        ],
    }).cases[0];
    const scene = JSON.parse(captured.data).recordedScene;
    assert.equal(scene.menuEntry.url, direct);
    const business = {
        ...next,
        data: JSON.stringify({
            recordedScene: {
                kind: 'create',
                previous: captured.id,
                account: scene.account,
                url: end,
            },
        }),
    };
    assert.equal(recordedBusinessEntry(captured, business, origin).url, direct);
    assert.equal(
        recordedBusinessEntry(
            { ...captured, steps: captured.steps.replace('Indicators', 'Another menu') },
            business,
            origin,
        ),
        null,
    );
    for (const url of ['https://other.example/entry', origin + '/entry#/page?access_token=fake']) {
        const bad = {
            ...captured,
            data: JSON.stringify({
                recordedScene: { ...scene, menuEntry: { ...scene.menuEntry, url } },
            }),
        };
        assert.equal(recordedBusinessEntry(bad, business, origin), null);
    }
});
