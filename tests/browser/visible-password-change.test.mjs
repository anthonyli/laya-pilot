import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { writeRecordedCases } from '../../scripts/lib/recorded-excel.mjs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { saveLoginCredentials } from '../../scripts/lib/credentials.mjs';
import { recordedLoginCase } from '../../scripts/lib/login-form.mjs';
import { Engine } from '../../scripts/lib/engine.mjs';
import { setReplayPasswordSource } from '../../scripts/lib/interactive-replay.mjs';
import { recordedPasswordStep, restoreRecordedCase } from '../../scripts/lib/recording-cases.mjs';

function recorded(url, roles, button) {
    const fields = roles.map((purpose, i) => ({
        step: i + 1,
        position: i + 1,
        count: roles.length,
        purpose,
        source: 'rule',
    }));
    return {
        id: 'REC-001',
        key: '测试用例:2',
        sheet: '测试用例',
        row: 2,
        title: '安全设置',
        url,
        data: JSON.stringify({ recordedPasswordFields: fields }),
        preconditions: '',
        steps: [
            ...fields.map((field) => recordedPasswordStep({ passwordField: field })),
            `点击「${button}」按钮`,
        ].join('\n'),
        expected: '已到达录制页面「' + new URL('/done', url).href + '」',
    };
}

async function setup(t) {
    const out = await fs.mkdtemp(path.join(os.tmpdir(), 'visible-password-change-'));
    const requests = [];
    const pages = new Map();
    const server = http.createServer(async (req, res) => {
        if (req.url === '/fixture-empty') return res.writeHead(200, {'content-type':'application/json'})
            .end(JSON.stringify({success:false,code:400001,msg:'No data'}));
        if (req.url === '/fixture-denied') return res.writeHead(200, {'content-type':'application/json'})
            .end(JSON.stringify({success:false,code:403,msg:'Forbidden'}));
        if (req.url === '/fixture-write') {
            let body = '';
            for await (const chunk of req) body += chunk;
            const input = Object.fromEntries(new URLSearchParams(body));
            const accepted = input.member !== 'rejected';
            if (accepted) requests.push(input);
            return res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({success:accepted}));
        }
        if (req.url === '/done' && req.method === 'POST') {
            let body = '';
            for await (const chunk of req) body += chunk;
            requests.push(Object.fromEntries(new URLSearchParams(body)));
        }
        res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' }).end(
            pages.get(req.url) || '<h1>Account updated</h1><button>Back to profile</button>',
        );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch();
    t.after(async () => {
        setReplayPasswordSource(null);
        await browser.close();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await fs.rm(out, { recursive: true, force: true });
    });
    async function run(page, row, setup) {
        page.setDefaultTimeout(1800);
        const engine = new Engine(
            page,
            {},
            {
                out,
                url: row.url,
                data: {},
                origins: [origin],
                runId: 'fixture',
                maxSteps: 8,
                pageTimeout: 2400,
                delay: 0,
                randomText: true,
                headless: false,
                allowWrite: true,
                authenticated: true,
                privatePasswordRow: row.key,
                ...setup,
            },
        );
        return engine.runCase(row);
    }
    return { browser, requests, pages, origin, run, out };
}

test('a visible authenticated settings recording fills the private current and replacement once each', async (t) => {
    const { browser, requests, pages, origin, run } = await setup(t);
    pages.set(
        '/member/settings',
        '<form method="post" action="/done"><label>Existing PIN<input name="old" type="password"></label><label>Replacement<input name="new" type="password"></label><label>Repeat<input name="repeat" type="password"></label><button>Apply credential</button></form>',
    );
    const prompted = [];
    const row = recorded(
        origin + '/member/settings',
        ['current', 'new', 'confirm'],
        'Apply credential',
    );
    setReplayPasswordSource(({ origin: site, rowKey, binding }) => {
        assert.equal(site, origin);
        assert.equal(rowKey, row.key);
        prompted.push(binding);
        return binding === 'currentPassword' ? 'old-private-value' : 'new-private-value';
    });
    const result = await run(await browser.newPage(), row);
    assert.equal(result.status, '通过', result.reason);
    assert.deepEqual(prompted, ['currentPassword', 'newPassword']);
    assert.deepEqual(requests, [
        { old: 'old-private-value', new: 'new-private-value', repeat: 'new-private-value' },
    ]);
    assert.doesNotMatch(JSON.stringify(result), /private-value/);
});

