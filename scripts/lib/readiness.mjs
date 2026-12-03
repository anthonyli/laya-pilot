import { Halt } from './language.mjs';

const previousReady = new WeakMap();

function readFrameState() {
    const key = Symbol.for('falcon.frameReadiness');
    let cache = document[key];
    if (!cache) {
        cache = document[key] = { revision: 0, candidates: null, waiters: new Set() };
        // Only invalidate the candidate list here. Layout is read on demand during replay.
        const observer = new MutationObserver((records) => {
            // Target discovery tags controls without changing the application's state.
            if (records.every((record) => record.attributeName === 'data-laya-live-ref')) return;
            cache.revision++;
            cache.candidates = null;
            for (const wake of cache.waiters) wake();
        });
        observer.observe(document, {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true,
        });
    }
    const visible = (element) => {
        const box = element.getBoundingClientRect();
        return (
            box.width > 0 &&
            box.height > 0 &&
            getComputedStyle(element).visibility !== 'hidden' &&
            !element.closest('[aria-hidden="true"],[inert]')
        );
    };
    cache.candidates ??= Array.from(
        document.querySelectorAll(
            'button,input:not([type=hidden]),select,textarea,a[href],[role=button],[role=link],[role=tab],[role=combobox],[role=menuitem],' +
            '[tabindex]:not([tabindex="-1"]),i[aria-label],svg[aria-label],[role=img][aria-label]',
        ),
    );
    const controls = cache.candidates.filter(element => visible(element) &&
        (!element.matches('i[aria-label],svg[aria-label],[role=img][aria-label]') ||
            element.matches('[role=button],[tabindex]') || getComputedStyle(element).cursor === 'pointer'));
    const busy =
        !document.body ||
        Array.from(
            document.querySelectorAll(
                '[aria-busy=true],.ant-spin-spinning,.el-loading-mask,[role=progressbar]',
            ),
        ).some(visible) ||
        document.body.innerText
            .split('\n')
            .some((line) =>
                /^(?:loading\.{0,3}|加载中[.。…]*|正在加载[.。…]*)$/i.test(line.trim()),
            );
    const signature = controls.slice(0, 60).map((element) => [
        element.tagName,
        element.getAttribute('role'),
        element.getAttribute('aria-label'),
        element.getAttribute('placeholder'),
        element.disabled,
        element.textContent
            ?.trim()
            .slice(0, 25)
            .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ''),
    ]);
    return {
        controls: controls.length,
        busy,
        revision: cache.revision,
        signature: JSON.stringify([
            performance.timeOrigin,
            location.href,
            controls.length,
            signature,
        ]),
    };
}

// A bounded timer also covers CSS-only visibility changes and newly attached frames.
function waitForFrameChange({ revision, timeout }) {
    const cache = document[Symbol.for('falcon.frameReadiness')];
    return new Promise((resolve) => {
        // Coalesce animation or spinner mutations while the frame is still blocked.
        const earliest = performance.now() + Math.min(50, timeout);
        const wake = () => {
            cache?.waiters.delete(wake);
            clearTimeout(timer);
            setTimeout(resolve, Math.max(0, earliest - performance.now()));
        };
        const timer = setTimeout(wake, timeout);
        if (cache && cache.revision === revision) cache.waiters.add(wake);
        else wake();
    });
}

