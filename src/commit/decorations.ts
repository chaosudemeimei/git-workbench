import type * as vscode from 'vscode';
import type { statusAppearance } from './changesTree';

const scheme = 'branchwork-changes';
type Api = {
  Uri: Pick<typeof vscode.Uri, 'from'>;
  ThemeIcon: new (id: string, color: vscode.ThemeColor) => vscode.ThemeIcon;
  ThemeColor: typeof vscode.ThemeColor;
};
type Style = { uri: vscode.Uri; icon: vscode.ThemeIcon; decoration: vscode.FileDecoration };

/** Resource URIs identify immutable styles, not documents or tree handles. A status change gets a
 * different URI; two rows with the same style share one. No per-file cache or invalidation event. */
export class ChangesDecorations implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly styles = new Map<string, Style>();
  private disposed = false;
  constructor(private readonly api: Api) {}

  file(item: vscode.TreeItem, look: ReturnType<typeof statusAppearance>): void {
    this.apply(item, `/status/${look.badge}`, look.icon, look.color, look.badge);
  }
  worktree(item: vscode.TreeItem, accent: string): void {
    this.apply(item, `/worktree/${accent}`, 'repo', accent);
  }
  private apply(item: vscode.TreeItem, path: string, icon: string, theme: string, badge?: string): void {
    if (this.disposed) return;
    let style = this.styles.get(path);
    if (!style) {
      const color = new this.api.ThemeColor(theme);
      style = { uri: this.api.Uri.from({ scheme, path }), icon: new this.api.ThemeIcon(icon, color), decoration: { color, badge, propagate: false } };
      this.styles.set(path, style);
    }
    item.resourceUri = style.uri; item.iconPath = style.icon;
  }
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== scheme || uri.authority || uri.query || uri.fragment) return;
    return this.styles.get(uri.path)?.decoration;
  }
  dispose(): void { this.disposed = true; this.styles.clear(); }
}
