[English](./README.md) | [简体中文](./README.zh-CN.md)

<p align="center"><img src="media/icon.png" width="96" alt="Git Workbench icon"></p>

<h1 align="center">Branchwork Git Workbench</h1>

<p align="center">IntelliJ IDEA-style Git for VS Code, Cursor and Kiro — commit without staging, changelists, shelves, a commit-graph log, interactive rebase and a three-pane merge tool.</p>

<p align="center">
  <a href="./LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue.svg"></a>
  <a href="https://github.com/chaosudemeimei/git-workbench/releases"><img alt="Release" src="https://img.shields.io/github/v/release/chaosudemeimei/git-workbench"></a>
  <img alt="VS Code 1.90+" src="https://img.shields.io/badge/VS%20Code-1.90%2B-007ACC">
  <img alt="Cursor" src="https://img.shields.io/badge/Cursor-supported-000000">
  <img alt="Kiro" src="https://img.shields.io/badge/Kiro-supported-7B3FE4">
</p>

- **No staging area.** Check files, write a message, click **Commit** — like IDEA. Unchecked files and their staged state are left alone.
- **Everything in one place.** Commit form, changes grouped by repository, changelists, shelves, a bottom **Git Workbench** panel with the commit graph, and a grouped **Git** menu.
- **Careful with your history.** Every rewrite, discard or push asks first and shows exactly what will change. No force push, ever.
- **Local and light.** Uses the system `git`, stable VS Code APIs only, no runtime dependencies, no telemetry, no account.

## Contents

