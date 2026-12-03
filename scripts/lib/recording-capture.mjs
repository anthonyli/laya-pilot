import {
    authRoute,
    findRecordingAuth,
    rememberRecordingAuth,
    loginPasswordSelector,
} from './recording-auth.mjs';
import {
    loadAuthState,
    restoreSessionStorage,
    ensureAuthentication,
    pageRoute,
    saveAuthState,
} from './auth-state.mjs';
import { readCreateState, compareCreateStates } from './recorded-create.mjs';
import {
    passwordSignals,
    passwordForm,
    resolvePasswordField,
} from './recording-password-fields.mjs';
import { loginFormProbe } from './login-form.mjs';
import { passwordFormGroups } from './recorded-password-input.mjs';
import {
    textControlSelector,
    popupControls,
    watchPasswordVisibility,
    matchRowControl,
} from './recorded-custom-click.mjs';
import { randomBytes } from 'node:crypto';
import { resolveUiAdapters, validateUiAdapterSelectors } from './ui-adapters.mjs';
import { selectOptionName } from './ui-adapter-select.mjs';
import { editorPoint, editorKeys, treeNodePath } from './recorded-editor.mjs';
import { formItemLabel, onlyExpandedSelect, selectSelectors } from './recorded-select.mjs';
import {
    navigationScope,
    iconClassPattern,
    readNavigationIconClass,
    iconOwner,
    declaredIconName,
} from './recorded-navigation.mjs';
import { setTimeout as delay } from 'node:timers/promises';

import { installClickTasks, trackClickRequests } from './click-requests.mjs';

const maximumActions = 300;
const observationMs = 2200;
const minimumObservationMs = 600;
const sensitive =
    /pass(?:word|wd)?|token|secret|api.?key|cookie|authorization|密码|口令|密钥|验证码/i;

function recordableUrl(value, origin) {
    try {
        const url = new URL(value);
        if (url.origin !== origin || url.username || url.password) return '';
        const hashQuery = url.hash.slice(1).split('?').at(-1);
        const keys = [...url.searchParams.keys(), ...new URLSearchParams(hashQuery).keys()];
        if (keys.some((key) => sensitive.test(key) || /credential/i.test(key))) return '';
        if (
            /auth|callback|signin|sso/i.test(url.pathname + url.hash.split('?')[0]) &&
            keys.some((key) => /^(code|state)$/i.test(key))
        )
            return '';
        if (sensitive.test(url.hash.split('?')[1] || '')) return '';
        return url.href;
    } catch {
        return '';
    }
}

