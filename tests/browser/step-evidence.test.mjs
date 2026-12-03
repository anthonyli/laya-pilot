import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { Engine } from '../../scripts/lib/engine.mjs';
import { captureLoginLandingEvidence } from '../../scripts/lib/login-evidence.mjs';
import { BrowserDiagnostics, HEALTH_EXPECTATIONS } from '../../scripts/lib/diagnostics.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const python = process.env.LAYA_TEST_PYTHON || process.env.LAYA_PYTHON || 'python3';
const html = `<!doctype html><meta charset="utf-8"><h1>列表</h1>
<button onclick="document.querySelector('dialog').showModal()">打开</button>
<dialog><h2>详情</h2><button onclick="this.closest('dialog').close()">关闭</button></dialog>`;
const model = {
    choose: async (_, criteria) => {
        const choice = Object.keys(criteria).find((key) => !['停止', 'Stop'].includes(key));
        return { choice, probabilities: { [choice]: 1 }, margin: 1 };
    },
};

async function fixture(fn, content = html) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'laya-step-evidence-'));
    const server = http.createServer((req, res) => {
        if (req.url === '/api/http-error') return res.writeHead(500).end();
        if (req.url === '/api/body-error')
            return res
                .writeHead(200, { 'content-type': 'application/json' })
                .end('{"success":false,"message":"业务失败"}');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(content);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    try {
        await fs.mkdir(path.join(directory, 'evidence'));
        await fn(directory, url);
    } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await fs.rm(directory, { recursive: true, force: true });
    }
}

test('login evidence captures only the verified landing document and masks its inputs', async () => {
    await fixture(async (out, url) => {
        const browser = await chromium.launch();
        try {
            const page = await browser.newPage();
            const landing = url + '/home';
            await page.goto(landing);
            const config = { url, out };
            const result = () => ({
                stepsCompleted: true,
                status: '通过',
                evidence_dir: 'evidence',
                evidence: [],
            });
            const unsafe = result();
            await captureLoginLandingEvidence(page, unsafe, config, landing);
            assert.equal(unsafe.screenshot, undefined);
            assert.deepEqual(await fs.readdir(path.join(out, 'evidence')), []);

            await page.locator('[autocomplete=one-time-code]').evaluate((el) => el.remove());
            const stale = result();
            await captureLoginLandingEvidence(page, stale, config, url + '/another-page');
            assert.equal(stale.screenshot, undefined);
            const passed = result();
            await captureLoginLandingEvidence(page, passed, config, landing);
            assert.equal(passed.screenshot, 'evidence/final.png');
            assert.equal(passed.evidence[0].screenshot, passed.screenshot);
            const png = await fs.readFile(path.join(out, passed.screenshot));
            const pixel = await page.evaluate(async (base64) => {
                const image = new Image();
                image.src = 'data:image/png;base64,' + base64;
                await image.decode();
                const canvas = document.createElement('canvas');
                const ctx = canvas.getContext('2d');
                ctx.drawImage(image, 0, 0);
                return [...ctx.getImageData(25, 25, 1, 1).data];
            }, png.toString('base64'));
            assert.deepEqual(pixel, [255, 0, 255, 255]);
        } finally {
            await browser.close();
        }
    }, '<h1>Account overview</h1><input autocomplete=one-time-code><input style="position:fixed;top:10px;left:10px;width:80px;height:30px" value=private>');
});

