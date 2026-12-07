import { businessResponseFailed } from './diagnostics.mjs';

// Keep the original response available across immediate navigation. Each intercepted
// submit is sent once, and its response is delivered unchanged to the submitting page.
export async function observePasswordReceipt(page, submit) {
    const writes = submit.requests.filter(r => !['GET', 'HEAD', 'OPTIONS'].includes(r.method));
    if (writes.length !== 1) return null;
    const [write] = writes;
    let count = 0, outcome;
    const matches = url => url.href === write.endpoint;
    const handler = async route => {
        const request = route.request();
        if (request.method() !== write.method || request.frame() !== page.mainFrame())
            return route.fallback();
        count++;
        let reply;
        try {
            reply = await route.fetch({ maxRetries: 0, maxRedirects: 0 });
            if (reply.ok()) {
                const body = /json/i.test(reply.headers()['content-type'] || '') ? await reply.json().catch(() => null) : null;
                if (businessResponseFailed(body)) outcome = 'rejected';
                else if (reply.status() === 204 || body?.success === true || body?.ok === true) outcome = 'accepted';
            } else if (reply.status() >= 400) outcome = 'rejected';
            await route.fulfill({ response: reply });
        } catch {
            await route.abort().catch(() => {});
        } finally { await reply?.dispose().catch(() => {}); }
    };
    await page.route(matches, handler);
    return async () => {
        await page.unroute(matches, handler);
        return count === 1 ? outcome : undefined;
    };
}

export function confirmedPasswordChange(submission, result) {
    const expectations = result.assertions?.filter(a => !result.health_checks?.includes(a));
    return submission === 'accepted' && result.stepsCompleted && !!expectations?.length &&
        expectations.every(a => a.status === '通过');
}
