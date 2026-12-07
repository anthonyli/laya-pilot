import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeLoad } from '../scripts/lib/load-report.mjs';
import { schedulePhase } from '../scripts/lib/load-plan.mjs';

test('throughput excludes late completions; SLA averages successes and preserves failed and missing samples', () => {
    const step = { index: 1, name: 'Search', slaSeconds: 5, thinkSeconds: 60 };
    const result = {
        concurrency: 3,
        steps: [step, { ...step, index: 2 }],
        phases: [
            {
                name: 'peak',
                target: { perHour: 500 },
                measurementMs: 3600000,
                online: [{ count: 3 }],
                rounds: [
                    {
                        startMs: 0,
                        endMs: 2000,
                        ok: true,
                        steps: [{ index: 1, ok: true, durationMs: 1000 }],
                    },
                    {
                        startMs: 1000,
                        endMs: 3000,
                        ok: false,
                        steps: [{ index: 1, ok: false, durationMs: 20000 }],
                    },
                    {
                        startMs: 3500000,
                        endMs: 3601000,
                        ok: true,
                        steps: [{ index: 1, ok: true, durationMs: 7000 }],
                    },
                ],
            },
        ],
    };
    const [stats] = summarizeLoad(result);
    assert.equal(stats.perHour, 1);
    assert.equal(stats.late, 1);
    assert.equal(stats.peakActive, 2);
    assert.equal(stats.steps[0].averageMs, 4000);
    assert.equal(stats.steps[0].aboveTarget, 1);
    assert.equal(stats.steps[0].failures, 1);
    assert.equal(stats.steps[0].status, '耗时警告');
    assert.equal(stats.steps[1].status, '无有效样本');
    assert.equal(stats.ok, false);
});

test('stopping a paced phase wakes idle lanes and keeps completed samples', async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 40);
    try {
        const result = await schedulePhase(
            { accounts: ['a', 'b'], concurrency: 2 },
            { name: 'hour', perHour: 500, durationSeconds: 3600 },
            async () => ({ ok: true }),
            { signal: controller.signal },
        );
        assert.equal(result.rounds.length, 1);
        assert.ok(result.cancelled);
        assert.ok(result.elapsedMs < 3000);
    } finally {
        clearTimeout(timer);
    }
});

test('case-end verification stays separate from a failed operation and later logout', async () => {
    const {loadTraces, loadIssueTable} = await import('../scripts/lib/load-trace.mjs');
    const steps = ['进入详情', '返回列表', '退出'].map((name, i) => ({index:i + 1,name}));
    const round = {account:'A', number:1, ok:false, loggedOut:true, steps:steps.map(s => ({...s, ok:true})),
        cases:[{ok:true}, {ok:false, evidence:'samples/1/1/fail.png', checks:[
            {text:'接口请求成功',status:'未验证',reason:'没有观察到成功响应'}]}, {ok:true}]};
    const result = {steps, workbook:steps.map(s => ({id:'R' + s.index,title:s.name,stepCount:1})),
        phases:[{name:'并发',rounds:[round]}]};
    const [trace] = loadTraces(result);
    assert.equal(trace.problems.length, 1);
    assert.match(trace.problems[0].location, /第 2 步完成后/);
    assert.equal(trace.problems[0].stage, '检查未验证');
    assert.equal(trace.rows[2].status, '通过');
    assert.equal(loadIssueTable([trace]).rows[0].at(-1), round.cases[1].evidence);
    round.steps[1].ok = false;
    round.cases[1].checks = [];
    assert.equal(loadTraces(result)[0].problems[0].stage, '操作失败');
    delete result.workbook[1].stepCount;
    assert.ok(!loadTraces(result)[0].problems[0].location.includes('第 2 步'));
});

test('a passing account keeps its step-attributed script warning in the report', async () => {
    const { loadTraces, loadIssueTable } = await import('../scripts/lib/load-trace.mjs');
    const steps = [{ index: 1, name: '打开测试' }, { index: 2, name: '退出登录' }];
    const round = {
        account: 'tester', number: 1, ok: true, loggedOut: true,
        steps: steps.map(s => ({ ...s, ok: true })),
        cases: [{ ok: true, warnings: [{ step: 1, message: '前端异常：drawer error' }] }, { ok: true }],
    };
    const traces = loadTraces({
        steps, workbook: steps.map(s => ({ title: s.name, stepCount: 1 })),
        phases: [{ name: '并发', rounds: [round] }],
    });
    assert.deepEqual(traces[0].problems, []);
    assert.ok(traces[0].rows.every(row => row.status === '通过'));
    const [account, , , , location, status, , reason] = loadIssueTable(traces).rows[0];
    assert.deepEqual([account, location, status, reason],
        ['tester', '第 1 步 · 打开测试', '脚本警告', '前端异常：drawer error']);
});

test('response time is advisory by default and enforced per sample in performance acceptance', () => {
    const phase = {
        target: {rounds: 2}, online: [{count: 2}], measurementMs: 10000,
        rounds: [1000, 6000].map(durationMs => ({ok: true, startMs: 0, endMs: durationMs,
            steps: [{index: 1, ok: true, durationMs}]})),
    };
    const result = {steps: [{index: 1, slaSeconds: 5}], phases: [phase], concurrency: 2};
    assert.equal(summarizeLoad(result)[0].ok, true);
    assert.equal(summarizeLoad({...result, performanceAcceptance: true})[0].ok, false);
    phase.rounds[1].steps[0].durationMs = 5000;
    assert.equal(summarizeLoad({...result, performanceAcceptance: true})[0].ok, true);
    phase.rounds[0].ok = false;
    assert.equal(summarizeLoad(result)[0].ok, false);
    phase.rounds = [];
    assert.equal(summarizeLoad(result)[0].ok, false);
});

test('navigation SLA only evaluates measured visible responses and keeps total and throughput', () => {
    const samples = [400, null, 5400].map(responseMs => ({
        index: 1, ok: true, durationMs: 14000, at: 1, responseMs,
    }));
    const result = {steps: [{index: 1, slaSeconds: 5}], phases: [{target: {rounds: 3},
        online: [], startedAt: 0, measurementMs: 20000, rounds: samples.map(sample =>
            ({ok: true, startMs: 0, endMs: 14000, steps: [sample]}))}]};
    const stats = () => summarizeLoad(result)[0];
    const step = stats().steps[0];
    assert.deepEqual([step.averageMs, step.p95Ms, step.aboveTarget, step.totalAverageMs],
        [2900, 5400, 1, 14000]);
    assert.deepEqual([step.measured, step.success, step.missing, step.inWindow], [2, 3, 1, 3]);
    for (const sample of samples) sample.responseMs = null;
    assert.equal(stats().steps[0].status, '未测得页面显示时间');
    assert.equal(stats().ok, true);
    result.performanceAcceptance = true;
    assert.equal(stats().ok, false);
});
