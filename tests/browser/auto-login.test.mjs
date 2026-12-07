import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { attachRecordedCases, exportRecording, writeRecordedCases } from '../../scripts/lib/recorded-excel.mjs';
import { saveLoginCredentials } from '../../scripts/lib/credentials.mjs';
import { findRecordingAuth } from '../../scripts/lib/recording-auth.mjs';
import { captureRecording } from '../../scripts/lib/recording-capture.mjs';
import { generateRecordedCases } from '../../scripts/lib/recording-cases.mjs';
import { renderRecordingSpec } from '../../scripts/lib/recording-spec.mjs';

const exec = promisify(execFile);
const project = fileURLToPath(new URL('../../', import.meta.url));
const python = process.env.LAYA_TEST_PYTHON || process.env.LAYA_PYTHON || 'python3';
const loginForm = `<form method="post" action="/login">
    <input name="account" aria-label="Account" autocomplete="username">
    <input name="password" aria-label="Password" type="password" autocomplete="current-password">
    <button type="submit">Login</button></form>`;

async function startSite(t, accounts) {
    const sessions = new Map(),
        attempts = [],
        visits = [];
    const page = { heading: 'Dashboard' };
    const server = http.createServer(async (req, res) => {
        const session = (req.headers.cookie || '').match(/(?:^|;\s*)sid=([^;]+)/)?.[1];
        const user = sessions.get(session);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        if (req.method === 'POST' && req.url === '/login') {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const submitted = new URLSearchParams(Buffer.concat(chunks).toString());
            const account = submitted.get('account');
            attempts.push(account);
            if (!accounts.has(account) || accounts.get(account) !== submitted.get('password')) {
                res.end(loginForm + '<output role="alert">Sign-in failed</output>');
                return;
            }
            const id = randomUUID();
            sessions.set(id, account);
            res.writeHead(303, {
                Location: '/app',
                'Set-Cookie': `sid=${id}; Path=/; HttpOnly; SameSite=Lax`,
            }).end();
        } else if (req.url === '/logout') {
            sessions.delete(session);
            res.writeHead(302, { Location: '/login' }).end();
        } else if (req.url === '/') {
            res.writeHead(302, { Location: user ? '/app' : '/login' }).end();
        } else if (req.url === '/login') {
            res.end(loginForm);
        } else if (req.url === '/app' || req.url === '/area') {
            if (!user) {
                res.writeHead(302, { Location: '/login' }).end();
            } else if (req.url === '/app') {
                const content = `<h1>${page.heading}</h1><button role="tab" onclick="fetch('/area').then(r=>r.text()).then(t=>document.querySelector('output').textContent=t)">Run Area</button><output></output><a href="/logout">Log Out</a>`;
                res.end(page.delayMs
                    ? `<body><script>setTimeout(()=>document.body.innerHTML=${JSON.stringify(content)},${page.delayMs})</script></body>`
                    : content);
            } else {
                visits.push(user);
                res.end('Area ready');
            }
        } else {
            res.writeHead(204).end();
        }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
    });
    return {
        url: `http://127.0.0.1:${server.address().port}/login`,
        sessions,
        attempts,
        visits,
        page,
    };
}

async function recordLogin(site, authRoot, account, password) {
    return captureRecording({
        url: site.url,
        authRoot,
        authReset: true,
        headless: true,
        playwright: { chromium },
        async onReady(page) {
            await page.getByLabel('Account').fill(account);
            await page.getByLabel('Password').fill(password);
            await page.getByRole('button', { name: 'Login' }).click();
            await page.waitForURL('**/app');
            await page.getByRole('tab', { name: 'Run Area' }).click();
            await page.getByRole('button', { name: '添加检查点' }).click();
            await page.getByText('Area ready', { exact: true }).click();
            await page.getByRole('button', { name: '完成录制' }).click();
        },
    });
}

async function sessionCookie(authRoot, site, account) {
    const saved = await findRecordingAuth(authRoot, site.url, account);
    assert.ok(saved, 'Expected a verified per-account auth file');
    const state = JSON.parse(await fs.readFile(saved.authState, 'utf8'));
    return state.storageState.cookies.find((cookie) => cookie.name === 'sid')?.value;
}