test('real browser health checks distinguish visible errors, script errors, HTTP errors, and failed API bodies', async () => {
    const content = `<!doctype html><meta charset="utf-8"><h1>列表</h1>
<button onclick="document.getElementById('alert').hidden=false; fetch('/api/http-error'); fetch('/api/body-error'); throw Error('synthetic scripting failure')">运行</button>
<p id="alert" role="alert" hidden>操作失败</p>`;
    await fixture(async (out, url) => {
        const browser = await chromium.launch({ headless: true });
        try {
            const page = await browser.newPage();
            const engine = new Engine(
                page,
                model,
                {
                    out,
                    url,
                    origins: [url],
                    data: {},
                    runId: 'test',
                    maxSteps: 10,
                    pageTimeout: 3000,
                    delay: 0,
                },
                new BrowserDiagnostics(page.context(), { checkBusinessResponses: true }),
            );
            const result = await engine.runCase(
                caseInput(url, {
                    steps: '点击「运行」按钮',
                    expected: Object.values(HEALTH_EXPECTATIONS).join('\n'),
                }),
            );
            assert.equal(result.status, '失败');
            assert.ok(result.health_checks.every((check) => check.status === '失败'));
            for (const kind of ['ui-error', 'pageerror', 'http', 'api-body'])
                assert.ok(
                    result.browser_events.some(
                        (event) => event.kind === kind && event.step?.index === 1,
                    ),
                    `missing ${kind}`,
                );
        } finally {
            await browser.close();
        }
    }, content);
});

function caseInput(url, changes = {}) {
    return {
        sheet: '用例',
        row: 2,
        id: '001',
        key: '用例:2',
        title: '弹窗证据',
        steps: '点击“打开”\n弹出详情弹窗\n点击“关闭”',
        expected: '页面显示“列表”\n列表按查询条件刷新，返回数据与条件一致，无报错',
        preconditions: '',
        data: '',
        url,
        ...changes,
    };
}

test('a page exception is a warning after a verified submission and visible result', async () => {
    const content = `<meta charset="utf-8"><h1>列表</h1>
        <button onclick="document.querySelector('dialog').showModal();throw Error('drawer script')">打开</button>
        <dialog><button onclick="fetch('/api/test',{method:'POST'}).then(() => document.querySelector('p').hidden=false)">测试</button>
        <p hidden>Test Result</p></dialog>`;
    await fixture(async (out, url) => {
        const browser = await chromium.launch();
        try {
            for (const mode of ['success', 'rejected', 'missing-result']) {
                const page = await browser.newPage();
                await page.route('**/api/test', route => route.fulfill({ json: { success: mode !== 'rejected' } }));
                const engine = new Engine(page, model, {
                    out, url, origins: [url], data: {}, runId: mode, maxSteps: 10,
                    pageTimeout: 3000, assertTimeout: 500, delay: 0, allowWrite: true,
                }, new BrowserDiagnostics(page.context()));
                const result = await engine.runCase(caseInput(url, {
                    steps: ['点击「打开」按钮', '在弹窗中点击「测试」按钮并验证 POST 接口「/api/test」的 JSON 字段「success」为 true',
                        mode === 'missing-result' ? '检查步骤预期：页面显示「另一个结果」' : '检查步骤预期：页面显示「Test Result」'].join('\n'),
                    expected: HEALTH_EXPECTATIONS.browser,
                }));
                const script = result.browser_events.find(e => e.kind === 'pageerror');
                assert.equal(script.step.index, 1);
                if (mode === 'success') {
                    assert.equal(result.status, '通过', result.reason);
                    assert.equal(script.severity, 'warning');
                    assert.equal(result.health_checks[0].status, '警告');
                } else {
                    assert.notEqual(result.status, '通过');
                    assert.notEqual(script.severity, 'warning');
                }
                await page.close();
            }
        } finally {
            await browser.close();
        }
    }, content);
});

test('a successful empty read does not prove that a pending write succeeded', async () => {
    const content = `<meta charset="utf-8"><button onclick="run()">运行</button>
        <script>async function run() {
            await fetch('/config');
            await fetch('/commit', {method: 'POST'});
        }</script>`;
    await fixture(async (out, url) => {
        const browser = await chromium.launch();
        try {
            const page = await browser.newPage();
            await page.route('**/config', (route) =>
                route.fulfill({ json: { code: 400001, msg: 'No data' } }),
            );
            let pendingWrite;
            await page.route('**/commit', (route) => {
                pendingWrite = route;
            });
            const engine = new Engine(
                page,
                model,
                {
                    out,
                    url,
                    origins: [url],
                    data: {},
                    runId: 'late-write',
                    maxSteps: 5,
                    assertTimeout: 150,
                    delay: 0,
                },
                new BrowserDiagnostics(page.context(), { checkBusinessResponses: true }),
            );
            const result = await engine.runCase(
                caseInput(url, {
                    steps: '点击「运行」按钮',
                    expected: HEALTH_EXPECTATIONS.api,
                }),
            );
            assert.ok(pendingWrite);
            await pendingWrite.fulfill({ status: 500 });
            assert.equal(
                result.browser_events.find((e) => e.kind === 'api-body')?.severity,
                'info',
            );
            assert.equal(result.health_checks[0].status, '未验证');
            assert.equal(result.status, '部分验证');
        } finally {
            await browser.close();
        }
    }, content);
});

