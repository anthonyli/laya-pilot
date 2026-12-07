import { HEALTH_EXPECTATIONS, OPTIONAL_API_EXPECTATION } from './diagnostics.mjs';
import { createExpectation } from './recorded-create.mjs';

// General instruction grammar only. No case IDs, module names, routes or CSS selectors.
export class Halt extends Error {
    constructor(category, message) {
        super(message);
        this.category = category;
    }
}
export const recordedReviewPrefix = '待补录：';

export function isAreaSwitch(target) {
    return (
        target?.role === 'tab' ||
        (['button', 'link', 'menuitem'].includes(target?.role) &&
            !target.row &&
            !target.rowKey &&
            !target.rowAmbiguous &&
            !target.scope &&
            /^(?:Edit|Run)\s+Area$/i.test(target.name))
    );
}

export const norm = (s) =>
    String(s || '')
        .toLowerCase()
        .replace(/[\s“”「」『』"'：:，,。.!！?？_\-]/g, '');
export const quoted = (s) => [...s.matchAll(/[“「『"]([^”」』"]*)[”」』"]/g)].map((m) => m[1]);
export function lines(s) {
    const parts = [];
    for (const line of String(s || '').split(/\r?\n/)) {
        if (/^\s*(?:\d+[、.．)）:]\s*)?编辑器操作 \{/.test(line)) {
            parts.push(line);
            continue;
        }
        // Recognize the same quoted spans as quoted(); only split outside them.
        let start = 0;
        const tokens = /[“「『"]([^”」』"]*)[”」』"]|[；;]/g;
        for (const match of line.matchAll(tokens)) {
            if (match[0] === ';' || match[0] === '；') {
                parts.push(line.slice(start, match.index));
                start = match.index + 1;
            }
        }
        parts.push(line.slice(start));
    }
    return parts.map((x) => x.replace(/^\s*(?:\d+[、.．)）:]|[-•])\s*/, '').trim()).filter(Boolean);
}
export function variables(text, data) {
    return String(text || '').replace(/\$\{([^}]+)\}/g, (_, key) => {
        if (!Object.hasOwn(data, key)) throw new Halt('缺少测试数据', '未提供变量 ' + key);
        return String(data[key]);
    });
}
export function parseData(s) {
    if (!s?.trim()) return {};
    try {
        const d = JSON.parse(s);
        if (d && typeof d === 'object' && !Array.isArray(d)) return d;
    } catch {}
    const pairs = lines(s).map((x) => x.match(/^([^=：:]+)[=：:](.*)$/));
    if (pairs.some((x) => !x))
        throw new Halt('测试数据格式不明确', '测试数据请使用 JSON 对象，或每行 名称=值');
    return Object.fromEntries(pairs.map((m) => [m[1].trim(), m[2].trim()]));
}
export function replayData(defaults, overrides, runId) {
    const values = { ...defaults, ...overrides };
    if (!runId) return values;
    const digits = String(runId).replace(/\D/g, '');
    const runKey = digits ? BigInt(digits).toString(36) : String(runId);
    Object.assign(values, { runId, runKey });
    for (const [key, value] of Object.entries(defaults)) {
        if (
            !['runId', 'runKey'].includes(key) &&
            !Object.hasOwn(overrides || {}, key) &&
            typeof value === 'string'
        )
            values[key] = value.replace(/\$\{(runId|runKey)\}/g, (_, key) => values[key]);
    }
    return values;
}
export function describe(step) {
    const sample = step.match(/^从当前列表的「([^」]+)」列随机取一条名称，填入「([^」]+)」搜索框$/);
    if (sample) return { verb: 'fill', target: sample[2], sampleColumn: sample[1], role: 'textbox' };
    const sampledClick = step.match(/^在本次随机记录的(展开行|所在行)中点击(名称|标签为「([^」]+)」的(?:控件|「[^」]+」按钮))$/);
    if (sampledClick) return {
        verb: 'click', recordedRole: 'rowControl', target: sampledClick[3] || '本次随机名称',
        sampledRow: sampledClick[1], sampledName: !sampledClick[3],
    };
    if (step === '使用本项目为该登录账号保存的密码')
        return { verb: 'manualPassword', purpose: 'current', position: 1, count: 1, source: 'project' };
    const password = step.match(
        /^在当前表单的第 (\d+) 个密码框中手动输入(当前密码|新密码|确认密码)（共 (\d+) 个密码框）$/,
    );
    if (password) {
        const purpose = { 当前密码: 'current', 新密码: 'new', 确认密码: 'confirm' }[password[2]];
        return {
            verb: 'manualPassword',
            purpose,
            position: Number(password[1]),
            count: Number(password[3]),
        };
    }
    const choice = step.match(/^在(弹窗的)?「([^」]+)」(移除已选项|选择日期)「([^」]+)」$/);
    if (choice && (choice[3] !== '选择日期' || /^\d{4}-\d{2}-\d{2}$/.test(choice[4])))
        return {
            verb: choice[3] === '选择日期' ? 'pickDate' : 'removeTag',
            target: choice[2],
            value: choice[4],
            ...(choice[1] && { scope: 'dialog' }),
        };
    const close = step.match(/^收起(弹窗的)?「([^」]+)」下拉框$/);
    if (close)
        return { verb: 'closeSelect', target: close[2], ...(close[1] && { scope: 'dialog' }) };
    const tab = step.match(/^切换到浏览器标签页 ([1-9]\d*)（(https?:\/\/[^/?#\s]+)）$/);
    if (tab && URL.canParse(tab[2]) && new URL(tab[2]).origin === tab[2])
        return { verb: 'switchTab', target: tab[1], origin: tab[2] };
    const rowClick = step.match(
        /^在(?:行标识 (data-row-key|data-id|data-key) 为|含单元格)「([^」]+)」的记录中点击(文本|标签|标题)为「([^」]+)」的控件$/,
    );
    if (rowClick)
        return {
            verb: 'click',
            recordedRole: 'rowControl',
            target: rowClick[4],
            rowControl: {
                key: rowClick[1] || 'cell',
                value: rowClick[2],
                by: { 文本: 'text', 标签: 'aria-label', 标题: 'title' }[rowClick[3]],
            },
        };
    const graphicMenu = step.match(/^点击以(文字图形|图片)显示的下拉菜单按钮$/);
    if (graphicMenu) return { verb: 'click', recordedRole: 'graphicMenu', target: graphicMenu[1] };
    const popupItem = step.match(/^在展开的菜单中点击「([^」]+)」$/);
    if (popupItem) return { verb: 'click', recordedRole: 'popupItem', target: popupItem[1] };
    const custom = step.match(/^点击文本为「([^」]+)」的自定义控件$/);
    if (custom) return { verb: 'click', recordedRole: 'customText', target: custom[1] };
    const labelled = step.match(/^(在弹窗中)?点击标签为「([^」]+)」的按钮$/);
    if (labelled)
        return {
            verb: 'click',
            target: labelled[2],
            recordedRole: 'labelledButton',
            ...(labelled[1] && { scope: 'dialog' }),
        };
    if (step.startsWith('编辑器操作 ')) {
        try {
            const operation = JSON.parse(step.slice('编辑器操作 '.length));
            if (operation && ['tree', 'cursor', 'key', 'text', 'suggest'].includes(operation.type))
                return { verb: 'editor', target: 'Monaco', operation };
        } catch {}
        return { verb: 'unsupported', target: step };
    }
    const q = quoted(step);
    let m;
    if (
        (m = step.match(
            /^(在弹窗中)?点击「(save|submit|ok|确定|保存|提交|保存并关闭)」按钮并验证新增记录$/i,
        ))
    )
        return {
            verb: 'click',
            target: m[2],
            verifyCreate: true,
            ...(m[1] && { scope: 'dialog' }),
        };
    if (
        (m = step.match(
            /^在弹窗中点击「([^」]+)」按钮并验证 POST 接口「(\/[^」?#]+)」的 JSON 字段「([a-zA-Z0-9_.]+)」为 true$/,
        ))
    )
        return {
            verb: 'click',
            target: m[1],
            scope: 'dialog',
            responsePath: m[2],
            responseField: m[3],
        };
    if ((m = step.match(/^点击本轮刚新增记录的「([a-zA-Z][a-zA-Z0-9_-]{0,79})」操作图标$/)))
        return { verb: 'createdRowIcon', target: m[1] };
    if ((m = step.match(/^在「([^」]+)」列中定位值为「([^」]+)」的唯一记录$/)))
        return { verb: 'bindExactRecord', column: m[1], value: m[2] };
    if ((m = step.match(/^展开导航图标「([^」]+)」以显示「([^」]+)」链接$/)))
        return { verb: 'click', target: m[1], recordedRole: 'navIcon', childLink: m[2] };
    if (
        (m = step.match(
            /^展开「([^」]+)」导航菜单(?:（图标「([a-zA-Z_][a-zA-Z0-9_-]{0,79})」）)?$/,
        ))
    )
        return {
            verb: 'click',
            target: m[1],
            recordedRole: 'namedNavIcon',
            ...(m[2] && { iconClass: m[2] }),
        };
    if ((m = step.match(/^(在弹窗中)?点击操作图标「([^」]+)」$/)))
        return {
            verb: 'click',
            target: m[2],
            recordedRole: 'namedIcon',
            ...(m[1] && { scope: 'dialog' }),
        };
    if ((m = step.match(/^点击「([^」]+)」链接$/)))
        return { verb: 'click', target: m[1], recordedRole: 'link' };
    if ((m = step.match(/^点击「([^」]+)」选项$/)))
        return { verb: 'click', target: m[1], recordedRole: 'option' };
    if ((m = step.match(/^(在弹窗中)?点击「([^」]+)」字段的下拉框$/)))
        return {
            verb: 'click',
            target: m[2],
            recordedRole: 'fieldSelect',
            ...(m[1] && { scope: 'dialog' }),
        };
    if (
        (m = step.match(
            /^在(弹窗的)?「([^」]+)」(字段)?下拉框中随机选择，无法随机时使用录制值「([^」]+)」$/,
        ))
    )
        return {
            ...(m[3]
                ? { verb: 'click', recordedRole: 'fieldOption', field: m[2], target: m[4] }
                : { verb: 'select', locator: 'nativeSelect', target: m[2] }),
            optionGoal: '',
            recordedFallback: m[4],
            ...(m[1] && { scope: 'dialog' }),
        };
    if (
        (m = step.match(
            /^在(弹窗的)?「([^」]+)」字段下拉框中选择(?:任一可用选项|符合「([^」]+)」的选项)$/,
        ))
    )
        return {
            verb: 'click',
            recordedRole: 'fieldOption',
            field: m[2],
            optionGoal: m[3] || '',
            ...(m[1] && { scope: 'dialog' }),
        };
    if (
        (m = step.match(
            /^在(弹窗的)?「([^」]+)」下拉框中选择(?:任一可用选项|符合「([^」]+)」的选项)$/,
        ))
    )
        return {
            verb: 'select',
            target: m[2],
            locator: 'nativeSelect',
            optionGoal: m[3] || '',
            ...(m[1] && { scope: 'dialog' }),
        };
    if (
        (m = step.match(
            /^在(弹窗的)?「([^」]+)」字段中输入\s*(-?\d+)\s*到\s*(-?\d+)\s*之间的整数$/,
        ))
    )
        return {
            verb: 'fill',
            target: m[2],
            locator: 'formNumber',
            range: [Number(m[3]), Number(m[4])],
            ...(m[1] && { scope: 'dialog' }),
        };
    if ((m = step.match(/^在(弹窗的)?「([^」]+)」下拉框中选择「([^」]+)」$/)))
        return {
            verb: 'select',
            locator: 'nativeSelect',
            target: m[2],
            value: m[3],
            ...(m[1] && { scope: 'dialog' }),
        };
    if ((m = step.match(/^在(弹窗的)?「([^」]+)」字段下拉框中点击「([^」]+)」选项$/)))
        return {
            verb: 'click',
            target: m[3],
            recordedRole: 'fieldOption',
            field: m[2],
            ...(m[1] && { scope: 'dialog' }),
        };
    if ((m = step.match(/^切换到「([^」]+)」区域$/)))
        return { verb: 'click', target: m[1], recordedRole: 'area' };
    if ((m = step.match(/^在(弹窗的)?「([^」]+)」下拉框中搜索「([^」]+)」$/)))
        return {
            verb: 'fill',
            target: m[2],
            value: m[3],
            locator: 'selectSearch',
            ...(m[1] && { scope: 'dialog' }),
        };
    if ((m = step.match(/^清空(弹窗的)?「([^」]+)」下拉框的搜索内容$/)))
        return {
            verb: 'clear',
            target: m[2],
            locator: 'selectSearch',
            ...(m[1] && { scope: 'dialog' }),
        };
    if ((m = step.match(/^在弹窗中点击「([^」]+)」按钮$/)))
        return { verb: 'click', target: m[1], scope: 'dialog' };
    if ((m = step.match(/^在弹窗中点击标题为「([^」]+)」的卡片$/)))
        return { verb: 'click', target: m[1], scope: 'dialog', recordedRole: 'cardTitle' };
    if ((m = step.match(/^在弹窗的「([^」]+)」输入框中输入「([^」]*)」$/)))
        return { verb: 'fill', target: m[1], value: m[2], scope: 'dialog' };
    if ((m = step.match(/^清空弹窗的「([^」]+)」输入框$/)))
        return { verb: 'clear', target: m[1], scope: 'dialog' };
    if ((m = step.match(/^在(弹窗的)?「([^」]+)」字段中输入数值「([^」]*)」$/)))
        return {
            verb: 'fill',
            target: m[2],
            value: m[3],
            locator: 'formNumber',
            ...(m[1] && { scope: 'dialog' }),
        };
    if (/^(?:打开网址|访问网址|navigate to|open url)\s*/i.test(step)) {
        const target = step.match(/https?:\/\/\S+/)?.[0];
        return { verb: 'navigate', target: target?.replace(/[”」"]$/, '') };
    }
    if (
        (m = step.match(
            /^(?:在|向)?[“「"]?(.+?)[”」"]?(?:输入框|文本框|框)?(?:中|内)?(?:输入|填写|填入)\s*[“「"](.*)[”」"]$/,
        ))
    )
        return { verb: 'fill', target: m[1].replace(/^(?:在|向)/, ''), value: m[2] };
    if ((m = step.match(/^(?:fill|type into)\s+"([^"]+)"\s+(?:with\s+)?"([^"]*)"$/i)))
        return { verb: 'fill', target: m[1], value: m[2] };
    if (
        (m = step.match(
            /^(?:在)?[“「"]?(.+?)[”」"]?(?:下拉框|下拉列表)(?:中)?选择\s*[“「"](.*)[”」"]$/,
        ))
    )
        return { verb: 'select', target: m[1], value: m[2] };
    if ((m = step.match(/^select\s+"([^"]+)"\s+from\s+"([^"]+)"$/i)))
        return { verb: 'select', target: m[2], value: m[1] };
    if (/^(取消勾选|uncheck\b)/i.test(step))
        return { verb: 'uncheck', target: q[0] || step.replace(/^(取消勾选|uncheck)\s*/i, '') };
    if (/^(勾选|check\b)/i.test(step))
        return { verb: 'check', target: q[0] || step.replace(/^(勾选|check)\s*/i, '') };
    if (/^(清空|clear\b)/i.test(step))
        return {
            verb: 'clear',
            target: q[0] || step.replace(/^(清空|clear)\s*/i, '').replace(/输入框$/, ''),
        };
    if (/^(悬停|hover\b)/i.test(step))
        return {
            verb: 'hover',
            target: q[0] || step.replace(/^(悬停(?:在)?|hover(?: over)?)\s*/i, ''),
        };
    if (
        (m = step.match(
            /^(?:按下|press)\s*(Enter|Escape|Tab|ArrowDown|ArrowUp)(?:（(角色 ([a-z]+) 名称|标签|占位符|文本)(精确匹配|包含)「([^」]+)」）)?$/i,
        ))
    ) {
        const [, value, locator, role, match, target] = m;
        if (!locator) return { verb: 'press', value };
        return { verb: 'press', value, target, locator, role, exact: match === '精确匹配' };
    }
    if ((m = step.match(/^点击第\s*([1-9][0-9]{0,2}|1000)\s*个「([^」]+)」按钮$/)))
        return { verb: 'click', target: m[2], ordinal: Number(m[1]) };
    if (/^(点击|单击|再点击|切换|选择|进入|打开|click\b|open\b|go to\b)/i.test(step)) {
        const body = step.replace(
            /^(?:再点击|点击|单击|切换到?|选择|进入|打开|click(?: on)?|open|go to)\s*/i,
            '',
        );
        if (
            /[>＞→]/.test(body) ||
            /^(?:进入|go to\b)/i.test(step) ||
            /^(?:点击|单击|打开).+菜单(?:项)?$/.test(step) ||
            /^打开.*(?:页面|模块)$/.test(step)
        )
            return {
                verb: 'path',
                path: body.split(/\s*[>＞→]\s*/).map((part) =>
                    part
                        .replace(/(?:模块页面|页面|列表页|模块|菜单项?)$/, '')
                        .trim()
                        .replace(/^[“「『"]|[”」』"]$/g, '')
                        .trim(),
                ),
            };
        const target =
            q[0] || body.replace(/(?:按钮|页面|列表页|Tab(?:切回)?|标签页)$/i, '').trim();
        return { verb: 'click', target };
    }
    if (/^(查看|观察|检查|验证|确认|inspect\b|observe\b|verify\b)/i.test(step))
        return { verb: 'observe', target: step };
    if (/^在.+(?:查看|观察)/.test(step)) return { verb: 'observe', target: step };
    return { verb: 'unsupported', target: step };
}
export const actionLabels = {
    click: '点击按钮、链接、菜单或切换标签页',
    fill: '在输入框填写文字',
    select: '从下拉框中选择一个值',
    check: '勾选复选框',
    uncheck: '取消勾选复选框',
    clear: '清空输入框内容',
    hover: '将鼠标悬停在控件上',
    press: '按下键盘按键',
    observe: '查看页面内容，不改变页面',
    navigate: '访问明确的网址',
    path: '按菜单路径进入页面',
};
export const actionKeys = {
    click: '点击',
    fill: '填写',
    select: '选择',
    check: '勾选',
    uncheck: '取消勾选',
    clear: '清空',
    hover: '悬停',
    press: '按键',
    observe: '查看',
    navigate: '访问网址',
    path: '进入菜单',
};
export function actionCode(choice) {
    return Object.entries(actionKeys).find(([, v]) => v === choice)?.[0];
}
export function actionCriteria(spec) {
    const related =
        spec.verb === 'fill'
            ? ['fill', 'click', 'select']
            : spec.verb === 'select'
              ? ['select', 'fill', 'click']
              : ['check', 'uncheck'].includes(spec.verb)
                ? ['check', 'uncheck']
                : spec.verb === 'observe'
                  ? ['observe', 'click']
                  : spec.verb === 'clear'
                    ? ['clear', 'click', 'fill']
                    : spec.verb === 'path'
                      ? ['path', 'observe']
                      : spec.verb === 'navigate'
                        ? ['navigate', 'click']
                        : [spec.verb, 'observe', 'fill'];
    const t = spec.target || spec.path?.at(-1) || '',
        en = /[a-z]/i.test(t) && !/[\u4e00-\u9fff]/.test(t);
    const dynamic = en
        ? {
              click: 'Click ' + t,
              fill: 'Enter text in ' + t,
              select: 'Select an option in ' + t,
              check: 'Check ' + t,
              uncheck: 'Uncheck ' + t,
              clear: 'Clear ' + t,
              hover: 'Hover over ' + t,
              observe: 'View the page',
              press: 'Press a keyboard key',
              navigate: 'Open a URL',
              path: 'Navigate through menu items',
          }
        : {
              click: '点击' + t,
              fill: '在' + t + '输入框输入文字',
              select: '在' + t + '下拉框选择选项',
              check: '勾选' + t,
              uncheck: '取消勾选' + t,
              clear: '清空' + t,
              hover: '悬停在' + t,
              observe: '查看页面或列表',
              press: '按下键盘按键',
              navigate: '打开网址',
              path: '进入菜单页面',
          };
    const general = {
        fill: '在输入框填写文字',
        click: '点击按钮',
        select: '从下拉框选择一个值',
        observe: '查看页面或列表',
    };
    return Object.fromEntries(
        [...new Set(related)]
            .filter((k) => actionLabels[k])
            .map((k) => [
                actionKeys[k],
                !en && general[k] && !(spec.verb === 'click' && k === 'click')
                    ? general[k]
                    : dynamic[k],
            ])
            .concat([['停止', en ? 'Stop without performing any action' : '不执行']]),
    );
}
export const loginExpectation = '点击登录后离开登录页 URL';
export function expectation(text) {
    if (text === loginExpectation) return { kind: 'login' };
    const destination = text.match(/^已(到达录制页面|选中录制区域)「([^」]+)」$/);
    if (destination)
        return {
            kind: destination[1] === '到达录制页面' ? 'navigation-url' : 'navigation-area',
            target: destination[2],
        };
    if (text === createExpectation) return { kind: 'recorded-create' };
    const health = Object.entries(HEALTH_EXPECTATIONS).find(([, phrase]) => phrase === text);
    if (health) return { kind: 'health', category: health[0] };
    if (text === OPTIONAL_API_EXPECTATION) return { kind: 'health', category: 'api' };
    if (text === '录制设置的步骤预期全部满足') return { kind: 'recorded-checkpoints' };
    if (text === '登录表单可见') return { kind: 'login-form' };
    if (text === '业务结果待补充（录制时未设置预期）') return { kind: 'business-expectation' };
    let m;
    const q = quoted(text);
    if (
        (m = text.match(
            /^列表中「([^」]+)」列值为「([^」]+)」的唯一记录中「([^」]+)」列值为「([^」]*)」$/,
        ))
    )
        return {
            kind: 'exactRecord',
            column: m[1],
            value: m[2],
            fieldColumn: m[3],
            fieldValue: m[4],
            match: 'field',
        };
    if ((m = text.match(/^列表中「([^」]+)」列(存在|不存在)值为「([^」]+)」的(唯一)?记录$/)))
        return {
            kind: 'exactRecord',
            column: m[1],
            value: m[3],
            match: m[2] === '不存在' ? 'absent' : m[4] ? 'unique' : 'present',
        };
    if ((m = text.match(/^列表中「([^」]+)」列的全部记录值为「([^」]+)」$/)))
        return { kind: 'exactRecord', column: m[1], value: m[2], match: 'all' };
    if ((m = text.match(/^[「“"](.+)[」”"]按钮(?:置灰不可点击|置灰|不可点击|不可用)$/)))
        return { kind: 'disabled', target: m[1] };
    if ((m = text.match(/^悬浮提示[「“"](.+)[」”"]$/))) return { kind: 'tooltip', target: m[1] };
    if ((m = text.match(/^(页面|弹窗)?(?:展示|显示)[「“"](.+)[」”"]按钮$/)))
        return {
            kind: 'controlVisible',
            target: m[2],
            role: 'button',
            // 「页面」keeps the existing whole-page search. Only 「弹窗」is a container scope.
            ...(m[1] === '弹窗' ? { scope: '弹窗' } : {}),
        };
    if ((m = text.match(/^(?:右侧)?弹出(.+?)(?:弹窗|Modal|Drawer|抽屉)$/i)))
        return { kind: 'dialog', target: m[1] };
    if ((m = text.match(/^名称列固定在左侧，操作列固定在右侧$/)))
        return { kind: 'fixedColumns', left: '名称', right: '操作' };
    if ((m = text.match(/^(.+?)不展示(.+?)筛选条件$/)))
        return { kind: 'fieldAbsent', scope: m[1], target: m[2] };
    if ((m = text.match(/^(.+?)筛选区域展示[：:](.+)$/)))
        return {
            kind: 'fields',
            scope: m[1],
            targets: m[2].split(/[、，,]/).map((x) => ({
                name: x.replace(/输入框|下拉框/g, ''),
                role: x.includes('输入框') ? 'textbox' : 'combobox',
            })),
        };
    if ((m = text.match(/^(?:(.+?)列表|列表)(?:仅)?展示(.+?)状态的.+数据$/)))
        return {
            kind: 'columnValues',
            scope: m[1] || '',
            column: '状态',
            values: m[2].split(/和|、/),
        };
    if ((m = text.match(/^(.+?)列表展示(.+?)的数据$/)))
        return { kind: 'columnValues', scope: m[1], column: '状态', values: m[2].split(/和|、/) };
    if ((m = text.match(/^列表仅展示权限为(.+?)的.+数据$/)))
        return { kind: 'columnValues', column: '权限', values: [m[1]] };
    if (
        (m = text.match(
            /^(页面|列表|弹窗)?(?:不显示|不展示|不存在|不包含)\s*[“「"](.+)[”」"](?:文本|文案)?$/,
        ))
    )
        return { kind: 'absent', target: m[2], ...(m[1] ? { scope: m[1] } : {}) };
    if (
        (m = text.match(
            /^(页面|列表|弹窗)?(?:显示|展示|包含|出现)\s*[“「"](.+)[”」"](?:文本|文案)?$/,
        ))
    )
        return { kind: 'visible', target: m[2], ...(m[1] ? { scope: m[1] } : {}) };
    if ((m = text.match(/^(?:page\s+)?(?:shows|contains)\s+"(.+)"$/i)))
        return { kind: 'visible', target: m[1] };
    if ((m = text.match(/^"(.+)"\s+is\s+(empty|disabled|enabled|checked|selected)$/i)))
        return { kind: m[2].toLowerCase(), target: m[1] };
    if ((m = text.match(/^[“「"](.+)[”」"](?:输入框|字段)?(?:的值)?(?:为|等于)[“「"](.*)[”」"]$/)))
        return { kind: 'value', target: m[1], value: m[2] };
    if (
        (m = text.match(
            /^[“「"](.+)[”」"](?:输入框|字段|按钮|标签页|Tab|复选框)?(?:为|是|已|应|处于)?(空|清空|禁用|不可用|置灰|可用|勾选|选中)$/,
        ))
    )
        return {
            kind: {
                空: 'empty',
                清空: 'empty',
                禁用: 'disabled',
                不可用: 'disabled',
                置灰: 'disabled',
                可用: 'enabled',
                勾选: 'checked',
                选中: 'selected',
            }[m[2]],
            target: m[1],
        };
    if ((m = text.match(/^默认选中[「“"](.+)[」”"](?:Tab|标签页)?$/)))
        return { kind: 'selected', target: m[1] };
    if ((m = text.match(/^(?:列表页)?(?:展示|显示)(?:两个|2个)Tab[：:]\s*(.+)$/)))
        return { kind: 'tabs', targets: m[1].split(/[、，,]/).map((x) => x.trim()), count: 2 };
    if ((m = text.match(/^(?:列表|表格)(?:展示以下列|表头包含)[：:]\s*(.+)$/)))
        return { kind: 'columns', targets: m[1].split(/[、，,]/).map((x) => x.trim()) };
    if ((m = text.match(/^(?:列表|表格)(?:记录数|数据行数)(?:为|等于)\s*(\d+)$/)))
        return { kind: 'rowcount', value: Number(m[1]) };
    if ((m = text.match(/^(?:URL|网址)(?:包含|contains)\s*[“「"](.+)[”」"]$/i)))
        return { kind: 'url', target: m[1] };
    return { kind: 'unsupported', target: text };
}