async function checkArtifacts(directory, passwords) {
    const scan = exec(python, [
        '-c',
        `
import json, pathlib, sys, zipfile
secrets = [s.encode() for s in json.load(sys.stdin)]
def contains_secret(data):
    return any(s in data for s in secrets)
for file in pathlib.Path(sys.argv[1]).rglob('*'):
    if not file.is_file():
        continue
    if zipfile.is_zipfile(file):
        with zipfile.ZipFile(file) as archive:
            for name in archive.namelist():
                if contains_secret(archive.read(name)):
                    print(file.name, name)
    elif contains_secret(file.read_bytes()):
        print(file.name)
`,
        directory,
    ]);
    scan.child.stdin.end(JSON.stringify(passwords));
    assert.equal((await scan).stdout.trim(), '', 'Plaintext password found on disk');
}

async function workbookReplay(root, url, recorded, passwords) {
    const authRoot = path.join(root, 'private'),
        workspace = path.join(root, 'workspace');
    await fs.mkdir(workspace);
    const spec = path.join(workspace, 'area.spec.cjs'),
        book = path.join(workspace, 'area.xlsx');
    const generated = generateRecordedCases(recorded);
    await fs.writeFile(spec, attachRecordedCases(renderRecordingSpec(recorded), generated));
    await exportRecording(spec, book, python);
    for (const password of passwords) assert.ok(!JSON.stringify(recorded).includes(password));
    const env = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !/^(?:TEST_|LAYA_|BROWSER_)/.test(k)),
    );
    env.LAYA_HOME = authRoot;
    env.PYTHONPATH = path.join(project, 'tests/fixtures/local-model');
    const replay = (out, login) =>
        exec(
            process.execPath,
            [
                path.join(project, 'bin/fa.mjs'),
                'replay',
                book,
                '--url',
                url,
                '--headless',
                '--python',
                python,
                '--provider',
                'local',
                '--lazy-model',
                '--page-timeout',
                '3000',
                '--delay',
                '0',
                ...(login ? ['--user', login.account] : []),
                '--out',
                out,
            ],
            {
                cwd: workspace,
                env: login ? { ...env, TEST_PASSWORD: login.password } : env,
                timeout: 20000,
            },
        );
    const report = async (out) =>
        JSON.parse(await fs.readFile(path.join(workspace, out, 'results.json'), 'utf8'));
    const pass = async (out, login) => {
        const { stdout, stderr } = await replay(out, login);
        for (const password of passwords) assert.ok(!(stdout + stderr).includes(password));
        assert.deepEqual(
            (await report(out)).results.map(({ id, status }) => [id, status]),
            [
                ['REC-001', '不适用'],
                ['REC-002', '通过'],
            ],
        );
    };
    const fail = async (out) => {
        await assert.rejects(replay(out), (error) => {
            assert.equal(error.code, 1);
            for (const password of passwords)
                assert.ok(!(error.stderr + error.stdout).includes(password));
            return true;
        });
        assert.deepEqual((await report(out)).results, []);
    };
    return { pass, fail };
}

test(
    'expired recorded session logs in once for its origin and account, then reuses the refreshed session',
    { timeout: 90000 },
    async (t) => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'laya-auto-login-'));
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        const authRoot = path.join(root, 'private');
        const passwords = Array.from({ length: 3 }, () => 'local-fixture-' + randomUUID());
        const accounts = new Map([
            ['morgan', passwords[0]],
            ['taylor', passwords[1]],
        ]);
        const main = await startSite(t, accounts);
        const other = await startSite(t, new Map([['morgan', passwords[2]]]));
        const recorded = await recordLogin(main, authRoot, 'morgan', passwords[0]);
        await recordLogin(main, authRoot, 'taylor', passwords[1]);
        await recordLogin(other, authRoot, 'morgan', passwords[2]);
        assert.deepEqual(main.attempts, ['morgan', 'taylor']);
        assert.deepEqual(other.attempts, ['morgan']);
        const original = await sessionCookie(authRoot, main, 'morgan');
        const otherAccount = await sessionCookie(authRoot, main, 'taylor');
        const otherSite = await sessionCookie(authRoot, other, 'morgan');
        assert.ok(main.sessions.delete(original));

        const { pass, fail } = await workbookReplay(root, main.url, recorded, passwords);

        main.visits.length = 0;
        await pass('recovered');
        assert.deepEqual(main.attempts, ['morgan', 'taylor', 'morgan']);
        assert.deepEqual(main.visits, ['morgan']);
        const renewed = await sessionCookie(authRoot, main, 'morgan');
        assert.notEqual(renewed, original);
        assert.equal(main.sessions.get(renewed), 'morgan');
        await pass('reused');
        assert.deepEqual(main.attempts, ['morgan', 'taylor', 'morgan']);
        assert.deepEqual(main.visits, ['morgan', 'morgan']);

        main.sessions.delete(renewed);
        accounts.delete('morgan');
        await fail('denied');
        assert.deepEqual(main.attempts, ['morgan', 'taylor', 'morgan', 'morgan']);
        assert.deepEqual(main.visits, ['morgan', 'morgan']);
        assert.deepEqual(other.attempts, ['morgan']);
        assert.equal(await sessionCookie(authRoot, main, 'taylor'), otherAccount);
        assert.equal(await sessionCookie(authRoot, other, 'morgan'), otherSite);
        await checkArtifacts(root, passwords);
    },
);