test('step and assertion screenshots precede later actions and retain original identity', async () => {
    await fixture(async (out, url) => {
        const browser = await chromium.launch({ headless: true });
        try {
            const page = await browser.newPage({ deviceScaleFactor: 2 });
            const engine = new Engine(page, model, {
                out,
                url,
                origins: [url],
                data: {},
                runId: 'test',
                maxSteps: 10,
                assertTimeout: 100,
                pageTimeout: 2000,
                delay: 0,
            });
            const captures = [];
            const screenshot = page.screenshot.bind(page);
            page.screenshot = async (options) => {
                captures.push({
                    open: await page.locator('dialog').isVisible(),
                });
                return screenshot(options);
            };
            const input = caseInput(url);
            const original = JSON.stringify(input);
            const result = await engine.runCase(input);
            assert.equal(JSON.stringify(input), original);
            assert.equal(result.status, '部分验证');
            assert.deepEqual(
                result.evidence.map((e) => [e.phase, e.index, e.status]),
                [
                    ['step', 1, '已完成'],
                    ['step', 2, '已完成'],
                    ['step', 3, '已完成'],
                    ['assertion', 1, '通过'],
                    ['assertion', 2, '未验证'],
                ],
            );
            assert.deepEqual(
                captures.map((c) => c.open),
                [true, true, false, false, false, false],
            );
            assert.deepEqual(
                result.actions.map((a) => a.evidence_sequence),
                [1, 2, 3],
            );
            assert.deepEqual(
                result.assertions.map((a) => a.evidence_sequence),
                [4, 5],
            );
            assert.equal(result.evidence[1].text, '弹出详情弹窗');
            assert.equal(result.evidence[4].text, input.expected.split('\n')[1]);
            for (const e of result.evidence) {
                assert.equal(e.url, url + '/');
                assert.ok(Number.isFinite(Date.parse(e.at)));
                assert.match(e.screenshot, /\.jpg$/);
                const bytes = await fs.readFile(path.join(out, e.screenshot));
                assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
            }
            const firstImage = await fs.readFile(path.join(out, result.evidence[0].screenshot));
            const dimensions = await page.evaluate(async (b64) => {
                const img = new Image();
                img.src = 'data:image/jpeg;base64,' + b64;
                await img.decode();
                return { width: img.naturalWidth, height: img.naturalHeight };
            }, firstImage.toString('base64'));
            assert.deepEqual(dimensions, page.viewportSize());
            const again = await engine.runCase(input);
            const paths = [result, again].flatMap((r) => [
                r.screenshot,
                ...r.evidence.map((e) => e.screenshot),
            ]);
            assert.equal(new Set(paths).size, paths.length);
            const otherSheet = await engine.runCase({ ...input, sheet: '另表' });
            assert.ok(otherSheet.evidence.every((e) => !paths.includes(e.screenshot)));

            const failed = await engine.runCase(
                caseInput(url, {
                    steps: '点击“打开”\n弹出不存在弹窗',
                    expected: '页面显示“列表”',
                }),
            );
            assert.equal(failed.status, '部分执行（未完成）');
            assert.equal(failed.evidence[1].status, '未完成');
            assert.equal(failed.evidence[1].text, '弹出不存在弹窗');
            assert.equal(captures.at(-2).open, true);

            const captureCount = captures.length;
            const blocked = await engine.runCase({ ...input, import_error: '执行列含公式' });
            assert.deepEqual(blocked.evidence, []);
            assert.equal(blocked.screenshot, undefined);
            assert.equal(captures.length, captureCount);
        } finally {
            await browser.close();
        }
    });
});

