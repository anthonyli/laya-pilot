import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { chromium } from 'playwright';
import { captureRecording } from '../../scripts/lib/recording-capture.mjs';
import { generateRecordedCases } from '../../scripts/lib/recording-cases.mjs';
import { renderRecordingSpec } from '../../scripts/lib/recording-spec.mjs';
import { Engine } from '../../scripts/lib/engine.mjs';

test('record a unique custom control, confirm cosmetic password toggles and keep ambiguous clicks', async (t) => {
    const server = http.createServer((_, res) =>
        res.end(`<!doctype html>
        <div><input type=password autocomplete=new-password><span id=eye>eye</span></div>
        <div><input type=password autocomplete=new-password><span id=other>?</span></div>
        <div tabindex="0" onclick="document.title='clicked'">Preview</div>
        <div tabindex="0">Repeated</div><div tabindex="0">Repeated</div>
        <script>eye.onclick=()=>{const f=eye.previousElementSibling;f.type=f.type==='password'?'text':'password'}</script>`),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const url = 'http://127.0.0.1:' + server.address().port;
    const recording = await captureRecording({
        playwright: { chromium },
        url,
        headless: true,
        async onReady(page) {
            await page.locator('#eye').click();
            await page.locator('input').first().pressSequentially('fixture-not-for-export');
            await page.locator('#eye').click();
            await page.locator('#other').click();
            await page.getByText('Repeated', { exact: true }).first().click();
            await page.getByText('Preview', { exact: true }).click();
            await page.getByRole('button', { name: '完成录制' }).click();
        },
    });
    const unsupported = recording.actions.filter(
        (a) => a.reason === '可点击元素没有可识别的控件角色。',
    );
    assert.equal(unsupported.length, 2);
    const spec = renderRecordingSpec(recording);
    assert.doesNotMatch(spec + JSON.stringify(recording), /fixture-not-for-export/);
    assert.match(spec, /getByText\("Preview", \{ exact: true \}\)\.and\(/);
    const generated = generateRecordedCases(recording);
    const step = '点击文本为「Preview」的自定义控件';
    assert.ok(generated.cases.some((c) => c.steps.includes(step)));
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(url);
    const engine = new Engine(page, null, { url, origins: [url], assertTimeout: 500, delay: 0 });
    await engine.step(step);
    assert.equal(await page.title(), 'clicked');
    await assert.rejects(engine.step('点击文本为「Repeated」的自定义控件'), /无法唯一定位/);
});
