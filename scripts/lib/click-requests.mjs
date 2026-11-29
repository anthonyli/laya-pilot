// This function is also embedded in portable Playwright recordings. Chromium carries
// the named task through async handlers, promises and timers in a request's initiator stack.
export function installClickTasks(binding, checkDelivery) {
    if (typeof console.createTask !== 'function') return;
    const ids = new WeakMap();
    const listeners = new WeakMap();
    const activation = new WeakMap();
    const events = new Set(['click', 'submit', 'change', 'input']);
    const documentId = Math.random().toString(36).slice(2);
    const wrappedProperties = new WeakSet();
    let sequence = 0;
    function task(event) {
        if (!event?.isTrusted || typeof window[binding] !== 'function') return;
        if (event.type !== 'click') return activation.get(event.target);
        if (!ids.has(event)) {
            const id = documentId + '/' + ++sequence;
            ids.set(event, console.createTask(binding + id));
            const element = event
                .composedPath()
                .find((node) => node instanceof Element)
                ?.closest('button, a, input, [role], label');
            const name =
                element?.getAttribute('aria-label') ||
                element?.getAttribute('title') ||
                (element?.matches('a,button,label,[role=button],[role=link]')
                    ? element.textContent
                    : '');
            if (checkDelivery) {
                const target = event.composedPath()[0];
                // Codegen intercepts the user's initial gesture, then dispatches the recorded click.
                // Identify the event that actually reached the application target.
                const reached = (observed) => {
                    if (observed === event) window[binding](JSON.stringify({ id, reached: true }));
                };
                add.call(target, 'click', reached, { capture: true, once: true });
                setTimeout(() => remove.call(target, 'click', reached, true), 0);
            }
            window[binding](
                JSON.stringify({
                    id,
                    at: performance.timeOrigin + event.timeStamp,
                    label: (name || element?.localName || '点击').trim().slice(0, 120),
                }),
            );
        }
        return ids.get(event);
    }
    function wrap(listener) {
        return function (event) {
            const invoke = () =>
                typeof listener === 'function'
                    ? listener.call(this, event)
                    : listener.handleEvent(event);
            const owner = task(event);
            return owner ? owner.run(invoke) : invoke();
        };
    }
    // Keep native listener identity, removal, capture, once and AbortSignal semantics.
    const proto = EventTarget.prototype;
    const add = proto.addEventListener;
    const remove = proto.removeEventListener;
    proto.addEventListener = function (type, listener, options) {
        if (events.has(type) && listener && ['function', 'object'].includes(typeof listener)) {
            if (!listeners.has(listener)) listeners.set(listener, wrap(listener));
            listener = listeners.get(listener);
        }
        return add.call(this, type, listener, options);
    };
    proto.removeEventListener = function (type, listener, options) {
        return remove.call(
            this,
            type,
            events.has(type) ? listeners.get(listener) || listener : listener,
            options,
        );
    };
    add.call(
        window,
        'click',
        (event) => {
            const owner = task(event);
            if (!owner) return;
            const path = event.composedPath();
            const form = path.find((node) => node.form)?.form;
            const targets = new Set([event.target, form].filter(Boolean));
            // Native activation dispatches change/input/submit after click handlers return.
            for (const target of targets) activation.set(target, owner);
            setTimeout(() => {
                for (const target of targets)
                    if (activation.get(target) === owner) activation.delete(target);
            }, 0);
            for (const element of new Set([...path, ...targets])) {
                for (const type of events) {
                    const property = 'on' + type;
                    const handler = element[property];
                    if (typeof handler !== 'function' || wrappedProperties.has(handler)) continue;
                    const wrapped = wrap(handler);
                    wrappedProperties.add(wrapped);
                    element[property] = wrapped;
                    setTimeout(() => {
                        if (element[property] === wrapped) element[property] = handler;
                    }, 0);
                }
            }
        },
        true,
    );
}