test('capture errors do not change assertions or link partial files, and scopes are retained', async () => {
    await fixture(async (out, url) => {
        const browser = await chromium.launch({ headless: true });
        try {
            const page = await browser.newPage();
            const engine = new Engine(page, model, {
                out,
                url,
                origins: [url],
                data: {},
                runId: 'test',
                maxSteps: 10,
                assertTimeout: 100,
                pageTimeout: 2000,
                delay: 0,
            });
            const screenshot = page.screenshot.bind(page);
            let captureCount = 0;
            page.screenshot = async (options) => {
                captureCount++;
                if (captureCount === 1) return Buffer.alloc(0);
                if (captureCount === 2) throw Error('injected capture failure');
                return screenshot(options);
            };
            // The last evidence write fails on disk after the page was captured successfully.
            await fs.mkdir(path.join(out, 'cases/001-弹窗证据/03-预期2-失败.jpg'), {
                recursive: true,
            });
            const result = await engine.runCase(
                caseInput(url, {
                    steps: '点击“打开”',
                    expected: '弹窗显示“关闭”按钮\n弹窗显示“不存在”按钮',
                }),
            );
            assert.equal(result.status, '失败');
            assert.deepEqual(
                result.assertions.map((a) => a.status),
                ['通过', '失败'],
            );
            assert.equal(result.evidence[1].scope, '弹窗');
            assert.equal(result.evidence[2].scope, '弹窗');
            for (const e of result.evidence.slice(0, 2)) assert.equal(e.screenshot, undefined);
            assert.match(result.evidence[0].screenshot_error, /截图文件为空/);
            assert.match(result.evidence[1].screenshot_error, /injected capture failure/);
            assert.equal(result.evidence[2].screenshot, undefined);
            assert.match(result.evidence[2].screenshot_error, /EISDIR|EPERM|EACCES/);
            assert.ok(result.screenshot);
        } finally {
            await browser.close();
        }
    });
});

test(
    'public Excel CLI exposes timestamped evidence in JSON, CSV and Markdown without editing input',
    { timeout: 120000 },
    async () => {
        await fixture(async (directory, url) => {
            const workbook = path.join(directory, 'cases.xlsx');
            const written = await run(python, [
                '-c',
                `
import sys
from openpyxl import Workbook
book = Workbook()
sheet = book.active
sheet.append(['用例编号', '用例名称', '测试步骤', '预期结果'])
sheet.append(['001', '页面检查', '观察页面', '页面显示“列表”\\n页面显示“不存在”'])
book.save(sys.argv[1])
`,
                workbook,
            ]);
            assert.equal(written.code, 0, written.stderr);
            const before = await fs.readFile(workbook);
            const out = path.join(directory, 'report');
            const env = { ...process.env };
            for (const key of Object.keys(env))
                if (/^(LAYA_|TEST_|BROWSER_)/.test(key)) delete env[key];
            Object.assign(env, {
                TEST_USER: '',
                TEST_PASSWORD: '',
                TEST_AUTH_STATE: '',
                TEST_AUTH_CHECK: '',
                TEST_AUTH_SESSION_STORAGE: 'false',
                LAYA_API_KEY: '',
                BROWSER_CHANNEL: '',
                BROWSER_PROVIDER: 'playwright',
                BROWSER_HEADLESS: 'true',
            });
            const executed = await run(
                process.execPath,
                [
                    path.join(root, 'scripts/run.mjs'),
                    '--excel',
                    workbook,
                    '--url',
                    url,
                    '--headless',
                    '--lazy-model',
                    '--provider',
                    'local',
                    '--python',
                    python,
                    '--delay',
                    '0',
                    '--assert-timeout',
                    '100',
                    '--page-timeout',
                    '8000',
                    '--out',
                    out,
                ],
                { cwd: root, env },
            );
            assert.notEqual(executed.code, 0);
            const summary = JSON.parse(
                await fs.readFile(path.join(out, 'results.json'), 'utf8').catch((e) => {
                    throw Error(e.message + '\n' + executed.stdout + executed.stderr);
                }),
            );
            assert.equal(summary.metrics.model_calls, 0);
            assert.ok(summary.durationMs >= summary.results[0].duration_ms);
            assert.ok(
                summary.results[0].evidence.every(
                    (e) => Number.isInteger(e.durationMs) && e.durationMs >= 0,
                ),
            );
            assert.equal(summary.results[0].status, '失败');
            const evidence = summary.results[0].evidence;
            assert.equal(evidence.length, 3);
            assert.deepEqual(
                evidence.map((e) => e.status),
                ['已完成', '通过', '失败'],
            );
            const md = await fs.readFile(path.join(out, 'summary.md'), 'utf8');
            const index = await fs.readFile(path.join(out, 'index.html'), 'utf8');
            const href = (file) => file.split('/').map(encodeURIComponent).join('/');
            assert.match(md, /步骤与断言证据/);
            assert.match(index, /未通过/);
            assert.match(index, /运行总耗时/);
            assert.match(index, /用例耗时/);
            assert.doesNotMatch(index, /耗时 未记录/);
            await fs.access(path.join(out, 'results.xlsx'));
            for (const e of evidence) {
                // Screenshots live in the case's own directory and are shown on the index page.
                assert.ok(e.screenshot.startsWith(summary.results[0].evidence_dir + '/'));
                assert.ok(md.includes(e.screenshot));
                assert.ok(index.includes(href(e.screenshot)));
                assert.ok(md.includes(e.at));
                assert.ok((await fs.stat(path.join(out, e.screenshot))).size > 0);
            }
            assert.deepEqual(await fs.readFile(workbook), before);
        });
    },
);

