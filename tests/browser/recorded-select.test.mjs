import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';
import { expect } from 'playwright/test';
import { captureRecording } from '../../scripts/lib/recording-capture.mjs';
import { generateRecordedCases } from '../../scripts/lib/recording-cases.mjs';
import { renderRecordingSpec } from '../../scripts/lib/recording-spec.mjs';
import { Engine } from '../../scripts/lib/engine.mjs';
import { lines } from '../../scripts/lib/language.mjs';

async function servePage(t, html) {
    const server = http.createServer((_, res) =>
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html),
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
    });
    return `http://127.0.0.1:${server.address().port}/`;
}

test('record and replay a composite field and its virtual portaled option beside an identical visible option', async (t) => {
    const html = `<style>[role=combobox],button,.ant-select-arrow,.ant-select-item-option{display:inline-block;padding:8px;cursor:pointer}</style>
      <div class="ant-drawer-open"><div class="ant-drawer-content"><div class="ant-form-item">
        <div class="ant-form-item-label"><label><span>Time Slice</span></label></div>
        <input type="number" placeholder="Count">
        <div class="ant-select" onclick="document.querySelector('#popup').hidden=false">
          <div class="ant-select-selection" role="combobox" aria-controls="choice-list">
            <span class="ant-select-selection__placeholder">Please select</span></div>
          <span class="ant-select-arrow">▾</span>
        </div></div></div></div>
      <div class="ant-select-dropdown" id="popup" hidden>
        <div role="listbox" id="choice-list" hidden><div role="option">Second(s)</div></div>
        <div class="ant-select-item-option" onclick="document.body.dataset.value='right';this.parentElement.hidden=true"><span>Second(s)</span></div>
      </div>
      <div role="listbox"><div role="option" onclick="document.body.dataset.value='wrong'">Second(s)</div></div>`;
    const url = await servePage(t, html);
    const recording = await captureRecording({
        url,
        playwright: { chromium },
        headless: true,
        async onReady(page) {
            await page.getByRole('spinbutton').pressSequentially('33');
            await page.locator('.ant-select-arrow').click();
            await page.locator('#popup .ant-select-item-option span').click();
            await page.getByRole('button', { name: '完成录制' }).click();
        },
    });
    const steps = generateRecordedCases(recording).cases.flatMap((item) => lines(item.steps));
    assert.deepEqual(steps, [
        `打开网址 ${url}`,
        '在弹窗的「Time Slice」字段中输入数值「33」',
        '在弹窗中点击「Time Slice」字段的下拉框',
        '在弹窗的「Time Slice」字段下拉框中点击「Second(s)」选项',
    ]);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(url);
    const engine = new Engine(page, null, {
        url,
        origins: [new URL(url).origin],
        delay: 0,
        assertTimeout: 500,
    });
    for (const step of steps.slice(1)) await engine.step(step);
    assert.equal(await page.getByRole('spinbutton').inputValue(), '33');
    assert.equal(await page.locator('body').getAttribute('data-value'), 'right');
    // Execute the standalone spec body independently of the Excel interpreter.
    let run;
    new Function('require', renderRecordingSpec(recording))(() => ({
        test: (_title, fn) => {
            run = fn;
        },
    }));
    await run({ page });
    assert.equal(await page.getByRole('spinbutton').inputValue(), '33');
    assert.equal(await page.locator('body').getAttribute('data-value'), 'right');
});

