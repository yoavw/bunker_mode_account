// Step 7: choose the AUTHENTICATING authority. Always the user's explicit choice: nothing is preselected and the tool never falls back to another authority. Each candidate is shown
// with its on-chain state, whether the user's access method holds it and what is recorded about its exposure. The scenario questions only inform the review text.
import { badge, button, field, h, notice, p, replace } from '../dom.ts';
import type { Child } from '../dom.ts';
import { lc, P, exposureOf } from '../plan-state.ts';
import type { AuthChoice, Scenario } from '../plan-state.ts';
import { state } from '../state.ts';
import { notify } from '../state.ts';
import { liveRegion } from './common.ts';
import { adv, at, gOnly } from './mode.ts';

const QUESTIONS: { key: keyof Scenario; label: string; options: [string, string][] }[] = [
  { key: 'priorExposure', label: 'Has this authority signed something before (so its public key may be known)?', options: [['yes', 'Yes'], ['no', 'No'], ['unknown', 'I do not know']] },
  { key: 'keyCompromise', label: 'Do you suspect its private key was stolen or copied?', options: [['yes', 'Yes'], ['no', 'No'], ['unknown', 'I do not know']] },
  { key: 'seedCompromise', label: 'Do you suspect the recovery phrase / seed it derives from was exposed?', options: [['yes', 'Yes'], ['no', 'No'], ['unknown', 'I do not know']] },
  { key: 'presentControl', label: 'Do you control it right now (device in hand, key available)?', options: [['yes', 'Yes'], ['no', 'No']] },
  { key: 'independentAccess', label: 'Do you have access to another authority on a separate device or seed?', options: [['yes', 'Yes'], ['no', 'No'], ['unknown', 'I do not know']] },
];

