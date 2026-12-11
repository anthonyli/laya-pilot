import { routeMapper } from './lib/recorded-routes.mjs';
import { applyReplayInputs } from './lib/recorded-replay-inputs.mjs';
import { installClickTasks, trackClickRequests } from './lib/click-requests.mjs';
import { loadUiAdapter, validateUiAdapterSelectors } from './lib/ui-adapters.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Laya, beginModelWarmup, waitModelWarmup } from './lib/model.mjs';
import { resultExitCode } from './lib/run-state.mjs';
import {
    ensureAuthentication,
    loadAuthState,
    saveAuthState,
    captureFailureScreenshot,
} from './lib/auth-state.mjs';
import {
    BrowserDiagnostics,
    eventLabel,
    registerSecret,
    safeText,
    safeUrl,
} from './lib/diagnostics.mjs';
import { authRoute, findRecordingAuth, recordedLandingProof, rememberRecordingAuth } from './lib/recording-auth.mjs';
import { openBrowser } from './lib/browser-provider.mjs';
import {
    assessNavigationHealth,
    canReuseSplitRecordingPage,
    restoreNavigationDestinations,
    restoreRecordedCase,
    recordedBusinessEntry,
    legacyLoginSetup,
} from './lib/recording-cases.mjs';
import {
    loadLocalEnvironment,
    loadProjectConfig,
    resolveModuleRoutes,
    configured,
    configuredFlag,
    environmentData,
} from './lib/project-config.mjs';
import { recordedLoginCase } from './lib/login-form.mjs';
import { captureLoginLandingEvidence } from './lib/login-evidence.mjs';
import { Engine } from './lib/engine.mjs';
import { describe, expectation, lines } from './lib/language.mjs';
import { validateControlBindings } from './lib/control-bindings.mjs';
import { settle } from './lib/dom.mjs';
import { authRoot, dataRoot, venvPython } from './lib/entry.mjs';
import { RUN_FILES, logFile, uniqueRunDirectory } from './lib/run-layout.mjs';
import { finalizeRun, writeCaseWorkbook } from './lib/run-index.mjs';
import { attachReplayLogin, setReplayTraces } from './lib/interactive-replay.mjs';
import { CaseTraces } from './lib/case-trace.mjs';
import { inspectCase, compileExpectation } from './lib/case-diagnostics.mjs';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    args = process.argv.slice(2);
const arg = (n, d) => {
    const i = args.indexOf(n);
    if (i < 0) return d;
    if (!args[i + 1] || args[i + 1].startsWith('--')) throw Error(n + '缺少参数');
    return args[i + 1];
};
function booleanOption(name, fallback) {
    const value = arg(name);
    if (value === undefined) return fallback;
    if (!['true', 'false'].includes(value)) throw Error(name + ' 需要 true 或 false');
    return value === 'true';
}
const flag = (n) => args.includes(n);
await loadLocalEnvironment(dataRoot);
const fileConfig = await loadProjectConfig(arg('--config', ''));
const option = (cli, env, key, fallback) => configured(arg, cli, env, fileConfig[key], fallback);
const runStarted = performance.now();
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const config = {
    credentialRoot: authRoot,
    url: option('--url', 'TEST_URL', 'url', ''),
    excel: option('--excel', 'TEST_EXCEL', 'excel', ''),
    user: option('--user', 'TEST_USER', 'user', ''),
    python: option('--python', 'LAYA_PYTHON', 'python', venvPython),
    model: option('--model', 'LAYA_MODEL', 'model', 'convaiinnovations/laya-multilingual'),
    provider: option('--provider', 'LAYA_PROVIDER', 'provider', 'local'),
    decisionStrategy: option('--decision-strategy', 'LAYA_DECISION_STRATEGY', 'decisionStrategy'),
    lazyModel: configuredFlag(args, '--lazy-model', 'LAYA_LAZY_MODEL', fileConfig.lazyModel),
    apiBase: option('--api-base', 'LAYA_API_BASE', 'apiBase', ''),
    apiModel: option('--api-model', 'LAYA_API_MODEL', 'apiModel', 'laya-decision'),
    apiTimeout: Number(option('--api-timeout', 'LAYA_API_TIMEOUT', 'apiTimeout', 30000)),
    browserProvider: option(
        '--browser-provider',
        'BROWSER_PROVIDER',
        'browserProvider',
        'playwright',
    ),
    browserChannel: option('--browser-channel', 'BROWSER_CHANNEL', 'browserChannel', ''),
    authState: option('--auth-state', 'TEST_AUTH_STATE', 'authState', ''),
    authCheck: option('--auth-check', 'TEST_AUTH_CHECK', 'authCheck', ''),
    authReset: flag('--auth-reset'),
    authSessionStorage: configuredFlag(
        args,
        '--auth-session-storage',
        'TEST_AUTH_SESSION_STORAGE',
        fileConfig.authSessionStorage,
    ),
    operations: option('--operations', 'TEST_OPERATIONS', 'operations', ''),
    headless: configuredFlag(args, '--headless', 'BROWSER_HEADLESS', fileConfig.headless),
    allowWrite: flag('--allow-write') && !flag('--read-only'),
    readOnly: flag('--read-only'),
    includeApproval: flag('--include-approval'),
    manualLogin: flag('--manual-login'),
    keepOpen: flag('--keep-open'),
    dryRun: flag('--inspect'),
    randomDropdown: booleanOption('--random-dropdown', true),
    randomText: booleanOption('--random-text', false),
    reloadEachCase: flag('--reload-each-case'),
    language: option('--language', 'TEST_LANGUAGE', 'language', 'auto'),
    pageTimeout: Number(arg('--page-timeout', '18000')),
    delay: Number(arg('--delay', '180')),
    confirmedDelay: Number(arg('--delay', '0')),
    assertTimeout: Number(arg('--assert-timeout', '4000')),
    maxSteps: Number(arg('--max-steps', '25')),
    minProbability: Number(arg('--min-probability', '0.68')),
    minMargin: Number(arg('--min-margin', '0.18')),
    cases: arg('--cases', '').split(',').filter(Boolean),
    data: arg('--data', '') ? {} : environmentData(fileConfig.data || {}),
    runId,
    out: path.resolve(
        option(
            '--out',
            'TEST_OUTPUT',
            'out',
            uniqueRunDirectory(path.join(process.cwd(), 'runs', 'laya-pilot')),
        ),
    ),
};
const requestedLoginUser = config.user;
config.freshSession = flag('--fresh-session');
if (config.freshSession) {
    // The case owns the login page, including when project defaults specify an identity.
    config.user = '';
    config.authState = '';
    config.authCheck = '';
    config.authReset = false;
    config.authSessionStorage = false;
    config.manualLogin = false;
}
config.preferPassword = Boolean(config.user && process.env.TEST_PASSWORD);