test('records and replays typing, clearing and selecting a titled virtual tree node', async (t) => {
    const url = await servePage(
        t,
        `
        <style>#channel,.tntd-virtual-tree-select-dropdown{position:absolute;left:8px;top:50px;width:240px;height:40px}
        .tntd-virtual-tree-select-dropdown{background:white;z-index:1}</style>
        <div class="ant-form-item"><div class="ant-form-item-label"><label for="org">Organization</label></div>
          <div class="tntd-rc-select"><div class="tntd-rc-select-selector">
            <input type="search" role="combobox" id="org" aria-expanded="false" aria-controls="unmounted">
          </div></div></div>
        <div class="tntd-virtual-tree-select-dropdown" hidden><div class="tntd-virtual-tree-item">
          <button aria-label="Expand"></button><div class="tntd-virtual-tree-title"><div>TongDun</div></div>
        </div></div>
        <button id="channel" role="combobox" aria-label="Channel" onclick="document.body.dataset.channel='open'">Choose</button>
        <button>TongDun</button>
        <script>
          const field = document.querySelector('#org'), popup = document.querySelector('.tntd-virtual-tree-select-dropdown');
          field.closest('.tntd-rc-select-selector').onclick = () => { field.focus(); popup.hidden = false; field.setAttribute('aria-expanded', 'true'); };
          popup.onmousedown = e => e.preventDefault();
          field.onblur = () => { popup.hidden = true; field.setAttribute('aria-expanded', 'false'); };
          field.oninput = () => {
            document.body.dataset.query = (document.body.dataset.query || '') + '[' + field.value + ']';
            popup.firstElementChild.hidden = !!field.value;
          };
          popup.querySelector('.tntd-virtual-tree-title').onclick = () => {
            document.body.dataset.selected = 'TongDun';
          };
        </script>`,
    );
    const recording = await captureRecording({
        url,
        playwright: { chromium },
        headless: true,
        async onReady(page) {
            const search = page.getByRole('combobox', { name: 'Organization', exact: true });
            await search.click();
            await search.pressSequentially('xx');
            await search.fill('');
            await page.locator('.tntd-virtual-tree-title div').click();
            const channel = page.getByRole('combobox', { name: 'Channel' });
            await channel.focus();
            await channel.click();
            await page.getByRole('button', { name: '完成录制' }).click();
        },
    });
    const steps = generateRecordedCases(recording).cases.flatMap((entry) => lines(entry.steps));
    assert.deepEqual(steps.slice(1), [
        '点击「Organization」字段的下拉框',
        '在「Organization」下拉框中搜索「xx」',
        '清空「Organization」下拉框的搜索内容',
        '在「Organization」字段下拉框中点击「TongDun」选项',
        '点击「Channel」字段的下拉框',
    ]);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(2500);
    const engine = new Engine(page, null, {
        url,
        origins: [new URL(url).origin],
        delay: 0,
        assertTimeout: 500,
    });
    for (const step of steps) await engine.step(step);
    const check = async () => {
        assert.equal(await page.locator('body').getAttribute('data-query'), '[xx][]');
        assert.equal(await page.locator('body').getAttribute('data-selected'), 'TongDun');
        assert.equal(await page.locator('body').getAttribute('data-channel'), 'open');
    };
    await check();
    let run;
    new Function('require', renderRecordingSpec(recording))(() => ({
        test: (_title, fn) => {
            run = fn;
        },
    }));
    await run({ page });
    await check();

    // Workbooks recorded before combobox searches had their own step wording.
    engine.laya = {
        choose: async (_state, choices) => {
            assert.ok(Object.hasOwn(choices, 'Organization'));
            return { choice: 'Organization', probabilities: { Organization: 1 }, margin: 1 };
        },
    };
    await page.goto(url);
    await engine.step(steps[1]);
    await engine.step('在「Organization」输入框中输入「xx」');
    await engine.step('清空「Organization」输入框');
    await engine.step(steps[4]);
    await engine.step(steps[5]);
    await check();
});

