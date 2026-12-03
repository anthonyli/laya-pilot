import { HEALTH_EXPECTATIONS, OPTIONAL_API_EXPECTATION } from './diagnostics.mjs';

function recordedChecks(sample, reason) {
    if (sample?.checks) return sample.checks;
    // Older runs kept just the combined assertion text. Only identify known checks.
    for (const text of [...Object.values(HEALTH_EXPECTATIONS), OPTIONAL_API_EXPECTATION]) {
        if (reason.startsWith(text + '：')) {
            const detail = reason.slice(text.length + 1);
            const unverified = /未观察到成功响应|本轮未观察到接口请求|未完成该项观察|尚未观察到/.test(detail);
            return [{ text, reason: detail, status: unverified ? '未验证' : '未通过' }];
        }
    }
    return [];
}

export function loadTraces(result) {
    let offset = 0;
    const cases = (result.workbook || [{id: result.case, title: result.title, stepCount: result.steps.length}])
        .map((item, index) => {
            const steps = Number.isInteger(item.stepCount) && Number.isInteger(offset)
                ? result.steps.slice(offset, offset + item.stepCount) : [];
            offset += item.stepCount;
            return { ...item, label: (result.workbook ? '用例 ' + (index + 1) + ' · ' : '') + item.title,
                steps };
        });
    return result.phases.flatMap((phase, pi) => phase.rounds.map((round, ri) => {
        const problems = [];
        const warnings = [];
        const actual = new Map(round.steps.map(step => [step.index, step]));
        const rows = cases.map((item, i) => {
            const sample = round.cases?.[i];
            const steps = item.steps.map(def => ({ def, run: actual.get(def.index) }));
            const status = sample ? sample.skipped ? '未执行' : sample.ok ? '通过' : '未通过'
                : !result.workbook && (round.businessStarted || round.steps.length || round.ok)
                  ? round.ok ? '通过' : '未通过' : '未执行';
            const original = sample?.reason || round.reason || '';
            const reason = original.startsWith(item.title + '：') ? original.slice(item.title.length + 1) : original;
            const issues = [];
            for (const event of sample?.warnings || []) {
                const name = actual.get(event.step)?.name;
                const location = event.step ? ['第 ' + event.step + ' 步', name].filter(Boolean).join(' · ') : '用例执行期间';
                warnings.push({ caseLabel: item.label, location, stage: '脚本警告', reason: event.message });
            }
            if (status === '未通过') {
                const step = steps.find(s => s.run && !s.run.ok);
                const last = steps.at(-1);
                const checks = recordedChecks(sample, reason);
                if (step) issues.push({ stage: '操作失败', location: '第 ' + step.def.index + ' 步 · ' + step.run.name, reason });
                for (const check of checks) {
                    const after = last && steps.every(s => s.run?.ok)
                        ? '第 ' + last.def.index + ' 步完成后 · ' + last.def.name : '用例检查';
                    issues.push({ stage: '检查' + check.status, location: after, check: check.text, reason: check.reason });
                }
                if (!issues.length) issues.push({stage:'用例未通过', location:'用例执行', reason});
                for (const issue of issues) {
                    issue.caseLabel = item.label;
                    issue.evidence = sample?.evidence || (!result.workbook ? round.evidence : undefined);
                    problems.push(issue);
                }
            }
            return {item, sample, steps, status, issues};
        });
        if (!round.ok && !problems.length) {
            const setup = round.prerequisite?.ok === false || round.reason?.startsWith('前置用例');
            problems.push({stage: setup ? '前置未通过' : '执行未通过', location: setup ? result.prerequisite?.title : '准备或执行',
                reason: round.reason, evidence: round.prerequisite?.evidence || round.evidence});
        }
        return {phase:phase.name, round, rows, problems, warnings, anchor:'round-' + pi + '-' + ri};
    }));
}

export function loadIssueTable(traces) {
    return {
        title: '问题定位', link: 8, statusColumn:'结果',
        header: ['账号','阶段','轮次','用例','位置','结果','检查项','原因','证据'],
        rows: traces.flatMap(({round, phase, problems, warnings}) => [...problems, ...warnings].map(p =>
            [round.account,phase,round.number,p.caseLabel,p.location,p.stage,p.check,p.reason,p.evidence])),
    };
}
