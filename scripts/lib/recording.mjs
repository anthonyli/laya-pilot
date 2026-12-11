import {
    installClickTasks,
    trackClickRequests,
    registerClickHooks,
    nativeClickMarker,
    nativeClickBaseline,
} from './click-requests.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { printPanel, resultLabel } from './cli-output.mjs';
import { authRoot, cmd } from './entry.mjs';
import { draftReason, recordingReadiness } from './recording-cases.mjs';
import { createRecordingModel } from './recording-model.mjs';
import { loadUiAdapter } from './ui-adapters.mjs';
import {
    projectRunsDirectory,
    RUN_FILES,
    runDirectoryName,
    uniqueRunDirectory,
} from './run-layout.mjs';
import {
    finalizeRun,
    INTERRUPTED_REPLAY_VERDICT,
    latestReportIndex,
    writeRecordingReport,
} from './run-index.mjs';
import { safeText, safeUrl } from './diagnostics.mjs';

const require = createRequire(import.meta.url);
const importLine = "import { test, expect } from '@playwright/test';";
const channels = ['chromium', 'chrome', 'msedge'];

function runPlaywright(root, args, cwd, env = process.env, nodeArgs = []) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [...nodeArgs, path.join(root, 'cli.js'), ...args], {
            cwd,
            env,
            stdio: 'inherit',
        });
        const interrupt = () => child.kill('SIGINT');
        const terminate = () => child.kill('SIGTERM');
        process.on('SIGINT', interrupt);
        process.on('SIGTERM', terminate);
        child.once('error', reject);
        child.once('close', (code, signal) => {
            process.off('SIGINT', interrupt);
            process.off('SIGTERM', terminate);
            resolve(code ?? (signal === 'SIGINT' ? 130 : 143));
        });
    });
}

function shellArgument(value) {
    return /[^\w./:-]/.test(value) ? `'${value.replace(/'/g, "'\\''")}'` : value;
}

/** Path relative to the current directory when inside it, quoted for copy-paste. */
function shellPath(file) {
    const relative = path.relative(process.cwd(), file);
    return shellArgument(relative && !relative.startsWith('..') ? relative : file);
}

/** Recording diagnostics, including unresolved steps and ignored legacy keys. */
function skippedSection(testCase) {
    return testCase.skipped?.length ? [['REVIEW', testCase.skipped]] : [];
}

function excelReplaySection(excel, generated, adapterFile) {
    const all = generated.cases ?? [generated];
    const { drafts } = recordingReadiness(all);
    const draftIds = new Set(drafts.map((item) => item.id));
    const cases = all.filter((item) => !draftIds.has(item.id));
    const notes = drafts.map((item) => `${item.id} 为草稿，${draftReason(item)}。`);
    if (!cases.length) return ['REVIEW', notes];
    const write = generated.requiresWrite ? ' --allow-write' : '';
    const windowMode = cases.some((entry) => entry.steps.includes('个密码框中手动输入'))
        ? '--headed'
        : '--headless';
    const longest = Math.max(...cases.map((entry) => entry.steps.split('\n').length));
    const limit = longest > 25 ? ` --max-steps ${longest}` : '';
    const adapter = adapterFile ? ` --ui-adapter ${shellArgument(adapterFile)}` : '';
    return [
        'NEXT',
        [
            ...notes,
            ...(write ? ['Replay writes in a test environment.'] : []),
            cmd(
                `replay ${shellPath(excel)} --url ${shellArgument(safeUrl(generated.url))} ${windowMode}${write}${limit}${adapter}`,
            ),
        ],
    ];
}

