import { selectOptionChoices } from './ui-adapter-select.mjs';

export const selectSearchInput =
    'input[role=combobox]:is([type=search],[type=text],:not([type])):not(:disabled,[readonly],[aria-disabled=true],[aria-readonly=true])';

export function selectSelectors(uiAdapters) {
    // Ant can put the semantic input inside its clickable surface and nest popup wrappers.
    const surface = `:is(${uiAdapters.select.trigger})`;
    const popup = `:is(${uiAdapters.select.popup})`;
    return {
        ...uiAdapters.form,
        ...uiAdapters.select,
        searchInput: selectSearchInput,
        trigger: `${surface},[role=combobox]:not(select):not(${surface} *):not(:has(${surface}))`,
        popup: `${popup}:not(:has(${popup}))`,
        option: `[role=option],${popup} [role=menuitemcheckbox],${popup} [role=menuitemradio],${popup} [role=menu] > li[data-path-key]:not([role]),${uiAdapters.select.option}`,
    };
}

// These helpers are embedded in the recording browser or the standalone Playwright case.
export function formItemLabel(element, markup) {
    const item = element.closest(markup.item);
    if (!item) return '';
    const labels = [...item.querySelectorAll(markup.label)].filter(
        (label) =>
            label.closest(markup.item) === item &&
            label.getClientRects().length &&
            getComputedStyle(label).visibility === 'visible',
    );
    if (labels.length !== 1) return '';
    return labels[0].innerText
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^\*\s*|\s*[:：]$/g, '')
        .trim();
}

// A few Cascaders expose an aria-controls ID for a list they never mount. A single
// popup can still be attributed to its opener when no other combobox is expanded.
export function onlyExpandedSelect(opener) {
    const expanded = [...document.querySelectorAll('[role=combobox][aria-expanded=true]')].filter(
        (el) => el.getClientRects().length && getComputedStyle(el).visibility === 'visible',
    );
    return (
        expanded.length > 0 && expanded.every((el) => opener.contains(el) || el.contains(opener))
    );
}

export function recordedFormItem(scope, page, name, markup) {
    const escaped = name
        .trim()
        .split(/\s+/)
        .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const pattern = new RegExp('^\\s*\\*?\\s*' + escaped.join('\\s+') + '\\s*[:：]?\\s*$');
    // Exclude titles belonging to a nested item, while keeping duplicate sibling titles ambiguous.
    const directLabel = `:scope :is(${markup.label}):not(:scope :is(${markup.item}) *)`;
    const label = page.locator(directLabel).filter({ visible: true, hasText: pattern });
    return scope.locator(markup.item).filter({ has: label });
}

