# Security Policy

## Supported versions

Only the latest released version receives security fixes.

## Reporting a vulnerability

Please do **not** open a public issue for security problems.

Report privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability** (private vulnerability reporting). Include:

- the affected version and editor (VS Code / Cursor / Kiro),
- a description of the issue and its impact,
- steps or a minimal repository that reproduces it.

You will get an acknowledgement within 7 days. Fixes are released as soon as practical, and reporters are credited unless they prefer otherwise.

## Scope notes

Branchwork runs the `git` executable from your PATH inside trusted local workspaces only (it is disabled in untrusted and virtual workspaces). It never sends repository data anywhere itself; network access happens only through Git when you run Fetch, Pull, Update Project or Push. Relevant reports include, for example, command or argument injection through repository data, webview script injection, path traversal outside the worktree, and unintended data loss without confirmation.
