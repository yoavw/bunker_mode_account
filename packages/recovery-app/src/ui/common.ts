import { bunkerPathString } from '@bunker/recovery-core';
import type { DerivationRange } from '@bunker/recovery-core';
import { badge, button, field, h, input, notice, replace } from '../dom.ts';
import type { Child } from '../dom.ts';
import { explainError } from '../errors.ts';
import type { Explained } from '../errors.ts';
import { parseUint } from '../format.ts';
import type { DeriveRequest } from '../dev-hardware.ts';
import { MAX_PER_READ } from '../dev-hardware.ts';
import type { DerivedEntry } from '../state.ts';
import { adv, gOnly } from './mode.ts';

/** a polite live region for progress and results */
export function liveRegion(): HTMLElement { return h('div', { class: 'live', role: 'status', 'aria-live': 'polite' }); }
export function showError(box: HTMLElement, e: Explained | unknown, explain: (e: unknown) => Explained = explainError): void {
  const x = (e as Explained)?.title !== undefined && (e as Explained)?.help !== undefined ? (e as Explained) : explain(e);
  replace(box, notice('fail', h('strong', null, x.title), h('p', null, x.detail), x.help.length ? h('ul', null, ...x.help.map((l) => h('li', null, l))) : null));
}
/** runs `fn` with the button disabled and a progress message; errors are explained in `box`. Returns whether it succeeded. */
export async function runAction(btn: HTMLButtonElement, box: HTMLElement, working: string, fn: () => Promise<void>, explain: (e: unknown) => Explained = explainError): Promise<boolean> {
  btn.disabled = true; btn.setAttribute('aria-busy', 'true'); replace(box, h('p', { class: 'working' }, working));
  try { await fn(); return true; }
  catch (e) { showError(box, e, explain); return false; }
  finally { btn.disabled = false; btn.removeAttribute('aria-busy'); }
}

