import fs from 'node:fs/promises';
import path from 'node:path';
import { publishLatestReport, writeReportSheets } from './run-index.mjs';

function summarizeStep(def, phase) {
    const rounds = phase.rounds;
    const samples = rounds.flatMap((r) => r.steps.filter((s) => s.index === def.index));
    const times = samples
        .filter((s) => s.ok)
        .map((s) => s.durationMs)
        .sort((a, b) => a - b);
    const average = times.length ? times.reduce((sum, t) => sum + t, 0) / times.length : null;
    const limit = def.slaSeconds * 1000;
    const inWindow = samples.filter(
        (sample) => sample.ok && sample.at <= phase.startedAt + phase.measurementMs,
    ).length;
    const perHour = phase.measurementMs ? (inWindow * 3600000) / phase.measurementMs : 0;
    return {
        ...def,
        perHour,
        tps: perHour / 3600,
        inWindow,
        success: times.length,
        failures: samples.length - times.length,
        averageMs: average,
        p95Ms: times[Math.ceil(times.length * 0.95) - 1] ?? null,
        maxMs: times.at(-1) ?? null,
        aboveTarget: times.filter((t) => t > limit).length,
        status: average === null ? '无有效样本' : average <= limit ? '通过' : '未达标',
    };
}

export function summarizeLoad(result) {
    return result.phases.map((p) => {
        const success = p.rounds.filter((r) => r.ok);
        const completed = success.filter((r) => r.endMs <= p.measurementMs).length;
        const hours = p.measurementMs / 3600000;
        const perHour = hours ? completed / hours : 0;
        const steps = result.steps.map((def) => summarizeStep(def, p));
        const events = p.rounds
            .flatMap((r) => [
                [r.startMs, 1],
                [r.endMs, -1],
            ])
            .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        let active = 0,
            peakActive = 0;
        const timeline = events.map(([ms, change]) => {
            active += change;
            peakActive = Math.max(peakActive, active);
            return { ms, active };
        });
        const peakOnline = p.online.reduce((peak, e) => Math.max(peak, e.count), 0);
        const volumeOk = p.target.rounds
            ? completed >= p.target.rounds
            : perHour + 1e-8 >= p.target.perHour;
        const ok =
            !p.cancelled &&
            volumeOk &&
            (Boolean(p.target.rounds) || peakOnline >= result.concurrency) &&
            p.rounds.length > 0 &&
            success.length === p.rounds.length &&
            steps.length > 0 &&
            steps.every((s) => s.status === '通过');
        return {
            name: p.name,
            startedAt: p.startedAt,
            measurementMs: p.measurementMs,
            target: p.target,
            targetConcurrency: result.concurrency,
            peakOnline,
            peakActive,
            attempts: p.rounds.length,
            successful: success.length,
            failed: p.rounds.length - success.length,
            completedInWindow: completed,
            late: success.length - completed,
            perHour,
            tps: perHour / 3600,
            volumeOk,
            ok,
            steps,
            timeline,
            status: p.cancelled ? '已取消' : ok ? '通过' : '未通过',
        };
    });
}

const number = (value, digits = 2) => (value == null ? null : Number(value.toFixed(digits)));
function reportTables(result, summary) {
    const prefix = [result.role, result.title];
    return [
        {
            title: '业务负载',
            header: [
                '账号分组',
                '业务功能',
                '阶段',
                '开始时间',
                '测量秒数',
                '目标并发',
                '在线峰值',
                '执行中峰值',
                '目标轮数',
                '目标笔/小时',
                '尝试',
                '成功',
                '失败',
                '窗口内成功',
                '窗口后成功',
                '实测笔/小时',
                '实测 TPS',
                '吞吐或轮数达标',
                '结果',
            ],
            rows: summary.map((s) => [
                ...prefix,
                s.name,
                new Date(s.startedAt).toISOString(),
                number(s.measurementMs / 1000),
                result.concurrency,
                s.peakOnline,
                s.peakActive,
                s.target.rounds,
                s.target.perHour,
                s.attempts,
                s.successful,
                s.failed,
                s.completedInWindow,
                s.late,
                number(s.perHour),
                number(s.tps, 4),
                s.volumeOk ? '是' : '否',
                s.status,
            ]),
        },
        {
            title: '步骤响应',
            header: [
                '账号分组',
                '业务功能',
                '阶段',
                '步骤',
                '名称',
                '平均目标（秒）',
                '思考（秒）',
                '有效样本',
                '失败样本',
                '窗口内成功',
                '实测步骤/小时',
                '实测步骤/秒',
                '平均（秒）',
                'P95（秒）',
                '最慢（秒）',
                '超过目标次数',
                '超过目标占比（%）',
                '结果',
            ],
            rows: summary.flatMap((s) =>
                s.steps.map((step) => [
                    ...prefix,
                    s.name,
                    step.index,
                    step.name,
                    step.slaSeconds,
                    step.thinkSeconds,
                    step.success,
                    step.failures,
                    step.inWindow,
                    number(step.perHour),
                    number(step.tps, 4),
                    ...[step.averageMs, step.p95Ms, step.maxMs].map((ms) =>
                        ms == null ? null : number(ms / 1000, 3),
                    ),
                    step.aboveTarget,
                    step.success ? number((100 * step.aboveTarget) / step.success) : null,
                    step.status,
                ]),
            ),
        },
        {
            title: '执行明细',
            header: [
                '阶段',
                '轮次',
                '账号',
                '开始偏移（秒）',
                '结束偏移（秒）',
                '结果',
                '失败步骤',
                '原因',
                '证据',
            ],
            rows: result.phases.flatMap((p) =>
                p.rounds.map((r) => [
                    p.name,
                    r.number,
                    r.account,
                    number(r.startMs / 1000),
                    number(r.endMs / 1000),
                    r.ok ? '通过' : '失败',
                    r.steps.find((s) => !s.ok)?.name,
                    r.reason,
                    r.evidence,
                ]),
            ),
        },
    ];
}

