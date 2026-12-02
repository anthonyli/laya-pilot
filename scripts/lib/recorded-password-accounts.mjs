import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Engine } from './engine.mjs';
import { compilePasswordChangeScenario, passwordScenarioFingerprint } from './password-change-scenario.mjs';
import { BrowserDiagnostics, businessResponseFailed, registerSecret } from './diagnostics.mjs';
import { findRecordingAuth } from './recording-auth.mjs';
import { loadAuthState, restoreSessionStorage } from './auth-state.mjs';
import { schedulePhase } from './load-plan.mjs';
import { writePrivateJson } from './run-state.mjs';
import { finalizeRun } from './run-index.mjs';

export function selectedPasswordRecording(workbook, plan) {
    const rows = workbook.cases.filter(row => row.key === plan.case);
    const item = rows[0];
    const scenario = rows.length === 1 && compilePasswordChangeScenario(item, {
        origin: plan.url, recordedPages: workbook.recordedPages,
    });
    if (!scenario || passwordScenarioFingerprint(scenario) !== plan.passwordReplay)
        throw Error('录制的改密步骤已变化，请重新选择用例。');
    if (!scenario.success.length)
        throw Error('请给录制用例添加改密成功后可见的内容或到达的页面。');
    return { item, scenario };
}

// Only the initiating desktop process supplies the secret. Never serialize it in the plan.
export function requestReplayPassword(signal) {
    signal?.throwIfAborted();
    if (!process.send || !process.connected) throw Error('请在桌面用例中填写本次新密码。');
    return new Promise((resolve, reject) => {
        const fail = () => finish();
        const timer = setTimeout(fail, 10000);
        function finish(value) {
            clearTimeout(timer);
            process.off('message', receive);
            process.off('disconnect', fail);
            signal?.removeEventListener('abort', fail);
            if (typeof value === 'string' && value) resolve(registerSecret(value));
            else reject(Error('未收到本次新密码，请重新开始回放。'));
        }
        function receive(message) {
            if (message?.type === 'password-replay-input') finish(message.value);
        }
        process.on('message', receive);
        process.once('disconnect', fail);
        signal?.addEventListener('abort', fail, { once: true });
        process.send({ type: 'password-replay-input' }, error => { if (error) fail(); });
    });
}

function passwordStepMessage(scenario, step) {
    if (step === scenario.login?.account.step) return '填写本轮登录账号';
    if (step === scenario.login?.field.step || scenario.change.fields.some(f => f.step === step && f.role === 'current'))
        return '请到此账号的浏览器窗口输入当前密码，再点「已填写，继续」（限时 5 分钟）';
    if (scenario.change.fields.some(f => f.step === step && f.role === 'confirm'))
        return '请核对该账号窗口中的两次新密码，再点「确认提交」（限时 5 分钟）';
    if (step === scenario.login?.submit.step) return '提交登录';
    if (step === scenario.change.submit.step) return '提交改密';
    return '回放录制步骤';
}

// Keep the original response available across immediate navigation. Each intercepted
// submit is sent once, and its response is delivered unchanged to the submitting page.
async function observePasswordReceipt(page, submit) {
    const writes = submit.requests.filter(r => !['GET', 'HEAD', 'OPTIONS'].includes(r.method));
    if (writes.length !== 1) return null;
    const [write] = writes;
    let count = 0, outcome;
    await page.route(url => url.href === write.endpoint, async route => {
        const request = route.request();
        if (request.method() !== write.method || request.frame() !== page.mainFrame())
            return route.fallback();
        count++;
        let reply;
        try {
            reply = await route.fetch({ maxRetries: 0, maxRedirects: 0 });
            if (reply.ok()) {
                const body = /json/i.test(reply.headers()['content-type'] || '') ? await reply.json().catch(() => null) : null;
                if (businessResponseFailed(body)) outcome = 'rejected';
                else if (reply.status() === 204 || body?.success === true || body?.ok === true) outcome = 'accepted';
            } else if (reply.status() >= 400) outcome = 'rejected';
            await route.fulfill({ response: reply });
        } catch {
            await route.abort().catch(() => {});
        } finally { await reply?.dispose().catch(() => {}); }
    });
    return () => count === 1 ? outcome : undefined;
}

