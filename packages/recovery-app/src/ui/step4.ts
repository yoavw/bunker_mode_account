// Step 4: discover authorities (network). Discovery is NEVER presented as complete without conditions.
import { crossOutcome } from '@bunker/recovery-core';
import type { DiscoveryResult } from '@bunker/recovery-core';
import { badge, details, field, h, input, notice, p, replace } from '../dom.ts';
import type { Tone } from '../dom.ts';
import { parseOptionalBlock, plural, stateWord } from '../format.ts';
import { runDiscovery } from '../discover.ts';
import { labelsFor } from '../discover.ts';
import { canonicalityWords, completenessWords } from '../explain.ts';
import { notify, state } from '../state.ts';
import { button, liveRegion, runAction } from './common.ts';
import { adv } from './mode.ts';

const crossBox = (d: DiscoveryResult, o: 'disagreement' | 'unavailable'): HTMLElement => (o === 'disagreement'
  ? notice('fail', h('strong', null, 'DISAGREEMENT: the second node gave different answers. '), 'The discovery is unresolved and no plan can be built from it. This cannot be acknowledged away: fix the endpoints and discover again.', h('ul', null, ...d.crossCheck.disagreements.map((x) => h('li', null, `${x.detail}`))))
  : notice('warn', h('strong', null, 'UNAVAILABLE: the second node could not complete the cross-check. '), 'The discovery is unresolved. The independent cross-check was NOT completed. You may continue with the first node alone only by an explicit acknowledgement before the plan is built.', h('ul', null, ...d.crossCheck.secondaryFailures.slice(0, 5).map((x) => h('li', null, `${x.method}: ${x.message}`)))));