// All network times use the CDP monotonic clock, from dispatch to body completion.
// Only endpoint metadata leaves this collector, never query strings, headers or bodies.
export async function trackClickRequests(page, install, onClick, checkDelivery = false) {
    const session = await page.context().newCDPSession(page);
    const binding = '__falconClick' + Math.random().toString(36).slice(2);
    const source =
        '(' + install.toString() + ')(' + JSON.stringify(binding) + ',' + checkDelivery + ')';
    const owners = new Map();
    const pending = new Map();
    const clickCounts = new WeakMap();
    let lastActivity = 0;
    session.on('Runtime.bindingCalled', (event) => {
        if (event.name !== binding) return;
        let marker;
        try {
            marker = JSON.parse(event.payload);
        } catch {
            return;
        }
        if (typeof marker?.id !== 'string') return;
        if (marker.reached) {
            const click = owners.get(marker.id);
            if (click) click.reached = true;
            return;
        }
        if (!Number.isFinite(marker.at)) return;
        const click = { reached: false };
        click.rows = onClick(marker.at, marker.label, click);
        if (click.rows) {
            lastActivity = Date.now();
            click.number = (clickCounts.get(click.rows) || 0) + 1;
            click.label = marker.label;
            clickCounts.set(click.rows, click.number);
            owners.set(marker.id, click);
        }
    });
    function complete(id, timestamp, failed) {
        const ongoing = pending.get(id);
        if (!ongoing) return;
        lastActivity = Date.now();
        ongoing.row.durationMs = Math.max(0, Math.round((timestamp - ongoing.start) * 1000));
        ongoing.row.outcome = failed ? '失败' : '完成';
        pending.delete(id);
    }
    session.on('Network.requestWillBeSent', (event) => {
        const redirect = pending.get(event.requestId);
        if (redirect && event.redirectResponse) {
            redirect.row.status = event.redirectResponse.status;
            complete(event.requestId, event.timestamp, false);
        }
        let owner = redirect?.owner;
        for (let stack = event.initiator?.stack; !owner && stack; stack = stack.parent) {
            if (stack.description?.startsWith(binding))
                owner = owners.get(stack.description.slice(binding.length));
        }
        if (
            !owner ||
            !['Fetch', 'XHR', 'Script', 'Stylesheet', 'Image', 'Font', 'Media'].includes(event.type)
        )
            return;
        const url = new URL(event.request.url);
        if (!['http:', 'https:'].includes(url.protocol)) return;
        const row = {
            method: event.request.method,
            resourceType: event.type,
            endpoint: url.origin + url.pathname,
            outcome: '未完成',
        };
        if (owner.number > 1) Object.assign(row, { click: owner.number, clickLabel: owner.label });
        owner.rows.push(row);
        lastActivity = Date.now();
        pending.set(event.requestId, { row, owner, start: event.timestamp });
    });
    session.on('Network.responseReceived', (event) => {
        const ongoing = pending.get(event.requestId);
        if (ongoing) {
            ongoing.row.status = event.response.status;
            ongoing.row.mimeType = event.response.mimeType;
        }
    });
    session.on('Network.loadingFinished', (e) => complete(e.requestId, e.timestamp, false));
    session.on('Network.loadingFailed', (e) => complete(e.requestId, e.timestamp, true));
    await session.send('Runtime.enable');
    await session.send('Page.enable');
    await session.send('Debugger.enable');
    await session.send('Debugger.setSkipAllPauses', { skip: true });
    await session.send('Debugger.setAsyncCallStackDepth', { maxDepth: 32 });
    await session.send('Network.enable');
    await session.send('Runtime.addBinding', { name: binding });
    await session.send('Page.addScriptToEvaluateOnNewDocument', { source });
    await session.send('Runtime.evaluate', { expression: source });
    return {
        async flush(timeoutMs = 15000) {
            const deadline = Date.now() + timeoutMs;
            while (
                (pending.size || Date.now() - lastActivity < 150) &&
                Date.now() < deadline &&
                !page.isClosed()
            )
                await new Promise((resolve) => setTimeout(resolve, 25));
        },
        async close() {
            await session.detach().catch(() => {});
        },
    };
}

// A wrapper test imports an existing, untouched .spec.cjs under its original filename.
// Use physical click labels for native codegen and for scripts without a recording baseline.
export function registerClickHooks(test, baseline, track, install) {
    const attempts = new WeakMap();
    test.beforeEach(async ({ page, browserName }, info) => {
        if (browserName !== 'chromium') return;
        const steps = [];
        const counts = new Map();
        const tracker = await track(page, install, (_, text) => {
            const index = counts.get(text) || 0;
            counts.set(text, index + 1);
            const recorded = baseline.filter((s) => s.text === text)[index];
            const replayRequests = [];
            steps.push({
                label: '点击 ' + (steps.length + 1),
                text,
                recordedRequests: recorded?.requests,
                replayRequests,
            });
            return replayRequests;
        });
        attempts.set(info, { steps, tracker });
    });
    test.afterEach(async ({}, info) => {
        const attempt = attempts.get(info);
        if (!attempt) return;
        await attempt.tracker.flush();
        await attempt.tracker.close();
        await info.attach('click-requests', {
            body: JSON.stringify(attempt.steps),
            contentType: 'application/json',
        });
    });
}

export const nativeClickMarker = '\n// falcon-codegen-clicks ';

export function nativeClickBaseline(source) {
    const at = source.lastIndexOf(nativeClickMarker);
    if (at < 0) return [];
    const data = JSON.parse(
        Buffer.from(source.slice(at + nativeClickMarker.length).trim(), 'base64').toString(),
    );
    if (!Array.isArray(data)) return [];
    return data.filter((s) => typeof s?.text === 'string' && Array.isArray(s.requests));
}
