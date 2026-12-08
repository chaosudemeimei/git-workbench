import type { Details } from '../log/protocol';
import { MAX_FILES } from '../log/protocol';
import { el } from './bridge';

const short = (oid: string) => oid.slice(0, 10);
function part<K extends keyof HTMLElementTagNameMap>(tag: K, kind: string, text?: string) {
  const node = el(tag, text); node.className = kind; return node;
}
function button(label: string, kind: string, run: () => void) {
  const node = part('button', kind, label); node.type = 'button'; node.addEventListener('click', run); return node;
}
/** Preserve message content and order. Only distinguish GitLab's single trailing MR reference;
 * repository text is never interpreted as Markdown, HTML, a URL or an editor command. */
export function messageParts(input: string) {
  const lines = input.replace(/\r\n?/g, '\n').split('\n');
  let first = 0, last = lines.length;
  while (first < last && !lines[first].trim()) first++;
  const subject = first < last ? lines[first++] : '(no subject)';
  while (last > first && !lines[last - 1].trim()) last--;
  const mr = last > first && /^See merge request ([^\s<>!]+!\d+)\s*$/.exec(lines[last - 1]);
  if (mr) last--;
  while (first < last && !lines[first].trim()) first++;
  while (last > first && !lines[last - 1].trim()) last--;
  return { subject, body: lines.slice(first, last).join('\n'), reference: mr ? mr[1] : '' };
}
const statuses: Record<string, [string, string]> = { M: ['Modified','modified'], A: ['Added','added'], D: ['Deleted','deleted'], R: ['Renamed','renamed'], C: ['Copied','renamed'], T: ['Type changed','type'], U: ['Unmerged','conflict'] };
export interface DetailActions { copy(): void; parent(index: number): void; diff(index: number): void }
export function commitDetail(d: Details, actions: DetailActions): HTMLElement {
  const card = part('article','bw-detail'); card.setAttribute('aria-label','Commit details');
  const { subject, body, reference } = messageParts(d.message);
  const kind = d.parents.length > 1 ? 'Merge commit' : d.parents.length ? 'Commit' : 'Root commit';
  const header = part('header','bw-detail-header'), kicker = part('div','bw-detail-kicker');
  const copy = button(short(d.oid),'bw-detail-revision',actions.copy);
  copy.title = `Copy full revision: ${d.oid}`; copy.setAttribute('aria-label',copy.title);
  kicker.append(part('span','bw-detail-kind',kind), copy);
  header.append(kicker, part('h2','bw-detail-subject',subject)); card.append(header);
  if (body) {
    const text = part('div','bw-detail-body');
    const prefix = /^([a-z][a-z\d-]{0,24}(?:\([^\r\n)]{1,64}\))?!?:)(?=\s)/i.exec(body);
    if (prefix) text.append(part('strong','bw-detail-prefix',prefix[1]), el('span',body.slice(prefix[1].length)));
    else text.textContent = body;
    card.append(text);
  }
  if (reference) {
    const mr = part('p','bw-detail-mr'); mr.append(part('span','bw-detail-key','Merge request'), part('code','bw-detail-reference',reference)); card.append(mr);
  }
  const facts = part('dl','bw-detail-facts'), author = el('dd');
  const match = /^(.*) <([^<>\r\n]+)>$/.exec(d.author);
  author.append(part('strong','bw-detail-author',match?.[1] || d.author));
  if (match) author.append(part('span','bw-detail-email',`<${match[2]}>`));
  const committed = el('dd'), time = part('time','bw-detail-time'); time.dateTime = d.date; time.title = d.date;
  const local = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d:\d\d)(Z|[+-]\d\d:\d\d)$/.exec(d.date);
  time.textContent = local ? `${local[1]} ${local[2]}` : d.date; committed.append(time);
  if (local) committed.append(part('small','bw-detail-zone',local[3] === 'Z' ? 'UTC' : 'UTC'+local[3]));
  facts.append(part('dt','bw-detail-key','Author'), author, part('dt','bw-detail-key','Committed (local)'), committed); card.append(facts);
  const changes = part('section','bw-detail-changes'), fileHeading = part('h3','bw-detail-section','Changed files');
  fileHeading.append(part('span','bw-detail-count',String(d.files.length) + (d.truncated ? '+' : ''))); changes.append(fileHeading);
  if (d.parents.length) {
    const wrap = part('label','bw-detail-compare'), pick = el('select'); pick.setAttribute('aria-label','Comparison parent');
    for (const [index, oid] of d.parents.entries()) { const o = el('option',`Parent ${index + 1}: ${short(oid)}`); o.value = String(index); o.title = oid; pick.append(o); }
    pick.value = String(d.parent); pick.addEventListener('change', () => { const i = Number(pick.value); if (Number.isInteger(i) && i >= 0 && i < d.parents.length) actions.parent(i); });
    wrap.append(part('span','bw-detail-key','Compare to'),pick); changes.append(wrap);
  } else changes.append(part('p','bw-detail-key','Compared to an empty tree'));
  if (!d.files.length) changes.append(part('p','bw-detail-key','No files changed relative to this parent.'));
  const files = part('ul','log-files');
  for (const [i, f] of d.files.entries()) {
    const [status, style] = statuses[f.status[0]] ?? ['Changed','other'];
    const row = button('','bw-detail-file',() => actions.diff(i)), badge = part('span','bw-detail-badge',f.status);
    row.dataset.status = style; badge.setAttribute('aria-hidden','true');
    const caption = f.previous === f.path ? f.path : `${f.previous} → ${f.path}`; row.title = `${status}: ${caption}`; row.setAttribute('aria-label',`Open diff: ${row.title}`);
    const file = part('span','bw-detail-path'), slash = f.path.lastIndexOf('/'); file.append(part('span','bw-detail-name',f.path.slice(slash + 1)));
    if (slash >= 0) file.append(part('span','bw-detail-directory',f.path.slice(0,slash + 1)));
    if (f.previous !== f.path) file.append(part('span','bw-detail-directory',`From: ${f.previous}`));
    row.append(badge,file); const li = el('li'); li.append(row); files.append(li);
  }
  changes.append(files); if (d.truncated) changes.append(part('p','bw-detail-key',`Showing the first ${MAX_FILES} changed files.`));
  card.append(changes); return card;
}
