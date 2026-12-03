import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LATEST_RUN, projectRunsDirectory, RUN_FILES } from './run-layout.mjs';
import { writePrivateJson } from './run-state.mjs';
import { draftReason, recordingReadiness } from './recording-cases.mjs';
import { eventLabel, informationalEmptyRead } from './diagnostics.mjs';
import { reportStyles, setupScreenshotViewer } from './report-presentation.mjs';

const reportLogo = readFileSync(new URL('../../assets/falcon-96.png', import.meta.url)).toString(
    'base64',
);

// Turns any run directory (ordinary Excel, structured plan or Playwright replay)
// into one view: a reliability verdict, then every case with its timeline and
// screenshots. index.html references files in the directory; it is not inlined.

const PASS = new Set(['通过', '已验证', '已完成', '预期失败', 'passed', 'expected']);
const FAIL = new Set(['失败', '未生成', 'failed', 'unexpected', 'timedOut']);
const UNVERIFIED = new Set(['未验证', '待补证', '部分验证']);
const NEUTRAL = new Set(['不适用', '未选择', '跳过', 'skipped']);
const PASSWORD_CHANGE_REPORT = '账号改密';

export function outcome(status = '') {
    if (PASS.has(status)) return 'pass';
    if (FAIL.has(status)) return 'fail';
    if (UNVERIFIED.has(status)) return 'unverified';
    if (NEUTRAL.has(status)) return 'neutral';
    if (status === '不稳定' || status === 'flaky') return 'flaky';
    return 'blocked'; // 阻断, 中断, 未执行…, 未完成, interrupted
}

const count = (items, test) => items.filter(test).length;

function diagnosticTone(entry, fallback = 'fail') {
    if (entry.severity === 'info' || entry.kind === 'requestcancelled') return 'neutral';
    if (entry.severity === 'warning') return 'unverified';
    if (typeof entry.status === 'string' && !/^\d+$/.test(entry.status))
        return outcome(entry.status);
    return fallback;
}

function browserDiagnostic(event, healthChecks) {
    return {
        tone: informationalEmptyRead(event, healthChecks) ? 'neutral' : diagnosticTone(event),
        text: (event.severity === 'warning' ? '脚本警告 · ' + (event.step?.index ? '第 ' + event.step.index + ' 步 · ' : '') : '') +
            (event.kind ? eventLabel(event) : event.message || event.text || ''),
    };
}

function fromOrdinary(summary) {
    const cases = (summary.results || []).map((r) => ({
        id: r.id,
        title: r.title,
        location: r.sheet ? `${r.sheet} 第${r.row}行` : '',
        status: r.status,
        stepsCompleted: r.stepsCompleted,
        reason: r.reason,
        category: r.category,
        passwordChangeConfirmed: r.passwordChangeConfirmed === true,
        passwordChangeManuallyConfirmed: r.passwordChangeManuallyConfirmed === true,
        directory: r.evidence_dir || '',
        durationMs: r.duration_ms,
        screenshot: r.screenshot,
        screenshotError: r.screenshot_error,
        trace: r.trace,
        traceError: r.trace_error,
        timeline: (r.evidence || []).map((e) => ({
            label: `${e.phase === 'step' ? '步骤' : e.phase === 'assertion' ? '预期' : e.phase} ${e.index ?? ''}`,
            text: e.text,
            status: e.status,
            at: e.at,
            durationMs: e.durationMs,
            screenshot: e.screenshot,
            error: e.screenshot_error,
            notes: e.notes,
            recordedRequests: e.recordedRequests,
            replayRequests: e.replayRequests,
        })),
        assertions: r.assertions || [],
        checks: r.health_checks || [],
        events: (r.browser_events || []).map(event => browserDiagnostic(event, r.health_checks)),
        network: (r.network_errors || []).map((e) => ({
            tone: diagnosticTone(e),
            text: `${e.status ?? ''} ${e.url ?? ''}`.trim(),
        })),
        unidentified: (r.unidentified_controls || []).length,
    }));
    return {
        kind:
            summary.kind === 'managed-password-change' || summary.kind === 'recorded-password-replay' ||
            (summary.kind == null && summary.input === 'KB 首次登录改密')
                ? PASSWORD_CHANGE_REPORT
                : '普通 Excel 用例',
        source: [summary.input, summary.url].filter(Boolean).join(' · '),
        durationMs: summary.durationMs,
        decisionStrategy: summary.decisionStrategy,
        provider: summary.provider,
        error: summary.error,
        cases,
        warnings: summary.import_warnings || [],
        selection: summary.selection,
        modelCalls: summary.metrics?.model_calls,
        modelErrors: summary.metrics?.model_errors,
    };
}