test('matches the open Cascader with an unmounted aria-controls target, refusing duplicate choices across columns', async (t) => {
    const html = `<div role="dialog"><div class="ant-form-item"><div class="ant-form-item-label"><label>Category</label></div>
      <div class="tntd-rc-select"><div class="tntd-rc-select-selector" tabindex="0" role="combobox" aria-expanded="false" aria-controls="catalogPath_list"
       onclick="openCategory(this)">Please select</div></div></div></div>
      <div class="ant-form-item"><div class="ant-select-dropdown" hidden><div role="option" onclick="document.body.dataset.value='wrong'">Default</div></div></div>
      <div class="tntd-cascader-menus" hidden>
        <ul class="tntd-cascader-menu" role="menu">
          <li class="tntd-cascader-menu-item" role="menuitemcheckbox" title="Default"><span>Default</span></li>
          <li class="tntd-cascader-menu-item" role="menuitemcheckbox">Repeated</li></ul>
        <ul class="tntd-cascader-menu" role="menu"><li class="tntd-cascader-menu-item" role="menuitemcheckbox">Repeated</li></ul>
      </div><div role="menu"><div role="menuitemcheckbox">Default</div></div><button>Next</button>
      <script>document.querySelector('.tntd-cascader-menu-item').onclick=()=>document.body.dataset.value='Default';
        function openCategory(opener) {
          const previous=document.querySelector('.ant-select-dropdown');
          previous.hidden=false;
          opener.setAttribute('aria-expanded','true');
          setTimeout(()=>document.querySelector('.tntd-cascader-menus').hidden=false,100);
          setTimeout(()=>previous.hidden=true,180);
        }
      </script>`;
    const url = await servePage(t, html);
    const recording = await captureRecording({
        url,
        playwright: { chromium },
        headless: true,
        async onReady(page) {
            await page.getByRole('combobox').click();
            await page.locator('.ant-select-dropdown').waitFor({ state: 'hidden' });
            await page.locator('.tntd-cascader-menu-item span').click();
            await page
                .locator('.tntd-cascader-menu-item')
                .filter({ hasText: 'Repeated' })
                .last()
                .click();
            await page.getByRole('button', { name: 'Next' }).click();
            await page.getByRole('button', { name: '完成录制' }).click();
        },
    });
    const steps = generateRecordedCases(recording).cases.flatMap((item) => lines(item.steps));
    assert.deepEqual(steps.slice(1, 3), [
        '在弹窗中点击「Category」字段的下拉框',
        '在弹窗的「Category」字段下拉框中点击「Default」选项',
    ]);
    assert.match(steps[3], /待补录.*多个同名选项/);
    assert.match(steps[4], /Next/);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(url);
    const engine = new Engine(page, null, {
        url,
        origins: [new URL(url).origin],
        delay: 0,
        assertTimeout: 500,
    });
    await engine.step(steps[1]);
    await engine.step(steps[2]);
    assert.equal(await page.locator('body').getAttribute('data-value'), 'Default');
});

test('replays the visible option name beside a decorative icon and respects explicit option names and ambiguity', async (t) => {
    const value = '[Field] Login Account';
    const url = await servePage(
        t,
        `
      <div role="dialog"><div class="ant-form-item">
        <div class="ant-form-item-label"><label>Primary Dimension</label></div>
        <div class="ant-select"><div class="ant-select-selection" role="combobox"
             aria-controls="dimensions" onclick="document.querySelector('.ant-select-dropdown').hidden=false">Choose</div></div>
      </div></div>
      <div class="ant-select-dropdown" hidden><div id="dimensions"><ul role="listbox">
        <li role="option" class="ant-select-dropdown-menu-item" aria-label="Previous login account"
            title="${value}" data-value="previous">${value}</li>
        <li role="option" class="ant-select-dropdown-menu-item" title="${value}" data-value="requested"><i aria-label="icon: string"><svg aria-hidden="true"></svg></i>${value}</li>
      </ul></div></div>
      <script>document.querySelector('[role=listbox]').onclick = event => {
          document.body.dataset.selected=event.target.closest('[role=option]').dataset.value;
      }</script>`,
    );
    const recording = await captureRecording({
        url,
        playwright: { chromium },
        headless: true,
        async onReady(page) {
            await page.getByRole('combobox').click();
            await page.locator('[data-value=requested]').click();
            await page.getByRole('button', { name: '完成录制' }).click();
        },
    });
    const steps = generateRecordedCases(recording).cases.flatMap((entry) => lines(entry.steps));
    assert.deepEqual(steps.slice(1), [
        '在弹窗中点击「Primary Dimension」字段的下拉框',
        `在弹窗的「Primary Dimension」字段下拉框中点击「${value}」选项`,
    ]);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const engine = new Engine(page, null, {
        url,
        origins: [new URL(url).origin],
        delay: 0,
        assertTimeout: 500,
    });
    await page.goto(url);
    await engine.step(steps[1]);
    await engine.step(steps[2]);
    assert.equal(await page.locator('body').getAttribute('data-selected'), 'requested');

    let run;
    new Function('require', renderRecordingSpec(recording))(() => ({
        test: (_title, fn) => {
            run = fn;
        },
    }));
    await run({ page });
    assert.equal(await page.locator('body').getAttribute('data-selected'), 'requested');

    await page.goto(url);
    await engine.step(steps[1]);
    await page.locator('[data-value=requested]').evaluate((el) => el.after(el.cloneNode(true)));
    await assert.rejects(() => engine.step(steps[2]));
    assert.equal(await page.locator('body').getAttribute('data-selected'), null);

    // After removal the sole remaining text/title match has a different explicit name.
    await page
        .locator('[data-value=requested]')
        .evaluateAll((options) => options.forEach((el) => el.remove()));
    await assert.rejects(() => engine.step(steps[2]));
    assert.equal(await page.locator('body').getAttribute('data-selected'), null);
});