async function secret(label = '登录密码', envName = 'TEST_PASSWORD') {
    if (process.env[envName]) return registerSecret(process.env[envName]);
    if (!process.stdin.isTTY) throw Error('需要交互终端输入' + label + '，或设置' + envName);
    process.stdout.write(label + '（隐藏输入）：');
    process.stdin.setRawMode(true);
    process.stdin.resume();
    return new Promise((resolve, reject) => {
        let value = '';
        const done = () => {
            process.stdin.off('data', on);
            process.stdin.setRawMode(false);
            process.stdin.pause();
            process.stdout.write('\n');
        };
        const on = (b) => {
            for (const c of String(b)) {
                if (c === '\u0003') {
                    done();
                    reject(Error('已取消'));
                    return;
                }
                if (c === '\r' || c === '\n') {
                    done();
                    resolve(registerSecret(value));
                    return;
                }
                if (c === '\u007f') value = value.slice(0, -1);
                else value += c;
            }
        };
        process.stdin.on('data', on);
    });
}
async function report(results, laya, source, warnings) {
    const counts = {};
    for (const r of results) counts[r.status] = (counts[r.status] || 0) + 1;
    const actual = laya.records.filter((r) => !r.cache_hit),
        times = actual.map((x) => x.inference_ms).sort((a, b) => a - b);
    const summary = {
        source,
        durationMs: Math.round(performance.now() - runStarted),
        input: path.basename(config.excel),
        url: safeUrl(config.url),
        selection: config.selection,
        workbookFormat: 'natural-language',
        ...(config.reviewPlan ? { reviewPlan: config.reviewPlan } : {}),
        import_warnings: warnings,
        mode: config.headless ? 'headless' : 'headed',
        provider: config.provider,
        model: config.provider === 'api' ? config.apiModel : config.model,
        decisionStrategy: config.decisionStrategy,
        modelStartup: laya.startup || null,
        ...(config.provider === 'api' ? { api_base: config.apiBase } : {}),
        engine:
            config.decisionStrategy === 'off'
                ? '规则定位 + 确定性断言'
                : '通用DOM候选 + ' +
                  (config.provider === 'api' ? 'API Laya' : '本地Laya') +
                  '选择 + 确定性断言',
        counts,
        metrics: {
            model_calls:
                actual.length +
                (laya.errors || []).filter((e) => e.request_attempted !== false).length,
            model_errors: laya.errors?.length || 0,
            cache_hits: laya.records.length - actual.length,
            p50_ms: times[Math.floor(times.length / 2)] ?? null,
        },
        results,
    };
    await fs.writeFile(path.join(config.out, RUN_FILES.results), JSON.stringify(summary, null, 2));
    await writeCaseWorkbook(config.out, summary, config.python);
    const clean = (s) => String(s).replace(/[|\n\r]/g, ' ');
    let md = `# 回放结果\n\n用例文件：${path.basename(config.excel)}；浏览器：${config.headless ? '无头' : '可见'}；模型：${config.provider === 'local' ? '本地模型' : '模型 API'}。\n\n${Object.entries(
        counts,
    )
        .map(([k, v]) => k + ' ' + v)
        .join(
            '，',
        )}。通过要求步骤完整执行且全部预期有明确断言；跳过不计通过。\n\n|编号|用例|结果|原因|截图|\n|---|---|---|---|---|\n`;
    for (const r of results)
        md += `|${clean(r.id)}|${clean(r.title)}|${r.status}|${clean(r.reason)}${r.screenshot_error ? '；' + clean(r.screenshot_error) : ''}|${r.screenshot ? `[截图](${r.screenshot})` : ''}|\n`;
    if (results.some((r) => r.health_checks?.length)) {
        md += '\n## 执行环境与错误检查\n\n';
        md += '|用例|观察项|状态|证据|\n|---|---|---|---|\n';
        for (const r of results)
            for (const check of r.health_checks || [])
                md += `|${clean(r.id)}|${clean(check.text)}|${check.status}|${clean(check.reason)}|\n`;
        for (const r of results)
            for (const event of r.browser_events || [])
                md += `\n- ${clean(r.id)}${event.step ? ` 第 ${event.step.index} 步` : ''} ${clean(eventLabel(event))}\n`;
        md += `\n本次模型调用 ${summary.metrics.model_calls} 次，缓存命中 ${summary.metrics.cache_hits} 次。\n`;
    }
    md +=
        '\n## 步骤与断言证据\n\n每张图是对应步骤或断言结束时的页面快照；动作完成不等于业务断言通过。未完成步骤的图仅表示停止现场。\n';
    for (const r of results) {
        if (!r.evidence?.length) continue;
        md += `\n### ${clean(r.sheet)} / 第${r.row}行 / ${clean(r.id)} ${clean(r.title)}\n\n`;
        md += '|序号|阶段|原文|范围|状态|采集时间|截图|\n|---|---|---|---|---|---|---|\n';
        for (const e of r.evidence)
            md += `|${e.sequence}|${e.phase === 'step' ? '步骤' : '预期'} ${e.index}|${[e.text, ...(e.notes || [])].map(clean).join(' · ')}|${clean(e.scope ?? '')}|${clean(e.status)}|${clean(e.at)}|${e.screenshot ? `[截图](${e.screenshot})` : clean(e.screenshot_error || '未采集')}|\n`;
    }
    const diagnosticsOf = (r) =>
        (r.input_diagnostics || []).filter((d) => d.code !== 'needs-live-target');
    if (results.some((r) => diagnosticsOf(r).length))
        md += '\n## 用例可执行性诊断\n\n诊断保留原业务意图；语法可解释不代表页面或测试通过。\n';
    for (const r of results) {
        for (const d of diagnosticsOf(r)) {
            md += `\n- ${clean(r.sheet)} 第${r.row}行 / ${clean(r.id)} / ${d.field} ${d.index}${d.clause ? ' 子句' + d.clause : ''}：${clean(d.text ?? '')}；${clean(d.message)}；${clean(d.suggestion)}\n`;
        }
    }
    if (
        results.some(
            (r) => r.unidentified_controls?.length || r.control_binding_diagnostics?.length,
        )
    )
        md +=
            '\n## 未识别控件与绑定诊断\n\n已发现但无可靠语义的控件不能按位置猜测操作。下列信息对应每条用例结束时的页面，结合该用例目录中的截图和 controls.json 复核。\n';
    for (const r of results) {
        for (const c of r.unidentified_controls || [])
            md += `\n- ${clean(r.id)}：frame ${c.frame} / ${clean(c.tag)} / ${clean(c.role)} / id=${clean(c.elementId)} / 行=${clean(c.rowKey)} / 上下文=${clean(c.context)}；${clean(c.suggestion)}\n`;
        for (const d of r.control_binding_diagnostics || [])
            md += `\n- ${clean(r.id)}：绑定 ${clean(d.name)} / ${clean(d.selector)}：${clean(d.code)}，本次没有应用该绑定。\n`;
    }
    await fs.writeFile(path.join(config.out, RUN_FILES.summary), md);
    return summary;
}
let laya, browser, activePage;
async function finishLoginCase(result, page, context, scenario) {
    if (result.status !== '通过' || !result.stepsCompleted) return;
    const login = { url: scenario.entryUrl, account: scenario.account, confirmedSubmit: true };
    // The redirect can precede rendering the authenticated application shell.
    // Poll for the existing proof, without submitting the credentials again.
    const deadline = performance.now() + config.pageTimeout;
    let proof;
    while (!page.isClosed()) {
        proof = await recordedLandingProof(page, login, config.explicitAuthCheck);
        const remaining = deadline - performance.now();
        if (proof || remaining <= 0) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(200, remaining)));
    }
    config.authenticated = Boolean(proof);
    if (!proof) {
        result.reason = '已离开登录页，但未能确认业务页面已加载，本次会话未保存。';
        return;
    }
    await captureLoginLandingEvidence(page, result, config, proof.url);
    if (config.freshSession) return;
    try {
        const saved = await rememberRecordingAuth(
            authRoot,
            context,
            page,
            login,
            proof.info.check,
            () => page.url() === proof.url,
            { stateFile: config.authState, projectLogin: !!process.env.LAYA_DESKTOP_AUTH_ROOT &&
                process.env.LAYA_DESKTOP_BATCH !== '1' },
        );
        if (!saved && !config.authState) {
            result.reason = '登录已验证，本次会话未保存。';
            return;
        }
        if (!saved) throw Error('未能将已验证的会话保存到指定文件。');
        config.authAccount = login.account;
        config.recordedLogin = proof.info;
        console.log('AUTH 已保存本次登录用例的站点和账号会话。');
    } catch (error) {
        result.reason = '登录已验证，但未能保存本次会话：' + safeText(error.message, 180);
    }
}

