# Falcon

Record a workflow in your admin app and save it as an Excel test case. When the next release is ready, replay the case in Falcon to see which steps passed, where a check failed, and what the page looked like at that moment.

**Download Falcon Desktop v0.3.3** · [Mac (Apple silicon)](https://github.com/anthonyli/laya-pilot/releases/download/v0.3.3/falcon-0.3.3-macOS-arm64.dmg) · [Mac (Intel)](https://github.com/anthonyli/laya-pilot/releases/download/v0.3.3/falcon-0.3.3-macOS-x64.dmg) · [Windows (x64)](https://github.com/anthonyli/laya-pilot/releases/download/v0.3.3/Falcon-0.3.3-Windows-x64.exe)

[中文](README.md) · [Changelog](references/changelog.md) · [Command line](#command-line) · [Community groups](#community-groups)

![Falcon Desktop showing the test case library with an order delivery case selected, its linked module, and the replay button](docs/images/falcon-desktop.png)

## Replay your first test case

1. Open Falcon, create a project, and enter the URL of the admin app you want to test.
2. Open the test case library (测试用例). Choose **Import Excel** (导入 Excel) to use an existing workbook or **Record case** (录制用例) to capture a new workflow. Enter a case name, the main module name, and its URL.
3. If you're recording, work through the page as you normally would. For example, open an order's delivery history, add a checkpoint on the “Delivered” status, then finish the recording. Falcon saves an editable Excel workbook and a Playwright script.
4. Select **Replay** (回放) next to the case. When the run finishes, open its report from the run history (运行记录). Each step shows the expected result, what happened, and a screenshot. Failed checks and steps that need review include an explanation.

The desktop installer includes the test runner. To write your first case in Excel, start with the [Excel template](assets/test-cases-template.xlsx) and the [workbook guide](references/case-template.md).

## What you can do

- **Run regression tests from Excel.** Write steps and expected results for admin tables, filters, forms, and workflows that create, edit, or delete records. Falcon saves run results separately so you can reuse the workbook.
- **Replay cases together.** Select several cases in the desktop library, run them as a batch, and expand the run history to see each result.
- **Generate cases from a page.** Give the CLI or AI skill a URL and specify which actions it can take. Falcon executes the steps, checks the assertions, and exports the passing cases to Excel.
- **Share a test report.** Each run produces an HTML report, an Excel results sheet, and JSON results. Share the entire report folder so teammates can open `index.html` and inspect the screenshots and step details. [Report guide](references/reports.md)

## Command line

To run cases from a terminal or CI, install Node.js 20 or later and the standalone `fa` CLI.

```bash
npm install -g github:anthonyli/laya-pilot#v0.3.3
fa --version
```

Excel replay uses the decision API by default. Set `LAYA_API_BASE`, `LAYA_API_MODEL`, and `LAYA_API_KEY` in `~/.falcon/.env.local`. The setup guide also covers browser selection, saved sign-in sessions, and the optional local model. [Setup guide](references/setup.md)

```bash
fa check                                      # Check the runtime and configuration
fa run --excel cases.xlsx --inspect           # Preview the cases in the workbook
fa run --excel cases.xlsx --url 'https://your-test-app.example/orders' --headless
fa report                                     # Open the latest report
```

Replace the example URL with the orders page in your test environment. For cases that create, edit, or delete records, add `--allow-write` in an environment where you have permission to make those changes. [Recording and replay](references/recording.md) · [Generating cases](references/workflows.md)

## AI skill

Download `laya-pilot-skill.zip` from the [releases page](https://github.com/anthonyli/laya-pilot/releases/latest). Extract the `laya-pilot/` folder into your AI tool's skills directory. Inside that folder, run `node scripts/setup.mjs` and fill in the API settings in its `.env.local` file. You can then give Codex or Cursor a task like this one.

> Use $laya-pilot to run /absolute/path/cases.xlsx against https://your-test-app.example/orders. Inspect the workbook first, then replay the cases headlessly. Give me the report and screenshots for any failed steps.

## Community groups

Scan the code with the corresponding app before December 7, 2026.

|                           WeChat · Falcon user group                            |                                 Douyin group                                 |
| :-----------------------------------------------------------------------------: | :--------------------------------------------------------------------------: |
| <img src="docs/images/wechat-group.png" alt="WeChat group QR code" width="220"> | <img src="docs/images/douyin-group.png" alt="Douyin group code" width="220"> |

[Examples](examples/) · [Workflow](docs/workflow.en.md) · [Development and testing](docs/local-runtime.md) · [Report an issue](https://github.com/anthonyli/laya-pilot/issues) · [MIT license for the CLI and skill](LICENSE)
