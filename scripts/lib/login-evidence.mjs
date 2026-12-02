import fs from 'node:fs/promises';
import path from 'node:path';
import { loginPasswordSelector } from './recording-auth.mjs';

// Called after the login case's business assertions and landing page check have passed.
// Keep the screenshot in memory until the verified document is checked again.
export async function captureLoginLandingEvidence(page, result, config, verifiedUrl) {
    if (
        !result.stepsCompleted ||
        result.status !== '通过' ||
        config.loadTiming ||
        config.replayLoginActive
    )
        return;
    let navigated = false;
    const onNavigation = (frame) => {
        if (frame === page.mainFrame()) navigated = true;
    };
    page.on('framenavigated', onNavigation);
    try {
        const privateFields = page
            .locator(loginPasswordSelector + ',input[autocomplete~=one-time-code i]')
            .filter({ visible: true });
        const isLanding = async () =>
            page.url() === verifiedUrl &&
            new URL(verifiedUrl).origin === new URL(config.url).origin &&
            !(await privateFields.count()) &&
            !navigated;
        if (!(await isLanding())) throw Error();
        const pixels = await page.screenshot({
            type: 'png',
            scale: 'css',
            timeout: 5000,
            mask: [
                page.locator(
                    'input,textarea,[contenteditable]:not([contenteditable=false]),iframe,frame',
                ),
            ],
        });
        if (!pixels.length || !(await isLanding())) throw Error();
        const screenshot = `${result.evidence_dir}/final.png`;
        await fs.writeFile(path.join(config.out, screenshot), pixels, { mode: 0o600 });
        result.screenshot = screenshot;
        result.evidence_scope = '已验证登录后的业务页面';
        result.evidence.push({
            sequence: result.evidence.length + 1,
            phase: '登录结果',
            text: '登录后的业务页面',
            status: '通过',
            at: new Date().toISOString(),
            screenshot,
        });
    } catch {
        result.screenshot_error = '未能采集已验证业务页的安全截图。';
    } finally {
        page.off('framenavigated', onNavigation);
    }
}
