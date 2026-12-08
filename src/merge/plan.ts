import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { Repo } from '../git';
import { MAX_REGIONS, MAX_TEXT, type MergeModel, type Region } from './protocol';

type Side = 'yours' | 'theirs' | 'base';
interface Hunk { yours: string; theirs: string; base?: string; raw: string }
interface Layout { gaps: string[]; hunks: Hunk[] }
type Sources = Record<Side, string>;
interface Change { from: number; end: number; replacement: string }
type Diff = (before: string, after: string) => Promise<Change[]>;

/** Read marker *lines*, not substrings. Preserve blank lines, empty sides and the last byte. */
function layout(text: string, size: number): Layout | undefined {
  const result: Layout = { gaps: [], hunks: [] };
  const markers = new RegExp(`^(<{${size}}|\\|{${size}}|={${size}}|>{${size}})(?: [^\\n]*)?(?:\\n|$)`, 'gm');
  let cursor = 0, start = -1, left = 0, base = -1, right = -1, yours = '', ancestor: string | undefined;
  for (const m of text.matchAll(markers)) {
    const pos = m.index!, end = pos + m[0].length, kind = m[1][0];
    if (kind === '<' && start < 0) {
      result.gaps.push(text.slice(cursor, pos)); start = pos; left = end; base = right = -1; ancestor = undefined;
    } else if (kind === '|' && start >= 0 && base < 0 && right < 0) {
      yours = text.slice(left, pos); base = end;
    } else if (kind === '=' && start >= 0 && right < 0 && m[0].trimEnd() === m[1]) {
      if (base < 0) yours = text.slice(left, pos); else ancestor = text.slice(base, pos);
      right = end;
    } else if (kind === '>' && start >= 0 && right >= 0) {
      result.hunks.push({ yours, theirs: text.slice(right, pos), base: ancestor, raw: text.slice(start, end) });
      if (result.hunks.length * 2 + 1 > MAX_REGIONS) throw new Error('Too many conflict regions for the text editor. Use Git to resolve this file.');
      cursor = end; start = -1;
    } else return undefined;
  }
  if (start >= 0) return undefined;
  result.gaps.push(text.slice(cursor)); return result;
}
export function hasMarkers(text: string, size: number): boolean {
  return new RegExp(`^(?:<{${size}}(?: |$)|>{${size}}(?: |$)|\\|{${size}}(?: |$))`, 'm').test(text);
}

/** Fast path for unique, line-aligned sides. Empty/repeated sides require diff coordinates, not substring guesses. */
function partition(source: string, hunks: Hunk[], side: Side): string[] | undefined {
  const gaps: string[] = []; let at = 0;
  for (const h of hunks) {
    const needle = h[side]; if (!needle) return undefined;
    const next = (start: number) => {
      let i = source.indexOf(needle, start);
      while (i > 0 && source[i - 1] !== '\n') i = source.indexOf(needle, i + 1);
      return i;
    };
    const i = next(at); if (i < 0 || next(i + 1) >= 0) return undefined;
    gaps.push(source.slice(at, i)); at = i + needle.length;
  }
  gaps.push(source.slice(at)); return gaps;
}
const render = (gaps: string[], hunks: Hunk[], side: Side) => gaps.map((g, i) => g + (hunks[i]?.[side] ?? '')).join('');
async function sideGaps(source: string, git: Layout, side: Side, diff: Diff): Promise<string[] | undefined> {
  const simple = partition(source, git.hunks, side); if (simple) return simple;
  const gaps = [...git.gaps], spans: { start: number; end: number }[] = []; let pos = 0;
  for (const [i, g] of gaps.entries()) { spans.push({ start: pos, end: pos + g.length }); pos += g.length + (git.hunks[i]?.[side]?.length ?? 0); }
  // Project the raw stage onto xdiff's identical conflict sides, applying only differences inside clean gaps.
  // Coordinates, including zero-width anchors, work even when no side text can identify the hunk.
  for (const c of (await diff(render(gaps, git.hunks, side), source)).reverse()) {
    const i = spans.findIndex(s => s.start <= c.from && c.end <= s.end); if (i < 0) return undefined;
    const start = spans[i].start; gaps[i] = gaps[i].slice(0, c.from - start) + c.replacement + gaps[i].slice(c.end - start);
  }
  return render(gaps, git.hunks, side) === source ? gaps : undefined;
}
const sameMarkedSide = (marked: string, actual: string) => marked === actual || (!actual.endsWith('\n') && marked === actual + '\n');
function matches(w: Hunk, g: Hunk): boolean {
  return sameMarkedSide(w.yours, g.yours) && sameMarkedSide(w.theirs, g.theirs) &&
    (w.base === undefined || (g.base !== undefined && sameMarkedSide(w.base, g.base)));
}
function alignment(work: Layout, git: Layout): number[] {
  if (work.hunks.length === git.hunks.length && work.hunks.every((w, i) => matches(w, git.hunks[i]))) return work.hunks.map((_, i) => i);
  let last = -1;
  return work.hunks.map(w => {
    const i = git.hunks.findIndex((g, n) => n > last && matches(w, g));
    if (i < 0 || git.hunks.slice(i + 1).some(g => matches(w, g))) return -1;
    return last = i;
  });
}

