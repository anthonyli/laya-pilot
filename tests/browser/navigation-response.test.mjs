import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { beginNavigationResponse } from '../../scripts/lib/navigation-response.mjs';
import { Engine } from '../../scripts/lib/engine.mjs';

test('menu response uses the click event and first newly visible content', async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const origin = 'http://fixture.test';
    await page.route(origin + '/**', route => route.fulfill({contentType: 'text/html', body:
        '<nav><a href="#list">Strategy</a></nav><main><h1>Home</h1></main><script>' +
        'document.querySelector("a").onclick = () => { location.hash = "list";' +
        'setTimeout(() => document.querySelector("main").innerHTML = "<h1>Strategy Name</h1>", 100) }</script>'}));
    await page.goto(origin);
    const engine = new Engine(page, null, {url: origin, origins: [origin], loadTiming: {}, delay: 0});
    engine.clickStep = {};
    await engine.step('点击「Strategy」链接');
    const duration = await engine.clickStep.finishNavigation();
    assert.ok(duration >= 90, String(duration));
    const link = page.locator('a');
    const unchanged = await beginNavigationResponse(page, link);
    await link.click();
    await page.waitForTimeout(180);
    assert.equal(await unchanged(), null);

    await page.evaluate(() => {
        document.querySelector('nav').innerHTML = '<button>Menu</button><a hidden>Child</a>';
        document.querySelector('button').onclick = () => document.querySelector('a').hidden = false;
    });
    const opener = page.getByRole('button');
    const expanded = await beginNavigationResponse(page, opener, {menu: true, child: 'Child'});
    await page.waitForTimeout(350);
    await opener.click();
    await page.waitForTimeout(350);
    const expandMs = await expanded();
    assert.ok(Number.isFinite(expandMs) && expandMs < 300, String(expandMs));
    // The new header already exists under a non-interactive loading mask.
    await page.evaluate(() => {
        const main = document.querySelector('main');
        document.querySelector('button').onclick = () => {
            main.innerHTML = '<h2>Covered list</h2><div class="el-loading-mask" style="position:fixed;inset:0;background:white;pointer-events:none"></div>';
            setTimeout(() => main.lastElementChild.remove(), 160);
        };
    });
    const masked = await beginNavigationResponse(page, opener);
    await opener.click();
    await page.waitForTimeout(240);
    assert.ok((await masked()) >= 140);

    await page.route(origin + '/other', route => route.fulfill({contentType:'text/html',
        body:'<main><h1>Other page</h1><button>Search</button></main>'}));
    engine.clickStep = {};
    await engine.step('打开网址 ' + origin + '/other');
    assert.ok(Number.isFinite(await engine.clickStep.finishNavigation()));
});
