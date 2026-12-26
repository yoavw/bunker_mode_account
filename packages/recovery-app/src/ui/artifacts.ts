// Importing saved artifacts for VERIFICATION (step 10b, also on the start page): an operation artifact (bunker-recovery-operation/1) or a session file (bunker-recovery-session/1).
// For an operation the three questions are shown SEPARATELY and never conflated: is the signature valid, was exposure recorded, may it be submitted now. A stale or ineligible
// but valid signature still records exposure. Nothing here sends anything.
import { inspectOperationArtifact, parseOperationArtifact } from '@bunker/recovery-core/artifact';
import type { ImportResult } from '@bunker/recovery-core/artifact';
import { badge, button, details, field, h, notice, p, replace, textarea } from '../dom.ts';
import { explainError } from '../errors.ts';
import { importOperationText, importSessionText, P, sessionRef } from '../plan-state.ts';
import { notify } from '../state.ts';
import { ELIGIBILITY_WORDS, EVIDENCE_WORDS } from '../words.ts';
import { liveRegion } from './common.ts';

export function renderImportResult(source: string, r: ImportResult): HTMLElement {
  if (r.status === 'unparseable') return notice('fail', h('strong', null, `${source}: not a valid operation file. `), r.parseError?.message ?? '', h('p', null, r.note));
  const a = r.artifact!;
  return h('div', { class: 'card import-result', 'data-source': source },
    h('h4', null, source), h('p', null, 'Account ', h('span', { class: 'mono addr' }, a.binding.account), `, chain ${a.binding.chainId}; signing authority ${a.plan.authenticator}; ${a.plan.additions.length} addition(s), ${a.plan.retirements.length} retirement(s).`),
    r.foreign ? notice('warn', h('strong', null, 'Foreign evidence. '), `This file is bound to a different chain or account (${r.bindingMismatches.join(', ')}). It is kept only as evidence: never applied to this account, never discarded, never lowering anything.`) : null,
    h('dl', { class: 'facts' },
      h('dt', null, 'Signature valid'), h('dd', { 'data-q': 'signatureValid' }, r.signatureValid ? badge('info', 'Yes') : badge('warn', 'No'), ` ${r.signatureValid ? 'It was made by the stated signing authority over the recomputed hash.' : (r.reasons.find((x) => x.code === 'unsigned' || x.code === 'signature-invalid')?.detail ?? 'no valid signature')}`),
      h('dt', null, 'Exposure recorded'), h('dd', { 'data-q': 'exposureRecorded' }, r.exposureRecorded ? h('span', null, badge('warn', 'Yes'), ` The public key of ${r.exposure.map((e) => e.address).join(', ')} is recorded as exposed (also if the operation is stale or ineligible).`) : badge('info', 'No signature that recovers over this operation')),
      h('dt', null, 'Kind of signature evidence'), h('dd', { 'data-q': 'evidenceClass' }, ...(r.evidence.length ? r.evidence.flatMap((e) => [h('p', { 'data-evidence': e.class }, badge(e.class === 'verified-authentication' ? 'warn' : 'unknown', EVIDENCE_WORDS[e.class]!.label), ` ${e.address}: ${EVIDENCE_WORDS[e.class]!.text}`)]) : [h('p', { 'data-evidence': r.evidenceClass }, badge('unknown', EVIDENCE_WORDS[r.evidenceClass]!.label), ` ${EVIDENCE_WORDS[r.evidenceClass]!.text}`)])),
      h('dt', null, 'May be submitted now'), h('dd', { 'data-q': 'submissionEligibility' }, badge(r.submissionEligibility === 'eligible' ? 'info' : 'warn', r.submissionEligibility), ` ${ELIGIBILITY_WORDS[r.submissionEligibility] ?? ''}`)),
    r.reasons.length ? h('ul', null, ...r.reasons.map((x) => h('li', null, `${x.code}: ${x.detail}`))) : null,
    p(h('em', null, r.note)),
    notice('info', 'Importing never submits anything. To submit a saved signed operation, check the account and use "Resume a saved recovery operation" on the start page; it needs no signing authority.'));
}

/** the panel for reading saved files. `onDone` runs afterwards (to refresh other views) */
export function createImportPanel(idPrefix: string, onDone: () => void = () => undefined): { el: HTMLElement; refresh(): void } {
  const file = h('input', { type: 'file', accept: '.json,application/json', id: `${idPrefix}-file`, multiple: true }), text = textarea(4), out = liveRegion(), list = h('div', { class: 'live' });
  const showList = () => replace(list, ...P.imports.map((v) => renderImportResult(v.source, v.result)),
    ...P.pendingOps.map((x) => notice('warn', h('strong', null, `${x.source}: held in memory. `), 'No account has been checked yet; the file is verified against the chain and its signature recorded as exposure as soon as you check an account (steps 1 and 2).')));
  const one = async (name: string, t: string) => {
    let kind: string | undefined;
    try { kind = (JSON.parse(t) as { format?: string }).format; } catch { /* reported below */ }
    if (kind === 'bunker-recovery-session/1') {
      const r = importSessionText(t, name);
      replace(out, notice('info', `${name}: session file read. ${r.applied ? 'It matches this account and chain; its plans were merged and its retirement statements are CLAIMS only.' : `Not applied to this account (${r.mismatches.join('; ')}); kept as foreign evidence. Any exposure it records still counts.`}`)); return;
    }
    let offline = null;
    try { const a = parseOperationArtifact(t); offline = await inspectOperationArtifact(a); } catch { /* the importer reports it */ }
    const v = await importOperationText(t, name);
    if (v === null && offline) replace(out, notice('warn', h('strong', null, `${name}: checked offline only. `), `Signature valid: ${offline.signature.valid ? 'yes' : 'no'}. Hashes consistent: ${offline.hashMatches && offline.planHashMatches ? 'yes' : 'NO'}. No account was checked yet, so the file is held in memory and will be verified against the chain, and any exposure recorded, once you check the account.`));
    else if (v === null) replace(out, notice('fail', `${name}: not a valid operation or session file.`));
    else replace(out);
  };
  const go = button('Verify and import', async () => {
    replace(out, p('Reading...'));
    try {
      const files = [...(file.files ?? [])];
      if (files.length === 0 && text.value.trim() === '') { replace(out, notice('warn', 'Choose a file or paste its text first.')); return; }
      for (const f of files) { if (f.size > 256 * 1024) { replace(out, notice('warn', `${f.name} is larger than 256 KiB.`)); continue; } await one(f.name, await f.text()); }
      if (text.value.trim() !== '') { await one('pasted text', text.value); text.value = ''; }
      file.value = ''; sessionRef(); showList(); notify(); onDone();
    } catch (e) { const x = explainError(e); replace(out, notice('fail', x.title, ' ', x.detail)); }
  }, 'primary');
  const el = h('div', null, p('Import a file you saved earlier: a signed or unsigned operation, or a session file. The file is verified, never trusted: the signature is checked cryptographically, a signature always records exposure for its signer, and a file for another chain or account is kept only as evidence.'),
    field(`${idPrefix}-file`, 'File(s)', file).wrap, details('or paste the text', field(`${idPrefix}-text`, 'File text', text).wrap), h('div', { class: 'actions' }, go), out, list);
  return { el, refresh: showList };
}
