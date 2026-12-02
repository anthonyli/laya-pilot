// Keep capture, script replay and workbook replay on the same candidate set.
export const textControlSelector = '[onclick], [tabindex]:not([tabindex^="-"])';

// Describe a graphical menu by its trigger and graphic, so a different
// account, initial, or image URL can use the same recording.
const menuTrigger =
    ':is([aria-haspopup=menu],[aria-haspopup=true],.ant-dropdown-trigger):not(:disabled,[aria-disabled=true])';
export const popupControls = {
    文字图形: menuTrigger + ':has(svg text)',
    图片: menuTrigger + ':has(img)',
    item: ':is([role=menu],[popover],.ant-dropdown,.dropdown-menu) a:not([href])',
};

export function popupItemLocator(scope, name, selector) {
    const words = name
        .trim()
        .split(/\s+/)
        .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return scope
        .locator(selector)
        .filter({ hasText: new RegExp('^\\s*' + words.join('\\s+') + '\\s*$'), visible: true });
}

// Move back to the recorded trigger if a hover menu closed while a screenshot
// was taken. Never retry the actual item click: it may already have taken effect.
export async function revealPopupItem(item, trigger, timeout) {
    if (trigger) {
        await trigger.hover({ timeout });
        if (!(await item.isVisible())) {
            try {
                await item.waitFor({ state: 'visible', timeout: Math.min(timeout, 600) });
            } catch {
                await trigger.click({ timeout });
            }
        }
    }
    await item.waitFor({ state: 'visible', timeout });
}

export async function clickPopupItem(item, trigger, timeout = 4000) {
    await revealPopupItem(item, trigger, timeout);
    try {
        await item.click({ trial: true, timeout: Math.min(timeout, 700) });
    } catch (error) {
        if (!trigger) throw error;
        await revealPopupItem(item, trigger, timeout);
        // Some hover popups disappear as soon as the pointer leaves the trigger.
        // Activate only the exact actionable link currently exposed to a pointer.
        await item.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            const hit = document.elementFromPoint(
                rect.left + rect.width / 2,
                rect.top + rect.height / 2,
            );
            if (
                !el.matches('a:not([href])') ||
                !el.contains(hit) ||
                el.closest('[inert],[aria-disabled=true],[aria-hidden=true]') ||
                getComputedStyle(el).cursor !== 'pointer'
            )
                throw Error('菜单项当前不可点击。');
            el.click();
        });
        return;
    }
    await item.click({ timeout });
}

// Installed on the observed page. A field-adjacent icon can change password visibility
// without having an accessible name. Never read the value to verify this action.
export function watchPasswordVisibility(clicked, isPassword, confirm) {
    let owner = clicked.parentElement;
    let field;
    for (let depth = 0; owner && depth < 3 && !owner.matches('form,body,html'); depth++) {
        const inputs = owner.querySelectorAll('input:not([type=hidden]), textarea, select');
        if (inputs.length) {
            if (inputs.length === 1 && isPassword(inputs[0])) field = inputs[0];
            break;
        }
        owner = owner.parentElement;
    }
    if (!field || !['text', 'password'].includes(field.type)) return;
    const expected = field.type === 'password' ? 'text' : 'password';
    const observer = new MutationObserver(() => {
        if (field.type === expected && field.isConnected && owner.contains(field)) confirm();
        observer.disconnect();
    });
    observer.observe(field, { attributes: true, attributeFilter: ['type'] });
    // Restrict the evidence to the click dispatch and its synchronous render/microtasks.
    setTimeout(() => observer.disconnect(), 0);
}

// Serialized into the recorder and standalone specs. Return the same interactive
// ancestor for a click on its label, nested markup, or the path inside an SVG.
export function matchRowControl(spec, clicked) {
    const rowSelector = 'tr,[role=row]';
    function ownerOf(start, row) {
        let pointerOwner = null;
        for (let el = start; el && el !== row; el = el.parentElement) {
            if (el.matches('td,th,[role=cell],[role=gridcell],[role=rowheader]')) break;
            if (el.matches('input,select,textarea,[contenteditable=true]')) return null;
            const pointer = getComputedStyle(el).cursor === 'pointer';
            if (
                el.matches(
                    'button,a[href],[role=button],[role=link],[onclick],[tabindex]:not([tabindex^="-"])',
                ) ||
                (pointer && el.matches('a,[aria-label],[title]'))
            )
                return el;
            if (pointer && getComputedStyle(el.parentElement).cursor !== 'pointer')
                pointerOwner = el;
        }
        return pointerOwner;
    }

    // Look up the owner in all visible instances of this row. Fixed-column tables
    // can render a second copy of the row without a second copy of the control.
    if (clicked) return ownerOf(clicked, clicked.closest(rowSelector));
    const visible = (el) =>
        el.getClientRects().length &&
        getComputedStyle(el).visibility === 'visible' &&
        !el.closest('[aria-hidden=true],[inert]');
    const clean = (s) => (s || '').trim().replace(/\s+/g, ' ');
    let cellRows = 0;
    const matches = new Set();
    for (const row of document.querySelectorAll(rowSelector)) {
        const identity =
            spec.key === 'cell'
                ? [...row.children].some(
                      (cell) =>
                          cell.matches(
                              'td,th[scope=row],[role=rowheader],[role=cell],[role=gridcell]',
                          ) &&
                          visible(cell) &&
                          clean(cell.innerText) === spec.value,
                  )
                : row.getAttribute(spec.key) === spec.value;
        if (!identity || !visible(row)) continue;
        if (spec.key === 'cell' && ++cellRows > 1) return null;
        const candidates = spec.by === 'text' ? '*' : '[' + spec.by + ']';
        for (const el of row.querySelectorAll(candidates)) {
            if (el.closest(rowSelector) !== row) continue;
            if (clean(spec.by === 'text' ? el.innerText : el.getAttribute(spec.by)) !== spec.name)
                continue;
            if (
                visible(el) &&
                ownerOf(el, row) === el &&
                !el.closest(':disabled,[aria-disabled=true]')
            )
                matches.add(el);
            if (matches.size > 1) return null;
        }
    }
    return matches.size === 1 ? [...matches][0] : null;
}

export async function findRowControl(page, spec, timeout) {
    return (await page.waitForFunction(matchRowControl, spec, { timeout })).asElement();
}
