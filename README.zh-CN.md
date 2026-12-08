[English](./README.md) | [简体中文](./README.zh-CN.md)

<p align="center"><img src="media/icon.png" width="96" alt="Git Workbench 图标"></p>

<h1 align="center">Branchwork Git Workbench（Git 工作台）</h1>

<p align="center">在 VS Code、Cursor 和 Kiro 里用上 IntelliJ IDEA 那套 Git：免暂存提交、更改列表、搁置、带提交图的 Git 日志、交互式变基和三栏合并。</p>

<p align="center">
  <a href="./LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue.svg"></a>
  <a href="https://github.com/chaosudemeimei/git-workbench/releases"><img alt="Release" src="https://img.shields.io/github/v/release/chaosudemeimei/git-workbench"></a>
  <img alt="VS Code 1.90+" src="https://img.shields.io/badge/VS%20Code-1.90%2B-007ACC">
  <img alt="Cursor" src="https://img.shields.io/badge/Cursor-supported-000000">
  <img alt="Kiro" src="https://img.shields.io/badge/Kiro-supported-7B3FE4">
</p>

- **没有暂存区**：勾选文件、写说明、点 **Commit**，和 IDEA 一样。没勾选的文件和它们的暂存状态都不动。
- **都在一处**：提交表单、按仓库分组的改动、更改列表、搁置、底部 **Git Workbench** 面板里的提交图，以及分组的 **Git** 菜单。
- **保护历史**：改写历史、丢弃改动、推送之前都会先确认，并列出具体影响。永远不会强制推送。
- **本地、轻量**：调用系统 `git`，只用稳定的 VS Code API，没有运行时依赖，不收集数据，不需要账号。

## 目录