export function renderDiscovery(d: DiscoveryResult): HTMLElement {
  const active = d.authorities.filter((a) => a.state === 1).length, retired = d.authorities.filter((a) => a.state === 2).length, unread = d.authorities.filter((a) => a.state === null);
  // R4b: what the NODE failed to answer (actionable) is shown apart from what any log scan can never prove (inherent, always the same): the latter is a collapsed explanation, not a warning
  const rpcProblems: string[] = [...d.failedRanges.map((r) => `log range ${r.from} to ${r.to} could not be read (${r.error})`),
    ...(unread.length ? [`the account's key states could not be read for ${unread.length} address(es): ${unread[0]!.stateError ?? 'no answer'}`] : []),
    ...(d.implementation.classification === 'unreadable' ? [`the account's implementation could not be read: ${d.implementation.reasons.join('; ')}`] : []),
    ...d.crossCheck.secondaryFailures.map((f) => `the second node failed (${f.method}): ${f.message}`)];
  const findings = d.incompleteReasons.filter((r) => !/could not be fetched|keys\(\) could not be read|could not be re-read|second endpoint/.test(r));
  const headline = rpcProblems.length ? notice('fail', h('strong', null, 'The node did not answer everything. '), 'This is a problem with the node or the connection, not a finding about the account. Try again, or use another node.', h('ul', { id: 'rpc-problems' }, ...rpcProblems.map((x) => h('li', null, x))))
    : notice('info', h('strong', { id: 'discovery-success' }, `Account verified: ${plural(active, 'active key', 'active keys')} found${retired ? `, ${retired} retired` : ''}.`), ' The limits of any check like this are explained below; open them when you want to.');
  const findingsBox = findings.length ? notice('warn', h('strong', null, 'Look at these findings: '), h('ul', null, ...findings.map((x) => h('li', null, x)))) : null;
  const limits = details('What this check can and cannot tell you (limitations)',
    notice(d.completeness === 'incomplete' ? 'warn' : 'info', h('strong', null, d.completeness === 'incomplete' ? 'Discovery is INCOMPLETE' : 'Discovery is CONDITIONAL, not complete'), h('p', null, completenessWords(d)), h('p', null, d.statement), h('p', null, h('strong', null, 'Unknown authorities may still exist: '), 'always. No result of this page can show that none exist.')));
  const canon = notice(d.canonicality === 'verified-at-time' ? 'info' : d.canonicality === 'reorged' ? 'fail' : 'warn', h('strong', null, d.canonicality === 'verified-at-time' ? 'Block re-checked (not final). ' : d.canonicality === 'reorged' ? 'The block read was REPLACED. Not usable for decisions. ' : 'The block read could not be re-checked (unresolved). '), canonicalityWords(d), h('span', { class: 'hint' }, ` First node: ${d.canonicalityDetail.primary}${d.canonicalityDetail.secondary ? `; second node: ${d.canonicalityDetail.secondary}` : ''}.`));
  const gaps = d.observedGaps; const nGaps = gaps.failedRanges.length + gaps.uncoveredRanges.length + gaps.rpcDisagreements.length;
  const tbl = h('div', { class: 'tablewrap' }, h('table', { class: 'cards' }, h('caption', null, `Authorities examined at block ${d.pinnedBlock.number}`),
    h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Address'), h('th', { scope: 'col' }, 'State in the account'), h('th', { scope: 'col' }, 'Seen in history'), h('th', { scope: 'col' }, 'Labels'))),
    h('tbody', null, ...d.authorities.map((a) => {
      const l = labelsFor(a.address, state);
      return h('tr', null,
        h('td', { 'data-label': 'Address', class: 'mono addr' }, a.address),
        h('td', { 'data-label': 'State' }, badge(a.state === 1 ? 'info' : a.state === 2 ? 'warn' : 'unknown', stateWord(a.state)), a.contradiction ? h('p', { class: 'warnline' }, `Contradiction: ${a.contradiction}`) : null),
        h('td', { 'data-label': 'History' }, a.inLogs ? [a.authorizedAtBlock !== undefined ? `authorized at block ${a.authorizedAtBlock}` : null, a.retiredAtBlock !== undefined ? `retired at block ${a.retiredAtBlock}` : null].filter(Boolean).join('; ') : `not in the logs; examined because of: ${a.sources.join(', ')}`),
        h('td', { 'data-label': 'Labels' }, l.paths.length ? `from your device: ${l.paths.join(', ')}` : '', l.claimed.length ? h('span', { class: 'hint' }, ` claimed by a file (unverified): ${l.claimed.join(', ')}`) : null, l.paths.length === 0 && l.claimed.length === 0 ? 'none' : null));
    }))));
  const ev = d.implementationChangeEvidence;
  const tech = h('dl', { class: 'facts' },
      h('dt', null, 'Read at'), h('dd', null, `block ${d.pinnedBlock.number} (${d.pinnedBlock.requested}), hash `, h('span', { class: 'mono addr' }, d.pinnedBlock.hash), d.canonicality === 'reorged' ? badge('fail', 'this block was replaced by a reorganization') : d.canonicality === 'unresolved' ? badge('warn', 'not re-checked: unresolved') : badge('info', 're-checked, not final')),
      h('dt', null, 'History starts at'), h('dd', null, `block ${d.creation.block} (${d.creation.source === 'factory-log' ? 'found through the factory\'s creation log' : d.creation.source === 'user' ? 'a block you supplied: earlier events are not covered' : 'not established: assumed from the start of the chain'})`),
      h('dt', null, 'Log ranges read'), h('dd', null, d.coveredRanges.length ? d.coveredRanges.map((r) => `${r.from} to ${r.to}`).join('; ') : 'none'),
      h('dt', null, 'Log ranges that FAILED'), h('dd', null, d.failedRanges.length ? d.failedRanges.map((r) => `${r.from} to ${r.to} (${r.error})`).join('; ') : 'none'),
      h('dt', null, 'Unknown authorities possible'), h('dd', null, 'Always (a log scan cannot rule them out)'),
      h('dt', null, 'Observed gaps'), h('dd', null, nGaps === 0 ? 'none observed (this does not mean there are none)' : `${gaps.failedRanges.length} failed range(s), ${gaps.uncoveredRanges.length} uncovered range(s), ${gaps.rpcDisagreements.length} disagreement(s) between nodes: ${[...gaps.uncoveredRanges.map((r) => `uncovered ${r.from} to ${r.to}`), ...gaps.rpcDisagreements.map((x) => x.detail)].slice(0, 6).join('; ')}`),
      h('dt', null, 'Code changes in the history'), h('dd', null, ev.upgradeEvidence ? 'EVIDENCE that the account\'s code changed (see the reasons below)' : ev.initialEventSeen ? 'only the initial implementation was seen' : 'no initial implementation event was seen'),
      h('dt', null, 'Requests made to your node'), h('dd', null, String(d.requests)));
  return h('div', null, headline, findingsBox, d.canonicality === 'verified-at-time' ? null : canon, limits, h('h3', null, `${plural(d.authorities.length, 'address', 'addresses')} examined`), tbl,
    (() => { const o = crossOutcome(d); return o === 'disagreement' || o === 'unavailable' ? crossBox(d, o) : null; })(),
    details('Technical details (blocks, log ranges, requests; nothing you need to manage)', d.canonicality === 'verified-at-time' ? canon : null, tech,
    d.incompleteReasons.length ? h('div', null, h('h3', null, 'Why this is not complete'), h('ul', null, ...d.incompleteReasons.map((r) => h('li', null, r)))) : null,
    p(crossOutcome(d) === 'not-configured' ? 'No second node: log completeness was not cross-checked.' : `Second node: ${crossOutcome(d)}.`),
    details('Conditions this result depends on (also when no gap was observed)', h('ul', null, ...d.conditions.map((a) => h('li', null, a.text))))));
}