test('Excel replay budgets each recorded scene independently and honors explicit limits', async () => {
    await fixture(async (directory, url) => {
        const workbook = path.join(directory, 'steps.xlsx');
        const written = await run(python, [
            '-c',
            `
import sys
from openpyxl import Workbook
book = Workbook()
sheet = book.active
sheet.append(['用例编号', '用例名称', '测试步骤', '预期结果', '测试数据'])
for ident, data in [('REC-001', '{"recordedScene":{"kind":"custom"}}'), ('002', '{}')]:
    sheet.append([ident, '页面检查', '\\n'.join(['观察页面'] * 25 + ['进入「运营销售列表」']), '页面显示“列表”', data])
book.save(sys.argv[1])
`,
            workbook,
        ]);
        assert.equal(written.code, 0, written.stderr);
        for (const [label, options, completed] of [
            ['default', [], [26, 25]],
            ['limited', ['--max-steps', '2'], [2, 2]],
            ['split-limit', ['--max-steps', '26'], [25, 25]],
        ]) {
            const out = path.join(directory, label);
            const executed = await run(
                process.execPath,
                [
                    path.join(root, 'bin/fa.mjs'),
                    'replay',
                    workbook,
                    '--url',
                    url,
                    '--lazy-model',
                    '--provider',
                    'local',
                    '--headless',
                    '--python',
                    python,
                    '--out',
                    out,
                    '--delay',
                    '0',
                    ...options,
                ],
                { env: { ...process.env, LAYA_HOME: directory } },
            );
            const { results } = JSON.parse(
                await fs.readFile(path.join(out, 'results.json'), 'utf8'),
            );
            assert.deepEqual(
                results.map((r) => r.evidence.filter((e) => e.status === '已完成').length),
                completed,
                executed.stdout,
            );
            assert.match(results.at(-1).reason, /最大操作次数/);
            assert.equal(results[0].status, label === 'default' ? '通过' : '部分执行（未完成）');
        }
    }, html + '<button>运营</button><button role="tab">销售</button>');
});

function run(command, args, options = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '',
            stderr = '';
        child.stdout.on('data', (chunk) => (stdout += chunk));
        child.stderr.on('data', (chunk) => (stderr += chunk));
        child.once('error', reject);
        child.once('close', (code) => resolve({ code, stdout, stderr }));
    });
}

