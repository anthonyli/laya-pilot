import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
    BrowserDiagnostics,
    diagnoseFailure,
    eventLabel,
    informationalEmptyRead,
    safeText,
    safeUrl,
    severeEvent,
    registerSecret,
} from '../scripts/lib/diagnostics.mjs';

test('empty reads are informational even without an API assertion', () => {
    const context = new EventEmitter();
    context.pages = () => [];
    const log = new BrowserDiagnostics(context);
    log.begin('rule-test');
    const query = { kind: 'api-body', method: 'GET', status: 200, detail: '400001：No data' };
    const empty = log.add(query);
    assert.equal(informationalEmptyRead(empty), true);
    assert.equal(informationalEmptyRead(empty, [{ kind: 'api', status: '失败' }]), false);
    assert.match(eventLabel(empty), /读取无数据（HTTP 200）/);
    for (const event of [
        { ...query, method: 'POST' },
        { ...query, status: 403 },
        { ...query, detail: '无权限' },
        { kind: 'pageerror', detail: 'Cannot read properties of null' },
    ]) assert.equal(informationalEmptyRead(log.add(event)), false);
});

test('browser and interface errors are attributed only to the active case', async () => {
    const page = new EventEmitter(),
        context = new EventEmitter();
    context.pages = () => [page];
    const log = new BrowserDiagnostics(context);
    const request = {
        resourceType: () => 'fetch',
        method: () => 'POST',
        url: () => 'https://example.test/api/save?token=secret',
    };
    log.begin('create');
    log.setStep({ number: 3, action: 'click', target: '保存' });
    context.emit('request', request);
    log.setStep(null);
    context.emit('response', {
        status: () => 500,
        statusText: () => 'Internal Server Error',
        request: () => request,
        url: request.url,
        headers: () => ({ 'content-type': 'application/json' }),
        text: async () => '{"code":"SERVER_DOWN","message":"database unavailable"}',
    });
    page.emit('pageerror', new Error('Cannot read properties of undefined'));
    const first = await log.end();
    assert.deepEqual(
        first.map((x) => x.kind),
        ['http', 'pageerror'],
    );
    assert.equal(first[0].url, 'https://example.test/api/save');
    assert.equal(first[0].step.number, 3);
    assert.match(first[0].detail, /SERVER_DOWN.*database unavailable/);
    log.begin('search');
    assert.deepEqual(await log.end(), []);
    assert.equal(diagnoseFailure('列表没有记录', first).category, '接口 HTTP 5xx');
});

test('Playwright password HTML, JSON values and known secrets are redacted before truncation', () => {
    for (const tag of [
        '<input id="password" type="password" value="fake secret with spaces"/>',
        "<input value='fake secret with spaces' type='password'>",
        '<input name=password value=fake-secret>',
    ]) {
        assert.ok(!safeText(tag, 2000).includes('fake'));
        assert.ok(safeText(tag, 2000).includes('[REDACTED]'));
    }
    assert.ok(!safeText('{"password":"fake secret with spaces"}').includes('fake'));
    const secret = 'known credential & "quoted"';
    registerSecret(secret);
    for (const text of [secret, JSON.stringify(secret), encodeURIComponent(secret)])
        assert.ok(!safeText('error: ' + text, 20).includes('known'));
    assert.match(safeText('ordinary field=value'), /field=value/);
});

test('network and browser failures take priority; secrets are not logged', () => {
    const events = [
        { kind: 'console', detail: 'warning' },
        {
            kind: 'requestfailed',
            method: 'GET',
            url: 'https://example.test/api/list',
            detail: 'net::ERR_CONNECTION_REFUSED',
        },
    ];
    assert.equal(severeEvent(events).kind, 'requestfailed');
    assert.equal(diagnoseFailure('等待超时', events).category, '网络请求失败');
    assert.equal(
        diagnoseFailure('Target page has been closed', [{ kind: 'crash' }]).category,
        '浏览器异常',
    );
    assert.equal(
        safeUrl('https://user:pass@example.test/list?api_key=secret#part'),
        'https://example.test/list',
    );
    assert.ok(!safeText('Bearer abc123 password=guess sk-exampletoken').includes('abc123'));
    assert.ok(!safeText('Bearer abc123 password=guess sk-exampletoken').includes('guess'));
    assert.ok(
        !safeText('Bearer abc123 password=guess sk-exampletoken').includes('sk-exampletoken'),
    );
});

test('navigation-cancelled requests are recorded without turning a passing case into failure', async () => {
    const context = new EventEmitter();
    context.pages = () => [];
    const log = new BrowserDiagnostics(context);
    log.begin('reload');
    const request = {
        resourceType: () => 'fetch',
        method: () => 'GET',
        url: () => 'https://example.test/api/poll?token=secret',
        failure: () => ({ errorText: 'net::ERR_ABORTED' }),
    };
    context.emit('request', request);
    context.emit('requestfailed', request);
    const events = await log.end();
    assert.equal(events[0].kind, 'requestcancelled');
    assert.equal(severeEvent(events), undefined);
});

test('closing a case waits for its in-flight API responses up to the assertion deadline', async () => {
    const context = new EventEmitter();
    context.pages = () => [];
    const log = new BrowserDiagnostics(context);
    const request = {
        resourceType: () => 'fetch',
        method: () => 'GET',
        url: () => 'https://example.test/api/data',
    };
    const response = { request: () => request, status: () => 200 };
    log.begin('slow response');
    context.emit('request', request);
    const first = log.active;
    const closing = log.end({ responseTimeout: 2000 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(log.active, first);
    context.emit('response', response);
    await closing;
    assert.equal(first.apiResponses, 1);

    log.begin('response timeout');
    context.emit('request', request);
    const second = log.active;
    await log.end({ responseTimeout: 10 });
    assert.equal(second.apiResponses, 0);
    log.begin('next case');
    context.emit('response', response);
    assert.equal(log.active.apiResponses, 0);
    await log.end();
});

test('unfinished polling is recognized only after the same read succeeded in this case', async () => {
    const context = new EventEmitter();
    context.pages = () => [];
    const log = new BrowserDiagnostics(context);
    const request = (method, url) => ({
        resourceType: () => 'fetch',
        method: () => method,
        url: () => url,
    });
    const poll = 'https://example.test/api/records?page=1';
    log.begin('records');
    const first = request('GET', poll);
    context.emit('request', first);
    context.emit('response', { request: () => first, status: () => 200 });
    context.emit('request', request('GET', poll));
    context.emit('request', request('GET', poll.replace('page=1', 'page=2')));
    context.emit('request', request('POST', poll));
    const completed = log.active;
    await log.end();
    assert.equal(completed.unfinished, 3);
    assert.equal(completed.unfinishedRepeatReads, 1);
    log.begin('next');
    context.emit('request', request('GET', poll));
    const next = log.active;
    await log.end();
    assert.equal(next.unfinishedRepeatReads, 0);
});
