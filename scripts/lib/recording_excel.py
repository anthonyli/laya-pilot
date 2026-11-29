"""Fill the shipped Excel case template with a converted recording."""

import json
import sys
from copy import copy
from openpyxl import load_workbook


recording = json.load(sys.stdin)
cases = recording['cases']
book = load_workbook(sys.argv[1])
sheet = book['测试用例']
fields = ['id', 'title', 'preconditions', 'data', 'steps', 'expected']
headers = ['用例编号', '用例名称', '前置条件', '测试数据', '测试步骤', '预期结果']
if [cell.value for cell in sheet[1]] != headers:
    raise ValueError('用例模板表头已经变化')
if any(case.get('url') for case in cases):
    fields.append('url')
    headers.append('页面地址')
    column = sheet.cell(1, len(fields), '页面地址')
    column._style = copy(sheet['F1']._style)
    sheet.column_dimensions['G'].width = 55
for row in sheet.iter_rows(min_row=2):
    for cell in row:
        cell.value = None
row = 2
for case in cases:
    # Merged identity cells let the existing importer reassemble one long case.
    first = row
    step_lines = case['steps'].split('\n')
    for offset in range(0, len(step_lines), 12):
        values = {
            field: case.get(field, '') if offset == 0 or field == 'id' else '' for field in fields
        }
        values['steps'] = '\n'.join(step_lines[offset : offset + 12])
        for column, field in enumerate(fields, 1):
            cell = sheet.cell(row, column)
            value = values[field]
            if len(value) > 32767:
                raise ValueError(f'{case["id"]} 的{headers[column - 1]}超过单元格上限')
            cell.value = value
            cell.data_type = 's'
            if row > 2:
                cell.alignment = copy(sheet.cell(2, column).alignment)
        lines = max(value.count('\n') + 1 for value in values.values())
        sheet.row_dimensions[row].height = max(
            sheet.row_dimensions[row].height or 0, min(409, 22 * lines)
        )
        row += 1
    if row - first > 1:
        sheet.merge_cells(start_row=first, end_row=row - 1, start_column=2, end_column=2)
if any(case.get('clickSteps') for case in cases):
    network = book.create_sheet('点击接口')
    network.append(
        [
            '用例编号',
            '步骤序号',
            '录制步骤',
            '方法',
            '接口',
            '状态码',
            '响应时间（毫秒）',
            '结果',
            '资源类型',
            '媒体类型',
        ]
    )
    for case in cases:
        for step in case.get('clickSteps', []):
            for req in step['requests'] or [{}]:
                network.append(
                    [
                        case['id'],
                        step['index'],
                        step['step'],
                        req.get('method'),
                        req.get('endpoint'),
                        req.get('status'),
                        req.get('durationMs'),
                        req.get('outcome', '无接口请求'),
                        req.get('resourceType'),
                        req.get('mimeType'),
                    ]
                )
                for cell in network[network.max_row]:
                    if cell.data_type == 'f':
                        cell.data_type = 's'
    for column, width in zip('ABCDEFGHIJ', [15, 12, 48, 12, 68, 12, 22, 18, 16, 26]):
        network.column_dimensions[column].width = width
    network.freeze_panes = 'C2'
if recording['pages']:
    pages = book.create_sheet('录制页面')
    pages.append(['访问顺序', '页面 URL'])
    for index, url in enumerate(recording['pages'], 1):
        if len(url) > 32767:
            raise ValueError('录制页面 URL 超过 Excel 单元格长度上限')
        pages.append([index, url])
        pages.cell(index + 1, 2).data_type = 's'
    for cell in pages[1]:
        cell.font = copy(sheet['A1'].font)
        cell.fill = copy(sheet['A1'].fill)
    pages.column_dimensions['A'].width = 14
    pages.column_dimensions['B'].width = 90
    pages.freeze_panes = 'B2'

if recording.get('formCandidates'):
    candidates = book.create_sheet('表单校验候选')
    candidates.append(['页面', '表单', '字段', '场景', '测试输入', '待确认的预期'])
    for entry in recording['formCandidates']:
        candidates.append(
            [entry.get(k, '') for k in ['page', 'form', 'field', 'scenario', 'input', 'expected']]
        )
        for cell in candidates[candidates.max_row]:
            cell.data_type = 's'
    for cell in candidates[1]:
        cell._style = copy(sheet['A1']._style)
    for column, width in zip('ABCDEF', [58, 24, 26, 16, 55, 56]):
        candidates.column_dimensions[column].width = width
    candidates.freeze_panes = 'C2'

with open(sys.argv[2], 'xb') as output:
    book.save(output)
