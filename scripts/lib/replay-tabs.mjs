// Popup order is scoped to descendants of the case entry page, including nested popups.
export function replayTabs(entry) {
    const pages = [];
    const waiting = new Map();
    function attach(page) {
        pages.push(page);
        page.on('popup', attach);
        waiting.get(pages.length)?.(page);
    }
    attach(entry);
    async function select(number, origin) {
        const page =
            pages[number - 1] ||
            (await new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    waiting.delete(number);
                    reject(Error('没有打开录制的标签页 ' + number));
                }, 10000);
                waiting.set(number, (page) => {
                    clearTimeout(timer);
                    waiting.delete(number);
                    resolve(page);
                });
            }));
        if (page.isClosed()) throw Error('录制的标签页已关闭：' + number);
        await page.waitForURL((url) => url.origin === origin, {
            timeout: 10000,
            waitUntil: 'commit',
        });
        await page.bringToFront();
        return page;
    }
    select.dispose = () => {
        for (const page of pages) page.off('popup', attach);
    };
    return select;
}