export function createStep7(ctx: { goto(n: number): void }): { el: HTMLElement; refresh(): void } {
  const list = h('div', { class: 'live' }), summary = liveRegion(), offlineBox = h('div');
  const choose = (c: AuthChoice | null) => { P.draft.authenticator = c; P.draft.retirements.delete(c ? lc(c.address) : ''); notify(); render(); };
  const row = (c: AuthChoice, st: 0 | 1 | 2 | null | undefined, held: string, disabled: string | null): HTMLElement => {
    const id = `auth-${lc(c.address).slice(2, 10)}-${c.kind}`;
    const r = h('input', { type: 'radio', name: 'auth', id, value: `${c.accessId ?? 'offline'}|${c.address}`, ...(disabled ? { disabled: true } : {}), ...(P.draft.authenticator && lc(P.draft.authenticator.address) === lc(c.address) && P.draft.authenticator.accessId === c.accessId ? { checked: true } : {}) });
    r.addEventListener('change', () => choose(c));
    const ex = exposureOf(c.address);
    const card = h('div', { class: 'card cand' }, h('label', { for: id }, r, ' ', h('span', { class: 'mono addr' }, c.address)),
      h('ul', null, h('li', null, 'Reached through: ', held, c.path ? ` (${c.path})` : ''), h('li', null, 'State in the account: ', st === 1 ? badge('info', 'Active') : st === 2 ? badge('warn', 'Retired: cannot sign') : st === 0 ? badge('unknown', 'Not authorized: cannot sign') : badge('unknown', 'not in the discovery list')),
        h('li', null, ex && ex.level ? h('span', null, badge('warn', ex.level === 'exposed' ? 'Exposure recorded' : 'Possible exposure recorded'), ` ${ex.statement}`) : 'No exposure recorded in this session or imported files. That does not mean it was never exposed.'),
        disabled ? h('li', null, h('strong', null, `Cannot be used: ${disabled}`)) : null));
    return disabled ? adv(card) : card;     // guided: only the keys that CAN sign are listed (the others are counted below)
  };
  const render = () => {
    const d = state.discovery;
    if (!d || !state.verified) { replace(list, notice('warn', `Check the account and discover its authorities first (${at(4, 'stage 1')}).`)); return; }
    const states = new Map(d.authorities.map((a) => [lc(a.address), a.state] as const));
    const rows: Child[] = [];
    for (const r of state.access) for (const e of r.entries) {
      const st = states.get(lc(e.address)); const c: AuthChoice = { address: e.address, kind: r.kind, accessId: r.id, ...(e.path ? { path: e.path } : {}), label: r.label };
      rows.push(row(c, st, r.label, st === 1 ? null : st === undefined ? 'the discovery did not list this address as an authority of the account' : st === 2 ? 'it was retired' : 'the account never authorized it'));
    }
    const active = d.authorities.filter((a) => a.state === 1);
    const sel = h('select', { id: 'offline-address' }, h('option', { value: '' }, '(choose the active authority held offline)'), ...active.map((a) => h('option', { value: a.address }, a.address)));
    const off = h('input', { type: 'radio', name: 'auth', id: 'auth-offline', value: 'offline', ...(P.draft.authenticator?.kind === 'offline' ? { checked: true } : {}) });
    off.addEventListener('change', () => { if (!(sel as HTMLSelectElement).value) { (sel as HTMLSelectElement).focus(); } else choose({ address: (sel as HTMLSelectElement).value as AuthChoice['address'], kind: 'offline', label: 'Offline signer' }); });
    sel.addEventListener('change', () => { if ((off as HTMLInputElement).checked && (sel as HTMLSelectElement).value) choose({ address: (sel as HTMLSelectElement).value as AuthChoice['address'], kind: 'offline', label: 'Offline signer' }); });
    if (P.draft.authenticator?.kind === 'offline') (sel as HTMLSelectElement).value = P.draft.authenticator.address;
    const unusable = rows.filter((x) => (x as HTMLElement).classList?.contains('adv-only')).length, usable = rows.length - unusable;
    replace(list,
      rows.length ? h('div', null, ...rows) : p(`No access method reaches an authority yet. Add one (${at(3, 'above')}), or choose an offline signer below.`),
      unusable ? gOnly(h('p', { class: 'hint', id: 'unusable-count' }, `${usable === 0 ? 'None' : `${unusable} other`} of the addresses you read ${usable === 0 ? 'is' : 'are'} not active in this account, so ${usable === 0 ? 'it' : 'they'} cannot sign and ${usable === 0 ? 'is' : 'are'} not listed. Look at another key number, or use another way to access a key.`)) : null,
      h('div', { class: 'card cand' }, h('label', { for: 'auth-offline' }, off, ' ', h('strong', null, 'An offline signer')), p('The tool exports an unsigned package; you sign it elsewhere (an air-gapped device, another program) and bring the signature back. Choose which ACTIVE authority will sign.'),
        field('offline-address', 'Active authority held offline', sel).wrap));
    const a = P.draft.authenticator;
    replace(summary, a ? notice('info', h('strong', null, 'You chose: '), h('span', { class: 'mono addr' }, a.address), ` (${a.label}). The mandatory rotation of the plan retires this authority.`) : p('No authority chosen yet. The tool never chooses one for you.'));
  };
  const q = adv(h('div', { class: 'card' }, h('h3', null, 'About your situation (optional)'), p('These answers only change the text of the review. They never change the plan and are not used to choose anything.'),
    ...QUESTIONS.map((x) => { const sel = h('select', { id: `q-${x.key}` }, h('option', { value: '' }, '(not answered)'), ...x.options.map(([v, l]) => h('option', { value: v }, l))); sel.addEventListener('change', () => { P.draft.scenario[x.key] = (sel as HTMLSelectElement).value; }); (sel as HTMLSelectElement).value = P.draft.scenario[x.key]; return field(`q-${x.key}`, x.label, sel).wrap; })));
  const el = h('div', null,
    adv(p('Choose which authority will authenticate the recovery operation. Only an ACTIVE authority can. The tool never selects one automatically and never falls back to another one, including an "emergency" authority.')),
    gOnly(h('h3', null, 'Which key will sign?')), gOnly(p('Choose one of your active keys. It signs the recovery operation and is retired by it. Nothing is chosen for you.')),
    notice('warn', 'Signing exposes the public key of the authority you choose, and the plan retires it. Do not assume that an authority with the emergency role has never signed, and do not assume that every address in a connected wallet is suitable.'),
    h('div', { class: 'radios', role: 'radiogroup', 'aria-label': 'Authenticating authority' }, list), offlineBox, summary, q,
    h('div', { class: 'actions' }, button('Continue: choose the replacement', () => ctx.goto(7), 'primary')));
  return { el, refresh: render };
}
export type { Scenario };