test(
    'credentials rebuild missing auth only after the recorded landing check and support password rotation',
    { timeout: 90000 },
    async (t) => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'laya-rebuild-auth-'));
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        const authRoot = path.join(root, 'private');
        const account = 'taylor';
        const original = 'old-fixture-' + randomUUID(),
            rotated = 'new-fixture-' + randomUUID();
        const accounts = new Map([[account, original]]);
        const site = await startSite(t, accounts);
        const recorded = await recordLogin(site, authRoot, account, original);
        const saved = await findRecordingAuth(authRoot, site.url, account);
        assert.match(saved.info.check, /Dashboard/);
        await fs.unlink(saved.authState);
        const { pass, fail } = await workbookReplay(root, site.url, recorded, [original, rotated]);

        // Successful password submission alone cannot authorize replay. The tab and the
        // landing route are available here, but the authenticated marker is missing.
        site.page.heading = 'Public landing';
        site.visits.length = 0;
        await fail('wrong-marker');
        assert.deepEqual(site.attempts, [account, account]);
        assert.deepEqual(site.visits, []);
        assert.equal(await findRecordingAuth(authRoot, site.url, account), null);

        site.page.heading = 'Dashboard';
        await pass('missing-auth');
        assert.deepEqual(site.attempts, [account, account, account]);
        assert.deepEqual(site.visits, [account]);
        const rebuilt = await findRecordingAuth(authRoot, site.url, account);
        assert.deepEqual(rebuilt.info, saved.info);
        assert.ok(site.sessions.delete(await sessionCookie(authRoot, site, account)));

        accounts.set(account, rotated);
        await pass('explicit-password', { account, password: rotated });
        assert.ok(site.sessions.delete(await sessionCookie(authRoot, site, account)));
        await pass('stored-new-password');
        assert.deepEqual(site.attempts, Array(5).fill(account));
        assert.deepEqual(site.visits, Array(3).fill(account));
        await checkArtifacts(root, [original, rotated]);
    },
);

