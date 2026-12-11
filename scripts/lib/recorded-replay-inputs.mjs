import { createHash } from 'node:crypto';
import { recordedLoginCase } from './login-form.mjs';
import { describe, lines, parseData } from './language.mjs';
import { variableRecordedTextSteps } from './recording-cases.mjs';

const privateField =
    /密码|口令|验证码|密钥|令牌|password|passcode|secret|token|credential|otp|one.time|api.?key/i;
const identityField = /账号|帳號|账户|用户名|username|login.?account/i;

// Work from the recorded instruction, before variables expand. Only the value of a
// known form control is editable. Never interpret operator input as another step.
function fieldsFor(row, options) {
    if (row.import_error || !/^REC-\d+$/.test(row.id)) return [];
    const steps = lines(row.steps);
    let data;
    try {
        data = parseData(row.data);
    } catch {
        return [];
    }
    if (steps.some(step => describe(step).verb === 'manualPassword')) {
        const entry = row.url || data.recordedEntry?.url || data.recordedScene?.url || steps[0]?.match(/^打开网址 (.+)$/)?.[1];
        // Field discovery also runs without a selected project. Its base is used only for parsing.
        const login = recordedLoginCase(row, entry?.startsWith('/') ? 'https://recording.invalid' : entry);
        if (!login) return [];
        const index = steps.findIndex(step => describe(step).verb === 'fill');
        return [{ index, label: login.accountField, kind: 'account', mode: 'recorded', hint: login.account, step: steps[index] }];
    }
    if (data.recordedScene?.kind === 'login') return [];
    const expected = lines(row.expected);
    const randomText = variableRecordedTextSteps(row, data, steps, steps, expected);
    const fields = [];
    const params = new Set();
    for (const [index, step] of steps.entries()) {
        const spec = describe(step);
        const text = /^在(?:弹窗的)?「[^」]+」(?:输入框中输入|字段中输入数值)「[^」]*」$/.test(
            step,
        );
        const dropdown =
            /下拉框中(?:点击「[^」]+」选项|选择「[^」]+」|随机选择，无法随机时使用录制值「[^」]+」)$/.test(
                step,
            );
        if (!text && !dropdown && !spec.range) continue;
        const label = spec.field || spec.target;
        if (!label || privateField.test(label)) continue;
        if (identityField.test(label) && data.recordedScene?.kind !== 'create') continue;
        const literal = step.match(/「([^」]*)」(?:选项)?$/)?.[1] ?? '';
        const param = /^\$\{([^}]+)\}$/.exec(literal)?.[1];
        if (
            literal.includes('${') &&
            (!param || privateField.test(param) || (identityField.test(param) && data.recordedScene?.kind !== 'create') || ['runId', 'runKey'].includes(param))
        )
            continue;
        if (
            param &&
            (params.has(param) ||
                Object.hasOwn(Object.prototype, param) ||
                (Object.hasOwn(data, param) && typeof data[param] === 'object'))
        )
            continue;
        if (param) params.add(param);
        const referenced =
            !param &&
            literal &&
            [...expected, ...lines(row.preconditions), ...steps.slice(index + 1)].some(
                (other) =>
                    other.includes('「' + literal + '」') &&
                    !['fill', 'select'].includes(describe(other).verb) &&
                    describe(other).recordedRole !== 'fieldOption',
            );
        const random =
            spec.range ||
            (dropdown
                ? spec.recordedFallback !== undefined && options.randomDropdown !== false
                : options.randomText === true && randomText.has(step));
        const mode = referenced ? 'linked' : param ? 'parameter' : random ? 'random' : 'recorded';
        fields.push({
            index,
            label,
            param,
            kind: dropdown
                ? 'option'
                : spec.range || spec.locator === 'formNumber'
                  ? 'number'
                  : 'text',
            mode,
            hint: spec.range ? spec.range.join(' ～ ') : param ? param : literal,
            ...(mode === 'parameter' && ['number', 'string'].includes(typeof data[param]) && { defaultValue: String(data[param]) }),
            step,
        });
    }
    return fields;
}

export function recordedReplayInputs(row, options = {}) {
    const fields = fieldsFor(row, options);
    if (!fields.length) return null;
    const fingerprint = createHash('sha256')
        .update(
            JSON.stringify([row.key, row.id, row.steps, row.data, row.expected, row.preconditions]),
        )
        .digest('hex');
    return {
        key: row.key,
        title: row.title,
        fingerprint,
        fields: fields.map(({ step, param, ...field }) => field),
    };
}

export function applyReplayInputs(rows, selections) {
    if (!selections?.length) return rows;
    if (
        !Array.isArray(selections) ||
        new Set(selections.map((s) => s.key)).size !== selections.length
    )
        throw Error('回放字段选择无效。');
    const result = [...rows];
    for (const { key, fingerprint, values } of selections) {
        const index = rows.findIndex((row) => row.key === key);
        const row = rows[index];
        if (!row || recordedReplayInputs(row)?.fingerprint !== fingerprint)
            throw Error('录制字段已变化，请重新打开回放。');
        const fields = fieldsFor(row, {});
        const originalSteps = lines(row.steps);
        const steps = [...originalSteps];
        const data = parseData(row.data);
        const overrides = {};
        for (const [position, value] of Object.entries(values)) {
            const field = fields.find((f) => String(f.index) === position);
            if (
                !field ||
                field.mode === 'linked' ||
                typeof value !== 'string' ||
                !value.trim() ||
                /[\r\n「」“”『』"]/.test(value) ||
                value.includes('${') ||
                (field.kind === 'number' && !Number.isFinite(Number(value)))
            )
                throw Error('回放字段值无效，请核对输入。');
            if (field.kind === 'account' && data.recordedScene?.kind === 'login')
                data.recordedScene = { ...data.recordedScene, account: value };
            if (field.param) {
                Object.defineProperty(overrides, field.param, { value, enumerable: true });
                continue;
            }
            let name = '__falconField' + position;
            while (Object.hasOwn(data, name)) name += '_';
            const token = '${' + name + '}';
            data[name] = value;
            overrides[name] = value;
            const scope = field.step.startsWith('在弹窗的') ? '在弹窗的' : '在';
            if (field.kind === 'option') {
                steps[field.index] = field.step.includes('字段下拉框中')
                    ? scope + '「' + field.label + '」字段下拉框中点击「' + token + '」选项'
                    : scope + '「' + field.label + '」下拉框中选择「' + token + '」';
            } else if (field.kind === 'number') {
                steps[field.index] =
                    scope + '「' + field.label + '」字段中输入数值「' + token + '」';
            } else {
                steps[field.index] = scope + '「' + field.label + '」输入框中输入「' + token + '」';
            }
        }
        result[index] = {
            ...row,
            steps: steps.join('\n'),
            data: JSON.stringify({ ...data, ...overrides }),
            replayInputValues: overrides,
            clickSteps: row.clickSteps?.map((click) =>
                click.step === originalSteps[click.index - 1]
                    ? { ...click, step: steps[click.index - 1] }
                    : click,
            ),
        };
    }
    return result;
}