export async function recordedSelectOption(
    page,
    name,
    opener,
    markup,
    scope = page,
    timeout = 4000,
    chooseName,
    useRecordedFallback,
    expandBranches = false,
) {
    const choices = (within) => selectOptionChoices(page, within, name, markup);
    if (!opener) {
        const deadline = Date.now() + timeout;
        do {
            const { target } = await choices(scope);
            if (target) return target;
            if (Date.now() >= deadline) break;
            await new Promise((resolve) =>
                setTimeout(resolve, Math.min(50, deadline - Date.now())),
            );
        } while (Date.now() <= deadline);
        throw Error(`展开的下拉框中无法唯一定位选项「${name}」`);
    }

    // An ancestor chain is ordered from root to leaf. Its last matching item is the
    // nearest owner, including when the adapter uses attributes or compound selectors.
    const item = opener.locator('xpath=ancestor-or-self::*').and(page.locator(markup.item)).last();
    const local = item
        .locator(`:scope :is(${markup.popup},[role=listbox]):not(:scope :is(${markup.item}) *)`)
        .filter({ visible: true });
    const popups = page.locator(markup.popup).filter({ visible: true });
    let deadline = Date.now() + timeout;
    const expanded = new Set();
    // Mounting the portal, closing the previous popup and populating virtual options
    // can happen on separate renders. Re-evaluate ownership until the choice exists.
    for (;;) {
        const id = await opener.evaluate((el) => {
            const aria = el.matches('[aria-controls],[aria-owns]')
                ? el
                : el.querySelector('[aria-controls],[aria-owns]');
            const ids = [aria?.getAttribute('aria-controls'), aria?.getAttribute('aria-owns')]
                .filter(Boolean)
                .join(' ');
            const id = ids.split(/\s+/).find((id) => id && document.getElementById(id));
            return id && CSS.escape(id);
        });
        let owner;
        if (id) {
            const owned = page.locator('#' + id);
            // A virtual select may render the accessible list beside the clickable rows.
            const dropdown = popups.filter({ has: owned });
            owner = (await dropdown.count()) === 1 ? dropdown : owned;
        } else if ((await local.count()) > 0) {
            owner = local;
        } else if ((await popups.count()) === 1 && (await opener.evaluate(onlyExpandedSelect))) {
            // A popup belonging to a different form item can still be fading out.
            owner = popups.and(page.locator(`:not(:is(${markup.item}) *)`));
        }
        if (owner && chooseName && name == null) {
            const { names, branches } = await selectOptionChoices(page, owner, null, markup);
            if (names.length) {
                name = await chooseName(names);
                deadline = Date.now() + timeout;
                // Resolve ownership again after the decision. Virtual lists can re-render
                // or another field can open while a decision is in flight.
                continue;
            }
            // Only a cascader opens a new column for a branch. In a flat list an expandable-looking
            // option is still a choice, and clicking it would close the popup before a fallback.
            const columns = owner.locator('[role=menu]').filter({ visible: true });
            if (expandBranches && !names.length && (await columns.count())) {
                const available = branches.filter((branch) => !expanded.has(branch));
                if (available.length) {
                    const branch = available[Math.floor(Math.random() * available.length)];
                    const { target } = await selectOptionChoices(page, owner, branch, markup);
                    if (target) {
                        expanded.add(branch);
                        const count = await columns.count();
                        try {
                            await target.click();
                        } finally {
                            await target.dispose();
                        }
                        await columns
                            .nth(count)
                            .waitFor({
                                state: 'visible',
                                timeout: Math.max(1, deadline - Date.now()),
                            })
                            .catch(() => {});
                    }
                }
            }
        } else if (owner) {
            const { target } = await choices(owner);
            if (target) return target;
        }
        if (Date.now() >= deadline) {
            if (!useRecordedFallback) break;
            name = useRecordedFallback();
            useRecordedFallback = undefined;
            deadline = Date.now() + timeout;
            continue;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(50, deadline - Date.now())));
    }
    throw Error(`展开的下拉框中无法唯一定位选项「${name}」`);
}

// Standard ARIA fields can expose their name directly. Some component libraries
// instead put it on a form item and expose a separate clickable surface.
export function recordedSelectTrigger(scope, page, name, markup) {
    const surfaces = scope.locator(markup.trigger);
    const named = scope.getByRole('combobox', { name, exact: true }).and(surfaces);
    const inField = recordedFormItem(scope, page, name, markup).locator(markup.trigger);
    return named.or(inField).filter({ visible: true });
}