- [How it fits together](#how-it-fits-together)
- [Screen layout](#screen-layout)
- [Install](#install)
- [IntelliJ IDEA feature map](#intellij-idea-feature-map)
- [Language](#language)
- [Settings](#settings)
- [Build from source](#build-from-source)
- [Compared with IdeaGitTool and GitLens](#compared-with-ideagittool-and-gitlens)
- [Limits and disclaimer](#limits-and-disclaimer)

## How it fits together

```mermaid
flowchart LR
  A[Edit files] --> B[Changes by Repository<br/>tracked / unversioned]
  B -->|check files| C[Commit form<br/>Commit · Commit and Push]
  B -->|park work| D[Changelists & Shelves]
  D -->|restore| B
  A -->|every save| E[Local History snapshots]
  C --> F[Git Log graph<br/>filter · details · diff]
  F -->|cherry-pick · revert · rebase · reset| G{Conflict?}
  G -->|yes| H[Three-pane merge<br/>Yours · Result · Theirs]
  H --> F
  G -->|no| F
  F --> I[Push / Pull / Fetch<br/>previewed, no force]
```

```mermaid
flowchart TB
  subgraph Webviews[Sandboxed webviews]
    W1[Commit form] --- W2[Git Log] --- W3[Merge editor]
  end
  subgraph Host[Extension host]
    R[Runtime: repository discovery, write gate, refresh]
    M1[commit] & M2[log] & M3[merge] & M4[insight] & M5[branch] & M6[tools]
  end
  Webviews <-->|typed, validated messages| Host
  Host -->|argument arrays, no shell| Git[(system git)]
```

## Screen layout

```text
┌ Activity Bar: G icon ──────────────┐ ┌ Editor ────────────────────────────────┐
│ GIT WORKBENCH                      │ │ HEAD ↔ Working Tree diff               │
│ ▾ COMMIT                           │ │  (double-click a file name)            │
│   Branchwork Git v0.4.0            │ └────────────────────────────────────────┘
│   Worktree [ my-repo        ▾ ]    │ ┌ Panel: GIT WORKBENCH ─ Git Log ────────┐
│   Worktree #1 · Branch: main       │ │ Author ▾  Date ▾  Path ▾  Message [  ] │
│   ▾ Tracked changes (2)            │ │ ●─┐ feat: add parser    alice  12-08   │
│     ☑ src/app.ts      [M]          │ │ │ ● fix: null check     bob    12-07   │
│     ☐ README.md       [M]          │ │ ●─┘ Merge branch 'dev'  alice  12-06   │
│   ▸ Untracked files (1)            │ │            ┌ Commit details ─────────┐ │
│   Commit message                   │ │            │ Subject, body, author,  │ │
│   [ Fix the thing …            ]   │ │            │ time, parent, files     │ │
│   [ Commit ] [ Commit and Push… ]  │ │            └─────────────────────────┘ │
│ ▸ CHANGES BY REPOSITORY            │ └────────────────────────────────────────┘
│ ▸ SHELVES                          │
└────────────────────────────────────┘
Status bar:  ⑂ Git  ⑂ main ↑0 ↓0 · my-repo     ← both are Branchwork items
```

Screenshots: see [`docs/images/`](docs/images/README.md) (replace the placeholders with real captures).

Three-pane merge (opens on conflicts from merge, rebase or cherry-pick):

```text
┌ Yours (read-only) ─┬ Result (editable) ─┬ Theirs (read-only) ┐
│ ...                │ ...                │ ...                │
│ » Accept left      │                    │   Accept right «   │
└────────────────────┴────────────────────┴────────────────────┘
[ Resolve all non-conflicting ]                [ Mark Resolved ]
```

## Install

Download `branchwork-git-<version>.vsix` from [Releases](https://github.com/chaosudemeimei/git-workbench/releases) (or build it, see below).

| | VS Code | Cursor | Kiro |
| --- | --- | --- | --- |
| Install from VSIX (UI) | Extensions (`Ctrl+Shift+X`) → `…` → **Install from VSIX…** | same | same |
| Install from VSIX (CLI) | `code --install-extension branchwork-git-0.4.0.vsix` | `cursor --install-extension branchwork-git-0.4.0.vsix` | `kiro --install-extension branchwork-git-0.4.0.vsix` |
| Marketplace | not published yet | not published yet | not published yet |
| Extensions folder | `~/.vscode/extensions` | `~/.cursor/extensions` | `~/.kiro/extensions` |

Requirements: VS Code API 1.90+, Git on `PATH` (2.38+ for interactive rebase), a trusted local folder. Upgrading keeps the same extension ID; if an older copy still shows up, uninstall *Branchwork Git* from the Extensions view and install again.

After installing, click the **G** icon in the Activity Bar. The top of the commit form shows the installed version.

### Shortcuts and conflicts

| Action | Windows / Linux | macOS |
| --- | --- | --- |
| Commit (focus the commit form) | `Ctrl+K` | `Cmd+K` |
| Push | `Ctrl+Shift+K` | `Cmd+Shift+K` |
| Update Project | `Ctrl+T` | `Cmd+T` |
| Git Log | `Alt+9` | `Cmd+9` |
| Branches | ``Ctrl+Shift+` `` | ``Ctrl+Shift+` `` |
| Git menu | ``Alt+` `` | `Ctrl+V` |

`Ctrl+K` is also the prefix of many built-in chords (for example `Ctrl+K Ctrl+S`), and `Ctrl+T` opens symbol search. The mappings only apply in trusted Git workspaces and not in the terminal or text inputs. To check a conflict, open **Keyboard Shortcuts** (`Ctrl+K Ctrl+S`, or from the Command Palette) and search the key. To turn all of them off:

```jsonc
// settings.json
{ "branchwork.ideaShortcuts": false }
```

Recommended settings:

```jsonc
{
  "branchwork.ideaShortcuts": true,          // IDEA key map
  "branchwork.log.openOnStartup": true,      // show Git Log once at startup
  "branchwork.inlineBlame.enabled": true,
  "branchwork.localHistory.enabled": true,
  "branchwork.language": "auto",             // "en" or "zh-cn" to force the commit form language
  "git.autofetch": false                     // optional: avoid background fetches by the built-in Git
}
```

## IntelliJ IDEA feature map

| IntelliJ IDEA | In Branchwork | How |
| --- | --- | --- |
| Commit tool window, no staging | **Git Workbench → Commit** | Check files, type the message, **Commit** or **Commit and Push…** (`Ctrl+K`). Double-click a file name (or press Enter) for its diff. |
| Commit dialog | **Open Commit Dialog…** | The same form in an editor tab, sharing checks and draft with the sidebar. |
| Local changes, unversioned files | **Changes by Repository** | One coloured root per repository with branch and path; *Tracked Changes* and *Unversioned Files* groups; flat or tree layout; click a file for its diff; right-click **Revert Local Changes…**, **Add to .gitignore…** |
| Changelists | Changes view toolbar | Create, switch, move files. Unassigned files stay in *Default*. |
| Shelf | **Shelves** view | Shelve checked or all; restore keeps a copy; delete. Separate from `git stash` (see **Git Stashes…**). |
| Git Log with graph | Bottom panel **Git Workbench → Git Log** (`Alt+9`) | Coloured lanes; filter by branch/tag, message, **Author ▾**, **Date ▾** (Today, Yesterday, 7/30 days, custom), **Path ▾**; structured commit details and per-file diff. |
| Log context menu | Right-click a commit | Copy revision, Checkout, New Branch, Cherry-Pick, Revert, Reset (Soft / Mixed / Hard). |
| Interactive rebase | Right-click → **Interactive Rebase From Here…** | Pick / Reword / Squash / Fixup / Drop and reorder; continue or abort after conflicts. |
| Merge conflicts | **Resolve Conflicts** (status bar shows the count) | Yours / Result / Theirs, accept per hunk, resolve all non-conflicting. |
| Annotate / blame | Current line | Author and time at the end of the line; hover for the full commit and diff. |
| Local History | Editor title → **Show Local History** | Snapshots on save; compare and restore (current content is backed up first). |
| Branches popup | Status bar `⑂ main ↑0 ↓0` or ``Ctrl+Shift+` `` | Switch, new branch, compare, merge, rebase. |
| VCS operations popup / Git menu | Status bar **Git** or ``Alt+` `` | Grouped: commit, push/pull/fetch/update, branches/tags, history, shelf/stash, repositories. |
| Update Project | `Ctrl+T` | Fetch the configured upstream and fast-forward only. |

Which status bar items are ours? **`⑂ Git`** (Git menu) and **`⑂ <branch> ↑ahead ↓behind · <repo>`** (Branches popup) come from Branchwork. The repository name, `branch*` and sync icon next to them belong to the editor's built-in Git. Hover an item to see its tooltip.

## Language

- Command, view and panel names follow the editor display language (**Configure Display Language**). English and Simplified Chinese are included.
- The commit form follows `branchwork.language` (`auto` = editor language, `en`, `zh-cn`). Changing it updates the open form immediately and keeps your draft.
- Messages from Git itself and some dialogs are currently English.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `branchwork.ideaShortcuts` | `true` | IDEA key bindings |
| `branchwork.language` | `auto` | Commit form language |
| `branchwork.commit.presentation` | `sidebar` | Where **Commit…** opens: the sidebar form or the editor-tab dialog |
| `branchwork.log.openOnStartup` | `true` | Reveal the Git Log once at startup without taking focus |
| `branchwork.inlineBlame.enabled` | `true` | Current-line blame |
| `branchwork.localHistory.enabled` | `true` | Snapshot files on save |
| `branchwork.localHistory.exclude` | `[]` | Extra workspace-relative paths to skip |
| `branchwork.localHistory.maxFileBytes` / `maxVersions` / `maxTotalBytes` | 1 MiB / 20 / 32 MiB | Snapshot limits |

## Build from source

```sh
npm install            # or: npm ci
npm run compile        # manifest check + tsc + webview bundles
npm run lint
npm test               # unit tests against real Git in temporary repositories
npm run package        # dist/branchwork-git-<version>.vsix  (uses the pinned @vscode/vsce)
# equivalent manual packaging:
npx @vscode/vsce package --no-dependencies
```

Press `F5` in VS Code to start an Extension Development Host. See [CONTRIBUTING.md](CONTRIBUTING.md).

```text
src/extension.ts       activation
src/workbench/         repository discovery, write gate, refresh
src/commit/            commit form, changes tree, changelists, shelves, file actions
src/log/               log query, graph, filters, history actions, interactive rebase
src/merge/             conflict detection and three-pane merge
src/insight/           inline blame, local history
src/branch/            branches, push/pull/fetch, Git menu, status bar
src/tools/             stashes, tags, worktrees, clone
src/web/               webview front ends (no Node or VS Code API)
```

## Compared with IdeaGitTool and GitLens

[IdeaGitTool](https://github.com/PGshen/vs-idea-gittool) recreates the Rebased/IntelliJ UI and has the broader feature set (for example force-push options, annotated tags, worktree management and a Git console). [GitLens](https://github.com/gitkraken/vscode-gitlens) is the most complete history and blame tool, with a commit graph that needs a GitKraken account for private repositories.

Branchwork aims at a narrower, safety-first IDEA workflow:

| | Branchwork | IdeaGitTool | GitLens |
| --- | --- | --- | --- |
| Commit without staging + changelists + shelf | ✅ | ✅ | ❌ |
| Commit graph | ✅ free | ✅ free | ✅ (account needed for private repos) |
| Force push | never offered | offered | offered |
| Push shows outgoing commits before sending | ✅ | — | — |
| Runtime npm dependencies in the package | none | — | — |
| Account needed | no | no | for Pro features |
| License | Apache-2.0 | Apache-2.0 | MIT + proprietary Pro parts |

"—" means not checked in detail.

This is an independent implementation; no code or assets were copied from either project. See [NOTICE](NOTICE).

## Limits and disclaimer

- Commits and shelves use whole saved files; there is no hunk-level commit. Symlinks, submodules, sparse checkouts and split indexes are rejected for commit and shelf.
- Interactive rebase needs Git 2.38+, full history and a linear range of up to 50 commits. Push previews up to 100 outgoing commits and needs one existing upstream.
- The editor's top menu bar cannot be extended by extensions; the Git menu is a grouped popup instead.
- Detailed semantics: [`src/commit/limits.txt`](src/commit/limits.txt), [`src/log/limits.txt`](src/log/limits.txt).

> **Back up before rewriting history.** `Reset --hard`, interactive rebase, revert-local-changes and shelf restore change your working tree or history. Branchwork asks first and keeps recovery copies where it can, but you are responsible for your data. Consider creating a branch or a shelf first.

Licensed under the [Apache License 2.0](LICENSE). Not affiliated with JetBrains, Microsoft, Anysphere (Cursor) or Kiro.
