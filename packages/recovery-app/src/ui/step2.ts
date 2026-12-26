// Step 2: verification summary. Shown plainly: what each result means and what it does NOT mean.
import type { Check } from '@bunker/recovery-core';
import { badge, details, h, notice, p, replace } from '../dom.ts';
import type { Tone } from '../dom.ts';
import { chainLabel } from '../format.ts';
import { notify, state } from '../state.ts';
import type { VerifiedAccount } from '../state.ts';
import { CHECK_TEXT, checkTitle, runVerification } from '../verify.ts';
import type { VerifyInput } from '../verify.ts';
import { liveRegion } from './common.ts';
import { adv } from './mode.ts';

const TONE: Record<Check['status'], Tone> = { pass: 'pass', fail: 'fail', unverified: 'unknown', error: 'fail' };
const WORD: Record<Check['status'], string> = { pass: 'Passed', fail: 'FAILED', unverified: 'Not checked', error: 'Could not be read' };

export const IMPLEMENTATION_TEXT: Record<string, { tone: Tone; word: string; means: string; notMeans: string }> = {
  'trusted-current': { tone: 'pass', word: 'Known Bunker Mode code', means: 'The account is the standard proxy and its CURRENT code matches a known Bunker Mode build by code hash (not by address), with the expected EntryPoint and its own address inside.', notMeans: 'It says nothing about earlier code in the account\'s history, and nothing about who controls the keys.' },
  untrusted: { tone: 'fail', word: 'Unrecognised code', means: 'The account points to code that is NOT in the built-in list or in a trust list you imported (or it has the wrong EntryPoint inside, or the account itself is not the standard proxy).', notMeans: 'Do not rely on the key states this tool shows: they are only meaningful for the known code. Do not use this account with the tool until the reason is understood.' },
  'not-a-proxy': { tone: 'fail', word: 'No Bunker account here', means: 'At the pinned block there is no account proxy at this address (no code, no implementation recorded, or an unusual slot value).', notMeans: 'The address may be on another chain, not deployed yet, or simply wrong. Check the chain and the address.' },
  unreadable: { tone: 'warn', word: 'Could not be read', means: 'The node did not answer the reads needed to identify the code.', notMeans: 'Nothing was concluded about the account. Try again or use another node.' },
};

function checkRow(c: Check): HTMLElement {
  const t = CHECK_TEXT[c.id];
  return h('li', { class: 'check' }, h('div', { class: 'checkhead' }, h('strong', null, checkTitle(c.id)), ' ', badge(TONE[c.status], WORD[c.status])), h('p', null, c.detail),
    t ? h('details', null, h('summary', null, 'What this means'), h('p', null, h('strong', null, 'Means: '), t.means), h('p', null, h('strong', null, 'Does not mean: '), t.notMeans)) : null);
}