export async function clickRecordedSelectTrigger(trigger, markup) {
    // Some single-select trees keep the popup open after committing a choice.
    // Move focus to the requested field if that popup intercepts its click.
    const dismissTarget = await trigger.evaluateHandle(
        (el, { popup: selector, dialog, trigger: surface }) => {
            const doc = el.ownerDocument;
            const box = el.getBoundingClientRect();
            const hit = () => doc.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
            const popup = hit()?.closest(selector);
            if (!popup || el.contains(hit())) return null;
            const input = el.querySelector('input:not([disabled]),[tabindex="0"]') || el;
            input.focus({ preventScroll: true });
            if (!popup.contains(hit())) return null;
            // A real outside click closes portal-based trees. Escape can dismiss the entire drawer.
            const form = el.closest(dialog || 'dialog,[role=dialog]') || el.closest('form');
            const titles =
                form?.querySelectorAll(
                    'h1,h2,h3,[role=heading],.ant-drawer-title,.ant-modal-title,.el-dialog__title',
                ) || [];
            for (const title of titles) {
                const rect = title.getBoundingClientRect();
                const center = doc.elementFromPoint(
                    rect.x + rect.width / 2,
                    rect.y + rect.height / 2,
                );
                if (
                    center &&
                    title.contains(center) &&
                    !popup.contains(center) &&
                    !center.closest('button,a,input,label,[role=button],[tabindex="0"],[onclick]')
                )
                    return title;
            }
            const expanded = [
                ...doc.querySelectorAll('[role=combobox][aria-expanded=true]'),
            ].filter((node) => node.getClientRects().length && !el.contains(node));
            const owners = expanded.filter((node) =>
                ['aria-controls', 'aria-owns'].some((attr) =>
                    (node.getAttribute(attr) || '')
                        .split(/\s+/)
                        .some((id) => id && popup.contains(doc.getElementById(id))),
                ),
            );
            if (owners.length === 1) return owners[0].closest(surface) || owners[0];
            const visiblePopups = [...doc.querySelectorAll(selector)].filter(
                (node) =>
                    node.getClientRects().length && getComputedStyle(node).visibility === 'visible',
            );
            return visiblePopups.length === 1 && expanded.length === 1
                ? expanded[0].closest(surface) || expanded[0]
                : null;
        },
        markup,
    );
    try {
        const target = dismissTarget.asElement();
        if (target) await target.click();
    } finally {
        await dismissTarget.dispose();
    }
    await trigger.click();
}

export function recordedSelectSearch(scope, page, name, markup) {
    const inputs = scope.locator(markup.searchInput);
    const named = scope.getByRole('combobox', { name, exact: true });
    const placeholder = scope.getByPlaceholder(name, { exact: true });
    const inField = recordedFormItem(scope, page, name, markup).locator(markup.searchInput);
    return inputs.and(named.or(placeholder).or(inField)).filter({ visible: true });
}

// Shared by the Excel engine and generated standalone recordings.
export async function replayFormChoice(page, scope, markup, operation, name, value) {
    const item = recordedFormItem(scope, page, name, markup);
    if (operation === 'removeTag') {
        const tags = item.locator('.ant-select-selection__choice,.ant-select-selection-item');
        const label = page.getByText(value, { exact: true });
        const tag = tags.filter({ has: label }).filter({ visible: true });
        await tag
            .locator('.ant-select-selection__choice__remove,.ant-select-selection-item-remove')
            .click();
        await tag.waitFor({ state: 'hidden' });
        return;
    }
    if (operation === 'closeSelect') {
        const trigger = recordedSelectTrigger(scope, page, name, markup);
        const expanded = trigger.locator('xpath=descendant-or-self::*[@aria-expanded="true"]');
        await trigger.waitFor({ state: 'visible' });
        if (!(await expanded.count())) return;
        const title = scope
            .locator('.ant-drawer-title,.ant-modal-title,.el-dialog__title')
            .filter({ visible: true });
        if ((await title.count()) === 1) await title.click();
        else await trigger.click();
        await expanded.waitFor({ state: 'hidden' });
        return;
    }
    const input = item.locator('input:visible');
    if ((await input.getAttribute('type')) === 'date') {
        await input.fill(value);
        await input.press('Tab');
    } else {
        await input.click();
        const panel = page.locator('.ant-calendar,.ant-picker-dropdown').filter({ visible: true });
        await panel.waitFor({ state: 'visible' });
        const editor = panel.locator('input.ant-calendar-input:visible');
        const field = (await editor.count()) === 1 ? editor : input;
        await field.fill(value);
        await field.press('Enter');
        await panel.waitFor({ state: 'hidden' });
    }
    if ((await input.inputValue()) !== value) throw Error('日期选择未生效：' + name);
}
