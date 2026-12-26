// R5b: the concise effects summary that LEADS the review (stage "Review and recover"): what this operation will change, in plain words, from the plan the planner built and the independent verification
// verified. It is a presentation of the SAME plan object (no second computation of anything security-relevant); the full facts, hashes, calldata, gas and implementation checks stay one click away.
import type { Plan } from '@bunker/recovery-core/plan';
import { details, h, notice } from '../dom.ts';
import type { Child } from '../dom.ts';
import { chainLabel, ethAmount } from '../format.ts';
import { EQUAL_AUTHORITY_PLAIN } from '../words.ts';

const addr = (a: string): HTMLElement => h('span', { class: 'mono addr' }, a);
const list = (xs: readonly string[], none: string): Child => (xs.length ? h('ul', { class: 'plain' }, ...xs.map((x) => h('li', null, addr(x)))) : none);
const how = (m: { method: string; path?: string; device?: string }): string =>
  m.method === 'pasted' ? 'an address you pasted' : m.method === 'generated' ? 'a key generated here (its saved backup was verified)' : `an address derived on your ${m.device === 'ledger' ? 'Ledger' : m.device === 'trezor' ? 'Trezor' : 'hardware wallet'}${m.path ? ` (${m.path})` : ''}`;

export function renderEffects(plan: Plan, signerLabel: string | undefined): HTMLElement {
  const lc = (s: string) => s.toLowerCase();
  const enabled = new Set([plan.replacement.address, ...plan.additions.map((a) => a.address)].map(lc));
  const staysActive = plan.lockout.activeAfter.filter((a) => !enabled.has(lc(a)));
  const f = plan.funding;
  const payer = f.fromAccountBalance > 0n ? 'The account itself pays, from its EntryPoint deposit and its own balance. The signing key needs no ETH.' : 'The account itself pays, from its EntryPoint deposit. The signing key needs no ETH.';
  return h('section', { class: 'card effects', id: 'effects' }, h('h3', null, 'What this operation does'),
    h('dl', { class: 'facts' },
      h('dt', null, 'Account being recovered'), h('dd', { 'data-fact': 'account' }, addr(plan.binding.account)),
      h('dt', null, 'Network'), h('dd', { 'data-fact': 'network' }, chainLabel(plan.binding.chainId)),
      h('dt', null, 'To be signed by'), h('dd', { 'data-fact': 'signer' }, addr(plan.authenticator.address), signerLabel ? ` (${signerLabel})` : '', h('p', { class: 'hint' }, 'The key you will sign with. This operation retires it, and signing makes its public key known.')),
      h('dt', null, 'New key enabled'), h('dd', { 'data-fact': 'replacement' }, addr(plan.replacement.address), h('p', { class: 'hint' }, `From ${how(plan.replacement)}.`)),
      h('dt', null, 'Other keys enabled'), h('dd', { 'data-fact': 'additions' }, list(plan.additions.map((a) => a.address), 'none')),
      h('dt', null, 'Retired automatically'), h('dd', { 'data-fact': 'retired-auto' }, addr(plan.authenticator.address), h('p', { class: 'hint' }, 'The signing key.')),
      h('dt', null, 'Retired at your choice'), h('dd', { 'data-fact': 'retired-chosen' }, list(plan.retirements, 'none')),
      h('dt', null, 'Known keys that stay active'), h('dd', { 'data-fact': 'stay-active' }, list(staysActive, 'none among the keys the tool found'),
        staysActive.length ? h('p', { class: 'hint' }, 'These keys keep full power over the account. If you believe one is compromised, retire it too.') : null),
      h('dt', null, 'Maximum fee'), h('dd', { 'data-fact': 'max-fee' }, ethAmount(plan.fees.maxAuthorizedFee), h('p', { class: 'hint' }, payer, ' This is the most your signature lets the operation charge. If you submit with your own wallet or a gas key, that outer transaction is paid by that account in a separate fee, chosen and shown by the wallet or key, which may differ.'))),
    notice('unknown', h('strong', null, 'All active keys are equal. '), EQUAL_AUTHORITY_PLAIN),
    details('What is not covered', h('ul', null, h('li', null, 'Keys the tool never discovered cannot be ruled out, so this operation does not by itself make the account secure.'), h('li', null, 'Retiring a key does not undo an earlier exposure of that key elsewhere.'))));
}
