import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
/** Webviews start empty. All repository strings must be inserted with
 * textContent, never interpolated as markup. No remote assets or network. */
export function mountView(view: vscode.Webview, extensionUri: vscode.Uri, name: string, title: string): void {
  if (!/^[a-z]+$/.test(name) || !/^[a-zA-Z -]+$/.test(title)) throw new Error('Invalid view name.');
  const dir = vscode.Uri.joinPath(extensionUri, 'out', 'web');
  const media = vscode.Uri.joinPath(extensionUri, 'media');
  view.options = { enableScripts: true, localResourceRoots: [dir, media] };
  const nonce = randomBytes(24).toString('hex');
  const css = view.asWebviewUri(vscode.Uri.joinPath(media, 'base.css'));
  const js = view.asWebviewUri(vscode.Uri.joinPath(dir, `${name}.js`));
  view.html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.cspSource}; script-src 'nonce-${nonce}'; img-src ${view.cspSource};"><link rel="stylesheet" href="${css}"><title>${title}</title></head><body><main id="app" aria-label="${title}"></main><script nonce="${nonce}" src="${js}"></script></body></html>`;
}