test('Excel control selection respects the strategy and never dispatches a failed choice twice', async () => {
    const browser = await chromium.launch();
    try {
        for (const [strategy, refusal, expectedCalls] of [
            ['model-first', false, 1],
            ['model-first', true, 1],
            ['fallback', false, 0],
            ['off', false, 0],
        ]) {
            const page = await browser.newPage();
            await page.setContent(
                '<button onclick="this.dataset.clicked=Number(this.dataset.clicked||0)+1">查询</button>',
            );
            let calls = 0;
            const engine = new Engine(
                page,
                {
                    choose: async (...args) => {
                        calls++;
                        if (refusal) throw Error('模拟模型不可用');
                        return model.choose(...args);
                    },
                },
                { decisionStrategy: strategy, delay: 0, maxSteps: 5 },
            );
            await engine.step('点击「查询」按钮');
            assert.equal(await page.getByRole('button').getAttribute('data-clicked'), '1');
            assert.equal(calls, expectedCalls);
            await page.close();
        }
    } finally {
        await browser.close();
    }
});

test('a missing click preserves its evidence, verifies the form before Save and isolates the next case', async () => {
    const missing = '待补录：可点击元素没有可识别的控件角色。';
    const form = `<!doctype html><meta charset="utf-8"><button onclick="document.querySelector('dialog').showModal()">Add</button>
    <table><thead><tr><th>Name</th></tr></thead><tbody><tr data-row-key="old"><td>Old</td></tr></tbody></table>
    <dialog><label>Name<input id="name" required></label><label>Note<input id="note"></label>
    <button onclick="document.body.dataset.saved='yes';document.querySelector('tbody').insertAdjacentHTML('beforeend','<tr data-row-key=new><td>New</td></tr>');this.closest('dialog').close()">Save</button></dialog>`;
    await fixture(async (out, url) => {
        const browser = await chromium.launch();
        try {
            const page = await browser.newPage();
            const engine = new Engine(page, null, {
                url,
                out,
                origins: [url],
                data: {},
                allowWrite: true,
                runId: 'gap',
                maxSteps: 15,
                delay: 0,
                assertTimeout: 600,
                pageTimeout: 1500,
            });
            const steps = [
                '点击「Add」按钮',
                '在弹窗的「Name」输入框中输入「New」',
                missing,
                '在弹窗的「Note」输入框中输入「checked」',
                '在弹窗中点击「Save」按钮并验证新增记录',
            ];
            const input = caseInput(url, {
                steps: steps.join('\n'),
                expected: '保存后列表新增与本次表单标识匹配的唯一记录',
                clickSteps: [{ index: 3, step: missing, requests: [] }],
            });
            const run = await engine.runCase(input);
            assert.equal(
                run.evidence.find((e) => e.index === 3 && e.phase === 'step').status,
                '未验证',
            );
            assert.equal(run.status, '部分验证', run.reason);
            assert.equal(run.stepsCompleted, false);
            assert.equal(run.assertions[0].status, '通过', run.reason);
            assert.equal(engine.completedCreatedRecord?.key, 'new');
            assert.equal(await page.locator('body').getAttribute('data-saved'), 'yes');
            for (const variation of [
                { clickSteps: [] },
                { clickSteps: [{ index: 3, step: missing, requests: [{ method: 'POST' }] }] },
                { steps: steps.join('\n').replace('「New」', '「」') },
                { steps: steps.join('\n').replace('「New」', '「Old」') },
                { steps: steps.join('\n').replace('「Note」', '「Unknown」') },
            ]) {
                await page.goto(url);
                const blocked = await engine.runCase({ ...input, ...variation });
                assert.equal(blocked.stepsCompleted, false);
                assert.match(blocked.reason, /第 3 步未验证/);
                assert.equal(await page.locator('body').getAttribute('data-saved'), null);
                assert.equal(engine.completedCreatedRecord, null);
            }
            await page.goto(url);
            const independent = await engine.runCase(
                caseInput(url, { steps: '点击「Add」按钮', expected: '页面显示「Save」' }),
            );
            assert.equal(independent.stepsCompleted, true, independent.reason);
        } finally {
            await browser.close();
        }
    }, form);
});

