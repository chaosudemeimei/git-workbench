import type * as vscode from 'vscode';
import type { Repo } from './git';

/** The single host boundary used by all feature modules. Never use the active
 * repo to finish an action that started in another repo. */
export interface Host {
  readonly context: vscode.ExtensionContext;
  readonly repo: Repo | undefined;
  readonly repos: readonly Repo[];
  readonly onDidChange: vscode.Event<void>;
  /** Commits, refs or repository selection may have changed (ordinary editor saves do not move refs). */
  readonly onDidChangeHistory?: vscode.Event<void>;
  /** A save in an inactive worktree must not cause all repositories to run status. */
  readonly onDidChangeFiles?: vscode.Event<Repo>;
  selectRepo(target?: Repo): Promise<Repo | undefined>;
  refresh(): void;
  runWrite<T>(repo: Repo, job: () => Promise<T>): Promise<T>;
  /** An immutable, read-only virtual document, e.g. one side of a diff. */
  textUri(filename: string, text: string): vscode.Uri;
  log(message: string): void;
}
