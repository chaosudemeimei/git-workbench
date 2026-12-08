import { isUtf8 } from 'node:buffer';
import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import type { Repo } from '../git';
import { recovery, selected, type Branch, type Branches, type Upstream } from './refs';

/** Keep ref names readable without letting Git data insert icons, control text or bidi overrides. */
export const display = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, c => `\\u{${c.codePointAt(0)!.toString(16)}}`).replace(/\$\(/g, '\\$(');
export interface Binding extends Upstream { target: Branch; endpoint: string }
type Purpose = 'fetch' | 'update' | 'push';
const unsafe = () => new Error('Cannot identify one unambiguous configured upstream. Inspect the branch remote/merge settings and the remote fetch mapping with Git.');
const urls = () => new Error('This action needs one configured remote URL. Push also requires exactly the same effective fetch and push destination. Inspect the remote URLs and URL rewrites with Git.');
const regexLiteral = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Read only relevant keys, with value boundaries intact. In particular, never use the
// first of multiple branch.*.merge or remote.*.url values as an implicit decision.
async function config(repo: Repo, keys: string[]): Promise<Map<string, string[]>> {
  const raw = await repo.runBytes(['config', '--null', '--get-regexp', `^(${keys.map(regexLiteral).join('|')})$`], { accept: [1], maxBytes: 65536 }).catch(() => { throw unsafe(); });
  if (!isUtf8(raw)) throw unsafe();
  const result = new Map<string, string[]>();
  for (const record of raw.toString('utf8').split('\0')) {
    if (!record) continue;
    const pos = record.indexOf('\n'), key = pos < 0 ? record : record.slice(0, pos), value = pos < 0 ? '' : record.slice(pos + 1);
    if (!keys.includes(key)) throw unsafe();
    const list = result.get(key) ?? []; list.push(value); result.set(key, list);
  }
  return result;
}
function mapped(spec: string, source: string): string | undefined {
  const parts = spec.replace(/^\+/, '').split(':');
  if (parts.length !== 2 || !parts[0].startsWith('refs/heads/')) return;
  const [from, to] = parts, [prefix, suffix, extra] = from.split('*');
  if (suffix === undefined) return from === source && !to.includes('*') ? to : undefined;
  if (extra !== undefined || to.split('*').length !== 2 || !source.startsWith(prefix) || !source.endsWith(suffix) || source.length < prefix.length + suffix.length) return;
  return to.replace('*', () => source.slice(prefix.length, source.length - suffix.length));
}
async function endpoint(repo: Repo, remote: string, push: boolean): Promise<string> {
  // get-url expands insteadOf / pushInsteadOf. Do not display it, its errors, or a transport's stderr.
  const bytes = await repo.runBytes(['remote', 'get-url', ...(push ? ['--push'] : []), '--all', '--', remote], { maxBytes: 16384 }).catch(() => { throw urls(); });
  if (!isUtf8(bytes)) throw urls();
  const value = bytes.toString('utf8').replace(/\r?\n$/, '');
  const scheme = /^([a-z][a-z0-9.+-]*):\/\//i.exec(value)?.[1].toLowerCase();
  if (!value || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) || /^[\w+.-]+::/.test(value) || (scheme && !['file', 'git', 'ssh', 'ssh+git', 'git+ssh', 'https', 'http'].includes(scheme))) throw urls();
  return value;
}
async function checkWorktree(repo: Repo, purpose: Purpose): Promise<void> {
  // Git searches upwards if a checkout disappears. Never mistake its parent for the user's repository.
  const wrong = () => new Error('Git is not operating in the selected worktree. Reopen the intended repository.');
  const raw = await repo.run(['rev-parse', '--show-toplevel', '--is-shallow-repository'], { maxBytes: 16384 }).catch(() => { throw wrong(); });
  const [top, shallow, extra] = raw.replace(/\r?\n$/, '').split(/\r?\n/);
  if (!top || !path.isAbsolute(top) || extra !== undefined || !['true', 'false'].includes(shallow)) throw wrong();
  if (path.relative(repo.root, top) && path.relative(await realpath(repo.root), await realpath(top))) throw wrong();
  if (purpose === 'push' && shallow === 'true') throw new Error('Push needs complete history to preview the outgoing commits. Review this shallow checkout with native Git.');
}

