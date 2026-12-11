import { routeMapper, mapRecordedRow } from './recorded-routes.mjs';
import { endedAtLogin, recordedLoginCase } from './login-form.mjs';
import { describe, isAreaSwitch, lines, recordedReviewPrefix } from './language.mjs';
import { HEALTH_EXPECTATIONS } from './diagnostics.mjs';
import { createExpectation, saveConfirmationButton } from './recorded-create.mjs';
import { editorStep } from './recorded-editor.mjs';
import { compilePasswordChangeScenario } from './password-change-scenario.mjs';

const pendingExpectation = '业务结果待补充（录制时未设置预期）';
const optionalApiExpectation = '未观察到接口请求失败';
const writePrecondition = '本用例需要写入授权';
const actionRoles = {
    button: '按钮',
    textbox: '输入框',
    link: '链接',
    tab: '标签页',
    checkbox: '复选框',
    combobox: '下拉框',
    menuitem: '菜单项',
    option: '选项',
};
const unattendedKeys = new Set(['Enter', 'Escape', 'Tab', 'ArrowDown', 'ArrowUp']);
const writeControl =
    /保存|提交|确定|确认|应用|删除|移除|新增|添加|创建|编辑|修改|发布|启用|停用|审批|save|submit|confirm|apply|delete|remove|add|create|edit|update|publish|approve/i;
const commitControl =
    /^(?:保存|提交|确定|确认|完成|继续|删除|移除|save|submit|confirm|done|continue|delete|remove)(?:并关闭|删除|移除|编辑|修改)?$/i;
const searchControl = /^(?:查询|搜索|查找|筛选|检索|search|filter|find)$/i;
const resetControl = /^(?:重置|清除筛选|清空筛选|reset|clear filters)$/i;
const detailControl = /^(?:查看|详情|查看详情|预览|view|details|preview)$/i;
const closeControl = /^(?:关闭|取消|close|cancel)$/i;

