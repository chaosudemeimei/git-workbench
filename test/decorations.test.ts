import test from 'node:test';
import assert from 'node:assert/strict';
import type { ThemeColor, TreeItem, Uri } from 'vscode';
import { Repo } from '../src/git';
import { Changelists } from '../src/commit/changelists';
import { ChangesTree, statusAppearance, WorktreeNode } from '../src/commit/changesTree';
import { ChangesDecorations } from '../src/commit/decorations';
import { CheckedPaths, LayoutPreference } from '../src/commit/layout';

class Color { constructor(readonly id: string) {} }
class Icon { constructor(readonly id: string, readonly color: ThemeColor) {} }
function uri({ scheme, path = '', authority = '', query = '', fragment = '' }: Parameters<typeof Uri.from>[0]): Uri {
  return { scheme, path, authority, query, fragment, get fsPath(): string { throw Error('Decoration lookup used a filesystem path'); } } as Uri;
}
const api = { Uri: { from: uri }, ThemeColor: Color, ThemeIcon: Icon };
function rendered(provider: ChangesDecorations, item: TreeItem) {
  const resource = item.resourceUri; assert.ok(resource); assert.equal(resource.scheme, 'branchwork-changes');
  const icon = item.iconPath, decoration = provider.provideFileDecoration(resource);
  assert.ok(icon instanceof Icon && decoration?.color instanceof Color);
  assert.equal(decoration.color, icon.color); assert.equal(decoration.propagate, false);
  return { resource, icon: icon.id, badge: decoration.badge, color: decoration.color.id };
}

test('native filename and icon share one semantic colour and a text status badge', () => {
  const provider = new ChangesDecorations(api), keys = new Map<string, Uri>();
  const item: TreeItem = { label: 'private-worktree/secret-name.txt' };
  for (const [xy, badge, color, icon] of [
    [' M', 'M', 'charts.blue', 'diff-modified'], ['MM', 'M', 'charts.blue', 'diff-modified'],
    ['A ', 'A', 'charts.green', 'diff-added'], ['AM', 'A', 'charts.green', 'diff-added'],
    ['??', '?', 'charts.red', 'question'], [' D', 'D', 'descriptionForeground', 'diff-removed'], ['AD', 'D', 'descriptionForeground', 'diff-removed'],
    ['AA', '!', 'editorError.foreground', 'warning'], ['DD', '!', 'editorError.foreground', 'warning'], ['UU', '!', 'editorError.foreground', 'warning'],
    ['R ', 'R', 'charts.purple', 'diff-renamed'], ['C ', 'C', 'charts.purple', 'files'], [' T', 'T', 'charts.orange', 'diff-modified'],
    ['XX', '·', 'foreground', 'file']
  ]) {
    provider.file(item, statusAppearance(xy)); const actual = rendered(provider, item);
    assert.deepEqual([actual.badge, actual.color, actual.icon], [badge, color, icon], xy);
    assert.doesNotMatch(actual.resource.path, /private-worktree|secret-name/);
    if (keys.has(badge)) assert.equal(actual.resource, keys.get(badge)); else keys.set(badge, actual.resource);
  }
  assert.equal(new Set([...keys.values()].map(u => u.path)).size, keys.size, 'a status transition cannot reuse a stale label colour');
  assert.equal(item.label, 'private-worktree/secret-name.txt'); assert.equal(item.command, undefined);
});

test('worktree names and repo icons keep stable accents across inventory changes with bounded style keys', () => {
  const provider = new ChangesDecorations(api), repos = Array.from({ length: 64 }, (_, i) => new Repo(`private-roots/${i}/same`));
  const host = { repos, log() {} }, storage = { get: () => undefined, update: async () => {} };
  const tree = new ChangesTree(host, new Changelists(storage), new CheckedPaths(), new LayoutPreference(storage));
  function rootStyle(node: WorktreeNode) {
    const item: TreeItem = { label: node.name }; provider.worktree(item, node.accent); const style = rendered(provider, item);
    assert.equal(style.icon, 'repo'); assert.equal(style.color, node.accent); assert.equal(style.badge, undefined);
    assert.doesNotMatch(style.resource.path, /private-roots|same/); return style.resource;
  }
  const before = new Map(tree.roots().map(node => [node.repo, rootStyle(node)]));
  assert.equal(new Set([...before.values()].map(u => u.path)).size, repos.length);
  host.repos = [new Repo('replacement/same'), ...repos.slice(1).reverse()];
  for (const node of tree.roots()) assert.equal(rootStyle(node), before.get(node.repo) ?? before.get(repos[0]));
  const styles = new Set<Uri>();
  for (let slot = 0; slot < 1024; slot++) styles.add(rootStyle(new WorktreeNode(repos[0], slot)));
  assert.ok(styles.size >= 64 && styles.size <= 128, 'large workspaces reuse a finite palette, not a URI per repository');
});

test('decoration lookup ignores foreign and unissued URIs and releases styles on disposal', () => {
  const provider = new ChangesDecorations(api), item: TreeItem = {};
  provider.file(item, statusAppearance(' M')); const { scheme, path } = rendered(provider, item).resource;
  for (const other of [{ scheme: 'file', path }, { scheme: 'vscode-remote', path }, { scheme: 'branchwork-snapshot', path },
    { scheme, path, authority: 'other' }, { scheme, path, query: 'other' }, { scheme, path, fragment: 'other' },
    { scheme, path: '/status' }, { scheme, path: path + '/child' }, { scheme, path: '/worktree/charts.blue' }]) {
    assert.equal(provider.provideFileDecoration(uri(other)), undefined);
  }
  provider.dispose(); assert.equal(provider.provideFileDecoration(uri({ scheme, path })), undefined);
  const late: TreeItem = {}; provider.worktree(late, 'charts.blue'); assert.equal(late.resourceUri, undefined);
});
