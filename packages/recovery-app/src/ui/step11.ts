// Step 11: submit. Ordinary workflow: review -> sign -> SUBMIT -> verify. The exact, independently verified signed operation is sent either to a bundler (the endpoint the user types: separate from the chain node)
// or directly (a separate gas key sends EntryPoint.handleOps). Outcomes are kept apart and shown as such: accepted, rejected, uncertain, pending, included. Acceptance is never execution. Nothing here needs the
// original signing authority: a saved signed operation can be resumed in a new page (the "resume" panel), and an identical retransmission never touches the authority.
import type { Readiness, Risk } from '@bunker/recovery-core/submit';
import { badge, button, details, field, h, input, notice, p, replace, textarea } from '../dom.ts';
import { explainError } from '../errors.ts';
import { resolveEndpoint } from '../chain.ts';
import { notify, state } from '../state.ts';
import { BUNDLER_STATE_WORDS, DIRECT_STATE_WORDS, STALE_WORDS } from '../words.ts';
import { S, adoptLedgerText, broadcast, checkStatus, replaceFees, retransmit, resumeFromText, selectedSubject, sendBundler, suggestedBundler, syncSubjects, prepare } from '../submission.ts';
import type { Subject } from '../submission.ts';
import { createDirectPanel } from './direct.ts';
import { riskDetails, riskWarning } from './risk.ts';
import { liveRegion, runAction } from './common.ts';
import { downloadOuter, savePanel } from './save.ts';
import { POLL_INTERVALS_S, StatusPoller } from '../polling.ts';
import { adv, at, fold } from './mode.ts';
import { EXT_WALLET } from '../ext-wallet.ts';
import { operationState } from '../opstate.ts';
import { createWalletPanel } from './wallet-submit.ts';
import { EXTERNAL_WALLET_DISCLOSURE_TEXT } from '../submission.ts';

const fee = (v: bigint | undefined): string => (v === undefined ? '?' : `${v} wei`);

/** the plain-language report of a Readiness (also used by resume): what is valid, what is stale and why, what needs a fresh confirmation */
export function renderReadiness(r: Readiness, onConfirm?: (confirmations: { address: string; statement: string }[]) => void): HTMLElement {
  const head = r.state === 'ready' ? notice('info', badge('info', 'Valid and ready'), ' The signature is genuine for the stated authority over the recomputed hash, the binding equals the checked account, and the chain, the implementation and the session agree NOW. Acceptance by a bundler is not execution.')
    : r.state === 'needs-confirmation' ? notice('warn', badge('warn', 'Needs your fresh confirmation'), ' The signature is valid, but a replacement or addition has recorded exposure evidence. Nothing is sent until you confirm that specific risk below. An assertion inside a file that the risk was accepted before is never trusted.')
    : r.state === 'stale-but-valid' ? notice('warn', badge('warn', 'Stale but valid'), ' The signature is genuine, but the chain or the session has moved on, so the operation cannot be submitted now. Nothing is lost: the signature stays recorded as exposure of its signer.')
    : notice('fail', badge('fail', 'Invalid'), ' The operation cannot be used: either the file does not verify, or the chain identity, EntryPoint or implementation could not be established. Nothing is submitted.');
  const body: HTMLElement = h('div', { class: 'card readiness', 'data-state': r.state, ...(r.op ? { 'data-userophash': r.op.userOpHash } : {}) },
    head,
    fold('What was checked about this signed operation', h('dl', { class: 'facts' }, h('dt', null, 'Signature valid'), h('dd', { 'data-q': 'signatureValid' }, r.signatureValid ? 'yes' : 'no'),
      h('dt', null, 'Exposure of the signer recorded'), h('dd', null, r.exposureRecorded ? 'yes (a valid signature is ALWAYS recorded, also when the operation is stale)' : 'no signature that recovers over this operation'),
      r.op ? h('dt', null, r.signatureValid ? 'Signed by' : 'Claimed signing authority (no valid signature)') : null, r.op ? h('dd', { class: 'mono addr' }, r.op.authenticator) : null, r.op ? h('dt', null, 'userOpHash') : null, r.op ? h('dd', { class: 'mono addr' }, r.op.userOpHash) : null)),
    r.failures.length ? h('ul', { class: 'stale-reasons' }, ...r.failures.map((f) => h('li', { 'data-code': f.code }, h('strong', null, `${f.code}: `), STALE_WORDS[f.code] ?? '', ` ${f.detail}`))) : null,
    r.risks.length ? h('div', null, h('h4', null, 'Authorities this operation would authorize that may already be exposed'), ...r.risks.map((k) => renderRisk(k, r.state === 'needs-confirmation'))) : null,
    r.state === 'needs-confirmation' && onConfirm ? h('div', { class: 'actions' }, button('I confirm these specific risks: check again', () => {
      const boxes = [...body.querySelectorAll<HTMLInputElement>('.risk-confirm:checked')]; const got = boxes.map((b) => ({ address: b.dataset.address!, statement: b.dataset.statement! }));
      if (got.length !== r.risks.length) { const msg = notice('warn', 'Tick the confirmation of every listed risk first.'); body.append(msg); setTimeout(() => msg.remove(), 6000); return; } onConfirm(got);
    }, 'primary')) : null,
    p(h('em', null, r.note)),
    r.chain && r.chain.checks.length ? details('The checks that were run', h('ul', null, ...r.chain.checks.map((c) => h('li', null, c.ok ? badge('info', 'ok') : badge('fail', 'FAILED'), ` ${c.id}: ${c.detail}`)))) : null);
  return body;
}
let riskSeq = 0;
/** one risk in presentation form (R4b): short plain main warning; full address, detailed evidence and the exact binding in an expandable section; the confirmation is bound to the unchanged binding */
export function renderRisk(k: Risk, confirm: boolean): HTMLElement {
  const cb = h('input', { type: 'checkbox', class: 'risk-confirm', id: `risk-${k.address.slice(2, 10).toLowerCase()}-${++riskSeq}`, 'data-address': k.address, 'data-statement': k.statement });
  return h('div', { class: 'risk card', 'data-address': k.address }, riskWarning(k.presentation), riskDetails(k.presentation, { binding: true }),
    confirm ? h('div', { class: 'field' }, h('label', { for: (cb as HTMLInputElement).id }, cb, ' I understand this risk and still choose to authorize this address (this confirmation is bound to the exact evidence in the section above).')) : null);
}

