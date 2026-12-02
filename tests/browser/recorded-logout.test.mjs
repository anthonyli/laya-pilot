import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { captureRecording } from '../../scripts/lib/recording-capture.mjs';
import { generateRecordedCases } from '../../scripts/lib/recording-cases.mjs';
import { renderRecordingSpec } from '../../scripts/lib/recording-spec.mjs';
import { BrowserDiagnostics } from '../../scripts/lib/diagnostics.mjs';
import { Engine } from '../../scripts/lib/engine.mjs';
import { attachReplayLogin, setReplayLoginPrompt } from '../../scripts/lib/interactive-replay.mjs';

test('capture and replay a graphical account menu and verify the signed-out form without a login prompt', async (t) => {
    let initial = 'A',
        showLogin = true,
        logoutCount = 0;
    const server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        if (req.url === '/end') {
            logoutCount++;
            return res.end(
                showLogin
                    ? '<form><input autocomplete="username"><input type="password" autocomplete="current-password"><button>Sign in</button></form>'
                    : '<h1>Signed out</h1><button>Home</button>',
            );
        }
        res.end(`<button>Home</button><span>Sign Out</span>
          <div aria-haspopup="menu" style="cursor:pointer" onclick="menu.hidden=false"><svg width="45" height="40"><text x="8" y="26">${initial}</text></svg></div>
          <div id="menu" role="menu" hidden><a style="cursor:pointer" onclick="location.href='/end'"><span>Sign Out</span></a></div>`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const url = 'http://127.0.0.1:' + server.address().port;
    const r = await captureRecording({
        playwright: { chromium },
        url,
        headless: true,
        async onReady(page) {
            await page.locator('svg text').click();
            await page.locator('a span').click();
            await page.locator('input[type=password]').waitFor();
            await page.getByRole('button', { name: '完成录制' }).click();
        },
    });
    assert.deepEqual(
        r.actions.filter((a) => a.kind === 'click').map((a) => a.target.locator),
        ['graphicMenu', 'popupItem'],
    );
    const [c] = generateRecordedCases(r, { splitCases: true }).cases;
    assert.match(c.expected, /登录表单可见/);
    assert.match(generateRecordedCases(r).cases.at(-1).expected, /登录表单可见/);
    initial = 'Z';
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recorded-logout-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    await fs.writeFile(path.join(dir, 'logout.spec.cjs'), renderRecordingSpec(r));
    await promisify(execFile)(
        process.execPath,
        [
            fileURLToPath(new URL('../../scripts/run.mjs', import.meta.url)),
            'replay',
            'logout.spec.cjs',
            '--out',
            'report',
        ],
        {
            cwd: dir,
            env: { ...process.env, LAYA_HOME: path.join(dir, 'runtime'), BROWSER_CHANNEL: '' },
        },
    );
    assert.equal(logoutCount, 2);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const ctx = await browser.newContext(),
        p = await ctx.newPage();
    const config = {
        url,
        origins: [url],
        out: dir,
        delay: 0,
        assertTimeout: 800,
        pageTimeout: 3000,
        maxSteps: 5,
    };
    setReplayLoginPrompt(async (msg) => {
        if (['requested', 'sso-pending'].includes(msg.phase)) return false;
        throw Error('Unexpected login prompt after deliberate logout: ' + msg.phase);
    });
    t.after(() => setReplayLoginPrompt(undefined));
    attachReplayLogin(p, ctx, config);
    const engine = new Engine(p, null, config, new BrowserDiagnostics(ctx));
    await p.goto(url);
    const result = await engine.runCase(c);
    assert.equal(result.status, '通过', result.reason);
    assert.equal(new URL(p.url()).pathname, '/end');
    showLogin = false;
    await p.goto(url);
    const failure = await engine.runCase(c);
    assert.equal(failure.assertions.find((a) => a.kind === 'login-form')?.status, '失败');
    await p.goto(url);
    await p.locator('[aria-haspopup]').evaluate((el) => el.after(el.cloneNode(true)));
    await assert.rejects(engine.step('点击以文字图形显示的下拉菜单按钮'), /无法唯一定位/);
    assert.equal(logoutCount, 4);
});
