export interface MenuAction { label: string; value: string; description?: string }
export interface MenuSection { label: string; actions: MenuAction[] }
/** Command IDs are the public entry points, including the composer and repository tools. */
export function gitSections(hasRepo: boolean, mac: boolean): MenuSection[] {
  const mod = mac ? 'Cmd' : 'Ctrl';
  const action = (label: string, command: string, description?: string): MenuAction => ({ label, value: `branchwork.${command}`, description });
  const repos = { label: 'Repositories', actions: [action('Select Repository…', 'selectRepository'), action('Clone Repository…', 'clone')] };
  if (!hasRepo) return [repos];
  return [
    { label: 'Commit', actions: [action('Commit…', 'commit', `${mod}+K`), action('Open Commit Dialog…', 'openCommitDialog')] },
    { label: 'Remote', actions: [action('Push…', 'push', `${mod}+Shift+K`), action('Update Project…', 'updateProject', `${mod}+T · Fast-forward only`),
      action('Pull…', 'pull', 'Fetch, then fast-forward only'), action('Fetch…', 'fetch', 'Update the configured tracking ref only')] },
    { label: 'Branches and Tags', actions: [action('Branches…', 'branches', 'Ctrl+Shift+`'), action('New Branch…', 'newBranch'),
      action('Merge into Current…', 'mergeBranch'), action('Rebase Current onto…', 'rebaseBranch'), action('Create Tag…', 'createTag'), action('Worktrees…', 'worktrees')] },
    { label: 'Changes and History', actions: [action('Git Log', 'showLog', mac ? 'Cmd+9' : 'Alt+9'), action('Open Working Diff', 'openWorkingDiff', 'Selected Changes row'),
      action('Show Local History', 'insight.showLocalHistory', 'Active file'), action('Resolve Conflicts…', 'resolveConflicts')] },
    { label: 'Shelf and Stash', actions: [action('Show Shelf', 'shelves.focus'), action('Shelve Checked Files…', 'shelveSelected'),
      action('Restore Shelf…', 'restoreShelf'), action('Git Stashes…', 'stashes')] }, repos
  ];
}
