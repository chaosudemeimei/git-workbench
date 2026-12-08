declare function acquireVsCodeApi(): { postMessage(value: unknown): void };
/** Call once per document. Use discriminated unions in both directions. */
export function bridge<ToHost, ToView>() {
  const api = acquireVsCodeApi();
  return { send: (message: ToHost) => api.postMessage(message), listen: (handler: (message: ToView) => void) => window.addEventListener('message', (e: MessageEvent<ToView>) => handler(e.data)) };
}
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag); if (text !== undefined) element.textContent = text; return element;
}
