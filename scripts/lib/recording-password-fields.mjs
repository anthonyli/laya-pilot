// Serialized into the page. Only these categorical signals cross the recorder binding.
export function passwordSignals(label) {
    const words = String(label || '')
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/[_-]/g, ' ');
    const signals = [];
    if (/\b(?:old|current)\b|旧密[码碼]|旧口令|舊密碼|当前密码|當前密碼|原密[码碼]/i.test(words))
        signals.push('current');
    if (/\bnew\b|新密[码碼]|新口令/i.test(words)) signals.push('new');
    if (/\bconfirm(?:ation)?\b|确认|確認/i.test(words)) signals.push('confirm');
    if (/\b(?:again|repeat|retype|reenter|re enter|retypepassword)\b|再次|重复|重複/i.test(words))
        signals.push('repeat');
    if (/\b(?:existing|previous|original)\b|原有|现有/i.test(words)) signals.push('existing');
    if (/\b(?:replacement|replace|chosen|create|choose)\b|替换|设定|設定/i.test(words))
        signals.push('replacement');
    if (/\blog\s?in\b|\bsign\s?in\b|登\s*[录錄]/i.test(words)) signals.push('login');
    if (/\b(?:update|modify|reset|change)\b|修改|重置|更改/i.test(words)) signals.push('change');
    return signals;
}

const signals = new Set([
    'current',
    'new',
    'confirm',
    'repeat',
    'existing',
    'replacement',
    'login',
    'change',
]);
const clean = (items) =>
    Array.isArray(items) ? [...new Set(items.filter((x) => signals.has(x)))] : [];
export function passwordForm(data) {
    if (
        !data ||
        !Array.isArray(data.fields) ||
        data.fields.length > 16 ||
        !Number.isInteger(data.position) ||
        data.position < 1 ||
        data.position > data.fields.length
    )
        return null;
    return {
        position: data.position,
        fields: data.fields.map(clean),
        form: clean(data.form),
        hasIdentity: data.hasIdentity === true,
    };
}

const criteria = {
    当前密码: '输入现有密码，核对原密码',
    新密码: '输入新选定的替换密码',
    确认新密码: '重新输入、重复输入、确认刚设置的新密码',
    无法判断: '无法判断字段的用途',
};
const purposes = { 当前密码: 'current', 新密码: 'new', 确认新密码: 'confirm' };
const cueText = {
    current: '当前密码',
    new: '新密码',
    confirm: '确认输入',
    repeat: '重复刚才输入的密码',
    existing: '现有密码',
    replacement: '用来替换原值的密码',
    login: '登录',
    change: '更改密码',
};

function decisionPrompt(form) {
    const describe = (hints) => hints.map((hint) => cueText[hint]).join('、');
    const hints = form.fields[form.position - 1];
    const previous = form.fields[form.position - 2] || [];
    // Restate only relations visible in the form. A position alone never supplies a purpose.
    if (form.form.includes('change')) {
        if (
            (hints.includes('repeat') || hints.includes('confirm')) &&
            (previous.includes('replacement') || previous.includes('new'))
        )
            return '再次输入上一次填写的新密码';
        if (
            hints.includes('replacement') &&
            form.fields.some((field) => field.includes('confirm') || field.includes('repeat'))
        )
            return '填写用来替换旧密码的新口令';
    }
    const current = describe(hints);
    const peers = form.fields.flatMap((field, i) =>
        i + 1 === form.position || !field.length ? [] : [describe(field)],
    );
    return [
        form.form.length ? '表单操作为' + describe(form.form) + '。' : '',
        peers.length ? '其他密码框的标记为「' + peers.join('」「') + '」。' : '',
        current ? '正在填写标记为「' + current + '」的密码框。' : '正在填写未标明用途的密码框。',
    ].join('');
}

export async function resolvePasswordField(form, decide) {
    const count = form.fields.length;
    const hints = form.fields[form.position - 1];
    const result = (purpose, source) => ({ position: form.position, count, purpose, source });
    const repeats = hints.includes('confirm') || hints.includes('repeat');
    if (hints.includes('current') && hints.includes('new')) return result('unknown', 'review');
    if (hints.includes('current')) return result('current', 'rule');
    if (hints.includes('new')) return result(repeats ? 'confirm' : 'new', 'rule');
    if (repeats && form.fields.some((peer, i) => i + 1 !== form.position && peer.includes('new')))
        return result('confirm', 'rule');
    if (
        count === 1 &&
        !hints.length &&
        form.hasIdentity &&
        form.form.includes('login') &&
        !form.form.includes('change')
    )
        return result('current', 'rule');
    if (!decide) return result('unknown', 'review');
    // Position helps identify the selected field, but cannot distinguish old/new from new/confirm.
    // Require a positive cue for every suggested role, independent of a model's confidence.
    const supported = new Set();
    if (hints.includes('existing')) supported.add('current');
    if (hints.includes('replacement')) supported.add('new');
    if (count > 1 && repeats) supported.add('confirm');
    const otherConfirms = form.fields.some(
        (f, i) =>
            i + 1 !== form.position &&
            (f.includes('confirm') || f.includes('repeat')) &&
            !f.includes('current'),
    );
    if (count === 2 && otherConfirms && form.form.includes('change') && !hints.length)
        supported.add('new');
    if (!supported.size) return result('unknown', 'review');
    try {
        const answer = await decide(decisionPrompt(form), criteria);
        const choice = answer?.choice;
        const purpose = purposes[choice];
        const probability = answer?.probabilities?.[choice];
        const others = Object.keys(criteria)
            .filter((key) => key !== choice)
            .map((key) => answer?.probabilities?.[key]);
        if (
            supported.has(purpose) &&
            typeof probability === 'number' &&
            probability <= 1 &&
            probability >= 0.68 &&
            others.every((value) => Number.isFinite(value) && value >= 0) &&
            probability - Math.max(...others) >= 0.18
        )
            return result(purpose, 'model');
    } catch {
        // Model unavailability must not prevent saving a recording or expose provider diagnostics.
    }
    return result('unknown', 'review');
}
