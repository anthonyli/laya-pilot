// Translate only recorder-owned address fields. A URL typed into a business
// input is test data and must survive a round trip verbatim.
function origin(value) {
    return URL.canParse(value) ? new URL(value).origin : null;
}

function relativeQuery(params, from) {
    let changed = false;
    const converted = new URLSearchParams();
    for (const [key, nested] of params) {
        const link = origin(nested) === from && new URL(nested);
        if (link && !link.username && !link.password && !link.pathname.startsWith('//')) {
            converted.append(key, link.pathname + link.search + link.hash);
            changed = true;
        } else converted.append(key, nested);
    }
    return changed ? converted.toString() : null;
}

export function routeMapper(source, target) {
    const from = origin(source);
    const to = origin(target);
    return (value, originOnly = false) => {
        if (typeof value !== 'string' || !value || /[\\\r\n]/.test(value)) return value;
        const relative = value.startsWith('/') && !value.startsWith('//');
        if (!relative && (!from || origin(value) !== from)) return value;
        const base = to || from;
        if (!base) return value;
        if (!URL.canParse(value, base)) return value;
        const url = new URL(value, base);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
            url.pathname.startsWith('//') || (relative && url.origin !== base)) return value;
        if (originOnly) return to || '/';
        if (from && from !== to) {
            const search = relativeQuery(url.searchParams, from);
            if (search !== null) url.search = search;
            const query = url.hash.indexOf('?');
            if (query >= 0) {
                const hashQuery = relativeQuery(new URLSearchParams(url.hash.slice(query + 1)), from);
                if (hashQuery !== null) url.hash = url.hash.slice(0, query + 1) + hashQuery;
            }
        }
        return (to || '') + url.pathname + url.search + url.hash;
    };
}

function instruction(text, map) {
    if (typeof text !== 'string') return text;
    return text.replace(/^(\s*(?:\d+[.、]\s*)?打开网址 )([^\r\n]+)$/gm,
        (_, prefix, url) => prefix + map(url))
        .replace(/^(\s*(?:\d+[.、]\s*)?(?:检查步骤预期：)?(?:已到达录制页面|网址包含)「)([^」]+)」$/gm,
            (_, prefix, url) => prefix + map(url) + '」')
        .replace(/^(\s*(?:\d+[.、]\s*)?切换到浏览器标签页 \d+（)([^）]+)）$/gm, (_, prefix, url) => prefix + map(url, true) + '）');
}

export function mapRecordedRow(row, map) {
    if (!/^REC-\d+$/.test(row.id)) return row;
    let data = row.data;
    if (data) {
        try {
            const parsed = JSON.parse(data);
            const before = JSON.stringify(parsed);
            const scene = parsed.recordedScene;
            for (const item of [parsed.recordedEntry, scene, scene?.destination, scene?.menuEntry,
                ...(Array.isArray(parsed.recordedPasswordFormOpeners) ? parsed.recordedPasswordFormOpeners : [])]) {
                if (!item || typeof item !== 'object') continue;
                for (const key of ['url', 'from', 'fromUrl']) if (item[key]) item[key] = map(item[key]);
            }
            if (Array.isArray(scene?.menuEntry?.steps))
                scene.menuEntry.steps = scene.menuEntry.steps.map(step => instruction(step, map));
            if (JSON.stringify(parsed) !== before) data = JSON.stringify(parsed, null, 2);
        } catch { /* Plain test data can use the key/value syntax. */ }
    }
    return { ...row, url: map(row.url), data, steps: instruction(row.steps, map),
        expected: instruction(row.expected, map),
        ...(row.clickSteps && { clickSteps: row.clickSteps.map(click => ({ ...click,
            step: instruction(click.step, map),
            requests: click.requests.map(req => ({ ...req, endpoint: map(req.endpoint) })),
        })) }),
    };
}