function fromStructured(summary) {
    const cases = (summary.results || []).map((r) => ({
        id: r.id,
        title: r.title,
        location: r.operation || '',
        status: r.status,
        reason: r.reason,
        category: r.diagnosis?.category,
        directory: r.evidence ? path.posix.dirname(r.evidence) : '',
        durationMs: r.durationMs,
        screenshot: r.evidence,
        trace: r.trace,
        traceError: r.trace_error,
        timeline: (r.attempts || []).map((a) => ({
            label: `${a.text || a.step}${a.attempt > 1 ? ` · 第${a.attempt}次` : ''}`,
            text: a.reason,
            status: a.status,
            screenshot: a.evidence,
            replayRequests: a.replayRequests,
            durationMs: a.durationMs,
        })),
        assertions: [],
        checks: [],
        events: (r.browserEvents || []).map(event => browserDiagnostic(event)),
        network: [],
    }));
    return {
        kind: summary.mode === 'generate' ? '从页面生成用例' : '结构化用例',
        source: summary.caseFile || summary.moduleUrl,
        durationMs: summary.durationMs,
        decisionStrategy: summary.decisionStrategy,
        provider: summary.provider,
        error: summary.error ? { message: summary.error, screenshot: summary.runEvidence } : null,
        pendingWrite: summary.pendingWrite,
        cases,
        warnings: [],
        modelCalls: summary.metrics?.modelCalls,
        modelErrors: summary.metrics?.modelErrors,
    };
}

const PLAYWRIGHT_STATUS = {
    passed: '通过',
    expected: '通过',
    failed: '失败',
    unexpected: '失败',
    timedOut: '失败',
    flaky: '不稳定',
    skipped: '跳过',
    interrupted: '中断',
};
export const INTERRUPTED_REPLAY_VERDICT = '回放已中止，结果不完整';

function playwrightClickSteps(attachments = []) {
    const file = attachments.find(
        (a) => a.name === 'click-requests' && a.contentType === 'application/json',
    );
    if (!file?.body) return [];
    try {
        const steps = JSON.parse(Buffer.from(file.body, 'base64').toString());
        return Array.isArray(steps) ? steps : [];
    } catch {
        return [];
    }
}

function fromPlaywright(report, out) {
    const relative = (file) => (file ? path.relative(out, file).split(path.sep).join('/') : '');
    const statusLabel = (status) => PLAYWRIGHT_STATUS[status] || status || '未完成';
    const cases = [];
    const walk = (suite, trail) => {
        for (const spec of suite.specs || [])
            for (const t of spec.tests || []) {
                const results = t.results || [];
                const retried = results.length > 1;
                const attempts = results.map((result, index) => {
                    const label = `第 ${index + 1} 次尝试`;
                    const files = (result.attachments || []).filter((a) => a.path);
                    const screenshot = files.findLast((a) => a.contentType?.startsWith('image/'));
                    const errors = (result.errors || []).map((e) => e.message).filter(Boolean);
                    return { result, label, files, screenshot, errors };
                });
                const last = attempts.at(-1);
                const evidence = attempts.flatMap((a) => a.files);
                const trace = evidence.findLast((a) => a.name === 'trace');
                const evidenceFile = attempts.findLast((a) => a.screenshot)?.screenshot || trace;
                const lastStatus = last?.result.status;
                let status = statusLabel(t.status || lastStatus);
                // Playwright folds interrupted attempts and tests that never ran into "skipped".
                if (lastStatus === 'interrupted') status = statusLabel(lastStatus);
                else if (t.status === 'skipped' && !last && t.expectedStatus !== 'skipped')
                    status = '未执行';
                else if (t.status === 'expected' && t.expectedStatus === 'failed')
                    status = '预期失败';
                cases.push({
                    id: String(cases.length + 1).padStart(3, '0'),
                    title: [...trail, spec.title].filter(Boolean).join(' › '),
                    location: `${spec.file}:${spec.line}`,
                    status,
                    reason: attempts
                        .flatMap((a) =>
                            a.errors.map((error) => (retried ? `${a.label}：${error}` : error)),
                        )
                        .join('\n'),
                    directory: evidenceFile ? path.posix.dirname(relative(evidenceFile.path)) : '',
                    durationMs:
                        last && results.every((r) => Number.isFinite(r.duration) && r.duration >= 0)
                            ? results.reduce((sum, r) => sum + r.duration, 0)
                            : undefined,
                    screenshot: relative(last?.screenshot?.path),
                    timeline: attempts.flatMap(({ result, label, screenshot }, index) => [
                        ...(retried
                            ? [
                                  {
                                      label,
                                      durationMs: result.duration,
                                      status: statusLabel(result.status),
                                      screenshot:
                                          index < attempts.length - 1
                                              ? relative(screenshot?.path)
                                              : '',
                                  },
                              ]
                            : []),
                        ...playwrightClickSteps(result.attachments),
                        ...(result.steps || []).map((s) => ({
                            label: s.title,
                            durationMs: s.duration,
                            status: s.error ? '失败' : '通过',
                        })),
                    ]),
                    attachments: attempts.flatMap((a) =>
                        a.files.map((file) => ({
                            name: retried ? `${a.label} · ${file.name}` : file.name,
                            path: relative(file.path),
                            isImage: file.contentType?.startsWith('image/'),
                        })),
                    ),
                    trace: relative(trace?.path),
                    assertions: [],
                    checks: [],
                    events: [],
                    network: [],
                });
            }
        for (const child of suite.suites || []) walk(child, [...trail, child.title]);
    };
    for (const suite of report.suites || []) walk(suite, []);
    return {
        kind: '录制回放（Playwright）',
        source: report.config?.rootDir,
        durationMs: report.stats?.duration,
        cases,
        interrupted: cases.some((c) => c.status === PLAYWRIGHT_STATUS.interrupted),
        error: report.errors?.length
            ? { message: report.errors.map((e) => e.message).join('\n') }
            : null,
        externalReport: 'playwright-report/index.html',
    };
}

