import { routeMapper } from './recorded-routes.mjs';
import path from 'node:path';
import { Engine } from './engine.mjs';
import { Workflow, readReplayFile, workbookCommand } from './workflow.mjs';
import { enforceReplayPolicy } from './workflow-policy.mjs';
import {
    restoreRecordedCase,
    restoreNavigationDestinations,
    legacyLoginSetup,
    assessNavigationHealth,
} from './recording-cases.mjs';
import { recordedLoginCase } from './login-form.mjs';
import { applyReplayInputs } from './recorded-replay-inputs.mjs';
import { describe, lines, parseData } from './language.mjs';

export async function readCases(plan, config, model) {
    const file = path.resolve(plan.excel);
    const { format } = await workbookCommand(config, 'detect', { path: file });
    let cases, recordedPages;
    if (format === 'structured') {
        const input = await readReplayFile({ ...config, caseFile: file });
        if (new URL(input.moduleUrl).pathname !== new URL(plan.url).pathname)
            throw Error('测试地址与用例模块路径不一致');
        cases = input.cases;
    } else {
        const input = await model.request({ action: 'read_excel', path: file });
        const map = routeMapper(input.recordedPages?.[0], plan.url);
        recordedPages = input.recordedPages?.map(page => map(page));
        cases = restoreNavigationDestinations(
            applyReplayInputs(input.cases, plan.replayInputs).map((c) =>
                restoreRecordedCase(c, plan.url, input.recordedPages?.[0]),
            ),
            plan.url,
        );
    }
    if (plan.wholeWorkbook) {
        if (!cases.length) throw Error('工作簿没有可执行用例');
        if (
            plan.workbookRows &&
            JSON.stringify(plan.workbookRows) !== JSON.stringify(cases.map((c) => c.key || c.id))
        )
            throw Error('工作簿行已变化，请重新选择');
        return cases.map((item) => describeCase(item, format, plan, config));
    }
    const matches = cases.filter((c) =>
        plan.row
            ? (c.key || c.id) === plan.row.key && c.id === plan.row.id && c.title === plan.row.title
            : c.key === plan.case || c.id === plan.case,
    );
    if (matches.length !== 1) throw Error('请选择工作簿中唯一的一条用例（编号或 sheet:row）');
    return [{ ...describeCase(matches[0], format, plan, config), recordedPages }];
}

function describeCase(item, format, plan, config) {
    const form = format !== 'structured' ? recordedLoginCase(item, plan.url) : null;
    let login = false;
    if (format === 'structured') enforceReplayPolicy({ cases: [item] }, config);
    else {
        if (!form && lines(item.steps).some((step) => describe(step).verb === 'manualPassword'))
            throw Error('此用例含手动密码输入，请在可见窗口回放。');
        const scene = parseData(item.data).recordedScene;
        const legacy = legacyLoginSetup(item);
        if (legacy && !legacy.setupOnly) throw Error('请把登录与业务操作拆成独立用例后再并发执行');
        login = !!form || scene?.kind === 'login' || Boolean(legacy?.setupOnly);
    }
    const length = login
        ? 1
        : format === 'structured'
          ? item.steps.length
          : lines(item.steps).length;
    if (!plan.wholeWorkbook && Object.keys(plan.steps ?? {}).some((key) => Number(key) > length))
        throw Error('配置的步骤序号超过用例步骤数');
    return { item, format, login, form, length };
}

export async function executeCase(
    page,
    { item, format },
    session,
    model,
    settings,
    preparing = false,
    continuation = false,
) {
    let result;
    if (format === 'structured') {
        const workflow = new Workflow(page, model, settings, 'execute', session.diagnostics);
        [result] = await workflow.replay({ cases: [item] });
    } else {
        const engine = new Engine(page, model, settings, session.diagnostics);
        if (!preparing && continuation) engine.completedSample = session.completedSample;
        if (!preparing) engine.completedCreatedRecord = session.createdRecord;
        const scene = parseData(item.data).recordedScene;
        result = await engine.runCase(
            { ...item, url: scene?.url || item.url || settings.url },
            { continueRecording: continuation, useRecordedStepCount: Boolean(scene?.kind) },
        );
        assessNavigationHealth(item, result);
        session.createdRecord = engine.completedCreatedRecord;
        session.completedSample = engine.completedSample;
    }
    return result;
}
