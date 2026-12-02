import { createHash } from 'node:crypto';
import { describe, expectation, lines } from './language.mjs';

const checkpointPrefix = '检查步骤预期：';
const passwordSources = new Set(['rule', 'model', 'user']);
const staticLabel = (value) =>
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !/[\r\n「」]/.test(value) &&
    !value.includes('${');

function recordedUrl(value, origin) {
    if (typeof value !== 'string' || !URL.canParse(value)) return null;
    const url = new URL(value);
    if (
        !['https:', 'http:'].includes(url.protocol) ||
        url.origin !== origin ||
        url.username ||
        url.password ||
        url.href.includes('${')
    )
        return null;
    // Keep hash-routed applications usable. A token fragment or credential-bearing query
    // is not portable recording evidence and must never be copied to a scenario.
    if (url.hash && !/^#!?\//.test(url.hash) && !/^#[\w-]+$/.test(url.hash)) return null;
    const fragmentParams = new URLSearchParams(url.hash.split('?')[1] || '');
    for (const key of [...url.searchParams.keys(), ...fragmentParams.keys()]) {
        if (
            /token|secret|passw|auth|credential|session|signature|ticket|code|user|account|email/i.test(
                key,
            )
        )
            return null;
    }
    return url.href;
}

function recordedSlot(text, number, metadata) {
    const { purpose, position, count, verb } = describe(text);
    if (
        verb !== 'manualPassword' ||
        !metadata ||
        !passwordSources.has(metadata.source) ||
        metadata.step !== number ||
        metadata.purpose !== purpose ||
        metadata.position !== position ||
        metadata.count !== count ||
        !Number.isSafeInteger(position) ||
        !Number.isSafeInteger(count) ||
        position < 1 ||
        position > count ||
        count > 16
    )
        return null;
    return {
        step: number,
        role: purpose,
        binding: purpose === 'current' ? 'currentPassword' : 'newPassword',
        position,
        count,
    };
}

function recordedInput(text, step) {
    const input = text.match(/^在(弹窗的)?「([^」]+)」输入框中输入「([^」]+)」$/u);
    if (!input || !staticLabel(input[2])) return null;
    return {
        field: { step, role: 'textbox', name: input[2], scope: input[1] ? 'dialog' : 'page' },
        literal: input[3],
    };
}

function recordedSubmit(text, step, clicks, origin) {
    const button = text.match(/^(在弹窗中)?点击(?:「([^」]+)」按钮|标签为「([^」]+)」的按钮)$/u);
    if (!button) return null;
    const name = button[2] || button[3];
    if (!staticLabel(name)) return null;
    const matches = clicks.filter((click) => click?.index === step);
    if (
        matches.length > 1 ||
        (matches.length && (matches[0].step !== text || !Array.isArray(matches[0].requests)))
    )
        return null;
    const requests = [];
    for (const request of matches[0]?.requests ?? []) {
        const endpoint = recordedUrl(request?.endpoint, origin);
        if (!endpoint && !['GET', 'HEAD', 'OPTIONS'].includes(request?.method)) return null;
        if (
            endpoint &&
            /^[A-Z]+$/.test(request.method) &&
            request.outcome === '完成' &&
            Number.isInteger(request.status) &&
            request.status >= 200 &&
            request.status < 300
        )
            requests.push({ method: request.method, endpoint, status: request.status });
    }
    return { step, role: 'button', name, scope: button[1] ? 'dialog' : 'page', requests };
}

function readFormOpeners(steps, start, evidence, clicks, origin, entryUrl) {
    if (!Array.isArray(evidence)) return null;
    const openers = [];
    let pageUrl = entryUrl;
    const roles = { 按钮: 'button', 链接: 'link', 标签页: 'tab', 菜单项: 'menuitem' };
    for (const [i, observed] of evidence.entries()) {
        const step = start + i + 1;
        const text = steps[step - 1] || '';
        const control = text.match(/^点击「([^」]+)」(按钮|链接|标签页|菜单项)$/);
        if (
            !control ||
            !staticLabel(control[1]) ||
            observed?.step !== step ||
            recordedUrl(observed.fromUrl, origin) !== pageUrl
        )
            return null;
        const records = clicks.filter((c) => c?.index === step);
        if (
            records.length > 1 ||
            records.some(
                (c) =>
                    c.step !== text ||
                    !Array.isArray(c.requests) ||
                    c.requests.some((r) => !['GET', 'HEAD', 'OPTIONS'].includes(r?.method)),
            )
        )
            return null;
        const url = recordedUrl(observed.url, origin);
        const descriptor = {
            step,
            role: roles[control[2]],
            name: control[1],
            scope: 'page',
            fromUrl: pageUrl,
        };
        if (observed.kind === 'navigation' && url && url !== pageUrl) {
            openers.push({ ...descriptor, kind: 'navigation', url });
            pageUrl = url;
        } else if (
            observed.kind === 'dialog' &&
            url === pageUrl &&
            staticLabel(observed.dialog) &&
            i === evidence.length - 1
        ) {
            openers.push({ ...descriptor, kind: 'dialog', url, dialog: observed.dialog });
        } else return null;
    }
    return openers;
}

function successChecks(checks, origin, recordedPages) {
    const success = [];
    for (const text of checks) {
        const spec = expectation(text);
        if (['health', 'business-expectation', 'recorded-checkpoints'].includes(spec.kind))
            continue;
        if (spec.kind === 'navigation-url') {
            const target = recordedUrl(spec.target, origin);
            if (
                !target ||
                (recordedPages.length &&
                    !recordedPages.some((url) => recordedUrl(url, origin) === target))
            )
                return null;
            success.push({ kind: 'navigation-url', target });
        } else if (['visible', 'controlVisible'].includes(spec.kind) && staticLabel(spec.target)) {
            success.push({
                kind: 'visible',
                target: spec.target,
                scope: spec.scope === '弹窗' ? 'dialog' : 'page',
                ...(spec.role && { role: spec.role }),
            });
        } else return null;
    }
    return success;
}

// This describes recorded fields and evidence only; it does not authorize or execute a change.
export function compilePasswordChangeScenario(row, { origin: site, recordedPages = [] } = {}) {
    if (
        !row ||
        row.import_error ||
        !/^REC-\d+$/.test(row.id) ||
        !URL.canParse(site) ||
        !Array.isArray(recordedPages)
    )
        return null;
    const origin = new URL(site).origin;
    let data;
    try {
        data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
    } catch {
        return null;
    }
    if (!Array.isArray(data?.recordedPasswordFields) || data.recordedPasswordFields.length < 2)
        return null;
    const metadata = new Map(data.recordedPasswordFields.map((field) => [field?.step, field]));
    if (metadata.size !== data.recordedPasswordFields.length) return null;
    const steps = lines(row.steps);
    const navigation = steps[0]?.startsWith('打开网址 ') ? steps[0].slice('打开网址 '.length) : '';
    const entries = [data.recordedEntry?.url, data.recordedScene?.url, navigation, row.url].filter(
        Boolean,
    );
    const entryUrl = recordedUrl(entries[0], origin);
    if (!entryUrl || entries.some((url) => recordedUrl(url, origin) !== entryUrl)) return null;
    const clicks = row.clickSteps ?? [];
    if (!Array.isArray(clicks)) return null;
    const start = navigation ? 1 : 0;
    const openers = readFormOpeners(
        steps,
        start,
        data.recordedPasswordFormOpeners ?? [],
        clicks,
        origin,
        entryUrl,
    );
    if (!openers) return null;
    const checks = lines(row.expected);
    while (steps.at(-1)?.startsWith(checkpointPrefix))
        checks.unshift(steps.pop().slice(checkpointPrefix.length));
    const success = successChecks(checks, origin, recordedPages);
    if (!success) return null;
    const landings = new Set(
        success.filter((check) => check.kind === 'navigation-url').map((check) => check.target),
    );
    if (landings.size > 1) return null;
    const groups = [];
    let group = { fields: [], account: null };
    let loginLiteral;
    let slots = 0;
    for (let i = start + openers.length; i < steps.length; i++) {
        const number = i + 1;
        const text = steps[i];
        const field = recordedSlot(text, number, metadata.get(number));
        if (field) {
            slots++;
            group.fields.push(field);
            continue;
        }
        const input = recordedInput(text, number);
        if (input) {
            if (group.account || groups.length) return null;
            group.account = input.field;
            loginLiteral = input.literal;
            continue;
        }
        const submit = recordedSubmit(text, number, clicks, origin);
        if (!submit || !group.fields.length || groups.length >= 2) return null;
        groups.push({ ...group, submit });
        group = { fields: [], account: null };
    }
    if (
        group.account ||
        group.fields.length ||
        !groups.length ||
        slots !== metadata.size ||
        clicks.some(
            (click) =>
                !groups.some((g) => g.submit.step === click?.index) &&
                !openers.some((opener) => opener.step === click?.index),
        )
    )
        return null;
    const last = groups.at(-1);
    const { fields } = last;
    const roles = new Set(fields.map((f) => f.role));
    if (
        last.account ||
        (openers.at(-1)?.kind === 'dialog' && last.submit.scope !== 'dialog') ||
        !roles.has('new') ||
        !roles.has('confirm') ||
        roles.size !== fields.length ||
        fields.some((f) => f.count !== fields.length) ||
        new Set(fields.map((f) => f.position)).size !== fields.length ||
        fields.find((f) => f.role === 'new').step >= fields.find((f) => f.role === 'confirm').step
    )
        return null;
    let login = null;
    if (groups.length === 2) {
        const first = groups[0];
        const [field] = first.fields;
        if (
            openers.length ||
            !first.account ||
            first.fields.length !== 1 ||
            field.count !== 1 ||
            field.role !== 'current'
        )
            return null;
        login = { account: first.account, field, submit: first.submit };
    }
    const descriptor = {
        kind: login ? 'first-login' : 'change-password',
        entryUrl,
        openers,
        landingUrl: [...landings][0] ?? null,
        login,
        change: { fields, submit: last.submit },
        success,
    };
    // A recording may have embedded the previous login value in landing text or a route.
    const identity = loginLiteral?.startsWith('${')
        ? data[loginLiteral.slice(2, -1)]
        : loginLiteral;
    for (const literal of [identity, data.recordedScene?.account]) {
        if (typeof literal !== 'string' || !literal) continue;
        const locators = [
            entryUrl,
            ...openers.flatMap((opener) => [
                opener.fromUrl,
                opener.url,
                opener.dialog,
                opener.name,
            ]),
            ...success.map((check) => check.target),
            ...groups.flatMap((g) => [
                g.account?.name,
                g.submit.name,
                ...g.submit.requests.map((r) => r.endpoint),
            ]),
        ].filter(Boolean);
        if (
            locators.some(
                (value) =>
                    value === literal ||
                    (literal.length > 2 &&
                        (value.includes(literal) || value.includes(encodeURIComponent(literal)))),
            )
        )
            return null;
    }
    return descriptor;
}

export function passwordScenarioFingerprint(scenario) {
    return createHash('sha256').update(JSON.stringify(scenario)).digest('hex');
}
