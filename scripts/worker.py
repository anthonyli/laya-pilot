"""Offline typed Laya decisions and read-only Excel import. No per-module recipes."""

import os, sys, json, time, contextlib, re

os.environ.setdefault('USE_TF', '0')
os.environ.setdefault('TOKENIZERS_PARALLELISM', 'false')
ALIASES = {
    'id': ['测试编号', '用例编号', '编号', 'caseid', 'id'],
    'title': ['测试用例名称', '测试用例', '用例名称', '标题', 'title', 'name', 'testcase'],
    'steps': ['测试步骤', '操作步骤', '步骤', 'steps', 'teststeps'],
    'expected': ['预期结果', '期望结果', '预期', 'expected', 'expectedresult'],
    'preconditions': ['前提条件', '前置条件', '前提', 'preconditions'],
    'data': ['测试数据', '数据', 'testdata', 'data'],
    'url': ['页面地址', '网址', 'url', 'pageurl'],
    'source_result': [
        '实际执行结果',
        '实际结果',
        '测试结果',
        'actualresult',
        'testresult',
        'result',
    ],
}


def normalize(s):
    return re.sub(r'[\s_\-]', '', str(s or '')).lower()


def _merge_bounds(filename):
    """Return merged ranges as (min_col, min_row, max_col, max_row), keyed by sheet."""
    from openpyxl import load_workbook
    from openpyxl.utils import range_boundaries

    book = load_workbook(filename, data_only=False)
    try:
        return {
            sheet.title: [
                range_boundaries(str(cell_range)) for cell_range in sheet.merged_cells.ranges
            ]
            for sheet in book.worksheets
        }
    finally:
        book.close()


def _merged_with_case(bounds, row, columns, anchor_row):
    """True when an identity column on this row shares a merge with the previous case."""
    for column in columns:
        if column is None:
            continue
        excel_column = column + 1
        for min_col, min_row, max_col, max_row in bounds:
            if (
                min_col <= excel_column <= max_col
                and min_row <= anchor_row <= max_row
                and min_row < row <= max_row
            ):
                return True
    return False


def read_excel(filename):
    from openpyxl import load_workbook

    merges = _merge_bounds(filename)
    wb = load_workbook(filename, read_only=True, data_only=False)
    cases = []
    warnings = []
    try:
        return _read_sheets(wb, cases, warnings, merges)
    finally:
        wb.close()


