// A probe belongs to one replay step on one Page. Browser timestamps share an
// epoch across document replacements; Node receipt times would include IPC latency.
const probes = new WeakMap();

function installObserver() {
    const key = Symbol.for('falcon.navigationResponse');
    if (window[key]) return;
    let stop;
    const nav = 'nav,aside,[role=navigation],[role=menu],[role=menubar],.ant-menu';
    const loading = '[aria-busy=true],[role=progressbar],.ant-spin-spinning,.el-loading-mask,.ant-skeleton,[data-skeleton]';
    function arm(options, target) {
        stop?.();
        const { id, menu, child, resumed } = options;
        // For menu expansion, only new items in the same navigation can end the timer.
        const scope = menu ? target?.closest(nav) : null;
        const labels = () => {
            if (menu && !scope && !child) return [];
            const visible = el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
                [...el.getClientRects()].some(r => r.width && r.height && r.bottom > 0 && r.right > 0 &&
                    r.top < innerHeight && r.left < innerWidth);
            const main = [...document.querySelectorAll('main,[role=main],.ant-layout-content')].find(visible);
            const root = menu ? (scope || document.body) : (main || document.body);
            if (!root || root.closest(loading)) return [];
            const masks = [...document.querySelectorAll(loading)].filter(visible).map(el => el.getBoundingClientRect());
            const candidates = root.querySelectorAll(menu ? 'a,[role=menuitem],[role=link],.ant-dropdown-menu-item' :
                'h1,h2,h3,[role=heading],th,[role=columnheader],label,legend,input[placeholder],.ant-empty-description,main p,[role=main] p,[role=tabpanel] p');
            const values = [];
            for (const el of candidates) {
                if (el.closest(loading) || (!menu && el.closest(nav + ',[role=banner],footer'))) continue;
                const label = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || '').trim();
                if (!label || (child && label !== child) || /^(loading[.…]*|正在加载[.…]*|加载中[.…]*)$/i.test(label) || !visible(el)) continue;
                const r = el.getBoundingClientRect();
                const x = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2;
                const y = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2;
                if (masks.some(box => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom)) continue;
                const hit = document.elementFromPoint(x, y);
                if (hit && (el.contains(hit) || hit.contains(el)) && !hit.closest(loading)) {
                    // Compare signatures across documents without transferring page text.
                    let signature = 2166136261;
                    for (const char of el.tagName + ':' + label)
                        signature = Math.imul(signature ^ char.charCodeAt(0), 16777619);
                    values.push(signature);
                }
            }
            return values;
        };
        const before = new Set(resumed ? options.baseline : labels());
        let started = resumed || options.direct;
        let frame;
        const notify = (kind, at) => window.__falconNavigationTiming({ kind, id, at }).catch(() => {});
        const check = () => {
            frame = undefined;
            if (!started || !labels().some(label => !before.has(label))) return;
            notify('visible', performance.timeOrigin + performance.now());
            stop();
        };
        const schedule = () => {
            if (started && frame === undefined) frame = requestAnimationFrame(check);
        };
        const click = event => {
            if (!event.isTrusted || !event.composedPath().includes(target)) return;
            started = true;
            notify('click', performance.timeOrigin + event.timeStamp);
            schedule();
        };
        const observer = new MutationObserver(schedule);
        observer.observe(document, { subtree: true, attributes: true, characterData: true, childList: true });
        window.addEventListener('click', click, true);
        window.addEventListener('transitionend', schedule, true);
        window.addEventListener('animationend', schedule, true);
        window.addEventListener('load', schedule, true);
        stop = () => {
            observer.disconnect();
            cancelAnimationFrame(frame);
            window.removeEventListener('click', click, true);
            window.removeEventListener('transitionend', schedule, true);
            window.removeEventListener('animationend', schedule, true);
            window.removeEventListener('load', schedule, true);
        };
        schedule();
        return [...before];
    }
    window[key] = { arm, stop: () => stop?.() };
    window.__falconNavigationTiming({ kind: 'resume' }).then(options => {
        if (options && !stop) arm(options);
    }).catch(() => {});
}

async function controller(page) {
    if (!probes.has(page)) probes.set(page, (async () => {
        const state = { sequence: 0, active: null };
        await page.exposeBinding('__falconNavigationTiming', ({ frame }, event) => {
            const p = state.active;
            if (!p || p.frame !== frame) return;
            if (event.kind === 'resume')
                return !p.menu && p.start != null ? { id: p.id, resumed: true, baseline: p.reload ? [] : p.baseline } : undefined;
            if (p.id !== event.id || !Number.isFinite(event.at)) return;
            if (event.kind === 'click') p.start ??= event.at;
            if (event.kind === 'visible' && p.start != null && event.at >= p.start)
                p.ms ??= Math.round(event.at - p.start);
        });
        await page.addInitScript(installObserver);
        return state;
    })());
    return probes.get(page);
}

export async function beginNavigationResponse(page, locator, { menu = false, child, reload = false } = {}) {
    let state, p;
    try {
        state = await controller(page);
        const handle = locator && await locator.elementHandle();
        try {
            const frame = handle ? await handle.ownerFrame() : page.mainFrame();
            p = { id: ++state.sequence, frame, menu, reload, ms: null };
            await frame.evaluate(installObserver);
            state.active = p;
            const options = { id: p.id, menu, child, direct: !locator };
            const armed = await frame.evaluate(({ target, options }) => {
                const baseline = window[Symbol.for('falcon.navigationResponse')].arm(options, target);
                return { baseline, at: performance.timeOrigin + performance.now() };
            }, { target: handle, options });
            p.baseline = armed.baseline;
            if (!locator) p.start = armed.at;
        } finally {
            await handle?.dispose();
        }
    } catch { /* A missing measurement must not fail the business operation. */ }
    return async () => {
        if (!p || state.active !== p) return null;
        await p.frame?.evaluate(() => window[Symbol.for('falcon.navigationResponse')]?.stop()).catch(() => {});
        if (state.active === p) state.active = null;
        return p.ms;
    };
}

export async function armNavigationClick(sample, page, locator, role, recordedRole, child) {
    const semantics = await locator.evaluate(el => {
        const inMenu = Boolean(el.closest('nav,aside,[role=navigation],[role=menu],[role=menubar],.ant-menu'));
        return { navigation: inMenu || el.matches('a[href],[role=link],[role=tab],[role=menuitem]'),
            expands: inMenu && el.hasAttribute('aria-expanded') };
    }).catch(() => ({}));
    const menu = ['navIcon', 'namedNavIcon', 'graphicMenu'].includes(recordedRole) || semantics.expands;
    if (!menu && recordedRole !== 'popupItem' && !semantics.navigation && !['link', 'tab', 'menuitem'].includes(role)) return;
    await sample.finishNavigation?.();
    sample.finishNavigation = await beginNavigationResponse(page, locator, { menu, child });
}