async function makeModel(file: string, sources: Sources, workText: string, work: Layout | undefined, git: Layout, diff: Diff): Promise<MergeModel> {
  const regions: Region[] = [];
  const result = (note: string): MergeModel => ({ file, yours: sources.yours, theirs: sources.theirs, regions, note });
  // Isolate each clean patch from its surrounding editable context. A hand edit above a pending
  // clean change must not disable that change; only editing the patch itself takes precedence.
  const gap = async (initial: string, automatic?: string) => {
    if (automatic === undefined || initial === automatic) { regions.push({ kind: 'text', initial }); return; }
    let cursor = 0;
    for (const c of await diff(initial, automatic)) {
      if (cursor < c.from) regions.push({ kind: 'text', initial: initial.slice(cursor, c.from) });
      regions.push({ kind: 'text', initial: initial.slice(c.from, c.end), automatic: c.replacement }); cursor = c.end;
    }
    if (cursor < initial.length) regions.push({ kind: 'text', initial: initial.slice(cursor) });
    if (regions.length > MAX_REGIONS) throw new Error('Too many distinct changes for the text editor. Use Git to resolve this file.');
  };
  if (work?.hunks.length) {
    const ids = alignment(work, git), complete = ids.length === git.hunks.length && ids.every((n, i) => n === i);
    const known = complete ? (['yours', 'theirs', 'base'] as const).map(s => partition(sources[s], git.hunks, s)) : [];
    for (const [i, plain] of work.gaps.entries()) {
      await gap(plain, complete && known.some(parts => parts?.[i] === plain) ? git.gaps[i] : undefined);
      if (i < ids.length) {
        const h = git.hunks[ids[i]];
        if (h) regions.push({ kind: 'conflict', initial: h.yours, yours: h.yours, theirs: h.theirs });
        else regions.push({ kind: 'text', initial: work.hunks[i].raw });
      }
    }
    return result(complete ? 'Git’s clean changes are kept. Each undecided hunk starts with Yours.' :
      'Existing work is preserved. Edit any unrecognized marker blocks manually. Only verified hunks have side buttons.');
  }
  for (const side of ['yours', 'theirs', 'base'] as const) {
    if (workText !== sources[side]) continue;
    const mapped = await sideGaps(workText, git, side, diff);
    for (const [i, plain] of (mapped ?? git.gaps).entries()) {
      await gap(plain, git.gaps[i]);
      const h = git.hunks[i]; if (h) regions.push({ kind: 'conflict', initial: h[side] ?? h.yours, yours: h.yours, theirs: h.theirs });
    }
    return result(mapped ? 'The working file matches an index side. Apply Git’s non-conflicting changes and choose a result for each hunk.' :
      'The working file matches an index side. Repeated context is ambiguous, so Git’s clean changes are prefilled; choose each conflict separately.');
  }
  regions.push({ kind: 'text', initial: workText });
  return result('The working file has a custom result. It is preserved verbatim; automatic replacements are disabled where they cannot be mapped safely.');
}