const opStateLine = (): HTMLElement => { const o = operationState(); return h('p', { class: 'opstate', id: 'op-state-11', 'data-phase': o.phase }, h('strong', null, 'Status: '), o.label, '. ', h('span', { class: 'hint' }, o.detail)); };

export function createStep11(ctx: { goto(n: number): void }): { el: HTMLElement; refresh(): void; leave(): void } {
  const top = h('div', { class: 'live', id: 'submit-top' }), pick = h('div', { class: 'live' }), ready = h('div', { class: 'live', id: 'readiness-box' }), method = h('div', { class: 'live', id: 'submit-method-box' }), result = h('div', { class: 'live', id: 'submit-result' }), statusBox = h('div', { class: 'live', id: 'status-box' }), out = liveRegion();
  const resumeOut = liveRegion(), resumeView = h('div', { class: 'live' }), nextBox = h('div', { class: 'live', id: 'next-box' });
  const bundlerUrl = input({ placeholder: suggestedBundler() || 'https://... (your bundler)', inputmode: 'url' }); bundlerUrl.addEventListener('input', () => { S.bundlerUrl = bundlerUrl.value; destNote(); });
  const bDest = h('p', { class: 'hint', id: 'bundler-dest' });
  const destNote = () => { let d = '(none yet)'; try { const t = S.bundlerUrl.trim() || suggestedBundler(); if (t) d = resolveEndpoint(t); } catch { d = '(not a valid address yet)'; } replace(bDest, `The signed operation, which carries the real signature, would be sent to exactly this address (including its path): ${d}. This is separate from the chain node of step 1.`); };

  const direct = createDirectPanel({ pfx: 's11-', target: () => { const s = selectedSubject(); return s ? { operation: s.artifact.operation, key: s.userOpHash, ledger: s.ledger } : null; }, changed: () => render() });

  const wallet = createWalletPanel({ target: () => { const s = selectedSubject(); if (!s) return null; const { signature: _sig, ...unsigned } = s.artifact.operation; return { operation: unsigned, key: s.userOpHash }; }, subject: () => selectedSubject(), changed: () => render(), pfx: 's11-' });
  const resultOf = (s: Subject): HTMLElement => {
    const items: HTMLElement[] = [];
    for (const e of s.bundlerLog) { const w = BUNDLER_STATE_WORDS[e.result.state]!; items.push(h('div', { class: 'card submit-event', 'data-kind': 'bundler', 'data-state': e.result.state },
      p(badge(w.tone, w.label), ` to ${e.destination}`), p(w.text), p(h('small', null, e.result.detail)), e.result.rpcCode !== undefined ? p(h('small', null, `bundler error code ${e.result.rpcCode}`)) : null,
      e.result.failures?.length ? h('ul', null, ...e.result.failures.map((f) => h('li', null, `${f.code}: ${f.detail}`))) : null)); }
    for (const e of s.directLog) { const w = DIRECT_STATE_WORDS[e.result.state]!; items.push(h('div', { class: 'card submit-event', 'data-kind': 'direct', 'data-state': e.result.state },
      p(badge(w.tone, `${e.action}: ${w.label}`), ` to ${e.destination}`), p(w.text), p(h('small', null, e.result.detail)),
      e.result.txHash ? h('dl', { class: 'facts' }, h('dt', null, 'Outer transaction'), h('dd', { class: 'mono addr' }, e.result.txHash), h('dt', null, 'Nonce / gas / fees'), h('dd', null, `${e.result.nonce ?? '?'} / ${e.result.gas ?? '?'} / max ${fee(e.result.maxFeePerGas)}, tip ${fee(e.result.maxPriorityFeePerGas)}`)) : null,
      e.result.failures?.length ? h('ul', null, ...e.result.failures.map((f) => h('li', null, `${f.code}: ${f.detail}`))) : null,
      e.result.feasibility && !e.result.feasibility.ready ? h('ul', null, ...e.result.feasibility.problems.map((x) => h('li', null, x))) : null)); }
    return h('div', null, ...(items.length ? items : [p('Nothing has been sent yet.')]));
  };
  const statusOf = (s: Subject): HTMLElement | null => {
    const st = s.status; if (!st) return null;
    const inc = st.inclusion.found ? notice('info', badge('info', 'Included'), ` The EntryPoint event for this operation was found in transaction ${st.inclusion.transactionHash} at block ${st.inclusion.blockNumber}. Inclusion is not the whole story: "Verify the result" (step 12) reads the outer receipt, the execution outcome and the key states.`)
      : notice('warn', badge('warn', 'Not included yet'), ` No UserOperationEvent for this operation was found on the chain${st.inclusion.note ? ` (${st.inclusion.note})` : ''}.`);
    const b = st.bundler; const bl = !b ? null : b.state === 'pending' ? p(badge('warn', 'Pending'), ` The bundler knows the operation and reports no inclusion yet. ${b.detail}`) : b.state === 'included-reported' ? p(badge('info', 'Bundler reports inclusion'), ` transaction ${b.transactionHash} (a hint, verified against the chain above).`) : p(badge('unknown', b.state === 'unknown' ? 'Unknown to the bundler' : 'Bundler unavailable'), ` ${b.detail}`);
    const o = st.outer ? p(badge(st.outer.state.startsWith('mined-success') ? 'info' : 'warn', `Outer transaction: ${st.outer.state}`), ` ${st.outer.detail}`) : null;
    return h('div', { class: 'card status', 'data-included': String(st.inclusion.found) }, h('h4', null, `Status read at ${st.at}`), inc, bl, o);
  };

  const feeIn = (id: string, key: 'outerTip' | 'replaceMaxFee' | 'replaceTip'): HTMLInputElement => { const i = input({ inputmode: 'numeric', value: S[key] }); i.id = id; i.addEventListener('input', () => { S[key] = i.value; }); return i; };
  /** the operation of the selection is checked automatically ONCE (reads only); afterwards the user presses the check button */
  const attempted = new Set<string>();
  const autoPrepare = (s: Subject): void => { const k = s.userOpHash.toLowerCase(); if (s.readiness !== null || attempted.has(k) || !state.verified) return; attempted.add(k); void prepare(s).catch(() => undefined).finally(() => render()); };
  const render = () => {
    syncSubjects(); const s = selectedSubject();
    const v = state.verified;
    replace(top, !v ? notice('warn', `Check the account first (${at(1, 'stage 1')}): a signed operation is verified against the chain identity you checked. This is also the first step to RESUME a saved signed operation.`) : null);
    const all = [...S.subjects.values()];
    const sel = h('select', { id: 'subject-select' }, ...all.map((x) => h('option', { value: x.userOpHash.toLowerCase(), ...(s && x.userOpHash === s.userOpHash ? { selected: true } : {}) }, `${x.userOpHash.slice(0, 14)}... (${x.source})`)));
    sel.addEventListener('change', () => { S.selected = (sel as HTMLSelectElement).value; render(); });
    replace(pick, all.length ? (() => { const w = field('subject-select', 'Signed operation to submit', sel).wrap; if (all.length < 2) adv(w); return w; })() : notice('info', `There is no signed operation in this page. Sign one (${at(10, 'previous section')}), or resume a saved one from the start page.`));
    if (!s) { replace(ready); replace(method); replace(result); replace(statusBox); replace(nextBox); return; }
    const urgent = s.bundlerLog.some((e) => e.result.state === 'uncertain') || s.directLog.some((e) => e.result.state === 'unknown');
    replace(top, !v ? notice('warn', `Check the account first (${at(1, 'stage 1')}).`) : null, opStateLine(), savePanel(all, { urgent, heading: urgent ? 'The submission is UNCERTAIN: save the signed operation now. ' : 'Save the signed operation. ' }));
    const r = s.readiness;
    const canSend = !!s.ready && r?.state === 'ready';
    const chk = button('Check the operation against the chain now', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Verifying the signature, the binding, the chain and the session...', async () => { await prepare(s); render(); replace(out); }, explainError), canSend ? '' : 'primary'); chk.id = 'prepare-op';
    replace(ready, h('div', { class: 'actions' }, chk), r ? renderReadiness(r, (confirmations) => { void runAction(chk, out, 'Checking again with your confirmation...', async () => { await prepare(s, confirmations); render(); replace(out); }, explainError); }) : p('Not checked yet.'));
    // ---- method ----
    const mk = (id: string, value: 'bundler' | 'direct' | 'wallet', label: string, disabled = false) => { const rd = h('input', { type: 'radio', name: 'submit-method-11', id, value, ...(disabled ? { disabled: true } : {}) }); (rd as HTMLInputElement).checked = S.method === value; rd.addEventListener('change', () => { S.method = value; render(); }); return h('label', { for: id, class: 'inline' }, rd, ` ${label} `); };
    const sendB = button('Send to the bundler', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Re-checking, then sending the signed operation to the bundler...', async () => { await sendBundler(s, S.bundlerUrl.trim() || suggestedBundler()); render(); replace(out); }, explainError), 'primary'); sendB.id = 'send-bundler'; sendB.disabled = !canSend;
    const sendAgain = button('Send the IDENTICAL operation again', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Re-checking, then sending the identical operation again (no signer is involved)...', async () => { await sendBundler(s, S.bundlerUrl.trim() || suggestedBundler()); render(); replace(out); }, explainError)); sendAgain.id = 'send-bundler-again'; sendAgain.disabled = !canSend || s.bundlerLog.length === 0;
    const dest = h('div', null, h('p', { class: 'hint' }, 'A bundler is an ERC-4337 service you choose. Its endpoint is separate from your chain node. With the local server it is /bundler (needs --bundler and --allow-submit). Opened from a file, the bundler must allow CORS. Sending the same operation to ANOTHER bundler is the same action with another address.'),
      field('bundler-url', 'Bundler endpoint', bundlerUrl).wrap, bDest, h('div', { class: 'actions' }, sendB, sendAgain));
    const sendD = button('Broadcast the outer transaction', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Re-checking, signing the outer transaction with the submission key, holding its bytes, then broadcasting...', async () => { await broadcast(s); render(); replace(out); }, explainError), 'primary'); sendD.id = 'send-direct'; sendD.disabled = !canSend || !S.signer || !!s.ledger.newestOuter();
    const reD = button('Retransmit the IDENTICAL outer transaction', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Re-sending the stored bytes (no key is used)...', async () => { await retransmit(s); render(); replace(out); }, explainError)); reD.id = 'retransmit-direct'; reD.disabled = !canSend || !s.ledger.newestOuter();
    const repD = button('Replace with higher fees (same nonce, same operation)', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Signing a fee replacement with the submission key (no recovery signature is involved)...', async () => { await replaceFees(s); render(); replace(out); }, explainError)); repD.id = 'replace-fees'; repD.disabled = !canSend || !S.signer || !s.ledger.newestOuter();
    const outerFile = h('input', { type: 'file', accept: '.json,application/json', id: 'outer-file' }), outerOut = liveRegion();
    const impOuter = button('Import a saved outer transaction file', (e) => runAction(e.currentTarget as HTMLButtonElement, outerOut, 'Verifying the saved bytes...', async () => {
      const f = (outerFile as HTMLInputElement).files?.[0]; if (!f) throw new Error('choose the file'); if (f.size > 64 * 1024) throw new Error('that file is too large'); const text = await f.text(); (outerFile as HTMLInputElement).value = '';
      const r2 = await adoptLedgerText(s, text); replace(outerOut, notice(r2.adopted ? 'info' : 'warn', `${r2.adopted} outer transaction(s) verified and adopted; ${r2.refused.length} refused${r2.refused.length ? `: ${r2.refused.map((x) => x.reason).join('; ')}` : ''}.`)); render();
    }, explainError)); impOuter.id = 'import-outer';
    const outers = s.ledger.outer;
    const directBody = h('div', null, direct.el,
      h('div', { class: 'actions' }, sendD, reD, repD, outers.length ? button('Download the outer transaction (exact bytes)', () => downloadOuter(s)) : null),
      outers.length ? h('div', { class: 'card', id: 'outer-held' }, h('h4', null, 'Held in this page before and after broadcast'), h('ul', null, ...outers.map((t) => h('li', null, h('span', { class: 'mono addr' }, t.txHash), ` nonce ${t.nonce}, max fee ${fee(t.maxFeePerGas)}, tip ${fee(t.maxPriorityFeePerGas)}; broadcast ${t.broadcast.length ? t.broadcast.map((b) => b.outcome).join(', ') : 'not yet'}`))),
        p('A nonce is never released by a node answer: only the chain consuming it, an identical retransmission or an explicit same-nonce replacement move on. A fee replacement keeps sender, chain, nonce, destination, value and the exact operation, so no new signature of your recovery authority is needed.')) : null,
      details('Advanced: outer transaction fees (wei)', p('Empty fields mean automatic. The tip of the first broadcast can be chosen; a replacement needs BOTH fields (or neither: the minimum 12.5% bump is used). The replacement keeps the sender, nonce, destination and the exact operation: it never needs a new signature of your recovery authority.'),
        field('outer-tip', 'Tip of the first broadcast', feeIn('outer-tip', 'outerTip')).wrap, field('replace-maxfee', 'Replacement: max fee per gas', feeIn('replace-maxfee', 'replaceMaxFee')).wrap, field('replace-tip', 'Replacement: tip', feeIn('replace-tip', 'replaceTip')).wrap),
      details('Import a saved outer transaction file (after a page reload)', p('After a reload the submission key and the held bytes are gone. Import the saved file (its transactions are verified: sender recovered, handleOps of exactly this operation) and import the submission key again to retransmit or replace.'), field('outer-file', 'File', outerFile).wrap, h('div', { class: 'actions' }, impOuter), outerOut));
    replace(method, h('h3', null, 'Where to send it'), h('p', null, mk('m11-bundler', 'bundler', 'Use a bundler'), mk('m11-wallet', 'wallet', 'Pay with my existing wallet', !EXT_WALLET.available), mk('m11-direct', 'direct', 'Create or import a gas-paying key')),
      EXT_WALLET.available ? h('p', { class: 'hint', id: 'm11-wallet-caveat' }, h('strong', null, 'About paying with your existing wallet: '), EXTERNAL_WALLET_DISCLOSURE_TEXT) : h('p', { class: 'hint', id: 'm11-wallet-note' }, `Pay with my existing wallet: ${EXT_WALLET.unavailableReason}`),
      S.method === 'direct' ? directBody : S.method === 'wallet' ? wallet.el : dest, h('p', { class: 'hint' }, 'You may switch at any time: the same signed operation is reused and no signer is asked again.'));
    if (S.method === 'direct') direct.refresh(); else if (S.method === 'wallet') wallet.refresh(); else { bundlerUrl.value = S.bundlerUrl; destNote(); }
    replace(result, h('h3', null, 'What happened'), resultOf(s));
    renderStatus(s); replace(nextBox, nextAction(s));
    autoPrepare(s);
  };
  /** one plain sentence: what to do now (R4b: the bundler path should never leave the user guessing) */
  const nextAction = (s: Subject): HTMLElement => {
    const r = s.readiness; const last = s.bundlerLog[s.bundlerLog.length - 1]; let t: string;
    if (!r) t = 'Next: wait a moment for the automatic check of the operation (or press "Check the operation against the chain now").';
    else if (r.state === 'invalid') t = 'This file cannot be used (see the reasons below). Nothing can be sent.';
    else if (r.state === 'stale-but-valid') t = 'This operation can no longer be submitted. Open "Verify the result" (step 12) to see whether it already took effect; otherwise build a new plan.';
    else if (r.state === 'needs-confirmation') t = 'Next: read the warning about the exposed address below. Confirm it, or go back to step 8 and choose another fresh address (preferable).';
    else if (s.status?.inclusion.found) t = 'Next: press "Next: verify the result" (step 12). Inclusion is not the whole story: the page checks the receipt, the execution and the key states itself.';
    else if (S.method === 'wallet') {
      const lw = s.extLog[s.extLog.length - 1]; const rc = s.extRecon;
      if (rc?.state === 'included') t = 'Next: press "Next: verify the result". The page checks the receipt, the execution and the key states itself.';
      else if (!lw) t = 'Next: check the wallet, review the exact request, then press "Send with my wallet".';
      else if (lw.result.state === 'ambiguous') t = 'Still waiting: the outcome is not known. Press "Keep waiting" or "Check what happened"; do not assume that nothing was sent.';
      else if (lw.result.state === 'submitted') t = 'Next: wait for the chain: press "Check what happened". When it says included, verify the result.';
      else if (lw.result.state === 'rejected-by-wallet') t = 'Your wallet reports that you rejected the request, but the signature was already handed to it and may have been forwarded. Press "Check what happened"; then you can send again or use a bundler or a gas-paying key. No new signature is needed.';
      else t = 'Nothing was requested from the wallet. You can review and send again, or use a bundler or a gas-paying key; no new signature is needed.';
    } else if (S.method === 'bundler') {
      if (!last) t = (S.bundlerUrl.trim() || suggestedBundler()) ? 'Next: press "Send to the bundler".' : 'Next: type your bundler\'s address (the field below), then press "Send to the bundler".';
      else if (last.result.state === 'uncertain') t = 'Next: save the signed operation (above), then press "Send the IDENTICAL operation again". No signature is needed again.';
      else if (last.result.state === 'accepted') t = 'Next: wait a few seconds and press "Check the status" (or switch on the optional refresh). When it shows "Included", verify the result.';
      else t = 'The bundler did not accept it (see "What happened"). You can send the identical operation to another bundler, or submit it directly.';
    } else t = s.ledger.newestOuter() ? 'Next: press "Check the status"; when it shows "Included", verify the result. Retransmit the identical transaction or replace its fees only if it stays pending.' : 'Next: set up and fund the submission key (feasibility check above), then press "Broadcast the outer transaction".';
    return notice('info', h('strong', { id: 'next-action' }, t));
  };
  // ---- the status box and the OPTIONAL read-only refresh (R4b). The refresh only calls `checkStatus` (bundler status queries and chain reads); it never signs, sends, retransmits, replaces fees or plans a continuation.
  const bundlerForStatus = (): string | null => (S.method === 'bundler' ? (S.bundlerUrl.trim() || suggestedBundler() || null) : null);
  const terminalOf = (st: NonNullable<Subject['status']>): string | null => (st.inclusion.found ? 'included (verify the result in step 12)' : st.outer?.state === 'mined-success' || st.outer?.state === 'mined-reverted' ? `the outer transaction was mined (${st.outer.state})` : st.outer?.state === 'nonce-consumed-by-other' ? 'the outer transaction nonce was used by another transaction (the operation may be stale or replaced: nothing is done automatically)' : null);
  const poller = new StatusPoller(async () => {
    const s = selectedSubject(); if (!s) return { terminal: 'no signed operation is selected', summary: 'no operation' };
    const st = await checkStatus(s, bundlerForStatus()); return { terminal: terminalOf(st), summary: `read at ${st.at}: ${st.inclusion.found ? 'included' : 'not included yet'}${st.bundler ? `; bundler ${st.bundler.state}` : ''}${st.outer ? `; outer ${st.outer.state}` : ''}` };
  }, () => { const s = selectedSubject(); if (s) renderStatus(s); });
  let pollInterval: number = POLL_INTERVALS_S[1];
  const renderStatus = (s: Subject): void => {
    const stBtn = button('Check the status', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Asking the bundler and reading the chain...', async () => { await checkStatus(s, bundlerForStatus()); render(); replace(out); }, explainError)); stBtn.id = 'check-status';
    const tog = h('input', { type: 'checkbox', id: 'poll-toggle' }); (tog as HTMLInputElement).checked = poller.running;
    const sel = h('select', { id: 'poll-interval' }, ...POLL_INTERVALS_S.map((n) => h('option', { value: String(n) }, `every ${n} seconds`))); (sel as HTMLSelectElement).value = String(pollInterval);
    sel.addEventListener('change', () => { pollInterval = Number((sel as HTMLSelectElement).value); if (poller.running) poller.start(pollInterval * 1000); });
    tog.addEventListener('change', () => { if ((tog as HTMLInputElement).checked) poller.start(pollInterval * 1000); else poller.stop('you switched it off'); });
    const line = h('p', { class: 'hint', id: 'poll-state', 'data-running': String(poller.running), 'data-reads': String(poller.readCount) }, poller.running ? `Refreshing ${pollInterval === 0 ? '' : `every ${pollInterval} seconds `}(read-only). ${poller.lastSummary}` : poller.stoppedBecause ? `Stopped: ${poller.stoppedBecause}. ${poller.lastSummary}` : 'Off.');
    replace(statusBox, h('div', { class: 'actions' }, stBtn, button('Next: verify the result', () => ctx.goto(11), 'primary')),
      adv(h('div', { class: 'field' }, h('label', { for: 'poll-toggle' }, tog, ' Refresh this status automatically (optional, read-only)'), h('label', { for: 'poll-interval' }, ' Interval: '), sel)),
      adv(p('The refresh only reads (the bundler\'s status and the chain). It never signs, sends, sends again, replaces fees or plans anything, whatever the status becomes. It stops when the operation is included or the outer transaction is mined, when you switch it off, when you leave this step, and after repeated failures.')), adv(line), statusOf(s));
  };

  // ---- resume from a downloaded signed operation: no signer, no original authority ----
  const rFile = h('input', { type: 'file', accept: '.json,application/json', id: 'resume-file' }), rText = textarea(4);
  const resumeBtn = button('Verify and resume', (e) => runAction(e.currentTarget as HTMLButtonElement, resumeOut, 'Verifying the signature, the binding and the chain...', async () => {
    const f = (rFile as HTMLInputElement).files?.[0]; if (f && f.size > 256 * 1024) throw new Error('that file is larger than 256 KiB'); const t = (f ? await f.text() : rText.value).trim(); rText.value = ''; (rFile as HTMLInputElement).value = '';
    if (t === '') throw new Error('choose the file or paste its text');
    const r = await resumeFromText(t, f ? f.name.slice(0, 60) : 'pasted text'); notify(); attempted.add(r.subject?.userOpHash.toLowerCase() ?? '');
    // a usable operation is reported in the check box below (one place, no duplicate card); an unusable file is explained here
    replace(resumeView, r.subject ? null : renderReadiness(r.readiness));
    replace(resumeOut, r.subject ? notice('info', `Resumed: the operation ${r.subject.userOpHash.slice(0, 14)}... is selected above and checked below (${r.readiness.state}).`) : notice('warn', 'The file did not give a usable operation for this account. See the reasons below; any valid signature in it was still recorded as exposure.')); render();
  }, explainError), 'primary'); resumeBtn.id = 'resume-go';
  const resumePanel = details('Resume from a saved signed operation (no signing authority needed)', p('Use this after an interruption or in a new page: check the account first (steps 1 and 2), then import the saved file. The tool verifies the signature, the binding, the current nonce, the implementation and the key states. A signature that is genuine but whose operation can no longer be submitted is shown as STALE (with the reason), not as invalid. The original signing authority is never asked.'),
    field('resume-file', 'Signed operation file', rFile).wrap, details('or paste its text', field('resume-text', 'File text', rText).wrap), h('div', { class: 'actions' }, resumeBtn), resumeOut, resumeView);
  resumePanel.open = true;
  const el = h('div', null,
    adv(p('Send the signed operation, then check what happened. The exact operation you reviewed and signed is the only thing sent. Nothing in this step asks your recovery authority for anything.')),
    top, pick, nextBox, adv(resumePanel), h('h3', null, 'Check before sending'), ready, method, out, result, h('h3', null, 'Status'), statusBox);
  return { el, refresh() { if (S.bundlerUrl === '') S.bundlerUrl = suggestedBundler(); render(); }, leave() { poller.stop('you left this step'); } };
}