function passwordChangeProblems(cases) {
    const groups = new Map();
    for (const item of cases) {
        const state = outcome(item.status);
        if (state !== 'fail' && state !== 'blocked') continue;
        const reason = item.reason || '本次记录没有保存具体原因。';
        const key = JSON.stringify([state, item.category || '', reason]);
        if (!groups.has(key))
            groups.set(key, { state, category: item.category, reason, accounts: [] });
        groups.get(key).accounts.push({ id: item.id, title: item.title });
    }
    return [...groups.values()].map(({ state, category, reason, accounts }) => ({
        level: state === 'fail' ? 'bad' : 'warn',
        text: `${accounts.length} 个账号${state === 'fail' ? '失败' : '被阻断'}${category ? '（' + category + '）' : ''}。${reason}`,
        accounts,
    }));
}

function onlyApiCheckPending(item) {
    const { assertions, checks } = item;
    return (
        item.stepsCompleted === true &&
        checks.some((c) => c.kind === 'api' && c.status === '未验证') &&
        assertions.some((a) => a.status === '通过' && !checks.some((c) => c.text === a.text)) &&
        [...checks, ...assertions].every(
            (a) => a.status === '通过' || (a.kind === 'api' && a.status === '未验证'),
        )
    );
}

/** Reliability signals: what a reader must know before trusting the result. */
export function assess(view, { interrupted = false } = {}) {
    const { cases } = view;
    const signals = [];
    const add = (level, text) => signals.push({ level, text });
    const tally = (kind) => count(cases, (c) => outcome(c.status) === kind);
    const passed = tally('pass');
    const failed = tally('fail');
    const blocked = tally('blocked');
    const flaky = tally('flaky');
    const skipped = count(cases, (c) => c.status === '跳过' || c.status === 'skipped');
    const allSkipped = skipped > 0 && skipped === cases.length;
    const unverifiedCases = tally('unverified');
    const partial = cases.filter((c) => c.status === '部分验证');
    const assertions = cases.flatMap((c) => c.assertions);
    const unverified = count(assertions, (a) => outcome(a.status) === 'unverified');
    const checks = cases.flatMap((c) => c.checks);
    const problems = cases.reduce(
        (n, c) =>
            n + count([...c.events, ...c.network], (entry) => !entry.tone || entry.tone === 'fail'),
        0,
    );
    const missingShots = cases.reduce(
        (n, c) => n + (c.screenshotError ? 1 : 0) + count(c.timeline, (t) => t.error),
        0,
    );

    if (view.error) add('bad', `运行没有正常完成：${view.error.message ?? view.error}`);
    if (!cases.length && !view.error) add('bad', '没有执行任何用例。');
    const accountReport = view.kind === PASSWORD_CHANGE_REPORT;
    if (accountReport) signals.push(...passwordChangeProblems(cases));
    else if (failed) add('bad', `${failed} 条用例失败，先看下方标红的用例。`);
    if (allSkipped) add('warn', `全部 ${skipped} 条用例均被跳过，没有实际执行。`);
    else if (skipped) add('info', `${skipped} 条用例被跳过。`);
    if (flaky) add('warn', `${flaky} 条用例结果不稳定，请查看重试和前次失败证据。`);
    if (blocked && !accountReport)
        add('warn', `${blocked} 条用例被阻断或没有执行完，它们的结论不代表页面功能是否正确。`);
    if (unverifiedCases || unverified)
        add(
            'warn',
            `${unverified || unverifiedCases} 条预期无法自动判定（未验证），需要补充可观察的预期或人工确认。`,
        );
    const failedChecks = count(checks, (c) => diagnosticTone(c, 'neutral') === 'fail');
    for (const c of cases) {
        for (const check of c.checks.filter(check => check.severity === 'warning'))
            add('info', c.id + ' · 脚本警告 · ' + check.reason);
    }
    if (failedChecks || problems)
        add('warn', `执行中发现 ${failedChecks + problems} 个页面、脚本或接口错误，详见各用例。`);
    if (count(checks, (c) => outcome(c.status) === 'unverified'))
        add('info', '部分环境检查未观察到对应请求，标为未验证。');
    if (view.modelErrors) add('warn', `模型调用失败 ${view.modelErrors} 次。`);
    if (missingShots) add('warn', `${missingShots} 张截图没有采集成功，证据不完整。`);
    if (view.warnings?.length) add('warn', `读取用例时有 ${view.warnings.length} 条警告。`);
    if (view.selection && view.selection.selected < view.selection.total)
        add(
            'info',
            `Excel 共 ${view.selection.total} 条，本轮执行 ${view.selection.selected} 条。`,
        );
    if (view.pendingWrite) add('bad', '存在未确认的写操作，核对 logs/checkpoint.json 后再重跑。');
    if (view.modelCalls === 0 && !view.modelErrors && view.kind !== '录制回放（Playwright）')
        add('info', '本轮没有调用模型，结果来自固定规则和断言。');

    let verdict;
    if (interrupted || view.interrupted)
        verdict = { level: 'bad', text: INTERRUPTED_REPLAY_VERDICT };
    else if (accountReport && failed && cases.every(c => c.passwordChangeConfirmed || c.passwordChangeManuallyConfirmed))
        verdict = { level: 'warn', text: cases.every(c => c.passwordChangeManuallyConfirmed)
            ? '已改密（人工确认，接口检查异常）' : '已改密（用例检查异常）' };
    else if (signals.some((s) => s.level === 'bad')) verdict = { level: 'bad', text: '未通过' };
    else if (allSkipped) verdict = { level: 'warn', text: '未执行' };
    else if (blocked && blocked + skipped === cases.length)
        verdict = { level: 'warn', text: '未完成' };
    else if (flaky) verdict = { level: 'warn', text: '结果不稳定，需要复核' };
    else if (
        cases.some((c) =>
            c.timeline?.some((e) => e.label?.startsWith('步骤') && e.status === '未验证'),
        )
    )
        verdict = { level: 'warn', text: '录制步骤待复核' };
    else if (partial.length && partial.length + passed === cases.length) {
        const apiOnly = !failedChecks && !problems && partial.every(onlyApiCheckPending);
        verdict = {
            level: 'warn',
            kind: 'partial',
            text: apiOnly ? '页面验证通过，接口待复核' : '部分验证，需复核',
        };
    } else if (signals.some((s) => s.level === 'warn'))
        verdict = { level: 'warn', text: '通过，但需要复核' };
    else verdict = { level: 'ok', text: '通过，证据完整' };
    if (!signals.length && verdict.level === 'ok')
        add(
            'ok',
            accountReport
                ? `已确认全部 ${passed} 个账号的目标密码。`
                : '全部用例通过，没有发现阻断、未验证预期、执行错误或缺失的截图。',
        );
    return {
        verdict,
        signals,
        passed,
        partial: partial.length,
        failed,
        blocked,
        flaky,
        skipped,
        unverified,
        total: cases.length,
    };
}

