# Falcon vX.Y.Z

<!-- 发布前对照桌面端和 CLI 的上次、本次正式标签核对变更。替换所有占位符，删去空章节和无关示例。
每条变化末尾链接实际关联的 Issue 和已合并的 PR，使用完整 URL 和仓库名，避免跨仓库同号歧义。
直接提交的变化可链接对应 commit。私有仓库链接标明访问限制，正文应让公开读者独立看懂。
-->

## Falcon 桌面端

- **〈用户现在能完成的操作〉**。〈交代使用场景、界面入口、操作后的结果，以及对已有数据的影响。〉 [falcon Issue #编号](ISSUE_URL) · [falcon PR #编号](PR_URL)

## fa CLI、录制与回放

- **〈命令或引擎行为的变化〉**。〈写清受影响的命令、参数或回放场景，以及运行后能看到的输出或报告。〉 [laya-pilot Issue #编号](ISSUE_URL) · [laya-pilot PR #编号](PR_URL)

<!-- 涉及新命令或参数时，在对应条目下附一条用本版验证过的最小命令，并说明预期结果。 -->

## 修复与兼容性

- **〈在哪个平台、什么条件下会出现什么症状〉**。〈说明修复后的表现；已有用户需要迁移或手动升级时，给出具体操作。〉 [仓库名 Issue #编号](ISSUE_URL) · [仓库名 PR #编号](PR_URL)

## 安装与更新

| 适用环境 | 下载文件 | 安装方式 |
| --- | --- | --- |
| Apple 芯片 Mac | `falcon-X.Y.Z-macOS-arm64.dmg` | 打开 DMG，将 Falcon 拖入「应用程序」 |
| Intel Mac | `falcon-X.Y.Z-macOS-x64.dmg` | 同上 |
| Windows x64 | `Falcon-X.Y.Z-Windows-x64.exe` | 运行安装程序 |
| fa CLI | `laya-pilot-X.Y.Z.tgz` | `npm install -g ./laya-pilot-X.Y.Z.tgz` |
| AI skill | `laya-pilot-skill.zip` | 解压至工具的 skills 目录 |

## 升级须知

填写与用户有关的配置变化、签名情况、已知限制和升级方式。列出本次实际发布的资产与验证环境。

## 完整变更

[fa CLI 完整变更](https://github.com/anthonyli/laya-pilot/compare/PREVIOUS_TAG...CURRENT_TAG) · [桌面端完整变更（需仓库权限）](https://github.com/anthonyli/falcon/compare/PREVIOUS_TAG...CURRENT_TAG)