test('project input settings independently control recorded account text and dropdowns', async () => {
    const content =
        '<h1>Users</h1><div role="dialog"><input aria-label="Login Account"><label>Organization<select><option>KGroup</option><option>Other</option></select></label></div>';
    await fixture(async (out, url) => {
        const browser = await chromium.launch();
        try {
            for (const randomText of [false, true]) {
                for (const randomDropdown of [false, true]) {
                    const page = await browser.newPage();
                    const engine = new Engine(page, null, {
                        url,
                        out,
                        origins: [url],
                        maxSteps: 5,
                        data: {},
                        delay: 0,
                        randomText,
                        randomDropdown,
                        decisionStrategy: 'off',
                    });
                    const result = await engine.runCase(
                        caseInput(url, {
                            id: 'REC-001',
                            title: 'OK · 新增',
                            expected: '页面显示「Users」',
                            steps: '在弹窗的「Login Account」输入框中输入「test」\n在「Organization」下拉框中随机选择，无法随机时使用录制值「KGroup」',
                        }),
                    );
                    assert.equal(result.status, '通过', result.reason);
                    const account = await page.getByLabel('Login Account').inputValue();
                    if (randomText) assert.match(account, /^test[a-z0-9]{6}$/);
                    else assert.equal(account, 'test');
                    if (!randomDropdown)
                        assert.equal(await page.locator('select').inputValue(), 'KGroup');
                    assert.match(
                        engine.events.find((e) => e.action === 'dynamic-option').note,
                        randomDropdown ? /任一可用选项/ : /使用录制值/,
                    );
                    await page.close();
                }
            }
        } finally {
            await browser.close();
        }
    }, content);
});

test('replay uses the configured account only on the login form, independently of random text', async () => {
    const content = `<h1>Accounts</h1>
    <form><input placeholder="Enter the login account"><input type="password"><button>Login</button></form>
    <form><input aria-label="Account"><button>Create</button></form>`;
    await fixture(async (out, url) => {
        const browser = await chromium.launch();
        try {
            for (const replayLoginUser of ['selected-fixture', '']) {
                const page = await browser.newPage();
                const engine = new Engine(page, null, {
                    url,
                    out,
                    origins: [url],
                    data: {},
                    maxSteps: 4,
                    delay: 0,
                    randomText: true,
                    replayLoginUser,
                    decisionStrategy: 'off',
                });
                const result = await engine.runCase(
                    caseInput(url, {
                        id: 'REC-001',
                        title: '用户 · 新增',
                        expected: '页面显示「Accounts」',
                        steps: '在「Enter the login account」输入框中输入「recorded-user」\n在「Account」输入框中输入「created」',
                    }),
                );
                assert.equal(result.status, '通过', result.reason);
                assert.equal(
                    await page.getByPlaceholder('Enter the login account').inputValue(),
                    replayLoginUser || 'recorded-user',
                );
                assert.match(
                    await page.getByLabel('Account', { exact: true }).inputValue(),
                    /^created[a-z0-9]{6}$/,
                );
                assert.equal(
                    engine.events.some((e) => e.action === 'fill-login-account'),
                    !!replayLoginUser,
                );
                if (replayLoginUser) {
                    await page
                        .locator('form')
                        .first()
                        .evaluate((el) => (el.action = 'https://different.example.test'));
                    await assert.rejects(
                        engine.step('在「Enter the login account」输入框中输入「old」'),
                        { category: '无法绑定登录账号' },
                    );
                    await page
                        .locator('form')
                        .first()
                        .getByText('Login')
                        .evaluate((el) => el.remove());
                    await assert.rejects(
                        engine.step(
                            '在「Enter the login account」输入框中输入「old」',
                            '在当前表单的第 1 个密码框中手动输入当前密码（共 1 个密码框）',
                        ),
                        { category: '无法绑定登录账号' },
                    );
                    assert.equal(
                        await page.getByPlaceholder('Enter the login account').inputValue(),
                        replayLoginUser,
                    );
                }
                await page.close();
            }
        } finally {
            await browser.close();
        }
    }, content);
});