test('a different two-field form reuses the private new password the user enters in the site once', async (t) => {
    const { browser, requests, pages, origin, run } = await setup(t);
    pages.set(
        '/preferences/security',
        '<h1>修改凭据</h1><form action="/done" method="post"><section><input aria-label="替换口令" type="password" name="a"></section><div><input type="password" name="b" aria-label="再次确认"></div><input type="submit" value="更新访问口令"></form>',
    );
    const row = recorded(origin + '/preferences/security', ['new', 'confirm'], '更新访问口令');
    const page = await browser.newPage();
    const result = run(page, row, { privatePasswordRow: null });
    await page.getByRole('button', { name: '已填写，继续' }).waitFor({ timeout: 6000 });
    await page.getByLabel('替换口令').fill('fixture-replacement');
    await page.getByRole('button', { name: '已填写，继续' }).click();
    const finished = await result;
    assert.equal(finished.status, '通过', finished.reason);
    assert.deepEqual(requests, [{ a: 'fixture-replacement', b: 'fixture-replacement' }]);
    assert.doesNotMatch(JSON.stringify(finished), /fixture-replacement/);
});

test('ambiguous and foreign password forms are blocked before obtaining a private value', async (t) => {
    const { browser, pages, origin, run, requests } = await setup(t);
    const fields = '<input type=password><input type=password>';
    pages.set('/ambiguous', `<form>${fields}<button>Rotate</button></form><form>${fields}</form>`);
    pages.set(
        '/foreign',
        `<form action="https://unrelated.invalid/post">${fields}<button>Rotate</button></form>`,
    );
    let asked = 0;
    for (const route of ['/ambiguous', '/foreign']) {
        setReplayPasswordSource(() => {
            asked++;
            return 'unused-secret';
        });
        const result = await run(
            await browser.newPage(),
            recorded(origin + route, ['new', 'confirm'], 'Rotate'),
        );
        assert.notEqual(result.status, '通过');
        assert.match(result.reason, /无法唯一定位|不属于当前项目/);
    }
    assert.equal(asked, 0);
    assert.deepEqual(requests, []);
});

test('public Excel replay honors the authenticated visible marker and keeps echoed validation text out of failure artifacts', async (t) => {
    const { pages, origin, out, requests } = await setup(t);
    pages.set('/dashboard', '<button id="signed-in">My profile</button>');
    pages.set(
        '/rotation',
        '<form action="/done" method="post"><input type="password" name="a"><input type="password" name="b"><button>Renew</button></form>',
    );
    const secret = randomUUID();
    pages.set(
        '/done',
        '<h1>My profile</h1><button>Back</button><script>console.error(' +
            JSON.stringify(secret) +
            ')</script>',
    );
    const row = recorded(origin + '/rotation', ['new', 'confirm'], 'Renew');
    row.expected += '\n浏览器未出现脚本、控制台或崩溃错误';
    const python =
        process.env.LAYA_TEST_PYTHON ||
        process.env.LAYA_PYTHON ||
        fileURLToPath(new URL('../../.venv/bin/python', import.meta.url));
    const workbook = path.join(out, 'rotation.xlsx');
    await writeRecordedCases([row], workbook, python, [row.url, origin + '/done']);
    const hook = path.join(out, 'visible-host.mjs');
    const source = new URL('../../scripts/lib/interactive-replay.mjs', import.meta.url).href;
    // Simulate the operator-supplied desktop host without passing its test value on the command line.
    await fs.writeFile(
        hook,
        `import {setReplayLoginPrompt,setReplayPasswordSource} from ${JSON.stringify(source)};
setReplayLoginPrompt(({phase})=>{if (["sso-pending","requested"].includes(phase)) return false; throw Error("unexpected login prompt: "+phase);});
setReplayPasswordSource(({binding})=>binding==="newPassword" ? ${JSON.stringify(secret)} : null);`,
    );
    const report = path.join(out, 'report');
    const cli = fileURLToPath(new URL('../../bin/fa.mjs', import.meta.url));
    const env = {
        ...process.env,
        LAYA_HOME: out,
        NODE_OPTIONS: '--import=' + JSON.stringify(hook),
    };
    delete env.TEST_USER;
    delete env.TEST_PASSWORD;
    const run = promisify(execFile)(
        process.execPath,
        [
            cli,
            'replay',
            workbook,
            '--headed',
            '--url',
            origin + '/dashboard',
            '--auth-check',
            '#signed-in',
            '--cases',
            row.id,
            '--python',
            python,
            '--allow-write',
            '--decision-strategy',
            'off',
            '--lazy-model',
            '--out',
            report,
            '--delay',
            '0',
            '--page-timeout',
            '3000',
        ],
        { env, cwd: out, timeout: 30000 },
    );
    await assert.rejects(run, (error) => {
        assert.equal(error.code, 1);
        assert.ok(!(error.stdout + error.stderr).includes(secret));
        return true;
    });
    const data = JSON.parse(await fs.readFile(path.join(report, 'results.json'), 'utf8'));
    assert.deepEqual(
        requests,
        [{ a: secret, b: secret }],
        data.error?.message || data.results[0]?.reason,
    );
    assert.equal(data.results[0]?.status, '失败');
    assert.ok(data.results[0].browser_events.some((e) => e.kind === 'console'));
    const files = await fs.readdir(report, { recursive: true, withFileTypes: true });
    for (const f of files.filter((f) => f.isFile())) {
        assert.ok(
            !/\.(?:png|jpg|zip)$/.test(f.name),
            'Sensitive failed case saved an image or trace',
        );
        assert.ok(
            !(await fs.readFile(path.join(f.parentPath, f.name))).includes(secret),
            'Private input in ' + f.name,
        );
    }
});