async function main() {
    if (flag('--help')) {
        console.log(
            'falcon · 用例回归\n执行：node scripts/runner.mjs --excel 用例.xlsx --url 页面地址 --headless；自动识别普通用例或结构化计划\n检查：node scripts/runner.mjs --excel 用例.xlsx --inspect\n生成：node scripts/runner.mjs --mode generate --url 页面地址 [--template-excel 模板.xlsx] [--case-file 用例.xlsx]\n旧命令兼容：node scripts/runner.mjs --mode execute --case-file 用例.xlsx [--url 页面地址]\n--allow-write：允许已授权的写操作；--cases：仅普通Excel编号筛选。\n--config 配置.json；--provider local|api；--browser-provider playwright；--browser-channel chrome|chromium；--headless。API地址和模型名称需自行配置，密钥由LAYA_API_KEY或隐藏输入提供。',
        );
        console.log(
            '--fresh-session：从未登录状态执行用例；--auth-state 文件：保存/复用登录态；--auth-reset：重新登录；--auth-check CSS：登录成功标记；--auth-session-storage：保存当前站点 sessionStorage',
        );
        console.log(
            '--excel 自动识别工作簿并默认执行全部用例，不按历史结果或类型筛选；普通Excel可用--cases指定编号。',
        );
        console.log(
            '--operations tabs,tab-switch,table,filters,form-validation,form-invalid,create,search,view,edit,delete,discover；discover：模板完成后由模型选择补充测试；--read-only：只读检查；--data JSON文件：明确覆盖字段值',
        );
        console.log(
            '本地模型默认启动预热，与浏览器准备并行；--lazy-model 改为按需加载。退出码：0 全部选中用例通过（不适用除外），1 失败/阻断/无用例，130 SIGINT，143 SIGTERM。',
        );
        return;
    }
    if (arg('--mode', '') === 'plan') {
        const { createReviewPlan } = await import('./lib/review-plan.mjs');
        await createReviewPlan(args);
        return;
    }
    if (arg('--plan-source', '')) throw Error('--plan-source 需要 --mode plan');
    let review;
    if (arg('--mode', '') === 'reviewed') {
        const { loadReviewedPlan } = await import('./lib/review-plan.mjs');
        review = await loadReviewedPlan(args, config.dryRun);
        config.url = review.plan.url;
        config.allowWrite = review.plan.allowWrite;
        config.readOnly = !review.plan.allowWrite;
        config.data = {};
        config.operations = '';
        config.excel = '';
        config.reviewPlan = {
            sha256: review.sha256,
            url: review.plan.url,
            allowWrite: review.plan.allowWrite,
            status: config.dryRun ? 'inspected-unverified' : 'approved-for-execution',
        };
    }
    if (arg('--review-plan', '') && !review) throw Error('--review-plan 需要 --mode reviewed');
    if (arg('--approved-hash', '') && !review) throw Error('--approved-hash 需要 --mode reviewed');
    if (!config.excel && !arg('--mode', '')) throw Error('请通过--excel指定用例文件');
    if (
        config.decisionStrategy &&
        !['model-first', 'fallback', 'off'].includes(config.decisionStrategy)
    )
        throw Error('--decision-strategy 仅支持 model-first、fallback 或 off');
    if (arg('--mode', '') === 'generate') config.decisionStrategy = undefined;
    if (!['local', 'api'].includes(config.provider))
        throw Error('--provider仅支持local或api，默认local');
    if (
        !config.decisionStrategy &&
        config.provider === 'api' &&
        !config.dryRun &&
        (!config.apiBase || !config.apiModel)
    )
        throw Error('API模式需配置 LAYA_API_BASE 和 LAYA_API_MODEL');
    if (config.browserProvider !== 'playwright')
        throw Error('当前只实现 playwright 浏览器驱动；browser-use 等适配器尚未实现');
    if (!Number.isFinite(config.apiTimeout) || config.apiTimeout <= 0)
        throw Error('--api-timeout必须大于0');
    for (const key of [
        'delay',
        'assertTimeout',
        'pageTimeout',
        'maxSteps',
        'minProbability',
        'minMargin',
    ])
        if (!Number.isFinite(config[key]) || config[key] < 0) throw Error('参数无效：' + key);
    if (!['auto', 'zh-CN', 'en', 'none'].includes(config.language))
        throw Error('--language仅支持auto、zh-CN、en、none');
    if (!config.data || typeof config.data !== 'object' || Array.isArray(config.data))
        throw Error('data 必须是 JSON 对象');
    if (config.authState && !config.authCheck)
        throw Error('--auth-state 需要 --auth-check 指定登录成功后的唯一页面标记');
    if ((config.authReset || config.authSessionStorage) && !config.authState)
        throw Error('--auth-reset / --auth-session-storage 需要 --auth-state');
    config.uiAdapters = await loadUiAdapter(arg('--ui-adapter', ''));
    if (arg('--control-bindings', ''))
        config.controlBindings = validateControlBindings(
            JSON.parse(await fs.readFile(arg('--control-bindings', ''), 'utf8')),
        );
    if (arg('--labels', '')) {
        config.labels = JSON.parse(await fs.readFile(arg('--labels', ''), 'utf8'));
        if (
            !config.labels ||
            Array.isArray(config.labels) ||
            typeof config.labels !== 'object' ||
            Object.values(config.labels).some((v) => typeof v !== 'string' || !v.trim())
        )
            throw Error('--labels需要名称映射JSON对象');
    }
    if (arg('--data', '')) {
        const d = JSON.parse(await fs.readFile(arg('--data', ''), 'utf8'));
        if (!d || typeof d !== 'object' || Array.isArray(d)) throw Error('--data必须是JSON对象');
        config.data = d;
    }
    if (review) {
        const { materializeReviewedPlan } = await import('./lib/review-plan.mjs');
        config.excel = await materializeReviewedPlan(review, config.python, config.out);
        await fs.writeFile(
            logFile(config.out, 'review-plan-approval.json'),
            JSON.stringify(config.reviewPlan, null, 2),
        );
    }
    let workflowMode = review ? '' : arg('--mode', '');
    if (!workflowMode && config.excel) {
        const { workbookCommand } = await import('./lib/workflow.mjs');
        const detected = await workbookCommand(config, 'detect', {
            path: path.resolve(config.excel),
        });
        if (detected.format === 'structured') {
            workflowMode = 'execute';
            config.unifiedExecution = true;
        }
    }
    if (workflowMode) {
        if (config.controlBindings)
            throw Error('--control-bindings 当前只用于普通 Excel 回归；结构化生成/重放需专项适配');
        config.caseFile = config.unifiedExecution
            ? config.excel
            : option('--case-file', 'TEST_CASE_FILE', 'caseFile', '');
        config.templateExcel = option(
            '--template-excel',
            'TEST_TEMPLATE_EXCEL',
            'templateExcel',
            '',
        );
        const { runWorkflow, inspectReplay } = await import('./lib/workflow.mjs');
        if (config.dryRun) {
            if (workflowMode !== 'execute') throw Error('--inspect 只用于检查已有用例文件');
            await inspectReplay(config);
            return;
        }
        const summary = await runWorkflow(config, workflowMode, secret, ROOT);
        await finalizeRun(config.out);
        process.exitCode = summary.exitCode;
        return summary;
    }
    if (config.operations) throw Error('--operations 只适用于生成或带结构化计划的工作簿');
    await fs.mkdir(config.out, { recursive: true });
    let apiKey =
        !config.decisionStrategy && config.provider === 'api' && !config.dryRun
            ? await secret('API密钥', 'LAYA_API_KEY')
            : undefined;
    laya = new Laya(
        config.python,
        path.join(ROOT, 'scripts', 'worker.py'),
        config.model,
        logFile(config.out, 'decisions.ndjson'),
        {
            decisionStrategy: config.decisionStrategy,
            provider: config.dryRun ? 'local' : config.provider,
            base: config.apiBase,
            model: config.apiModel,
            key: apiKey,
            getKey: () => secret('API密钥', 'LAYA_API_KEY'),
            timeout: config.apiTimeout,
        },
    );
    apiKey = null;
    const input = await laya.request({ action: 'read_excel', path: path.resolve(config.excel) });
    if (!input.cases.length) throw Error('Excel未读取到用例：' + input.warnings.join('；'));
    if (process.env.LAYA_DESKTOP_REPLAY_INPUTS)
        input.cases = applyReplayInputs(input.cases, JSON.parse(process.env.LAYA_DESKTOP_REPLAY_INPUTS));
    input.cases = restoreNavigationDestinations(
        input.cases.map((c) => restoreRecordedCase(c, config.url, input.recordedPages?.[0])),
        config.url,
    );
    if (config.url && input.recordedPages) {
        const map = routeMapper(input.recordedPages[0], config.url);
        input.recordedPages = input.recordedPages.map(page => map(page));
    }
    const selected = input.cases.filter(
        (c) =>
            !config.cases.length ||
            config.cases.some((x) => x === c.id || x.padStart(3, '0') === c.id || x === c.key),
    );
    if (selected.length === 1 && !config.headless && /^REC-\d+$/.test(selected[0].id)) {
        config.replayLoginUser = requestedLoginUser;
        config.privatePasswordRow = selected[0].key;
        config.fixedLoginPassword = process.env.LAYA_DESKTOP_FIXED_LOGIN_PASSWORD === '1';
    }
    config.privateReplayEvidence = selected.some(c => lines(c.steps).some(step => describe(step).verb === 'manualPassword'));
    config.selection = {
        only_source_pass: false,
        total: input.cases.length,
        eligible: input.cases.length,
        selected: selected.length,
        excluded: [],
    };
    await fs.writeFile(
        logFile(config.out, 'selection.json'),
        JSON.stringify(config.selection, null, 2),
    );
    if (!selected.length) throw Error('没有匹配的用例编号，请检查 --cases 指定的范围');
    const inspection = selected.map((c) => ({
        id: c.id,
        key: c.key,
        title: c.title,
        preconditions: c.preconditions,
        steps: lines(c.steps).map((text) => ({ text, ...describe(text) })),
        expected: lines(c.expected).map((text) => {
            const assertions = compileExpectation(text);
            return assertions.length > 1
                ? { text, kind: 'conjunction', assertions }
                : { text, ...expectation(text) };
        }),
        sheet: c.sheet,
        row: c.row,
        ...inspectCase(c, config.data),
    }));
    await fs.writeFile(
        logFile(config.out, 'excel-inspection.json'),
        JSON.stringify(
            { workbookFormat: 'natural-language', warnings: input.warnings, cases: inspection },
            null,
            2,
        ),
    );
    console.log(`读取${input.cases.length}条，本轮${selected.length}条。`);

    if (config.dryRun) {
        console.log('Excel检查结果：' + logFile(config.out, 'excel-inspection.json'));
        if (config.reviewPlan) console.log('REVIEW_PLAN ' + JSON.stringify(config.reviewPlan));
        laya.close();
        return;
    }
    if (!config.url) throw Error('请通过--url指定起始页面');
    config.origins = [new URL(config.url).origin];
    const routesFile = arg('--module-routes', '');
    let routeEntries = fileConfig.moduleRoutes;
    if (routesFile) {
        const routeConfig = await loadProjectConfig(routesFile);
        if (!Object.hasOwn(routeConfig, 'moduleRoutes'))
            throw Error('--module-routes 文件缺少 moduleRoutes 字段');
        routeEntries = routeConfig.moduleRoutes;
    }
    config.moduleRoutes = resolveModuleRoutes(routeEntries, config.url);
    if (!['auto', 'generic'].includes(arg('--engine', 'auto')))
        throw Error('公开版只支持通用引擎；--engine 可选 auto 或 generic');
    console.log(
        (config.allowWrite ? '已允许写入业务数据' : '只读回放，不创建测试数据') +
            '；模型：' +
            (config.provider === 'local' ? '本地模型' : '模型 API'),
    );
    if (config.language === 'auto')
        config.language = selected.some((c) => /[\u4e00-\u9fff]/.test(c.steps)) ? 'zh-CN' : 'en';
    if (config.manualLogin && config.headless) throw Error('手动登录需要可见浏览器');

    const sceneFor = (c) => {
        try {
            return JSON.parse(c.data || '{}').recordedScene;
        } catch {
            return null;
        }
    };
    // Multi-scene recordings can treat login as a verified precondition for the business steps.
    // A standalone visible login row owns the password prompt and the submit itself.
    const ownedLogin = !config.headless &&
        recordedLoginCase(selected[0], config.url, config.data, selected.length);
    if (ownedLogin) {
        if (process.env.LAYA_DESKTOP_CASE_REPLAY !== '1')
            ownedLogin.account = requestedLoginUser || ownedLogin.account;
        config.ownedLogin = ownedLogin;
        config.url = ownedLogin.entryUrl;
    }
    const setupFor = (c) =>
        process.env.LAYA_DESKTOP_INTERACTIVE === '1' ? legacyLoginSetup(c) : null;
    const accounts = new Set(
        selected.map((c) => ownedLogin && c === selected[0] ? ownedLogin.account : sceneFor(c)?.account || setupFor(c)?.account).filter(Boolean),
    );
    if (process.env.LAYA_DESKTOP_CASE_REPLAY === '1' && accounts.size === 1 &&
        (ownedLogin || selected.some(c => sceneFor(c)?.kind === 'login' || setupFor(c)?.setupOnly))) {
        const [account] = accounts;
        config.authAccount = account;
        if (!config.freshSession) config.user = account;
    }
    if (accounts.size > 1 || (accounts.size && config.user && !accounts.has(config.user)))
        throw Error('本次用例的录制账号与所选账号不一致，请选择同一账号的用例。');
    const recordedAccount = [...accounts][0];
    config.authAccount ||= config.user || recordedAccount;
    if (ownedLogin && config.authState && !config.authReset)
        // Verify ownership of an explicit destination without using its cookies for this login case.
        await loadAuthState({ ...config, authAccount: ownedLogin.account });
    const requestedUrl = config.url;
    config.explicitAuthCheck = config.authCheck;
    const managed =
        !ownedLogin &&
        !config.freshSession &&
        !config.authState &&
        !config.authReset &&
        (await findRecordingAuth(authRoot, requestedUrl, config.user || recordedAccount, {
            projectSession: process.env.LAYA_DESKTOP_PROJECT_SESSION === '1',
        }));
    if (managed) {
        console.log('AUTH 已找到此站点和账号的登录态，正在验证：' + managed.authState);
        config.authState = managed.authState;
        config.authAccount = managed.account;
        config.authCheck ||= managed.info.check;
        config.authSessionStorage = true;
        config.recordedLogin = managed.info;
        config.url = managed.info.landingUrl;
    }
    const businessEntryFor = (index) =>
        !flag('--replay-menus') &&
        recordedBusinessEntry(selected[index], selected[index + 1], config.url);
    // A workbook with an explicit module path still needs its initial page.
    const entry = selected
        .flatMap((c) => lines(c.steps))
        .find((step) => {
            const d = describe(step);
            return d.verb === 'path' && d.path.length > 1;
        });
    const modelWarmup = beginModelWarmup(laya, config);
    // A login test exercises a real submit, even when a previous business run saved a valid session.
    const { browser: opened, context, page, authRestored } = await openBrowser(
        ownedLogin ? { ...config, authState: '', freshSession: true } : config,
    );
    browser = opened;
    activePage = page;
    await validateUiAdapterSelectors(page, config.uiAdapters);
    const engine = new Engine(
        page,
        laya,
        config,
        new BrowserDiagnostics(context, {
            checkBusinessResponses: true,
            paused: () => config.replayLoginActive,
        }),
    );
    let prerequisiteLogin = false;
    if (process.env.LAYA_DESKTOP_PREREQUISITES) {
        const { runReplayPrerequisites } = await import('./lib/replay-prerequisites.mjs');
        prerequisiteLogin = await runReplayPrerequisites({ page, context, config, model:laya, diagnostics:engine.diagnostics, readSecret:secret });
    }
    if (!ownedLogin) attachReplayLogin(page, context, config);
    // Click attribution enables the page debugger with async stacks, which slows the page under
    // test. Pay that cost only when the workbook carries a recorded baseline to compare against.
    if (selected.some((c) => c.clickSteps?.length))
        engine.clickTracker = await trackClickRequests(page, installClickTasks, () => {
            if (!engine.clickStep?.recordedRequests || config.replayLoginActive) return;
            return (engine.clickStep.replayRequests ??= []);
        });
    // Observe the startup page like a case does, so the first case can reuse it without a reload.
    engine.diagnostics.begin('startup');
    await engine.navigate(config.url);
    const authStatus = ownedLogin ? 'not-required' : await ensureAuthentication(
        page,
        config,
        secret,
        (name, kind) => engine.chooseTarget(name, kind),
        authRestored || prerequisiteLogin,
    );
    config.authenticated = authStatus !== 'not-required';
    if (!ownedLogin && config.authState && authStatus !== 'interactive')
        await saveAuthState(context, page, config);
    else if (authStatus === 'logged-in' && (config.authAccount || config.user)) {
        const saved = await rememberRecordingAuth(
            authRoot,
            context,
            page,
            { url: requestedUrl, account: config.authAccount || config.user },
            config.authCheck,
        );
        console.log(saved ? 'AUTH 已保存此站点和账号的登录态。' : 'AUTH 未验证到可复用的登录态。');
    }
    if (
        config.recordedLogin &&
        new URL(requestedUrl).origin === new URL(config.url).origin &&
        authRoute(requestedUrl) !== config.recordedLogin.loginUrl
    ) {
        config.url = requestedUrl;
        if (
            (!selected[0].url && !businessEntryFor(0)?.resetAtEntry) ||
            (entry && !config.moduleRoutes.size)
        )
            await engine.navigate(config.url);
    }
    const startupOwner = engine.diagnostics.active;
    await engine.diagnostics.end({ responseTimeout: 1500 });
    // A restored session never typed credentials, so the startup page is clean business evidence.
    const startup = ['reused', 'not-required'].includes(authStatus)
        ? { owner: startupOwner, url: page.url() }
        : null;
    await waitModelWarmup(modelWarmup);
    // Traces start per case, after login: never record login/password entry.
    const traces = new CaseTraces(context, config.out);
    setReplayTraces(page, traces);
    const results = [];
    // A login portal is not necessarily the module under test. Use only an
    // explicit, full menu path from the selected Excel, never an invented route.
    // Mapped workbooks can span modules. Resolve each navigation when its own case reaches it.
    if (!ownedLogin && entry && !config.moduleRoutes.size) {
        console.log('进入Excel指定模块：' + entry);
        await engine.step(entry);
        config.url = page.url();
        console.log('本轮模块地址：' + config.url);
    }
    for (const [index, c] of selected.entries()) {
        console.log('RUN ' + c.id + ' ' + c.title);
        const scene = sceneFor(c);
        const previous = results.at(-1);
        const followsPrevious = !!scene?.previous && previous?.id === scene.previous;
        let r;
        const legacy = setupFor(c);
        if (legacy) {
            const info = managed?.info;
            const verified =
                legacy.setupOnly &&
                config.authenticated &&
                info &&
                managed.account === legacy.account &&
                input.recordedPages?.some(
                    (url) => URL.canParse(url) && authRoute(url) === info.loginUrl,
                ) &&
                input.recordedPages.some(
                    (url) => URL.canParse(url) && authRoute(url) === info.landingUrl,
                );
            const start = performance.now();
            const navigations = engine.navigationCount;
            let observed = false;
            if (verified) {
                await engine.navigate(info.landingUrl);
                const marker = page.locator(config.authCheck || info.check);
                observed =
                    authRoute(page.url()) === info.landingUrl &&
                    (await marker.count()) === 1 &&
                    (await marker.isVisible());
            }
            r = {
                ...c,
                status: observed ? '已验证' : '未完成',
                category: '录制登录准备',
                reason: observed
                    ? '已验证项目登录态和录制业务页；未重新输入账号密码。'
                    : '这条旧录制包含登录表单，无法单独确认登录准备。请在登录后的页面录制业务步骤。',
                stepsCompleted: false,
                actions: [],
                assertions: [],
                duration_ms: Math.round(performance.now() - start),
                page_navigations: engine.navigationCount - navigations,
            };
            if (observed) {
                r.assertions.push({ text: '已到达录制的业务页，登录检查项可见', status: '通过' });
                const dir = 'cases/' + String(index + 1).padStart(3, '0') + '-session';
                await fs.mkdir(path.join(config.out, dir), { recursive: true });
                r.evidence_dir = dir;
                const screenshot = dir + '/final.png';
                try {
                    await page.screenshot({
                        path: path.join(config.out, screenshot),
                        timeout: 5000,
                    });
                    r.screenshot = screenshot;
                } catch {
                    r.screenshot_error = '未能保存登录状态验证截图。';
                }
            }
        } else if (scene?.kind === 'login' && config.authenticated) {
            r = {
                ...c,
                status: '不适用',
                category: '已在回放前认证',
                reason: '本轮已验证登录态，未重复执行录制的登录操作。',
                actions: [],
                assertions: [],
                duration_ms: 0,
                page_navigations: 0,
            };
        } else if (
            followsPrevious &&
            !previous.stepsCompleted &&
            previous.category !== '已在回放前认证'
        ) {
            r = {
                ...c,
                status: '未执行',
                category: '前序场景未完成',
                reason: `尚未完成 ${previous.id}，无法从录制时的页面状态继续。`,
                actions: [],
                assertions: [],
                duration_ms: 0,
                page_navigations: 0,
            };
        } else {
            // A password form can expose values in a DOM snapshot or in its request body.
            if (!lines(c.steps).some((step) => describe(step).verb === 'manualPassword'))
                await traces.begin();
            const reuseSplitPage =
                !config.reloadEachCase &&
                canReuseSplitRecordingPage(
                    previous,
                    c,
                    page.url(),
                    input.recordedPages,
                    config.url,
                    engine.completedCreatedRecord,
                ) &&
                (!config.cases.length ||
                    input.cases[input.cases.indexOf(c) - 1] === selected[index - 1]) &&
                !(await page.locator(engine.ui.dialog).filter({ visible: true }).count());
            if (reuseSplitPage) console.log('  当前页面已到达本条录制入口，接续回放。');
            const startUrl =
                scene?.url &&
                URL.canParse(scene.url) &&
                new URL(scene.url).origin === new URL(config.url).origin
                    ? scene.url
                    : c.url;
            r = await engine.runCase(
                { ...c, url: startUrl },
                {
                    continueRecording: followsPrevious || reuseSplitPage,
                    // The first case opens on the page startup just loaded and verified.
                    startup: index === 0 && startup?.url === page.url() ? startup.owner : null,
                    businessEntry: businessEntryFor(index),
                    useRecordedStepCount: Boolean(scene?.kind) && !flag('--max-steps'),
                },
            );
            if (r.passwordChangeConfirmed && process.connected && process.send)
                process.send({type:'password-change-confirmed', rowKey:c.key, account:r.passwordChangeAccount});
            assessNavigationHealth(c, r);
            if (config.ownedLogin) {
                await finishLoginCase(r, page, context, ownedLogin);
                delete config.ownedLogin;
                if (selected.length > 1) {
                    attachReplayLogin(page, context, config);
                    setReplayTraces(page, traces);
                }
            }
            await traces.end(r, r.evidence_dir);
        }
        results.push(r);
        console.log(r.status + ' ' + c.id + ' ' + r.reason.slice(0, 170));
        await report(results, laya, input.cases.length, input.warnings);
        if (
            (ownedLogin && index === 0 && r.status !== '通过') ||
            [
                '页面资源加载失败',
                '页面尚未就绪',
                '登录会话失效',
                '环境接口故障',
                '模型API错误',
            ].includes(r.category)
        ) {
            console.log('页面、会话或模型服务故障，停止后续浏览器操作。');
            for (const pending of selected.slice(index + 1))
                results.push({
                    ...pending,
                    status: '未执行（会话中止）',
                    category: r.category,
                    reason: '前序用例遇到页面/会话故障，本条未尝试：' + r.reason,
                    actions: [],
                    assertions: [],
                    duration_ms: 0,
                    page_navigations: 0,
                });
            break;
        }
    }
    await traces.stop();
    const summary = await report(results, laya, input.cases.length, input.warnings);
    await finalizeRun(config.out);
    console.log(
        'RESULT ' +
            JSON.stringify({
                directory: config.out,
                counts: summary.counts,
                metrics: summary.metrics,
            }),
    );
    process.exitCode = resultExitCode(results);
    laya.close();
    if (config.keepOpen && !config.headless) {
        console.log('浏览器保留，关闭窗口后退出。');
        await new Promise((resolve) => browser.on('disconnected', resolve));
    } else await browser.close();
}
main().catch(async (e) => {
    const errorMessage = safeText(e.message, 1200);
    console.error('停止：' + errorMessage);
    await fs.mkdir(config.out, { recursive: true }).catch(() => {});
    const screenshot = 'run/startup-failure.png';
    const captured =
        !config.replayLoginActive && !config.privateReplayEvidence &&
        (await captureFailureScreenshot(activePage, path.join(config.out, screenshot)));
    // Keep a results.json so readers and index.html can explain why nothing ran.
    const hasResults = await fs.access(path.join(config.out, RUN_FILES.results)).then(
        () => true,
        () => false,
    );
    if (!hasResults)
        await fs
            .writeFile(
                path.join(config.out, RUN_FILES.results),
                JSON.stringify(
                    {
                        source: config.excel ? path.basename(config.excel) : null,
                        runStatus: 'failed',
                        durationMs: Math.round(performance.now() - runStarted),
                        error: {
                            category: e.category || '启动失败',
                            message: errorMessage,
                            url:
                                activePage && !config.replayLoginActive && !config.privateReplayEvidence
                                    ? safeUrl(activePage.url())
                                    : null,
                            screenshot: captured ? screenshot : null,
                        },
                        counts: {},
                        results: [],
                    },
                    null,
                    2,
                ),
            )
            .catch(() => {});
    await finalizeRun(config.out).catch(() => {});
    laya?.close();
    await browser?.close().catch(() => {});
    process.exitCode = e.exitCode || 1;
});
