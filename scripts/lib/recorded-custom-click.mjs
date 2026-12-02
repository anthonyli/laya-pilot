// Keep capture, script replay and workbook replay on the same candidate set.
export const textControlSelector = '[onclick], [tabindex]:not([tabindex^="-"])';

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
