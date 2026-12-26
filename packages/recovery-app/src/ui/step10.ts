// Step 10: sign (preceded by the choice of the submission method: with DIRECT submission the outer-transaction feasibility is checked BEFORE the recovery authority is asked to sign). Signer-specific flows through `signPlan` (src/signing.ts). Outcomes are shown HONESTLY: signed / declined / uncertain. A provider-reported decline (4001) is not proof
// that no signature exists. A retry of the IDENTICAL plan happens only on an explicit click; the tool never retries by itself and never builds a different plan for an uncertain authority.
import { button, details, download, field, h, input, notice, p, replace, textarea } from '../dom.ts';
import { explainError, explainLedger } from '../errors.ts';
import { authorizeLedger, authorizeTrezor, deviceAuthorized } from '../dev-hardware.ts';
import type { TrezorUiHooks } from '../dev-hardware.ts';
import { lockSupport, withAccountLock } from '../locks.ts';
import { bindingOf, exposureOf, lc, P, recordFor, reserveCurrent, sessionRef } from '../plan-state.ts';
import { acknowledgeTrezorBlock, attachExternalSignature, authorizeRetry, exportUnsigned, importSignedText, isResumedPlan, resumeAuthorizationFor, signCurrent, trezorBlock } from '../signing.ts';
import type { SignReport } from '../signing.ts';
import { notify, state } from '../state.ts';
import { ALTERNATIVES_TEXT, CLOSE_PAGE_TEXT, HASH_COMPARISON_TEXT, SIGNING_OUTCOME_WORDS } from '../words.ts';
import { checkerFromReader } from '@bunker/recovery-core/artifact';
import { renderImportResult } from './artifacts.ts';
import { liveRegion, runAction } from './common.ts';
import { trezorConsent } from './consent.ts';
import { createDirectPanel } from './direct.ts';
import { savePanel } from './save.ts';
import { createResumePanel } from './resume.ts';
import { EXTERNAL_WALLET_DISCLOSURE_TEXT, S, extPreflight, feasibility, prepare, syncSubjects } from '../submission.ts';
import { createWalletPanel } from './wallet-submit.ts';
import { riskDetails, riskFromEvidence, riskWarning } from './risk.ts';
import { UI, adv, at, fold, gOnly } from './mode.ts';
import { operationState } from '../opstate.ts';
import { EXT_WALLET } from '../ext-wallet.ts';
import { RESUME } from '../signing.ts';