test('a recorded settings dialog owns its submit and fields even when the page behind it has identical controls', async (t) => {
    const { pages, origin, requests, browser, run } = await setup(t);
    const url = origin + '/fr/profile';
    const fields =
        '<input name="a" type=password><input name="b" type=password><button>Appliquer</button>';
    pages.set(
        '/fr/profile',
        `<button onclick="document.querySelector('dialog').show()">Sécurité</button><form>${fields}</form>
      <dialog aria-label="Paramètres"><form action="/done" method="post">${fields}</form></dialog>`,
    );
    const row = recorded(url, ['new', 'confirm'], 'Appliquer');
    const data = JSON.parse(row.data);
    for (const f of data.recordedPasswordFields) f.step++;
    data.recordedPasswordFormOpeners = [
        { step: 1, kind: 'dialog', fromUrl: url, url, dialog: 'Paramètres' },
    ];
    row.data = JSON.stringify(data);
    row.steps =
        '点击「Sécurité」按钮\n' +
        row.steps.replace('点击「Appliquer」按钮', '在弹窗中点击「Appliquer」按钮');
    const page = await browser.newPage();
    const execution = run(page, row, { privatePasswordRow: null });
    await page.getByRole('button', { name: '已填写，继续' }).waitFor({ timeout: 6000 });
    await page
        .getByRole('dialog', { name: 'Paramètres' })
        .locator('input')
        .first()
        .fill('mot-de-passe-test');
    await page.getByRole('button', { name: '已填写，继续' }).click();
    const result = await execution;
    assert.equal(result.status, '通过', result.reason);
    assert.deepEqual(requests, [{ a: 'mot-de-passe-test', b: 'mot-de-passe-test' }]);
});

