import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { lines } from '../../scripts/lib/language.mjs';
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

test('result controls replay on their recorded row after sorting and reject duplicate or missing targets', async (t) => {
    let reversed = false;
    const order = ['alfa', 'beta'];
    const clicks = [];
    const server = http.createServer((req, res) => {
        if (req.url.startsWith('/clicked/')) {
            clicks.push(req.url.slice('/clicked/'.length));
            return res.end();
        }
        const rows = (reversed ? [...order].reverse() : order)
            .map(
                (id) =>
                    `<tr data-id="${id}"><td><button aria-label="Expand"></button></td><td>${id}</td>
              <td><a style="cursor:pointer"><b>Open</b> <span>summary</span></a></td></tr>
             <tr data-id="${id}-more" hidden><td colspan="3"><i title="Inspect" style="cursor:pointer"><svg width="20" height="20"><rect width="20" height="20"/></svg></i></td></tr>`,
            )
            .join('');
        res.end(`<table><tr><th></th><th>Item</th><th>Action</th></tr>${rows}</table>
          <table role="grid"><tr><th>Asset</th><th>Action</th></tr>
          <tr data-row-key="${reversed ? 5 : 0}"><td>Canopy</td><td><span style="cursor:pointer"><em>Read</em></span></td></tr></table>
          <script>document.addEventListener('click',e=>{
            const row=e.target.closest('tr'); if(!row)return;
            if(e.target.closest('button')) row.nextElementSibling.hidden=false;
            fetch('/clicked/'+(row.dataset.id||row.cells[0].textContent))
          });</script>`);
    });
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
            const row = page.locator('[data-id=beta]');
            await row.getByRole('button').click();
            await page.locator('[data-id=beta-more] rect').click();
            await row.getByText('summary').click();
            await page.getByText('Read').click();
            await page.getByRole('button', { name: '完成录制' }).click();
        },
    });
    const actions = recording.actions.filter((a) => a.kind === 'click');
    assert.deepEqual(
        actions.map((a) => a.target.rowControl?.value),
        ['beta', 'beta-more', 'beta', 'Canopy'],
    );
    const steps = generateRecordedCases(recording)
        .cases.flatMap((c) => lines(c.steps))
        .filter((s) => s.includes('的记录中点击'));
    assert.equal(steps.length, 4);
    reversed = true;
    const expected = ['beta', 'beta-more', 'beta', 'Canopy'];
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'row-click-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    await fs.writeFile(path.join(dir, 'rows.spec.cjs'), renderRecordingSpec(recording));
    clicks.length = 0;
    await promisify(execFile)(
        process.execPath,
        [
            fileURLToPath(new URL('../../scripts/run.mjs', import.meta.url)),
            'replay',
            'rows.spec.cjs',
            '--out',
            'report',
        ],
        {
            cwd: dir,
            env: { ...process.env, LAYA_HOME: path.join(dir, 'runtime'), BROWSER_CHANNEL: '' },
        },
    );
    assert.deepEqual(clicks, expected);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(url);
    const engine = new Engine(page, null, { url, origins: [url], delay: 0, assertTimeout: 300 });
    clicks.length = 0;
    for (const step of steps) await engine.step(step);
    assert.deepEqual(clicks, expected);
    await page.locator('[data-id=beta]').evaluate((row) => row.after(row.cloneNode(true)));
    await assert.rejects(engine.step(steps[2]), /无法唯一定位/);
    await page.locator('[data-id=beta]').evaluateAll((rows) => rows.forEach((row) => row.remove()));
    await assert.rejects(engine.step(steps[2]), /无法唯一定位/);
    assert.deepEqual(clicks, expected);
});
