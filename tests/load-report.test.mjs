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
    assert.equal(stats.steps[0].status, '通过');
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