test('replays a custom option without a role by its explicit name across identical visible labels', async (t) => {
    const uiAdapters = [{ name: 'choices', select: { option: '[data-choice]' } }];
    const url = await servePage(
        t,
        `<button role="combobox" aria-label="Dimension" aria-controls="choices"
        onclick="document.querySelector('#choices').hidden=false">Choose</button>
      <span id="actor" hidden>Login actor</span>
      <div role="listbox" id="choices" hidden>
        <div data-choice="1" aria-label="Login account">Login</div>
        <div data-choice="2" aria-labelledby="actor" aria-label="Login account">Login</div>
      </div>
      <script>document.querySelector('#choices').onclick=event=>{
          document.body.dataset.history=(document.body.dataset.history||'')+event.target.dataset.choice;
      }</script>`,
    );
    const recording = await captureRecording({
        url,
        uiAdapters,
        playwright: { chromium },
        headless: true,
        async onReady(page) {
            await page.getByRole('combobox').click();
            await page.locator('[data-choice="1"]').click();
            await page.locator('[data-choice="2"]').click();
            await page.getByRole('button', { name: '完成录制' }).click();
        },
    });
    const steps = generateRecordedCases(recording).cases.flatMap((entry) => lines(entry.steps));
    assert.deepEqual(steps.slice(1), [
        '点击「Dimension」字段的下拉框',
        '在「Dimension」字段下拉框中点击「Login account」选项',
        '在「Dimension」字段下拉框中点击「Login actor」选项',
    ]);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const engine = new Engine(page, null, {
        url,
        origins: [new URL(url).origin],
        uiAdapters,
        delay: 0,
        assertTimeout: 500,
    });
    for (const step of steps) await engine.step(step);
    assert.equal(await page.locator('body').getAttribute('data-history'), '12');
});