/** Run xdiff on private UTF-8/LF scratch copies; never invoke a configured merge driver or modify the checkout. */
export async function planMerge(repo: Repo, file: string, sources: Sources, working: string, markerSize: number): Promise<MergeModel> {
  const work = layout(working, markerSize);
  let size = 17;
  while (Object.values(sources).some(s => new RegExp(`^(?:<{${size}}|\\|{${size}}|={${size}}|>{${size}})(?: |$)`, 'm').test(s))) size++;
  const dir = await mkdtemp(path.join(tmpdir(), 'branchwork-diff3-'));
  try {
    const files = (['yours', 'base', 'theirs'] as const).map(k => path.join(dir, k));
    for (const [i, side] of (['yours', 'base', 'theirs'] as const).entries()) await writeFile(files[i], sources[side], { mode: 0o600 });
    const run = (style: string[], extra: string[] = []) => repo.run(['-c', 'merge.conflictStyle=merge', 'merge-file', '-p', ...style, ...extra,
      `--marker-size=${size}`, '-L', 'Yours', '-L', 'Base', '-L', 'Theirs', '--', ...files],
    { accept: Array.from({ length: 127 }, (_, i) => i + 1), maxBytes: MAX_TEXT * 4 });
    const diff: Diff = async (before, after) => {
      if (before === after) return [];
      const a = path.join(dir, 'before'), b = path.join(dir, 'after');
      await writeFile(a, before, { mode: 0o600 }); await writeFile(b, after, { mode: 0o600 });
      const patch = await repo.run(['diff', '--no-index', '--text', '--no-ext-diff', '--no-textconv', '-U0', '--inter-hunk-context=0', '--', a, b], { accept: [1], maxBytes: MAX_TEXT * 8 });
      const offsets = (s: string) => { const pos = [0]; for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', i + 1)) pos.push(i + 1); if (pos.at(-1) !== s.length) pos.push(s.length); return pos; };
      const old = offsets(before), next = offsets(after), changes: Change[] = [];
      for (const m of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
        const n = Number(m[2] ?? 1), k = Number(m[4] ?? 1), i = Number(m[1]) - (n ? 1 : 0), j = Number(m[3]) - (k ? 1 : 0);
        changes.push({ from: old[i], end: old[i + n], replacement: after.slice(next[j], next[j + k]) });
      }
      let cursor = 0, rebuilt = '';
      for (const c of changes) { rebuilt += before.slice(cursor, c.from) + c.replacement; cursor = c.end; }
      if (rebuilt + before.slice(cursor) !== after) throw new Error('Cannot safely map Git’s clean changes. The working file was not changed.');
      return changes;
    };
    const generate = async (style: string[]) => {
      const generated = layout(await run(style), size);
      if (!generated) throw new Error('Git returned an ambiguous merge layout. The working file was not changed.');
      // A marker needs its own line. Ask xdiff for the exact favored bytes instead of guessing about a final LF.
      for (const side of ['yours', 'theirs'] as const) {
        if (!generated.hunks.length || sources[side].endsWith('\n')) continue;
        const rendered = render(generated.gaps, generated.hunks, side);
        const favored = await run(style, [side === 'yours' ? '--ours' : '--theirs']);
        if (rendered === favored) continue;
        const last = generated.hunks.at(-1)!;
        if (generated.gaps.at(-1) === '' && last[side].endsWith('\n') && rendered === favored + '\n') last[side] = last[side].slice(0, -1);
        else throw new Error('Cannot safely map the line endings in this conflict. Use Git to resolve it.');
      }
      return generated;
    };
    let git = await generate(['--diff3']);
    if (work?.hunks.length) {
      const score = (g: Layout) => alignment(work, g).filter(i => i >= 0).length;
      if (score(git) < work.hunks.length) {
        const alt = await generate(work.hunks.some(h => h.base !== undefined) ? ['--zdiff3'] : []);
        if (score(alt) > score(git)) git = alt;
      }
    }
    const model = await makeModel(file, sources, working, work, git, diff);
    if (model.regions.length > MAX_REGIONS) throw new Error('Too many result regions for the text editor. Use Git to resolve this file.');
    return model;
  } finally { await rm(dir, { recursive: true, force: true }); }
}