test(
    'load-test replays one recorded workbook with isolated accounts and a bounded phase',
    { timeout: 90000 },
    async (t) => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'laya-load-'));
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        const accounts = new Map([
            ['one', randomUUID()],
            ['two', randomUUID()],
        ]);
        const site = await startSite(t, accounts);
        const authRoot = path.join(root, 'private');
        const recorded = await recordLogin(site, authRoot, 'one', accounts.get('one'));
        await recordLogin(site, authRoot, 'two', accounts.get('two'));
        await workbookReplay(root, site.url, recorded, [...accounts.values()]);
        const primary = await findRecordingAuth(authRoot, site.url, 'one');
        const second = await findRecordingAuth(authRoot, site.url, 'two');
        const pointer = path.join(path.dirname(primary.authState), 'current.json');
        await fs.writeFile(pointer, JSON.stringify(path.basename(primary.authState)));
        const projectFiles = [pointer, primary.authState, second.authState];
        const projectStates = () => Promise.all(projectFiles.map(file => fs.readFile(file, 'utf8')));
        const before = await projectStates();
        const cwd = path.join(root, 'workspace');
        site.visits.length = 0;
        const plan = {
            role: 'operator',
            accounts: [...accounts.keys()],
            concurrency: 2,
            case: 'REC-002',
            excel: 'area.xlsx',
            url: new URL('/app', site.url).href,
            python,
            slaSeconds: 5,
            steps: { 1: { thinkSeconds: 0.05 } },
            phases: [
                { name: 'count', rounds: 20 },
                { name: 'rate', durationSeconds: 4, perHour: 1800 },
            ],
        };
        await fs.writeFile(path.join(cwd, 'plan.json'), JSON.stringify(plan));
        try {
            await exec(
                process.execPath,
                [
                    path.join(project, 'bin/fa.mjs'),
                    'load-test',
                    '--plan',
                    'plan.json',
                    '--out',
                    'load',
                ],
                {
                    cwd,
                    env: { ...process.env, LAYA_HOME: authRoot, LAYA_DESKTOP_AUTH_ROOT: authRoot },
                    timeout: 75000,
                },
            );
        } catch (error) {
            const raw = JSON.parse(
                await fs.readFile(path.join(cwd, 'load', 'load-results.json')).catch(() => '{}'),
            );
            throw Error(JSON.stringify(raw.phases?.map((p) => p.rounds[0])) + ' ' + error.stderr);
        }
        const result = JSON.parse(await fs.readFile(path.join(cwd, 'load', 'load-results.json')));
        assert.deepEqual(
            result.phases.map((p) => p.rounds.length),
            [20, 2],
        );
        assert.ok(result.phases.every((p) => p.rounds.every((r) => r.ok && r.steps.length)));
        assert.equal(result.phases[1].measurementMs, 4000);
        const report = JSON.parse(await fs.readFile(path.join(cwd, 'load/results.json')));
        assert.equal(report.verdict, '通过');
        assert.equal(report.summary[0].peakOnline, 2);
        assert.equal(report.summary[0].steps[0].success, 20);
        const html = await fs.readFile(path.join(cwd, 'load/index.html'), 'utf8');
        assert.match(html, /步骤响应/);
        assert.match(html, /results.xlsx/);
        const book = await exec(python, [
            '-c',
            "from openpyxl import load_workbook; import sys; print(','.join(load_workbook(sys.argv[1],read_only=True).sheetnames))",
            path.join(cwd, 'load/results.xlsx'),
        ]);
        assert.equal(book.stdout.trim(), '问题定位,业务负载,步骤响应,执行明细');
        assert.deepEqual(site.visits.sort(), Array(11).fill('one').concat(Array(11).fill('two')));
        assert.deepEqual(await projectStates(), before);
        assert.equal((await findRecordingAuth(authRoot, site.url, '', { projectSession: true })).account, 'one');
        await checkArtifacts(cwd, [...accounts.values()]);
    },
);


