// Step 5: what the result means for the user. Offline (works on the data already read). No green marks; no claim of exclusive control or of safety.
import { currentAccounts } from '@bunker/recovery-core';
import { badge, button, details, h, notice, p, replace } from '../dom.ts';
import { checkClaims } from '../evidence.ts';
import { evidenceNow, importSessionText } from '../plan-state.ts';
import { explainError } from '../errors.ts';
import { buildSecurityView } from '../explain.ts';
import type { AuthorityRow, SecurityView } from '../explain.ts';
import { state } from '../state.ts';
import { liveRegion } from './common.ts';
import { adv } from './mode.ts';

const rowTable = (caption: string, rows: AuthorityRow[], showHeld: boolean): HTMLElement => h('div', { class: 'tablewrap' }, h('table', { class: 'cards' }, h('caption', null, caption),
  h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Address'), h('th', { scope: 'col' }, 'What the account says'), showHeld ? h('th', { scope: 'col' }, 'Can you reach it?') : null)),
  h('tbody', null, ...rows.map((r) => h('tr', null,
    h('td', { 'data-label': 'Address', class: 'mono addr' }, r.address),
    h('td', { 'data-label': 'What the account says' }, badge(r.state === 1 ? 'info' : r.state === 2 ? 'warn' : 'unknown', r.headline), h('p', null, r.detail), r.contradiction ? h('p', { class: 'warnline' }, `Contradiction: ${r.contradiction}`) : null,
      r.exposure && r.exposure.level ? h('p', { class: 'warnline', 'data-exposure': r.exposure.level }, badge('warn', r.exposure.level === 'exposed' ? 'Exposure recorded' : 'Possible exposure recorded'), ` ${r.exposure.statement}`) : null,
      r.claimedRetiredBy ? h('p', { class: 'hint' }, `A file CLAIMS this key was retired (not verified, not used): ${r.claimedRetiredBy.join('; ')}`) : null),
    showHeld ? h('td', { 'data-label': 'Can you reach it?' }, r.heldBy.length ? h('span', null, badge('info', 'Reachable'), ` with: ${r.heldBy.join(', ')}`, r.derivedPaths.length ? ` (${r.derivedPaths.join(', ')})` : '') : badge('unknown', 'Nothing you provided reaches it')) : null)))));

export function renderSecurity(view: SecurityView): HTMLElement {
  return h('div', null,
    adv(notice(view.completenessWords.startsWith('INCOMPLETE') ? 'fail' : 'warn', h('strong', null, 'Discovery status: '), view.completenessWords)),
    h('h3', null, 'Summary'), p(view.headline),
    h('ul', null, h('li', null, `${view.counts.active} active`), h('li', null, `${view.counts.retired} retired`), h('li', null, `${view.counts.examinedNeverAuthorized} address(es) you asked about that the account has never authorized`), view.counts.unreadable ? h('li', null, `${view.counts.unreadable} address(es) whose state could not be read`) : null),
    view.active.length ? rowTable('Active authorities', view.active, true) : notice('warn', 'No active authority was found. Either the history is incomplete or the account has none left.'),
    view.notControllable.length ? notice('warn', h('strong', null, `${view.notControllable.length} active authorit${view.notControllable.length === 1 ? 'y' : 'ies'} cannot be reached with what you provided. `), 'Whoever holds those keys can act for the account. You cannot know whether they are safe.') : null,
    view.retired.length ? details(`Retired authorities (${view.retired.length})`, rowTable('Retired authorities', view.retired, true)) : null,
    view.other.length ? details(`Other addresses examined (${view.other.length})`, rowTable('Other addresses', view.other, true)) : null,
    view.artifacts ? h('div', null, h('h3', null, 'Imported session files'), h('ul', null, ...view.artifacts.outcomes.map((o) => h('li', null, o.applied ? `${o.source}: matches this account and chain identity; its plans were merged, its retirement statements are CLAIMS only.` : `${o.source}: bound to a different chain identity (${o.mismatches.join(', ')}); kept as foreign evidence, not applied. Any exposure it records still counts.`)), h('li', null, `${view.artifacts.claims} retirement claim(s) are unverified (see "Check claims" below).`), h('li', null, `${view.artifacts.foreignPlans} foreign plan(s) and ${view.artifacts.foreignClaims} foreign claim(s) are kept as evidence.`))) : null,
    adv(h('div', null, h('h3', null, 'What is unknown'), h('ul', null, ...view.unknowns.map((u) => h('li', null, u))),
    h('h3', null, 'Limits you must keep in mind'), ...view.limitations.map((l) => notice('warn', l)))));
}

export function createStep5(): { el: HTMLElement; refresh(): Promise<void> } {
  const out = liveRegion();
  const refresh = async () => {
    const d = state.discovery, v = state.verified;
    if (!d || !v) { replace(out, notice('warn', 'Find the account and its keys first: this page explains the result.')); return; }
    const held = new Map<string, string[]>();
    for (const r of state.access) if (r.kind === 'eip1193' && r.provider) { try { for (const a of await currentAccounts(r.provider)) held.set(a.toLowerCase(), [...(held.get(a.toLowerCase()) ?? []), r.label]); } catch { /* wallet gone: it holds nothing */ } }
    replace(out, renderSecurity(buildSecurityView(d, state.access, v, held, evidenceNow())));
  };
  // optional session files: strictly parsed, in memory only, never authoritative
  const sessOut = liveRegion(), file = h('input', { type: 'file', accept: '.json,application/json', id: 'session-file' });
  const importBtn = button('Import session file', async () => {
    try {
      const f = file.files?.[0]; if (!f) { replace(sessOut, notice('warn', 'Choose a session file first.')); return; }
      if (f.size > 256 * 1024) { replace(sessOut, notice('warn', 'The file is larger than 256 KiB.')); return; }
      importSessionText(await f.text(), f.name); file.value = ''; await refresh();
      replace(sessOut, notice('info', 'Session file read. Nothing in it is trusted: retirement statements are claims, and a file for another account or chain is kept as foreign evidence.'));
    } catch (e) { const x = explainError(e); replace(sessOut, notice('fail', x.title, ' ', x.detail)); }
  });
  const claimsBtn = button('Check claims against the chain', async () => {
    try {
      replace(sessOut, p('Re-reading the claimed retirements at the pinned block...'));
      const r = await checkClaims(); await refresh();
      replace(sessOut, notice('info', `Chain agrees (now observed): ${r.promoted.length}. Chain contradicts: ${r.contradicted.length}. Could not be read: ${r.unreadable.length}. Claims are never dropped.`, r.contradicted.length ? h('ul', null, ...r.contradicted.map((c) => h('li', null, `${c.address}: claimed retired by "${c.source}" but the chain says it is ${'state' in c && c.state === 1 ? 'ACTIVE' : 'not authorized'}.`))) : null));
    } catch (e) { const x = explainError(e); replace(sessOut, notice('fail', x.title, ' ', x.detail)); }
  });
  const sessionBox = details('Optional: import a session file from an earlier check (never trusted)', p('A session file records plans and exposure of earlier recovery attempts. Importing one can only ADD to what is known about exposure; its statements that a key was retired are treated as claims until the chain confirms them. Files for another account or chain are kept as foreign evidence.'), h('div', { class: 'field' }, h('label', { for: 'session-file' }, 'Session file'), file), h('div', { class: 'actions' }, importBtn, claimsBtn), sessOut);
  return { el: h('div', null, adv(p('Plain-language reading of what was found. It uses only data already on this page.')), out, adv(sessionBox)), refresh };
}