export async function replayPasswordAccounts({ browser, config, model, plan, item, scenario, newPassword, signal, progress }) {
    const rows = plan.accounts.map((account, index) => ({
        id: String(index + 1), title: account, status: '未执行', reason: '尚未开始。',
    }));
    const report = { kind: 'recorded-password-replay', input: item.title, results: rows };
    const checkpoint = () => writePrivateJson(path.join(config.out, 'results.json'), report);
    checkpoint();
    await schedulePhase(plan, plan.phases[0], async (account, round) => {
        const row = rows[round.number - 1];
        const log = message => console.log(`[第 ${round.number} 轮 · ${account}] ${message}`);
        row.status = '执行中';
        row.reason = '正在打开此账号的浏览器窗口。';
        checkpoint();
        let context, page, receipt;
        try {
            const settings = {
                ...config, url: scenario.entryUrl, replayLoginUser: account, user: account,
                out: path.join(config.out, 'samples', row.id), runId: randomUUID(),
                decisionStrategy: 'off', confirmedNewPassword: newPassword,
                async onPasswordReplayStep(step) {
                    if (step === scenario.change.submit.step) receipt = await observePasswordReceipt(page, scenario.change.submit);
                    row.reason = `第 ${step} 步 · ${passwordStepMessage(scenario, step)}`;
                    log(row.reason);
                    checkpoint();
                },
            };
            let saved, managed;
            if (!scenario.login) {
                managed = await findRecordingAuth(config.credentialRoot, scenario.entryUrl, account);
                if (!managed) throw Error('请先为这个账号录制登录，再回放账户设置页。');
                settings.authState = managed.authState;
                settings.authSessionStorage = true;
                saved = await loadAuthState(settings);
                if (!saved) throw Error('未找到该账号保存的登录态。');
            }
            signal?.throwIfAborted();
            context = await browser.newContext({ storageState: saved?.storageState });
            context.setDefaultTimeout(config.pageTimeout);
            await restoreSessionStorage(context, saved, settings);
            page = await context.newPage();
            if (managed) {
                await page.goto(managed.info.landingUrl, { waitUntil: 'domcontentloaded' });
                await page.locator(managed.info.check).waitFor({ state: 'visible' });
                if (new URL(page.url()).origin !== new URL(settings.url).origin) throw Error('登录态已失效。');
            }
            await page.goto(settings.url, { waitUntil: 'domcontentloaded' });
            const diagnostics = new BrowserDiagnostics(context, { checkBusinessResponses: true });
            const engine = new Engine(page, model, settings, diagnostics);
            const result = await engine.runCase(item, { useRecordedStepCount: true });
            // Keep the operation outcome independent from optional reads and browser health.
            const expectations = result.assertions?.filter(a => !result.health_checks?.includes(a));
            const submission = receipt?.();
            const changed = submission === 'accepted' && result.stepsCompleted && expectations?.length &&
                expectations.every(a => a.status === '通过');
            if (changed) row.passwordChangeConfirmed = true;
            row.status = result.status;
            if (submission === 'rejected') {
                row.status = '失败';
                row.reason = '站点拒绝了本次改密提交。';
            } else {
                row.reason = result.status === '通过' ? '录制的改密步骤和预期均已通过。' :
                    (changed ? '站点已确认改密，其他用例检查未通过。' : '') + (result.reason || result.category);
            }
        } catch {
            row.status = signal?.aborted ? '已取消' : '阻断';
            row.reason = !scenario.login && !context ? '请先录制并保存这个账号的登录态。' :
                '请核对账号登录状态、录制页面和表单，再重新回放。';
        } finally {
            log(row.status);
            await context?.close().catch(() => {});
            checkpoint();
        }
    }, { signal, progress });
    report.verdict = signal?.aborted ? '已取消' : rows.every(r => r.status === '通过') ? '通过' :
        rows.every(r => r.passwordChangeConfirmed) ? '已改密（用例检查异常）' : '未通过';
    checkpoint();
    await finalizeRun(config.out, config.credentialRoot);
    return report;
}