export async function readRun(out) {
    const file = path.join(out, RUN_FILES.results);
    const summary = JSON.parse(await fs.readFile(file, 'utf8'));
    // Playwright records absolute, symlink-resolved paths (/tmp → /private/tmp on macOS).
    if (summary.suites && summary.config) return fromPlaywright(summary, await fs.realpath(out));
    const view = 'authStatus' in summary || 'moduleUrl' in summary ? fromStructured(summary) : fromOrdinary(summary);
    const setup = await fs.readFile(path.join(out, 'logs', 'prerequisites.json'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
    });
    if (setup) view.prerequisites = JSON.parse(setup);
    return view;
}

// Terminal colour codes leak into Playwright error messages ("[2m … [22m").
const plain = (value) => String(value ?? '').replace(/\u001b?\[[0-9;]*m/g, '');
const escape = (value) =>
    plain(value).replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
/** Local wall-clock time with milliseconds, e.g. 13:47:26.195. */
const clock = (iso) => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    const pad = (n, size = 2) => String(n).padStart(size, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
};
const localDate = (iso) => {
    const date = new Date(iso);
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};
const href = (file) => file.split('/').map(encodeURIComponent).join('/');
const ORDER = { fail: 0, flaky: 1, blocked: 2, unverified: 3, neutral: 4, pass: 5 };

function screenshotButton(file, caption, attachmentLabel) {
    if (!file) return '';
    const src = href(file);
    const label = escape(caption);
    const thumbnail = `<img loading="lazy" src="${src}" alt="">
        <span class="shot-icon" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="10" cy="10" r="6"/><path d="m15 15 6 6M7 10h6m-3-3v6"/></svg></span>`;
    return `<button type="button" class="${attachmentLabel ? 'image-link' : 'shot'}" data-shot="${src}" data-caption="${label}" aria-haspopup="dialog" aria-label="放大查看：${label}">${attachmentLabel ? escape(attachmentLabel) : thumbnail}</button>`;
}

function duration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '未记录';
    if (ms < 1000) return Math.round(ms) + ' 毫秒';
    if (ms < 60000) return Number((ms / 1000).toFixed(2)) + ' 秒';
    const seconds = Math.floor(ms / 1000);
    return Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒';
}

const staticRequestRow = '<tr class="static-resource">';

function requestFilter(caseMarkup) {
    const empty = !caseMarkup.includes(staticRequestRow);
    return `<label class="resource-filter"><input type="checkbox" id="show-static-resources"${empty ? ' disabled' : ''}> 显示静态资源（JS、CSS、图片等）</label>${empty ? ' <small>本报告的点击步骤未记录静态资源请求</small>' : ''}`;
}

