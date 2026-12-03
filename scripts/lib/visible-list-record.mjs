// Evaluated in the current page. Only read rendered rows of the requested table.
function visibleRecords(column) {
    const shown = element => element.getClientRects().length &&
        getComputedStyle(element).visibility === 'visible' && !element.closest('[aria-hidden=true],[inert]');
    const headers = [...document.querySelectorAll('thead th')].filter(cell =>
        shown(cell) && cell.innerText.trim() === column);
    if (headers.length !== 1) return false;
    const header = headers[0];
    const table = header.closest('table');
    const records = [];
    for (const body of table.tBodies) {
        for (const row of body.rows) {
            const key = row.getAttribute('data-row-key');
            const cell = row.cells[header.cellIndex];
            if (!key || !cell || !shown(row) || !shown(cell)) continue;
            const lines = cell.innerText.split('\n').map(text => text.trim()).filter(Boolean);
            // A version badge can precede the name, and an ID can follow it on another line.
            const badge = cell.querySelector('.ant-tag');
            const version = badge && shown(badge) && /^V\d+(?:\.\d+)*$/i.test(lines[0]) &&
                badge.innerText.trim() === lines[0] ? lines.shift() : '';
            const name = lines[0];
            if (name) records.push({ key, name, label: version ? version + ' ' + name : name });
        }
    }
    return records.length ? records : false;
}

export async function pickVisibleRecord(page, column, timeout) {
    let handle;
    try {
        handle = await page.waitForFunction(visibleRecords, column, { timeout });
        const records = await handle.jsonValue();
        return records[Math.floor(Math.random() * records.length)];
    } catch (error) {
        if (error.name !== 'TimeoutError') throw error;
        throw Error('未能在当前账号的列表中取得「' + column + '」列的可见记录');
    } finally {
        await handle?.dispose();
    }
}