export interface RangeForm { el: HTMLElement; read(): DeriveRequest; shift(n: number): void; setDefaults(d: { family?: number; chainId?: number; index?: number }): void }
/** derivation parameters made visible: family, chain, index, role, key range, or an arbitrary custom path */
export function rangeForm(prefix: string): RangeForm {
  const family = input({ inputmode: 'numeric', value: '0' }), chain = input({ inputmode: 'numeric', value: '1' }), index = input({ inputmode: 'numeric', value: '0' });
  const k0 = input({ inputmode: 'numeric', value: '0' }), k1 = input({ inputmode: 'numeric', value: '3' });
  const emergency = h('input', { type: 'checkbox', id: `${prefix}-r0`, checked: true }), rotating = h('input', { type: 'checkbox', id: `${prefix}-r1`, checked: true });
  const custom = input({ placeholder: "m/44'/60'/0'/0/0" });
  const dirty = new Set<HTMLInputElement>();
  for (const i of [family, chain, index]) i.addEventListener('input', () => dirty.add(i));
  const preview = h('p', { class: 'hint', 'aria-live': 'polite' });
  const read = (): DeriveRequest => {
    const c = custom.value.trim();
    if (c !== '') return { customPath: c, max: MAX_PER_READ };
    const roles: (0 | 1)[] = [...(emergency.checked ? [0 as const] : []), ...(rotating.checked ? [1 as const] : [])];
    if (roles.length === 0) throw new Error('choose at least one role (emergency or rotating)');
    const a = parseUint(k0.value, 'first key number'), b = parseUint(k1.value, 'last key number');
    if (b < a) throw new Error('the last key number must not be smaller than the first');
    const chainId = parseUint(chain.value, 'chain id'); if (chainId < 1) throw new Error('chain id must be at least 1');
    const f = parseUint(family.value, 'family'), i = parseUint(index.value, 'index');
    return { range: { family: { from: f, to: f }, chainId: { from: chainId, to: chainId }, index: { from: i, to: i }, role: roles, key: { from: a, to: b } }, max: MAX_PER_READ };
  };
  const update = () => { try { const r = read(); replace(preview, r.customPath ? `One address at the custom path ${r.customPath}.` : `${(r.range as DerivationRange).role.length * ((r.range as DerivationRange).key.to - (r.range as DerivationRange).key.from + 1)} address(es), for example ${bunkerPathString({ family: r.range!.family.from, chainId: r.range!.chainId.from, index: r.range!.index.from, role: r.range!.role[0]!, key: r.range!.key.from })}`); } catch (e) { replace(preview, (e as Error).message); } };
  // R6a: in the guided view this is the COLLAPSED "account index and derivation settings" section (account index, family, chain, key numbers); roles and the custom path stay in Advanced mode.
  const el = h('details', { class: 'range', id: `${prefix}-settings` }, h('summary', null, adv(h('span', null, 'Advanced: derivation path and key range (defaults are right for most accounts)')), gOnly(h('span', null, 'Account index and derivation settings (the defaults suit most accounts: open only if your account uses another account index)'))),
    adv(h('p', { class: 'hint' }, `Bunker Mode keys live at m/44'/60'/family'/9999'/chain'/index'/role'/key'. Role 0 is the emergency role, role 1 the rotating role. At most ${MAX_PER_READ} addresses per read.`)),
    gOnly(h('p', { class: 'hint' }, `The account index is the number your wallet used when it created this account's keys (0 is the usual default). If no address you read is an active key, check this number first. "Key numbers" only decide how many keys of that SAME account index are read (at most ${MAX_PER_READ} at once).`)),
    h('div', { class: 'grid' }, field(`${prefix}-index`, 'Account index', index).wrap, field(`${prefix}-chain`, 'Chain id', chain).wrap, field(`${prefix}-family`, 'Family (usually 0)', family).wrap, field(`${prefix}-k0`, 'First key number', k0).wrap, field(`${prefix}-k1`, 'Last key number', k1).wrap),
    adv(h('div', { class: 'checks' }, h('label', null, emergency, ' Emergency keys (role 0)'), h('label', null, rotating, ' Rotating keys (role 1)'))),
    adv(field(`${prefix}-custom`, 'Or one custom path (leave empty to use the range above)', custom, "For keys that were not made by Bunker Mode, for example m/44'/60'/0'/0/0.").wrap), preview);
  el.addEventListener('input', update); update();
  return {
    el, read,
    /** R5b: the next block of `n` key numbers (used by the guided "look further" offer) */
    shift(n) { const hi = parseUint(k1.value, 'last key number'); k0.value = String(hi + 1); k1.value = String(hi + n); update(); },
    setDefaults(d) { if (d.family !== undefined && !dirty.has(family)) family.value = String(d.family); if (d.chainId !== undefined && !dirty.has(chain)) chain.value = String(d.chainId); if (d.index !== undefined && !dirty.has(index)) index.value = String(d.index); update(); },
  };
}

/** addresses table (stacked cards on narrow screens). `states` optionally shows the account's own answer at the pinned block. */
export function entriesTable(caption: string, entries: readonly DerivedEntry[], states?: ReadonlyMap<string, 0 | 1 | 2 | null>, readError?: string | null): HTMLElement {
  const stateCell = (a: string): Child => {
    if (!states) return readError ? badge('warn', 'could not be read now (the node did not serve recent state; details below)') : 'not looked up yet';
    const s = states.get(a.toLowerCase());
    return s === 1 ? badge('info', 'Active in the account') : s === 2 ? badge('warn', 'Retired') : s === 0 ? badge('unknown', 'Not authorized') : badge('unknown', 'Could not be read');
  };
  const tbl = h('div', { class: 'tablewrap' }, h('table', { class: 'cards' }, h('caption', null, caption),
    h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Path'), h('th', { scope: 'col' }, 'Address'), h('th', { scope: 'col' }, 'In this account'))),
    h('tbody', null, ...entries.map((e) => h('tr', null, h('td', { 'data-label': 'Path' }, e.path || '(single key)'), h('td', { 'data-label': 'Address', class: 'mono addr' }, e.address), h('td', { 'data-label': 'In this account' }, stateCell(e.address)))))));
  return readError ? h('div', null, tbl, h('details', { class: 'card' }, h('summary', null, 'Technical details of the failed read'), h('p', { class: 'mono' }, readError))) : tbl;
}
export const warnBox = (...c: Child[]): HTMLElement => notice('warn', ...c);
export { button };