function staticRequest(row) {
    if (!row) return false;
    if (['Script', 'Stylesheet', 'Image', 'Font', 'Media'].includes(row.resourceType)) return true;
    if (!['GET', 'HEAD'].includes(row.method)) return false;
    if (/json/i.test(row.mimeType || '')) return false;
    if (
        /^(?:image|font|audio|video)\/|javascript|ecmascript|text\/css|application\/(?:wasm|font)/i.test(
            row.mimeType || '',
        )
    )
        return true;
    return /\.(?:[cm]?js|css|map|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|wasm|mp[34]|webm|wav)(?:[?#]|$)/i.test(
        row.endpoint,
    );
}

function clickRequestTable(recorded, replayed, recordingOnly = false) {
    if (!Array.isArray(recorded) && !Array.isArray(replayed)) return '';
    const pairs = [];
    const indexed = new Map();
    for (const [side, rows] of [
        ['recorded', recorded],
        ['replayed', replayed],
    ]) {
        const counts = new Map();
        for (const row of rows || []) {
            const key = JSON.stringify([row.click || 1, row.method, row.endpoint]);
            const index = counts.get(key) || 0;
            counts.set(key, index + 1);
            const occurrences = indexed.get(key) || [];
            indexed.set(key, occurrences);
            if (!occurrences[index]) {
                occurrences[index] = {
                    method: row.method,
                    endpoint: row.endpoint,
                    click: row.click,
                    clickLabel: row.clickLabel,
                };
                pairs.push(occurrences[index]);
            }
            occurrences[index][side] = row;
        }
    }
    function value(row, measured) {
        if (!row) return measured ? '未观察到' : '未采集';
        return [
            row.status,
            Number.isFinite(row.durationMs) ? row.durationMs + ' ms' : '',
            row.outcome !== '完成' && row.outcome,
        ]
            .filter(Boolean)
            .map(escape)
            .join(' · ');
    }
    if (!pairs.length)
        return (
            '<div class="note">点击接口 · ' +
            [recorded && '录制无请求', replayed && '回放无请求'].filter(Boolean).join(' · ') +
            '</div>'
        );
    return (
        '<table class="click-requests"><caption>点击接口</caption><thead><tr><th>接口</th><th>录制状态 / 耗时</th>' +
        (recordingOnly ? '' : '<th>回放状态 / 耗时</th>') +
        '</tr></thead><tbody>' +
        (pairs.every((p) => staticRequest(p.replayed || p.recorded))
            ? '<tr class="api-empty"><td colspan="' +
              (recordingOnly ? 2 : 3) +
              '">本次点击未观察到 API 请求</td></tr>'
            : '') +
        pairs
            .map(
                (pair) =>
                    (staticRequest(pair.replayed || pair.recorded)
                        ? staticRequestRow + '<td>'
                        : '<tr><td>') +
                    (pair.click
                        ? '<small>点击 ' +
                          escape(pair.click) +
                          ' · ' +
                          escape(pair.clickLabel) +
                          '</small> '
                        : '') +
                    escape(pair.method) +
                    ' ' +
                    escape(pair.endpoint) +
                    '</td><td>' +
                    value(pair.recorded, recorded) +
                    '</td>' +
                    (recordingOnly ? '' : '<td>' + value(pair.replayed, replayed) + '</td>') +
                    '</tr>',
            )
            .join('') +
        '</tbody></table>'
    );
}

export async function writeRecordingReport(file, generated) {
    const { drafts } = recordingReadiness(generated.cases);
    const reasons = new Map(drafts.map((item) => [item.id, draftReason(item)]));
    const cases = generated.cases.map((c) => {
        const steps = c.steps.split('\n').map((step, i) => {
            const click = c.clickSteps?.find((s) => s.index === i + 1);
            return (
                '<li><div class="step"><b>' +
                escape(step) +
                '</b>' +
                clickRequestTable(click?.requests, undefined, true) +
                '</div></li>'
            );
        });
        return (
            '<section><h2>' +
            escape(c.id + ' · ' + c.title) +
            '</h2>' +
            (reasons.has(c.id) ? '<p>草稿 · ' + escape(reasons.get(c.id)) + '。</p>' : '') +
            '<ul class="timeline">' +
            steps.join('') +
            '</ul></section>'
        );
    });
    const caseMarkup = cases.join('');
    await fs.writeFile(
        file,
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Falcon · 录制步骤</title><style>' +
            reportStyles +
            '</style><main><h1>录制步骤</h1>' +
            requestFilter(caseMarkup) +
            caseMarkup +
            (generated.formCandidates?.length
                ? '<section><h2>表单校验候选</h2><table><thead><tr><th>页面 / 表单</th><th>字段</th><th>场景</th><th>测试输入</th><th>待确认的预期</th></tr></thead><tbody>' +
                  generated.formCandidates
                      .map(
                          (c) =>
                              '<tr>' +
                              [
                                  [c.page, c.form].filter(Boolean).join(' · '),
                                  c.field,
                                  c.scenario,
                                  c.input,
                                  c.expected,
                              ]
                                  .map((value) => '<td>' + escape(value) + '</td>')
                                  .join('') +
                              '</tr>',
                      )
                      .join('') +
                  '</tbody></table></section>'
                : '') +
            '</main></html>',
        { flag: 'wx', mode: 0o600 },
    );
}

function caseHtml(c, accountReport) {
    const kind = outcome(c.status);
    const shot = (file, label) => screenshotButton(file, `${c.id} · ${c.title} · ${label}`);
    const rows = c.timeline
        .map(
            (t) => `<li class="${outcome(t.status)}">
  <div class="step">${t.status ? `<span class="badge ${outcome(t.status)}">${escape(t.status)}</span>` : ''}
  <b>${escape(t.label)}</b> ${escape(t.text || '')}${t.at || Number.isFinite(t.durationMs) ? `<small>${t.at ? escape(clock(t.at)) + ' · ' : ''}耗时 ${duration(t.durationMs)}</small>` : ''}
  ${clickRequestTable(t.recordedRequests, t.replayRequests)}
  ${(t.notes || []).map((note) => `<div class="note">${escape(note)}</div>`).join('')}
  ${t.error ? `<div class="note">${escape(t.error)}</div>` : ''}</div>
  ${shot(t.screenshot, t.label)}
</li>`,
        )
        .join('\n');
    const issues = [
        ...c.checks.map((x) => ({
            tone: diagnosticTone(x, 'neutral'),
            text: `${x.status} · ${x.text}${x.reason ? '：' + x.reason : ''}`,
        })),
        ...c.events,
        ...c.network,
    ];
    return `<details class="case ${kind}" ${kind === 'pass' || kind === 'neutral' ? '' : 'open'} id="case-${escape(c.id)}">
<summary><span class="badge ${kind}">${escape(c.status)}</span> <span class="case-id">${escape(c.id)}</span> <span class="case-title">${escape(c.title)}</span>
${accountReport ? '' : `<small>${escape(c.location || '')} · 用例耗时 ${duration(c.durationMs)}</small>`}</summary>
<div class="case-body">
${c.reason ? `<p class="reason">${escape(c.reason)}${c.category ? ` <small>（${escape(c.category)}）</small>` : ''}</p>` : ''}
${issues.length ? `<details class="diagnostics"><summary>检查与诊断（${issues.length}）</summary><ul class="issues">${issues.map((i) => `<li class="${escape(i.tone || 'fail')}">${escape(i.text ?? i)}</li>`).join('')}</ul></details>` : ''}
${rows ? `<h3>执行步骤</h3><ol class="timeline">${rows}</ol>` : ''}
${c.screenshot ? `<div class="final"><b>用例结束时的页面</b>${shot(c.screenshot, '用例结束')}</div>` : ''}
${c.screenshotError ? `<p class="note">${escape(c.screenshotError)}</p>` : ''}
${c.trace ? `<p class="files">执行轨迹：<a href="${href(c.trace)}">${escape(c.trace)}</a> · 查看：<code>npx playwright show-trace ${escape(c.trace)}</code></p>` : ''}
${c.traceError ? `<p class="note">${escape(c.traceError)}</p>` : ''}
${(c.attachments || []).length ? `<p class="files">${c.attachments.map((a) => (a.isImage ? screenshotButton(a.path, `${c.id} · ${a.name}`, a.name) : `<a href="${href(a.path)}">${escape(a.name)}</a>`)).join(' · ')}</p>` : ''}
${c.directory ? `<p class="files">证据目录：<a href="${href(c.directory)}/">${escape(c.directory)}/</a></p>` : ''}
</div></details>`;
}

export function renderIndex(view, assessment, files, hasTrace = false) {
    const cases = [...view.cases].sort(
        (a, b) => ORDER[outcome(a.status)] - ORDER[outcome(b.status)],
    );
    const accountReport = view.kind === PASSWORD_CHANGE_REPORT;
    const caseMarkup = cases.map((c) => caseHtml(c, accountReport)).join('\n');
    const { verdict, signals } = assessment;
    const signalMarkup = signals
        .map(({ level, text, accounts }) => {
            const links = accounts?.map(
                ({ id, title }) =>
                    `<a href="#case-${escape(encodeURIComponent(id))}">${escape(title)}</a>`,
            );
            return `<li class="${level}">${escape(text)}${links ? '<div class="affected-accounts">' + links.join('、') + '</div>' : ''}</li>`;
        })
        .join('');
    const stat = (label, value, kind) =>
        `<div class="stat ${value ? kind : ''}"><b>${value}</b><span>${label}</span></div>`;
    const links = files
        .map(
            ([name, description]) =>
                `<li><a href="${href(name)}">${escape(name)}</a><span>${escape(description)}</span></li>`,
        )
        .join('');
    return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Falcon · ${escape(verdict.text)}</title>
<style>${reportStyles}</style></head><body>
<header class="masthead"><div class="brand-row"><div class="brand"><img src="data:image/png;base64,${reportLogo}" width="32" height="32" alt="">Falcon</div>
<small>生成于 ${escape(new Date().toLocaleString('zh-CN'))}</small></div></header>
<main><h1>${accountReport ? '账号改密报告' : '测试报告'}</h1>
<p class="meta">${escape(view.kind)}${view.source ? ' · ' + escape(view.source) : ''}${view.decisionStrategy ? ' · 决策策略：' + escape({ 'model-first': '模型优先', fallback: '按需兜底', off: '关闭模型' }[view.decisionStrategy] || view.decisionStrategy) : ''}${view.provider && view.decisionStrategy !== 'off' ? ' · 模型：' + escape(view.provider) : ''}</p>
<div class="overview"><section class="verdict ${verdict.level}"><h2>${escape(verdict.text)}</h2>
<ul class="signals">${signalMarkup}</ul></section>
<div class="stats">${accountReport && !Number.isFinite(view.durationMs) ? '' : stat('运行总耗时', duration(view.durationMs), '')}${stat(accountReport ? '账号' : '用例', assessment.total, '')}${stat('通过', assessment.passed, 'pass')}${stat('失败', assessment.failed, 'fail')}${assessment.partial ? stat('部分验证', assessment.partial, 'unverified') : ''}${assessment.flaky ? stat('不稳定', assessment.flaky, 'blocked') : ''}${assessment.skipped ? stat('跳过', assessment.skipped, '') : ''}${stat('阻断/未完成', assessment.blocked, 'blocked')}${accountReport ? '' : stat('未验证预期', assessment.unverified, 'unverified')}</div></div>
${view.error?.screenshot && !view.cases.some((c) => c.screenshot === view.error.screenshot) ? `<section class="run-evidence final"><h3>运行失败时的页面</h3>${screenshotButton(view.error.screenshot, '运行失败时的页面')}</section>` : ''}
${view.externalReport ? `<p>Playwright 原始报告：<a href="${href(view.externalReport)}">${escape(view.externalReport)}</a></p>` : ''}
${view.prerequisites?.length ? `<h2 class="section-title">前置用例</h2><ul>${view.prerequisites.map(step =>
    `<li>${escape(step.name)} · ${escape(step.title)} — ${escape(step.status)}${step.detail ? ' · ' + escape(step.detail) : ''}</li>`).join('')}</ul>` : ''}
<h2 class="section-title">${accountReport ? '账号结果' : '用例'}</h2>
${requestFilter(caseMarkup)}
${caseMarkup || '<p>没有用例结果。</p>'}
<h2 class="section-title">本目录文件</h2><div class="resources"><ul class="file-list">${links}</ul>
${hasTrace || view.cases.some((c) => c.trace) ? `<p><small>执行轨迹记录了每次点击、页面变化和接口请求：<code>npx playwright show-trace 文件路径</code>，或把文件拖到 https://trace.playwright.dev 打开（只在本机浏览器中解析）。通过的用例不保留轨迹。</small></p>` : ''}
</div></main>
<dialog class="viewer" aria-labelledby="viewer-title"><header><span class="viewer-title" id="viewer-title">截图</span>
<button type="button" autofocus aria-label="关闭大图"><svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg></button></header><img alt=""></dialog>
<script>(${setupScreenshotViewer.toString()})();</script>
</body></html>
`;
}

/** Plain-text report for runs whose executor does not write summary.md. */
export function renderSummary(view, assessment) {
    const cell = (v) =>
        plain(v)
            .replace(/[|\n\r]+/g, ' ')
            .slice(0, 300);
    const lines = [
        `# ${assessment.verdict.text}`,
        '',
        `${view.kind}${view.source ? '：' + view.source : ''}`,
        '',
        ...assessment.signals.map((s) =>
            s.accounts
                ? `- ${escape(s.text)}\n  ${s.accounts.map((a) => escape(a.title)).join('、')}`
                : `- ${s.text}`,
        ),
        '',
        [
            `通过 ${assessment.passed}`,
            `失败 ${assessment.failed}`,
            ...(assessment.flaky ? [`不稳定 ${assessment.flaky}`] : []),
            ...(assessment.skipped ? [`跳过 ${assessment.skipped}`] : []),
            `阻断/未完成 ${assessment.blocked}`,
            `共 ${assessment.total}。`,
        ].join('，'),
        '',
        view.kind === PASSWORD_CHANGE_REPORT
            ? '|编号|账号|结果|原因|证据|'
            : '|编号|用例|结果|原因|证据|',
        '|---|---|---|---|---|',
        ...view.cases.map(
            (c) =>
                `|${cell(c.id)}|${cell(c.title)}|${cell(c.status)}|${cell(c.reason)}|${c.directory ? `[${c.directory}](${c.directory}/)` : ''}|`,
        ),
        '',
    ];
    return lines.join('\n');
}

