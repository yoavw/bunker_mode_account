// One replacement/addition slot, chosen by one of THREE first-class methods (R2_SPEC section 3): paste an address (default), generate a fresh key locally with a VERIFIED saved
// backup, or derive a fresh hardware address. The tool never retains a replacement key: a generated key lives only until its saved backup is verified, then it is released.
import { bunkerPathString } from '@bunker/recovery-core';
import { checkChoice, checkEligibility } from '@bunker/recovery-core/plan';
import { GeneratedReplacement, PASTED_ADDRESS_NOTICE, RAW_KEY_WARNING, verifyBackup } from '@bunker/recovery-core/replacement';
import { badge, button, details, download, field, h, input, notice, p, replace } from '../dom.ts';
import { deriveOnDevice, authorizeLedger, authorizeTrezor } from '../dev-hardware.ts';
import type { TrezorUiHooks } from '../dev-hardware.ts';
import { explainError, explainLedger } from '../errors.ts';
import { parseUint } from '../format.ts';
import { HW_DERIVED, discardCurrent, exposureOf, hardwareEvidence, lc, newSlot, P, refreshDiscoveryIfStale, sessionRef, unfinished } from '../plan-state.ts';
import type { Slot } from '../plan-state.ts';
import { state } from '../state.ts';
import { refusalLine } from '../words.ts';
import { workerFactory, workerSupported } from '../worker.ts';
import { liveRegion, runAction, showError } from './common.ts';
import { trezorConsent } from './consent.ts';
import { riskDetails, riskFromEvidence, riskWarning } from './risk.ts';
import { UI, adv } from './mode.ts';

export const RAW_CONFIRM_PHRASE = 'I understand the risk';
export interface ChooserCtx { role: 'replacement' | 'addition'; changed(): void; remove?(): void; siblings(): Slot[] }

/** eligibility in words (state at the pinned block, collisions, reservations, exposure elsewhere) */
export async function eligibilityBox(slot: Slot, role: 'replacement' | 'addition', others: string[], out: HTMLElement): Promise<void> {
  replace(out, p('Checking this address at a fresh block...'));   // R4b: never leave the previous answer on screen while the new check runs
  if (state.verified && !state.discovery) await refreshDiscoveryIfStale();   // the access records changed meanwhile: the discovery is redone automatically (nothing entered is lost)
  const v = state.verified, d = state.discovery, ref = sessionRef();
  if (!v || !d || !ref) { replace(out, notice('warn', 'Find the account first.')); return; }
  if (!slot.choice) { replace(out, notice('warn', 'Choose or enter an address first.')); return; }
  const r = await checkEligibility({ reader: v.reader, account: v.account, address: slot.choice.address, role, ...(P.draft.authenticator ? { authenticator: P.draft.authenticator.address } : {}), session: ref.state, overrides: P.draft.overrides, otherCandidates: others });
  // R5b: the planner's own check of the CHOICE (a pasted address needs the explicit statement of independent access; a hardware choice needs its device and path) is part of the answer: "passes" must never be shown for a choice the planner would refuse
  const own = checkChoice(role, slot.choice).refusals.filter((x) => !r.refusals.some((y) => y.code === x.code));
  const refusals = [...own, ...r.refusals]; const eligible = refusals.length === 0;
  const exposed = r.refusals.some((x) => x.code === 'address-exposed');
  replace(out,
    eligible ? notice('info', h('strong', null, 'Passes the checks the tool can make. '), `Never authorized by this account (state 0 at a block read just now), not the signing authority, not reserved by another plan, no recorded exposure. `, h('strong', null, 'State 0 does not prove non-exposure, and ownership cannot be established from an address.'))
      : notice('fail', h('strong', null, 'Not eligible as it stands:'), h('ul', null, ...refusals.map((x) => h('li', null, refusalLine(x))))),
    r.exposure && r.exposure.level ? notice('warn', h('strong', null, 'Exposure recorded elsewhere: '), r.exposure.statement) : p('No exposure is recorded for this address in this session or in the files you imported. That is not evidence that it was never exposed.'),
    exposed ? overrideForm(slot.choice.address, out) : null,
    // an earlier plan of THIS page (or one merged from an imported session file) still holds this address: say so and offer to discard that plan, which releases its reservation (an attempted plan keeps its exposure and reservations by design)
    refusals.some((x) => x.code === 'address-reserved') && P.current ? notice('warn', h('strong', null, 'An earlier plan of this session still reserves this address. '), 'If you no longer want that plan, discard it: its reserved addresses become free again.',
      h('div', { class: 'actions' }, button('Discard the earlier plan', () => { const d = discardCurrent(); replace(out, notice('info', d === 'released' ? 'The earlier plan was discarded and its addresses are free again. Checking again...' : d === 'kept-after-attempt' ? 'The plan was discarded, but a signing attempt had been recorded: its reservation and exposure stay in force by design. Choose another address.' : 'There is no earlier plan to discard.')); out.dispatchEvent(new Event('recheck')); }))) : refusals.some((x) => x.code === 'address-reserved') && unfinished().length > 0 ? notice('warn', h('strong', null, 'An unfinished plan (for example one restored from a session file) reserves this address. '), 'It is listed at the top of this step with its state: continue it or discard it there. If a signing attempt was recorded for it, its reservation stays by design: choose another address.') : null);
}
function overrideForm(address: string, out: HTMLElement): HTMLElement {
  const reason = input({ placeholder: 'why you accept the exposure (required)' });
  const existing = P.draft.overrides.find((o) => lc(o.address) === lc(address));
  const ex = exposureOf(address); const risk = riskFromEvidence(address, [...(ex?.onThisAccount ?? []), ...(ex?.elsewhere ?? [])]);
  return h('div', { class: 'notice warn' }, h('strong', null, 'Informed override'), riskWarning(risk), riskDetails(risk),
    p('An override is a deliberate decision to authorize an address with recorded signing exposure. Only do it if you know why this is acceptable.'),
    existing ? p(badge('warn', 'Override recorded'), ` Reason: ${existing.reason}`) : null,
    field(`override-${lc(address).slice(2, 10)}`, 'Reason for the override', reason).wrap,
    button('Record the override and check again', () => { if (reason.value.trim() === '') return; P.draft.overrides = [...P.draft.overrides.filter((o) => lc(o.address) !== lc(address)), { address, reason: reason.value.trim().slice(0, 256) }]; out.dispatchEvent(new Event('recheck')); }));
}

