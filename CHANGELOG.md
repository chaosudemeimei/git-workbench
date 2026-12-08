# Changelog

All notable changes to this project are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] - 2026-12-09

First public release.

### Added
- Commit form as the first **Git Workbench** view: check files, write a multiline message, then **Commit** or **Commit and Push…** on one screen. The same form can open in an editor tab (**Open Commit Dialog…**) and shares checks and drafts with the sidebar.
- Double-click (or Enter) on a file name in the commit form opens its HEAD ↔ working-tree diff, like the Changes view.
- English and Simplified Chinese for command, view and panel names (follows the editor display language), and a `branchwork.language` setting (`auto` / `en` / `zh-cn`) for the commit form.
- Git Log filters with selectable **Author**, **Date** (Today, Yesterday, Last 7 / 30 days, custom calendars) and **Path** (snapshot browser); structured commit details with subject, body, merge-request reference, author, local time, comparison parent and colour-coded changed files.
- Changes grouped by repository with stable colours, branch and path; tracked and unversioned groups; matching status colours for file names and icons.
- Grouped **Git** menu, status-bar branch with ahead/behind counts, previewed non-force Push, Fetch, fast-forward Pull and Update Project.
- Native Git stashes, local lightweight tags, worktree list and clone hand-off.
- Extension icon, Apache-2.0 `LICENSE`, `NOTICE`, contributing and security guides, issue templates, CI and tag-driven release workflow.

### Changed
- License changed from MIT to **Apache License 2.0**.
- The bottom panel is titled **Git Workbench**, the same as the sidebar.
- An ordinary commit no longer asks for a second confirmation; it still asks when a checked file has different staged and unstaged versions.

### Fixed
- Native Git decorations no longer colour folder names green or modified file names yellow in the Changes view.
- Creating a stash that includes untracked files now really removes them from the working tree.
- Windows test reliability: serial test execution, retries for process start-up failures of read-only Git commands, private temporary directories.

## [0.2.0] - 2026-12-08 (internal)

- Multi-repository Changes view, multiline commit composer, Log author/date/path filters, Git menu, Push/Fetch/Pull, stashes, tags and worktrees.

## [0.1.0] - 2026-12-08 (internal)

- Checkbox commits, changelists, shelves, Git Log graph with history actions and interactive rebase, three-pane merge, inline blame, local history, branches popup, IDEA shortcuts.

[Unreleased]: https://github.com/chaosudemeimei/git-workbench/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/chaosudemeimei/git-workbench/releases/tag/v0.4.0
