import * as vscode from 'vscode';
import { Runtime } from './workbench/runtime';
import { registerBranches } from './branch';
import { registerCommit } from './commit';
import { registerInsight } from './insight';
import { registerLog } from './log';
import { registerMerge } from './merge';
import { registerTools } from './tools';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  if (!vscode.workspace.isTrusted) return;
  const host = new Runtime(context);
  context.subscriptions.push(host,
    vscode.commands.registerCommand('branchwork.selectRepository', async () => {
      try { await host.selectRepo(); } catch (e) { void vscode.window.showErrorMessage(e instanceof Error ? e.message : String(e)); }
    }),
    vscode.commands.registerCommand('branchwork.refresh', () => host.discover()));
  await host.discover();
  registerCommit(host); registerLog(host); registerMerge(host); registerInsight(host); registerBranches(host); registerTools(host);
}