export function createStep10(ctx: { goto(n: number): void }): { el: HTMLElement; refresh(): void; resume(text: string, source: string): Promise<void> } {
  let lockBoxEl: HTMLElement | null = null;
  const gate = h('div', { class: 'live' }), controls = h('div', { class: 'live' }), outcome = h('div', { class: 'live', id: 'sign-outcome' }), lockBox = h('div', { class: 'live' });
  const consent = trezorConsent(); let ignoreContention = false;
  /** a NEW explicit, informed exposure override (given in this step after the signing gate refused because exposure evidence appeared after the plan was prepared); used by the next signing action only */
  let pendingOverrides: { address: string; reason: string }[] = [];
  const reasonsBox = h('div', { class: 'live', id: 'sign-gate-reasons' }), methodBox = h('div', { class: 'live', id: 'method-box' });
  const direct = createDirectPanel({ target: () => (P.current ? { operation: P.current.plan.operation, key: P.current.plan.planHash } : null), changed: () => updateGating() });
  const walletPre = createWalletPanel({ target: () => (P.current ? { operation: P.current.plan.operation, key: P.current.plan.planHash } : null), changed: () => updateGating(), pfx: 's10-' });
  walletPre.el.firstElementChild?.classList.add('adv-only');   // R6a: the disclosure is stated once, on the picker card above (the panel's own copy is for the engineering view)
  const ui = (): TrezorUiHooks => ({ consent: consent.ask, notify: (m) => replace(outcome, h('p', { class: 'working' }, m)) });

  const showReport = (rep: SignReport) => {
    const r = rep.result; const held = P.current!; const rows: (Node | null)[] = [];
    if (r.status === 'signed') {
      P.signed.set(held.plan.planHash, { artifact: r.signedOperation, signer: r.signer, source: 'signed in this page' }); notify();
      // R6a (guided): the signed operation is verified independently by itself (the same `prepare` the submit step runs) and the page moves on to the submit screen; the save offer and the "nothing sent yet" line live there
      if (UI.guided) { replace(outcome, notice('info', h('strong', { id: 'signed-state' }, 'Signed. '), 'Verifying the signature independently and moving on...')); renderLocks(); void afterSigned(held.plan.planHash); return; }
      rows.push(notice('info', h('strong', { id: 'signed-state' }, 'Signed. '), SIGNING_OUTCOME_WORDS.signed),
        savePanel(syncSubjects(), { urgent: true, heading: 'Save the signed operation now. ' }),
        fold('Signature details', h('dl', { class: 'facts' }, h('dt', null, 'Signed by'), h('dd', { class: 'mono addr', id: 'signed-by' }, r.signer), h('dt', null, 'Over the hash'), h('dd', { class: 'mono addr' }, r.userOpHash),
          h('dt', null, 'Format'), h('dd', null, `account format (v 31/32, low s)${r.normalizedHighS ? '; the signer returned a high-s value which was normalised to the same key' : ''}`), h('dt', null, 'Exposure'), h('dd', null, `${r.signer} is now recorded as EXPOSED in this session: its public key is known from this signature.`))),
        rep.safety ? notice(rep.safety.startsWith('WARNING') ? 'fail' : 'info', rep.safety) : null,
        notice('warn', h('strong', null, 'Nothing has been sent anywhere yet. '), 'Closing this page forgets the signature. Saving is your choice (never automatic, never required) but it is the protection against losing it.'),
        h('div', { class: 'actions' }, button('Next: submit the signed operation', () => ctx.goto(10), 'primary')));
    } else if (r.status === 'declined') {
      rows.push(notice('warn', h('strong', null, r.basis === 'device-cancel' ? 'Declined on the device. ' : 'Declined, as reported by the wallet. '), r.basis === 'device-cancel' ? SIGNING_OUTCOME_WORDS.declinedDevice : SIGNING_OUTCOME_WORDS.declinedProvider), r.definite ? null : notice('warn', 'Provider-reported decline, not proof that no signature exists.'), uncertainTail());
    } else if (r.status === 'uncertain') {
      rows.push(notice('fail', h('strong', null, 'Uncertain outcome. '), SIGNING_OUTCOME_WORDS.uncertain, ` Reason: ${r.reason}`), uncertainTail());
    } else {
      rows.push(notice('fail', h('strong', null, 'Signing was refused before any signature was requested. '), `${r.detail} (${r.stage}: ${r.code})`), r.code === 'retry-not-authorized' ? uncertainTail() : null, r.stage === 'exposure' && r.code === 'address-exposed' ? overrideForm() : null);
    }
    replace(outcome, ...rows);
    renderLocks();
  };
  /** R6a: after a successful signature the signed operation is checked independently (`prepare`: signature, binding, chain, session) and the guided view moves on; a problem is shown by the submit screen with its reasons */
  const afterSigned = async (planHash: string): Promise<void> => {
    const s = syncSubjects().find((x) => x.planHash.toLowerCase() === planHash.toLowerCase()) ?? null;
    if (s) { try { await prepare(s); } catch { /* the submit screen repeats the check and shows the reason */ } }
    notify(); ctx.goto(10);
  };
  const uncertainTail = (): HTMLElement => h('div', null, h('p', null, 'What you can do:'), h('ul', null, ...ALTERNATIVES_TEXT.map((t) => h('li', null, t))),
    h('div', { class: 'actions' }, button('Retry the IDENTICAL plan', (e) => retry(e.currentTarget as HTMLButtonElement)), button(UI.guided ? 'Choose another key to sign with' : 'Choose another authority (step 7)', () => ctx.goto(6))));

  /** the signing gate re-checked the replacement and additions against the CURRENT exposure evidence and refused: a deliberate, informed override for THIS signing action only */
  const overrideForm = (): HTMLElement => {
    const held = P.current!; const addrs = [held.plan.replacement.address, ...held.plan.additions.map((a) => a.address)].filter((a) => exposureOf(a)?.level);
    const reason = input({ placeholder: 'why you still choose to authorize it' }); const boxes = addrs.map((a) => { const cb = h('input', { type: 'checkbox', id: `ov-${lc(a).slice(2, 10)}` }); return { a, cb }; });
    return h('div', { class: 'card', id: 'override-form' }, h('h4', null, 'Exposure evidence appeared after this plan was prepared'),
      p('Evidence was recorded (for example by importing a file) that an authority this plan would authorize has signed or may have signed. The plan was prepared without it, so it is not signed. You can change the plan (' + at(8, 'go back to the previous stage') + '), or give an informed override for this one signing action:'),
      ...boxes.map(({ a, cb }) => { const x = exposureOf(a)!; const risk = riskFromEvidence(a, [...x.onThisAccount, ...x.elsewhere]); return h('div', { class: 'field' }, riskWarning(risk), riskDetails(risk), h('label', { for: (cb as HTMLInputElement).id }, cb, ' I accept the risk for ', h('span', { class: 'mono addr' }, a))); }),
      field('ov-reason', 'Reason (recorded in the plan\'s session)', reason).wrap,
      h('div', { class: 'actions' }, button('Record this override for the next signing action', () => {
        const chosen = boxes.filter(({ cb }) => (cb as HTMLInputElement).checked).map(({ a }) => a); if (chosen.length !== addrs.length || reason.value.trim() === '') { replace(overrideOut, notice('warn', 'Tick every authority and give a reason.')); return; }
        pendingOverrides = chosen.map((address) => ({ address, reason: reason.value.trim().slice(0, 256) })); replace(overrideOut, notice('info', 'Override recorded for the NEXT signing action only. Enter your signing secret again (if it is a key) and press the signing button.'));
      }), ), overrideOut);
  };
  const overrideOut = h('div', { class: 'live' });
  /** the reasons signing is disabled; with DIRECT submission chosen the outer-transaction feasibility must hold BEFORE the authority is exposed */
  const gateReasons = (): string[] => {
    const held = P.current; const reasons: string[] = []; if (!held) return reasons;
    if (!held.verification?.ok) reasons.push(`the independent verification of the plan failed or did not run (${at(9, 'see the review')})`);
    for (const a2 of [held.plan.replacement, ...held.plan.additions]) if (a2.method === 'generated' && !P.backups.isVerified(a2.address)) reasons.push(`the saved backup of the generated authority ${a2.address} is NOT verified yet (${at(8, 'verify the saved backup when you choose the new key')})`);
    if (isResumedPlan(held.plan) && !resumeAuthorizationFor(held.plan)) reasons.push('this operation was resumed from an unsigned file: review it and give the explicit authorization in the resume panel above first');
    if (S.method === 'direct') {
      if (!S.signer) reasons.push('direct submission is chosen but no submission key exists yet: create or import one below (the recovery authority is not asked to sign until direct submission is shown to be feasible)');
      else if (!S.feasibility || S.feasibility.for !== held.plan.planHash) reasons.push('direct submission is chosen and its feasibility has not been checked for this plan: run the feasibility check below (it needs no signature and sends nothing)');
      else if (!S.feasibility.result.ready) reasons.push(`direct submission is NOT feasible: ${S.feasibility.result.problems.join('; ')}`);
      else if (S.signerOrigin === 'generated' && !S.backupVerified && !S.backupSkipped) reasons.push('the generated submission key has no verified backup: save and verify it (or explicitly accept the risk) before it is funded');
    }
    if (S.method === 'wallet') {
      if (!S.ext.provider) reasons.push('"Pay with my existing wallet" is chosen but no wallet is connected: connect it below (the recovery authority is not asked to sign until the wallet account is shown to be usable)');
      else if (!S.ext.report || S.ext.report.for !== held.plan.planHash) reasons.push('"Pay with my existing wallet" is chosen and the wallet has not been checked for this plan: run the check below (it needs no signature and sends nothing)');
      else if (!S.ext.report.result.ready) reasons.push(`the wallet cannot be used yet: ${S.ext.report.result.problems.join('; ')}`);
    }
    return reasons;
  };
  const updateGating = () => {
    const reasons = gateReasons();
    replace(reasonsBox, reasons.length ? notice('fail', h('strong', null, 'Signing is disabled: '), h('ul', null, ...reasons.map((r) => h('li', null, r)))) : null);
    controls.querySelectorAll<HTMLButtonElement>('#sign-button, #export-unsigned').forEach((b) => { b.disabled = reasons.length > 0; });
  };
  const renderMethod = () => {
    const mk = (id: string, value: 'bundler' | 'direct', title: string, text: string) => { const r = h('input', { type: 'radio', name: 'submit-method', id, value }); (r as HTMLInputElement).checked = S.method === value; r.addEventListener('change', () => { S.method = value; renderMethod(); updateGating(); });
      return h('div', { class: 'card' }, h('label', { for: id }, r, ' ', h('strong', null, title)), p(text)); };
    /** R5b: the isolated placeholder for "Pay with my existing wallet" (the external-wallet submission mode): shown disabled until its implementation is wired in (src/ext-wallet.ts) */
    const mkWallet = (): HTMLElement => { const r = h('input', { type: 'radio', name: 'submit-method', id: 'method-wallet', value: 'wallet', ...(EXT_WALLET.available ? {} : { disabled: true }) }); (r as HTMLInputElement).checked = S.method === 'wallet'; r.addEventListener('change', () => { S.method = 'wallet'; renderMethod(); updateGating(); });
      return h('div', { class: 'card', id: 'method-wallet-card' }, h('label', { for: 'method-wallet' }, r, ' ', h('strong', null, 'Pay with my existing wallet')), p(EXT_WALLET.available ? EXT_WALLET.summary : EXT_WALLET.unavailableReason), EXT_WALLET.available ? h('p', { class: 'hint', id: 'method-wallet-caveat' }, EXTERNAL_WALLET_DISCLOSURE_TEXT) : null); };
    replace(methodBox, h('h3', null, UI.guided ? 'How will you submit it?' : 'How will the signed operation be submitted?'), p(UI.guided ? 'A bundler needs nothing now. If your own wallet or a gas-paying key should pay instead, choose it here: it is checked BEFORE you sign. You can change this later; the signed operation is kept.' : 'You can still change this after signing: the signed operation is reused. Choosing now matters for one reason: with direct submission the tool checks that it can actually be sent BEFORE your recovery authority is exposed by signing.'),
      mk('method-bundler', 'bundler', 'Use a bundler (usual)', 'A bundler (an ERC-4337 service you choose when you submit) sends it and pays the gas, repaid from the account\'s deposit or balance. Nothing to prepare now.'),
      mkWallet(),
      mk('method-direct', 'direct', 'Create or import a gas-paying key', 'You fund a separate ordinary account that sends one handleOps transaction. The setup and a feasibility check are done here, before signing.'),
      S.method === 'direct' ? direct.el : S.method === 'wallet' ? walletPre.el : null);
    if (S.method === 'direct') direct.refresh(); else if (S.method === 'wallet') walletPre.refresh();
  };
  let lastCollect: (() => Promise<Parameters<typeof signCurrent>[0]['secrets']>) | null = null;
  const run = async (btn: HTMLButtonElement, collect: () => Promise<Parameters<typeof signCurrent>[0]['secrets']>, extra: { provider?: Parameters<typeof signCurrent>[0]['provider'] } = {}) => {
    const held = P.current, ref = sessionRef(), a = P.draft.authenticator;
    if (!held || !ref || !a || !state.verified) { replace(outcome, notice('warn', 'There is no reviewed plan or authority.')); return; }
    if (S.method === 'direct') {   // the emergency authority is NOT exposed before direct submission is known to be feasible (checked again now, at the moment of signing)
      try { const f = await feasibility(held.plan.operation, held.plan.planHash); updateGating(); if (!f.ready) { replace(outcome, notice('fail', h('strong', null, 'Not signed. '), `Direct submission is not feasible: ${f.problems.join('; ')}. Your recovery authority was NOT asked to sign.`)); return; } }
      catch (e) { const x = explainError(e); replace(outcome, notice('fail', h('strong', null, 'Not signed. '), `${x.title}: ${x.detail}`)); return; }
    }
    if (S.method === 'wallet') {   // the wallet account must be usable NOW, before the authority is exposed by signing
      try { const f = await extPreflight(held.plan.operation, held.plan.planHash); updateGating(); if (!f.ready) { replace(outcome, notice('fail', h('strong', null, 'Not signed. '), `The wallet cannot be used: ${f.problems.join('; ')}. Your recovery authority was NOT asked to sign.`)); return; } }
      catch (e) { const x = explainError(e); replace(outcome, notice('fail', h('strong', null, 'Not signed. '), `${x.title}: ${x.detail}`)); return; }
    }
    const resume = resumeAuthorizationFor(held.plan);
    if (isResumedPlan(held.plan) && !resume) { replace(outcome, notice('fail', h('strong', null, 'Not signed. '), 'The explicit authorization of the resumed operation was not given (resume panel above). Your signer was NOT asked.')); return; }
    if (!resume) { const reserved = reserveCurrent(); if (!reserved.ok) { replace(outcome, notice('fail', reserved.detail)); return; } }
    lastCollect = collect; const overrides = pendingOverrides; pendingOverrides = [];
    await runAction(btn, outcome, 'Verifying the plan again against a fresh block, then asking your signer. Follow the prompts on your device or wallet...', async () => {
      const secrets = await collect();
      const lock = await withAccountLock(held.plan.binding.account, () => signCurrent({ plan: held.plan, ref, choice: a, secrets, ui: ui(), ...(resume ? { resume } : {}), ...(overrides.length ? { exposureOverrides: overrides } : {}), ...(extra.provider ? { provider: extra.provider } : {}) }), ignoreContention);
      if (!lock.ran) { lockBoxEl?.classList.remove('adv-only'); renderLocks(lock.lock); replace(outcome, notice('warn', 'Another page of this tool seems to be signing for this account right now (Web Locks). Close it, or tick the box below to continue anyway.')); return; }
      renderLocks(lock.lock); showReport(lock.value!);
    }, explainError);
  };
  const retry = async (btn: HTMLButtonElement) => {
    const held = P.current, ref = sessionRef(); if (!held || !ref || !lastCollect) { replace(outcome, notice('warn', 'Press the signing button again: this page has no earlier request to retry.')); return; }
    const r = authorizeRetry(ref, held.plan); if (!r.ok) { replace(outcome, notice('warn', `Cannot retry: ${r.reason}`)); return; }
    await run(btn, lastCollect, lastProvider ? { provider: lastProvider } : {});
  };
  let lastProvider: Parameters<typeof signCurrent>[0]['provider'];

  function renderLocks(state2?: string): void {
    replace(lockBox, h('p', { class: 'hint' }, lockSupport() ? `Cross-tab coordination: Web Locks are available in this browser${state2 ? ` (this attempt: ${state2})` : ''}. It only detects another page of this tool in this browser profile; it is never required.` : 'Cross-tab coordination: Web Locks are not available in this browser. Never run two independent recoveries for the same account at the same time.'),
      (() => { const cb = h('input', { type: 'checkbox', id: 'ignore-contention' }); (cb as HTMLInputElement).checked = ignoreContention; cb.addEventListener('change', () => { ignoreContention = (cb as HTMLInputElement).checked; }); return h('div', { class: 'field' }, h('label', { for: 'ignore-contention' }, cb, ' Continue even if another page of this tool seems to be signing for this account')); })());
  }

  /** where the operation stands: prepared / signed / submitted / executed (one unambiguous line) */
  const opStateLine = (): HTMLElement => { const o = operationState(); return h('p', { class: 'opstate', id: 'op-state', 'data-phase': o.phase }, h('strong', null, 'Status: '), o.label, '. ', h('span', { class: 'hint' }, o.detail)); };
  /** the expected message hash, prominent and NEXT TO the signing action; the three related values stay under the details */
  const hashBox = (): HTMLElement => {
    const pl = P.current!.plan, dg = P.current!.model?.eip191Digest;
    return h('div', { class: 'hashbox', id: 'expected-hash' }, h('p', null, h('strong', null, 'Expected message hash')), h('p', { class: 'mono addr hashvalue', id: 'expected-hash-value' }, pl.userOpHash),
      h('p', { class: 'hint' }, 'Your device or wallet signs this hash, not the plan: it cannot show the keys, the fee or the calldata (the review above does). If it displays a value, compare it with this one; it may render the 32 bytes in its own way (hexadecimal, text-like, over several screens). If it cannot be read in full or matches nothing here, reject.'),
      fold('Hash details: canonical hash, raw bytes, EIP-191 digest', h('dl', { class: 'facts' }, h('dt', null, 'Canonical UserOperation hash'), h('dd', { class: 'mono addr' }, pl.userOpHash), h('dt', null, 'Raw 32 bytes handed to the signer'), h('dd', { class: 'mono addr' }, `${pl.userOpHash} (the same bytes, given as a message)`), h('dt', null, 'EIP-191 digest actually signed'), h('dd', { class: 'mono addr' }, dg ?? '(see the review)'))));
  };
  function signerControls(): HTMLElement {
    const a = P.draft.authenticator!; const kind = a.kind;
    if (kind === 'ledger' || kind === 'trezor') {
      const authOut = liveRegion(); const isL = kind === 'ledger';
      const auth = button(`Authorize ${isL ? 'Ledger' : 'Trezor'}`, (e) => { const btn = e.currentTarget as HTMLButtonElement; const pending = isL ? authorizeLedger() : authorizeTrezor();   // FIRST-AWAIT RULE
        return runAction(btn, authOut, 'Waiting for the browser\'s device chooser...', async () => { const r = await pending; replace(authOut, r.cancelled && r.devices.length === 0 ? p('Nothing changed: no device was chosen.') : notice('info', r.devices.length ? `Authorized: ${r.devices.join(', ')}.` : 'No device is authorized for this page.')); }, isL ? explainLedger : explainError); });
      const sign = button(`Sign with the ${isL ? 'Ledger' : 'Trezor'}`, (e) => run(e.currentTarget as HTMLButtonElement, async () => ({})), 'primary'); sign.id = 'sign-button';
      const authRow = h('div', { class: 'actions', id: 'sign-auth-row' }, auth);
      // R6a (guided): a device that was authorized earlier in this page needs no second authorization click
      if (UI.guided) void deviceAuthorized(isL ? 'ledger' : 'trezor').then((ok) => { if (ok) authRow.hidden = true; });
      const block = trezorBlock();
      return h('div', null, h('p', null, `Signing authority: ${a.address} at ${a.path ?? '(path unknown)'}.`),
        isL ? notice('info', h('strong', null, 'On the Ledger: '), `unlock it and open the Ethereum app. It will ask you to sign a message made of 32 bytes (the canonical userOpHash ${P.current?.plan.userOpHash}). The device signs those bytes, not the plan, and may display them differently from hexadecimal (record exactly what it shows).`)
          : notice('info', h('strong', null, 'Trezor: '), 'Bunker paths are fully hardened, which a Strict Trezor refuses. With your consent the tool asks the device for a TEMPORARY Prompt mode, then asks it to return to Strict and reads the setting back; the result is shown after signing. You confirm each change and the message (the 32 raw bytes) on the device, which may render them differently from the hash shown above (record what it shows).'),
        authRow, authOut, consent.el, hashBox(),
        block ? notice('fail', h('strong', null, 'This Trezor is blocked in this page. '), block, h('div', { class: 'actions' }, button('I replugged it and checked its safety setting', () => { acknowledgeTrezorBlock(); refresh(); }))) : null,
        h('div', { class: 'actions' }, sign));
    }
    if (kind === 'eip1193') {
      const rec = state.access.find((r) => r.id === a.accessId);
      const sign = button(`Sign with ${a.label}`, (e) => { lastProvider = rec?.provider; return run(e.currentTarget as HTMLButtonElement, async () => ({}), rec?.provider ? { provider: rec.provider } : {}); }, 'primary'); sign.id = 'sign-button';
      return h('div', null, h('p', null, `Signing authority: ${a.address} (shown by ${a.label}).`),
        notice('info', 'Your wallet will ask you to sign a message made of the 32 bytes of the hash shown below. It cannot show the plan and may render the bytes in its own way. The network your wallet displays may differ from the network of this account: that is fine, signing a message does not use the network and you do not need to switch. If the wallet switches account, disconnects or times out while the request is open, the outcome is treated as UNCERTAIN. The tool asks for no transaction, no network switch and no test signature.'), hashBox(), h('div', { class: 'actions' }, sign));
    }
    if (kind === 'offline') return offlineControls();
    // local key / keystore / mnemonic
    const pk = input({ type: 'password' }), ksFile = h('input', { type: 'file', accept: '.json,application/json,*/*', id: 'sign-ks-file' }), ksPw = input({ type: 'password' }), phrase = input({ type: 'password' }), pass = input({ type: 'password' });
    const fields = kind === 'private-key' ? [field('sign-pk', 'Private key of the signing authority (64 hex digits)', pk).wrap]
      : kind === 'keystore' ? [field('sign-ks-file', 'Keystore file of the signing authority', ksFile).wrap, field('sign-ks-pw', 'Password', ksPw, 'Key derivation runs in a background worker and can take several seconds.').wrap]
      : [field('sign-phrase', 'Recovery phrase (12 to 24 words)', phrase).wrap, field('sign-pass', 'Passphrase (optional)', pass).wrap];
    const sign = button('Sign here (no network)', (e) => run(e.currentTarget as HTMLButtonElement, async () => {
      const s: Parameters<typeof signCurrent>[0]['secrets'] = {};
      if (kind === 'private-key') { s.privateKey = pk.value; pk.value = ''; }
      else if (kind === 'keystore') { const f = (ksFile as HTMLInputElement).files?.[0]; if (!f) throw new Error('choose the keystore file'); if (f.size > 64 * 1024) throw new Error('that file is too large for a keystore'); s.keystoreText = await f.text(); s.password = ksPw.value; ksPw.value = ''; (ksFile as HTMLInputElement).value = ''; }
      else { s.phrase = phrase.value; s.passphrase = pass.value; phrase.value = ''; pass.value = ''; }
      return s;
    }), 'primary'); sign.id = 'sign-button';
    return h('div', null, h('p', null, `Signing authority: ${a.address}${a.path ? ` (${a.path})` : ''}.`),
      notice('warn', h('strong', null, 'Use a computer you trust. '), 'The secret is typed again here, used for this one signature and dropped; the field is cleared when you press the button. There is no guarantee that memory is wiped. For a retry you must enter it again.'),
      ...fields, h('div', { class: 'actions' }, sign));
  }

  function offlineControls(): HTMLElement {
    const a = P.draft.authenticator!; const exOut = liveRegion(), imOut = liveRegion(), view = h('div', { class: 'live' });
    const resumedOp = P.current ? isResumedPlan(P.current.plan) : false;
    const exp = button('Export the unsigned package', (e) => runAction(e.currentTarget as HTMLButtonElement, exOut, 'Checking the plan again, recording your intent...', async () => {
      const held = P.current, ref = sessionRef(); if (!held || !ref) throw new Error('no plan');
      if (S.method === 'direct') { const f = await feasibility(held.plan.operation, held.plan.planHash); updateGating(); if (!f.ready) { replace(exOut, notice('fail', `Not exported: direct submission is not feasible (${f.problems.join('; ')}).`)); return; } }
      if (S.method === 'wallet') { const f = await extPreflight(held.plan.operation, held.plan.planHash); updateGating(); if (!f.ready) { replace(exOut, notice('fail', `Not exported: the wallet cannot be used (${f.problems.join('; ')}).`)); return; } }
      const r = await exportUnsigned(held.plan, a.address, ref);
      if (r.status !== 'exported') { replace(exOut, notice('fail', `Refused: ${r.detail} (${r.code})`)); return; }
      download(`bunker-recovery-unsigned-${held.plan.planHash.slice(2, 10)}.json`, r.json, 'application/json'); notify();
      replace(exOut, notice('warn', h('strong', null, 'Exported. '), `Your INTENT was recorded first, and ${a.address} is now recorded as possibly exposed: the tool cannot know whether you sign elsewhere. Sign the 32-byte hash ${r.userOpHash} (as an EIP-191 message, the way a wallet signs "a message") with that authority, then bring the signature or the signed file back below.`));
    }), 'primary'); exp.id = 'export-unsigned';
    const text = textarea(3), file = h('input', { type: 'file', accept: '.json,application/json,text/plain,*/*', id: 'offline-file' });
    const imp = button('Import the signature or the signed file', (e) => runAction(e.currentTarget as HTMLButtonElement, imOut, 'Verifying the signature...', async () => {
      const held = P.current, ref = sessionRef(), b = bindingOf(); if (!held || !ref || !b || !state.verified) throw new Error('no plan');
      const f = (file as HTMLInputElement).files?.[0]; const t = (f ? await f.text() : text.value).trim(); text.value = ''; (file as HTMLInputElement).value = '';
      if (t === '') throw new Error('paste the signature or choose the file');
      if (t.startsWith('{')) {
        const r = await importSignedText(ref, t, b, 'signed file', checkerFromReader(state.verified.reader, b)); notify();
        replace(view, renderImportResult('signed file', r));
        if (r.signatureValid && r.signedOperation && r.artifact?.plan.planHash.toLowerCase() === held.plan.planHash.toLowerCase()) { P.signed.set(held.plan.planHash, { artifact: r.signedOperation, signer: r.signedOperation.plan.authenticator, source: 'imported signed file' }); replace(imOut, notice('info', 'The signed operation matches the reviewed plan. Go to the next step to save it.', h('div', { class: 'actions' }, button('Next: save the signed operation', () => ctx.goto(10), 'primary')))); }
        else replace(imOut, notice('warn', 'This file did not give a signed operation for the plan you reviewed. See the result below; any valid signature in it was still recorded as exposure.'));
        return;
      }
      const r = await attachExternalSignature(held.plan, t, ref, 'pasted'); notify();
      if (r.status === 'signed') { P.signed.set(held.plan.planHash, { artifact: r.signedOperation, signer: a.address, source: 'imported signature' }); replace(imOut, notice('info', h('strong', null, 'Valid signature. '), SIGNING_OUTCOME_WORDS.signed, h('div', { class: 'actions' }, button('Next: save the signed operation', () => ctx.goto(10), 'primary')))); }
      else replace(imOut, notice('fail', `The signature was not accepted (${r.problem}). ${r.exposureRecorded ? 'It still recovered to an address, which is now recorded as exposed.' : ''}`));
    }), 'primary');
    return h('div', null, notice('info', 'An offline signer signs outside this page. First export the unsigned package, then sign the hash elsewhere, then bring the signature (65 bytes as hex) or the signed file back.'),
      resumedOp ? notice('info', h('strong', null, 'This operation was resumed from the unsigned file you exported earlier. '), `Sign the 32 bytes of the userOpHash ${P.current!.plan.userOpHash} (as a standard Ethereum message) with ${a.address}, then bring the signature back below. Nothing needs to be exported again.`) : h('div', { class: 'actions' }, exp), resumedOp ? null : exOut, field('offline-sig', 'Signature (0x...) or the signed file text', text).wrap, field('offline-file', 'or the file', file).wrap, h('div', { class: 'actions' }, imp), imOut, view);
  }

  const refresh = () => {
    const held = P.current, a = P.draft.authenticator, ref = sessionRef();
    if (!held || !a || !ref) { replace(gate, notice('warn', UI.guided ? 'There is no reviewed plan yet. Choose the key that signs, build the plan and review it first.' : 'There is no reviewed plan. Choose an authority (step 7), build the plan (step 8) and review it (step 9).')); replace(controls); replace(outcome); replace(methodBox); replace(reasonsBox); return; }
    const rec = recordFor(held.plan);
    replace(gate, adv(opStateLine()),
      h('p', null, 'To be signed by ', h('span', { class: 'mono addr' }, a.address), ` (${a.label}). `, adv(h('span', null, 'Plan ', h('span', { class: 'mono addr' }, held.plan.planHash)))),
      rec && rec.status !== 'reserved' ? notice('warn', `An earlier attempt with this plan is recorded in this session (status ${rec.status}, outcome ${rec.outcome}).`) : null,
      adv(notice('warn', h('strong', null, 'Closing this page loses the in-memory state. '), CLOSE_PAGE_TEXT)),
      a.kind === 'ledger' || a.kind === 'trezor' || a.kind === 'eip1193' || a.kind === 'offline' ? details('How to compare what your device shows (read before you sign)', ...HASH_COMPARISON_TEXT.map((t) => p(t)), p(h('strong', null, 'Before you press Sign: '), `the canonical userOpHash is ${held.plan.userOpHash} and the EIP-191 digest actually signed is ${held.model?.eip191Digest ?? '(see the review)'}. Reject on the device if what it shows cannot be read in full or equals neither.`)) : null);
    renderMethod();
    replace(controls, signerControls());
    updateGating(); renderLocks();
  };
  const resumePanel = createResumePanel({ goto: ctx.goto, adopted: () => refresh() });
  const el = h('div', null, resumePanel.el, adv(p('Your signer signs the hash of the reviewed plan. The tool verifies the plan again at a fresh block, records your intent BEFORE asking, and checks the returned signature independently. Signing sends nothing: after signing you save the signed operation (optional) and submit it in the next step.')), gate, methodBox, reasonsBox, controls, adv(lockBox), outcome);
  lockBoxEl = lockBox;
  return { el, refresh: () => { resumePanel.el.classList.toggle('adv-only', !RESUME.view); resumePanel.refresh(); refresh(); }, resume: resumePanel.run };
}