const escape = (s) =>
    String(s ?? '—').replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
function htmlTable(table) {
    return (
        '<section><h2>' +
        escape(table.title) +
        '</h2><div class="scroll"><table><thead><tr>' +
        table.header.map((h) => '<th>' + escape(h) + '</th>').join('') +
        '</tr></thead><tbody>' +
        table.rows
            .map(
                (row) =>
                    '<tr>' +
                    row
                        .map((v, i) => {
                            const link =
                                table.header[i] === '证据' &&
                                typeof v === 'string' &&
                                /^samples[\\/]/.test(v) &&
                                !v.includes('..');
                            return (
                                '<td>' +
                                (link
                                    ? '<a href="' + escape(v.replaceAll('\\', '/')) + '">截图</a>'
                                    : escape(v)) +
                                '</td>'
                            );
                        })
                        .join('') +
                    '</tr>',
            )
            .join('') +
        '</tbody></table></div></section>'
    );
}

function concurrencyChart(phase, stats) {
    const width = 720,
        height = 80,
        max = Math.max(1, stats.peakActive, stats.peakOnline);
    const x = (ms) => Math.min(width, Math.max(0, (width * ms) / phase.elapsedMs)).toFixed(1);
    const y = (n) => (height - 6 - ((height - 12) * n) / max).toFixed(1);
    const line = (events) =>
        'M0 ' + y(0) + events.map(([ms, n]) => ' H' + x(ms) + ' V' + y(n)).join('') + ' H' + width;
    return (
        '<figure><figcaption>' +
        escape(phase.name) +
        ' · 在线账号（蓝）与执行中轮次（绿），横轴 0 至 ' +
        number(phase.elapsedMs / 1000) +
        ' 秒，纵轴 0 至 ' +
        max +
        '</figcaption><svg role="img" aria-label="并发变化" viewBox="0 0 720 80"><path d="' +
        line(phase.online.map((e) => [e.at - phase.startedAt, e.count])) +
        '" stroke="#2563aa"/><path d="' +
        line(stats.timeline.map((e) => [e.ms, e.active])) +
        '" stroke="#087753"/></svg></figure>'
    );
}

export async function writeLoadReport(out, result, python) {
    const summary = summarizeLoad(result);
    const tables = reportTables(result, summary);
    const passed = !result.cancelled && summary.length > 0 && summary.every((s) => s.ok);
    const verdict = result.cancelled ? '已取消' : passed ? '通过' : '未通过';
    await fs.writeFile(
        path.join(out, 'results.json'),
        JSON.stringify({ ...result, summary, verdict }),
        { mode: 0o600 },
    );
    await writeReportSheets(out, tables, python);
    const charts = result.phases.map((p, i) => concurrencyChart(p, summary[i])).join('');
    const html =
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>并发压测报告</title><style>body{font:15px/1.5 system-ui;margin:clamp(16px,3vw,48px);color:#192b3a}h1{font-size:28px}h2{font-size:19px;margin-top:2em}.scroll{overflow:auto}table{border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{text-align:left;border-bottom:1px solid #cad4de;padding:8px 12px;white-space:nowrap}th{background:#eef3f7}a{color:#145d99}svg{width:min(100%,720px);display:block;background:#f2f6f8}svg path{fill:none;stroke-width:2}figure{margin:20px 0}</style><h1>' +
        escape(result.title) +
        ' · ' +
        verdict +
        '</h1><p>' +
        escape(result.role) +
        ' · ' +
        result.accounts.length +
        ' 个已选账号 · ' +
        result.concurrency +
        ' 个并发名额</p><p>吞吐按测量窗口内成功完成的业务计算。响应时间采用成功步骤的平均值，思考时间单列。失败和无有效样本会影响阶段结果。</p><a href="results.xlsx">下载 Excel 报告</a> · <a href="results.json">原始数据</a>' +
        htmlTable(tables[0]) +
        charts +
        tables.slice(1).map(htmlTable).join('') +
        '</html>';
    await fs.writeFile(path.join(out, 'index.html'), html);
    publishLatestReport(out, process.cwd(), {
        verdict,
        total: summary.length,
        passed: summary.filter((s) => s.ok).length,
        failed: summary.filter((s) => !s.ok).length,
    });
    return passed;
}