test('parallel login reuses each reachable session and signs in again after logout', {timeout: 90000}, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'laya-load-login-'));
    t.after(() => fs.rm(root, {recursive:true, force:true}));
    const accounts = new Map([['one', randomUUID()], ['two', randomUUID()]]);
    const site = await startSite(t, accounts);
    site.page.delayMs = 1200;
    const entry = new URL('/', site.url).href;
    const excel = path.join(root, 'login.xlsx');
    await writeRecordedCases([{
        id: 'REC-001', title: '登录', url: entry, data: '',
        steps: '在「Account」输入框中输入「one」\n使用本项目为该登录账号保存的密码\n点击「Login」按钮',
        expected: '点击登录后离开登录页 URL',
    }], excel, python);
    for (const [account, password] of accounts)
        await saveLoginCredentials(root, site.url, account, {loginUrl:entry, password});
    const plan = {role:'QA', url:site.url, accounts:[...accounts.keys()], case:'REC-001', excel,
        concurrency:2, slaSeconds:20, pageTimeout:4000, phases:[{name:'登录',rounds:2}], python};
    await fs.writeFile(path.join(root, 'plan.json'), JSON.stringify(plan));
    const replay = async (name, expectedExit = 0) => {
        try {
            await exec(process.execPath, [path.join(project, 'bin/fa.mjs'), 'load-test', '--plan','plan.json','--out',name],
                {cwd:root, env:{...process.env, LAYA_HOME:root, LAYA_DESKTOP_AUTH_ROOT:root}});
            assert.equal(expectedExit, 0);
        } catch (error) { assert.equal(error.code, expectedExit, error.stderr); }
        const data = JSON.parse(await fs.readFile(path.join(root, name, 'load-results.json')));
        return data.phases[0].rounds;
    };
    const first = await replay('first');
    assert.ok(first.every(r => r.ok && r.authentication === '已登录并保存'), JSON.stringify(first));
    assert.deepEqual(site.attempts.sort(), ['one','two']);
    // Exercise the project copy as well as the separate concurrency cache.
    const cache = path.join(root, 'load-sessions');
    const one = await findRecordingAuth(cache, site.url, 'one');
    const copy = path.join(root, path.relative(cache, one.authState));
    await fs.mkdir(path.dirname(copy), {recursive:true});
    await fs.rename(one.authState, copy);
    site.attempts.length = 0;
    assert.ok(site.sessions.delete(await sessionCookie(cache, site, 'two')));
    const mixed = await replay('mixed');
    assert.deepEqual(mixed.map(r => [r.account,r.ok,r.authentication]), [
        ['one',true,'已复用账号会话'], ['two',true,'已登录并保存'],
    ]);
    assert.deepEqual(site.attempts, ['two']);
    site.attempts.length = 0;
    assert.ok(site.sessions.delete(await sessionCookie(cache, site, 'two')));
    accounts.set('two', randomUUID());
    const denied = await replay('denied', 1);
    assert.deepEqual(denied.map(r => [r.account,r.ok]), [['one',true],['two',false]]);
    assert.deepEqual(site.attempts, ['two']);

    // The same site entry redirects signed-out users to the form, and signed-in
    // users to their own home. One rejected account cannot block its peer's work.
    await fs.rm(path.join(root, '.auth', 'recordings'), { recursive: true });
    await fs.rm(cache, { recursive: true });
    site.sessions.clear();
    site.attempts.length = 0;
    const business = path.join(root, 'business.xlsx');
    await writeRecordedCases([{
        id: 'B-1', title: '打开业务页', url: new URL('/app', site.url).href, data: '',
        steps: '点击「Run Area」标签页', expected: '页面显示「Area ready」',
    }, {
        id: 'B-2', title: '退出账号', url: new URL('/app', site.url).href, data: '',
        steps: '点击「Log Out」链接', expected: '登录表单可见',
    }], business, python);
    await fs.writeFile(path.join(root, 'plan.json'), JSON.stringify({
        ...plan, url: entry, excel: business, case: 'B-1', wholeWorkbook: true,
    }));
    const businessRounds = await replay('business', 1);
    assert.deepEqual(site.attempts.sort(), ['one','two']);
    assert.deepEqual(businessRounds.map(r => [r.account,r.businessStarted,r.ok]), [
        ['one',true,true], ['two',false,false],
    ], JSON.stringify(businessRounds));
    assert.equal(businessRounds[0].loggedOut, true);
    const rejection = businessRounds[1];
    assert.equal(rejection.steps.length, 0);
    assert.match(rejection.reason, /Sign-in failed/i);
    assert.match(rejection.notice, /Sign-in failed/i);
    assert.match(rejection.reason, /POST .*\/login \(HTTP 200\)/);
    assert.ok((await fs.stat(path.join(root, 'business', rejection.evidence))).size > 0);

    // Both accounts now need a fresh submission. Verify serial and parallel
    // execution against the same data, then verify reuse without another POST.
    await saveLoginCredentials(root, entry, 'two', { loginUrl: entry, password: accounts.get('two') });
    for (const concurrency of [1, 2]) {
        site.sessions.clear();
        site.attempts.length = 0;
        await fs.writeFile(path.join(root, 'plan.json'), JSON.stringify({ ...plan, concurrency }));
        const fresh = await replay('after-logout-' + concurrency);
        assert.ok(fresh.every(r => r.ok && r.authentication === '已登录并保存'));
        assert.deepEqual(site.attempts.sort(), ['one','two']);
        const reused = await replay('repeat-' + concurrency);
        assert.ok(reused.every(r => r.ok && r.authentication === '已复用账号会话'));
        assert.deepEqual(site.attempts.sort(), ['one','two']);
    }
});
