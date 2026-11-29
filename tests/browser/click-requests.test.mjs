import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { captureRecording } from '../../scripts/lib/recording-capture.mjs';
import { generateRecordedCases } from '../../scripts/lib/recording-cases.mjs';
import { renderRecordingSpec } from '../../scripts/lib/recording-spec.mjs';
import { writeRecordedCases } from '../../scripts/lib/recorded-excel.mjs';
import { readRun, writeRecordingReport } from '../../scripts/lib/run-index.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../../scripts/run.mjs', import.meta.url));

test('recording, portable spec and Excel replay retain click ownership across concurrent requests', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'falcon-clicks-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const html = `<button>查询</button><button>刷新</button><button>帮助</button><p>列表</p>
    <script>
    setInterval(()=>fetch('/background'),100);
    document.querySelector('button').addEventListener('click',async()=>{
        const slow=fetch('/slow?access_token=PRIVATE');
        const xhr=new XMLHttpRequest(); xhr.open('POST','/fast'); xhr.send();
        await (await slow).text(); await fetch('/after');
    });
    document.querySelectorAll('button')[1].onclick=()=>{
        fetch('/refresh'); fetch('/refresh'); fetch('/aborted').catch(()=>{});
    };
    </script>`;
    const server = http.createServer((req, res) => {
        if (req.url === '/')
            return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
        if (req.url === '/aborted') return req.socket.destroy();
        res.writeHead(req.url === '/fast' ? 409 : 200, { 'content-type': 'application/json' });
        res.flushHeaders();
        setTimeout(() => res.end('{}'), req.url.startsWith('/slow') ? 400 : 5);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    const recording = await captureRecording({
        playwright: { chromium },
        url,
        headless: true,
        async onReady(page) {
            for (const name of ['查询', '刷新', '帮助'])
                await page.getByRole('button', { name }).click();
            await page.getByRole('button', { name: '完成录制' }).click();
        },
    });
    function check(rows) {
        assert.deepEqual(rows.map((r) => new URL(r.endpoint).pathname).sort(), [
            '/after',
            '/fast',
            '/slow',
        ]);
        assert.equal(rows.find((r) => r.method === 'POST').status, 409);
        assert.ok(rows.find((r) => r.endpoint.endsWith('/slow')).durationMs >= 350);
        assert.ok(rows.every((r) => Number.isFinite(r.durationMs) && !r.endpoint.includes('?')));
    }
    const clicks = recording.actions.filter((a) => a.kind === 'click');
    check(clicks[0].clickRequests);
    assert.deepEqual(clicks[1].clickRequests.map((r) => new URL(r.endpoint).pathname).sort(), [
        '/aborted',
        '/refresh',
        '/refresh',
    ]);
    const failed = clicks[1].clickRequests.find((r) => r.endpoint.endsWith('/aborted'));
    assert.equal(failed.outcome, '失败');
    assert.ok(Number.isFinite(failed.durationMs));
    assert.deepEqual(clicks[2].clickRequests, []);
    const generated = generateRecordedCases(recording);
    await writeRecordingReport(path.join(dir, 'recording.html'), generated);
    assert.match(await fs.readFile(path.join(dir, 'recording.html'), 'utf8'), /\/slow/);
    await fs.writeFile(path.join(dir, 'example.spec.cjs'), renderRecordingSpec(recording));
    const env = {
        ...process.env,
        LAYA_HOME: path.join(dir, 'runtime'),
        BROWSER_CHANNEL: '',
        TEST_USER: '',
        TEST_PASSWORD: '',
    };
    await exec(process.execPath, [cli, 'replay', 'example.spec.cjs', '--out', 'script'], {
        cwd: dir,
        env,
    });
    const [scriptCase] = (await readRun(path.join(dir, 'script'))).cases;
    const scriptStep = scriptCase.timeline.find((s) => s.text === '查询');
    check(scriptStep.recordedRequests);
    check(scriptStep.replayRequests);
    const python = process.env.LAYA_TEST_PYTHON || process.env.LAYA_PYTHON || 'python3';
    const workbook = path.join(dir, 'cases.xlsx');
    await writeRecordedCases(generated.cases, workbook, python);
    await exec(
        process.execPath,
        [
            cli,
            '--excel',
            workbook,
            '--url',
            url,
            '--headless',
            '--lazy-model',
            '--decision-strategy',
            'off',
            '--provider',
            'local',
            '--python',
            python,
            '--delay',
            '0',
            '--assert-timeout',
            '300',
            '--out',
            'excel',
        ],
        { cwd: dir, env },
    ).catch((e) => {
        if (typeof e.code !== 'number') throw e;
    });
    const excel = (await readRun(path.join(dir, 'excel'))).cases.flatMap((c) => c.timeline);
    const excelStep = excel.find((s) => s.text?.includes('点击「查询」'));
    check(excelStep.recordedRequests);
    check(excelStep.replayRequests);
    const report = await fs.readFile(path.join(dir, 'excel', 'index.html'), 'utf8');
    assert.match(report, /点击接口/);
    assert.doesNotMatch(report, /PRIVATE/);
});

test('reports default to APIs and can reveal static resources from new and older recordings', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'falcon-request-filter-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const endpoint = (path, extras = {}) => ({
        method: 'GET',
        endpoint: 'https://example.test/' + path,
        ...extras,
    });
    const requests = [
        endpoint('api/items', { resourceType: 'XHR', mimeType: 'application/json' }),
        endpoint('chunks/899.deadbeef.js'),
        endpoint('style', { resourceType: 'Stylesheet' }),
        endpoint('avatar', { resourceType: 'Fetch', mimeType: 'image/png' }),
        endpoint('images/archive.png', { method: 'POST', mimeType: 'application/json' }),
    ];
    const file = path.join(dir, 'recording.html');
    await writeRecordingReport(file, {
        cases: [
            {
                id: 'REC-001',
                title: '请求',
                steps: '1. 查询\n2. 展开',
                clickSteps: [
                    { index: 1, requests },
                    { index: 2, requests: [requests[1]] },
                ],
            },
        ],
    });
    const page = await browser.newPage();
    await page.goto(new URL('file://' + file).href);
    const toggle = page.getByLabel(/显示静态资源/);
    assert.equal(await toggle.isChecked(), false);
    assert.equal(await page.locator('.click-requests tbody tr:visible').count(), 3);
    assert.equal(await page.locator('.api-empty').isVisible(), true);
    await toggle.check();
    assert.equal(await page.locator('.click-requests tbody tr:visible').count(), 6);
    await toggle.uncheck();
    assert.equal(await page.locator('.static-resource:visible').count(), 0);

    const apiOnly = path.join(dir, 'api-only.html');
    await writeRecordingReport(apiOnly, {
        cases: [
            {
                id: 'REC-001',
                title: '查询',
                steps: '1. 查询',
                clickSteps: [{ index: 1, requests: [requests[0]] }],
            },
        ],
    });
    await page.goto(new URL('file://' + apiOnly).href);
    assert.equal(await toggle.isVisible(), true);
    assert.equal(await toggle.isDisabled(), true);
    assert.equal(await page.getByText('本报告的点击步骤未记录静态资源请求').isVisible(), true);
    assert.equal(await page.locator('.click-requests tbody tr:visible').count(), 1);
});

test('finishing a recording keeps a stalled image as unfinished without waiting for the server', async (t) => {
    const server = http.createServer((req, res) => {
        if (req.url === '/pending.png') return;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(
            '<button onclick="document.body.append(Object.assign(new Image(), {src: \'/pending.png\'}))">显示图片</button>',
        );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    let stoppedAt;
    const recording = await captureRecording({
        playwright: { chromium },
        url: 'http://127.0.0.1:' + server.address().port,
        headless: true,
        async onReady(page) {
            await Promise.all([
                page.waitForRequest((request) => request.url().endsWith('/pending.png')),
                page.getByRole('button', { name: '显示图片' }).click(),
            ]);
            stoppedAt = performance.now();
            await page.getByRole('button', { name: '完成录制' }).click();
            assert.equal(await page.getByRole('button', { name: '正在保存…' }).isDisabled(), true);
        },
    });
    const elapsed = Math.round(performance.now() - stoppedAt);
    t.diagnostic('从点击完成到录制返回：' + elapsed + ' ms');
    const rows = recording.actions.find((a) => a.target?.name === '显示图片').clickRequests;
    assert.ok(rows.some((r) => r.resourceType === 'Image' && r.outcome === '未完成'));
    assert.ok(elapsed < 3500, '完成录制等待了 ' + elapsed + ' ms');
});