export async function upstream(s: Branches, purpose: Purpose): Promise<Binding> {
  if (s.operation) throw new Error(recovery(s.operation));
  if (!s.head || !s.branch.startsWith('refs/heads/')) throw new Error('Check out a local branch with an initial commit first.');
  const branch = selected(s, s.branch), u = branch.upstream;
  if (!u) throw new Error('No upstream is configured for this branch. Fetch the intended branch with Git, then use git branch --set-upstream-to=<remote>/<branch> on this checkout. Nothing was sent.');
  const local = u.remote === '.';
  if (local && purpose !== 'update') throw new Error('This branch tracks another local branch, not a remote. Configure a named remote upstream first; Update Project can use the local upstream.');
  // Only accept named remotes, not an option, a URL, userinfo or a filesystem location in branch.*.remote.
  if (!local && !/^[\p{L}\p{N}_][\p{L}\p{N}._-]*(?:\/[\p{L}\p{N}_][\p{L}\p{N}._-]*)*$/u.test(u.remote)) throw unsafe();
  if (!u.source.startsWith('refs/heads/') || u.ref === s.branch || (local ? u.source !== u.ref : !u.ref.startsWith(`refs/remotes/${u.remote}/`))) throw unsafe();
  const target = s.refs.find(b => b.ref === u.ref);
  if (!target || target.kind !== (local ? 'local' : 'remote')) throw new Error('The configured upstream is missing or not a direct commit ref. Check the remote branch and fetch its tracking ref with Git before retrying.');

  await checkWorktree(s.repo, purpose);
  const b = `branch.${branch.name}.`, r = `remote.${u.remote}.`;
  const keys = [b + 'remote', b + 'merge', ...(!local ? [r + 'fetch', r + 'url', r + 'vcs', r + 'uploadpack'] : []), ...(purpose === 'push' ?
    [b + 'pushremote', 'remote.pushdefault', r + 'pushurl', r + 'mirror', r + 'push', r + 'receivepack'] : [])];
  const c = await config(s.repo, keys);
  const single = (key: string) => {
    const values = c.get(key) ?? []; if (values.length > 1) throw unsafe(); return values[0];
  };
  if (single(b + 'remote') !== u.remote || single(b + 'merge') !== u.source) throw unsafe();
  if (local) return { ...u, target, endpoint: '' };
  if ((await s.repo.result(['check-ref-format', u.source], { accept: [1] })).code !== 0) throw unsafe();
  if (single(r + 'vcs') !== undefined || single(r + 'uploadpack') !== undefined || single(r + 'receivepack') !== undefined) throw new Error('This remote uses a custom transfer program. Inspect its destination with native Git.');
  if (mapped(single(r + 'fetch') ?? '', u.source) !== u.ref) throw unsafe();
  const rawUrls = c.get(r + 'url') ?? [];
  if (rawUrls.length !== 1 || !rawUrls[0] || /[\r\n]/.test(rawUrls[0])) throw urls();
  const url = await endpoint(s.repo, u.remote, false);
  if (purpose === 'push') {
    for (const key of [b + 'pushremote', 'remote.pushdefault']) {
      const override = single(key);
      if (override !== undefined && override !== u.remote) throw new Error('The configured push remote differs from the upstream. Choose one intended destination with Git before pushing.');
    }
    const mirror = single(r + 'mirror');
    if (mirror !== undefined && !/^(?:false|no|off|0)$/i.test(mirror)) throw new Error('Branchwork does not push to a mirror remote. Use a normal single-branch upstream.');
    const spec = single(r + 'push');
    if (spec !== undefined && spec !== `${s.branch}:${u.source}` && !(s.branch === u.source && spec === u.source)) throw new Error('The configured push refspec does not name only this local branch and its upstream. Review the remote push configuration with Git.');
    const pushUrls = c.get(r + 'pushurl') ?? [];
    if (pushUrls.length > 1 || pushUrls.some(v => !v || /[\r\n]/.test(v)) || await endpoint(s.repo, u.remote, true) !== url) throw urls();
  }
  return { ...u, target, endpoint: url };
}
export function sameUpstream(a: Binding, b: Binding): void {
  if (a.remote !== b.remote || a.source !== b.source || a.ref !== b.ref || a.endpoint !== b.endpoint) throw new Error('The upstream configuration changed. Reopen the command and review the destination.');
}

/** No raw Git diagnostics cross the UI boundary: they can include credentials or server output. */
export async function fetchTracking(repo: Repo, u: Binding): Promise<Branch> {
  const raw = await repo.run(['fetch', '--porcelain', '--verbose', '--no-progress', '--no-tags', '--no-prune', '--no-prune-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--no-auto-maintenance', '--refmap=', '--', u.remote, `${u.source}:${u.ref}`], { maxBytes: 65536 }).catch(() => {
    throw new Error('Fetch did not complete. Check remote access, the configured branch, and your Git credentials, then review the tracking ref. The local branch was not moved.');
  });
  const record = /^[ =+] ([a-f0-9]+) ([a-f0-9]{40}|[a-f0-9]{64}) ([^\n]+)\n?$/.exec(raw);
  if (!record || record[1] !== u.target.oid || record[3] !== u.ref) throw new Error('Fetch did not report the expected tracking ref and previous tip. Inspect it before updating; the local branch was not moved.');
  return { ...u.target, oid: record[2] };
}