test('recorded options ignore icon names, hidden glyph text and layout-visible aria-hidden copies', async (t) => {
    const url = await servePage(
        t,
        `<button role="combobox" aria-label="Country" aria-controls="countries"
        onclick="document.querySelector('#countries').hidden=false">Choose</button>
      <ul role="listbox" id="countries" hidden>
        <li role="option" id="flag">Flag Canada</li>
        <li role="option" id="country"><i aria-label="Flag"></i> Canada</li>
        <li role="option" id="greece"><i aria-label="Flag"><span hidden>glyph</span></i> Greece</li>
        <li role="option" id="copy" aria-hidden="true">Greece</li>
        <li role="option" id="icon" title="Other"><svg aria-hidden="true" width="12" height="12"></svg><span hidden>Flag Canada</span></li>
      </ul>
      <script>document.querySelector('#countries').onclick=event=>{
        document.body.dataset.history=(document.body.dataset.history||'')+'/'+event.target.closest('li').id;
      }</script>`,
    );
    const recording = await captureRecording({
        url,
        playwright: { chromium },
        headless: true,
        async onReady(page) {
            await page.getByRole('combobox').click();
            await page.locator('#flag').click();
            await page.locator('#greece').click();
            await page.locator('#icon').click();
            await page.getByRole('button', { name: '完成录制' }).click();
        },
    });
    const steps = generateRecordedCases(recording).cases.flatMap((entry) => lines(entry.steps));
    assert.deepEqual(steps.slice(1), [
        '点击「Country」字段的下拉框',
        '在「Country」字段下拉框中点击「Flag Canada」选项',
        '在「Country」字段下拉框中点击「Greece」选项',
        '在「Country」字段下拉框中点击「Other」选项',
    ]);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const engine = new Engine(page, null, {
        url,
        origins: [new URL(url).origin],
        delay: 0,
        assertTimeout: 500,
    });
    await page.goto(url);
    await engine.step(steps[1]);
    // The remaining Canada row has an accessible name of "Flag Canada", yet
    // the recorder identifies it as Canada. Losing the requested row must stop replay.
    await page.locator('#flag').evaluate((el) => el.remove());
    assert.equal(
        await page.getByRole('option', { name: 'Flag Canada', exact: true }).getAttribute('id'),
        'country',
    );
    await assert.rejects(() => engine.step(steps[2]));
    assert.equal(await page.locator('body').getAttribute('data-history'), null);

    await page.reload();
    for (const step of steps.slice(1)) await engine.step(step);
    assert.equal(await page.locator('body').getAttribute('data-history'), '/flag/greece/icon');
    const target = recording.actions.findLast(
        (action) => action.target?.locator === 'selectOption',
    ).target;
    const withCheckpoint = {
        ...recording,
        actions: [...recording.actions, { kind: 'assert', assertion: 'visible', target }],
    };
    let run;
    new Function('require', renderRecordingSpec(withCheckpoint))(() => ({
        expect,
        test: (_title, fn) => {
            run = fn;
        },
    }));
    await run({ page });
    assert.equal(await page.locator('body').getAttribute('data-history'), '/flag/greece/icon');
});

test('Category captures semantic menu choices and random replay commits an enabled leaf', async (t) => {
    const html = `<div role="dialog"><div class="tntd-form-item">
      <div class="tntd-form-item-label"><label>Category</label></div>
      <div class="tntd-select tntd-cascader"><div class="tntd-select-selector">
        <input id="catalogPath" role="combobox" readonly aria-controls="catalogPath_list" aria-expanded="false">
      </div></div></div></div>
      <div class="tntd-select-dropdown tntd-cascader-dropdown" hidden>
        <div class="tntd-cascader-menus"><ul role="menu">
          <li role="menuitemcheckbox" class="tntd-cascader-menu-item-expand"><span>Default</span></li>
          <li role="menuitemcheckbox" aria-disabled="true">Disabled</li>
        </ul></div></div>
      <script>
      const popup=document.querySelector('.tntd-select-dropdown');
      const field=document.querySelector('input');
      field.parentElement.onclick=()=>{field.setAttribute('aria-expanded','true');popup.hidden=false};
      popup.onclick=e=>{
        const pick=e.target.closest('li').textContent;
        if(pick==='Default'){
          const child=document.createElement('ul');
          child.setAttribute('role','menu');
          child.innerHTML='<li role="menuitemcheckbox"><span>Leaf A</span></li><li role="menuitemcheckbox">Leaf B</li>';
          setTimeout(()=>popup.firstElementChild.append(child),60);
        }else if(pick!=='Disabled'){field.value=pick;popup.hidden=true;field.setAttribute('aria-expanded','false')}
      };</script>`;
    const url = await servePage(t, html);
    const capture = await captureRecording({
        url,
        playwright: { chromium },
        headless: true,
        async onReady(page) {
            await page.getByRole('combobox').click();
            await page.getByText('Default', { exact: true }).click();
            await page.getByText('Leaf A', { exact: true }).click();
            await page.getByRole('button', { name: '完成录制' }).click();
        },
    });
    const picks = capture.actions.filter((a) => a.target?.locator === 'selectOption');
    assert.deepEqual(
        picks.map((a) => [a.target.field.name, a.target.name]),
        [
            ['Category', 'Default'],
            ['Category', 'Leaf A'],
        ],
    );
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(url);
    const engine = new Engine(page, null, {
        url,
        origins: [new URL(url).origin],
        delay: 0,
        assertTimeout: 1500,
        decisionStrategy: 'fallback',
    });
    await engine.step('在弹窗中点击「Category」字段的下拉框');
    await engine.step('在弹窗的「Category」字段下拉框中选择任一可用选项');
    assert.match(await page.getByRole('combobox').inputValue(), /^Leaf [AB]$/);
});