// This function is serialized into the recording browser by Playwright.
function installRecorder(
    {
        origin,
        binding,
        snapshotKey,
        credentialBinding,
        credentialNonce,
        loginAsSetup,
        loginPasswordSelector,
        navigationScope,
        iconClassSource,
        dialogSelector,
        cardTitleSelector,
        textControlSelector,
        popupControls,
        selectMarkup,
        createUi,
    },
    iconOwner,
    declaredIconName,
    formItemLabel,
    onlyExpandedSelect,
    selectOptionName,
    editorPoint,
    editorKeys,
    treeNodePath,
    readNavigationIconClass,
    readCreateState,
    compareCreateStates,
    passwordSignals,
    passwordFormGroups,
    watchPasswordVisibility,
    matchRowControl,
    hasLoginForm,
) {
    if (location.origin !== origin || globalThis[snapshotKey]) return;
    const actionControls =
        'button, a[href], input:not([type=hidden]), textarea, select, summary, [contenteditable=true], [role=button], [role=link], [role=tab], [role=checkbox], [role=radio], [role=switch], [role=menuitem], [role=option], [role=combobox]';
    const tableSelector = 'table, [role=table], [role=grid], [role=treegrid]';
    const rowSelector = 'tr, [role=row]';
    const cellSelector = 'td, [role=cell], [role=gridcell], [role=rowheader]';
    const maximumRows = 30;
    const toolAttribute = 'data-laya-recording-tools';
    const otpField =
        /one[-_ ]?time|(?:^|[^a-z])(?:otp|mfa|2fa|totp)(?:[^a-z]|$)|verification.?code|authenticator.?code|captcha|验证码|动态(?:码|口令)/i;
    const secretField =
        /pass(?:word|wd)?|token|secret|api.?key|cookie|authorization|密码|口令|密钥|验证码/i;
    const labelled = (element, attribute) =>
        (element.getAttribute(attribute) || '')
            .split(/\s+/)
            .map((id) => visibleText(element.getRootNode().getElementById(id)))
            .filter(Boolean)
            .join(' ');
    function text(value) {
        return (value || '').trim().replace(/\s+/g, ' ').slice(0, 180);
    }
    function visibleText(element) {
        return text(element?.innerText || element?.textContent);
    }
    function visible(element) {
        return (
            element.getClientRects().length > 0 &&
            getComputedStyle(element).visibility === 'visible' &&
            !element.closest('[aria-hidden=true], [inert]')
        );
    }
    function visibleElements(scope, selector) {
        return [...scope.querySelectorAll(selector)].filter(visible);
    }
    function namedDialogCard(element) {
        const dialog = element?.closest(dialogSelector);
        if (!dialog || visibleElements(document, dialogSelector).length !== 1) return null;
        const titles = visibleElements(dialog, cardTitleSelector);
        const clicked = titles.filter((title) => title.parentElement.contains(element));
        if (clicked.length !== 1 || getComputedStyle(clicked[0].parentElement).cursor !== 'pointer')
            return null;
        const name = visibleText(clicked[0]);
        if (
            !name ||
            name.length >= 180 ||
            titles.filter((title) => visibleText(title) === name).length !== 1
        )
            return null;
        return { role: 'button', locator: 'cardTitle', scope: '弹窗', name };
    }
    const tooltipNames = () => visibleElements(document, '[role=tooltip]').map(visibleText);
    let hoveredIcon, hoverIconClass;
    let previousTips = [];
    addEventListener(
        'pointerover',
        (event) => {
            const el = event.composedPath()[0];
            if (!event.isTrusted || !(el instanceof Element)) return;
            const owner = iconOwner(el);
            if (owner !== hoveredIcon) {
                hoveredIcon = owner;
                hoverIconClass = owner && navigationIconClass(el);
                previousTips = owner ? tooltipNames() : [];
            }
        },
        true,
    );
    function namedIcon(el) {
        const owner = iconOwner(el);
        if (!owner || !owner.contains(el) || text(owner.innerText)) return null;
        const tips = owner === hoveredIcon ? tooltipNames() : [];
        const label = declaredIconName(owner);
        const name =
            label && !/^(?:icon|图标)\s*[:：]/i.test(label)
                ? label
                : tips.length === 1 && !previousTips.includes(tips[0]) && tips[0];
        if (!name || name.length > 100 || /^(?:icon|图标)\s*[:：]/i.test(name)) return null;
        const nav = !!owner.closest(navigationScope) && !owner.closest(rowSelector);
        return targetFor(owner, {
            role: nav ? 'navigation' : 'button',
            name,
            locator: nav ? 'namedNavIcon' : 'namedIcon',
            ...(nav && {
                iconClass:
                    (owner === hoveredIcon && hoverIconClass) ||
                    navigationIconClass(el) ||
                    undefined,
            }),
        });
    }
    function navigationIconClass(clicked) {
        return readNavigationIconClass(clicked, { navigationScope, iconClassSource });
    }
    function navigationIcon(clicked) {
        const iconClass = navigationIconClass(clicked);
        if (!iconClass) return null;
        const links = visibleElements(document, 'a[href], [role=link]');
        if (links.length > 160) return null;
        return { iconClass, visibleLinks: links.map((el) => identify(el)?.name) };
    }
    function identify(element) {
        const tag = element.tagName.toLowerCase();
        const type = element.getAttribute('type') || '';
        const role =
            element.getAttribute('role') ||
            {
                a: 'link',
                button: 'button',
                summary: 'button',
                textarea: 'textbox',
                select: 'combobox',
                input: ['checkbox', 'radio'].includes(type)
                    ? type
                    : ['button', 'submit', 'reset'].includes(type)
                      ? 'button'
                      : 'textbox',
            }[tag] ||
            (element.isContentEditable ? 'textbox' : '');
        const label = text(
            [...(element.labels || [])].map(visibleText).join(' ') ||
                labelled(element, 'aria-labelledby') ||
                element.getAttribute('aria-label'),
        );
        const placeholder = text(element.getAttribute('placeholder'));
        if (element.matches(selectMarkup.searchInput)) {
            const name = label || formItemLabel(element, selectMarkup) || placeholder;
            if (name) return { role, name, locator: 'selectSearch' };
        }
        if (
            element.matches('input[type=number],input[role=spinbutton]') &&
            !element.closest(tableSelector)
        ) {
            const item = element.closest(selectMarkup.item);
            const itemName = item && formItemLabel(element, selectMarkup);
            if (itemName) {
                const container = item.closest(dialogSelector) || document;
                if (
                    visibleElements(item, 'input[type=number],input[role=spinbutton]').length ===
                        1 &&
                    visibleElements(container, selectMarkup.item).filter(
                        (el) => formItemLabel(el, selectMarkup) === itemName,
                    ).length === 1
                )
                    return { role: 'spinbutton', name: itemName, locator: 'formNumber' };
                if (!label) return null;
            }
        }
        const field = ['textbox', 'combobox'].includes(role);
        const name =
            label ||
            (field ? placeholder : visibleText(element)) ||
            text(element.getAttribute('title')) ||
            (tag === 'input' && role === 'button' ? text(element.value) : '');
        if (!role || !name) return null;
        if (
            role === 'button' &&
            element.getAttribute('aria-label') === name &&
            visibleElements(
                element.closest(dialogSelector) || document,
                'button,[role=button]',
            ).some((peer) => peer !== element && visibleText(peer) === name)
        )
            return { role, name, locator: 'labelledButton' };
        if (
            role === 'button' &&
            !label &&
            name === visibleText(element) &&
            element.querySelector('i[aria-label^="icon:" i], svg[aria-label^="icon:" i]')
        )
            return { role, name, locator: 'buttonText' };
        const locator = field && label ? 'label' : field && placeholder ? 'placeholder' : 'role';
        return { role, name, locator };
    }
    const knownPasswordFields = new WeakSet();
    addEventListener(
        'focusin',
        (event) => {
            if (event.target instanceof HTMLInputElement && event.target.type === 'password')
                knownPasswordFields.add(event.target);
        },
        true,
    );
    function passwordField(element) {
        if (!(element instanceof HTMLInputElement)) return false;
        if (element.matches(loginPasswordSelector)) knownPasswordFields.add(element);
        return knownPasswordFields.has(element);
    }
    function privateField(element, target) {
        return (
            passwordField(element) ||
            ['file', 'hidden'].includes(element.type) ||
            /(?:current-password|new-password|one-time-code|cc-)/i.test(
                element.autocomplete || '',
            ) ||
            otpField.test(
                [element.id, element.name, target?.name, element.placeholder].join(' '),
            ) ||
            secretField.test(target?.name || '') ||
            secretField.test(element.name || '')
        );
    }
    function passwordFormAt(element) {
        if (!(element instanceof HTMLInputElement)) return;
        const group = passwordFormGroups(knownPasswordFields).find(({ fields }) =>
            fields.includes(element),
        );
        if (!group || group.fields.length > 16) return;
        const { scope, fields } = group;
        const position = fields.indexOf(element) + 1;
        const identity = visibleElements(
            scope,
            'input:not([type]),input[type=text],input[type=email]',
        ).some(
            (el) =>
                !fields.includes(el) &&
                /account|user|email|账号|账户|邮箱|用户名/i.test(
                    [el.name, el.autocomplete, identify(el)?.name].join(' '),
                ),
        );
        const buttons = visibleElements(scope, 'button,[role=button],input[type=submit]').filter(
            (el) => !el.closest('[' + toolAttribute + ']'),
        );
        return {
            position,
            fields: fields.map((el) =>
                passwordSignals(
                    [
                        el.autocomplete,
                        el.name,
                        el.id,
                        identify(el)?.name,
                        el.placeholder,
                        formItemLabel(el, selectMarkup),
                    ].join(' '),
                ),
            ),
            form: passwordSignals(buttons.map((el) => identify(el)?.name).join(' ')),
            hasIdentity: identity,
        };
    }
    function validationRules(element) {
        if (
            element.matches(':disabled,[aria-disabled=true]') ||
            (element.readOnly && !element.matches('[role=combobox]'))
        )
            return;
        const item = element.closest(selectMarkup.item);
        const required =
            element.required ||
            element.matches('[aria-required=true]') ||
            item?.matches('.is-required') ||
            item?.querySelector(
                'label.ant-form-item-required,label.tntd-form-item-required,[aria-required=true]',
            );
        const rules = {};
        if (required) rules.required = true;
        for (const key of ['min', 'max', 'minlength', 'maxlength', 'pattern']) {
            const value = element.getAttribute(key);
            if (value && value.length <= 160) rules[key] = value;
        }
        if (['email', 'url'].includes(element.type)) rules.type = element.type;
        if (Object.keys(rules).length || item || element.form || element.closest(dialogSelector)) {
            rules.form = scopeName(
                element.form || element.closest(dialogSelector) || item || element.parentElement,
            );
            return rules;
        }
    }
    function headers(table) {
        return visibleElements(table, 'th:not([scope=row]), [role=columnheader]')
            .filter((element) => element.closest(tableSelector) === table)
            .slice(0, 10)
            .map(visibleText);
    }
    function rowCells(row, names) {
        return visibleElements(row, cellSelector)
            .filter((element) => element.closest(rowSelector) === row)
            .slice(0, 10)
            .map((element, index) =>
                secretField.test(names[index] || '') ? '' : visibleText(element),
            );
    }
    function scopeName(element) {
        return (
            labelled(element, 'aria-labelledby') ||
            text(element.getAttribute('aria-label')) ||
            visibleText(element.querySelector('caption, h1, h2, h3, [role=heading]'))
        );
    }
    function moduleHeading(table, headings) {
        if (!table) return '';
        for (let parent = table.parentElement; parent; parent = parent.parentElement) {
            const heading = headings.findLast(
                (candidate) =>
                    parent.contains(candidate) &&
                    candidate.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING,
            );
            if (heading) return visibleText(heading);
        }
        return '';
    }
    function state() {
        const tables = visibleElements(document, tableSelector);
        const headings = visibleElements(document, 'h1, h2, h3, [role=heading]').slice(0, 12);
        const currentModule = tables.length === 1 ? moduleHeading(tables[0], headings) : '';
        const rows = [];
        let rowsComplete =
            tables.length <= 3 &&
            !visibleElements(
                document,
                '.ant-pagination, .el-pagination, [aria-label="pagination" i], [aria-label="分页"]',
            ).length;
        for (const table of tables.slice(0, 3)) {
            const names = headers(table);
            const dataRows = visibleElements(table, rowSelector).filter(
                (row) => row.closest(tableSelector) === table && row.querySelector(cellSelector),
            );
            if (dataRows.length + rows.length > maximumRows) rowsComplete = false;
            const rowCount = Number(table.getAttribute('aria-rowcount'));
            if (rowCount < 0 || rowCount > dataRows.length + 1) rowsComplete = false;
            const scope = scopeName(table);
            for (const row of dataRows.slice(0, maximumRows - rows.length)) {
                const cells = rowCells(row, names);
                rows.push({
                    text: cells.filter(Boolean).join(' '),
                    cells,
                    ...(scope && { scope }),
                });
            }
        }
        const messages = visibleElements(
            document,
            '[role=alert], [role=status], [aria-live=polite], [aria-live=assertive], .ant-message-notice, .el-message',
        )
            .slice(0, 16)
            .map((element) => ({
                role: element.getAttribute('role') || 'status',
                text: visibleText(element),
            }))
            .filter((message) => message.text);
        return {
            url: location.href,
            ...(hasLoginForm() && { loginFormVisible: true }),
            tableCount: tables.length,
            headers: tables.length === 1 ? headers(tables[0]) : [],
            rows,
            rowsComplete,
            dialogs: visibleElements(document, dialogSelector).slice(0, 4).map(scopeName),
            messages,
            fields: visibleElements(document, 'input:not([type=hidden]), textarea, select')
                .slice(0, 30)
                .map((element) => ({
                    element,
                    target: identify(element) || { name: formItemLabel(element, selectMarkup) },
                }))
                .filter(({ element, target }) => target.name && !privateField(element, target))
                .map(({ element, target }) => ({
                    name: target.name,
                    validation: validationRules(element),
                    ...(entered.has(element) && {
                        value: String(element.value || '').slice(0, 500),
                    }),
                })),
            headings: [...new Set([currentModule, ...headings.map(visibleText)].filter(Boolean))],
            selectedTabs: visibleElements(document, '[role=tab][aria-selected=true]')
                .map((element) => identify(element)?.name)
                .filter(Boolean)
                .slice(0, 12),
            errors: messages
                .filter((message) =>
                    /失败|错误|无效|error\b|failed|invalid|denied/i.test(message.text),
                )
                .map((message) => message.text),
        };
    }
    const entered = new WeakSet();
    const beforeInput = new WeakMap();
    function targetFor(element, target = identify(element)) {
        if (!target) return null;
        if (target.role === 'textbox') {
            const pattern = element.getAttribute('pattern');
            if (element.type) target.inputType = element.type;
            if (element.maxLength > 0) target.maxLength = element.maxLength;
            if (pattern && pattern.length <= 180) target.pattern = pattern;
        }
        const table = element.closest(tableSelector);
        const row = element.closest(rowSelector);
        if (table && row) {
            const names = headers(table);
            const rowLabel = rowCells(row, names)[0];
            const matching =
                rowLabel &&
                names[0] &&
                !/^(?:#|no\.?|序号|行号)$/i.test(names[0]) &&
                visibleElements(table, rowSelector).filter(
                    (entry) =>
                        entry.closest(tableSelector) === table &&
                        rowCells(entry, names)[0] === rowLabel,
                );
            if (matching?.length === 1) {
                target.row = rowLabel;
                target.rowHeader = names[0];
            } else target.rowAmbiguous = true;
            const scope = scopeName(table);
            if (scope) target.scope = scope;
        } else {
            const dialog = element.closest(dialogSelector);
            if (dialog) target.scope = '弹窗';
        }
        return target;
    }
    let openedField;
    let calendarField;
    function componentClick(el) {
        const calendar = el.closest('.ant-calendar,.ant-picker-dropdown');
        if (calendar && calendarField) {
            const cell = el.closest('td[title]');
            if (cell) {
                const raw = cell.title;
                const parts = raw.match(/^(\d{4})[-年](\d{1,2})[-月](\d{1,2})日?$/);
                let date = parts
                    ? parts
                          .slice(1)
                          .map((v) => v.padStart(2, '0'))
                          .join('-')
                    : null;
                if (!date && /^[A-Za-z]+ \d{1,2}, \d{4}$/.test(raw)) {
                    const parsed = new Date(raw);
                    if (Number.isFinite(+parsed))
                        date = [parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate()]
                            .map((n) => String(n).padStart(2, '0'))
                            .join('-');
                }
                if (
                    !date ||
                    cell.closest(
                        '[aria-disabled=true],.ant-calendar-disabled-cell,.ant-picker-cell-disabled',
                    )
                )
                    return false;
                emit({ kind: 'click', target: calendarField, value: date });
                calendarField = null;
                return true;
            }
            return !!el.closest(
                '.ant-calendar-prev-year-btn,.ant-calendar-next-year-btn,.ant-calendar-prev-month-btn,.ant-calendar-next-month-btn,.ant-picker-header button',
            );
        }
        calendarField = null;
        const picker = el.closest('.ant-calendar-picker,.ant-picker');
        const remove = el.closest(
            '.ant-select-selection__choice__remove,.ant-select-selection-item-remove',
        );
        if (picker || remove) {
            const name = formItemLabel(el, selectMarkup);
            if (!name || el.closest(rowSelector)) return false;
            const target = targetFor(el, {
                role: picker ? 'textbox' : 'combobox',
                name,
                locator: picker ? 'pickDate' : 'removeTag',
            });
            if (picker) {
                calendarField = target;
                return true;
            }
            const tag = remove.closest('.ant-select-selection__choice,.ant-select-selection-item');
            const value = text(
                tag?.querySelector(
                    '.ant-select-selection__choice__content,.ant-select-selection-item-content',
                )?.textContent,
            );
            if (!value) return false;
            emit({ kind: 'click', target, value });
            return true;
        }
        if (
            openedField &&
            el.closest(dialogSelector) &&
            el.matches('div,section,form,h1,h2,h3') &&
            !el.closest(
                selectMarkup.popup + ',' + selectMarkup.item + ',button,a,[role=button],[onclick]',
            ) &&
            !text(el.childElementCount ? '' : el.textContent)
        ) {
            emit({ kind: 'click', target: { ...openedField.target, locator: 'closeSelect' } });
            openedField = null;
            return true;
        }
        return false;
    }
    function comboboxName(element) {
        return text(
            labelled(element, 'aria-labelledby') ||
                element.getAttribute('aria-label') ||
                [...(element.labels || [])].map(visibleText).join(' ') ||
                element.getAttribute('title'),
        );
    }
    function recordSelectClick(clicked) {
        const option = clicked.closest(selectMarkup.option);
        if (
            option &&
            !option.matches('option') &&
            option.closest(selectMarkup.popup + ',[role=listbox]')
        ) {
            const field = openedField;
            openedField = null;
            const childControl = clicked.closest('button, a[href], input, [role=button]');
            if (childControl && childControl !== option && option.contains(childControl))
                return false;
            const optionName = selectOptionName;
            const name = optionName(option);
            if (
                !option.getClientRects().length ||
                option.closest('[inert],[aria-hidden=true],[aria-disabled=true]') ||
                getComputedStyle(option).visibility !== 'visible'
            )
                return false;
            const popup = option.closest(selectMarkup.popup) || option.closest('[role=listbox]');
            if (
                name &&
                visibleElements(popup, selectMarkup.option).filter((el) => optionName(el) === name)
                    .length !== 1
            ) {
                emit({
                    kind: 'unsupported',
                    reason: `展开列表中有多个同名选项「${name}」，无法唯一回放。`,
                });
                return true;
            }
            const target = targetFor(option, { role: 'option', name, locator: 'selectOption' });
            if (
                option.matches('[aria-haspopup=true],[aria-expanded]') ||
                [...option.classList].some((c) => c.endsWith('-cascader-menu-item-expand'))
            )
                target.branch = true;
            if (field && field.control.isConnected) {
                const aria = field.control.matches('[aria-controls],[aria-owns]')
                    ? field.control
                    : field.control.querySelector('[aria-controls],[aria-owns]');
                const owned = [aria?.getAttribute('aria-controls'), aria?.getAttribute('aria-owns')]
                    .filter(Boolean)
                    .join(' ')
                    .split(/\s+/)
                    .map((id) => id && document.getElementById(id))
                    .filter(Boolean);
                const uniquePopup =
                    !owned.length &&
                    onlyExpandedSelect(field.control) &&
                    visibleElements(document, selectMarkup.popup).length === 1 &&
                    popup.matches(selectMarkup.popup);
                if (
                    field.item?.contains(option) ||
                    uniquePopup ||
                    owned.some(
                        (node) => node === popup || popup.contains(node) || node.contains(option),
                    )
                ) {
                    target.field = field.target;
                    openedField = field;
                }
            }
            if (!name) {
                if (!target.field || target.branch || target.field.row || target.rowAmbiguous)
                    return false;
                target.anyOption = true;
            }
            if (!target.field) {
                const scope =
                    option.closest(rowSelector) || option.closest(dialogSelector) || document;
                if (
                    visibleElements(scope, selectMarkup.option).filter(
                        (el) => optionName(el) === name,
                    ).length !== 1
                ) {
                    emit({
                        kind: 'unsupported',
                        reason: `多个列表含有「${name}」选项，无法确定所属字段。`,
                    });
                    return true;
                }
            }
            if (target.rowAmbiguous) return false;
            emit({ kind: 'click', target });
            return true;
        }
        openedField = null;
        const semantic = clicked.closest('[role=combobox]:not(select)');
        const button = clicked.closest('button,[role=button]');
        if (
            clicked.closest('select,option,[role=listbox],' + selectMarkup.popup) ||
            (button && button !== semantic) ||
            (selectMarkup.ignore && clicked.closest(selectMarkup.ignore))
        )
            return false;
        const shell = clicked.closest(selectMarkup.shell) || clicked.closest(selectMarkup.trigger);
        if (!shell) return false;
        const item = shell.closest(selectMarkup.item);
        const container = shell.closest(rowSelector) || shell.closest(dialogSelector) || document;
        const formName = item && formItemLabel(item, selectMarkup);
        const name = formName || (semantic && comboboxName(semantic));
        if (!name) {
            if (!semantic) return false;
            emit({ kind: 'unsupported', reason: '下拉框缺少可唯一回放的字段名称。' });
            return true;
        }
        const fields = visibleElements(container, selectMarkup.item).filter(
            (candidate) => formItemLabel(candidate, selectMarkup) === name,
        );
        const controls = visibleElements(container, selectMarkup.trigger).filter(
            (candidate) =>
                (candidate.matches('[role=combobox]') && comboboxName(candidate) === name) ||
                fields.some((field) => field.contains(candidate)),
        );
        if (controls.length !== 1 || !shell.contains(controls[0])) {
            emit({ kind: 'unsupported', reason: `字段「${name}」的下拉框无法唯一定位。` });
            return true;
        }
        const target = targetFor(controls[0], { role: 'combobox', name, locator: 'fieldSelect' });
        if (target.rowAmbiguous) {
            emit({ kind: 'unsupported', reason: `无法唯一定位「${name}」下拉框所在的行。` });
            return true;
        }
        emit({ kind: 'click', target });
        openedField = { control: controls[0], item, target };
        return true;
    }
    let beforeSave;
    const controlClicks = new WeakMap();
    const formControls = new WeakMap();
    let nextControl = 0;
    function controlId(element) {
        if (!element) return null;
        if (!formControls.has(element)) formControls.set(element, documentId + ':' + ++nextControl);
        return formControls.get(element);
    }
    function emit(action, before = state()) {
        if (
            action.kind === 'click' &&
            action.target?.role === 'button' &&
            /^(save|submit|保存|提交|保存并关闭)$/i.test(action.target.name)
        )
            beforeSave = readCreateState(createUi);
        const clickAt =
            window.event?.type === 'click'
                ? performance.timeOrigin + window.event.timeStamp
                : controlClicks.get(window.event?.target);
        const source = window.event?.composedPath()[0];
        const formControl =
            loginAsSetup &&
            source instanceof Element &&
            source.closest('input,button,[role=button]');
        return globalThis[binding]({
            ...action,
            before,
            clickAt,
            loginControl: controlId(formControl),
        }).catch(() => false);
    }
    // Passwords travel only over the private binding. A committed field edit is staged
    // in memory before navigation. Only a trusted submission can claim that draft.
    const documentId = Array.from(crypto.getRandomValues(new Uint32Array(3))).join('-');
    let draft;
    let draftVersion = 0;
    function noteLogin(source, submitted, submitter) {
        if (!credentialBinding || !(source instanceof Element)) return;
        const form = source.form || source.closest('form');
        const scope = form || document;
        const secrets = visibleElements(scope, 'input').filter(
            (el) => passwordField(el) || /one-time-code/i.test(el.autocomplete),
        );
        if (!secrets.length || (!submitted && !source.matches('input'))) return;
        const passwords = secrets.filter(
            (el) =>
                passwordField(el) &&
                !otpField.test(
                    [el.id, el.name, el.autocomplete, el.placeholder, identify(el)?.name].join(' '),
                ),
        );
        const password = passwords.length === 1 ? passwords[0] : null;
        const login = /^(?:登\s*录|log\s*in|sign\s*in)$/i;
        const buttons = visibleElements(
            scope,
            'button,input[type=submit],input[type=button],[role=button]',
        );
        const named = buttons.filter((el) => login.test(identify(el)?.name || ''));
        const submit = submitter || (named.length === 1 ? named[0] : undefined);
        const purpose = [
            location.pathname,
            location.hash.split('?')[0],
            form?.getAttribute('action'),
            submit && identify(submit)?.name,
        ].join(' ');
        // Never mistake registration, password changes or a different form for a login.
        if (
            passwords.length > 1 ||
            secrets.some((el) => /new-password/i.test(el.autocomplete)) ||
            /sign[-_/ ]?up|register|registration|(?:reset|change|forgot|recover)[-_/ ]?(?:password|passwd)|(?:password|passwd)[-_/ ]?(?:reset|change)|注册|(?:重置|修改|找回)密码/i.test(
                purpose,
            ) ||
            (password?.form && password.form !== form) ||
            (!named.length &&
                !/login|signin|sign-in|登录/i.test(location.pathname + location.hash) &&
                password?.autocomplete !== 'current-password')
        )
            return;
        const fields = visibleElements(
            scope,
            'input:not([type]),input[type=text],input[type=email],input[autocomplete=username]',
        ).filter((el) => !privateField(el, identify(el)) && el.value);
        const accounts = fields.filter((el) =>
            /account|user|email|账号|账户|邮箱|用户名/i.test(
                [el.name, el.autocomplete, identify(el)?.name].join(' '),
            ),
        );
        const candidates = accounts.length ? accounts : fields;
        const field = candidates.length === 1 ? candidates[0] : null;
        if (!submitted && source !== password && source !== field) return;
        const account = field?.value;
        const value = password?.value;
        const send = (event) => {
            void globalThis[credentialBinding]({
                ...event,
                nonce: credentialNonce,
                documentId,
                url: location.href,
            }).catch(() => {});
        };
        let key;
        if (value && account) {
            if (
                !draft ||
                draft.password !== value ||
                draft.account !== account ||
                draft.field !== password
            ) {
                draft = { password: value, account, field: password, key: ++draftVersion };
                send({ kind: 'draft', key: draft.key, account, password: value });
            }
            key = draft.key;
        } else if (!submitted) {
            draft = undefined;
            send({ kind: 'discard' });
        }
        if (!submitted) return;
        const recipe = {};
        for (const [key, el] of Object.entries({ account: field, password, submit })) {
            if (!el) continue;
            const target = identify(el);
            if (
                !target?.name ||
                !['label', 'placeholder', 'role'].includes(target.locator) ||
                (value && target.name.includes(value))
            )
                continue;
            const peers = visibleElements(document, actionControls).filter((peer) => {
                const other = identify(peer);
                return (
                    other?.locator === target.locator &&
                    other.name === target.name &&
                    (target.locator !== 'role' || target.role === other.role)
                );
            });
            if (peers.length === 1)
                recipe[key] = {
                    kind: target.locator,
                    name: target.name,
                    ...(target.locator === 'role' && { role: target.role }),
                };
        }
        send({
            kind: 'submit',
            key,
            account,
            recipe,
            ...(loginAsSetup && {
                controls: [field, password, submit].filter(Boolean).map(controlId),
            }),
            publicLabels: visibleElements(
                document,
                'a[href],[role=tab],h1,h2,[role=heading],button',
            )
                .slice(0, 64)
                .map((el) => text(el.getAttribute('aria-label') || el.textContent)),
        });
    }
    function rowClick(clicked) {
        const row = clicked.closest(rowSelector);
        if (!row || !row.closest(tableSelector)) return null;
        const owner = matchRowControl(null, clicked);
        if (!owner || owner.closest(':disabled,[aria-disabled=true]')) return null;
        const by =
            ['aria-label', 'title'].find((attr) => owner.getAttribute(attr)?.trim()) || 'text';
        const name = (by === 'text' ? owner.innerText : owner.getAttribute(by))
            ?.trim()
            .replace(/\s+/g, ' ');
        if (!name || name.length >= 180) return null;
        const keys = ['data-row-key', 'data-id', 'data-key'];
        const identities = keys
            // A numeric row key may be the current array index after sorting.
            .filter((key) => row.getAttribute(key) && !/^\d+$/.test(row.getAttribute(key)))
            .map((key) => ({ key, value: row.getAttribute(key) }));
        if (!identities.length) {
            const names = headers(row.closest(tableSelector));
            rowCells(row, names).forEach((value, index) => {
                if (names[index] && !/^(?:#|no\.?|序号|行号)$/i.test(names[index]))
                    identities.push({ key: 'cell', value });
            });
        }
        for (const { key, value } of identities) {
            if (!value || value.length >= 180) continue;
            const spec = { key, value, by, name };
            if (matchRowControl(spec) === owner)
                return {
                    locator: 'rowControl',
                    role: owner.matches('a,[role=link]') ? 'link' : 'button',
                    name,
                    rowControl: spec,
                };
        }
        return null;
    }
    function record(action, element, before) {
        const target = targetFor(element);
        if (!target || target.rowAmbiguous) {
            emit({ kind: 'unsupported', reason: '操作目标缺少唯一可回放的名称或记录。' }, before);
        } else emit({ ...action, target }, before);
    }
    globalThis[snapshotKey] = state;
    if (window === window.top)
        addEventListener('focus', (event) => {
            if (event.isTrusted && event.target === window) emit({ kind: 'focusTab' });
        });
    if (window !== window.top) {
        addEventListener(
            'click',
            (event) => {
                if (event.isTrusted)
                    emit({ kind: 'unsupported', reason: '当前录制无法定位内嵌页面的操作。' });
            },
            true,
        );
        return;
    }
    addEventListener(
        'change',
        (event) => {
            if (event.isTrusted) noteLogin(event.target, false);
        },
        true,
    );
    addEventListener(
        'submit',
        (event) => {
            if (event.isTrusted) noteLogin(event.target, true, event.submitter);
        },
        true,
    );
    let mark = null;
    let lastEnter = -1000;
    // One placeholder per field edit; even the password length must stay private.
    const redactedInputs = new WeakSet();
    const editorInput = (el) =>
        el?.matches?.('.monaco-editor textarea.inputarea') && !privateField(el, identify(el));
    function editorAction(operation, root) {
        if (operation.type === 'text' && operation.value.length > 4096)
            emit({ kind: 'unsupported', reason: '编辑器输入超出可录制长度。' });
        else if (
            root &&
            (visibleElements(document, '.monaco-editor').length !== 1 || !visible(root))
        )
            emit({ kind: 'unsupported', reason: '无法唯一定位可见的 Monaco 编辑器。' });
        else emit({ kind: 'editor', operation });
    }
    let anchor, pressedEditorKey, handledEditorClick;
    addEventListener(
        'mousedown',
        (e) => {
            anchor = null;
            handledEditorClick = false;
            if (!e.isTrusted || e.button !== 0 || mark?.getAttribute('aria-pressed') === 'true')
                return;
            const el = e.composedPath()[0];
            const root = el.closest?.('.monaco-editor');
            if (!root || !editorInput(root.querySelector('textarea.inputarea'))) return;
            const suggestion = el.closest(
                '.suggest-widget .monaco-list-row,.suggest-widget [role=option]',
            );
            if (suggestion) {
                const name = suggestion.querySelector('.label-name')?.textContent?.trim();
                if (name) editorAction({ type: 'suggest', name }, root);
                else emit({ kind: 'unsupported', reason: '编辑器候选项缺少名称。' });
                handledEditorClick = true;
                return;
            }
            if (
                el.closest('.overlayWidgets,.contentWidgets') ||
                !(
                    el.closest('.lines-content,.view-lines') ||
                    el.matches('textarea.inputarea,.monaco-scrollable-element')
                )
            )
                return;
            const from = editorPoint(root, { x: e.clientX, y: e.clientY });
            if (from) anchor = { root, from };
        },
        true,
    );
    addEventListener(
        'mouseup',
        (e) => {
            if (!anchor || !e.isTrusted) return;
            const { root, from } = anchor;
            anchor = null;
            handledEditorClick = true;
            const end = editorPoint(root, { x: e.clientX, y: e.clientY });
            if (!end) {
                emit({ kind: 'unsupported', reason: '编辑器选择终点无法定位。' });
                return;
            }
            const moved = from.line !== end.line || from.column !== end.column;
            editorAction({ type: 'cursor', from, ...(moved && { to: end }) }, root);
        },
        true,
    );
    addEventListener(
        'keyup',
        () => {
            pressedEditorKey = null;
        },
        true,
    );
    addEventListener(
        'paste',
        (e) => {
            if (!e.isTrusted || !editorInput(e.target)) return;
            const value = e.clipboardData?.getData('text/plain');
            if (value)
                editorAction(
                    { type: 'text', value, input: 'insert' },
                    e.target.closest('.monaco-editor'),
                );
        },
        true,
    );
    addEventListener(
        'compositionend',
        (e) => {
            if (e.isTrusted && editorInput(e.target) && e.data)
                editorAction(
                    { type: 'text', value: e.data, input: 'insert' },
                    e.target.closest('.monaco-editor'),
                );
        },
        true,
    );
    addEventListener('focusout', (event) => redactedInputs.delete(event.composedPath()[0]), true);
    addEventListener(
        'click',
        (event) => {
            if (!event.isTrusted) return;
            if (event.detail === 0 && performance.now() - lastEnter < 100) return;
            const path = event.composedPath().filter((item) => item instanceof Element);
            if (path.some((element) => element.hasAttribute(toolAttribute))) return;
            const element = path.find((item) => item.matches(actionControls));
            if (element?.matches('input[type=checkbox], input[type=radio], select')) {
                const at = performance.timeOrigin + event.timeStamp;
                controlClicks.set(element, at);
                setTimeout(() => {
                    if (controlClicks.get(element) === at) controlClicks.delete(element);
                }, 0);
            }
            if (mark?.getAttribute('aria-pressed') === 'true') {
                event.preventDefault();
                event.stopImmediatePropagation();
                mark.setAttribute('aria-pressed', 'false');
                mark.textContent = '添加检查点';
                const field =
                    element?.matches('input, textarea, select') &&
                    !privateField(element, identify(element));
                if (field) {
                    record(
                        {
                            kind: 'assert',
                            assertion: 'value',
                            value: String(element.value || '').slice(0, 500),
                        },
                        element,
                    );
                } else if (!element || !privateField(element, identify(element))) {
                    const label = visibleText(path[0]);
                    if (label)
                        emit({
                            kind: 'assert',
                            assertion: 'visible',
                            target: { role: 'text', name: label, locator: 'text' },
                        });
                    else emit({ kind: 'unsupported', reason: '检查点缺少可识别的文本。' });
                } else emit({ kind: 'unsupported', reason: '敏感控件的检查点需要独立配置。' });
                return;
            }
            if (
                /^(?:登\s*录|log\s*in|sign\s*in)$/i.test(
                    element ? identify(element)?.name || '' : visibleText(path[0]),
                )
            )
                noteLogin(element || path[0], true, element);
            const treeNode = path[0].closest('[role=treeitem]');
            // Also identify the field before a named eye control changes its input type.
            // This keeps subsequent input redacted even when the field was never focused.
            if (!path[0].matches('input,textarea,select')) {
                const at = performance.timeOrigin + event.timeStamp;
                watchPasswordVisibility(path[0], passwordField, () =>
                    emit({ kind: 'passwordVisibility', confirmedAt: at }),
                );
            }
            const treePart = path[0].closest('.ant-tree-switcher,.ant-tree-node-content-wrapper');
            if (
                treeNode &&
                treePart &&
                treePart.closest('[role=treeitem]') === treeNode &&
                !treeNode.closest(selectMarkup.popup) &&
                visibleElements(document, '.monaco-editor').length
            ) {
                const nodePath = treeNodePath(treeNode);
                if (nodePath && treeNode.closest('[role=tree]')) {
                    const toggle = treePart.matches(
                        '.ant-tree-switcher:not(.ant-tree-switcher-noop)',
                    );
                    editorAction({
                        type: 'tree',
                        path: nodePath,
                        part: toggle ? 'toggle' : 'title',
                        ...(toggle && {
                            expanded: !(
                                treeNode.getAttribute('aria-expanded') === 'true' ||
                                treeNode.classList.contains('ant-tree-treenode-switcher-open')
                            ),
                        }),
                    });
                    return;
                }
            }
            const editor = path[0].closest('.monaco-editor');
            if (editor) {
                if (handledEditorClick) return;
                if (!editorInput(editor.querySelector('textarea.inputarea'))) {
                    emit({ kind: 'unsupported', reason: '编辑器输入不可录制。' });
                    return;
                }
                const suggestion = path[0].closest(
                    '.suggest-widget .monaco-list-row,.suggest-widget [role=option]',
                );
                const name = suggestion?.querySelector('.label-name')?.textContent?.trim();
                if (name) editorAction({ type: 'suggest', name }, editor);
                else emit({ kind: 'unsupported', reason: '编辑器控件没有可回放的位置或名称。' });
                return;
            }
            const iconElement = path[0].closest('[aria-label^="icon: "]');
            const rowKey = iconElement
                ?.closest('tr[data-row-key],[role=row][data-row-key]')
                ?.getAttribute('data-row-key');
            const iconToken = iconElement?.getAttribute('aria-label').slice(6);
            if (beforeSave && rowKey && /^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/.test(iconToken)) {
                const proof = compareCreateStates(beforeSave, readCreateState(createUi));
                if (proof.createdRecord?.key === rowKey) {
                    emit({
                        kind: 'click',
                        target: { locator: 'createdRowIcon', role: 'button', name: iconToken },
                    });
                    return;
                }
            }
            if (componentClick(path[0]) || recordSelectClick(path[0])) return;
            const controlName = element && identify(element)?.name;
            const icon =
                !controlName || /^(?:icon|图标)\s*[:：]/i.test(controlName)
                    ? namedIcon(path[0])
                    : null;
            if (
                icon &&
                !icon.rowAmbiguous &&
                (!element || element.matches('button, a, [role=button], [role=menuitem]'))
            ) {
                emit({ kind: 'click', target: icon });
                return;
            }
            if (
                path[0].closest(rowSelector) &&
                (!element || element.matches('button,a,[role=button],[role=link]'))
            ) {
                const semantic = element && targetFor(element);
                if (
                    !semantic ||
                    semantic.rowAmbiguous ||
                    visibleElements(document, tableSelector).length > 1
                ) {
                    const target = rowClick(path[0]);
                    if (target) {
                        emit({ kind: 'click', target });
                        return;
                    }
                }
            }
            if (!element) {
                // Native labels forward their click to the associated control.
                if (path[0]?.closest('label')?.control) return;
                const card = namedDialogCard(path[0]);
                if (card) {
                    emit({ kind: 'click', target: card });
                    return;
                }
                const menuItem = path[0].closest(popupControls.item);
                if (menuItem && getComputedStyle(menuItem).cursor === 'pointer') {
                    const name = visibleText(menuItem);
                    if (
                        name &&
                        name.length < 180 &&
                        visibleElements(document, popupControls.item).filter(
                            (el) => visibleText(el) === name,
                        ).length === 1
                    ) {
                        emit({
                            kind: 'click',
                            target: { locator: 'popupItem', role: 'link', name },
                        });
                        return;
                    }
                }
                for (const [graphic, selector] of Object.entries(popupControls)) {
                    if (graphic === 'item') continue;
                    const trigger = path[0].closest(selector);
                    if (
                        trigger &&
                        visibleElements(document, selector).length === 1 &&
                        getComputedStyle(trigger).cursor === 'pointer'
                    ) {
                        emit({
                            kind: 'click',
                            target: { locator: 'graphicMenu', role: 'button', name: graphic },
                        });
                        return;
                    }
                }
                const custom = path[0].closest(textControlSelector);
                const name = custom && visibleText(custom);
                // Playwright's exact text locator selects the smallest matching element.
                // A leaf control with its own text is reproducible in both exports.
                if (
                    name &&
                    name.length < 180 &&
                    !custom.children.length &&
                    !custom.matches('[disabled],[aria-disabled=true]') &&
                    visibleElements(document, textControlSelector).filter(
                        (el) => visibleText(el) === name,
                    ).length === 1
                ) {
                    emit({
                        kind: 'click',
                        target: { locator: 'customText', role: 'button', name },
                    });
                    return;
                }
                const candidate = navigationIcon(path[0]);
                emit({
                    kind: 'unsupported',
                    reason: '可点击元素没有可识别的控件角色。',
                    ...(candidate && { navigationCandidate: candidate }),
                });
                return;
            }
            // Native fields are represented by their eventual change. Sensitive fields never emit values.
            if (
                element.matches(
                    'input:not([type=button]):not([type=submit]):not([type=reset]), textarea, select, [contenteditable=true]',
                )
            )
                return;
            record({ kind: 'click' }, element);
        },
        true,
    );
    addEventListener(
        'beforeinput',
        (event) => {
            const element = event.composedPath()[0];
            if (event.isTrusted && editorInput(element)) {
                if (
                    !event.isComposing &&
                    !pressedEditorKey &&
                    event.data &&
                    event.inputType === 'insertText'
                )
                    editorAction(
                        { type: 'text', value: event.data, input: 'insert' },
                        element.closest('.monaco-editor'),
                    );
                return;
            }
            if (
                event.isTrusted &&
                element instanceof Element &&
                !privateField(element, identify(element))
            )
                beforeInput.set(element, state());
        },
        true,
    );
    addEventListener(
        'input',
        (event) => {
            if (!event.isTrusted) return;
            const element = event.composedPath()[0];
            if (
                !(element instanceof Element) ||
                !element.matches('input, textarea, [contenteditable=true]')
            )
                return;
            if (
                element.matches(
                    'input[type=checkbox], input[type=radio], input[type=range], input[type=file]',
                )
            )
                return;
            if (privateField(element, identify(element))) {
                if (redactedInputs.has(element)) return;
                redactedInputs.add(element);
                emit({
                    kind: 'unsupported',
                    reason: '敏感输入或文件操作需要独立的测试数据配置。',
                    passwordForm: passwordFormAt(element),
                });
                return;
            }
            if (editorInput(element)) return;
            const before = beforeInput.get(element);
            beforeInput.delete(element);
            entered.add(element);
            const value = element.isContentEditable ? element.innerText : element.value;
            if (typeof value === 'string' && value.length <= 500)
                record({ kind: 'fill', value }, element, before);
            else emit({ kind: 'unsupported', reason: '输入内容超出可回放范围。' }, before);
        },
        true,
    );
    addEventListener(
        'change',
        (event) => {
            if (!event.isTrusted) return;
            const element = event.composedPath()[0];
            if (!(element instanceof Element)) return;
            if (element.matches('input[type=file]')) {
                emit({ kind: 'unsupported', reason: '文件操作需要独立的测试数据配置。' });
                return;
            }
            if (privateField(element, identify(element))) return;
            if (element.matches('select')) {
                if (element.multiple) {
                    emit({ kind: 'unsupported', reason: '暂不支持多选下拉框。' });
                    return;
                }
                const label = element.selectedOptions[0]?.label;
                if (
                    label === undefined ||
                    label.length > 500 ||
                    [...element.options].filter((option) => option.label === label).length !== 1
                ) {
                    emit({ kind: 'unsupported', reason: '无法按显示标签唯一回放下拉选项。' });
                    return;
                }
                record({ kind: 'select', value: label }, element);
            } else if (element.matches('input[type=checkbox], input[type=radio]')) {
                record({ kind: element.checked ? 'check' : 'uncheck' }, element);
            } else if (element.matches('input[type=range]'))
                emit({ kind: 'unsupported', reason: '暂不支持滑块。' });
        },
        true,
    );
    addEventListener(
        'keydown',
        (event) => {
            if (event.isTrusted && editorInput(event.target)) {
                if (event.isComposing) return;
                const root = event.target.closest('.monaco-editor');
                const { key } = event;
                if (!event.ctrlKey && !event.metaKey && !event.altKey && key.length === 1) {
                    pressedEditorKey = key;
                    editorAction({ type: 'text', value: key }, root);
                } else {
                    const code =
                        (event.ctrlKey || event.metaKey ? 'ControlOrMeta+' : '') +
                        (event.shiftKey ? 'Shift+' : '') +
                        (key.length === 1 ? key.toLowerCase() : key);
                    if (!event.altKey && editorKeys.includes(code))
                        editorAction({ type: 'key', key: code }, root);
                    else if (
                        ![
                            'Shift',
                            'Control',
                            'Meta',
                            'Alt',
                            'AltGraph',
                            'CapsLock',
                            'Process',
                            'Dead',
                            'Unidentified',
                        ].includes(key) &&
                        !['ControlOrMeta+c', 'ControlOrMeta+v'].includes(code)
                    )
                        emit({ kind: 'unsupported', reason: '编辑器快捷键需要补录。' });
                }
                return;
            }
            if (!event.isTrusted || event.altKey || event.metaKey || event.ctrlKey) return;
            if (!['Enter', 'Escape', 'Tab', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
            const element = event.composedPath()[0];
            if (
                !(element instanceof Element) ||
                event
                    .composedPath()
                    .some((item) => item instanceof Element && item.hasAttribute(toolAttribute))
            )
                return;
            if (event.key === 'Enter')
                noteLogin(
                    element,
                    true,
                    element.matches('button,input[type=submit]') ? element : undefined,
                );
            if (element.matches('select') && event.key !== 'Tab') return;
            if (
                event.key === 'Enter' &&
                element.matches('button, a[href], input[type=submit], input[type=button]')
            )
                return;
            const target = identify(element);
            if (target && !privateField(element, target)) {
                if (event.key === 'Enter') lastEnter = performance.now();
                record({ kind: 'press', key: event.key }, element);
            } else if (event.key === 'Escape') emit({ kind: 'press', key: event.key });
        },
        true,
    );
    function showTools() {
        const host = document.createElement('aside');
        host.setAttribute(toolAttribute, '');
        const view = host.attachShadow({ mode: 'open' });
        view.innerHTML = `<style>
            :host{position:fixed;right:12px;top:12px;bottom:auto;z-index:2147483647;display:flex;gap:6px;padding:6px;border:1px solid #536475;border-radius:8px;background:#142338;color:white}
            :host([data-bottom]){top:auto;bottom:12px}
            button{border:1px solid #8293a4;border-radius:5px;padding:6px 9px;background:#142338;color:white;font:13px system-ui;cursor:pointer}
            button[aria-pressed=true],button:last-child{background:#fff;color:#142338}
            .review{position:absolute;right:0;top:100%;min-width:270px;max-width:85vw;max-height:65vh;overflow:auto;background:#142338;border:1px solid #8293a4;padding:10px;border-radius:8px;font:13px system-ui}
            :host([data-bottom]) .review{top:auto;bottom:100%}
            .review fieldset{margin:4px 0 8px;padding:5px;border:0}.review label{display:inline-block;margin:3px}
        </style><button type="button" aria-pressed="false">添加检查点</button><button type="button" data-move></button><button type="button">完成录制</button>`;
        [mark] = view.querySelectorAll('button');
        const move = view.querySelector('[data-move]');
        const positionKey = binding + '_toolbarBottom';
        function setPosition(bottom) {
            host.toggleAttribute('data-bottom', bottom);
            move.textContent = bottom ? '移至顶部' : '移至底部';
        }
        setPosition(false);
        try {
            setPosition(sessionStorage.getItem(positionKey) === '1');
        } catch {
            /* Storage may be disabled in this page. */
        }
        move.addEventListener('click', () => {
            const bottom = !host.hasAttribute('data-bottom');
            setPosition(bottom);
            try {
                if (bottom) sessionStorage.setItem(positionKey, '1');
                else sessionStorage.removeItem(positionKey);
            } catch {
                /* Moving the toolbar still works without storage. */
            }
        });
        mark.addEventListener('click', () => {
            const active = mark.getAttribute('aria-pressed') !== 'true';
            mark.setAttribute('aria-pressed', String(active));
            mark.textContent = active ? '点击要检查的内容' : '添加检查点';
        });
        const stop = view.querySelector('button:last-child');
        const answers = {};
        async function save() {
            stop.disabled = true;
            stop.textContent = '正在保存…';
            const result = await emit({ kind: 'stop', answers });
            if (!result) {
                stop.disabled = false;
                stop.textContent = '重试完成录制';
                return;
            }
            if (!result.review?.length) return;
            const panel = document.createElement('form');
            panel.className = 'review';
            panel.setAttribute('aria-label', '确认密码框用途');
            for (const { index, position, count } of result.review) {
                const group = document.createElement('fieldset');
                const legend = document.createElement('legend');
                legend.textContent = `第 ${index + 1} 步：表单第 ${position}/${count} 个密码框`;
                group.append(legend);
                for (const [value, name] of Object.entries({
                    current: '当前密码',
                    new: '新密码',
                    confirm: '确认新密码',
                    review: '保留待确认',
                })) {
                    const label = document.createElement('label');
                    const radio = document.createElement('input');
                    radio.type = 'radio';
                    radio.name = String(index);
                    radio.value = value;
                    radio.required = true;
                    label.append(radio, name);
                    group.append(label);
                }
                panel.append(group);
            }
            const confirm = document.createElement('button');
            confirm.type = 'submit';
            confirm.textContent = '保存用途并完成';
            panel.append(confirm);
            panel.addEventListener('submit', (event) => {
                event.preventDefault();
                for (const [key, value] of new FormData(panel)) answers[key] = value;
                panel.remove();
                void save();
            });
            view.append(panel);
            stop.textContent = '请确认密码框用途';
            panel.querySelector('input').focus();
        }
        stop.addEventListener('click', save);
        const placeTools = () => {
            const parent = document.querySelector('dialog:modal') || document.body;
            if (host.parentElement !== parent) parent.append(host);
        };
        placeTools();
        new MutationObserver(placeTools).observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['open'],
        });
    }
    if (document.body) showTools();
    else addEventListener('DOMContentLoaded', showTools, { once: true });
}

export async function captureRecording({
    playwright,
    url,
    channel,
    storageState,
    onReady,
    loginAsSetup = false,
    freshSession = false,
    decideRecordingField,
    authRoot,
    user,
    authReset,
    authCheck,
    uiAdapters = [],
    onAuth = () => {},
    headless = false,
}) {
    const ui = resolveUiAdapters(uiAdapters);
    const address = new URL(url);
    const origin = address.origin;
    if (!['http:', 'https:'].includes(address.protocol) || !recordableUrl(address.href, origin))
        throw Error('录制需要同源 HTTP(S) 地址，地址中不能有账号或令牌。');
    const suffix = randomBytes(8).toString('hex');
    const binding = `__layaRecord_${suffix}`;
    const snapshotKey = `__layaSnapshot_${suffix}`;
    const credentialBinding = authRoot
        ? `__layaLogin_${randomBytes(16).toString('hex')}`
        : undefined;
    const credentialNonce = credentialBinding && randomBytes(24).toString('hex');
    const browser = await playwright.chromium.launch({ headless, ...(channel && { channel }) });
    const actions = [];
    const requestActions = new WeakMap();
    const recentRequests = [];
    let wake;
    const stopped = new Promise((resolve) => {
        wake = resolve;
    });
    let ending = false;
    let active;
    let activeAt = 0;
    let job;
    let authTimer;
    let entryUrl = address.href;
    let account;
    let verifiedLogin;
    function finish() {
        ending = true;
        wake();
    }
    function stateAt(value, site = origin) {
        if (!value?.url || !recordableUrl(value.url, site)) return null;
        return value;
    }
    try {
        const cached =
            authRoot &&
            !storageState &&
            !authReset &&
            (await findRecordingAuth(authRoot, url, user, {projectSession:process.env.LAYA_DESKTOP_PROJECT_SESSION === '1'}));
        let saved =
            cached &&
            (await loadAuthState({ url, user: cached.account, authState: cached.authState }));
        let context = await browser.newContext({
            storageState: saved?.storageState ?? storageState,
        });
        if (saved) await restoreSessionStorage(context, saved, { authSessionStorage: true });
        let page = await context.newPage();
        let useCurrentDocument = false;
        await validateUiAdapterSelectors(page, uiAdapters);
        if (saved) {
            const info = cached.info;
            // Open the requested module directly and verify the session there. Only a bare site
            // address or the login form falls back to the recorded landing page.
            const bareEntry =
                entryUrl === address.origin + '/' || authRoute(entryUrl) === info.loginUrl;
            const verifyAt = bareEntry ? info.landingUrl : entryUrl;
            await page.goto(verifyAt, { waitUntil: 'domcontentloaded' });
            const valid = await ensureAuthentication(
                page,
                {
                    url: verifyAt,
                    authCheck: info.check,
                    pageTimeout: 5000,
                    // Recording starts with the user in control if the saved session has expired.
                    authAccount: cached.account,
                    authState: cached.authState,
                    recordedLogin: info,
                    authSessionStorage: true,
                },
                null,
                null,
                true,
            ).then(
                () => true,
                () => false,
            );
            if (valid) {
                // A bare site address is an entry point. Revisiting it can restart the site's SSO flow.
                if (entryUrl === address.origin + '/' || authRoute(entryUrl) === info.loginUrl)
                    entryUrl = recordableUrl(page.url(), origin) || info.landingUrl;
                // A redirect may add a query or trailing slash. The validated document is the entry.
                if (pageRoute(page.url()) === pageRoute(entryUrl)) entryUrl = page.url();
                useCurrentDocument = page.url() === entryUrl;
                await saveAuthState(context, page, {
                    url,
                    authState: cached.authState,
                    authAccount: cached.account,
                    authSessionStorage: true,
                    recordedLogin: info,
                });
                account = cached.account;
                onAuth('已验证并复用此站点的登录态。');
            } else {
                saved = null;
                const current = recordableUrl(page.url(), origin);
                if (current && authRoute(current) === info.loginUrl) {
                    // The site already sent us to its login form. Keep this document for manual login.
                    entryUrl = current;
                    useCurrentDocument = true;
                } else {
                    await context.close();
                    context = await browser.newContext();
                    page = await context.newPage();
                }
                onAuth('此站点的登录态已失效，请在浏览器中重新登录。');
            }
        }
        let attempt = authRoot && !saved && user && authCheck ? { url, account: user } : null;
        let draft;
        let saving;
        let saveError;
        const persistLogin = () => {
            if (!attempt || !authRoot) return;
            if (saving) return saving;
            const pending = attempt;
            saving = rememberRecordingAuth(
                authRoot,
                context,
                page,
                pending,
                authCheck,
                () => attempt === pending,
                {projectLogin:process.env.LAYA_DESKTOP_PROJECT_SESSION === '1'},
            )
                .then((ok) => {
                    if (ok && attempt === pending) {
                        attempt = undefined;
                        draft = undefined;
                        account = pending.account;
                        if (loginAsSetup && pending.controls?.length)
                            verifiedLogin = {
                                controls: new Set(pending.controls),
                                landing: recordableUrl(page.url(), origin),
                            };
                        onAuth('已保存此站点和账号的登录态。');
                    }
                })
                .catch((error) => {
                    saveError = error;
                })
                .finally(() => {
                    saving = undefined;
                });
            return saving;
        };
        if (authRoot) authTimer = setInterval(persistLogin, 350);
        const tabs = new Map([[page, { number: 1, origin }]]);
        // A popup may finish authentication on the original project's origin.
        function captureOrigin(tab, url) {
            return URL.canParse(url) && new URL(url).origin === origin ? origin : tab.origin;
        }
        let recordingPage = page;
        const readState = async () =>
            stateAt(
                await recordingPage
                    .evaluate((key) => globalThis[key]?.(), snapshotKey)
                    .catch(() => null),
                captureOrigin(tabs.get(recordingPage), recordingPage.url()),
            );
        const readSettledState = async (action) => {
            const begin = Date.now();
            const end = begin + observationMs;
            let previous = '';
            let stable = 0;
            while (!ending && active === action && !page.isClosed() && Date.now() < end) {
                await delay(120);
                if (ending || active !== action || page.isClosed()) break;
                const state = await readState();
                if (ending || !state || active !== action) continue;
                action.after = state;
                const signature = JSON.stringify(state);
                stable = signature === previous ? stable + 1 : 0;
                previous = signature;
                if (
                    Date.now() - begin >= minimumObservationMs &&
                    stable >= 2 &&
                    action.requests.every((request) => request.ok !== undefined)
                )
                    break;
            }
        };
        function append(action) {
            if (active && action.before) active.after = action.before;
            const requests = [];
            const previousAt = activeAt;
            active = { ...action, after: action.before, requests };
            activeAt = Date.now();
            for (const request of recentRequests.splice(0)) {
                if (Date.now() - request.at <= 60) requests.push(request.state);
            }
            const previous = actions.at(-1);
            if (
                action.kind === 'editor' &&
                previous?.kind === 'editor' &&
                action.operation.type === 'text' &&
                previous.operation.type === 'text' &&
                !action.operation.input &&
                !previous.operation.input &&
                activeAt - previousAt < 700 &&
                previous.before?.url === action.before?.url &&
                action.operation.value.length + previous.operation.value.length <= 4096
            ) {
                active.operation = {
                    ...action.operation,
                    value: previous.operation.value + action.operation.value,
                };
                active.before = previous.before;
                active.requests = [...previous.requests, ...requests].slice(-16);
                actions[actions.length - 1] = active;
                job = readSettledState(active);
                return;
            }
            const sameFill =
                action.kind === 'fill' &&
                previous?.kind === 'fill' &&
                // Clearing a search restores the option list, even when it follows typing immediately.
                !(
                    action.target?.locator === 'selectSearch' &&
                    (!action.value || !previous.value)
                ) &&
                activeAt - previousAt < 700 &&
                previous.before?.url === action.before?.url &&
                JSON.stringify(previous.target) === JSON.stringify(action.target);
            if (sameFill) {
                active.before = previous.before;
                active.requests = [...previous.requests, ...requests].slice(-16);
                actions[actions.length - 1] = active;
            } else actions.push(active);
            job = readSettledState(active);
        }
        browser.on('disconnected', finish);
        page.on('close', finish);
        context.on('request', (request) => {
            const kind = request.resourceType();
            if (!['fetch', 'xhr'].includes(kind) || !recordableUrl(request.url(), origin)) return;
            const state = { kind };
            requestActions.set(request, state);
            if (active?.requests.length < 16 && Date.now() - activeAt < observationMs)
                active.requests.push(state);
            else if (!active && recentRequests.length < 16)
                recentRequests.push({ at: Date.now(), state });
        });
        context.on('response', (response) => {
            const observed = requestActions.get(response.request());
            if (observed) Object.assign(observed, { ok: response.ok(), status: response.status() });
        });
        context.on('requestfailed', (request) => {
            const observed = requestActions.get(request);
            if (observed) observed.ok = false;
        });
        if (credentialBinding) {
            await page.exposeBinding(credentialBinding, ({ page: source, frame }, event) => {
                if (
                    source !== page ||
                    event?.nonce !== credentialNonce ||
                    frame !== page.mainFrame() ||
                    ending ||
                    !recordableUrl(frame.url(), origin) ||
                    !recordableUrl(event?.url, origin) ||
                    typeof event.documentId !== 'string'
                )
                    return;
                if (event.kind === 'discard' || event.kind === 'draft') {
                    attempt = undefined;
                    draft = undefined;
                    if (
                        event.kind === 'draft' &&
                        typeof event.password === 'string' &&
                        event.password.length &&
                        event.password.length <= 4096 &&
                        typeof event.account === 'string' &&
                        event.account.length <= 256
                    )
                        draft = {
                            key: event.key,
                            documentId: event.documentId,
                            url: event.url,
                            account: event.account,
                            password: event.password,
                        };
                    return;
                }
                if (event.kind !== 'submit') return;
                const matching =
                    draft &&
                    draft.key === event.key &&
                    draft.documentId === event.documentId &&
                    draft.url === event.url &&
                    draft.account === event.account;
                // A second-factor form has no reusable password. Keep the first factor
                // pending until the site has actually authenticated the account.
                if (!event.account && attempt?.credentials) return;
                if (event.account || user) {
                    if (!attempt || attempt.account !== (event.account || user))
                        onAuth('已识别登录提交，正在验证登录结果。');
                    attempt = {
                        url: event.url,
                        account: event.account || user,
                        controls: event.controls,
                        publicLabels: event.publicLabels,
                        ...(matching && {
                            credentials: {
                                password: draft.password,
                                ...(event.recipe?.account &&
                                    event.recipe?.password &&
                                    event.recipe?.submit && { recipe: event.recipe }),
                            },
                        }),
                    };
                }
            });
        }
        const fieldDecisions = new Map();
        async function resolveFields() {
            for (const action of actions) {
                if (!action.passwordForm) continue;
                const form = action.passwordForm;
                const key = JSON.stringify(form);
                if (!fieldDecisions.has(key)) {
                    fieldDecisions.set(key, resolvePasswordField(form, decideRecordingField));
                }
                action.passwordField = { ...(await fieldDecisions.get(key)) };
                delete action.passwordForm;
            }
        }
        async function captureEvent({ page: source, frame }, event) {
            const tab = tabs.get(source);
            if (!tab || ending || !event || JSON.stringify(event).length > 100000) return;
            const before = stateAt(event.before, captureOrigin(tab, frame.url()));
            if (!before) return;
            if (frame === source.mainFrame()) activatePage(source);
            if (event.kind === 'focusTab') return;
            if (event.kind === 'passwordVisibility') {
                if (
                    frame === source.mainFrame() &&
                    active?.clickAt === event.confirmedAt &&
                    active.reason === '可点击元素没有可识别的控件角色。'
                )
                    active.passwordVisibility = true;
                return;
            }
            if (event.kind === 'stop' && frame === source.mainFrame()) {
                await resolveFields();
                const review = [];
                for (const [index, action] of actions.entries()) {
                    const field = action.passwordField;
                    if (field?.purpose !== 'unknown' || !decideRecordingField) continue;
                    const answer = event.answers?.[index];
                    if (['current', 'new', 'confirm'].includes(answer)) {
                        field.purpose = answer;
                        field.source = 'user';
                    } else if (answer !== 'review') {
                        review.push({ index, position: field.position, count: field.count });
                    }
                }
                if (review.length) return { review };
                if (active) active.after = before;
                finish();
                return true;
            }
            if (actions.length >= maximumActions) {
                append({
                    kind: 'unsupported',
                    reason: '录制已达到可保存的操作数量，请分段录制。',
                    before,
                });
                finish();
                return;
            }
            if (
                ![
                    'click',
                    'fill',
                    'press',
                    'check',
                    'uncheck',
                    'select',
                    'assert',
                    'unsupported',
                    'editor',
                ].includes(event.kind)
            )
                return;
            if (frame !== source.mainFrame()) {
                append({ kind: 'unsupported', reason: '当前录制无法定位内嵌页面的操作。', before });
                return;
            }
            delete event.passwordField;
            if (event.passwordForm) {
                const form = event.kind === 'unsupported' && passwordForm(event.passwordForm);
                if (form) event.passwordForm = form;
                else delete event.passwordForm;
            }
            append({ ...event, before });
        }
        await page.exposeBinding(binding, captureEvent);
        const clickRows = new Map();
        const clickTracker = await trackClickRequests(page, installClickTasks, (at) => {
            const rows = [];
            clickRows.set(at, rows);
            return rows;
        });
        const recorderOptions = {
            loginAsSetup,
            credentialBinding,
            credentialNonce,
            loginPasswordSelector,
            origin,
            binding,
            snapshotKey,
            navigationScope,
            iconClassSource: iconClassPattern.source,
            dialogSelector: ui.dialog,
            cardTitleSelector: ui.cardTitle,
            textControlSelector,
            popupControls,
            selectMarkup: selectSelectors(ui),
            createUi: ui,
        };
        const recorderFor = (options) =>
            `(${installRecorder})(${JSON.stringify(options)}, ${iconOwner}, ${declaredIconName}, ${formItemLabel}, ${onlyExpandedSelect}, ${selectOptionName}, ${editorPoint}, ${JSON.stringify(editorKeys)}, ${treeNodePath}, ${readNavigationIconClass}, ${readCreateState}, ${compareCreateStates}, ${passwordSignals}, ${passwordFormGroups}, ${watchPasswordVisibility}, ${matchRowControl}, () => (${loginFormProbe}))`;
        const recorderScript = recorderFor(recorderOptions);
        await page.addInitScript({ content: recorderScript });
        const pages = [];
        page.on('framenavigated', (frame) => {
            if (ending || recordingPage !== page || frame !== page.mainFrame()) return;
            const visited = recordableUrl(frame.url(), origin);
            if (visited && visited !== pages.at(-1)) pages.push(visited);
        });
        if (useCurrentDocument && page.url() === entryUrl) {
            // Init scripts cover future documents. Attach to the validated document in place.
            await page.evaluate(recorderScript);
            const visited = recordableUrl(page.url(), origin);
            if (visited && visited !== pages.at(-1)) pages.push(visited);
        } else {
            await page.goto(entryUrl, { waitUntil: 'domcontentloaded' });
        }
        const initial = await readState();
        if (!initial) throw Error('页面跳转到录制地址之外，无法开始录制。');
        append({ kind: 'goto', url: entryUrl, before: null });
        active.after = initial;
        // The recording opened on a login form. Once the user signs in, go straight to the
        // requested module and start over: login steps belong to the saved session, not the case.
        const loginForm = () =>
            page
                .locator(loginPasswordSelector)
                .filter({ visible: true })
                .count()
                .catch(() => 0);
        const requestedEntry = address.href;
        const bareRequest = requestedEntry === origin + '/';
        // Only a module request that the site redirected to its login form. Recording that starts
        // on the login page itself keeps the login scene, which replay skips once authenticated.
        let loginRoute =
            pageRoute(page.url()) !== pageRoute(requestedEntry) && (await loginForm())
                ? pageRoute(page.url())
                : null;
        let entering;
        const enterAfterLogin = async () => {
            const current = recordableUrl(page.url(), origin);
            if (!current || pageRoute(current) === loginRoute || (await loginForm())) return;
            loginRoute = null;
            await persistLogin();
            if (loginAsSetup && verifiedLogin && pageRoute(current) === pageRoute(requestedEntry))
                return;
            if (!bareRequest && pageRoute(current) !== pageRoute(requestedEntry))
                await page.goto(requestedEntry, { waitUntil: 'domcontentloaded' });
            // Restart synchronously: a click on the module page must land after this entry.
            actions.splice(0);
            pages.splice(0);
            entryUrl = recordableUrl(page.url(), origin) || requestedEntry;
            pages.push(entryUrl);
            append({ kind: 'goto', url: entryUrl, before: null });
            const entry = active;
            entry.after = (await readState()) ?? entry.after;
            onAuth(
                bareRequest
                    ? '登录完成，从当前页面开始录制。'
                    : '登录完成，已进入主模块，开始录制。',
            );
        };
        const loginWatch =
            !freshSession &&
            loginRoute &&
            !(loginAsSetup && bareRequest) &&
            setInterval(() => {
                if (!loginRoute || entering || ending || page.isClosed()) return;
                entering = enterAfterLogin()
                    .catch(() => {})
                    .finally(() => {
                        entering = undefined;
                        if (!loginRoute) clearInterval(loginWatch);
                    });
            }, 400);
        page.on('framenavigated', (frame) => {
            if (frame !== page.mainFrame() || ending || recordingPage !== page) return;
            const url = recordableUrl(frame.url(), origin);
            const followsAction =
                Date.now() - activeAt < observationMs &&
                ['click', 'press', 'select'].includes(active?.kind);
            if (!url) {
                append({
                    kind: 'unsupported',
                    reason: '页面已离开本次录制的来源。',
                    before: active?.after,
                });
            } else if (followsAction) {
                // A navigation can settle after the opener's first observation finished.
                job = readSettledState(active);
            } else {
                // Preserve the navigation's position even if the next document is clicked immediately.
                append({ kind: 'goto', url, before: active?.after });
            }
        });
        function activatePage(source) {
            if (recordingPage === source) return;
            recordingPage = source;
            const tab = tabs.get(source);
            const site = captureOrigin(tab, source.url());
            append({ kind: 'switchTab', number: tab.number, origin: site, before: null });
            const address = recordableUrl(source.url(), site);
            if (address && pages.at(-1) !== address) pages.push(address);
        }
        const childTrackers = [];
        async function attachPopup(child) {
            if (ending || tabs.has(child)) return;
            const tab = { number: tabs.size + 1, origin: null };
            tabs.set(child, tab);
            child.on('popup', watchPopup);
            await child.exposeBinding(binding, captureEvent);
            const install = async () => {
                const url = new URL(child.url());
                if (
                    !['http:', 'https:'].includes(url.protocol) ||
                    !recordableUrl(url.href, captureOrigin(tab, url.href) || url.origin)
                )
                    return;
                if (!tab.origin) {
                    tab.origin = url.origin;
                    tab.scripts = new Map();
                    for (const site of new Set([tab.origin, origin])) {
                        const script = recorderFor({
                            ...recorderOptions,
                            origin: site,
                            credentialBinding: undefined,
                            credentialNonce: undefined,
                        });
                        tab.scripts.set(site, script);
                        await child.addInitScript({ content: script });
                    }
                }
                await child.evaluate(tab.scripts.get(url.origin));
                if (recordingPage === child && pages.at(-1) !== url.href) pages.push(url.href);
            };
            child.on('framenavigated', (frame) => {
                if (ending || frame !== child.mainFrame() || recordingPage !== child) return;
                const visited = recordableUrl(frame.url(), captureOrigin(tab, frame.url()));
                if (visited && visited !== pages.at(-1)) pages.push(visited);
            });
            activatePage(child);
            child.on('domcontentloaded', () => install().catch(() => {}));
            await install().catch(() => {});
            childTrackers.push(
                await trackClickRequests(child, installClickTasks, (at) => {
                    const rows = [];
                    clickRows.set(at, rows);
                    return rows;
                }),
            );
        }
        function watchPopup(child) {
            attachPopup(child).catch((error) => {
                if (!ending && !child.isClosed())
                    append({
                        kind: 'unsupported',
                        reason: '新标签页录制失败：' + error.message,
                        before: null,
                    });
            });
        }
        page.on('popup', watchPopup);
        await onReady?.(page);
        await stopped;
        clearInterval(loginWatch);
        await entering;
        await job;
        // Promote an anonymous icon only when the user's very next click follows a newly
        // revealed link. A CSS match on its own says nothing about what the click did.
        for (const [i, action] of actions.entries()) {
            const candidate = action.navigationCandidate;
            if (!candidate) continue;
            delete action.navigationCandidate;
            const next = actions[i + 1];
            if (
                next?.kind === 'click' &&
                next.target?.role === 'link' &&
                action.before?.url === next.before?.url &&
                !candidate.visibleLinks.includes(next.target.name)
            ) {
                action.kind = 'click';
                action.target = {
                    locator: 'navIcon',
                    role: 'navigation',
                    name: candidate.iconClass,
                    childLink: next.target.name,
                };
                delete action.reason;
            } else {
                action.reason = `导航图标「${candidate.iconClass}」的展开目标未确认。`;
            }
        }
        // Keep completed timings, and export still-pending requests with their unfinished status.
        await Promise.all(
            [clickTracker, ...childTrackers].map(async (tracker) => {
                try {
                    await tracker.flush(750);
                } finally {
                    await tracker.close();
                }
            }),
        );
        for (const action of actions) {
            if (clickRows.has(action.clickAt)) action.clickRequests = clickRows.get(action.clickAt);
            delete action.clickAt;
        }
        for (let i = actions.length - 1; i >= 0; i--) {
            const action = actions[i];
            if (!action.passwordVisibility) continue;
            delete action.passwordVisibility;
            if (
                !action.requests.length &&
                !action.clickRequests?.length &&
                action.before?.url === action.after?.url
            )
                actions.splice(i, 1);
        }
        const tabOrigins = new Map([...tabs.values()].map((tab) => [tab.number, tab.origin]));
        for (const action of actions)
            if (action.kind === 'switchTab') action.origin ??= tabOrigins.get(action.number);
        await persistLogin();
        if (attempt)
            onAuth(
                saveError
                    ? '写入登录态失败，请检查本地 .auth 目录。'
                    : '未验证到登录后的页面，本次未保存新的登录态。',
            );
        // Remove only leading actions on the exact fields/button of a verified submission.
        // A checkpoint or an unrelated business control ends the setup prefix.
        if (verifiedLogin?.landing) {
            let end = 0;
            for (const [i, action] of actions.entries()) {
                if (action.kind === 'goto') continue;
                if (
                    !['fill', 'click', 'press', 'unsupported'].includes(action.kind) ||
                    !verifiedLogin.controls.has(action.loginControl)
                )
                    break;
                end = i + 1;
            }
            if (end) {
                actions.splice(0, end);
                entryUrl = verifiedLogin.landing;
                actions.unshift({ kind: 'goto', url: entryUrl, before: null });
                const firstBusinessPage = pages.indexOf(entryUrl);
                if (firstBusinessPage >= 0) pages.splice(0, firstBusinessPage);
            }
        }
        await resolveFields();
        for (const action of actions) delete action.loginControl;
        return {
            url: entryUrl,
            ...(verifiedLogin &&
                actions.every((action) => action.kind === 'goto') && { sessionOnly: true }),
            actions,
            pages,
            ...(account && { account }),
            ...(uiAdapters.length && { uiAdapters }),
        };
    } finally {
        clearInterval(authTimer);
        await browser.close().catch(() => {});
    }
}