const DESCRIPTIONS = [
    [RUN_FILES.summary, '文字版报告，适合直接阅读或交给 AI'],
    [RUN_FILES.results, '机器可读的完整结果'],
    [RUN_FILES.workbook, '每条用例一行的结果表格'],
    ['cases/', '每条用例一个目录：按顺序编号的步骤与预期截图；未通过的用例另有 trace.zip'],
    ['run/', '整轮级别的截图：启动或登录失败'],
    [RUN_FILES.trace, 'Playwright 执行轨迹（旧版整轮轨迹）'],
    ['playwright-report/index.html', 'Playwright 原始 HTML 报告'],
    ['logs/', '过程文件：用例解析、选择范围、模型决策、浏览器事件、进度'],
];

async function exists(file) {
    return fs.access(file).then(
        () => true,
        () => false,
    );
}

async function reportFile(index) {
    try {
        const stat = await fs.stat(index);
        return stat.isFile() ? stat : null;
    } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        return null;
    }
}

function isProjectRelative(directory) {
    return !path.isAbsolute(directory) && directory.split(path.sep)[0] !== '..';
}

export async function latestReportIndex(cwd = process.cwd()) {
    const root = projectRunsDirectory(cwd);
    let latest;
    try {
        latest = JSON.parse(await fs.readFile(path.join(root, LATEST_RUN), 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    const directory = latest?.directory;
    if (typeof directory === 'string' && directory) {
        if (path.isAbsolute(directory)) {
            // Legacy default runs were stored as absolute paths. Check for the same run in
            // this project before following an old pointer to a still-accessible project.
            if (latest.version === undefined && !isProjectRelative(path.relative(cwd, directory))) {
                const parts = path.normalize(directory).split(path.sep);
                const runRoot = parts.findLastIndex(
                    (part, index) => part === 'laya-pilot' && parts[index - 1] === 'runs',
                );
                if (runRoot >= 0) {
                    const copied = path.join(root, ...parts.slice(runRoot + 1), RUN_FILES.index);
                    if (await reportFile(copied)) return copied;
                }
            }
            const index = path.join(directory, RUN_FILES.index);
            if (await reportFile(index)) return index;
        } else if (isProjectRelative(path.normalize(directory))) {
            const index = path.resolve(cwd, directory, RUN_FILES.index);
            if (await reportFile(index)) return index;
        }
    }

    // Older or moved projects may have reports without a usable latest pointer.
    const entries = await fs.readdir(root, { withFileTypes: true }).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return [];
    });
    let newest;
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const index = path.join(root, entry.name, RUN_FILES.index);
        const stat = await reportFile(index);
        if (stat && (!newest || stat.mtimeMs > newest.mtime))
            newest = { index, mtime: stat.mtimeMs };
    }
    return newest?.index;
}

