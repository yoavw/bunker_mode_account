// The two presentations of ONE application (R5b): the default five-stage guided view for ordinary users and the 13-step workflow ("Advanced mode"). They share every step module, every piece of state and every
// security check; only presentation differs. Elements tagged `adv-only` are hidden in the guided view, `g-only` elements are hidden in the advanced view (CSS on #app[data-mode]); `fold()` is a section that is
// collapsed in the guided view and shown flat (always open) in the advanced view. Nothing in this module decides, signs or sends anything.
import { details } from '../dom.ts';
import type { Child } from '../dom.ts';

export const UI: { guided: boolean } = { guided: true };
const listeners = new Set<() => void>();
export const onMode = (l: () => void): void => { listeners.add(l); };
export function setGuided(g: boolean): void { if (UI.guided === g) return; UI.guided = g; for (const l of [...listeners]) l(); }

/** hidden in the guided view */
export const adv = <T extends HTMLElement>(el: T): T => { el.classList.add('adv-only'); return el; };
/** hidden in the advanced view (extra guidance of the guided view that the 13-step view does not need) */
export const gOnly = <T extends HTMLElement>(el: T): T => { el.classList.add('g-only'); return el; };
/** a collapsed section in the guided view; flat and open in the advanced view (the summary is hidden there) */
export function fold(summary: string, ...children: Child[]): HTMLDetailsElement {
  const d = details(summary, ...children); d.classList.add('fold'); d.open = !UI.guided; return d;
}
/** applies the current mode to every fold of the page (called when the mode changes; folds created later pick the mode up themselves) */
export function applyFolds(root: ParentNode): void { for (const d of root.querySelectorAll<HTMLDetailsElement>('details.fold')) d.open = !UI.guided; }
/** "step 9" in the advanced view, a plain pointer in the guided view */
export const at = (step: number, guidedText: string): string => (UI.guided ? guidedText : `step ${step}`);
