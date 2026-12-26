// The Trezor consent box (temporary Prompt mode for fully hardened Bunker paths): explains why, the side effects and the restore plan, and resolves only on an explicit click.
import type { ConsentInfo } from '@bunker/recovery-core';
import { button, h, replace } from '../dom.ts';

export function trezorConsent(): { el: HTMLElement; ask(info: ConsentInfo): Promise<boolean> } {
  const el = h('div', { class: 'consent' });
  const ask = (info: ConsentInfo): Promise<boolean> => new Promise((resolve) => {
    const done = (v: boolean) => { replace(el); resolve(v); };
    const allow = button('Allow temporary Prompt mode', () => done(true), 'primary'), deny = button('Cancel: change nothing', () => done(false));
    const hd = h('h4', { tabindex: '-1' }, info.title);
    replace(el, h('section', { class: 'notice warn', role: 'alertdialog' }, hd, h('p', null, h('strong', null, 'Why: ')), h('ul', null, ...info.reasons.map((r) => h('li', null, r))), h('p', null, h('strong', null, 'Side effects: ')), h('ul', null, ...info.sideEffects.map((r) => h('li', null, r))), h('p', null, h('strong', null, 'Restore: '), info.restorePlan), h('div', { class: 'actions' }, allow, deny)));
    hd.focus();
  });
  return { el, ask };
}
