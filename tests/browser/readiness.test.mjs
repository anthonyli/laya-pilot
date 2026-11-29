import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { waitForReady } from '../../scripts/lib/readiness.mjs';

test('readiness includes a late child frame, waits for its spinner, and ignores a ticking clock', async (t) => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`<button id="clock">Time 12:00:00</button><script>
        let seconds = 0;
        setInterval(() => clock.textContent = 'Time 12:00:' + String(++seconds % 60).padStart(2, '0'), 20);
        setTimeout(() => {
            const frame = document.createElement('iframe');
            frame.srcdoc = '<p role="progressbar">Waiting</p><button>List</button>';
            frame.onload = () => setTimeout(() => frame.contentDocument.querySelector('p').remove(), 180);
            document.body.append(frame);
        }, 30);
    </script>`);
    const result = await waitForReady(page, { minimum: 100, timeout: 1800 });
    assert.equal(result.controls, 2);
    assert.equal(await page.frameLocator('iframe').getByRole('progressbar').count(), 0);
});

test('a CSS-only loading transition wakes within the bounded fallback', async (t) => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`<style>@keyframes hide { to { visibility: hidden } }
        [role=progressbar] { animation: hide 180ms step-end forwards; }</style>
        <button>Continue</button><p role="progressbar">Loading</p>`);
    const result = await waitForReady(page, { minimum: 0, timeout: 1200 });
    assert.equal(result.controls, 1);
    assert.equal(await page.locator('[role=progressbar]').isVisible(), false);
});