export function renderVerification(v: VerifiedAccount): HTMLElement {
  const verdict = v.verdict === 'consistent' ? notice('info', h('strong', null, 'No problem found in these checks.'), ' This only shows the node\'s answers are consistent with a genuine Bunker Mode account. A dishonest node could fake all of them; a second node makes that harder.')
    : v.verdict === 'problem' ? notice('fail', h('strong', null, 'Something does not match.'), ' Do not rely on this account\'s state until you understand the failed checks below.')
    : notice('warn', h('strong', null, 'The check is incomplete.'), ' Some things could not be checked. See the entries marked "Not checked".');
  const impl = v.implementation; const it = IMPLEMENTATION_TEXT[impl.classification]!;
  const implCard = h('section', { class: 'card', 'aria-labelledby': 'impl-h' }, h('h3', { id: 'impl-h' }, 'The account\'s current code'), h('p', null, badge(it.tone, it.word)),
    h('p', null, h('strong', null, 'Means: '), it.means), h('p', null, h('strong', null, 'Does not mean: '), it.notMeans),
    impl.reasons.length ? h('ul', null, ...impl.reasons.map((r) => h('li', null, r))) : null,
    details('Technical details', h('dl', null,
      h('dt', null, 'Implementation address (ERC-1967 slot)'), h('dd', { class: 'mono addr' }, impl.implementation ?? 'none'),
      h('dt', null, 'Account is the known proxy'), h('dd', null, impl.proxyCodeMatches === null ? 'unknown' : impl.proxyCodeMatches ? 'yes' : 'NO'),
      h('dt', null, 'Code hash with immutable parts zeroed'), h('dd', { class: 'mono addr' }, impl.evaluation?.codeHashMasked ?? 'no match'),
      h('dt', null, 'Matched entry'), h('dd', null, impl.evaluation?.matched ? `${impl.evaluation.matched.source}: ${impl.evaluation.matched.note}` : 'none'))));
  const trusted = h('p', { class: 'hint' }, `Recognised builds: ${v.trust.length} (${v.trust.filter((x) => x.source === 'built-in').length} built in, ${v.trust.filter((x) => x.source === 'imported').length} imported by you).`);
  const cross = v.crossCheck.enabled
    ? (v.crossCheck.disagreements.length ? notice('fail', h('strong', null, 'DISAGREEMENT: the two nodes give different answers. '), 'A conflicting chain observation is never silently overridden and cannot be acknowledged away. Do not rely on this account\'s state: use endpoints you trust, or drop the second one on purpose.', h('ul', null, ...v.crossCheck.disagreements.map((d) => h('li', null, d.detail))))
      : v.crossCheck.secondaryFailures.length ? notice('warn', h('strong', null, `UNAVAILABLE: the second node (${v.secondaryLabel}) did not answer ${v.crossCheck.secondaryFailures.length} read(s). `), 'The independent cross-check was NOT completed. This is different from a disagreement. You can continue with the first node alone only after an explicit acknowledgement before a plan is built; nothing is assumed.', h('ul', null, ...v.crossCheck.secondaryFailures.slice(0, 5).map((f) => h('li', null, `${f.method}: ${f.message}`))))
      : notice('info', `Cross-check with ${v.secondaryLabel}: no differences in the reads that are fixed to a block.`))
    : p('No second node was given, so nothing was cross-checked.');
  return h('div', null,
    h('p', { class: 'hint' }, `Read from ${v.endpointLabel}; the node operator saw the questions. Later steps read the chain again by themselves whenever they need current state: you never have to refresh anything.`),
    details('Technical details (the block these checks were read at)', h('div', { class: 'pinned' }, h('p', null, h('strong', null, 'This group of checks was read at one block: '), `${v.pin.number} (${v.pin.requested}), hash `, h('span', { class: 'mono addr' }, v.pin.hash), '. That block is not kept: every later stage that needs current state takes a fresh one.'))),
    verdict,
    h('h3', null, 'Identity checks'), h('ul', { class: 'checks' }, ...[...v.identity.checks, ...v.localChecks].map(checkRow)),
    implCard, trusted,
    v.descriptorChecks.length ? h('div', null, h('h3', null, 'Claims in your descriptor file'), p('These are claims. Each is compared with the chain; none adds trust.'), h('ul', { class: 'checks' }, ...v.descriptorChecks.map(checkRow))) : null,
    h('h3', null, 'Cross-check'), cross,
    h('dl', { class: 'facts' }, h('dt', null, 'Chain'), h('dd', null, `${chainLabel(v.chainId)} (${v.chainIdSource === 'user' ? 'as you stated' : v.chainIdSource === 'descriptor' ? 'from the descriptor' : v.chainIdSource === 'file' ? 'from the saved operation file' : 'as reported by the node, not independently stated'})`), h('dt', null, 'Account'), h('dd', { class: 'mono addr' }, v.account), h('dt', null, 'EntryPoint'), h('dd', { class: 'mono addr' }, v.entryPoint), h('dt', null, 'Factory'), h('dd', { class: 'mono addr' }, v.factory ?? '(not given)')));
}

export function createStep2(ctx: { collect(): VerifyInput; goto(n: number): void }): { el: HTMLElement; run(): Promise<void>; show(v: VerifiedAccount): void } {
  const result = liveRegion();
  const el = h('div', null, adv(p('Checks that the chain, the EntryPoint, the factory and the account\'s code are what they should be. Needs a network connection to your node.')), result);
  const run = async () => {
    replace(result, h('p', { class: 'working' }, 'Reading from your node...'));
    state.verified = null; state.discovery = null; notify();
    const input = ctx.collect();
    const v = await runVerification(input);
    state.verified = v; notify();
    replace(result, renderVerification(v));
    ctx.goto(1);
  };
  /** R5b: the guided "find my account" ran the same verification: the detailed result is placed here too (Advanced mode shows it unchanged) */
  const show = (v: VerifiedAccount) => replace(result, renderVerification(v));
  replace(result, p('Nothing checked yet.'));
  return { el, run, show };
}