/** Write index.html and update runs/laya-pilot/latest.json for a finished run. */
export async function finalizeRun(out, cwd = process.cwd(), options) {
    const view = await readRun(out);
    const assessment = assess(view, options);
    // Every run gets a text report; Excel runners write a richer one themselves.
    if (!(await exists(path.join(out, RUN_FILES.summary))))
        await fs.writeFile(path.join(out, RUN_FILES.summary), renderSummary(view, assessment));
    const files = [];
    for (const [name, description] of DESCRIPTIONS)
        if (await exists(path.join(out, name))) files.push([name, description]);
    const hasTrace = await exists(path.join(out, RUN_FILES.trace));
    await fs.writeFile(
        path.join(out, RUN_FILES.index),
        renderIndex(view, assessment, files, hasTrace),
    );
    publishLatestReport(out, cwd, {
        verdict: assessment.verdict.text,
        passed: assessment.passed,
        failed: assessment.failed,
        blocked: assessment.blocked,
        total: assessment.total,
        flaky: assessment.flaky,
        skipped: assessment.skipped,
    });
    console.log(`REPORT ${path.join(out, RUN_FILES.index)}`);
    return { view, assessment };
}

export function publishLatestReport(out, cwd, counts) {
    const latest = path.join(projectRunsDirectory(cwd), LATEST_RUN);
    const directory = path.resolve(out);
    const relative = path.relative(cwd, directory);
    const pointer = isProjectRelative(relative) ? relative || '.' : directory;
    try {
        writePrivateJson(latest, {
            version: 2,
            directory: pointer,
            index: path.join(pointer, RUN_FILES.index),
            ...counts,
        });
    } catch (error) {
        console.warn(`Could not update latest report (${error.code || error.message}): ${latest}`);
    }
}

