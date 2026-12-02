import test from 'node:test';
import assert from 'node:assert/strict';
import { recordedReplayInputs, applyReplayInputs } from '../scripts/lib/recorded-replay-inputs.mjs';
import { describe, lines, variables } from '../scripts/lib/language.mjs';

const row = {
    id: 'REC-01',
    key: 'Cases:2',
    title: '新增',
    data: '{"reference":"first"}',
    steps: [
        '在「名称」输入框中输入「原名称」',
        '在「客户」字段下拉框中随机选择，无法随机时使用录制值「客户甲」',
        '在「编号」输入框中输入「${reference}」',
        '在「Token」输入框中输入「hidden」',
        '点击「提交」按钮',
    ].join('\n'),
    expected: '页面显示「${reference}」',
};
test('recognizes eligible fields in old recordings and follows both input defaults', () => {
    const sample = recordedReplayInputs(row, { randomText: true, randomDropdown: false });
    assert.deepEqual(
        sample.fields.map((f) => [f.label, f.mode]),
        [
            ['名称', 'random'],
            ['客户', 'recorded'],
            ['编号', 'parameter'],
        ],
    );
    assert.deepEqual(
        recordedReplayInputs(row).fields.map((f) => f.mode),
        ['recorded', 'random', 'parameter'],
    );
    assert.ok(!JSON.stringify(sample).includes('hidden'));
    assert.equal(applyReplayInputs([row], [])[0], row);
    const [updated] = applyReplayInputs(
        [row],
        [
            {
                key: row.key,
                fingerprint: sample.fingerprint,
                values: { 0: '新名称', 1: '客户乙', 2: 'second' },
            },
        ],
    );
    const data = JSON.parse(updated.data);
    const actual = lines(updated.steps).map((step) => describe(variables(step, data)));
    assert.equal(actual[0].value, '新名称');
    assert.equal(actual[1].target, '客户乙');
    assert.equal(actual[1].optionGoal, undefined);
    assert.equal(variables(updated.expected, data), '页面显示「second」');
    assert.equal(JSON.parse(row.data).reference, 'first');
    assert.throws(() =>
        applyReplayInputs([row], [{ key: row.key, fingerprint: 'old', values: {} }]),
    );
});
test('a literal used by an assertion keeps its recorded binding', () => {
    const tied = { ...row, expected: '页面显示「原名称」' };
    const sample = recordedReplayInputs(tied);
    assert.equal(sample.fields[0].mode, 'linked');
    assert.throws(() =>
        applyReplayInputs(
            [tied],
            [{ key: row.key, fingerprint: sample.fingerprint, values: { 0: 'other' } }],
        ),
    );
});