test('first-login replay binds the selected account and asks the operator only for the initial credential', async (t) => {
    const { browser, pages, origin, run, requests } = await setup(t);
    const url = origin + '/join/company';
    pages.set(
        '/join/company',
        `<form id="sign"><input placeholder="Numéro de membre" name="identity"><input type="password" name="initial"><button>Accéder</button></form>
      <template><form method="post" action="/done"><input type=password name="nouveau"><input type=password name="copie"><button>Choisir</button></form></template>
      <script>sign.onsubmit=e=>{e.preventDefault(); if(sign.identity.value==='selected-test-member' && sign.initial.value==='local-fixture-initial')
         sign.replaceWith(document.querySelector('template').content.cloneNode(true));}</script>`,
    );
    const row = recorded(url, ['new', 'confirm'], 'Choisir');
    const fields = JSON.parse(row.data).recordedPasswordFields.map((f) => ({
        ...f,
        step: f.step + 3,
    }));
    const current = { step: 2, purpose: 'current', position: 1, count: 1, source: 'user' };
    row.data = JSON.stringify({ recordedPasswordFields: [current, ...fields] });
    row.steps = [
        '在「Numéro de membre」输入框中输入「recorded-member」',
        recordedPasswordStep({ passwordField: current }),
        '点击「Accéder」按钮',
        row.steps,
    ].join('\n');
    const keys = [];
    setReplayPasswordSource(({ binding }) => {
        keys.push(binding);
        return 'once-provided-replacement';
    });
    const page = await browser.newPage();
    const result = run(page, row, {
        freshSession: true,
        authenticated: false,
        replayLoginUser: 'selected-test-member',
    });
    await page.getByRole('button', { name: '已填写，继续' }).waitFor({ timeout: 6000 });
    assert.equal(
        await page.getByPlaceholder('Numéro de membre').inputValue(),
        'selected-test-member',
    );
    await page.locator('#sign input[type=password]').fill('local-fixture-initial');
    await page.getByRole('button', { name: '已填写，继续' }).click();
    const finished = await result;
    assert.equal(finished.status, '通过', finished.reason);
    assert.deepEqual(keys, ['newPassword']);
    assert.deepEqual(requests, [
        { nouveau: 'once-provided-replacement', copie: 'once-provided-replacement' },
    ]);

    const changed = await browser.newPage();
    const second = run(changed, row, {freshSession:true, authenticated:false, replayLoginUser:'selected-test-member'});
    const confirm = changed.getByRole('button', {name:'已填写，继续'});
    await confirm.waitFor({timeout:6000});
    await changed.getByPlaceholder('Numéro de membre').fill('other-test-member');
    await changed.locator('#sign input[type=password]').fill('local-fixture-initial');
    await confirm.click();
    assert.match((await second).reason, /账号/);
    assert.equal(requests.length, 1);

    const old = 'local-fixture-initial', replacement = 'replacement-from-dialog';
    const bindings = [];
    setReplayPasswordSource(({ binding }) => {
        bindings.push(binding);
        return binding === 'currentPassword' ? old : replacement;
    });
    const fixed = await run(await browser.newPage(), row, {
        freshSession:true, authenticated:false, replayLoginUser:'selected-test-member', fixedLoginPassword:true,
    });
    assert.equal(fixed.status, '通过', fixed.reason);
    assert.deepEqual(bindings, ['currentPassword', 'newPassword']);
    assert.deepEqual(requests[1], { nouveau: replacement, copie: replacement });
    assert.doesNotMatch(JSON.stringify(fixed), /local-fixture-initial|replacement-from-dialog/);
});

test('a supplied replacement for an unverified profile session blocks before prompting or retrieving it', async (t) => {
    const { browser, pages, origin, run, requests } = await setup(t);
    pages.set(
        '/profile',
        '<form method="post" action="/done"><input type=password><input type=password><button>Save</button></form>',
    );
    let reads = 0;
    setReplayPasswordSource(() => {
        reads++;
        return 'never-used';
    });
    const page = await browser.newPage();
    const result = await run(page, recorded(origin + '/profile', ['new', 'confirm'], 'Save'), {
        authenticated: false,
    });
    assert.match(result.reason, /尚未验证当前网页的登录态/);
    assert.equal(reads, 0);
    assert.deepEqual(requests, []);
    assert.equal(await page.getByRole('button', { name: '已填写，继续' }).count(), 0);
});

