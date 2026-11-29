import { Halt } from './language.mjs';
import { committedSelection, stillMatched } from './replay-fields.mjs';
import { readCreateState } from './recorded-create.mjs';

export const missingClick = '待补录：可点击元素没有可识别的控件角色。';

// The workbook identifies neither the target nor its effect. Preserve that gap in
// the report even when subsequent recorded fields are independently verifiable.
export class MissingClickReview {
    fields = new Map();
    steps = [];
    async mark(page, ui, index, baseline) {
        const dialogs = page.locator(ui.dialog).filter({ visible: true });
        const count = await dialogs.count();
        if (count > 1)
            throw new Halt('录制步骤待补录', '有多个可见弹窗，无法确认未识别点击的操作范围。');
        if (this.steps.length) await this.checkScope(page, ui);
        else {
            this.inDialog = count === 1;
            this.scope = this.inDialog ? dialogs : page.locator('html');
            this.handle = await this.scope.elementHandle();
            this.url = page.url();
        }
        this.steps.push(index);
        this.confirmedAfterGap = false;
        this.unobservedEffect ||=
            !Array.isArray(baseline?.requests) ||
            baseline.requests.some((r) => !['GET', 'HEAD', 'OPTIONS'].includes(r.method));
    }
    async checkScope(page, ui) {
        const dialogs = page.locator(ui.dialog).filter({ visible: true });
        if (
            this.url !== page.url() ||
            (await dialogs.count()) !== Number(this.inDialog) ||
            !(await stillMatched(this.scope, this.handle))
        )
            throw new Halt(
                '录制步骤待补录',
                '未识别点击后页面或弹窗已变化，无法确认后续操作范围。',
            );
    }
    remember(kind, name, locator, value) {
        this.fields.set(JSON.stringify([kind, name]), { kind, name, locator, value });
        if (this.steps.length) this.confirmedAfterGap = true;
    }
    async allow(page, ui, spec) {
        await this.checkScope(page, ui);
        if (['observe', 'assertStep'].includes(spec.verb)) return;
        if ((spec.scope === 'dialog') === this.inDialog) {
            if (
                ['fieldSelect', 'fieldOption'].includes(spec.recordedRole) ||
                (['fill', 'clear', 'select'].includes(spec.verb) && (this.inDialog || spec.locator))
            )
                return;
            if (this.inDialog && spec.verifyCreate) {
                await this.checkSave(page, ui);
                return;
            }
        }
        throw new Halt('录制步骤待补录', '无法核实待补录点击对这一步的影响，已停止当前用例。');
    }
    async checkSave(page, ui) {
        const stop = (reason) => {
            throw new Halt('保存前提未验证', reason + '，已停在保存前。');
        };
        if (this.unobservedEffect || !this.confirmedAfterGap)
            stop('未取得点击的请求记录或后续字段的确认');
        for (const { kind, name, locator, value } of this.fields.values()) {
            const matched =
                (await locator.count()) === 1 &&
                (kind === 'selection'
                    ? (await locator.evaluate(committedSelection, value)) === 'matched'
                    : (await locator.inputValue()) === value);
            if (!matched) stop('无法核对字段「' + name + '」的当前值');
        }
        if (!(await this.scope.evaluate(completeForm, ui.form)))
            stop('仍有必填项或校验错误需要处理');
        const state = await page.evaluate(readCreateState, ui);
        if (
            state.invalid ||
            state.errors.length ||
            !state.tables.length ||
            !['id', 'name'].some(
                (k) =>
                    state.fields[k].length === 1 &&
                    state.tables.every(
                        (t) =>
                            t.total !== null &&
                            !t.rows.some((r) => r.ambiguous || r[k].includes(state.fields[k][0])),
                    ),
            )
        )
            stop('无法在保存前核实表单标识和列表状态');
    }
}

function completeForm(scope, form) {
    const visible = (el) =>
        el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
    if (
        [
            ...scope.querySelectorAll(
                ':invalid,[aria-invalid=true],.ant-form-item-has-error,.tntd-form-item-has-error,.el-form-item.is-error',
            ),
        ].some(visible)
    )
        return false;
    const required = [
        ...scope.querySelectorAll(
            '[aria-required=true],label[class$="-required"],label.ant-form-item-required,label.tntd-form-item-required,.el-form-item.is-required',
        ),
    ].filter(visible);
    return required.every((el) => {
        const item = el.closest(form.item) || el;
        const nodes = [
            item,
            ...item.querySelectorAll(
                'input,select,textarea,[role=checkbox],[class*="selection-item"],.ant-select-selection-selected-value,.ant-cascader-picker-label,.tntd-cascader-picker-label,.el-select__selected-item:not(.is-transparent)',
            ),
        ].filter(visible);
        return nodes.some((n) => {
            if (n.matches('input[type=checkbox],input[type=radio],[role=checkbox]'))
                return n.checked || n.getAttribute('aria-checked') === 'true';
            if (
                n.matches(
                    'select,textarea,input:not([type=hidden]):not([role=combobox]),input[role=combobox][readonly]',
                )
            )
                return Boolean(n.value.trim());
            return !n.matches('input') && n !== item && !!n.innerText.trim();
        });
    });
}
