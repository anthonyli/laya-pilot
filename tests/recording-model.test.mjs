import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecordingModel } from '../scripts/lib/recording-model.mjs';

test('the default recording model invokes the configured decision provider only on request', async (t) => {
    const before = process.env.LAYA_API_KEY;
    process.env.LAYA_API_KEY = 'fixture-key';
    t.after(() => {
        if (before === undefined) delete process.env.LAYA_API_KEY;
        else process.env.LAYA_API_KEY = before;
    });
    const criteria = { current: '登录密码', unknown: '无法判断' };
    const fetch = t.mock.method(globalThis, 'fetch', async (url, { body }) => {
        assert.equal(url, 'https://model.example.test/v1/chat/completions');
        const payload = JSON.parse(body);
        assert.equal(payload.model, 'fixture-model');
        assert.deepEqual(
            JSON.parse(payload.messages[1].content).questions.scenario.criteria,
            criteria,
        );
        return {
            ok: true,
            json: async () => ({
                choices: [
                    {
                        message: {
                            content: JSON.stringify({
                                result: {
                                    answers: {
                                        scenario: {
                                            choice: 'current',
                                            probabilities: { current: 0.98, unknown: 0.02 },
                                        },
                                    },
                                },
                            }),
                        },
                    },
                ],
            }),
        };
    });
    const model = createRecordingModel({
        provider: 'api',
        'api-base': 'https://model.example.test/v1',
        'api-model': 'fixture-model',
    });
    t.after(model.close);
    assert.equal(fetch.mock.callCount(), 0);
    const answer = await model.decideRecordingField('单个密码框；表单为登录。', criteria);
    assert.equal(answer.choice, 'current');
    assert.equal(fetch.mock.callCount(), 1);
    const off = createRecordingModel({ 'record-model': false });
    assert.equal(off.decideRecordingField, undefined);
    off.close();
});