async function recordExcel(url, output, options, channel, storageState) {
    const excel = path.resolve(options['excel-out'] ?? output.replace(/\.spec\.cjs$/, '.xlsx'));
    const [
        { captureRecording },
        { generateRecordedCases, parameterizeRecordedFields },
        { renderRecordingSpec },
        converter,
    ] = await Promise.all([
        import('./recording-capture.mjs'),
        import('./recording-cases.mjs'),
        import('./recording-spec.mjs'),
        import('./recorded-excel.mjs'),
    ]);
    printPanel('Record', 'A browser is opening. Use test data in the recording.', [
        ['IN THE BROWSER', ['Perform the workflow, then finish recording or close the browser.']],
    ]);
    const model = createRecordingModel({
        ...options,
        provider:
            options.provider ||
            (process.env.LAYA_DESKTOP_AUTH_ROOT ? process.env.LAYA_PROVIDER : 'api'),
    });
    let captured;
    try {
        captured = await captureRecording({
            decideRecordingField: model.decideRecordingField,
            playwright: require('playwright'),
            uiAdapters: await loadUiAdapter(options['ui-adapter']),
            url: url.href,
            channel,
            storageState,
            authRoot: options['fresh-session'] ? undefined : authRoot,
            freshSession: options['fresh-session'],
            loginAsSetup: !options['fresh-session'] && Boolean(process.env.LAYA_DESKTOP_SESSION),
            user: options.user || process.env.TEST_USER,
            authReset: options['auth-reset'],
            authCheck: options['auth-check'] || process.env.TEST_AUTH_CHECK,
            onAuth: (message) => console.log(message),
            onReady: () => process.send?.({ type: 'recording-ready' }),
        });
    } finally {
        model.close();
    }
    const recording = options['split-cases'] ? captured : parameterizeRecordedFields(captured);
    const spec = renderRecordingSpec(recording, options['browser-channel']);
    await fs.mkdir(path.dirname(output), { recursive: true });
    if (captured.sessionOnly) {
        await fs.writeFile(output, spec, { flag: 'wx', mode: 0o600 });
        process.send?.({ type: 'recording-session-saved' });
        printPanel('Record', '登录态已保存。本次只录制了登录。', []);
        return 0;
    }
    let generated;
    try {
        generated = generateRecordedCases(recording, { splitCases: options['split-cases'] });
    } catch (error) {
        await fs.writeFile(output, spec, { flag: 'wx', mode: 0o600 });
        printPanel(
            'Record',
            resultLabel(1, 'Playwright case saved. Could not generate Excel cases.'),
            [
                ['CASE', [output]],
                ['DETAIL', [safeText(error.message, 500)]],
            ],
        );
        return 1;
    }
    await fs.writeFile(output, converter.attachRecordedCases(spec, generated), {
        flag: 'wx',
        mode: 0o600,
    });
    let publication;
    try {
        publication = await converter.writeRecordingWorkbooks(
            generated.cases,
            excel,
            options.python,
            generated.pages,
            generated.formCandidates,
            generated.url,
        );
    } catch (error) {
        printPanel(
            'Record',
            resultLabel(1, 'Playwright case saved. Excel export did not complete.'),
            [
                ['CASE', [output]],
                ['DETAIL', [safeText(error.message, 500)]],
                ['RETRY', [cmd(`export-excel ${shellPath(output)}`)]],
            ],
        );
        return 1;
    }
    const report = output.replace(/\.spec\.cjs$/, '.recording.html');
    await writeRecordingReport(report, generated);
    const { readiness, draftPath } = publication;
    process.send?.({ type: 'recording-readiness', readiness, draftPath });
    const summary = readiness.drafts.length
        ? `已保存 ${readiness.total} 条用例，其中 ${readiness.drafts.length} 条草稿需要确认。`
        : 'Excel cases saved';
    printPanel('Record', resultLabel(0, summary), [
        ...(readiness.ready ? [['EXCEL', [excel]]] : []),
        ...(draftPath ? [['DRAFT EXCEL', [draftPath]]] : []),
        ['CASES', generated.cases.map((entry) => `${entry.id} ${entry.title}`)],
        ...skippedSection(generated),
        ['REPORT', [report]],
        ['PLAYWRIGHT SOURCE', [output]],
        excelReplaySection(excel, generated, options['ui-adapter']),
    ]);
    return 0;
}

