// Loaded only in the native Playwright codegen child, before its first page opens.
// The CLI keeps its own inspector, locator generator, launch flags and storage state.
import fs from 'node:fs';
import { chromium } from 'playwright';
import { trackClickRequests, installClickTasks } from './click-requests.mjs';

const steps = [];
const launch = chromium.launch.bind(chromium);
chromium.launch = async (...args) => {
    const browser = await launch(...args);
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...options) => {
        const context = await newContext(...options);
        const newPage = context.newPage.bind(context);
        context.newPage = async (...args) => {
            const page = await newPage(...args);
            await trackClickRequests(
                page,
                installClickTasks,
                (_, text, click) => {
                    const requests = [];
                    steps.push({ text, requests, click });
                    return requests;
                },
                true,
            );
            return page;
        };
        return context;
    };
    return browser;
};
process.once('exit', () => {
    fs.writeFileSync(
        process.env.LAYA_CODEGEN_CLICK_FILE,
        JSON.stringify(
            steps
                .filter((s) => s.click.reached || s.requests.length)
                .map(({ text, requests }) => ({ text, requests })),
        ),
        { mode: 0o600 },
    );
});