export function createChooser(slot: Slot, ctx: ChooserCtx): HTMLElement {
  const body = h('div', { class: 'chooser-body' }), eligOut = liveRegion(), id = slot.id;
  const others = (): string[] => [...(P.draft.replacement === slot ? [] : P.draft.replacement.choice ? [P.draft.replacement.choice.address] : []), ...P.draft.additions.filter((s) => s !== slot && s.choice).map((s) => s.choice!.address)];
  const recheck = () => void eligibilityBox(slot, ctx.role, others(), eligOut).catch((e) => showError(eligOut, e));
  eligOut.addEventListener('recheck', recheck);
  const fieldsetRef: { el: HTMLElement | null } = { el: null };
  const setChoice = () => { ctx.changed(); };

  const radios = (['pasted', 'generated', 'hardware'] as const).map((m) => {
    const r = h('input', { type: 'radio', name: `method-${id}`, id: `${id}-m-${m}`, value: m, ...(slot.method === m ? { checked: true } : {}) });
    r.addEventListener('change', () => { switchMethod(m); });
    return h('label', { class: 'radio', for: `${id}-m-${m}` }, r, m === 'pasted' ? ' Paste an address I generated elsewhere (simplest)' : m === 'generated' ? ' Generate a fresh key here (with a verified saved backup)' : ' Derive a fresh address on a hardware wallet');
  });
  function switchMethod(m: Slot['method']): void {
    slot.generated?.release(); slot.generated = null; slot.choice = null; slot.backupSaved = false; slot.derivationInfo = []; slot.method = m;
    replace(eligOut); render(); setChoice();
  }

  // ---- method 1: paste ----
  function pasted(): HTMLElement {
    const addr = input({ placeholder: '0x... (an address from a wallet or device you control)', value: slot.choice?.address ?? '' });
    const stated = h('input', { type: 'checkbox', id: `${id}-stated` }); stated.checked = slot.choice?.statedIndependentAccess === true;
    const evOut = h('div', { class: 'live', id: `${id}-hw-evidence` });
    // unticking (or ticking) the statement after the address was chosen changes the choice at once and the check is shown again: the statement is never assumed
    stated.addEventListener('change', () => { if (slot.choice?.method === 'pasted') { slot.choice = { ...slot.choice, statedIndependentAccess: stated.checked }; setChoice(); recheck(); } });
    const statedHint = h('p', { class: 'hint', id: `${id}-stated-hint` }, 'Required: without this statement the address cannot be used. The tool cannot know who controls an address, so it relies on what you state.');
    // (a statement ticked before or after typing the address is applied at once: see the handler above)
    /** takes the address as typed into the slot. An address that EXACTLY equals one this page derived on a hardware device keeps that verified derivation evidence (device and path); nothing is inferred for any other address */
    const take = (): void => {
      const text = addr.value.trim();
      if (text === '') { slot.choice = null; replace(evOut); return; }
      const ev = hardwareEvidence(text);
      slot.choice = ev ? { address: text, method: 'hardware', path: ev.path, device: ev.device } : { address: text, method: 'pasted', statedIndependentAccess: stated.checked };
      replace(evOut, ev ? notice('info', h('strong', null, 'Derived on your hardware wallet in this session. '), `This exact address was derived on your ${ev.device === 'ledger' ? 'Ledger' : 'Trezor'} at ${ev.path}, so that derivation is kept as the evidence that you control it (no separate statement needed). Keep the path with your notes.`) : null);
    };
    const use = adv(button('Check and use this address', () => { take(); setChoice(); recheck(); }, 'primary'));
    // R6a (guided): the address is taken as it is typed; its checks run when the field is left and again, in full, when the plan is built. No separate "use" click exists in the guided view.
    addr.addEventListener('input', () => { if (UI.guided) take(); });
    addr.addEventListener('change', () => { if (UI.guided) { take(); setChoice(); recheck(); } });
    return h('div', null, notice('warn', PASTED_ADDRESS_NOTICE),
      field(`${id}-addr`, 'Address', addr, 'Paste the address only. No key, no signature and no proof of ownership is asked for.').wrap,
      h('div', { class: 'field' }, h('label', { for: `${id}-stated` }, stated, ' I hold independent access to this address (this is my statement; the tool cannot verify it)'), statedHint),
      h('div', { class: 'actions' }, use), evOut);
  }

  // ---- method 2: generate ----
  function generated(): HTMLElement {
    const g = slot.generated, verified = !!slot.choice && P.backups.isVerified(slot.choice.address);
    const out = liveRegion();
    if (!g && !verified) {
      return h('div', null, notice('warn', 'A fresh private key is created in this page with the browser\'s secure random generator. YOU must keep its backup: this tool keeps nothing and persists nothing. The plan cannot be signed until you have saved the encrypted backup file and shown the tool that the saved file works.'),
        h('div', { class: 'actions' }, button('Generate a fresh key', () => { slot.generated = GeneratedReplacement.create(); slot.choice = slot.generated.choice(P.backups); slot.backupSaved = false; render(); setChoice(); recheck(); }, 'primary')));
    }
    if (verified && !g) return h('div', null, notice('info', badge('pass', 'Backup verified'), ` The saved backup of ${slot.choice!.address} was decrypted and its address matches. The generated key was then dropped from this page's memory (no wiping guarantee in JavaScript). The tool cannot recover it for you: keep the file and the password.`));
    const pw1 = input({ type: 'password', autocomplete: 'new-password' }), pw2 = input({ type: 'password', autocomplete: 'new-password' });
    const make = button('Create the encrypted backup file', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Encrypting (this takes a moment)...', async () => {
      if (pw1.value !== pw2.value) throw new Error('the two passwords differ');
      const pw = pw1.value; pw1.value = ''; pw2.value = '';
      await new Promise((r) => setTimeout(r, 20));
      const ks = g!.exportKeystore(pw, { ...(state.verified ? { account: state.verified.account, chainId: Number(state.verified.chainId) } : {}), createdAt: new Date().toISOString().slice(0, 10) });
      download(ks.file, ks.json, 'application/json'); slot.backupSaved = true;
      replace(out, notice('info', `The file ${ks.file} was offered for download. Save it somewhere safe, remember the password, then select the SAVED file below to verify it. Nothing was stored by this page.`));
    }), 'primary');
    const file = h('input', { type: 'file', accept: '.json,application/json,*/*', id: `${id}-bk-file` }), vpw = input({ type: 'password', autocomplete: 'off' }), vout = liveRegion();
    const verify = button('Verify the saved backup', (e) => runAction(e.currentTarget as HTMLButtonElement, vout, 'Decrypting the saved file (key derivation can take several seconds)...', async () => {
      const f = file.files?.[0]; if (!f) throw new Error('select the file you saved');
      if (f.size > 64 * 1024) throw new Error('that file is too large to be a keystore');
      const text = await f.text(); const pw = vpw.value; vpw.value = '';
      const r = await verifyBackup(text, pw, g!.address, { ledger: P.backups, generated: g!, ...(workerSupported() ? { workerFactory } : {}) });
      if (!r.ok) { replace(vout, notice('fail', h('strong', null, 'Not verified: '), r.code === 'wrong-password' ? 'wrong password, or the file is damaged.' : r.code === 'address-mismatch' ? 'this file is not the backup of this key.' : r.code === 'password-empty' ? 'enter the password.' : 'the file could not be read as a keystore.', ` (${r.detail})`)); return; }
      file.value = ''; slot.generated = null; slot.choice = { address: g!.address, method: 'generated', backupVerified: true }; P.current = null; render(); setChoice(); recheck();
    }), 'primary');
    const phrase = input({ placeholder: RAW_CONFIRM_PHRASE }), rawOut = liveRegion();
    const raw = button('Download the raw private key as a text file', () => {
      if (phrase.value.trim() !== RAW_CONFIRM_PHRASE) { replace(rawOut, notice('fail', `Type exactly: ${RAW_CONFIRM_PHRASE}`)); return; }
      const r = g!.exportRawKey({ acknowledgeRisks: true }); download(`bunker-raw-key-${g!.address.slice(2, 10).toLowerCase()}.txt`, `${r.privateKey}\n`, 'text/plain'); phrase.value = '';
      replace(rawOut, notice('warn', 'The raw key was offered as a file. It is not displayed here and not copied anywhere. Anyone who reads that file controls the authority.'));
    });
    return h('div', null, h('p', null, 'Generated address: ', h('span', { class: 'mono addr', id: `${id}-genaddr` }, g!.address)),
      notice('warn', h('strong', null, 'Step A. '), 'Choose a strong password for the backup file. It is not recoverable. The file uses scrypt (N=2^17), the standard Ethereum keystore format; any keystore-compatible wallet can import it.'),
      field(`${id}-pw1`, 'Backup password (at least 8 characters)', pw1).wrap, field(`${id}-pw2`, 'Repeat the password', pw2).wrap, h('div', { class: 'actions' }, make), out,
      notice('warn', h('strong', null, 'Step B (required). '), 'Select the file you SAVED (not a copy still in the browser download bar) and enter its password. The tool decrypts it and compares the address. Until this succeeds, signing is disabled.'),
      field(`${id}-bk-file`, 'The saved backup file', file).wrap, field(`${id}-bk-pw`, 'Its password', vpw).wrap, h('div', { class: 'actions' }, verify), vout,
      details('Advanced: also export the raw private key (not recommended)', notice('warn', RAW_KEY_WARNING), field(`${id}-raw-phrase`, `Type "${RAW_CONFIRM_PHRASE}" to enable the download`, phrase).wrap, h('div', { class: 'actions' }, raw), rawOut));
  }

  // ---- method 3: hardware ----
  function hardware(): HTMLElement {
    const ui = trezorConsent(); const out = liveRegion(), authOut = liveRegion();
    const dev = h('select', { id: `${id}-dev` }, h('option', { value: 'ledger' }, 'Ledger'), h('option', { value: 'trezor' }, 'Trezor'));
    const chain = state.verified ? String(state.verified.chainId) : '1', fam = input({ inputmode: 'numeric', value: '0' }), cid = input({ inputmode: 'numeric', value: chain }), idx = input({ inputmode: 'numeric', value: String(state.verified?.index ?? 0) }), key = input({ inputmode: 'numeric', value: '10' });
    const role = h('select', { id: `${id}-role` }, h('option', { value: '1' }, 'Rotating (role 1)'), h('option', { value: '0' }, 'Emergency (role 0)'));
    const custom = input({ placeholder: "optional custom path, e.g. m/44'/60'/0'/0/5" });
    const auth = button('Authorize the device', (e) => {
      const btn = e.currentTarget as HTMLButtonElement; const which = (dev as HTMLSelectElement).value;
      const pending = which === 'ledger' ? authorizeLedger() : authorizeTrezor();     // FIRST-AWAIT RULE: the chooser is requested before anything else in this handler
      return runAction(btn, authOut, 'Waiting for the browser\'s device chooser...', async () => { const r = await pending; replace(authOut, r.cancelled && r.devices.length === 0 ? p('Nothing changed: no device was chosen.') : notice('info', r.devices.length ? `Authorized: ${r.devices.join(', ')}.` : 'No device is authorized for this page.')); }, which === 'ledger' ? explainLedger : explainError);
    });
    const derive = button('Derive the address on the device', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Look at your device and confirm if it asks. No signature is requested...', async () => {
      const which = (dev as HTMLSelectElement).value as 'ledger' | 'trezor';
      const where = custom.value.trim() !== '' ? { customPath: custom.value.trim() } : { id: { family: parseUint(fam.value, 'family'), chainId: parseUint(cid.value, 'chain id', Number.MAX_SAFE_INTEGER), index: parseUint(idx.value, 'index'), role: (Number((role as HTMLSelectElement).value) as 0 | 1), key: parseUint(key.value, 'key number') } };
      const ui2: TrezorUiHooks = { consent: ui.ask, notify: (m) => replace(out, h('p', { class: 'working' }, m)) };
      const r = await deriveOnDevice(which, where, ui2);
      slot.choice = { address: r.address, method: 'hardware', path: r.path, device: r.device }; HW_DERIVED.set(lc(r.address), { device: r.device, path: r.path });
      slot.derivationInfo = [`Device: ${r.device === 'ledger' ? 'Ledger' : 'Trezor'}.`, `Derivation path: ${r.path}${r.scheme === 'bunker-v2' ? ' (Bunker Mode v2: fully hardened)' : ' (your own path)'}. Keep this path with your backup notes: the same device, or the same seed on another device, derives the address again.`,
        'The address was derived on the device. No key, seed, xpub or chain code was exported, and nothing was signed.',
        ...(r.scheme === 'bunker-v2' ? ['A Bunker path is NOT protected against compromise of the seed that derives it. If you are recovering from possible seed compromise, use an independently controlled device or seed.'] : []), ...(r.safety ? [r.safety] : [])];
      render(); setChoice(); recheck();
    }, (e) => (dev as HTMLSelectElement).value === 'ledger' ? explainLedger(e) : explainError(e)), 'primary');
    return h('div', null, p('The address is derived ON the device; no private key, seed or public-key chain code leaves it, and no signature is requested. The derivation path is shown so that you can write it down.'),
      field(`${id}-dev`, 'Device', dev).wrap, h('div', { class: 'actions' }, auth), authOut,
      h('div', { class: 'grid' }, field(`${id}-fam`, 'Family', fam).wrap, field(`${id}-cid`, 'Chain id', cid).wrap, field(`${id}-idx`, 'Account index', idx).wrap, field(`${id}-role`, 'Role', role).wrap, field(`${id}-key`, 'Key number (use one never used before)', key).wrap),
      field(`${id}-custom`, 'Or one custom path (advanced)', custom).wrap, ui.el, h('div', { class: 'actions' }, derive), out,
      slot.choice?.method === 'hardware' ? notice('info', h('strong', null, `Derived: ${slot.choice.address}`), h('ul', null, ...slot.derivationInfo.map((l) => h('li', null, l)))) : null);
  }

  function render(): void { replace(body, slot.method === 'pasted' ? pasted() : slot.method === 'generated' ? generated() : hardware(), eligOut, slot.choice ? h('p', { class: 'hint' }, 'Chosen: ', h('span', { class: 'mono addr' }, slot.choice.address)) : null); }
  render();
  const removeBtn = ctx.remove ? button('Remove this authority', () => ctx.remove!(), 'link') : null;
  const fs = h('fieldset', { class: 'card chooser', 'data-role': ctx.role }, h('legend', null, ctx.role === 'replacement' ? 'The mandatory replacement authority' : 'An additional authority'), h('div', { class: 'radios', role: 'radiogroup' }, ...radios), body, removeBtn);
  fs.addEventListener('recheck', recheck); fieldsetRef.el = fs;   // R6a: building the plan asks the slot to check itself (the planner then checks everything again)
  return fs;
}
export { newSlot, bunkerPathString };