test('verifies the committed cascader path against its open branch and keeps ordinary slashed labels exact', async (t) => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const popup =
        '<div class="tntd-cascader-menus" id="choices" hidden><ul role="menu"><li class="tntd-cascader-menu-item tntd-cascader-menu-item-active" aria-expanded="true" title="Default">Default</li></ul><ul role="menu"><div class="rc-virtual-list-holder-inner"><li class="tntd-cascader-menu-item" role="menuitemcheckbox">一级</li></div></ul></div>';
    const html =
        '<div role="dialog"><label>Category</label><div role="combobox" aria-label="Category" aria-controls="choices" aria-expanded="true" style="min-height:24px"><span class="tntd-select-selection-item" title="一级"></span></div></div>' +
        popup;
    const engine = new Engine(page, null, {
        url: 'http://test.local/',
        origins: ['http://test.local'],
        delay: 0,
        maxSteps: 15,
        assertTimeout: 150,
        decisionStrategy: 'off',
    });
    async function setup(shown, flat) {
        await page.setContent(html);
        await page.evaluate(
            ({ shown, flat }) => {
                const choices = document.getElementById('choices');
                if (flat) {
                    choices.className = 'ant-select-dropdown';
                    choices.querySelector('li[role]').setAttribute('role', 'option');
                }
                choices.hidden = false;
                choices.onclick = () => {
                    document.querySelector('span').innerText = shown;
                    choices.hidden = true;
                };
            },
            { shown, flat },
        );
    }
    const step = '在弹窗的「Category」字段下拉框中随机选择，无法随机时使用录制值「一级」';
    await setup('Default / 一级', false);
    await engine.step(step);
    await setup('Other / 一级', false);
    await assert.rejects(() => engine.step(step), /未确认选中/);
    await setup('Default / 一级', true);
    await page.locator('span').evaluate((el) => el.removeAttribute('title'));
    await assert.rejects(() => engine.step(step), /未确认选中/);
});

test('record and replay tag removal and an English calendar date across years', async (t) => {
    const url = await servePage(
        t,
        `<div role="dialog">
      <div class="ant-form-item"><div class="ant-form-item-label"><label>Portals</label></div>
      <span class="ant-select-selection__choice"><span class="ant-select-selection__choice__content">Portal A</span>
      <button class="ant-select-selection__choice__remove" onclick="this.parentNode.remove()">×</button></span></div>
      <div class="ant-form-item"><div class="ant-form-item-label"><label>Date</label></div>
      <span class="ant-calendar-picker" onclick="panel.hidden=false"><input id="chosen" readonly></span></div></div>
      <div class="ant-calendar" id="panel" hidden><a class="ant-calendar-next-year-btn">Next year</a>
      <input class="ant-calendar-input" onkeydown="if(event.key==='Enter'){chosen.value=this.value;panel.hidden=true}">
      <table><tr><td title="December 7, 2029" onclick="chosen.value='2029-12-07';panel.hidden=true">7</td></tr></table></div>`,
    );
    const recording = await captureRecording({
        url,
        playwright: { chromium },
        headless: true,
        async onReady(page) {
            await page.getByText('×').click();
            await page.locator('#chosen').click();
            await page.getByText('Next year').click();
            await page.getByTitle('December 7, 2029').click();
            await page.getByRole('button', { name: '完成录制' }).click();
        },
    });
    const steps = generateRecordedCases(recording).cases.flatMap((item) => lines(item.steps));
    assert.deepEqual(steps.slice(1), [
        '在弹窗的「Portals」移除已选项「Portal A」',
        '在弹窗的「Date」选择日期「2029-12-07」',
    ]);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    let run;
    new Function('require', renderRecordingSpec(recording))(() => ({
        test: (_title, fn) => {
            run = fn;
        },
        expect,
    }));
    await run({ page });
    assert.equal(await page.locator('#chosen').inputValue(), '2029-12-07');
    assert.equal(await page.getByText('Portal A').count(), 0);
});