function workbookText(value, allowEmpty = false) {
    return (
        typeof value === 'string' &&
        (allowEmpty || !!value.trim()) &&
        value.length <= 500 &&
        !/[\r\n「」“”『』"]/.test(value) &&
        !value.includes('${')
    );
}

function workbookUrl(value, origin) {
    try {
        const url = new URL(value);
        if (
            !['http:', 'https:'].includes(url.protocol) ||
            url.username ||
            url.password ||
            (origin && url.origin !== origin) ||
            !workbookText(url.href) ||
            /[;；]/.test(url.href)
        )
            return null;
        return url.href;
    } catch {
        return null;
    }
}

function list(snapshot) {
    const header = snapshot?.headers?.[0];
    if (
        snapshot?.tableCount !== 1 ||
        !snapshot.rowsComplete ||
        !workbookText(header) ||
        snapshot.headers.filter((name) => name === header).length !== 1
    )
        return null;
    const values = snapshot.rows.map((row) => row.cells?.[0]);
    if (!values.every((value) => workbookText(value))) return null;
    return { header, values, headers: snapshot.headers, rows: snapshot.rows };
}

function listChange(action) {
    const before = list(action.before);
    const after = list(action.after);
    if (!before || !after || before.header !== after.header) return null;
    return {
        before,
        after,
        added: after.values.filter((value) => !before.values.includes(value)),
        removed: before.values.filter((value) => !after.values.includes(value)),
    };
}

function recordExpectation(header, value, mode = 'present') {
    const verb = mode === 'absent' ? '不存在值为' : '存在值为';
    return `列表中「${header}」列${verb}「${value}」的${mode === 'unique' ? '唯一' : ''}记录`;
}

function fieldExpectation(header, key, field, value) {
    return `列表中「${header}」列值为「${key}」的唯一记录中「${field}」列值为「${value}」`;
}

function manualExpectation(action, replacements) {
    const { name, role } = action.target ?? {};
    if (!workbookText(name)) return null;
    if (action.assertion === 'visible') {
        const value = action.target.parameter
            ? '${' + action.target.parameter + '}'
            : (replacements?.get(name) ?? name);
        const scope = action.target.scope === '弹窗' ? '弹窗' : '页面';
        return `${scope}显示「${value}」${role === 'button' ? '按钮' : ''}`;
    }
    if (action.assertion === 'value' && role === 'textbox' && workbookText(action.value, true)) {
        const value = action.parameter
            ? '${' + action.parameter + '}'
            : (replacements?.get(action.value) ?? action.value);
        return value ? `「${name}」输入框的值为「${value}」` : `「${name}」输入框为空`;
    }
    return null;
}

const passwordPurposes = { current: '当前密码', new: '新密码', confirm: '确认密码' };

export function recordedPasswordStep(action) {
    const field = action.passwordField;
    if (
        !field ||
        !['rule', 'model', 'user'].includes(field.source) ||
        !Object.hasOwn(passwordPurposes, field.purpose) ||
        !Number.isSafeInteger(field.position) ||
        !Number.isSafeInteger(field.count) ||
        field.position < 1 ||
        field.position > field.count
    )
        return null;
    return `在当前表单的第 ${field.position} 个密码框中手动输入${passwordPurposes[field.purpose]}（共 ${field.count} 个密码框）`;
}

function passwordFieldEntry(step, { position, count, purpose, source }) {
    return { step, position, count, purpose, source };
}

function actionStep(action, row, values, replacements) {
    const passwordStep = recordedPasswordStep(action);
    if (passwordStep) return [passwordStep];
    const field = action.target;
    if (
        action.kind === 'click' &&
        ['removeTag', 'pickDate', 'closeSelect'].includes(field?.locator) &&
        workbookText(field.name) &&
        !field.row &&
        !field.rowAmbiguous
    ) {
        const where = field.scope === '弹窗' ? '弹窗的' : '';
        if (field.locator === 'closeSelect') return [`收起${where}「${field.name}」下拉框`];
        if (workbookText(action.value))
            return [
                `在${where}「${field.name}」${field.locator === 'pickDate' ? '选择日期' : '移除已选项'}「${action.value}」`,
            ];
        return null;
    }
    if (action.kind === 'editor') return [editorStep(action.operation)];
    if (action.kind === 'click' && action.target?.locator === 'createdRowIcon')
        return [`点击本轮刚新增记录的「${action.target.name}」操作图标`];
    const { name, role } = action.target ?? {};
    if (action.kind === 'switchTab')
        return [`切换到浏览器标签页 ${action.number}（${action.origin}）`];
    if (action.kind === 'goto') return workbookUrl(action.url) ? [`打开网址 ${action.url}`] : null;
    if (action.kind === 'assert') {
        const expected = manualExpectation(action, replacements);
        return expected ? [`检查步骤预期：${expected}`] : null;
    }
    if (action.kind === 'press') {
        if (!unattendedKeys.has(action.key)) return null;
        if (!action.target) return [`按下 ${action.key}`];
        if (
            !workbookText(name) ||
            action.target.rowAmbiguous ||
            action.target.row ||
            action.target.scope
        )
            return null;
        const label =
            { label: '标签', placeholder: '占位符', text: '文本' }[action.target.locator] ??
            `角色 ${role} 名称`;
        return [`按下 ${action.key}（${label}精确匹配「${name}」）`];
    }
    if (
        action.kind === 'click' &&
        action.target?.locator === 'selectOption' &&
        action.target.anyOption
    ) {
        const field = action.target.field;
        if (
            !workbookText(field?.name) ||
            field.row ||
            field.rowAmbiguous ||
            action.target.rowAmbiguous
        )
            return null;
        const scope = field.scope === '弹窗' ? '在弹窗的' : '在';
        return [`${scope}「${field.name}」字段下拉框中选择任一可用选项`];
    }
    if (!workbookText(name) || action.target.rowAmbiguous) return null;
    const steps = [];
    if (
        action.target.row &&
        (action.kind === 'click' || action.target.locator === 'selectSearch')
    ) {
        const header = action.target.rowHeader ?? list(action.before)?.header;
        if (!workbookText(header) || !workbookText(action.target.row)) return null;
        const matchesFixture = row?.header === header && row?.original === action.target.row;
        if (row && !matchesFixture && writeControl.test(name)) return null;
        const key = matchesFixture
            ? row.fixture
            : action.target.rowParameter
              ? '${' + action.target.rowParameter + '}'
              : action.target.row;
        steps.push(`在「${header}」列中定位值为「${key}」的唯一记录`);
    }
    if (action.kind === 'fill' && workbookText(action.value, true)) {
        const value = action.parameter
            ? '${' + action.parameter + '}'
            : typeof values?.get(action) === 'string'
              ? values.get(action)
              : action.value;
        const scope = action.target.scope === '弹窗' ? '弹窗的' : '';
        if (action.target.locator === 'selectSearch') {
            return [
                ...steps,
                value
                    ? `在${scope}「${name}」下拉框中搜索「${value}」`
                    : `清空${scope}「${name}」下拉框的搜索内容`,
            ];
        }
        if (action.target.locator === 'formNumber')
            return [`在${scope}「${name}」字段中输入数值「${value}」`];
        return [
            value
                ? `在${scope}「${name}」输入框中输入「${value}」`
                : `清空${scope}「${name}」输入框`,
        ];
    }
    if (action.kind === 'select' && workbookText(action.value) && action.randomOption)
        return [`在「${name}」下拉框中随机选择，无法随机时使用录制值「${action.value}」`];
    if (action.kind === 'select' && workbookText(action.value))
        return [`在「${name}」下拉框中选择「${action.value}」`];
    if (action.kind === 'check' || action.kind === 'uncheck')
        return [`${action.kind === 'check' ? '勾选' : '取消勾选'}「${name}」复选框`];
    if (action.kind !== 'click') return null;
    if (action.target.locator === 'rowControl') {
        const { key, value, by } = action.target.rowControl;
        if (!workbookText(value)) return null;
        const identity = key === 'cell' ? '含单元格' : `行标识 ${key} 为`;
        const label = { text: '文本', 'aria-label': '标签', title: '标题' }[by];
        return [`在${identity}「${value}」的记录中点击${label}为「${name}」的控件`];
    }
    if (action.target.locator === 'graphicMenu') return [`点击以${name}显示的下拉菜单按钮`];
    if (action.target.locator === 'popupItem') return [`在展开的菜单中点击「${name}」`];
    if (action.target.locator === 'customText') return [`点击文本为「${name}」的自定义控件`];
    if (action.target.locator === 'labelledButton')
        return [
            ...steps,
            `${action.target.scope === '弹窗' ? '在弹窗中' : ''}点击标签为「${name}」的按钮`,
        ];
    if (action.target.locator === 'cardTitle') return [`在弹窗中点击标题为「${name}」的卡片`];
    if (action.target.locator === 'namedNavIcon') {
        const hint = action.target.iconClass ? `（图标「${action.target.iconClass}」）` : '';
        return [`展开「${name}」导航菜单${hint}`];
    }
    if (action.target.locator === 'navIcon')
        return workbookText(action.target.childLink)
            ? [`展开导航图标「${name}」以显示「${action.target.childLink}」链接`]
            : null;
    if (isAreaSwitch(action.target)) return [`切换到「${name}」区域`];
    if (action.target.locator === 'fieldSelect') {
        const scope = action.target.scope === '弹窗' ? '在弹窗中' : '';
        return [...steps, `${scope}点击「${name}」字段的下拉框`];
    }
    if (
        action.target.locator === 'selectOption' &&
        workbookText(action.target.field?.name) &&
        !action.target.field.row
    ) {
        const scope = action.target.field.scope === '弹窗' ? '在弹窗的' : '在';
        if (action.randomOption)
            return [
                ...steps,
                `${scope}「${action.target.field.name}」字段下拉框中随机选择，无法随机时使用录制值「${name}」`,
            ];
        return [...steps, `${scope}「${action.target.field.name}」字段下拉框中点击「${name}」选项`];
    }
    const scope = action.target.scope === '弹窗' && role === 'button' ? '在弹窗中' : '';
    if (action.target.locator === 'namedIcon') return [...steps, `${scope}点击操作图标「${name}」`];
    return [...steps, `${scope}点击「${name}」${actionRoles[role] ?? ''}`];
}

function actionSteps(actions, row, values, replacements) {
    const result = [];
    for (const action of actions) {
        const steps = actionStep(action, row, values, replacements);
        if (!steps) return null;
        result.push(...steps);
    }
    return result;
}

function writeKind(name) {
    if (/^(?:新增|添加|创建|新建|add\b|create\b|new\b)/i.test(name)) return 'create';
    if (/^(?:编辑|修改|改名|edit\b|rename\b|update\b)/i.test(name)) return 'edit';
    if (/^(?:删除|移除|delete\b|remove\b)/i.test(name)) return 'delete';
    return null;
}

function identityFills(actions, name) {
    const last = actions.findLast((action) => action.kind === 'fill' && action.value === name);
    if (!last || (last.target.inputType && last.target.inputType !== 'text') || last.target.pattern)
        return null;
    const fills = actions.filter(
        (action) =>
            action.kind === 'fill' &&
            action.target.name === last.target.name &&
            action.value === name,
    );
    const fixtureLength = name.length + '-rec-999-fixture-2000-01-01T00-00-00-000Z'.length;
    if (fills.some(({ target }) => target.maxLength > 0 && target.maxLength < fixtureLength))
        return null;
    return fills;
}

function fixtureName(name, id, variant = '') {
    return `${name}-${id.toLowerCase()}${variant}-\${runId}`;
}

function fixtureValues(fills, value) {
    return new Map(fills.map((action) => [action, value]));
}

function renderCreate(recorded, value) {
    const replacements = new Map([[recorded.newValue, value]]);
    const steps = actionSteps(
        recorded.flow,
        null,
        fixtureValues(recorded.fills, value),
        replacements,
    );
    return { steps, replacements };
}

function renderChange(recorded, before, after) {
    const { kind, header, flow, oldValue, newValue, fills, fields } = recorded;
    const replacements = new Map([[oldValue, before]]);
    if (newValue) replacements.set(newValue, after);
    const body = actionSteps(
        flow,
        { header, original: oldValue, fixture: before },
        fixtureValues(fills, after),
        replacements,
    );
    if (!body) return null;
    const previous = fields.map((field) =>
        fieldExpectation(header, before, field.header, field.previous),
    );
    const checks = fields.map((field) =>
        fieldExpectation(header, before, field.header, field.value),
    );
    if (kind === 'delete' || newValue) checks.push(recordExpectation(header, before, 'absent'));
    if (newValue) checks.push(recordExpectation(header, after, 'unique'));
    return {
        steps: body,
        previous,
        checks,
        replacements,
    };
}

function inlineExpectation(check) {
    return `检查步骤预期：${check}`;
}

function prepareFixture(recipe, id) {
    const { create, edits } = recipe;
    let value = fixtureName(create.newValue, id, '-fixture');
    const initial = renderCreate(create, value);
    if (!initial.steps) return null;
    const steps = [
        ...initial.steps,
        inlineExpectation(recordExpectation(create.header, value, 'unique')),
    ];
    const actions = [...create.flow];
    // Each observed edit belongs to the same recorded row. Replay it only on
    // this case's new row and follow its new key after a rename.
    for (const [index, edit] of edits.entries()) {
        const after = edit.newValue ? fixtureName(edit.newValue, id, `-prep${index + 1}`) : value;
        const change = renderChange(edit, value, after);
        if (!change) return null;
        steps.push(...change.steps, ...change.checks.map(inlineExpectation));
        actions.push(...edit.flow);
        value = after;
    }
    return { steps, actions, value };
}

function updatedFields(before, after, row, actions) {
    const beforeCells = before.rows.find(({ cells }) => cells[0] === row)?.cells;
    const afterCells = after.rows.find(({ cells }) => cells[0] === row)?.cells;
    if (
        !beforeCells ||
        !afterCells ||
        after.values.filter((value) => value === row).length !== 1 ||
        before.headers.length !== after.headers.length ||
        !before.headers.every((header, index) => header === after.headers[index])
    )
        return [];
    return after.headers.flatMap((header, index) => {
        const value = afterCells[index];
        const previous = beforeCells[index];
        if (
            index === 0 ||
            !workbookText(header) ||
            !workbookText(value, true) ||
            !workbookText(previous, true) ||
            previous === value ||
            after.headers.filter((item) => item === header).length !== 1 ||
            !actions.some(
                (action) => ['fill', 'select'].includes(action.kind) && action.value === value,
            )
        )
            return [];
        return [{ header, previous, value }];
    });
}

function mutationEvidence(intent, actions, action) {
    const { kind, opener } = intent;
    const change = listChange(action);
    if (!change || action.before.url !== action.after.url) return null;
    const { before, after, added, removed } = change;
    if (opener.target.rowAmbiguous) return null;
    const row = opener.target.row;
    if (kind !== 'create' && (!row || before.values.filter((value) => value === row).length !== 1))
        return null;
    if (kind === 'edit' && !added.length && !removed.length) {
        const fields = updatedFields(before, after, row, actions);
        return fields.length ? { header: after.header, oldValue: row, fills: [], fields } : null;
    }
    if (kind !== 'create' && row !== removed[0]) return null;
    if (kind === 'create' && (added.length !== 1 || removed.length)) return null;
    if (kind === 'edit' && (added.length !== 1 || removed.length !== 1)) return null;
    if (kind === 'delete' && (removed.length !== 1 || added.length)) return null;
    const oldValue = removed[0];
    const newValue = added[0];
    if (newValue && after.values.filter((value) => value === newValue).length !== 1) return null;
    const fills = newValue ? identityFills(actions, newValue) : [];
    if (newValue && !fills) return null;
    return { header: after.header, oldValue, newValue, fills, fields: [] };
}

function queryExpectations(actions, action) {
    const change = listChange(action);
    if (!change) return [];
    const { before, after, removed } = change;
    if (before.values.length && !after.values.length) return ['列表记录数为0'];
    const filter = actions.findLast(
        (entry) => ['fill', 'select'].includes(entry.kind) && workbookText(entry.value),
    );
    const columns = after.headers.flatMap((header, index) =>
        workbookText(header) &&
        filter?.target.name.endsWith(header) &&
        after.headers.filter((item) => item === header).length === 1
            ? [{ header, index }]
            : [],
    );
    if (
        columns.length === 1 &&
        after.rows.length &&
        before.rows.some(({ cells }) => cells[columns[0].index] !== filter.value) &&
        after.rows.every(({ cells }) => cells[columns[0].index] === filter.value)
    )
        return [`列表中「${columns[0].header}」列的全部记录值为「${filter.value}」`];
    // A surviving row alone does not show a filter ran. Use both sides of a
    // captured result only when a narrowed list visibly removed other records.
    if (after.values.length === 1 && removed.length && before.values.includes(after.values[0]))
        return [
            recordExpectation(after.header, after.values[0]),
            recordExpectation(after.header, removed[0], 'absent'),
        ];
    return [];
}

function caseHealth(actions) {
    const observedApi = actions.some((action) =>
        action.requests?.some((request) => ['fetch', 'xhr'].includes(request.kind)),
    );
    return [
        HEALTH_EXPECTATIONS.page,
        HEALTH_EXPECTATIONS.browser,
        observedApi ? HEALTH_EXPECTATIONS.api : optionalApiExpectation,
    ];
}

function searchTrigger(action) {
    return (
        (action?.kind === 'click' && searchControl.test(action.target?.name ?? '')) ||
        (action?.kind === 'press' && action.key === 'Enter')
    );
}

const titles = {
    search: '查询',
    reset: '重置查询条件',
    create: '新增',
    edit: '编辑',
    delete: '删除',
    detail: '查看详情',
    navigate: '打开模块',
    custom: '录制流程',
};
const mutationKinds = new Set(['create', 'edit', 'delete']);

function possibleWrite(action) {
    return (
        action.kind === 'click' &&
        !isAreaSwitch(action.target) &&
        writeControl.test(action.target?.name ?? '')
    );
}

function orderedSteps(actions) {
    return actions.flatMap((action) => {
        const steps = actionStep(action);
        if (steps) return steps;
        const target = workbookText(action.target?.name) ? `「${action.target.name}」` : '';
        return [recordedReviewPrefix + (action.reason || `${target}操作缺少可回放的目标或参数。`)];
    });
}

// Number unresolved actions in the same order used by the Excel runner.
export function recordingReadiness(cases) {
    const drafts = [];
    const blocked = new Set();
    for (const item of cases) {
        const steps = lines(item.steps).flatMap((text, index) =>
            text.startsWith(recordedReviewPrefix) ? [index + 1] : [],
        );
        const previous = sceneOf(item)?.previous;
        if (steps.length || blocked.has(previous)) {
            drafts.push({
                id: item.id,
                steps,
                ...(blocked.has(previous) && { dependsOn: previous }),
            });
            blocked.add(item.id);
        }
    }
    return { total: cases.length, ready: cases.length - drafts.length, drafts };
}

export function draftReason({ steps, dependsOn }) {
    return [
        steps.length ? `第 ${steps.join('、')} 步需要确认` : '',
        dependsOn ? `依赖草稿 ${dependsOn}` : '',
    ]
        .filter(Boolean)
        .join('，');
}

const sceneNames = {
    'password-change': '修改密码',
    login: '登录',
    navigate: '区域切换',
    create: '新增配置',
    edit: '编辑记录',
    delete: '删除记录',
    search: '查询',
    custom: '录制流程',
};

function recordedButtonName(step) {
    return (
        step.match(/^(?:在弹窗中)?点击「([^」]+)」按钮$/)?.[1] ||
        step.match(/^(?:在弹窗中)?点击标签为「([^」]+)」的按钮$/)?.[1]
    );
}

// A confirmation belongs to the form opened by the preceding business action.
export function recordedFormTitle(title, steps) {
    if (title !== titles.custom && !title?.endsWith(' · ' + titles.custom)) return title;
    const actions = steps.filter(
        (step) => !step.startsWith('打开网址 ') && !step.startsWith('检查步骤预期：'),
    );
    const confirm = recordedButtonName(actions.at(-1) || '');
    if (
        !confirm ||
        !saveConfirmationButton.test(confirm) ||
        !actions.at(-1).startsWith('在弹窗中') ||
        (title !== titles.custom && title !== confirm + ' · ' + titles.custom)
    )
        return title;
    const [open, ...fields] = actions.slice(0, -1).map((step) => describe(step));
    if (
        !open ||
        !['click', 'createdRowIcon'].includes(open.verb) ||
        open.scope ||
        !workbookText(open.target) ||
        !fields.length ||
        !fields.every((field) => field.scope === 'dialog') ||
        !fields.some((field) => ['fill', 'select', 'check', 'uncheck'].includes(field.verb))
    )
        return title;
    const action = /^online$/i.test(open.target) ? '上线' : open.target;
    return action + '表单';
}

function sceneTrigger(step) {
    if (
        step.startsWith('展开导航图标「') ||
        /^展开「.+」导航菜单(?:（图标「[^」]+」）)?$/.test(step)
    )
        return 'navigate';
    if (/^切换到「.+」区域$|^点击「.+」(?:链接|标签页|菜单项)$/.test(step)) return 'navigate';
    const button =
        recordedButtonName(step) || step.match(/^(?:在弹窗中)?点击操作图标「(.+)」$/)?.[1];
    if (!button) return null;
    if (/^(?:登\s*录|login|log in|sign in)$/i.test(button)) return 'login';
    if (searchControl.test(button)) return 'search';
    return writeKind(button);
}

function navigationSteps(steps) {
    const navigation = steps.filter((step) => !step.startsWith('检查步骤预期：'));
    if (
        !navigation.length ||
        navigation.some((step) => {
            if (step.startsWith('打开网址 ')) return false;
            if (sceneTrigger(step) !== 'navigate') return true;
            const control = step.match(/^点击「([^」]+)」(链接|菜单项)$/);
            return control && writeControl.test(control[1]);
        })
    )
        return null;
    return navigation;
}

function navigationDestination(steps, url, origin) {
    const navigation = navigationSteps(steps);
    if (!navigation) return null;
    const last = navigation.at(-1);
    if (!/^切换到「|^点击「.+」(?:标签页|菜单项|链接)$|^打开网址 /.test(last)) return null;
    const area = last.match(/^切换到「([^」]+)」区域$|^点击「([^」]+)」标签页$/);
    const target = workbookUrl(url || last.match(/^打开网址 (.+)$/)?.[1], origin);
    const destination = {};
    if (
        target &&
        ![...new URL(target).searchParams.keys()].some((key) =>
            /token|secret|password|auth|credential/i.test(key),
        )
    )
        destination.url = target;
    if (area) destination.area = area[1] || area[2];
    return destination.url || destination.area ? destination : null;
}

// Only replace the initial route into a module. Tab switches and later actions
// are still part of the recorded test, even when a later tab has its own URL.
function entryPrefix(steps) {
    if (!navigationSteps(steps) || steps.some((step) => step.startsWith('检查步骤预期：')))
        return [];
    const link = steps.findIndex((step) => /^点击「.+」(?:链接|菜单项)$/.test(step));
    if (link < 0 || steps.slice(0, link).some((step) => !/^打开网址 |^展开/.test(step))) return [];
    return steps.slice(0, link + 1);
}

function recordedEntryUrl(value, origin) {
    const target = workbookUrl(value, origin);
    if (!target) return null;
    const url = new URL(target);
    const keys = [
        ...url.searchParams.keys(),
        ...new URLSearchParams(
            url.hash.includes('?') ? url.hash.split('?').slice(1).join('?') : url.hash.slice(1),
        ).keys(),
    ];
    return keys.some((key) => /token|secret|passw|auth|credential|session|signature/i.test(key))
        ? null
        : target;
}

// Outcome evidence belongs to the assertion phase. Missing edit/delete fixtures
// and unidentified controls are action problems and must retain their review stops.
function outcomeReview(reason, kind) {
    return (
        reason === '未观察到能自动生成业务预期的结果。' ||
        reason === '无法确认本次查询的结果变化。' ||
        (kind === 'create' && reason === '未观察到唯一可验证的记录变化。')
    );
}

// Legacy split workbooks identify creation in the title instead of recordedScene.
export function variableRecordedTextSteps(c, data, templates, steps, expected) {
    const eligible = new Set();
    if (
        !/^REC-\d+$/.test(c.id) ||
        !(data.recordedScene?.kind === 'create' || /(?:^| · )新增$/.test(c.title))
    )
        return eligible;
    const literalFill = /^在(?:弹窗的)?「[^」]+」输入框中输入「[^」]+」$/;
    for (const [index, template] of templates.entries()) {
        if (!literalFill.test(template) || template.includes('${')) continue;
        const field = describe(template);
        if (
            !field.value ||
            /密码|验证码|令牌|搜索|查询|password|secret|token|otp|search|filter/i.test(field.target)
        )
            continue;
        const literal = '「' + field.value + '」';
        // Selecting an unrelated option of the same name does not bind the text field.
        const referencesValue = steps.slice(index + 1).some((step) => {
            if (!step.includes(literal)) return false;
            const next = describe(step);
            return (
                !['fill', 'select', 'removeTag'].includes(next.verb) &&
                next.recordedRole !== 'fieldOption'
            );
        });
        if (!referencesValue && !expected.some((line) => line.includes(literal)))
            eligible.add(steps[index]);
    }
    return eligible;
}

function replayLoginEntry(recordedUrl, site, exported) {
    if (!URL.canParse(site) || !URL.canParse(recordedUrl)) return null;
    const project = new URL(site);
    if (!['http:', 'https:'].includes(project.protocol)) return null;
    if (exported) return site;
    const entry = new URL(recordedUrl);
    if (entry.origin !== project.origin || !entry.searchParams.has('callbackUrl')) return null;
    // A local recording owns its login route and any tenant parameters. The
    // application chooses where to land after this login.
    entry.searchParams.delete('callbackUrl');
    return entry.href;
}

export function restoreRecordedCase(c, site, recordingSite) {
    if (!/^REC-\d+$/.test(c.id)) return c;
    if (URL.canParse(site)) c = mapRecordedRow(c, routeMapper(recordingSite || (c.falconExport && c.url), site));
    const steps = lines(c.steps);
    const firstUrl = steps[0]?.match(/^打开网址 (.+)$/)?.[1];
    const url =
        !c.url && firstUrl && URL.canParse(site)
            ? recordedEntryUrl(firstUrl, new URL(site).origin)
            : null;
    const title = recordedFormTitle(c.title, steps);
    const result = title !== c.title || url ? { ...c, title, ...(url && { url }) } : c;
    let data;
    try {
        data = JSON.parse(c.data || '{}');
    } catch {
        return result;
    }
    // The target project supplies the login entry. A callback captured at the
    // source site can send a successful login back to that site's business page.
    const recordedUrl = c.url || data?.recordedEntry?.url || data?.recordedScene?.url || firstUrl;
    const loginEntry = replayLoginEntry(recordedUrl, site, c.falconExport);
    if (loginEntry && loginEntry !== recordedUrl &&
        recordedLoginCase({ ...c, url: recordedUrl }, recordedUrl)) {
        const updated = { ...data };
        for (const key of ['recordedEntry', 'recordedScene']) {
            if (updated[key]?.url) updated[key] = { ...updated[key], url: loginEntry };
        }
        return {
            ...result,
            url: loginEntry,
            data: JSON.stringify(updated),
            ...(firstUrl === recordedUrl && {
                steps: [`打开网址 ${loginEntry}`, ...steps.slice(1)].join('\n'),
            }),
        };
    }
    const reason = data?.录制诊断;
    const create = /(?:^| · )新增$/.test(c.title);
    if (
        !outcomeReview(reason, create ? 'create' : '') ||
        !lines(c.expected).includes(pendingExpectation)
    )
        return result;
    const marker = steps.indexOf(recordedReviewPrefix + reason);
    if (marker >= 0) steps.splice(marker, 1);
    // Split exports predating recordedScene only preserved the creation diagnostic.
    const verified =
        create && steps.some((step) => sceneTrigger(step) === 'create')
            ? addCreateVerification(steps)
            : steps;
    const verifiesSave = verified.some((step) => step.endsWith('按钮并验证新增记录'));
    if (marker < 0 && !verifiesSave) return result;
    return {
        ...result,
        ...(verifiesSave && {
            expected: lines(c.expected)
                .map((check) => (check === pendingExpectation ? createExpectation : check))
                .join('\n'),
        }),
        steps: verified.map((step, i) => `${i + 1}. ${step}`).join('\n'),
        preconditions:
            create && !lines(c.preconditions).includes(writePrecondition)
                ? [c.preconditions, writePrecondition].filter(Boolean).join('\n')
                : c.preconditions,
        ...(marker >= 0 &&
            c.clickSteps && {
                clickSteps: c.clickSteps
                    .filter((s) => s.index !== marker + 1)
                    .map((s) => (s.index > marker + 1 ? { ...s, index: s.index - 1 } : s)),
            }),
    };
}

// Older split workbooks contain a page history but no recordedScene.previous.
// Only hand off a page reached by navigation, or the verified row explicitly
// needed by the next action. Other split cases keep their independent setup.
export function canReuseSplitRecordingPage(
    previous,
    current,
    liveUrl,
    recordedPages,
    site,
    createdRecord,
) {
    if (
        !previous?.stepsCompleted ||
        previous.status !== '通过' ||
        previous.sheet !== '测试用例' ||
        current.sheet !== previous.sheet ||
        !recordedPages?.includes(liveUrl) ||
        current.url !== liveUrl ||
        sceneOf(previous) ||
        sceneOf(current) ||
        !/^REC-\d+$/.test(previous.id) ||
        current.id !== `REC-${String(Number(previous.id.slice(4)) + 1).padStart(3, '0')}`
    )
        return false;
    const actions = (item) => {
        const steps = lines(item.steps);
        if (steps[0] === `打开网址 ${item.url}`) return steps.slice(1);
        try {
            if (JSON.parse(item.data || '{}').recordedEntry?.url === item.url) return steps;
        } catch {}
        return [];
    };
    const steps = actions(current);
    if (!steps.length || recordedEntryUrl(liveUrl, new URL(site).origin) !== liveUrl) return false;
    if (describe(steps[0]).verb === 'createdRowIcon')
        return Boolean(
            createdRecord?.key &&
            createdRecord.url === liveUrl &&
            previous.assertions.some(
                (check) => check.kind === 'recorded-create' && check.status === '通过',
            ),
        );
    const priorSteps = actions(previous);
    return (
        previous.url !== liveUrl &&
        priorSteps.length > 0 &&
        !!navigationSteps(priorSteps) &&
        sceneTrigger(priorSteps.at(-1)) === 'navigate' &&
        previous.actions.at(-1)?.url === liveUrl &&
        previous.assertions.some(
            (check) =>
                check.status === '通过' && ['url', 'selected', 'visible'].includes(check.kind),
        )
    );
}

export function recordedBusinessEntry(c, following, site) {
    const scene = sceneOf(c),
        next = following && sceneOf(following);
    if (
        scene?.kind !== 'navigate' ||
        !next ||
        !['create', 'edit', 'delete', 'search'].includes(next.kind) ||
        next.previous !== c.id ||
        next.account !== scene.account ||
        !URL.canParse(site)
    )
        return null;
    const destination = scene.destination;
    const automatic = new Set([
        ...Object.values(HEALTH_EXPECTATIONS),
        optionalApiExpectation,
        ...destinationExpectations(destination),
    ]);
    if (!destination || lines(c.expected).some((text) => !automatic.has(text))) return null;
    const steps = lines(c.steps),
        prefix = entryPrefix(steps);
    if (!prefix.length) return null;
    const origin = new URL(site).origin;
    const saved = scene.menuEntry;
    if (Object.hasOwn(scene, 'menuEntry') && !saved) return null;
    if (saved && JSON.stringify(saved.steps) !== JSON.stringify(prefix)) return null;
    // Older recordings have the destination and dependent business entry, but no per-link URL.
    if (
        !saved &&
        (!next.url ||
            destination.url !== next.url ||
            steps
                .slice(prefix.length)
                .some((step) => !/^切换到「.+」区域$|^点击「.+」标签页$/.test(step)))
    )
        return null;
    const url = recordedEntryUrl(saved ? saved.url : next.url, origin);
    if (!url) return null;
    if (
        !saved &&
        [
            scene.url,
            ...prefix.filter((step) => step.startsWith('打开网址 ')).map((step) => step.slice(5)),
        ].includes(url)
    )
        return null;
    const first = steps[prefix.length] || lines(following.steps)[0];
    if (!first) return null;
    const nextControl = describe(first);
    const anchor = nextControl.target;
    const roles =
        nextControl.recordedRole === 'area' || /」标签页$/.test(first)
            ? ['tab', 'button', 'link', 'menuitem']
            : nextControl.recordedRole === 'link'
              ? ['link']
              : /」菜单项$/.test(first)
                ? ['menuitem', 'link', 'button']
                : nextControl.verb === 'click' && /」按钮$/.test(first)
                  ? ['button']
                  : ['fill', 'clear'].includes(nextControl.verb)
                    ? ['textbox', 'spinbutton', 'combobox']
                    : nextControl.verb === 'select'
                      ? ['combobox']
                      : [];
    if (!roles.length || !anchor || anchor.includes('${')) return null;
    // An unedited navigation scene has no setup to evaluate on its source page.
    // Custom scopes and preconditions still start on the recorded source.
    const resetAtEntry =
        c.title === sceneNames.navigate &&
        !lines(c.preconditions).length &&
        !steps.some((step) => step.startsWith('切换') && step.includes('/'));
    return { url, prefix, anchor, roles, resetAtEntry };
}

function destinationExpectations(destination) {
    return [
        destination?.url && `已到达录制页面「${destination.url}」`,
        destination?.area && `已选中录制区域「${destination.area}」`,
    ].filter(Boolean);
}

function sceneOf(c) {
    try {
        return JSON.parse(c.data || '{}').recordedScene;
    } catch {
        return null;
    }
}

// Old split exports represented a password as an unsupported step. Recognize the
// generated form sequence narrowly; never discard business checks or subsequent actions.
export function legacyLoginSetup(c) {
    let data;
    try {
        data = JSON.parse(c.data || '{}');
    } catch {
        return null;
    }
    if (!data?.recordedEntry?.url || !Number.isInteger(data['录制动作总数'])) return null;
    const steps = lines(c.steps);
    const sensitive = '待补录：敏感输入或文件操作需要独立的测试数据配置。';
    const first = steps[0]?.match(/^在「([^」]+)」输入框中输入「([^」]+)」$/);
    if (
        !first ||
        !/account|user|email|账号|账户|用户名|邮箱/i.test(first[1]) ||
        !steps.includes(sensitive) ||
        !steps.some((step) => sceneTrigger(step) === 'login')
    )
        return null;
    const expected = lines(c.expected);
    const automatic = new Set([
        ...Object.values(HEALTH_EXPECTATIONS),
        optionalApiExpectation,
        pendingExpectation,
    ]);
    const inputs = steps.findIndex((step) => step === sensitive);
    const setupOnly =
        expected.includes(pendingExpectation) &&
        expected.every((step) => automatic.has(step)) &&
        steps.slice(0, inputs).every((step) => step === steps[0]) &&
        steps.slice(inputs + 1).length > 0 &&
        steps.slice(inputs + 1).every((step) => sceneTrigger(step) === 'login');
    return { account: first[2], setupOnly };
}

// Original scenario workbooks only stored the entry URL of the following, dependent case.
// Resolve it before --cases selection so a navigation case has the same oracle on its own.
export function restoreNavigationDestinations(cases, url) {
    if (!url || !URL.canParse(url)) return cases;
    return cases.map((c, index) => {
        const scene = sceneOf(c);
        if (
            scene?.kind !== 'navigate' ||
            scene.destination ||
            !lines(c.expected).includes(pendingExpectation)
        )
            return c;
        const successor = cases[index + 1];
        const next = successor && sceneOf(successor);
        const steps = lines(c.steps);
        const entry =
            scene.url ||
            steps.find((step) => step.startsWith('打开网址 '))?.slice('打开网址 '.length);
        const linked =
            next?.previous === c.id &&
            next.account === scene.account &&
            !lines(successor.steps)[0]?.startsWith('打开网址 ');
        const observed =
            linked && ((entry && next.url !== entry) || /^切换到「|」标签页$/.test(steps.at(-1)))
                ? next.url
                : null;
        const destination = navigationDestination(steps, observed, new URL(url).origin);
        if (!destination) return c;
        const expected = lines(c.expected);
        const autoHealth =
            expected.includes(HEALTH_EXPECTATIONS.page) &&
            expected.includes(HEALTH_EXPECTATIONS.browser);
        const api =
            autoHealth &&
            expected.find(
                (text) => text === HEALTH_EXPECTATIONS.api || text === optionalApiExpectation,
            );
        return {
            ...c,
            data: JSON.stringify({
                ...JSON.parse(c.data),
                recordedScene: {
                    ...scene,
                    destination: { ...destination, ...(api && { automaticApi: api }) },
                },
            }),
            expected: [
                ...expected.filter((text) => text !== pendingExpectation),
                ...destinationExpectations(destination),
            ].join('\n'),
        };
    });
}

export function assessNavigationHealth(c, result) {
    const scene = sceneOf(c);
    const destination = scene?.destination;
    const api = destination?.automaticApi;
    if (
        scene?.kind !== 'navigate' ||
        !result.stepsCompleted ||
        !navigationSteps(lines(c.steps)) ||
        ![HEALTH_EXPECTATIONS.api, optionalApiExpectation].includes(api) ||
        lines(c.expected).filter((text) => text === api).length !== 1 ||
        result.network_errors?.some((event) => event.status >= 400)
    )
        return;
    const expected = destinationExpectations(destination);
    if (
        !expected.length ||
        !expected.every((text) =>
            result.assertions.some((a) => a.text === text && a.status === '通过'),
        )
    )
        return;
    const check = result.health_checks?.find((a) => a.kind === 'api' && a.text === api);
    if (!check || check.status === '通过') return;
    const events = (result.browser_events || []).filter((event) =>
        ['api-body', 'http', 'requestfailed'].includes(event.kind),
    );
    if (check.status === '未验证') {
        if (check.reason !== '本轮未观察到接口请求。') return;
    } else if (!events.length) return;
    if (
        !events.every(
            (event) =>
                event.kind === 'api-body' &&
                ['GET', 'HEAD'].includes(event.method) &&
                event.status >= 200 &&
                event.status < 300 &&
                !/^(?:401|403|5\d\d)(?:\d{3})?\b|登录|未授权|无权限|unauthori[sz]ed|unauthenticated|forbidden|denied|(?:token|session)\s+(?:has\s+)?expired/i.test(
                    event.detail || '',
                ),
        )
    )
        return;
    for (const event of events) event.severity = 'info';
    for (const item of new Set([
        check,
        ...result.assertions.filter((a) => a.kind === 'api' && a.text === api),
    ])) {
        item.observedStatus = item.status;
        item.status = '提示';
        item.severity = 'info';
    }
    const unresolved = result.assertions.filter(
        (a) => a.status !== '通过' && a.severity !== 'info',
    );
    result.status = unresolved.some((a) => a.status === '失败')
        ? '失败'
        : unresolved.length
          ? '部分验证'
          : '通过';
    result.category =
        result.status === '通过'
            ? '无'
            : result.status === '失败'
              ? '断言不符合预期，需复核'
              : '部分预期尚不能自动验证';
    result.reason =
        unresolved.map((a) => a.text + '：' + a.reason).join('；') ||
        '已验证导航目标，后台读取接口的诊断已保留。';
}

// Both freshly captured events and the previous ordered workbook use this step grammar.
// Each line belongs to exactly one scene, including unrecognized actions and checkpoints.
function groupRecordedSteps(entries) {
    const groups = [];
    let current;
    let closed = false;
    for (const [index, entry] of entries.entries()) {
        const trigger =
            sceneTrigger(entry.step) ||
            (entry.step.startsWith('在「') && entry.step.includes('列中定位值为')
                ? sceneTrigger(entries[index + 1]?.step || '')
                : null);
        if (
            !current ||
            (trigger &&
                ((current.kind &&
                    current.kind !== trigger &&
                    !(trigger === 'navigate' && mutationKinds.has(current.kind) && !closed)) ||
                    (closed && mutationKinds.has(trigger))))
        ) {
            current = { kind: trigger, entries: [] };
            groups.push(current);
            closed = false;
        }
        current.kind ||= trigger;
        current.entries.push(entry);
        const button = recordedButtonName(entry.step);
        if (button && (closeControl.test(button) || commitControl.test(button))) closed = true;
    }
    return groups;
}

function createSaveEntries(group) {
    const saves = new Set();
    if (group.kind !== 'create') return saves;
    let creating = !group.entries.some((entry) => sceneTrigger(entry.step) === 'create');
    for (const entry of group.entries) {
        const trigger = sceneTrigger(entry.step);
        if (trigger === 'create') creating = true;
        if (trigger === 'edit' || trigger === 'delete') creating = false;
        const name = recordedButtonName(entry.step);
        if (name && closeControl.test(name)) creating = false;
        if (creating && /^(?:save|submit|保存|提交|保存并关闭)$/i.test(name || ''))
            saves.add(entry);
    }
    return saves;
}

export function addCreateVerification(steps) {
    const entries = steps.map((step) => ({ step }));
    const saves = createSaveEntries({ kind: 'create', entries });
    return entries.map((entry) => entry.step + (saves.has(entry) ? '并验证新增记录' : ''));
}

export function recordedCreateActions(actions) {
    const entries = actions.flatMap((action) =>
        orderedSteps([action]).map((step) => ({ step, action })),
    );
    return new Set(
        groupRecordedSteps(entries).flatMap((group) =>
            [...createSaveEntries(group)].map((entry) => entry.action),
        ),
    );
}

// Bind only references that identify the same field, exact row or visible checkpoint.
function recordedFieldBindings(actions, fill, parameter) {
    const { target: field, value } = fill;
    if (
        fill.parameter ||
        !workbookText(value) ||
        field.row ||
        field.pattern ||
        (field.inputType && !['text', 'textarea'].includes(field.inputType)) ||
        (field.maxLength > 0 && value.length + 11 > field.maxLength)
    )
        return null;
    const bindings = new Map([[fill, { ...fill, parameter }]]);
    const sharedValue = actions.some((a) => a !== fill && a.kind === 'fill' && a.value === value);
    for (const later of actions.slice(actions.indexOf(fill) + 1)) {
        const target = later.target;
        if (later.kind === 'editor' && later.operation.value?.includes(value)) return null;
        if (target?.row === value) {
            if (target.rowAmbiguous || target.rowHeader !== field.name || later.kind !== 'click')
                return null;
            bindings.set(later, { ...later, target: { ...target, rowParameter: parameter } });
        } else if (target?.name === value) {
            if (
                sharedValue ||
                later.kind !== 'assert' ||
                later.assertion !== 'visible' ||
                target.role !== 'text'
            )
                return null;
            bindings.set(later, { ...later, target: { ...target, parameter } });
        } else if (later.value === value) {
            if (later.kind === 'fill' && /^(description|描述|备注)$/i.test(target?.name || ''))
                continue;
            if (
                later.kind !== 'assert' ||
                later.assertion !== 'value' ||
                target?.name !== field.name
            )
                return null;
            bindings.set(later, { ...later, parameter });
        }
    }
    return bindings;
}

function canVaryRecordedOption(action, actions) {
    const native = action.kind === 'select';
    if (!native && !(action.kind === 'click' && action.target?.locator === 'selectOption'))
        return false;
    const field = native ? action.target : action.target.field;
    const value = native ? action.value : action.target.name;
    if (!field?.name || field.row || !workbookText(value) || action.target?.branch) return false;
    // A later choice in the same cascader can depend on this exact parent.
    return !actions
        .slice(actions.indexOf(action) + 1)
        .some(
            (later) =>
                later.target?.row === value ||
                later.target?.name === value ||
                later.value === value ||
                later.operation?.value?.includes(value) ||
                later.target?.field?.name === field.name ||
                (later.kind === 'assert' && later.target?.name === field.name),
        );
}

export function parameterizeRecordedFields(recording) {
    const entries = recording.actions.flatMap((action) =>
        orderedSteps([action]).map((step) => ({ action, step })),
    );
    const parameters = { ...recording.parameters };
    const replacements = new Map();
    const fields = {
        recordName: /(?:^name$|\bname$|名称$)/i,
        recordDescription: /^(description|描述|备注)$/i,
    };
    for (const [index, group] of groupRecordedSteps(entries).entries()) {
        if (group.kind !== 'create') continue;
        for (const { action } of group.entries) {
            if (!canVaryRecordedOption(action, recording.actions)) continue;
            replacements.set(action, { ...action, randomOption: true });
        }
        const fills = group.entries
            .map((entry) => entry.action)
            .filter(
                (a) =>
                    a.kind === 'fill' &&
                    a.target?.role === 'textbox' &&
                    !/user.?name|account|用户|登录/i.test(a.target.name),
            );
        for (const [prefix, pattern] of Object.entries(fields)) {
            const matches = fills.filter((a) => pattern.test(a.target.name));
            const parameter = prefix + (index + 1);
            if (matches.length !== 1 || Object.hasOwn(parameters, parameter)) continue;
            const [fill] = matches;
            const bindings = recordedFieldBindings(recording.actions, fill, parameter);
            if (!bindings || [...bindings.keys()].some((action) => replacements.has(action)))
                continue;
            parameters[parameter] = fill.value + '${runKey}';
            for (const [action, bound] of bindings) replacements.set(action, bound);
        }
    }
    return {
        ...recording,
        parameters,
        actions: recording.actions.map((a) => replacements.get(a) || a),
    };
}

function recordedFields(entries) {
    return entries.flatMap(({ action }, index) =>
        action?.passwordField ? [passwordFieldEntry(index + 1, action.passwordField)] : [],
    );
}

// Record the observed transition into the password form. A click's caption alone
// cannot distinguish opening settings from performing an unrelated business action.
function passwordFormOpeners(entries, origin) {
    const firstField = entries.findIndex(({ action }) => action?.passwordField);
    const start = entries[0]?.step.startsWith('打开网址 ') ? 1 : 0;
    const openers = [];
    for (let i = start; i < firstField; i++) {
        const { action } = entries[i];
        if (
            action?.kind !== 'click' ||
            action.target?.scope ||
            action.target?.row ||
            action.target?.rowAmbiguous ||
            !['button', 'link', 'tab', 'menuitem'].includes(action.target?.role) ||
            !Array.isArray(action.clickRequests) ||
            action.clickRequests.some(
                (request) => !['GET', 'HEAD', 'OPTIONS'].includes(request.method),
            )
        )
            return [];
        const before = action.before,
            next = entries[i + 1].action?.before;
        const fromUrl = recordedEntryUrl(before?.url, origin),
            url = recordedEntryUrl(next?.url, origin);
        if (!fromUrl || !url) return [];
        if (fromUrl !== url) openers.push({ step: i + 1, kind: 'navigation', fromUrl, url });
        else if (
            i + 1 === firstField &&
            before.dialogs?.length === 0 &&
            next.dialogs?.length === 1 &&
            workbookText(next.dialogs[0])
        )
            openers.push({ step: i + 1, kind: 'dialog', fromUrl, url, dialog: next.dialogs[0] });
        else return [];
    }
    return openers;
}

function recordedClicks(entries, labels) {
    return entries.flatMap(({ action }, index) =>
        action?.clickRequests && action !== entries[index + 1]?.action
            ? [
                  {
                      index: index + 1,
                      step: labels[index].replace(/^\d+\. /, ''),
                      requests: action.clickRequests,
                  },
              ]
            : [],
    );
}

export function recordedScenarios(
    url,
    entries,
    notices = [],
    authenticatedAccount,
    parameters = {},
    passwordChange = null,
) {
    const groups = passwordChange
        ? [{ kind: 'password-change', entries }]
        : entries.some((e) => e.action?.kind === 'switchTab')
          ? [{ kind: 'custom', entries }]
          : groupRecordedSteps(entries);
    const login = groups.find((group) => group.kind === 'login');
    const account = login?.entries
        .map(({ step }) => step.match(/^在「([^」]+)」输入框中输入「([^」]+)」$/))
        .find((match) => match && /account|user|email|账号|账户|用户名|邮箱/i.test(match[1]))?.[2];
    const skipped = [...notices];
    const cases = groups.map(({ kind, entries }, i) => {
        const id = `REC-${String(i + 1).padStart(3, '0')}`;
        const actions = entries.map((e) => e.action).filter(Boolean);
        const saves = createSaveEntries({ kind, entries });
        const steps = entries.map((entry, j) => {
            const step = entry.step + (saves.has(entry) ? '并验证新增记录' : '');
            if (step.startsWith(recordedReviewPrefix)) skipped.push(`${id} 第 ${j + 1} 步 ${step}`);
            return `${j + 1}. ${step}`;
        });
        const clickSteps = recordedClicks(entries, steps);
        const passwordFields = recordedFields(entries);
        const write =
            kind === 'password-change' ||
            actions.some(possibleWrite) ||
            entries.some(({ step }) => {
                const button = step.match(/^(?:在弹窗中)?点击「(.+)」按钮$/)?.[1];
                return button && writeControl.test(button);
            });
        const scene = {
            kind: kind || 'custom',
            previous: i ? `REC-${String(i).padStart(3, '0')}` : '',
        };
        if (authenticatedAccount || account) scene.account = authenticatedAccount || account;
        const entryUrl =
            passwordChange?.entryUrl || workbookUrl(actions[0]?.before?.url, new URL(url).origin);
        if (entryUrl) scene.url = entryUrl;
        const health = caseHealth(actions);
        const loggedOut = endedAtLogin(actions.at(-1));
        const hasCheckpoint = entries.some(({ step }) => step.startsWith('检查步骤预期：'));
        let destination;
        if (passwordChange) {
            const submit = entries[passwordChange.change.submit.step - 1].action;
            const origin = new URL(url).origin;
            const before = recordedEntryUrl(submit?.before?.url, origin);
            const after = recordedEntryUrl(submit?.after?.url, origin);
            if (before && after && after !== before) destination = { url: after };
        }
        if (kind === 'navigate' && !hasCheckpoint) {
            const last = actions.filter((action) => action.kind !== 'assert').at(-1);
            const after = last?.after?.url;
            const following = groups[i + 1]?.entries[0]?.action;
            const next = following?.kind !== 'goto' ? following?.before?.url : null;
            const steps = entries.map((entry) => entry.step);
            const switched = /^切换到「|」标签页$/.test(
                steps.filter((step) => !step.startsWith('检查步骤预期：')).at(-1) || '',
            );
            const observed =
                after && (switched || (last.before?.url && after !== last.before.url))
                    ? after
                    : next && (switched || (last?.before?.url && next !== last.before.url))
                      ? next
                      : null;
            destination = navigationDestination(steps, observed, new URL(url).origin);
            if (destination) scene.destination = { ...destination, automaticApi: health.at(-1) };
            const prefix = entryPrefix(steps);
            if (prefix.length) {
                const link = entries[prefix.length - 1].action;
                const from = link?.before?.url;
                const after = [
                    link?.after?.url,
                    entries[prefix.length]?.action?.before?.url,
                    ...(prefix.length === entries.length ? [following?.before?.url] : []),
                ].find((value) => value && value !== from);
                const target = from && recordedEntryUrl(after, new URL(url).origin);
                scene.menuEntry = target ? { steps: prefix, url: target } : null;
            }
        }
        return {
            id,
            ...(passwordChange && { url: entryUrl }),
            title: recordedFormTitle(
                sceneNames[scene.kind],
                entries.map((entry) => entry.step),
            ),
            ...(clickSteps.length && { clickSteps }),
            preconditions: write ? writePrecondition : '',
            data: JSON.stringify({
                ...parameters,
                recordedScene: scene,
                ...(passwordFields.length && { recordedPasswordFields: passwordFields }),
                ...(passwordChange?.openers?.length && {
                    recordedPasswordFormOpeners: passwordChange.openers.map(
                        ({ step, kind, fromUrl, url, dialog }) => ({
                            step,
                            kind,
                            fromUrl,
                            url,
                            ...(dialog && { dialog }),
                        }),
                    ),
                }),
            }),
            steps: steps.join('\n'),
            expected: [
                ...health,
                ...destinationExpectations(destination),
                ...(saves.size ? [createExpectation] : []),
                ...(loggedOut ? ['登录表单可见'] : []),
                ...(hasCheckpoint
                    ? ['录制设置的步骤预期全部满足']
                    : saves.size || destination || loggedOut
                      ? []
                      : [pendingExpectation]),
            ].join('\n'),
        };
    });
    return {
        url,
        cases,
        skipped,
        requiresWrite: cases.some((c) => c.preconditions === writePrecondition),
    };
}

const loginPage = /^[^?]*?(?:[/#])(?:login|signin|sso|auth)(?:[/?#]|$)/i;

function formValidationCandidates(actions) {
    const candidates = new Map();
    for (const action of actions) {
        for (const state of [action.before, action.after]) {
            // Login forms are handled by the saved session, not by business validation cases.
            if (loginPage.test(state?.url || '')) continue;
            for (const field of state?.fields || []) {
                const rules = field.validation;
                if (!rules || !field.name) continue;
                const add = (scenario, input, expected) => {
                    const candidate = {
                        page: state.url,
                        form: rules.form || '',
                        field: field.name,
                        scenario,
                        input,
                        expected,
                    };
                    candidates.set(JSON.stringify(candidate), candidate);
                };
                if (rules.required)
                    add('必填', '留空，其他必填字段填写有效值', '提示该字段必填或阻止提交');
                for (const [key, label, side] of [
                    ['minlength', '最短长度', '少于'],
                    ['maxlength', '最长长度', '超过'],
                    ['min', '最小值', '低于'],
                    ['max', '最大值', '高于'],
                ]) {
                    const limit = rules[key];
                    if (limit === undefined) continue;
                    add(
                        label,
                        `分别测试等于和${side} ${limit} 的输入`,
                        '允许边界值，限制或提示越界输入',
                    );
                }
                if (rules.type || rules.pattern) {
                    const input = rules.pattern
                        ? '分别输入符合和不符合 ' + rules.pattern + ' 的值'
                        : rules.type === 'email'
                          ? '分别输入 qa@example.com 和缺少 @ 的地址'
                          : '分别输入 https://example.com 和无效网址';
                    add('格式', input, '允许合法格式，限制或提示无效输入');
                }
                // Search filters share these names. Only a required form field suggests a unique key.
                if (
                    rules.required &&
                    /(?:名称|编号|编码|标识|(?:^|[\s_-])(?:name|code|identifier|id)$)/i.test(
                        field.name,
                    )
                )
                    add(
                        '重复值',
                        '使用一条已有记录的值',
                        '待确认该字段是否要求唯一，以及重复时的提示',
                    );
            }
        }
    }
    return [...candidates.values()];
}

/** Record the actual sequence unless independent regression cases were requested. */
export function generateRecordedCases(recording, { splitCases = false } = {}) {
    const initial = workbookUrl(
        recording.url ?? recording.actions.find((a) => a.kind === 'goto')?.url,
    );
    if (!initial) throw Error('录制缺少可回放的页面入口。');
    const visits = recording.pages?.length ? { pages: recording.pages } : {};
    const candidates = formValidationCandidates(recording.actions);
    if (candidates.length) visits.formCandidates = candidates;
    const ordered = !splitCases || recording.actions.some((a) => a.kind === 'switchTab');
    const hasConfirmation = recording.actions.some((a) => a.passwordField?.purpose === 'confirm');
    if (ordered || hasConfirmation) {
        const actions = recording.actions;
        if (!actions.some((action) => action.kind !== 'goto'))
            throw Error('录制中没有可转换的用户操作。');
        const entries = actions.flatMap((action) =>
            orderedSteps([action]).map((step) => ({ action, step })),
        );
        if (actions[0]?.kind !== 'goto') entries.unshift({ step: `打开网址 ${initial}` });
        // Keep a complete password form together even when the labels on its two submit
        // buttons would normally start independent login and edit scenes.
        let passwordChange;
        if (hasConfirmation) {
            const labels = entries.map(({ step }) => step);
            passwordChange = compilePasswordChangeScenario(
                {
                    id: 'REC-001',
                    url: initial,
                    steps: labels.join('\n'),
                    clickSteps: recordedClicks(entries, labels),
                    data: {
                        recordedPasswordFields: recordedFields(entries),
                        recordedPasswordFormOpeners: passwordFormOpeners(
                            entries,
                            new URL(initial).origin,
                        ),
                    },
                },
                { origin: initial },
            );
        }
        if (ordered || passwordChange)
            return {
                ...recordedScenarios(
                    initial,
                    entries,
                    recording.skipped,
                    recording.account,
                    recording.parameters,
                    passwordChange,
                ),
                ...visits,
            };
    }
    const origin = new URL(initial).origin;
    const cases = [];
    const skipped = [...(recording.skipped ?? [])];
    const lineage = new Map();
    let entry = recordedEntryUrl(initial, origin) ? [] : [`打开网址 ${initial}`];
    let entryTab;
    let entryClickSteps = [];
    let entryUrl = initial;
    let segment = [];
    let intent;
    let lastQuery;
    let lastCase;
    const nextId = () => `REC-${String(cases.length + 1).padStart(3, '0')}`;
    function add(kind, actions, steps, checks, issue, replacements) {
        const id = nextId();
        // Keep unresolved action or fixture problems at the point of execution.
        // Missing outcome evidence is reported after the recorded actions.

        const warnings =
            issue ||
            (!steps ? '部分录制动作缺少可回放的控件定位。' : '') ||
            (!mutationKinds.has(kind) && actions.some(possibleWrite)
                ? '操作可能改变数据，尚缺少对应的业务结果证据。'
                : '');
        const outcomeOnly = outcomeReview(warnings, kind);
        const blocking = warnings && !outcomeOnly;
        if (kind === 'create' && outcomeOnly) {
            actions = actions.map((action) =>
                canVaryRecordedOption(action, recording.actions)
                    ? { ...action, randomOption: true }
                    : action,
            );
            steps = null;
        }
        const rawLines = steps || orderedSteps(actions);
        const usesCreatedRow = recording.actions.some(
            (action) => action.target?.locator === 'createdRowIcon',
        );
        const actionLines =
            kind === 'create' && (outcomeOnly || (!blocking && usesCreatedRow))
                ? addCreateVerification(rawLines)
                : rawLines;
        const verifiesSave = actionLines.some((step) => step.endsWith('按钮并验证新增记录'));
        const health = caseHealth(blocking ? [] : actions);
        const data = warnings
            ? {
                  录制诊断: warnings,
                  录制动作总数: actions.length,
              }
            : {};
        const address = recordedEntryUrl(entryUrl, origin);
        if (address) data.recordedEntry = { url: address, ...entryTab };
        // Without a page heading, name the case after its last named control, so split cases
        // read as "Realtime Indicator · 打开模块" rather than several identical "打开模块".
        const named =
            [...actions].reverse().find((action) => action.after?.headings?.length)?.after
                .headings[0] ||
            [...actions]
                .reverse()
                .find((action) => action.kind !== 'goto' && workbookText(action.target?.name))
                ?.target.name;
        const title = workbookText(named) ? `${named} · ${titles[kind]}` : titles[kind];
        const expected = [
            ...health,
            ...(verifiesSave
                ? [...checks, createExpectation]
                : warnings || !checks.length
                  ? [pendingExpectation]
                  : checks),
        ];
        if (!blocking && actions.some((action) => action.kind === 'assert'))
            expected.push('录制设置的步骤预期全部满足');
        const result = {
            id,
            title: recordedFormTitle(title, actionLines),
            url: address || '',
            preconditions:
                !blocking && (mutationKinds.has(kind) || actions.some(possibleWrite))
                    ? writePrecondition
                    : '',
            data: '',
            steps: [
                ...entry,
                ...(blocking
                    ? [recordedReviewPrefix + warnings, ...orderedSteps(actions)]
                    : actionLines),
            ]
                .map((step, index) => `${index + 1}. ${step}`)
                .join('\n'),
            expected: [...new Set(expected)].join('\n'),
        };
        const labels = lines(result.steps);
        const clickSteps = [...entryClickSteps];
        const passwordFields = [];
        let cursor = entry.length;
        for (const action of actions) {
            const label = orderedSteps([action]).at(-1);
            const index = labels.findIndex(
                (line, index) =>
                    index >= cursor && (line === label || line === label + '并验证新增记录'),
            );
            if (index < 0) continue;
            cursor = index + 1;
            if (action.passwordField)
                passwordFields.push(passwordFieldEntry(cursor, action.passwordField));
            if (action.clickRequests)
                clickSteps.push({ index: cursor, step: label, requests: action.clickRequests });
        }
        if (passwordFields.length) data.recordedPasswordFields = passwordFields;
        if (Object.keys(data).length) result.data = JSON.stringify(data, null, 2);
        if (clickSteps.length) result.clickSteps = clickSteps;
        cases.push(result);
        lastCase = blocking
            ? null
            : { kind, result, count: entry.length + actionLines.length, replacements };
        segment = [];
        intent = undefined;
        if (warnings) skipped.push(`${id} ${title}：${warnings}`);
        return !warnings;
    }

    function addMutation(kind, evidence) {
        const flow = segment.slice(intent.at);
        const id = nextId();
        const { header, oldValue, newValue } = evidence;
        const recorded = { kind, flow, ...evidence };
        const key = (value) => JSON.stringify([entryUrl, entry, header, value]);
        const resultValue = newValue
            ? fixtureName(newValue, id, kind === 'edit' ? '-edited' : '')
            : '';
        if (kind === 'create') {
            const { steps, replacements } = renderCreate(recorded, resultValue);
            const replayable = add(
                kind,
                flow,
                steps,
                [recordExpectation(header, resultValue, 'unique')],
                '',
                replacements,
            );
            if (replayable) lineage.set(key(newValue), { create: recorded, edits: [] });
            return;
        }
        const recipe = lineage.get(key(oldValue));
        if (!recipe) {
            add(kind, flow, null, [], '缺少本次录制中可独立准备的目标记录，请补充测试数据。');
            return;
        }
        const setup = prepareFixture(recipe, id);
        const change = setup && renderChange(recorded, setup.value, resultValue);
        if (!change) {
            add(kind, flow, null, [], '无法复现目标记录的已录制前置操作。');
            return;
        }
        const replayable = add(
            kind,
            [...setup.actions, ...flow],
            [...setup.steps, ...change.previous.map(inlineExpectation), ...change.steps],
            change.checks,
            '',
            change.replacements,
        );
        if (!replayable) return;
        if (kind === 'delete' || newValue) lineage.delete(key(oldValue));
        if (kind === 'edit')
            lineage.set(key(newValue ?? oldValue), {
                create: recipe.create,
                edits: [...recipe.edits, recorded],
            });
    }

    for (const [index, action] of recording.actions.entries()) {
        const url = action.kind === 'goto' ? workbookUrl(action.url, origin) : null;
        if (action.kind === 'goto' && url) {
            if (url === entryUrl && !segment.length) continue;
            if (segment.length) add(intent?.kind ?? 'custom', segment, null, []);
            entry = recordedEntryUrl(url, origin) ? [] : [`打开网址 ${url}`];
            entryTab = undefined;
            entryClickSteps = [];
            entryUrl = url;
            lastQuery = undefined;
            lastCase = undefined;
            continue;
        }
        // An explicit toolbar checkpoint immediately after a recognized case
        // is part of the same flow, at the observed position.
        if (action.kind === 'assert' && !segment.length && lastCase && manualExpectation(action)) {
            const result = lastCase.result;
            const recordedAssertion = `检查步骤预期：${manualExpectation(action, lastCase.replacements)}`;
            result.steps += `\n${++lastCase.count}. ${recordedAssertion}`;
            if (!result.expected.includes('录制设置的步骤预期全部满足'))
                result.expected += '\n录制设置的步骤预期全部满足';
            continue;
        }
        const name = action.target?.name ?? '';
        if (
            !segment.length &&
            lastCase?.kind === 'detail' &&
            action.kind === 'click' &&
            action.target.scope === '弹窗' &&
            closeControl.test(name) &&
            action.before?.url === action.after?.url &&
            action.after?.dialogs?.length < action.before?.dialogs?.length
        ) {
            lastCase = undefined;
            continue;
        }
        segment.push(action);
        if (endedAtLogin(action)) {
            add('navigate', segment, actionSteps(segment), ['登录表单可见']);
            entry = [];
            entryClickSteps = [];
            entryUrl = workbookUrl(action.after.url, origin) || entryUrl;
            entryTab = undefined;
            lastQuery = undefined;
            continue;
        }
        const kind = action.kind === 'click' && !isAreaSwitch(action.target) && writeKind(name);
        if (kind && !intent) intent = { kind, opener: action, at: segment.length - 1 };
        if (intent) {
            const terminal =
                (action.kind === 'click' &&
                    (commitControl.test(name) || action === intent.opener)) ||
                (action.kind === 'press' &&
                    action.key === 'Enter' &&
                    action.target?.role === 'textbox');
            if (!terminal) continue;
            const evidence = mutationEvidence(intent, segment.slice(intent.at), action);
            if (evidence) addMutation(intent.kind, evidence);
            else if (commitControl.test(name) && action !== intent.opener) {
                if ((action.after?.dialogs?.length ?? 0) < (action.before?.dialogs?.length ?? 0))
                    add(intent.kind, segment, null, [], '未观察到唯一可验证的记录变化。');
            }
            continue;
        }
        const query =
            searchTrigger(action) &&
            (action.kind !== 'press' || segment.some((a) => a.kind === 'fill'));
        const observedFilter =
            ['fill', 'select'].includes(action.kind) &&
            !searchTrigger(recording.actions[index + 1]);
        const checks = query || observedFilter ? queryExpectations(segment, action) : [];
        if (query || checks.length) {
            const steps = actionSteps(segment);
            const flow = segment;
            const replayable = add(
                'search',
                flow,
                steps,
                checks,
                checks.length ? '' : '无法确认本次查询的结果变化。',
            );
            lastQuery = replayable ? { actions: flow, steps } : undefined;
        } else if (action.kind === 'click' && resetControl.test(name) && lastQuery) {
            const fields = (action.before?.fields ?? []).filter(
                (field) =>
                    field.value &&
                    workbookText(field.name) &&
                    action.after?.fields?.some(
                        (after) => after.name === field.name && after.value === '',
                    ),
            );
            const reset = actionSteps(segment);
            const checks = fields.map((field) => `「${field.name}」输入框为空`);
            add(
                'reset',
                [...lastQuery.actions, ...segment],
                reset && [...lastQuery.steps, ...reset],
                checks,
            );
            lastQuery = undefined;
        } else if (action.kind === 'click' && ['link', 'tab'].includes(action.target?.role)) {
            const destination = workbookUrl(action.after?.url, origin);
            if (!destination) continue;
            const changed = destination !== entryUrl;
            const heading = action.after?.headings?.find(
                (value) => workbookText(value) && !action.before?.headings?.includes(value),
            );
            const tab =
                action.target.role === 'tab' &&
                workbookText(name) &&
                action.after?.selectedTabs?.includes(name) &&
                !action.before?.selectedTabs?.includes(name);
            const steps = actionSteps(segment);
            const checks = heading ? [`页面显示「${heading}」`] : [];
            if (tab) checks.push(`「${name}」标签页已选中`);
            if (changed && !checks.length && new URL(destination).pathname !== '/')
                checks.push(`网址包含「${new URL(destination).pathname}」`);
            if (!changed && !tab && !checks.length) continue;
            const replayable = add('navigate', segment, steps, checks);
            if (changed) {
                const from = recordedEntryUrl(action.before?.url, origin);
                entryTab = tab && from ? { tab: name, from } : undefined;
            }
            entry = changed
                ? recordedEntryUrl(destination, origin)
                    ? []
                    : [`打开网址 ${destination}`]
                : replayable
                  ? [...entry, ...steps]
                  : entry;
            entryClickSteps = changed
                ? []
                : replayable
                  ? cases.at(-1).clickSteps || []
                  : entryClickSteps;
            entryUrl = destination;
            lastQuery = undefined;
        } else if (action.kind === 'click' && detailControl.test(name)) {
            const dialog = action.after?.dialogs?.find(
                (value) => workbookText(value) && !action.before?.dialogs?.includes(value),
            );
            if (dialog) add('detail', segment, actionSteps(segment), [`弹窗显示「${dialog}」`]);
        }
    }
    if (segment.length) {
        const checked = segment.some(
            (action) => action.kind === 'assert' && manualExpectation(action),
        );
        const mayWrite = intent || segment.some(possibleWrite);
        const needsFixture =
            (intent && intent.kind !== 'create') ||
            (mayWrite && segment.some((a) => a.target?.row || a.target?.rowAmbiguous));
        const issue = needsFixture
            ? '未能验证写操作的结果或目标记录，请补充独立测试数据和业务预期。'
            : !checked
              ? '未观察到能自动生成业务预期的结果。'
              : '';
        add(
            intent?.kind ?? 'custom',
            segment,
            actionSteps(segment),
            checked ? ['录制设置的步骤预期全部满足'] : [],
            issue,
        );
    }
    if (!cases.length) throw Error('录制中没有可转换的用户操作。');
    const requiresWrite = cases.some((item) => item.preconditions === writePrecondition);
    return { url: initial, cases, skipped, requiresWrite, ...visits };
}