def _read_sheets(wb, cases, warnings, merges):
    click_steps = {}
    recorded_pages = []
    for sheet in wb:
        if sheet.title == '点击接口' and next(sheet.values, ())[:8] == (
            '用例编号',
            '步骤序号',
            '录制步骤',
            '方法',
            '接口',
            '状态码',
            '响应时间（毫秒）',
            '结果',
        ):
            for cid, index, step, method, endpoint, status, ms, outcome, *types in sheet.values:
                if not isinstance(index, int) or not isinstance(step, str):
                    continue
                steps = click_steps.setdefault(str(cid), {})
                entry = steps.setdefault(index, dict(index=index, step=step, requests=[]))
                if method and endpoint:
                    entry['requests'].append(
                        dict(
                            method=method,
                            endpoint=endpoint,
                            status=status,
                            durationMs=ms,
                            outcome=outcome,
                            **dict(zip(('resourceType', 'mimeType'), types)),
                        )
                    )
            continue
        if sheet.title == '表单校验候选' and next(sheet.values, ())[:3] == ('页面', '表单', '字段'):
            # Review notes for the tester. They are not executable cases.
            continue
        if sheet.title == '录制页面' and next(sheet.values, ()) == ('访问顺序', '页面 URL'):
            recorded_pages = [
                url
                for index, url in sheet.values
                if isinstance(index, int) and isinstance(url, str)
            ]
            continue
        mapping = None
        for rowno, row in enumerate(sheet.iter_rows(), 1):
            vals = [str(c.value if c.value is not None else '') for c in row]
            if mapping is None:
                names = [normalize(v) for v in vals]
                found = {
                    key: next((i for i, n in enumerate(names) if n in synonyms), None)
                    for key, synonyms in ALIASES.items()
                }
                if found['steps'] is not None and found['expected'] is not None:
                    mapping = found
                    continue
                if rowno >= 15:
                    break
                continue
            get = lambda key: (
                vals[mapping[key]]
                if mapping.get(key) is not None and mapping[key] < len(vals)
                else ''
            )
            if not any(v.strip() for v in vals):
                continue
            if not get('steps') and not get('expected'):
                continue
            cid = get('id') or f'{sheet.title}-{rowno}'
            if cid.isdigit():
                cid = cid.zfill(3)
            # source_result records a previous run. It is not an input to this
            # execution, so a formula there is kept as raw text and does not block.
            formulas = [
                row[index].coordinate
                for key, index in mapping.items()
                if key != 'source_result'
                and index is not None
                and index < len(row)
                and row[index].data_type == 'f'
            ]
            item = {
                **{key: get(key) for key in ALIASES},
                'id': cid,
                'sheet': sheet.title,
                'row': rowno,
                'key': f'{sheet.title}:{rowno}',
                'import_error': ('执行列含公式，需提供明确文本：' + ','.join(formulas))
                if formulas
                else '',
            }
            # Id and title are optional, so a blank pair is its own case. Continue only
            # when an id or title cell is merged into the previous case on this sheet.
            anchor = cases[-1] if cases and cases[-1]['sheet'] == sheet.title else None
            blank_identity = not get('id') and not get('title')
            linked = bool(
                anchor
                and _merged_with_case(
                    merges.get(sheet.title, ()),
                    rowno,
                    (mapping.get('id'), mapping.get('title')),
                    anchor['row'],
                )
            )
            repeated_id = (
                linked
                and get('id') == anchor['id']
                and not get('title')
                and _merged_with_case(
                    merges.get(sheet.title, ()), rowno, (mapping.get('title'),), anchor['row']
                )
            )
            if linked and (blank_identity or repeated_id):
                for key in ('steps', 'expected', 'preconditions', 'data', 'import_error'):
                    if item[key]:
                        cases[-1][key] += ('\n' if cases[-1][key] else '') + item[key]
            else:
                if linked:
                    warnings.append(
                        f'{sheet.title}:第{rowno}行的编号或名称单元格与第{anchor["row"]}行合并，'
                        '但本行又填写了编号或名称，无法确定是否为同一条用例，已按独立用例保留'
                    )
                elif (
                    anchor
                    and anchor.get('_supplied_identity')
                    and blank_identity
                    and (mapping.get('id') is not None or mapping.get('title') is not None)
                ):
                    warnings.append(
                        f'{sheet.title}:第{rowno}行没有用例编号和用例名称，'
                        '且编号或名称单元格未与上一条用例合并，'
                        '无法判断它是独立用例还是续行，已按独立用例保留'
                    )
                item['_supplied_identity'] = not blank_identity
                cases.append(item)
        if mapping is None:
            warnings.append(f'{sheet.title}:前15行找不到步骤与预期结果表头，未读取')
    for case in cases:
        case.pop('_supplied_identity', None)
        if '_FalconCaseId' in wb.defined_names:
            case['falconExport'] = True
        if case['sheet'] == '测试用例' and case['id'] in click_steps:
            case['clickSteps'] = list(click_steps[case['id']].values())
    return {'cases': cases, 'warnings': warnings, 'recordedPages': recorded_pages}


agent = None
for line in sys.stdin:
    req = {}
    try:
        req = json.loads(line)
        if req['action'] == 'read_excel':
            result = read_excel(req['path'])
        else:
            if agent is None:
                start = time.perf_counter()
                desktop_progress = os.environ.get('LAYA_DESKTOP_MODEL_PROGRESS') == '1'
                if desktop_progress:
                    print('{"modelProgress":"loading"}', flush=True)
                with contextlib.redirect_stdout(sys.stderr):
                    import laya, torch

                    torch.set_num_threads(4)
                    agent = laya.load(req['model'], device='cpu')
                load_ms = round((time.perf_counter() - start) * 1000, 2)
                if desktop_progress:
                    print('{"modelProgress":"ready"}', flush=True)
            if req['action'] == 'load':
                result = {'load_ms': load_ms, 'device': 'cpu'}
            elif req['action'] == 'decide':
                if not 2 <= len(req['criteria']) <= 8:
                    raise ValueError('每次选择必须有2至8个候选，包括无法判断选项')
                start = time.perf_counter()
                with contextlib.redirect_stdout(sys.stderr):
                    answer = agent.predict(
                        req['state'],
                        {
                            'scenario': {
                                'type': 'choice',
                                'instructions': '用户请求对应哪个操作？',
                                'criteria': req['criteria'],
                            }
                        },
                    )['answers']['scenario']
                result = {**answer, 'inference_ms': round((time.perf_counter() - start) * 1000, 2)}
            else:
                raise ValueError('不支持的请求')
        print(json.dumps({'id': req['id'], **result}, ensure_ascii=False), flush=True)
    except Exception as e:
        print(
            json.dumps(
                {'id': req.get('id'), 'error': f'{type(e).__name__}: {e}'}, ensure_ascii=False
            ),
            flush=True,
        )
