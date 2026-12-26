// Tiny DOM helpers. EVERYTHING rendered goes through text nodes: untrusted strings (descriptor labels, wallet names, error messages) are never parsed as markup,
// and the source gate forbids every markup-parsing API. `style` attributes are refused too (the CSP carries no 'unsafe-inline' for them).
export type Child = Node | string | number | null | undefined | false;
export type Props = { [k: string]: string | number | boolean | ((e: Event) => unknown) | undefined | null };

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'style') throw new Error('style attributes are not allowed (CSP)');
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'class') el.className = String(v);
    else if (k === 'for') (el as unknown as HTMLLabelElement).htmlFor = String(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, ...children);
  return el;
}
export function append(el: Element, ...children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
}
export function replace(el: Element, ...children: Child[]): void { el.replaceChildren(); append(el, ...children); }
export const t = (s: string): Text => document.createTextNode(s);

/** a status label that never relies on colour alone: the word is always present */
export type Tone = 'pass' | 'fail' | 'warn' | 'info' | 'unknown';
const MARK: Record<Tone, string> = { pass: '[ok]', fail: '[x]', warn: '[!]', info: '[i]', unknown: '[?]' };
export function badge(tone: Tone, label: string): HTMLElement {
  return h('span', { class: `badge ${tone}` }, h('span', { 'aria-hidden': 'true' }, MARK[tone] + ' '), label);
}
/** a callout box with a heading-less message; `role=alert` only for failures that need immediate attention */
export function notice(tone: Tone, ...children: Child[]): HTMLElement {
  return h('div', { class: `notice ${tone}`, ...(tone === 'fail' ? { role: 'alert' } : {}) }, ...children);
}
export function p(...children: Child[]): HTMLElement { return h('p', null, ...children); }
export function code(s: string): HTMLElement { return h('code', { class: 'mono' }, s); }
export function details(summary: string, ...children: Child[]): HTMLDetailsElement {
  return h('details', null, h('summary', null, summary), ...children);
}
/** a labelled form field; returns the wrapper and the control */
export function field<T extends HTMLElement>(id: string, label: string, control: T, hint?: string): { wrap: HTMLElement; control: T } {
  control.id = id;
  const hintId = hint ? `${id}-hint` : undefined;
  if (hintId) control.setAttribute('aria-describedby', hintId);
  return { wrap: h('div', { class: 'field' }, h('label', { for: id }, label), control, hint ? h('p', { class: 'hint', id: hintId }, hint) : null), control };
}
export function input(opts: { type?: string; placeholder?: string; autocomplete?: string; inputmode?: string; value?: string } = {}): HTMLInputElement {
  return h('input', { type: opts.type ?? 'text', autocomplete: opts.autocomplete ?? 'off', autocapitalize: 'off', spellcheck: 'false', ...(opts.placeholder ? { placeholder: opts.placeholder } : {}), ...(opts.inputmode ? { inputmode: opts.inputmode } : {}), ...(opts.value !== undefined ? { value: opts.value } : {}) });
}
export function textarea(rows = 4): HTMLTextAreaElement { return h('textarea', { rows, autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' }); }
export function button(label: string, onclick: (e: Event) => unknown, cls = ''): HTMLButtonElement { return h('button', { type: 'button', class: cls, onclick }, label); }

/** offer a download of generated PUBLIC text through a Blob URL (nothing is stored) */
export function download(filename: string, text: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = h('a', { href: url, download: filename });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