test('the selected recording runs once in each isolated account window and reports each outcome', async (t) => {
    const { browser, pages, requests, origin, out, run } = await setup(t);
    const { replayPasswordAccounts, selectedPasswordRecording } = await import('../../scripts/lib/recorded-password-accounts.mjs');
    const { compilePasswordChangeScenario } = await import('../../scripts/lib/password-change-scenario.mjs');
    const { createHash } = await import('node:crypto');
    const url = origin + '/welcome/member';
    pages.set('/welcome/member', `<form id="login"><input placeholder="Member" name="member"><input type="password"><button>Continue</button></form>
        <template><form action="/done" method="post"><input name="member" type="hidden"><input name="next" type=password><input name="repeat" type=password><button>Finish</button></form></template>
        <script>login.onsubmit=e=>{e.preventDefault(); const next=document.querySelector('template').content.cloneNode(true);
        next.querySelector('[name=member]').value=login.member.value;
        next.querySelector('form').onsubmit=async e=>{e.preventDefault();await fetch('/fixture-write',{method:'PUT',body:new URLSearchParams(new FormData(e.target))});
        sessionStorage.setItem('fixtureRead',e.target.member.value==='warning'?'/fixture-denied':'/fixture-empty');location.assign('/done')};login.replaceWith(next);};</script>`);
    pages.set('/done','<h1>Account updated</h1><button>Profile</button><script>fetch(sessionStorage.getItem("fixtureRead"))</script>');
    const item = recorded(url, ['new', 'confirm'], 'Finish');
    const fields = JSON.parse(item.data).recordedPasswordFields.map(field => ({ ...field, step: field.step + 3 }));
    const current = { step: 2, purpose: 'current', position: 1, count: 1, source: 'user' };
    item.data = JSON.stringify({ recordedPasswordFields: [current, ...fields] });
    item.steps = ['在「Member」输入框中输入「original」', recordedPasswordStep({passwordField:current}), '点击「Continue」按钮', item.steps].join('\n');
    item.expected += '\n接口请求成功，未出现 HTTP 错误或请求失败';
    item.clickSteps = [{index:6,step:'点击「Finish」按钮',requests:[{method:'PUT',endpoint:origin+'/fixture-write',status:200,outcome:'完成'}]}];
    const scenario = compilePasswordChangeScenario(item, {origin});
    const plan = {url, case:item.key, accounts:['alpha','beta','warning','rejected'], concurrency:4, phases:[{name:'逐账号改密',rounds:4}],
        passwordReplay:createHash('sha256').update(JSON.stringify(scenario)).digest('hex')};
    const workbook = {cases:[item],recordedPages:[url,origin+'/done']};
    assert.throws(() => selectedPasswordRecording(workbook,{...plan,passwordReplay:'stale'}));
    const config = {out, credentialRoot:out, data:{}, origins:[origin], maxSteps:12, pageTimeout:6000, delay:0, allowWrite:true};
    const newPassword = randomUUID();
    const running = replayPasswordAccounts({browser, config, model:{}, plan, ...selectedPasswordRecording(workbook,plan), newPassword});
    await Promise.all(plan.accounts.map(async (_, index) => {
        const deadline = Date.now() + 10000;
        let page;
        while (!(page = browser.contexts()[index]?.pages()[0])) {
            assert.ok(Date.now() < deadline, 'expected one window per account');
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        const confirm = page.getByRole('button', {name:'已填写，继续'});
        await confirm.waitFor();
        const account = await page.getByPlaceholder('Member').inputValue();
        const live = JSON.parse(await fs.readFile(path.join(out,'results.json'),'utf8')).results.find(row => row.title === account);
        assert.equal(live.status, '执行中');
        assert.match(live.reason, /当前密码.*已填写，继续/);
        await page.locator('#login input[type=password]').fill('local-test-only');
        await confirm.click();
        const submit = page.getByRole('button', {name:'确认提交'});
        await submit.waitFor();
        assert.equal(await page.locator('[name=next]').inputValue(),newPassword);
        assert.equal(await page.locator('[name=repeat]').inputValue(),newPassword);
        assert.ok(!requests.some(request => request.member === account));
        if (account === 'beta') await page.getByRole('button',{name:'取消回放'}).click();
        else await submit.click();
    }));
    const result = await running;
    assert.equal(result.results[0].status,'通过', result.results[0].reason);
    assert.equal(result.results[0].passwordChangeConfirmed, true);
    assert.equal(result.results[1].passwordChangeConfirmed, undefined);
    assert.notEqual(result.results[1].status,'通过');
    assert.equal(result.verdict,'未通过');
    assert.equal(result.results[2].status, '失败');
    assert.equal(result.results[2].passwordChangeConfirmed, true);
    assert.match(result.results[2].reason, /站点已确认改密/);
    assert.ok(!result.results[2].reason.includes('undefined'));
    assert.equal(result.results[3].status, '失败');
    assert.equal(result.results[3].passwordChangeConfirmed, undefined);
    assert.deepEqual(requests.sort((a,b)=>a.member.localeCompare(b.member)),
        ['alpha','warning'].map(member=>({member,next:newPassword,repeat:newPassword})));
    for (const name of ['index.html','results.json','summary.md']) {
        const report = await fs.readFile(path.join(out,name),'utf8');
        assert.ok(!report.includes(newPassword));
        assert.ok(!report.includes('local-test-only'));
    }
    for (const account of ['single', 'rejected']) {
        setReplayPasswordSource(({binding}) => binding === 'currentPassword' ? 'local-test-only' : newPassword);
        const single = await run(await browser.newPage(), item, {
            replayLoginUser:account, freshSession:true, authenticated:false, fixedLoginPassword:true,
        });
        if (account === 'single') {
            assert.equal(single.passwordChangeConfirmed, true, single.reason);
            assert.equal(single.passwordChangeAccount, account);
        } else {
            assert.equal(single.status, '失败');
            assert.equal(single.passwordChangeConfirmed, undefined);
        }
    }
});

test('standalone login keeps inputs on the login form and submits only once', async (t) => {
    const { browser, requests, pages, origin, run, out } = await setup(t);
    const row = {
        id: 'REC-001',
        key: '测试用例:2',
        url: origin + '/signin',
        title: '账号登录',
        steps: [
            '在「Enter the login account」输入框中输入「member」',
            '在当前表单的第 1 个密码框中手动输入当前密码（共 1 个密码框）',
            '点击「Login」按钮',
        ].join('\n'),
        expected: '页面显示「Account updated」',
    };
    pages.set('/signin', '<form action="/done" method="post"><input name="account" placeholder="Enter the login account"><input name="password" type="password"><button>Login</button></form>');
    const ownedLogin = recordedLoginCase(row, origin);
    assert.equal(ownedLogin.account, 'member');
    assert.equal(recordedLoginCase({ ...row, steps: row.steps + '\n点击「Modify」按钮' }, origin), null);
    assert.equal(recordedLoginCase(row, 'https://another.example'), null);
    for (const submit of ['已填写，继续', 'Login', 'Enter']) {
        const page = await browser.newPage();
        const replay = run(page, row, { ownedLogin, randomText: true });
        await page.getByRole('button', { name: '已填写，继续' }).waitFor({ timeout: 6000 });
        assert.equal(await page.getByPlaceholder('Enter the login account').inputValue(), 'member');
        const password = page.locator('input[type=password]');
        await password.fill('fixture-only');
        if (submit === 'Enter') await password.press('Enter');
        else await page.getByRole('button', { name: submit, exact: true }).click();
        const result = await replay;
        assert.equal(result.status, '通过', result.reason);
        assert.doesNotMatch(JSON.stringify(result), /fixture-only/);
    }
    await saveLoginCredentials(out, row.url, 'member', { password: 'fixture-only' });
    const automatic = { ...row, steps: row.steps.replace(row.steps.split('\n')[1], '使用本项目为该登录账号保存的密码') };
    const autoResult = await run(await browser.newPage(), automatic, {
        ownedLogin: recordedLoginCase(automatic, origin), credentialRoot: out,
    });
    assert.equal(autoResult.status, '通过', autoResult.reason);
    assert.doesNotMatch(JSON.stringify(autoResult), /fixture-only/);
    assert.deepEqual(requests, Array(4).fill({ account: 'member', password: 'fixture-only' }));

    pages.set('/signin', '<h1>Account management</h1><input placeholder="Enter the login account"><button>Search</button>');
    const wrongPage = await browser.newPage();
    const rejected = await run(wrongPage, row, { ownedLogin });
    assert.notEqual(rejected.status, '通过');
    assert.equal(await wrongPage.locator('input').inputValue(), '');
    assert.equal(requests.length, 4);
});

test('original and exported logins follow the current landing page without the recorded callback', async t => {
    const { browser, pages, origin, run } = await setup(t);
    const source = 'https://source.invalid/login?callbackUrl=https://source.invalid/old-landing';
    const entry = origin + '/signin';
    const original = {
        falconExport: true, id: 'REC-001', key: '测试用例:2', title: '登录', url: source,
        data: JSON.stringify({ recordedEntry: { url: source } }),
        steps: '打开网址 ' + source + '\n在「Account」输入框中输入「member」\n使用本项目为该登录账号保存的密码\n点击「Login」按钮',
        expected: '点击登录后离开登录页 URL',
    };
    const row = restoreRecordedCase(original, entry);
    assert.equal(row.url, entry);
    assert.equal(JSON.parse(row.data).recordedEntry.url, entry);
    assert.ok(!row.steps.includes(source));
    assert.equal(restoreRecordedCase({ ...original, falconExport: false }, entry).url, source);
    const localEntry = origin + '/signin?tenant=demo';
    const localSource = localEntry + '&callbackUrl=' + encodeURIComponent(origin + '/old-landing');
    const local = restoreRecordedCase({
        ...original, falconExport: false, url: localSource,
        data: JSON.stringify({ recordedEntry: { url: localSource } }),
        steps: original.steps.replace(source, localSource),
    }, entry);
    assert.equal(local.url, localEntry);
    assert.equal(JSON.parse(local.data).recordedEntry.url, localEntry);
    assert.ok(!local.steps.includes('callbackUrl'));
    for (const [scenario, landing] of [[row, '/dashboard'], [local, '/inbox']]) {
        pages.set(new URL(scenario.url).pathname + new URL(scenario.url).search, '<form><input placeholder="Account"><input type="password"><button>Login</button></form>' +
            '<script>document.querySelector("form").onsubmit=e=>{e.preventDefault();history.pushState({},"",' +
            JSON.stringify(landing) + ');document.body.innerHTML="<main>Welcome</main>"}</script>');
        const page = await browser.newPage();
        const result = await run(page, scenario, { ownedLogin: recordedLoginCase(scenario, entry),
            loadLoginPassword: () => 'fixture-only', headless: true });
        assert.equal(result.status, '通过', result.reason);
        assert.equal(page.url(), origin + landing);
        await page.close();
    }
});

test('account login follows the visible business page and reports blocking login screens', async t => {
    const { browser, pages, origin, run } = await setup(t);
    const row = {
        id: 'REC-001', key: 'Sheet:2', url: origin + '/signin', title: '账号登录',
        steps: '在「Account」输入框中输入「member」\n使用本项目为该登录账号保存的密码\n点击「Login」按钮',
        expected: '页面显示「Organization Management」',
    };
    const check = async (script, entryPath = '/signin') => {
        const entryRow = { ...row, url: origin + entryPath };
        pages.set(entryPath.split('#')[0], '<form action="/fixture-write"><input placeholder="Account"><input type="password"><button>Login</button></form>' +
            '<script>document.querySelector("form").onsubmit=async e=>{e.preventDefault();' + script + '}</script>');
        const page = await browser.newPage();
        try {
            return await run(page, entryRow, { ownedLogin: recordedLoginCase(entryRow, origin),
                loadLoginPassword: () => 'fixture-only', pageTimeout: 1000, headless: true });
        } finally { await page.close(); }
    };
    const submit = member => "await fetch('/fixture-write',{method:'POST',body:'member=" + member + "'});";
    const enter = "history.pushState({},'', '/home');document.body.innerHTML='<main>My inbox</main>';";
    const passed = await check(submit('accepted') + enter);
    assert.equal(passed.status, '通过', passed.reason);
    assert.equal(passed.expected, '点击登录后离开登录页 URL');
    // The login verdict follows what the user can actually access even when
    // an observed request gives a conflicting or unreadable response.
    const entered = await check(submit('rejected') + enter);
    assert.equal(entered.status, '通过', entered.reason);
    const rejected = await check("document.body.insertAdjacentHTML('beforeend','<div role=alert>Login Failed</div>');");
    assert.match(rejected.reason, /Login Failed/);
    const stayed = await check(submit('accepted'));
    assert.match(stayed.reason, /仍停留在登录页 URL/);
    const delayed = await check("await fetch('/metrics',{method:'POST'});history.pushState({},'', '/home');" +
        "document.body.replaceChildren();setTimeout(()=>document.body.innerHTML='<main>My inbox</main>', 250);");
    assert.equal(delayed.status, '通过', delayed.reason);
    const blank = await check("history.pushState({},'', '/home');document.body.replaceChildren();");
    assert.equal(blank.status, '通过', blank.reason);
    const query = await check("history.pushState({},'', '?returnUrl=/home');");
    assert.match(query.reason, /仍停留在登录页 URL/);
    const custom = await check(enter, '/tenant/identity/start');
    assert.equal(custom.status, '通过', custom.reason);
    const paramRoute = await check("history.replaceState({},'', '?view=inbox');document.body.replaceChildren();", '/app?view=signin');
    assert.equal(paramRoute.status, '通过', paramRoute.reason);
    const hash = await check("location.hash='/home';document.body.replaceChildren();", '/portal#/access');
    assert.equal(hash.status, '通过', hash.reason);
    const change = await check("document.body.innerHTML='<div>Change Password</div><input type=password><input type=password><button>Modify</button>';");
    assert.match(change.reason, /站点要求修改密码/);
});
