# Falcon 飞隼

在企业管理后台操作一次，把流程录成 Excel 测试用例。下次发版时，在 Falcon 桌面端点「回放」，就能看到哪一步通过、哪一步失败，以及当时的页面截图。

**下载桌面版 v0.3.7**　[Mac · Apple 芯片](https://github.com/anthonyli/laya-pilot/releases/download/v0.3.7/falcon-0.3.7-macOS-arm64.dmg) · [Mac · Intel 芯片](https://github.com/anthonyli/laya-pilot/releases/download/v0.3.7/falcon-0.3.7-macOS-x64.dmg) · [Windows · x64](https://github.com/anthonyli/laya-pilot/releases/download/v0.3.7/Falcon-0.3.7-Windows-x64.exe)

[English](README.en.md) · [更新说明](references/changelog.md) · [命令行](#命令行) · [用户交流群](#用户交流群)

![Falcon 桌面端的测试用例库，选中「订单配送回归」后可查看关联模块或开始回放](docs/images/falcon-desktop.png)

## 第一次回放

1. 打开 Falcon，点「新建项目」，填入要测试的后台地址。
2. 进入「测试用例」。已有用例就点「导入 Excel」；从头录制就点「录制用例」。填写用例名称、主模块名称和地址。
3. 录制时，像平时一样操作页面。例如，打开订单的配送进度，点「添加检查点」并选中「已签收」，再点「完成录制」。Falcon 会保存可编辑的 Excel 用例和 Playwright 脚本。
4. 在用例列表点「回放」。结束后进入「运行记录」，点「报告」查看每一步的预期、执行结果和截图。遇到失败或需要复核的步骤，可以从这里查看原因。

桌面版自带执行引擎。需要 Excel 用例样例时，可以下载 [Excel 模板](assets/test-cases-template.xlsx)，对照[填写说明](references/case-template.md)编辑。

## 常用功能

- **回归已有用例**。用 Excel 描述操作步骤和预期，适合后台表格、筛选、表单和增删改查。回放结果单独保存，方便复用原工作簿。
- **批量回放**。在桌面用例库勾选多条用例，一次运行，再从运行记录展开查看每条用例的结果。
- **从页面生成用例**。通过 CLI 或 AI skill 指定页面和操作范围，让 Falcon 实际执行并检查断言，将验证通过的用例导出为 Excel。
- **分享测试报告**。每轮执行生成 HTML 报告、Excel 结果表和 JSON 结果。把整个报告目录一起发给同事，对方就能从 `index.html` 打开截图和执行详情。[报告说明](references/reports.md)

## 命令行

要在终端或 CI 运行，先准备 Node.js 20+，再安装独立的 `fa` 命令。

```bash
npm install -g github:anthonyli/laya-pilot#v0.3.7
fa --version
```

Excel 回放默认使用决策 API。在 `~/.falcon/.env.local` 填写 `LAYA_API_BASE`、`LAYA_API_MODEL` 和 `LAYA_API_KEY`。登录态、浏览器和可选本地模型的配置见[安装与配置](references/setup.md)。

```bash
fa check                                      # 检查运行环境和配置
fa run --excel cases.xlsx --inspect           # 预览解析出的用例
fa run --excel cases.xlsx --url 'https://your-test-app.example/orders' --headless
fa report                                     # 打开最近一轮报告
```

将示例地址替换成测试环境的订单页。用例涉及新增、修改或删除时，在确认允许写入的测试环境中加 `--allow-write`。更多示例见[录制与回放](references/recording.md)和[用例生成](references/workflows.md)。

## CLI 和桌面端共用的演示用例

在本仓库运行 `npm run demo`，打开 `http://127.0.0.1:8765/customers`。两端都可以使用[同一份演示工作簿](examples/demo-cases.xlsx)中的 `D01 按客户名称搜索`。它搜索「Laya演示客户」，检查结果只有一行且页面显示该客户名称。

```bash
node bin/fa.mjs run --excel examples/demo-cases.xlsx --cases D01 --url http://127.0.0.1:8765/customers --headless --decision-strategy off
```

在 Falcon 桌面端，将上述网址设为项目地址，导入这份工作簿，主模块填「客户管理」，主模块地址填同一网址。点击「回放」右侧的箭头，选择 `D01`。

## AI skill

从[发行页](https://github.com/anthonyli/laya-pilot/releases/latest)下载 `laya-pilot-skill.zip`，把解压后的 `laya-pilot/` 放入 AI 工具的 skill 目录。在该目录运行 `node scripts/setup.mjs` 并填写该目录的 `.env.local`，即可在 Codex 或 Cursor 中交代测试任务。例如：

> 用 $laya-pilot 执行 /absolute/path/cases.xlsx，目标地址是 https://your-test-app.example/orders。先检查用例，再无头回放，给出报告和失败步骤的截图。

## 用户交流群

用微信或抖音扫描对应的群码。两张群码请在 2026 年 12 月 7 日前使用。

|                          微信 · Falcon 飞隼用户群                           |                                 抖音交流群                                  |
| :-------------------------------------------------------------------------: | :-------------------------------------------------------------------------: |
| <img src="docs/images/wechat-group.png" alt="微信交流群二维码" width="220"> | <img src="docs/images/douyin-group.png" alt="抖音交流群二维码" width="220"> |

[示例页面与用例](examples/) · [工作流程](docs/workflow.md) · [开发与验证](docs/local-runtime.md) · [反馈问题](https://github.com/anthonyli/laya-pilot/issues) · [CLI 与 skill 的 MIT 许可证](LICENSE)

### 多账号并发压测

执行 `fa load-test --plan load.json --out ./load-report`，打开生成的 `index.html` 或 `results.xlsx`。配置文件示例：

```json
{
    "excel": "cases.xlsx",
    "case": "REC-002",
    "url": "https://example.test/app",
    "role": "操作员",
    "accounts": ["tester-a", "tester-b"],
    "concurrency": 2,
    "slaSeconds": 5,
    "phases": [
        { "name": "重复执行", "rounds": 20 },
        { "name": "峰值", "durationSeconds": 3600, "perHour": 500 },
        { "name": "生产目标", "durationSeconds": 3600, "perHour": 750 }
    ],
    "steps": { "1": { "name": "查看详情", "thinkSeconds": 5, "readySelector": "#detail" } }
}
```

每一阶段独立运行。轮数和每小时目标由所有账号合计。定时阶段在截止时间停止发起新一轮，窗口后完成的交易单列。每个账号使用本项目保存的登录态或凭据。首次自动登录也可用 `passwordEnv` 按账号指定以 `FALCON_LOAD_PASSWORD_` 开头的环境变量名。使用实际页面的就绪元素计时，思考时间从响应样本中排除。含写入操作的用例须显式设置 `allowWrite: true`。