- [整体流程](#整体流程)
- [界面布局](#界面布局)
- [安装](#安装)
- [与 IntelliJ IDEA 功能对照](#与-intellij-idea-功能对照)
- [语言](#语言)
- [设置项](#设置项)
- [从源码构建](#从源码构建)
- [与 IdeaGitTool、GitLens 的比较](#与-ideagittoolgitlens-的比较)
- [限制与免责声明](#限制与免责声明)

## 整体流程

```mermaid
flowchart LR
  A[修改文件] --> B[按仓库分组的改动<br/>已跟踪 / 未跟踪]
  B -->|勾选文件| C[提交表单<br/>提交 · 提交并推送]
  B -->|暂存工作| D[更改列表与搁置]
  D -->|恢复| B
  A -->|每次保存| E[本地历史快照]
  C --> F[Git 日志提交图<br/>筛选 · 详情 · 差异]
  F -->|拣选 · 还原 · 变基 · 重置| G{有冲突?}
  G -->|是| H[三栏合并<br/>我的 · 结果 · 他们的]
  H --> F
  G -->|否| F
  F --> I[推送 / 拉取 / 提取<br/>先预览，不强推]
```

```mermaid
flowchart TB
  subgraph Webviews[沙箱 Webview]
    W1[提交表单] --- W2[Git 日志] --- W3[合并编辑器]
  end
  subgraph Host[扩展宿主]
    R[运行时：仓库发现、写入闸门、刷新]
    M1[commit] & M2[log] & M3[merge] & M4[insight] & M5[branch] & M6[tools]
  end
  Webviews <-->|类型化、校验过的消息| Host
  Host -->|参数数组，不经过 shell| Git[(系统 git)]
```

## 界面布局

```text
┌ 活动栏：G 图标 ─────────────────────┐ ┌ 编辑器 ──────────────────────────────┐
│ GIT 工作台                          │ │ HEAD ↔ 工作区 差异                   │
│ ▾ 提交                              │ │ （双击文件名打开）                   │
│   Branchwork Git v0.4.0             │ └──────────────────────────────────────┘
│   工作树 [ my-repo           ▾ ]    │ ┌ 面板：GIT 工作台 ─ Git 日志 ─────────┐
│   工作树 #1 · 分支: main            │ │ 作者 ▾  日期 ▾  路径 ▾  提交说明 [ ] │
│   ▾ 已跟踪的改动 (2)                │ │ ●─┐ feat: add parser   alice  12-08  │
│     ☑ src/app.ts      [M]           │ │ │ ● fix: null check    bob    12-07  │
│     ☐ README.md       [M]           │ │ ●─┘ Merge branch 'dev' alice  12-06  │
│   ▸ 未跟踪的文件 (1)                │ │           ┌ 提交详情 ──────────────┐ │
│   提交说明                          │ │           │ 标题、正文、作者、     │ │
│   [ 修复……                     ]    │ │           │ 时间、父提交、文件     │ │
│   [ 提交 ] [ 提交并推送… ]          │ │           └────────────────────────┘ │
│ ▸ 按仓库分组的改动                  │ └──────────────────────────────────────┘
│ ▸ 搁置                              │
└─────────────────────────────────────┘
状态栏：  ⑂ Git   ⑂ main ↑0 ↓0 · my-repo      ← 这两个都是 Branchwork 的
```

截图目录见 [`docs/images/`](docs/images/README.md)，可以替换为真实截图。

三栏合并（合并、变基、拣选出现冲突时打开）：

```text
┌ 我的（只读）────────┬ 结果（可编辑）──────┬ 他们的（只读）──────┐
│ ...                 │ ...                 │ ...                 │
│ » 接受左侧          │                     │        接受右侧 «   │
└─────────────────────┴─────────────────────┴─────────────────────┘
[ 合并所有无冲突改动 ]                                   [ 标记为已解决 ]
```

## 安装

从 [Releases](https://github.com/chaosudemeimei/git-workbench/releases) 下载 `branchwork-git-<版本>.vsix`，或者按下文自己构建。

| | VS Code | Cursor | Kiro |
| --- | --- | --- | --- |
| 界面安装 VSIX | 扩展面板（`Ctrl+Shift+X`）→ `…` → **从 VSIX 安装…** | 同左 | 同左 |
| 命令行安装 VSIX | `code --install-extension branchwork-git-0.4.0.vsix` | `cursor --install-extension branchwork-git-0.4.0.vsix` | `kiro --install-extension branchwork-git-0.4.0.vsix` |
| 扩展市场 | 暂未上架 | 暂未上架 | 暂未上架 |
| 扩展目录 | `~/.vscode/extensions` | `~/.cursor/extensions` | `~/.kiro/extensions` |

要求：VS Code API 1.90 及以上，`PATH` 里有 Git（交互式变基需要 2.38+），打开的是受信任的本地文件夹。升级时扩展 ID 不变；如果仍看到旧版，在扩展面板卸载 *Branchwork Git* 后重新安装。

装好后点活动栏里的 **G** 图标。提交表单顶部会显示当前安装的版本号。

### 快捷键与冲突排查

| 操作 | Windows / Linux | macOS |
| --- | --- | --- |
| 提交（聚焦提交表单） | `Ctrl+K` | `Cmd+K` |
| 推送 | `Ctrl+Shift+K` | `Cmd+Shift+K` |
| 更新项目 | `Ctrl+T` | `Cmd+T` |
| Git 日志 | `Alt+9` | `Cmd+9` |
| 分支 | ``Ctrl+Shift+` `` | ``Ctrl+Shift+` `` |
| Git 菜单 | ``Alt+` `` | `Ctrl+V` |

`Ctrl+K` 也是很多内置组合键的前缀（例如 `Ctrl+K Ctrl+S`），`Ctrl+T` 原本是符号搜索。这些快捷键只在受信任的 Git 工作区生效，在终端和输入框里不生效。排查冲突：打开 **键盘快捷方式**（命令面板里搜索），搜索对应按键。全部关闭：

```jsonc
// settings.json
{ "branchwork.ideaShortcuts": false }
```

推荐设置：

```jsonc
{
  "branchwork.ideaShortcuts": true,          // IDEA 快捷键
  "branchwork.log.openOnStartup": true,      // 启动时显示一次 Git 日志
  "branchwork.inlineBlame.enabled": true,
  "branchwork.localHistory.enabled": true,
  "branchwork.language": "zh-cn",            // 提交表单用中文；"auto" 跟随编辑器语言
  "git.autofetch": false                     // 可选：避免内置 Git 在后台提取
}
```

## 与 IntelliJ IDEA 功能对照

| IntelliJ IDEA | Branchwork 中的位置 | 用法 |
| --- | --- | --- |
| 提交工具窗口（无暂存区） | **Git 工作台 → 提交** | 勾文件、写说明，点 **提交** 或 **提交并推送…**（`Ctrl+K`）。双击文件名或按回车打开差异。 |
| 提交对话框 | **打开提交对话框…** | 同一个表单在编辑器标签页里打开，与侧边栏共享勾选和草稿。 |
| 本地改动、未版本化文件 | **按仓库分组的改动** | 每个仓库一个带颜色的根节点，显示分支和路径；分为“已跟踪的改动”和“未跟踪的文件”；可切换平铺/目录树；点文件看差异；右键 **回滚本地改动…**、**添加到 .gitignore…** |
| 更改列表 | 改动视图工具栏 | 新建、切换、移动文件。未分配的文件留在 *Default*。 |
| 搁置（Shelf） | **搁置** 视图 | 搁置勾选的文件或全部；恢复时保留副本；删除。与 `git stash` 分开（见 **Git 贮藏…**）。 |
| 带提交图的 Git 日志 | 底部面板 **Git 工作台 → Git 日志**（`Alt+9`） | 彩色轨道；按分支/标签、提交说明、**作者 ▾**、**日期 ▾**（今天、昨天、近 7/30 天、自定义）、**路径 ▾** 筛选；结构化的提交详情和按文件的差异。 |
| 日志右键菜单 | 右键某个提交 | 复制修订号、检出、新建分支、拣选、还原、重置（Soft / Mixed / Hard）。 |
| 交互式变基 | 右键 → **从这里开始交互式变基…** | Pick / Reword / Squash / Fixup / Drop 和调整顺序；冲突后继续或中止。 |
| 合并冲突 | **解决冲突**（状态栏显示冲突数） | 我的 / 结果 / 他们的，逐块接受，一键合并无冲突改动。 |
| Annotate / Blame | 当前行 | 行尾显示作者和时间；悬停查看完整提交和差异。 |
| 本地历史 | 编辑器标题栏 → **显示本地历史** | 保存时自动快照；可对比和恢复（恢复前先备份当前内容）。 |
| 分支弹窗 | 状态栏 `⑂ main ↑0 ↓0` 或 ``Ctrl+Shift+` `` | 切换、新建、比较、合并、变基。 |
| VCS 操作弹窗 / Git 菜单 | 状态栏 **Git** 或 ``Alt+` `` | 分组：提交、推送/拉取/提取/更新、分支/标签、历史、搁置/贮藏、仓库。 |
| 更新项目 | `Ctrl+T` | 提取已配置的上游，只做快进。 |

状态栏哪些是本插件的？**`⑂ Git`**（Git 菜单）和 **`⑂ <分支> ↑领先 ↓落后 · <仓库>`**（分支弹窗）来自 Branchwork。旁边的仓库名、`分支*` 和同步图标属于编辑器内置 Git。把鼠标悬停在上面可以看提示。

## 语言

- 命令、视图和面板名称跟随编辑器的显示语言（命令面板 → **Configure Display Language**），内置英文和简体中文。
- 提交表单由 `branchwork.language` 决定（`auto` 跟随编辑器、`en`、`zh-cn`），修改后表单立即切换，草稿不丢。
- Git 本身输出的信息和部分对话框目前是英文。

## 设置项

| 设置 | 默认值 | 含义 |
| --- | --- | --- |
| `branchwork.ideaShortcuts` | `true` | IDEA 快捷键 |
| `branchwork.language` | `auto` | 提交表单语言 |
| `branchwork.commit.presentation` | `sidebar` | **提交…** 打开侧边栏表单，还是编辑器标签页里的对话框 |
| `branchwork.log.openOnStartup` | `true` | 启动时显示一次 Git 日志，不抢焦点 |
| `branchwork.inlineBlame.enabled` | `true` | 当前行 Blame |
| `branchwork.localHistory.enabled` | `true` | 保存时快照 |
| `branchwork.localHistory.exclude` | `[]` | 额外排除的工作区相对路径 |
| `branchwork.localHistory.maxFileBytes` / `maxVersions` / `maxTotalBytes` | 1 MiB / 20 / 32 MiB | 快照上限 |

## 从源码构建

```sh
npm install            # 或 npm ci
npm run compile        # 检查清单 + tsc + 打包 webview
npm run lint
npm test               # 在临时仓库里用真实 Git 跑单元测试
npm run package        # 生成 dist/branchwork-git-<版本>.vsix（使用锁定版本的 @vscode/vsce）
# 等价的手动打包：
npx @vscode/vsce package --no-dependencies
```

在 VS Code 里按 `F5` 启动扩展开发宿主。详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 与 IdeaGitTool、GitLens 的比较

[IdeaGitTool](https://github.com/PGshen/vs-idea-gittool) 复刻 Rebased / IntelliJ 的界面，功能面更广（例如强制推送选项、附注标签、工作树管理和 Git 控制台）。[GitLens](https://github.com/gitkraken/vscode-gitlens) 是最完整的历史与 Blame 工具，提交图在私有仓库上需要 GitKraken 账号。

Branchwork 走的是更聚焦、更重安全的 IDEA 工作流：

| | Branchwork | IdeaGitTool | GitLens |
| --- | --- | --- | --- |
| 免暂存提交 + 更改列表 + 搁置 | ✅ | ✅ | ❌ |
| 提交图 | ✅ 免费 | ✅ 免费 | ✅（私有仓库需账号） |
| 强制推送 | 不提供 | 提供 | 提供 |
| 推送前列出待推提交 | ✅ | — | — |
| 安装包内的运行时 npm 依赖 | 无 | — | — |
| 需要账号 | 否 | 否 | Pro 功能需要 |
| 许可证 | Apache-2.0 | Apache-2.0 | MIT + 专有 Pro 部分 |

“—”表示没有详细核实。本项目是独立实现，没有复制任何一方的代码或素材，见 [NOTICE](NOTICE)。

## 限制与免责声明

- 提交和搁置以整个已保存文件为单位，不支持按代码块提交。符号链接、子模块、稀疏检出和拆分索引不支持提交与搁置。
- 交互式变基需要 Git 2.38+、完整历史，且范围是不超过 50 个提交的线性历史。推送最多预览 100 个待推提交，并要求已配置唯一的上游。
- 扩展无法往编辑器顶部菜单栏加菜单，所以 Git 菜单做成了分组弹窗。
- 详细语义见 [`src/commit/limits.txt`](src/commit/limits.txt) 和 [`src/log/limits.txt`](src/log/limits.txt)。

> **改写历史前请先备份。** `Reset --hard`、交互式变基、回滚本地改动和恢复搁置都会改动工作区或历史。Branchwork 会先确认，并尽量保留恢复副本，但数据安全最终由你负责。建议先建一个分支或搁置一份。

基于 [Apache License 2.0](LICENSE) 开源。与 JetBrains、Microsoft、Anysphere（Cursor）、Kiro 无关联。
