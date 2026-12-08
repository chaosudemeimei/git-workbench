import type { Approval, Controls } from '../branch/operations';
import { printable } from '../commit/repository';
import { assertOid, type Repo } from '../git';
import { anchor, type Anchor } from '../log/history';

/** Never hold a repository write slot across a dialog. Guards and verification
 * run again *inside* the slot, after the user has approved the displayed state. */
export async function confirmed(repo: Repo, ui: Controls, prompt: Approval, verify: () => Promise<void>, change: () => Promise<void>): Promise<boolean> {
  ui.guard();
  if (!await ui.confirm({ ...prompt, detail: `${printable(repo.root)}\n\n${prompt.detail}` })) return false;
  try {
    await ui.write(repo, async () => { ui.guard(); await verify(); ui.guard(); await change(); });
    return true;
  } finally { ui.refresh(); }
}

export function sameCheckout(expected: Anchor, live: Anchor): void {
  if (expected.head !== live.head || expected.branch !== live.branch) throw new Error('HEAD or the current branch changed. Reopen the command and review the new checkout.');
}

export async function createTag(repo: Repo, at: Anchor, name: string, ui: Controls): Promise<boolean> {
  ui.guard();
  if (!at.head) throw new Error('Create an initial commit before tagging HEAD.');
  const oid = assertOid(at.head), ref = `refs/tags/${name}`;
  if (!name || name.startsWith('-') || name === '@' || name === 'HEAD' || name.startsWith('refs/') || name.includes('\0') ||
      /[\u202a-\u202e\u2066-\u2069]/u.test(name) || (await repo.result(['check-ref-format', ref], { accept: [1] })).code !== 0) {
    throw new Error('Invalid tag name. Enter a literal short tag name, not an option or revision.');
  }
  const verify = async () => {
    sameCheckout(at, await anchor(repo));
    if (!(await repo.result(['show-ref', '--verify', '--quiet', ref], { accept: [1] })).code) throw new Error('That tag already exists. Nothing will be replaced.');
  };
  await verify();
  return confirmed(repo, ui, { title: `Create local tag ${printable(name)}?`, button: 'Create Tag',
    detail: `Lightweight tag ${printable(ref)} → ${oid}\nOnly the displayed commit is tagged. No annotation, replacement or push.` }, verify, async () => {
    // A ref transaction both verifies HEAD and creates (never updates) the tag.
    // Unlike `git tag` this cannot become a signed/annotated tag via configuration.
    await repo.run(['update-ref', '--stdin', '-z'], { input: `verify HEAD\0${oid}\0option no-deref\0create ${ref}\0${oid}\0` });
  });
}