async function withTempDirectory(work) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'laya-recording-'));
    try {
        return await work(directory);
    } finally {
        await fs.rm(directory, { recursive: true, force: true });
    }
}

async function record(root, input, options) {
    if (options['ui-adapter'] && options['code-only'])
        throw Error('--ui-adapter 用于生成 Excel 和配套 Playwright 脚本的录制模式。');
    const invalidUrl = '录制需要一个不含账号密码的 HTTP(S) 地址';
    let url;
    try {
        url = new URL(input);
    } catch {
        throw Error(invalidUrl);
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw Error(invalidUrl);
    const output = path.resolve(options.out ?? `recorded-cases/${runDirectoryName()}.spec.cjs`);
    if (!output.endsWith('.spec.cjs')) throw Error('录制用例文件名必须以 .spec.cjs 结尾');
    if (options['excel-out'] && !options['excel-out'].toLowerCase().endsWith('.xlsx'))
        throw Error('Excel 输出文件须以 .xlsx 结尾。');
    for (const file of [output, output.replace(/\.spec\.cjs$/, '.recording.html')]) {
        try {
            await fs.lstat(file);
            throw Error('目标用例文件已存在，请换一个文件名：' + file);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }

    // An explicit option wins; otherwise the browser setup chose (BROWSER_CHANNEL).
    const channel = options['browser-channel'] || process.env.BROWSER_CHANNEL?.trim() || '';
    if (channel && !channels.includes(channel))
        throw Error(`浏览器通道可选 ${channels.join('、')}`);
    const storage =
        options['storage-state'] && !options['fresh-session']
            ? path.resolve(options['storage-state'])
            : undefined;
    if (storage) await fs.access(storage);
    if (!options['code-only']) return recordExcel(url, output, options, channel, storage);

    return withTempDirectory(async (directory) => {
        const draft = path.join(directory, 'recording.spec.js');
        const args = ['codegen', '--target', 'playwright-test', '--output', draft];
        if (channel) args.push('--channel', channel);
        if (storage) args.push('--load-storage', storage);
        args.push(url.href);
        printPanel('Record', 'A browser is opening. Use test data in the recording.', [
            [
                'IN THE BROWSER',
                [
                    'Perform the workflow.',
                    'Use the recorder toolbar to mark what should appear.',
                    'Close the recording browser to save the case.',
                ],
            ],
        ]);
        const clickFile = path.join(directory, 'clicks.json');
        const code = await runPlaywright(
            root,
            args,
            directory,
            { ...process.env, LAYA_CODEGEN_CLICK_FILE: clickFile },
            ['--import', new URL('./codegen-clicks.mjs', import.meta.url).href],
        );
        if (code) return code;
        const source = await fs.readFile(draft, 'utf8').catch((error) => {
            if (error.code !== 'ENOENT') throw error;
            throw Error(
                `The recording ended before any case was saved. Run ${cmd('record')} again.`,
            );
        });
        const header = "const { test, expect } = require('playwright/test');";
        if (!source.trimStart().startsWith(importLine)) throw Error('无法识别 Playwright 录制文件');
        const spec = source.replace(
            importLine,
            // Only an explicit choice is written into the spec, so it stays portable.
            options['browser-channel']
                ? `${header}\ntest.use({ channel: ${JSON.stringify(channel)} });`
                : header,
        );
        await fs.mkdir(path.dirname(output), { recursive: true });
        const clicks = JSON.parse(await fs.readFile(clickFile, 'utf8'));
        const metadata = Buffer.from(JSON.stringify(clicks)).toString('base64');
        await fs.writeFile(output, spec + nativeClickMarker + metadata + '\n', {
            flag: 'wx',
            mode: 0o600,
        });
        const report = output.replace(/\.spec\.cjs$/, '.recording.html');
        await writeRecordingReport(report, {
            cases: [
                {
                    id: 'REC-001',
                    title: '点击步骤',
                    steps: clicks
                        .map((s, i) => i + 1 + '. ' + s.text.replace(/\s+/g, ' '))
                        .join('\n'),
                    clickSteps: clicks.map((s, i) => ({ index: i + 1, requests: s.requests })),
                },
            ],
        });
        const hasAssertion = /^\s*await expect\(/m.test(spec);
        printPanel('Record', resultLabel(0, 'Case saved'), [
            ['CASE', [output]],
            ['REPORT', [report]],
            [
                'NEXT',
                [
                    hasAssertion
                        ? `Run the saved case with ${cmd('replay FILE')}.`
                        : `Add an assertion to validate the result, then run ${cmd('replay FILE')}.`,
                ],
            ],
        ]);
        return 0;
    });
}

async function replay(root, input, options) {
    if (!input.endsWith('.spec.cjs')) throw Error('请选择录制生成的 .spec.cjs 用例');
    const spec = await fs.realpath(input);
    if (!(await fs.stat(spec)).isFile()) throw Error('用例必须是文件');
    // Match the runner with the Playwright instance that the saved CommonJS spec will load.
    try {
        root = path.dirname(createRequire(spec).resolve('playwright/package.json'));
    } catch (error) {
        if (error.code !== 'MODULE_NOT_FOUND') throw error;
    }
    if (options.headed && options.headless) throw Error('--headed 和 --headless 不能同时使用');
    const out = path.resolve(options.out ?? uniqueRunDirectory(projectRunsDirectory()));
    await fs.mkdir(path.dirname(out), { recursive: true });
    await fs.mkdir(out);
    return withTempDirectory(async (directory) => {
        const config = path.join(directory, 'playwright.config.cjs');
        const settings = {
            testDir: path.dirname(spec),
            respectGitIgnore: false,
            // Same layout as Excel runs: per-test evidence under cases/.
            outputDir: path.join(out, 'cases'),
            workers: 1,
            retries: 0,
            updateSnapshots: 'none',
            use: {
                // The browser setup chose; a channel recorded in the spec still takes precedence.
                ...(process.env.BROWSER_CHANNEL?.trim() && {
                    channel: process.env.BROWSER_CHANNEL.trim(),
                }),
                headless: !options.headed,
                screenshot: 'only-on-failure',
                trace: 'retain-on-failure',
            },
            reporter: [
                ['list'],
                ['html', { open: 'never', outputFolder: path.join(out, 'playwright-report') }],
                ['json', { outputFile: path.join(out, RUN_FILES.results) }],
            ],
        };
        let entry = spec;
        const source = await fs.readFile(spec, 'utf8');
        if (/\bpage\b/.test(source) && !source.includes('\n// falcon:click-steps-v1\n')) {
            const baseline = nativeClickBaseline(source);
            settings.testDir = await fs.realpath(directory);
            entry = path.join(settings.testDir, path.basename(spec));
            const hooks = [
                'const { test } = require(' + JSON.stringify(path.join(root, 'test.js')) + ');',
                '(' +
                    registerClickHooks.toString() +
                    ')(test,' +
                    JSON.stringify(baseline) +
                    ',' +
                    trackClickRequests.toString() +
                    ',' +
                    installClickTasks.toString() +
                    ');',
                'require(' + JSON.stringify(spec) + ');',
            ];
            await fs.writeFile(entry, hooks.join('\n'));
        }
        const match = `^${entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
        await fs.writeFile(
            config,
            `module.exports = ${JSON.stringify(settings)};\nmodule.exports.testMatch = new RegExp(${JSON.stringify(match)});\n`,
        );
        const env = {
            ...process.env,
            NODE_PATH: [path.dirname(root), process.env.NODE_PATH]
                .filter(Boolean)
                .join(path.delimiter),
        };
        printPanel(
            'Replay',
            `Running ${path.basename(spec)} in ${options.headed ? 'a visible browser' : 'headless mode'}.`,
        );
        const code = await runPlaywright(root, ['test', '--config', config], process.cwd(), env);
        const interrupted = code === 130;
        const result = await fs
            .readFile(path.join(out, RUN_FILES.results), 'utf8')
            .catch((error) => {
                if (error.code !== 'ENOENT') throw error;
                return null;
            });
        const finalized = result
            ? await finalizeRun(out, process.cwd(), { interrupted }).catch(() => null)
            : null;
        const assessment = finalized?.assessment;
        const stats = !assessment && !interrupted && result ? JSON.parse(result).stats : null;
        const counts =
            assessment ??
            (stats && {
                passed: stats.expected,
                failed: stats.unexpected,
                skipped: stats.skipped,
                flaky: stats.flaky,
                total: stats.expected + stats.unexpected + stats.skipped + stats.flaky,
            });
        const summary =
            counts?.total > 0 &&
            `${counts.passed} passed · ${counts.failed} failed · ${counts.skipped} skipped${counts.flaky ? ` · ${counts.flaky} flaky` : ''}${counts.blocked ? ` · ${counts.blocked} incomplete` : ''}`;
        const label = assessment
            ? resultLabel(Number(assessment.verdict.level !== 'ok'), assessment.verdict.text)
            : resultLabel(
                  code,
                  interrupted
                      ? INTERRUPTED_REPLAY_VERDICT
                      : code === 0
                        ? 'Run complete'
                        : 'Run did not pass',
              );
        printPanel('Replay', label, [
            ...(summary ? [['RESULT', [summary]]] : []),
            ['RUN DIRECTORY', [out]],
            ...(assessment ? [['REPORT', [path.join(out, RUN_FILES.index), cmd('report')]]] : []),
        ]);
        return code;
    });
}

async function openReport(input) {
    const index =
        input === undefined ? await latestReportIndex() : path.resolve(input, RUN_FILES.index);
    if (!index)
        throw Error(
            'No completed report found in this project. Run a test first or pass its run directory.',
        );
    try {
        if (!(await fs.stat(index)).isFile()) throw Error(`Report index is not a file: ${index}`);
    } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        throw Error(`No report found. Pass a run directory that contains ${RUN_FILES.index}.`);
    }
    printPanel('Report', 'Opening the report.', [['FILE', [index]]]);
    const opener =
        process.platform === 'darwin'
            ? ['open', [index]]
            : process.platform === 'win32'
              ? [
                    'powershell.exe',
                    [
                        '-NoProfile',
                        '-NonInteractive',
                        '-Command',
                        'Start-Process -FilePath $env:LAYA_REPORT_INDEX',
                    ],
                ]
              : ['xdg-open', [index]];
    return new Promise((resolve) => {
        const child = spawn(opener[0], opener[1], {
            stdio: 'ignore',
            detached: true,
            ...(process.platform === 'win32' && {
                env: { ...process.env, LAYA_REPORT_INDEX: index },
            }),
        });
        child.once('error', () => resolve(0)); // No desktop opener: the path above is enough.
        child.once('spawn', () => {
            child.unref();
            resolve(0);
        });
    });
}

export async function runRecordingCommand(command, args) {
    const recording = command === 'record';
    const reporting = command === 'report';
    const exporting = command === 'export-excel';
    const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
            help: { type: 'boolean', short: 'h' },
            ...(!reporting && { out: { type: 'string' } }),
            ...(recording && {
                'browser-channel': { type: 'string' },
                'storage-state': { type: 'string' },
                user: { type: 'string' },
                'fresh-session': { type: 'boolean' },
                'record-model': { type: 'boolean' },
                'no-record-model': { type: 'boolean' },
                provider: { type: 'string' },
                model: { type: 'string' },
                'api-base': { type: 'string' },
                'api-model': { type: 'string' },
                'api-timeout': { type: 'string' },
                'auth-reset': { type: 'boolean' },
                'auth-check': { type: 'string' },
                'ui-adapter': { type: 'string' },
                'split-cases': { type: 'boolean' },
                'code-only': { type: 'boolean' },
                'excel-out': { type: 'string' },
            }),
            ...((recording || exporting) && { python: { type: 'string' } }),
            ...(command === 'replay' && {
                headed: { type: 'boolean' },
                headless: { type: 'boolean' },
            }),
        },
    });
    const [usage, description, options] = recording
        ? [
              cmd('record URL'),
              'Turn recorded business operations into Excel cases with assertions.',
              [
                  '--out FILE                Save to a new .spec.cjs file',
                  '--excel-out FILE          Choose the companion .xlsx output',
                  '--user NAME               Choose a saved account on this site',
                  '--fresh-session           Record the login page in an isolated session',
                  '--auth-reset              Start without a saved login',
                  '--auth-check SELECTOR     Verify a marker on the authenticated page',
                  '--ui-adapter FILE         Load a project UI adapter (JSON)',
                  '--record-model            Use the decision model for ambiguous recording fields (default)',
                  '--no-record-model         Use recording rules and manual review only',
                  '--provider api|local      Choose the recording decision provider',
                  '--split-cases             Generate independent cases from observed outcomes',
                  '--code-only               Save the Playwright file only',
                  '--browser-channel NAME   Use chrome, msedge or chromium',
                  '--storage-state FILE     Use a saved Playwright login',
              ],
          ]
        : reporting
          ? [cmd('report [RUN_DIR]'), 'Open the latest HTML report, or choose a run directory.', []]
          : exporting
            ? [
                  cmd('export-excel CASE.spec.cjs'),
                  'Convert a saved recording to the Excel case template.',
                  [
                      '--out FILE      Save to a new .xlsx file',
                      '--python PATH   Use a Python environment with openpyxl',
                  ],
              ]
            : [
                  cmd('replay CASE.spec.cjs'),
                  'Run one case and save its report.',
                  [
                      '--headed     Show the browser while replaying',
                      '--headless   Run without a browser window (default)',
                      '--out DIR    Save to a new run directory',
                      `For Excel and Laya, use ${cmd('replay FILE.xlsx --url URL')}.`,
                  ],
              ];
    if (values.help) {
        printPanel(command[0].toUpperCase() + command.slice(1), description, [
            ['USAGE', [usage]],
            ...(options.length ? [['OPTIONS', options]] : []),
        ]);
        return 0;
    }
    if (reporting) {
        if (positionals.length > 1) throw Error(`用法：${usage}`);
        return openReport(positionals[0]);
    }
    if (positionals.length !== 1) throw Error(`用法：${usage}`);
    if (exporting) {
        const source = path.resolve(positionals[0]);
        if (!source.endsWith('.spec.cjs')) throw Error('请选择录制生成的 .spec.cjs 用例。');
        const output = path.resolve(values.out ?? source.replace(/\.spec\.cjs$/, '.xlsx'));
        if (!output.toLowerCase().endsWith('.xlsx')) throw Error('Excel 输出文件须以 .xlsx 结尾。');
        const { draftWorkbookPath, exportRecording } = await import('./recorded-excel.mjs');
        const testCase = await exportRecording(source, output, values.python);
        const readiness = recordingReadiness(testCase.cases || [testCase]);
        process.send?.({
            type: 'recording-readiness',
            readiness,
            draftPath: readiness.drafts.length
                ? readiness.ready
                    ? draftWorkbookPath(output)
                    : output
                : null,
        });
        printPanel(
            'Export',
            resultLabel(0, readiness.drafts.length ? '已导出录制草稿' : 'Excel case saved'),
            [
                ...(readiness.ready ? [['EXCEL', [output]]] : []),
                ...(readiness.drafts.length
                    ? [['DRAFT EXCEL', [readiness.ready ? draftWorkbookPath(output) : output]]]
                    : []),
                ...skippedSection(testCase),
                excelReplaySection(output, testCase),
            ],
        );
        return 0;
    }
    const root = path.dirname(require.resolve('playwright/package.json'));
    if (recording) {
        values['record-model'] =
            args.lastIndexOf('--record-model') >= args.lastIndexOf('--no-record-model');
        return record(root, positionals[0], values);
    }
    return replay(root, positionals[0], values);
}