export function createStep4(ctx: { goto(n: number): void }): { el: HTMLElement; refresh(): void; show(d: DiscoveryResult): void } {
  const out = liveRegion(), fromBlock = input({ inputmode: 'numeric', placeholder: 'automatic' }), chunk = input({ inputmode: 'numeric', placeholder: 'whole range at once' });
  const prereq = h('div', { class: 'live' });
  const btn = button('Discover authorities (reads from your node)', async (e) => {
    const v = state.verified; if (!v) { replace(out, notice('warn', 'Find the account first.')); return; }
    await runAction(e.currentTarget as HTMLButtonElement, out, 'Reading the account\'s history. Large histories can take a while...', async () => {
      const fb = parseOptionalBlock(fromBlock.value), ch = parseOptionalBlock(chunk.value);
      const d = await runDiscovery(v, state, { ...(fb !== undefined ? { fromBlock: fb } : {}), ...(ch !== undefined ? { chunk: ch } : {}) });
      state.discovery = d; notify(); replace(out, renderDiscovery(d));
    });
  }, 'primary');
  const el = h('div', null, adv(p('Reads the account\'s key events and then asks the account itself, at ONE block, about every address ever mentioned plus every address you provided. The contract keeps no list of its authorities, so this is always only as complete as the node\'s history.')), prereq,
    adv(details('Advanced options (history search range)', field('d-from', 'Start searching the history at block (optional)', fromBlock, 'Only decides where the search for past key events (authorize/retire/upgrade logs) begins; overrides the creation block found through the factory. It does not choose the block the current key states are read at: those are always read at a fresh block.').wrap, field('d-chunk', 'Largest log range your node allows (optional)', chunk, 'Some nodes limit eth_getLogs ranges; if a range fails the tool halves it automatically.').wrap)),
    adv(h('div', { class: 'actions' }, btn)), out);
  return { el, show: (d) => replace(out, renderDiscovery(d)), refresh() { replace(prereq, state.verified ? null : notice('warn', 'Find the account first.')); if (state.discovery) replace(out, renderDiscovery(state.discovery)); } };
}