/** results.xlsx for ordinary Excel runs: one row per case and one per step/expectation. */
export async function writeCaseWorkbook(out, summary, python) {
    const view = fromOrdinary(summary);
    const sheets = [
        {
            title: '用例结果',
            header: [
                '工作表位置',
                '编号',
                '用例',
                '结果',
                '原因分类',
                '说明',
                '通过断言',
                '断言总数',
                '证据目录',
            ],
            link: 8,
            rows: view.cases.map((c) => [
                c.location,
                c.id,
                c.title,
                c.status,
                c.category || '',
                [c.reason, ...c.checks.filter(x => x.severity === 'warning').map(x => '脚本警告：' + x.reason)].filter(Boolean).join(' '),
                count(c.assertions, (a) => outcome(a.status) === 'pass'),
                c.assertions.length,
                c.directory,
            ]),
        },
        {
            title: '步骤与预期',
            header: ['编号', '用例', '阶段', '原文', '状态', '时间', '截图'],
            link: 6,
            rows: view.cases.flatMap((c) =>
                c.timeline.map((t) => [
                    c.id,
                    c.title,
                    t.label,
                    t.text || '',
                    t.status || '',
                    t.at ? `${localDate(t.at)} ${clock(t.at)}` : '',
                    t.screenshot || t.error || '',
                ]),
            ),
        },
    ];
    await writeReportSheets(out, sheets, python);
}

export async function writeReportSheets(out, sheets, python) {
    const script = fileURLToPath(new URL('./run_report_excel.py', import.meta.url));
    await new Promise((resolve, reject) => {
        const child = spawn(python, [script, path.join(out, RUN_FILES.workbook)], {
            stdio: ['pipe', 'ignore', 'pipe'],
        });
        let details = '';
        child.stderr.on('data', (chunk) => (details = (details + chunk).slice(-1500)));
        child.once('error', reject);
        child.once('close', (code) =>
            code === 0 ? resolve() : reject(Error('结果表格导出失败：' + details)),
        );
        child.stdin.end(JSON.stringify({ sheets }));
    });
}