export async function waitForReady(
    page,
    { timeout = 18000, minimum = 300, failures = () => [], pauseForRedirect } = {},
) {
    let start = Date.now();
    let prior = previousReady.get(page);
    previousReady.delete(page);
    let stableSince = start,
        previous = '',
        last;
    while (Date.now() - start < timeout) {
        if (pauseForRedirect && (await pauseForRedirect())) {
            start = stableSince = Date.now();
            previous = '';
            prior = null;
        }
        const frames = page.frames();
        const states = await Promise.all(
            frames.map((frame, i) =>
                frame.evaluate(readFrameState).catch(() => ({
                    controls: 0,
                    busy: i === 0,
                    unreadable: true,
                })),
            ),
        );
        const count = states.reduce((n, s) => n + s.controls, 0);
        const busy = states.some((s) => s.busy);
        const fingerprint = JSON.stringify(states.map((s) => s.signature));
        const revisions = JSON.stringify(states.map((s) => s.revision));
        const now = Date.now();
        last = { count, busy };
        const errors = failures().filter(
            (x) =>
                x.status >= 500 &&
                (/\.html?$|\.js$|\.css$/i.test(x.path) || x.resourceType === 'document'),
        );
        if (errors.length && (busy || count === 0))
            throw new Halt(
                '页面资源加载失败',
                errors.map((x) => x.path + ' HTTP ' + x.status).join('；'),
            );
        if (fingerprint !== previous || busy || count === 0) stableSince = now;
        if (prior?.fingerprint === fingerprint && prior.revisions === revisions && !busy && count)
            stableSince = prior.stableSince;
        prior = null;
        previous = busy || !count ? '' : fingerprint;
        const remaining = minimum - (now - stableSince);
        if (count && !busy && remaining <= 0) {
            previousReady.set(page, { fingerprint, revisions, stableSince });
            return { duration_ms: now - start, controls: count };
        }
        const budget = timeout - (now - start);
        if (budget <= 0) break;
        if (count && !busy) {
            await page.waitForTimeout(Math.min(remaining, budget));
        } else {
            // Watch the blocking frame. A blank shell may be waiting for an iframe to attach.
            const index = Math.max(
                0,
                states.findIndex((state) => state.busy),
            );
            const delay = Math.min(250, budget);
            if (frames[index] && !states[index].unreadable)
                await frames[index]
                    .evaluate(waitForFrameChange, {
                        revision: states[index].revision,
                        timeout: delay,
                    })
                    .catch(() => page.waitForTimeout(delay));
            else await page.waitForTimeout(delay);
        }
    }
    const state = !last?.count ? '页面仍为空白或加载中' :
        last.busy ? '业务页面仍显示加载状态' : '页面已有控件，但未确认连续稳定';
    throw new Halt(
        '页面尚未就绪',
        `等待${timeout}ms后${state}（控件${last?.count || 0}，loading=${last?.busy}），停止本次会话，不继续刷新后续用例`,
    );
}

export async function switchLanguage(page, language) {
    if (!language || language === 'none') return '未要求切换';
    const chinese = language === 'zh-CN';
    if (
        chinese &&
        (await page
            .getByRole('button', { name: '登录', exact: true })
            .isVisible()
            .catch(() => false))
    )
        return '已是中文';
    const wanted = chinese ? ['简体中文', '中文', 'Chinese'] : ['English', '英文'];
    const current = chinese ? ['English', 'Language', '语言'] : ['简体中文', '中文', '语言'];
    for (const name of current) {
        // The open menu may repeat the current language as an option.
        const menuChoices = ':is([role="menuitem"], [role="option"])';
        const trigger = page
            .getByText(name, { exact: true })
            .and(page.locator(`:not(${menuChoices}, ${menuChoices} *)`))
            .filter({ visible: true });
        if ((await trigger.count()) !== 1) continue;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                await trigger.hover({ timeout: 1500 });
            } catch {
                break;
            }
            for (const label of wanted) {
                const option = page.getByText(label, { exact: true }).filter({ visible: true });
                try {
                    await option.first().waitFor({ timeout: 1200 });
                } catch {
                    continue;
                }
                if ((await option.count()) === 1) {
                    try {
                        await option.hover({ timeout: 1500 });
                        await option.click({ timeout: 2000 });
                        return '已切换为' + language;
                    } catch {}
                }
            }
        }
    }
    return '未找到语言入口，保留当前语言';
}

export async function readTables(page) {
    const tables = [];
    for (const frame of page.frames())
        try {
            tables.push(
                ...(await frame.evaluate(() => {
                    const visible = (e) => {
                        const r = e.getBoundingClientRect(),
                            s = getComputedStyle(e);
                        return (
                            r.width > 0 &&
                            r.height > 0 &&
                            s.display !== 'none' &&
                            s.visibility !== 'hidden' &&
                            !e.closest('[aria-hidden="true"]')
                        );
                    };
                    const panels = [...document.querySelectorAll('[role=tabpanel]')].filter(
                            visible,
                        ),
                        root = panels.length === 1 ? panels[0] : document;
                    return [...root.querySelectorAll('table')].filter(visible).map((t) => ({
                        headers: [...t.querySelectorAll('thead th')].map((x) => x.innerText.trim()),
                        rows: [...t.querySelectorAll('tbody tr')]
                            .filter(visible)
                            .map((r) =>
                                [...r.querySelectorAll('td')].map((c) => c.innerText.trim()),
                            )
                            .filter((r) => r.length > 1),
                    }));
                })),
            );
        } catch {}
    // Ant-style fixed-column clones are narrower copies of the main table.
    const width = Math.max(0, ...tables.map((t) => t.headers.length));
    const full = tables.filter((t) => t.headers.length === width);
    if (!full.length) return { headers: [], rows: [] };
    const distinct = new Map(full.map((t) => [JSON.stringify(t), t]));
    if (distinct.size !== 1) throw new Halt('表格不唯一', '存在多个不同的数据表，无法判断目标表格');
    return [...distinct.values()][0];
}
