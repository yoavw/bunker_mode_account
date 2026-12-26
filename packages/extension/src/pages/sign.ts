// The signing window: the ONLY context that holds a hardware session or a decrypted software seed, and the owner of the signing lifecycle
// (connect → prepare → review → intent committed → device → signature committed → device released → submit → monitor). A thin driver of the shared wallet core.
//
// THE STATE MACHINE. Every user action is a named transition that (1) is refused unless the current state allows it, (2) is refused while another action is running (actions are SERIALISED: a
// second click, a double click or a click on another button is refused with a message, never queued, never run concurrently), and (3) ends in a state in which the hardware session is
// either explicitly still open (`connected`, `prepared`: a visible banner says so and offers Release) or fully closed (device released, Trezor safety restored and read back, hardware lock
// dropped). Every failure path of connect/prepare/sign ends closed; cleanup problems are appended to the outcome, they never replace it. The buttons mirror the allowed transitions, but
// the handlers enforce them independently.
// The plan the user reviewed is frozen at preparation (`approved`): signing and submission act on exactly that operation, and the window refuses to act on anything else.
import { createWalletClient, encodeFunctionData, http, defineChain, formatEther, type Address, type Hex } from 'viem';
import { isAddress, bytesToHex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { encodeAddKeysCall, encodeRetireKeysCall, bunkerPathString, Role, type BunkerKeyId, type Call } from '@bunker/core';
import { W, bookOf, feesOf, finalityOf, loadConfig, locks, needIdentity, openJournal, policyOf, recordAddresses, SCHEDULES, short, DEV_CHAIN_IDS, verifiedClient, isRecovery, type ExtConfig } from '../common/ctx.ts';
import { kvGet } from '../common/db.ts';
import { eoaAddress, unlockEoa } from '../common/vault-eoa.ts';
import { openLedger, openSoftware, openTrezor, type Opened } from '../common/signers.ts';
import { acknowledgeMarker, claimHardware, INTERRUPTED_GUIDANCE, InterruptedSession } from '../common/hwsession.ts';
import { bindDeployedAccount, estimateDeployment, planDeployment, resumeDeployment } from '../common/wallet.ts';
import { download, signedJson, unsignedJson, VERIFY_HELP } from '../common/exports.ts';
import { checkExternalAuthority } from '../common/recovery.ts';
import { applyStorageFaults, conflictBeforeIntent, crashAroundSend, crashBeforeAppend, crashPoint, fakeTrezorFromUrl } from '../common/test-hooks.ts';

const q = new URLSearchParams(location.search);
const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const log = (t: string) => { $('status').textContent += `${t}\n`; };
const show = (id: string, on = true) => { $(id).hidden = !on; };
const errText = (e: unknown) => (e as Error)?.message ?? String(e);
/** what to do next, for the failures that have a known remedy; the window stays usable: press Connect again after fixing it (every check is repeated and no earlier result is reused) */
const hint = (e: unknown): string => {
  const m = errText(e);
  if (/locked device|0x5515|\b5515\b/i.test(m)) return '\n→ The device is LOCKED. Unlock it (PIN), open the Ethereum app, then press "Connect" again in this window: nothing was signed and nothing is reused from this attempt.';
  if (/0x6e00|0x6d00|0x6511|0x6e01|app does not seem|CLA_NOT_SUPPORTED|not open/i.test(m)) return '\n→ Open the Ethereum app on the Ledger, then press "Connect" again.';
  if (e instanceof Error && e.name === 'DeviceNotAuthorized') return '\n→ Open the wallet page, use "Authorize device" under Hardware, then press "Connect" again here.';
  return '';
};

type State = 'loading' | 'error' | 'journal-unavailable' | 'recovery-required' | 'interrupted' | 'idle' | 'connecting' | 'connected' | 'connect-failed' | 'preparing' | 'prepared' | 'prepare-failed' | 'released'
  | 'signing' | 'signed' | 'rejected' | 'conflict' | 'lock-busy' | 'storage-error' | 'preflight-refused' | 'persist-failed' | 'unusable' | 'unknown-outcome' | 'abandoned' | 'ended'
  | 'submitting' | 'monitoring' | 'included' | 'pending' | 'deploy-ready' | 'deploying' | 'deployed' | 'deploy-failed' | 'external-pending' | 'export-ready' | 'export-written' | 'export-done';
type Action = 'export-external' | 'import-signature' | 'export-key' | 'verify-export' | 'connect' | 'prepare' | 'sign' | 'release' | 'abandon' | 'submit-bundler' | 'submit-direct' | 'retransmit-direct' | 'replace-outer' | 'deploy' | 'ack-interrupted' | 'export-unsigned' | 'export-signed';
/** the retryable ends: the device is already released and the operation can be started over with a new connection */
const RETRY: State[] = ['connect-failed', 'prepare-failed', 'released', 'rejected', 'conflict', 'lock-busy', 'storage-error', 'preflight-refused'];
const HAS_PLAN: State[] = ['external-pending', 'prepared', 'released', 'rejected', 'conflict', 'lock-busy', 'storage-error', 'preflight-refused', 'prepare-failed', 'signed', 'monitoring', 'pending', 'included', 'persist-failed', 'unusable', 'unknown-outcome', 'abandoned', 'ended', 'submitting'];
const ALLOWED: Record<Action, State[]> = {
  'connect': ['idle', ...RETRY, 'abandoned'],
  'prepare': ['connected'],
  'sign': ['prepared'],
  'release': ['connected', 'prepared', 'export-ready'],
  'abandon': ['connected', 'prepared', 'export-ready', ...RETRY],
  'export-external': ['prepared'], 'import-signature': ['external-pending'], 'export-key': ['export-ready'], 'verify-export': ['export-written'],
  'submit-bundler': ['signed', 'pending', 'monitoring'], 'submit-direct': ['signed', 'pending', 'monitoring'], 'retransmit-direct': ['signed', 'pending', 'monitoring'], 'replace-outer': ['signed', 'pending', 'monitoring'],
  'deploy': ['deploy-ready', 'deploy-failed'],
  'ack-interrupted': ['interrupted'],
  'export-unsigned': HAS_PLAN, 'export-signed': ['signed', 'monitoring', 'pending', 'included', 'submitting'],
};
const BUTTON: Record<string, Action> = { 'export-external': 'export-external', 'import-signature': 'import-signature', 'export-key': 'export-key', 'verify-export': 'verify-export', connect: 'connect', prepare: 'prepare', sign: 'sign', release: 'release', abandon: 'abandon', 'submit-bundler': 'submit-bundler', 'submit-direct': 'submit-direct', 'retransmit-direct': 'retransmit-direct', 'replace-outer': 'replace-outer', deploy: 'deploy', 'ack-interrupted': 'ack-interrupted', 'export-unsigned': 'export-unsigned', 'export-signed': 'export-signed' };

interface Req { id: string; type: 'deploy' | 'send' | 'rotate' | 'addKey' | 'retire' | 'addExternal' | 'exportKey'; walletId?: string; rev?: number; params: { to?: Address; valueWei?: string; data?: Hex; key?: number | 'next'; address?: Address; role?: 'rotating' | 'emergency'; /** explicit EXTERNAL signing: the authority that will authenticate this operation */ signerAddress?: Address; /** deploy: an externally supplied emergency authority (public address only) */ emergencyAddress?: Address; label?: string; confirmed?: boolean; /** exportKey: the user explicitly asked for the UNPROTECTED raw key instead of the encrypted keystore (default: keystore) */ raw?: boolean; /** exportKey: the user explicitly asked to export a key that was never authorised (neither recorded nor known to the account) */ allowUnauthorized?: boolean }; }
interface ExportPlan { id: BunkerKeyId; address: Address; path: string; role: 'emergency' | 'rotating'; keystore?: string; raw: boolean; /** neither in this wallet's records nor known to the account: exported only on an explicit request, with an acknowledgement */ neverAuthorised: boolean }
let rawHeld: Uint8Array | undefined; // the raw key between the user's explicit request and "I have saved it" (page memory only; never stored, never copied to the clipboard, never logged)
const clearRaw = (): void => { W.wipe(rawHeld); rawHeld = undefined; ($('ek-raw-out') as HTMLTextAreaElement).value = ''; show('ek-raw-box', false); };
interface Approved { hash: Hex; plan: W.Plan }
interface S { cfg: ExtConfig; journal: W.ExposureJournal; client: W.Client; req: Req; opened?: Opened; hw?: W.HeldLock; plan?: W.Plan; approved?: Approved; signed?: W.SignedUserOp; exposedWarning?: boolean; external?: boolean; exportPlan?: ExportPlan }
let S = undefined as unknown as S; let state: State = 'loading'; let busy: Action | undefined;

const setState = (s: State) => { state = s; document.body.dataset.state = s; syncUi(); };
function syncUi() {
  for (const [id, a] of Object.entries(BUTTON)) { const b = document.getElementById(id) as HTMLButtonElement | null; if (b) b.disabled = !!busy || !ALLOWED[a].includes(state) || (id === 'sign' && !signGate()); }
  const open = !!S?.opened;
  const soft = S?.opened?.signer.kind === 'software';
  show('banner', open); $('banner').textContent = !open ? '' : soft ? 'SOFTWARE SIGNER UNLOCKED: the decrypted seed is held in this window\'s memory (development chains only; JavaScript gives no guarantee that memory is wiped). It is dropped when you sign, reject, abandon or press "Release". Close this window only after that.' : 'DEVICE SESSION OPEN: the hardware is in use by this window (a Trezor\'s safety checks may be temporarily relaxed). It is released when you sign, reject, abandon or press "Release device now". Do not close this window with the device in this state.';
}
const signGate = (): boolean => !S?.external && (!S?.exposedWarning || ($('allow-exposed') as HTMLInputElement).checked);

/** Run ONE action: allowed from the current state, and never while another action is running. */
async function act(a: Action, fn: () => Promise<void>): Promise<void> {
  if (busy) { log(`"${a}" refused: "${busy}" is still in progress. Actions in this window run one at a time.`); return; }
  if (!ALLOWED[a].includes(state)) { log(`"${a}" refused: not allowed in the current state "${state}".`); return; }
  busy = a; syncUi();
  try { await fn(); } catch (e) { log(`unexpected error in "${a}": ${errText(e)}`); if (!['signed', 'monitoring', 'pending', 'included', 'deployed'].includes(state) && (S?.opened || S?.hw)) await finish('ended'); } finally { busy = undefined; syncUi(); }
}

/** Close the hardware session completely. Never throws; problems are reported as lines and never replace an outcome that was already decided. */
async function releaseAll(): Promise<void> {
  try {
    if (S.opened) { const o = S.opened; S.opened = undefined; const soft = o.signer.kind === 'software'; const lines = await o.release(); lines.forEach(log); log(soft ? 'software signer released (its decrypted seed was dropped from this window)' : 'device released'); }
  } catch (e) { log(`WARNING: releasing the device failed (${errText(e)}). Check the device (a Trezor may still be in temporary Prompt mode).`); }
  finally { S.hw?.release(); S.hw = undefined; }
}
async function finish(next: State): Promise<void> { await releaseAll(); setState(next); }

/** Re-read the configuration (a window opened before a configuration change must not use its old snapshot); identity is immutable, so only operational settings can differ. */
async function refreshConfig(): Promise<void> {
  const fresh = await loadConfig(); if (!fresh?.identity) throw new Error('the wallet configuration is gone');
  if (fresh.walletId !== S.cfg.walletId || fresh.journalId !== S.cfg.journalId) throw new Error('the wallet identity changed: this window belongs to a different wallet. Close it');
  const opSig = (c: ExtConfig) => JSON.stringify([c.rpcUrl, c.bundlerUrl, c.schedule, c.finalityDepth, c.priorityFeeGwei]);
  if (opSig(fresh) !== opSig(S.cfg)) log(`(the operational settings changed while this window was open: revision ${S.cfg.rev} → ${fresh.rev}; the new ones are used)`);
  S.cfg = fresh; S.client = await verifiedClient(fresh); // the RPC must serve THIS wallet's chain
}

const ui = {
  notice: (t: string) => log(t),
  consent: (info: { title: string; reasons: string[]; sideEffects: string[]; restorePlan: string }) => new Promise<boolean>((res) => {
    $('consent-title').textContent = info.title; const ul = $('consent-body'); ul.textContent = '';
    for (const t of [...info.reasons, ...info.sideEffects, info.restorePlan]) { const li = document.createElement('li'); li.textContent = t; ul.append(li); }
    show('consent'); $('consent-yes').onclick = () => { show('consent', false); res(true); }; $('consent-no').onclick = () => { show('consent', false); res(false); };
  }),
};

const kid = (cfg: ExtConfig, role: number, key: number): BunkerKeyId => { const id = needIdentity(cfg); return { family: id.family, chainId: id.chainId, index: id.index, role: role as 0 | 1, key }; };

async function connect() {
  setState('connecting');
  try { await refreshConfig(); await S.journal.sync(); } catch (e) { log(`cannot start: ${errText(e)}`); setState('connect-failed'); return; }
  try { S.hw = await claimHardware(); } catch (e) {
    if (e instanceof W.LockBusy) { log('another extension window owns the hardware session right now (connection through restoration): nothing was touched. Close or finish that window first.'); setState('lock-busy'); return; }
    if (e instanceof InterruptedSession) { $('interrupted-text').textContent = `${e.message}\n\n${INTERRUPTED_GUIDANCE}`; show('interrupted'); log(e.message); setState('interrupted'); return; }
    log(`cannot take the hardware session: ${errText(e)}`); setState('connect-failed'); return;
  }
  const id = needIdentity(S.cfg);
  try {
    if (id.signer === 'software') {
      if (!DEV_CHAIN_IDS.has(id.chainId)) throw new Error('the software signer is for local development chains only');
      const pw = $('password') as HTMLInputElement; try { S.opened = await openSoftware(pw.value); } finally { pw.value = ''; } // the password field never outlives the attempt, success or failure
    } else if (id.signer === 'trezor') S.opened = await openTrezor(ui, await fakeTrezorFromUrl(q));
    else S.opened = await openLedger(ui);
    log(`signer ready: ${S.opened.signer.kind}`); setState('connected');
    if (S.req.type === 'exportKey') await prepareExport();
  } catch (e) { log(`could not connect the signer: ${errText(e)}${hint(e)}`); await finish('connect-failed'); }
}

async function prepare() {
  const { cfg, journal, req } = S; const id = needIdentity(cfg);
  setState('preparing');
  try {
    await refreshConfig(); const client = S.client;
    const role = req.params.role === 'emergency' ? Role.emergency : Role.rotating;
    let exposureWarning = false;
    if (req.params.signerAddress && !isAddress(req.params.signerAddress)) throw new Error('the external signer address is not an address');
    S.external = !!req.params.signerAddress;
    if (req.type === 'addExternal') {
      // an EXTERNALLY supplied authority: only the public address; validated on the authoritative on-chain state (0), confirmed by the user's typed text on the wallet page; registered as a known external authority
      if (!req.params.confirmed) throw new Error('the typed confirmation for an external authority is missing: create the request from the wallet page');
      const a = await checkExternalAuthority(S.cfg, req.params.address!, [], client);
      if (!journal.ledger().authorities.has(a.toLowerCase())) await W.registerAuthority(journal, { address: a, origin: S.cfg.recoveryKeys?.some((k) => k.address.toLowerCase() === a.toLowerCase()) ? 'recovery-key' : 'external', label: req.params.label, account: cfg.account!, note: 'authorised with addExternal', ...(S.cfg.recoveryKeys?.some((k) => k.address.toLowerCase() === a.toLowerCase() && k.backupVerified) ? { backupVerified: true } : {}) });
    }
    const book = bookOf(S.cfg, journal); // after a possible registration above, so the review labels the new external authority
    const doPrepare = () => W.prepareNextOperation({
      client, journal, book, derive: (x) => S.opened!.signer.getAddress(x), onRecord: recordAddresses(S.cfg),
      account: cfg.account!, chainId: id.chainId, family: id.family, index: id.index, entryPoint: id.entryPoint, schedule: SCHEDULES[S.cfg.schedule]!, implementations: policyOf(S.cfg),
      fees: feesOf(S.cfg), bundlerUrl: S.cfg.bundlerUrl, role, signerAddress: req.params.signerAddress,
      onChosen: ({ exposure }) => { if (exposure && (exposure.status === 'possibly_exposed' || exposure.status === 'exposed_pending')) exposureWarning = true; },
      calls: async ({ nextIdx, derive }): Promise<Call[]> => {
        if (req.type === 'send') return [{ target: req.params.to!, value: BigInt(req.params.valueWei ?? '0'), data: req.params.data ?? '0x' }];
        if (req.type === 'addKey') { const k = req.params.key === 'next' || req.params.key === undefined ? nextIdx + 1 : req.params.key; return [encodeAddKeysCall(cfg.account!, [await derive(kid(cfg, Role.rotating, k))])]; }
        if (req.type === 'retire') return [encodeRetireKeysCall(cfg.account!, [req.params.address!])];
        if (req.type === 'addExternal') return [encodeAddKeysCall(cfg.account!, [req.params.address!])];
        return [];
      },
    });
    // another context's write between the fresh read and the conditional append (for example the service worker recording a chain observation) makes the conditional write fail with nothing written: prepare again on a fresh view (the live-derived addresses are memoised in `book`: no second device prompt)
    let plan: W.Plan | undefined;
    for (let round = 0; !plan; round++) { try { plan = await doPrepare(); } catch (e) { if (e instanceof W.JournalConflict && round < 2) { log('the journal changed in another context during preparation: preparing again on a fresh view'); continue; } throw e; } }
    // the plan the user will review is FROZEN here: signing and submission act on exactly this operation
    S.plan = plan; S.approved = Object.freeze({ hash: plan.prepared.userOpHash, plan }); S.signed = undefined;
    $('review').textContent = W.formatReview(plan.prepared.review, { signerKind: S.opened!.signer.kind, submission: `through the bundler ${S.cfg.bundlerUrl ?? '(none configured)'} or directly by the submission EOA` });
    ($('hash-out') as HTMLInputElement).value = plan.prepared.userOpHash; show('export-box');
    S.exposedWarning = exposureWarning; show('exposed-warning', exposureWarning); ($('allow-exposed') as HTMLInputElement).checked = false;
    show('external-box', S.external);
    if (S.external) log(`EXTERNAL SIGNING with ${plan.chosen.address}${plan.chosen.id ? '' : ' (an authority this wallet does not derive)'}: the wallet will not ask any signer; record the intent, export the request, sign elsewhere, import the signature.`);
    log(`prepared ${plan.prepared.userOpHash}`); setState('prepared');
  } catch (e) { log(`could not prepare: ${errText(e)}`); await finish('prepare-failed'); }
}

/** the operation was reviewed only if it is the very one this window prepared and froze */
const approvedOk = (): Approved | undefined => (S.approved && S.plan === S.approved.plan && S.approved.plan.prepared.userOpHash === S.approved.hash ? S.approved : undefined);

async function release() { log('releasing the device on request (nothing was signed in this session)'); await finish('released'); if (S.plan) log('the prepared operation stays in the journal as "prepared" with its replacement-key reservation; abandon it, or connect again to prepare and sign it.'); }

async function abandon() {
  const hash = S.approved?.hash;
  let verdict = 'nothing was signed'; let next: State = 'abandoned';
  if (hash) {
    try {
      await S.journal.sync(); const rec = S.journal.ledger().ops.get(hash);
      if (rec && rec.status === 'prepared' && rec.signingAttempts.length === 0 && !rec.signature) await S.journal.append('op.abandoned', { userOpHash: hash }, { expectedLength: S.journal.length() }); // decided on the fresh view, written compare-and-append
      else { verdict = `NOT recorded as abandoned: the journal says this operation is "${rec?.status ?? 'unknown'}" with ${rec?.signingAttempts.length ?? '?'} signing attempt(s). It is not an unsigned operation, and this window makes no claim that nothing was signed`; next = 'ended'; }
    } catch (e) { verdict = `could not record the abandonment (${errText(e)}); the operation stays "prepared" in the journal`; next = 'ended'; }
  }
  await finish(next); log(verdict);
}

/** EXTERNAL SIGNING, step 1: the signing INTENT is made durable (compare-and-append, preflight on a fresh view), and only then is the unsigned request shown and downloaded. */
async function exportExternal() {
  const a = approvedOk(); if (!a || !S.external) { log('refused: there is no reviewed operation prepared for external signing in this window'); return; }
  try {
    await refreshConfig();
    const req = await W.beginExternalSigning(S.client, S.journal, a.plan.prepared, { locks: locks() });
    const text = `${JSON.stringify(req, null, 2)}\n`; ($('external-request') as HTMLTextAreaElement).value = text; download(`external-signing-${a.hash.slice(2, 12)}.json`, text);
    log(`signing intent recorded; unsigned request exported (hash ${a.hash}). The authority ${a.plan.chosen.address} is recorded as possibly exposed: the wallet cannot know whether a signature gets produced. Sign the 32-byte hash with personal_sign elsewhere, then paste the signature below.`);
    await releaseAll(); setState('external-pending');
  } catch (e) {
    const m = e instanceof W.PreflightError || e instanceof W.JournalConflict || e instanceof W.JournalNotDurable || e instanceof W.JournalWriteError || e instanceof W.WitnessDegraded;
    log(`${m ? 'nothing was exported and no intent was recorded' : 'could not export'}: ${errText(e)}`); await finish('preflight-refused');
  }
}
/** EXTERNAL SIGNING, step 2: verify (canonical hash, 65 bytes, v, recovered authority == the expected ACTIVE authority, unchanged operation) and persist the signature BEFORE anything may be submitted. */
async function importSignature() {
  const a = approvedOk(); if (!a || !S.external) { log('refused: no external-signing request in this window'); return; }
  try {
    await refreshConfig(); const id = needIdentity(S.cfg);
    const input = W.parseSignatureInput(($('sig-in') as HTMLTextAreaElement).value);
    S.signed = await W.importExternalSignature(S.client, S.journal, a.hash, input, { chainId: id.chainId, account: S.cfg.account!, entryPoint: id.entryPoint, implementations: policyOf(S.cfg), locks: locks() });
    ($('sig-in') as HTMLTextAreaElement).value = '';
    log(`signature ACCEPTED for ${a.hash}: it recovers to the expected active authority ${a.plan.chosen.address}, the operation is unchanged, and it was saved to the journal before anything is submitted.`); setState('signed');
  } catch (e) {
    if (e instanceof W.SignaturePersistError) { ($('emergency-sig') as HTMLTextAreaElement).value = e.signature; show('persist-fail'); log(`${errText(e)}`); setState('persist-failed'); return; }
    log(`signature NOT accepted: ${errText(e)}`); // state unchanged: another signature can be pasted
  }
}

// ---- export of a derived key (software test signer, development chains only): encrypted keystore, then the SAVED file is verified by selecting it again
async function prepareExport() {
  const { cfg, req } = S; const id = needIdentity(cfg);
  try {
    if (id.signer !== 'software' || !DEV_CHAIN_IDS.has(id.chainId) || !(S.opened?.signer instanceof W.SoftwareSeedSigner)) throw new Error('only the software TEST signer on a development chain can export a derived key; a hardware signer never exports a private key, seed, xpub or chain code');
    if (req.params.role !== 'emergency') throw new Error('this window exports the EMERGENCY authority only (a rotating key needs the CLI with --allow-rotating)');
    const key = Number(req.params.key); if (!Number.isInteger(key) || key < 0) throw new Error('the key index is not a non-negative integer');
    const kidv = kid(cfg, Role.emergency, key); const path = bunkerPathString(kidv); const address = await S.opened.signer.getAddress(kidv);
    const recorded = cfg.addresses[path]; if (recorded && recorded.toLowerCase() !== address.toLowerCase()) throw new Error(`the key derived for ${path} is ${address} but this wallet's records say ${recorded}: a different seed than the one this wallet was set up with. Nothing was exported`);
    let st: number | undefined; try { st = await W.readKeyState(S.client, cfg.account!, address); } catch { /* unknown */ }
    const neverAuthorised = !recorded && !st;
    if (neverAuthorised && req.params.allowUnauthorized !== true) throw new Error(`${address} (${path}) is neither in this wallet's records nor known to the account on chain: it cannot be shown to be the key you intend. Refusing. To export a key that was never authorised (to authorise it later), request that explicitly on the wallet page ("allow a never-authorised key")`);
    const raw = req.params.raw === true;
    S.exportPlan = { id: kidv, address, path, role: 'emergency', raw, neverAuthorised };
    show('ek-keystore-ui', !raw); show('ek-keystore-ui2', !raw); show('ek-raw-verify-ui', raw); show('ek-unauth-box', neverAuthorised);
    ($('ek-confirm-label') as HTMLElement).textContent = raw ? 'type exactly "export raw key"' : 'type exactly "export"';
    ($('export-key') as HTMLButtonElement).textContent = raw ? 'Show the UNPROTECTED raw private key once' : 'Write the encrypted keystore (download)';
    $('export-key-summary').textContent = `address     ${address}\naccount     ${cfg.account}  (chain ${id.chainId})\nrole        emergency, key index ${key}\nderivation  ${path}\nrecorded    ${recorded ? 'yes, matches the derived address' : 'no record (the account state is the only evidence)'}\non chain    ${st === 1 ? 'ACTIVE' : st === 2 ? 'RETIRED' : 'never authorised (state 0)'}${neverAuthorised ? '\n\nNEVER AUTHORISED: this key is NOT an authority of this account (it is not recorded and the account does not know it). Exporting it does not make it one; if you authorise it later, it is a key derived from the same seed as this signer (availability, not protection against a seed compromise).' : ''}${raw ? '\n\nRAW EXPORT (explicitly requested): the UNPROTECTED private key will be shown ONCE in a read-only field. Anyone who sees it controls the key. It is not stored, not copied to the clipboard and not logged. The encrypted keystore is the safer default.' : ''}\n\nSame-seed keys protect against LOSS of the signer, not against COMPROMISE of its seed: a key derived from the same seed falls with it. For protection against a compromised seed use an independent authority (wallet page, section 7).\nExporting is NOT recorded as an on-chain exposure and the wallet cannot vouch for the confidentiality of the copy. The key is never displayed.`;
    setState('export-ready');
  } catch (e) { log(`cannot export: ${errText(e)}`); await finish('connect-failed'); }
}
async function exportKey() {
  const plan = S.exportPlan; const sw = S.opened?.signer; if (!plan || !(sw instanceof W.SoftwareSeedSigner)) { log('refused: nothing to export in this window'); return; }
  const pw = ($('ek-pw') as HTMLInputElement).value; const pw2 = ($('ek-pw2') as HTMLInputElement).value; ($('ek-pw') as HTMLInputElement).value = ''; ($('ek-pw2') as HTMLInputElement).value = '';
  const typed = ($('ek-confirm') as HTMLInputElement).value; ($('ek-confirm') as HTMLInputElement).value = '';
  const want = plan.raw ? 'export raw key' : 'export';
  if (typed !== want) { log(`refused: type exactly "${want}" to confirm`); return; }
  if (plan.neverAuthorised && !($('ek-unauth-ack') as HTMLInputElement).checked) { log('refused: tick the acknowledgement that this key is NOT an authority of this account'); return; }
  if (!plan.raw && (!pw || pw !== pw2)) { log('refused: the two passwords are empty or differ'); return; }
  const key = sw.exportPrivateKey(plan.id);
  try {
    if (plan.raw) { clearRaw(); rawHeld = key.slice(); ($('ek-raw-out') as HTMLTextAreaElement).value = W.formatRawKey(key); show('ek-raw-box'); }
    else {
      const { json } = W.encryptKeystore(key, pw, { account: S.cfg.account, chainId: needIdentity(S.cfg).chainId, role: plan.role, path: plan.path, createdAt: new Date().toISOString() });
      plan.keystore = json; ($('ek-out') as HTMLTextAreaElement).value = json; download(`bunker-emergency-key-${plan.address.slice(2, 10)}.json`, json);
    }
  } finally { W.wipe(key); }
  try { await W.recordExport(S.journal, { kind: plan.raw ? 'raw' : 'keystore', source: 'software-derived', address: plan.address, account: S.cfg.account, role: plan.role, path: plan.path, verified: false }); } catch (e) { log(`the export record could not be written (${errText(e)})`); }
  await releaseAll(); // the seed is dropped from this window now: only the exported copy remains
  log(plan.raw ? 'the RAW key is displayed once below. Write it down or store it offline, then press "I have saved it": it is cleared from this window. Then paste the saved copy into the verification field to confirm it derives the expected address. The seed was released from this window.'
    : 'the encrypted keystore was written (downloaded). Now select the DOWNLOADED file below and enter its password to verify the saved backup. The seed was released from this window.'); setState('export-written');
}
async function verifyExport() {
  const plan = S.exportPlan; if (!plan) return;
  try {
    let a: string;
    if (plan.raw) {
      const t = ($('ek-verify-raw') as HTMLInputElement).value; ($('ek-verify-raw') as HTMLInputElement).value = '';
      if (!t.trim()) { log('paste the raw key you saved first'); return; }
      const k = W.parseRawKey(t); try { a = privateKeyToAddress(bytesToHex(k)); } finally { W.wipe(k); }
    } else {
      const f = ($('ek-file') as HTMLInputElement).files?.[0]; const pw = ($('ek-verify-pw') as HTMLInputElement).value; ($('ek-verify-pw') as HTMLInputElement).value = '';
      if (!f) { log('select the downloaded keystore file first'); return; }
      a = W.keystoreAddress(await f.text(), pw);
    }
    if (a.toLowerCase() !== plan.address.toLowerCase()) throw new Error(`the ${plan.raw ? 'value' : 'file'} ${plan.raw ? 'derives' : 'decrypts to'} ${a}, not ${plan.address}`);
    await W.recordExport(S.journal, { kind: plan.raw ? 'raw' : 'keystore', source: 'software-derived', address: plan.address, account: S.cfg.account, role: plan.role, path: plan.path, verified: true });
    clearRaw();
    $('result').textContent = `VERIFIED: the ${plan.raw ? 'raw key you saved' : 'file you saved'} ${plan.raw ? 'derives' : 'decrypts to'} ${plan.address} (${plan.path}). Keep it ${plan.raw ? '' : 'and its password '}somewhere independent of this browser.`; setState('export-done');
  } catch (e) { log(`verification failed: ${errText(e)}. The copy is not (yet) a verified backup; try again or export again.`); }
}

async function sign() {
  const a = approvedOk(); if (!a || !S.opened) { log('refused: there is no reviewed operation to sign in this window'); return; }
  const { journal, opened } = S; const key = a.plan.chosen.address; const hash = a.hash;
  setState('signing'); log(S.opened?.signer.kind === 'software' ? 'signing with the software signer (no hardware device is involved; there is nothing to approve on a device)' : 'asking the device: approve or reject there');
  const attemptsBefore = journal.ledger().ops.get(hash)?.signingAttempts.length ?? 0;
  let intentCommitted = false; let outcome: { state: State; msg: string } | undefined;
  try {
    await refreshConfig();
    S.signed = await W.signPrepared(S.client, journal, opened.signer, a.plan.prepared, { locks: locks(), conflictRetries: 2, onStep: async (step) => { if (step === 'intent-committed') intentCommitted = true; await crashPoint(q, step); } });
  } catch (e) {
    await journal.sync().catch(() => undefined);
    const recorded = (journal.ledger().ops.get(hash)?.signingAttempts.length ?? 0) > attemptsBefore; // did a signing INTENT get recorded by this attempt?
    if (e instanceof W.LockBusy) outcome = { state: 'lock-busy', msg: 'another signing session for this account is in progress in another window: nothing was signed and the device was not asked' };
    else if (e instanceof W.JournalConflict) outcome = { state: 'conflict', msg: `the journal changed in another context after the operation was prepared: NOTHING WAS SIGNED and the device was not asked. Prepare again. (${errText(e)})` };
    else if (e instanceof W.SignaturePersistError) { ($('emergency-sig') as HTMLTextAreaElement).value = e.signature; show('persist-fail'); outcome = { state: 'persist-failed', msg: `${errText(e)}\nNothing was disclosed. Do not ask the device again for this operation until the journal is healthy; the key stays recorded as possibly exposed.` }; }
    else if (e instanceof W.WitnessDegraded) outcome = { state: 'storage-error', msg: `${errText(e)}\nNothing was signed and the device was not asked (an intent may be recorded: check the wallet page).` };
    else if (e instanceof W.JournalNotDurable || e instanceof W.JournalWriteError) outcome = { state: 'storage-error', msg: recorded ? `the journal could not be (re)verified after the signing intent was written: an intent IS recorded and the key is recorded as POSSIBLY EXPOSED. The device was NOT asked. ${errText(e)}` : `the signing intent could not be saved durably: NOTHING WAS SIGNED and the device was not asked. ${errText(e)}` };
    else if (e instanceof W.PreflightError) outcome = { state: 'preflight-refused', msg: `${errText(e)}\nNothing was signed and the device was not asked.` };
    else if (e instanceof W.SignerCancelled) outcome = { state: 'rejected', msg: W.rejectionText(journal.ledger(), hash, 'the device', key) };
    else if (e instanceof W.SignatureMismatch) outcome = { state: 'unusable', msg: `THE DEVICE ANSWERED, BUT THE SIGNATURE IS NOT FROM THE EXPECTED KEY: ${errText(e)}. Nothing was submitted; key ${key} stays recorded as possibly exposed.` };
    else if (!intentCommitted && !recorded) outcome = { state: 'preflight-refused', msg: `signing could not start: ${errText(e)}. Nothing was signed and the device was not asked.` };
    else outcome = { state: 'unknown-outcome', msg: `signing failed with an UNKNOWN outcome (${errText(e)}). A signature may exist; key ${key} is recorded as POSSIBLY EXPOSED and the operation as signing_unresolved. Nothing is submitted.` };
  }
  if (outcome) { log(outcome.msg); await finish(outcome.state); return; }
  log(`signed: ${hash} (saved to the journal before anything else)`);
  await releaseAll(); // the last hardware interaction is over: restore a Trezor's Strict NOW, before submission (a cleanup problem is reported, the signing outcome stays "signed")
  setState('signed');
}

let monGen = 0;
/** Poll for inclusion WITHOUT holding the action lock (a submission has been made; the user may retransmit, export or close). A newer poll or a newer action supersedes this one. */
async function monitor(): Promise<void> {
  const { cfg, client, journal } = S; const hash = S.approved?.hash; if (!hash) return;
  const gen = ++monGen; setState('monitoring'); const policy = policyOf(cfg);
  for (let i = 0; i < 45 && gen === monGen; i++) {
    const o = await W.reconcile(client, journal, hash, finalityOf(cfg), policy).catch((e) => { log(`reconcile: ${errText(e)}`); return undefined; });
    if (gen !== monGen) return;
    if (o?.included) {
      $('result').textContent = `INCLUDED in block ${o.inclusionBlock}; execution ${o.executionSucceeded ? 'SUCCEEDED' : 'REVERTED'}; signing key ${o.signerState === 2 ? 'RETIRED' : o.signerState === 1 ? 'ACTIVE' : '?'}; ${o.retiredFinal ? 'confirmed (depth heuristic, NOT protocol finality)' : 'observed at the tip only'}`;
      if (state === 'monitoring') setState('included'); return;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (gen === monGen && state === 'monitoring') { $('result').textContent = 'not included yet: it stays in the journal; retransmit or reconcile from the wallet page'; setState('pending'); }
}

/** submission always concerns exactly the operation reviewed and signed in this window */
function submittable(): { signed: W.SignedUserOp; hash: Hex } | undefined {
  const a = approvedOk(); const id = needIdentity(S.cfg);
  if (!a || !S.signed || W.opHash(S.signed, id.chainId, id.entryPoint).toLowerCase() !== a.hash.toLowerCase()) { log('refused: the signed operation is not the one that was reviewed in this window'); return undefined; }
  return { signed: S.signed, hash: a.hash };
}
const journal0 = (): W.ExposureJournal => S.journal;
async function submit(kind: Action) {
  const sub = submittable(); if (!sub) return;
  const prevState: State = state === 'monitoring' ? 'monitoring' : state === 'pending' ? 'pending' : 'signed'; monGen++; setState('submitting');
  const attemptsOf = () => journal0().ledger().ops.get(sub.hash)?.attempts.length ?? 0; const before = attemptsOf();
  try {
    await refreshConfig(); const { cfg, journal } = S; const client = crashAroundSend(S.client, q); const id = needIdentity(cfg);
    if (kind === 'submit-bundler') {
      const r = await W.sendToBundler({ journal, url: cfg.bundlerUrl!, signed: sub.signed, chainId: id.chainId, entryPoint: id.entryPoint, fetchImpl: async (...a) => { await crashPoint(q, 'during-submit'); return fetch(...a); } });
      log(r.ok ? 'submission attempted → ACCEPTED by the bundler (an acceptance only; nothing is included yet)' : `submission ${r.kind === 'rejected' ? 'REJECTED' : 'FAILED, outcome unknown'}: ${r.error}. The signature may have been disclosed: treat the key as exposed; retransmit without a new signature.`);
    } else if (kind === 'retransmit-direct') {
      // the identical stored bytes: NO unlock of the submission EOA, no device, no new signature
      const r = await W.retransmitDirect({ client, journal, signed: sub.signed, chainId: id.chainId, entryPoint: id.entryPoint, locks: locks(), expectedEoa: await eoaAddress(), finality: finalityOf(cfg), implementations: policyOf(cfg) });
      log(r.sent ? `the IDENTICAL outer transaction was retransmitted: ${r.txHash} (nonce ${r.outerNonce})` : `not retransmitted: ${r.skipped}`);
    } else {
      const pwEl = $('eoa-password') as HTMLInputElement; let eoa; try { eoa = await unlockEoa(pwEl.value); } finally { pwEl.value = ''; } // in this page's memory only, for this call; the field never outlives the attempt
      const outer = [...(journal.ledger().ops.get(sub.hash)?.attempts ?? [])].reverse().find((x) => x.channel === 'direct' && x.outer)?.outer;
      const r = await W.sendDirect({ client, journal, eoa, signed: sub.signed, chainId: id.chainId, entryPoint: id.entryPoint, schedule: SCHEDULES[cfg.schedule]!, finality: finalityOf(cfg), implementations: policyOf(cfg), fees: feesOf(cfg), locks: locks(),
        ...(kind === 'replace-outer' ? { replaceOuter: outer ? { nonce: outer.nonce, maxFeePerGas: outer.maxFeePerGas, maxPriorityFeePerGas: outer.maxPriorityFeePerGas } : (() => { throw new Error('there is no outer transaction of ours to replace'); })() } : {}) });
      log(r.sent ? `handleOps sent by the submission EOA: ${r.txHash} (nonce ${r.outerNonce})` : `not sent: ${r.skipped}`);
    }
  } catch (e) { log(`submission problem: ${errText(e)}`); }
  await S.journal.sync().catch(() => undefined);
  if (attemptsOf() === before) { log('(nothing was submitted: no submission attempt was recorded)'); setState(prevState); return; } // a failed unlock or a refusal before any attempt: back to where we were, no polling
  void monitor(); // the action lock is released now; inclusion is polled in the background
}

async function exportUnsigned() {
  const hash = S.approved?.hash; if (!hash) { log('there is no operation to export'); return; }
  await S.journal.sync(); const text = unsignedJson(S.journal, hash); // no signature exists in this file; nothing is signed, authorised or disclosed by exporting
  ($('export-out') as HTMLTextAreaElement).value = text; download(`op-${hash.slice(2, 12)}-unsigned.json`, text); show('verify-help'); $('verify-help').textContent = VERIFY_HELP;
  try { await navigator.clipboard.writeText(hash); log('canonical userOpHash copied to the clipboard'); } catch { log('(clipboard not available: the hash is in the box above)'); }
  log(`unsigned operation exported (${hash}). It contains NO signature.`);
}
async function exportSigned() {
  const hash = S.approved?.hash; if (!hash || !S.signed) { log('there is no signed operation in this window'); return; }
  if (!($('export-ack') as HTMLInputElement).checked) { log('refused: tick the acknowledgement first. A signed operation authorises effects that have not happened yet and its signature may expose a still-active public key: keep the file private and never upload it'); return; }
  await S.journal.sync(); const text = signedJson(S.journal, hash);
  ($('export-out') as HTMLTextAreaElement).value = text; download(`op-${hash.slice(2, 12)}-SIGNED.json`, text); log('SIGNED operation exported: it carries a real signature. Do not paste it into a website.');
}

async function deploy() {
  setState('deploying');
  try {
    await refreshConfig(); const { cfg, client, journal } = S; const id = needIdentity(cfg); const p = cfg.pendingDeploy; if (!p) throw new Error('no deployment is planned: connect first');
    const pwEl = $('deploy-password') as HTMLInputElement; const pw = pwEl.value; pwEl.value = ''; // cleared as soon as it is read
    const code = await client.getCode({ address: p.account });
    if (!code || code === '0x') {
      const eoa = await unlockEoa(pw); W.assertNotBunkerAuthority(eoa.address, [p.rot, p.emg]);
      // every transaction of the submission EOA: one lock, one nonce policy, the exact bytes journalled before sending
      const r = await W.sendEoaTx({ client: crashAroundSend(client, q), journal, eoa, chainId: id.chainId, purpose: 'deploy', to: id.factory, data: encodeFunctionData({ abi: W.factoryAbi, functionName: 'createAccount', args: [[p.rot, p.emg], p.salt] }), locks: locks() });
      await W.requireReceipt(client, r.txHash, 'deployment'); await crashPoint(q, 'deploy-mined');
      log(`deployment transaction ${r.txHash} mined`);
    } else log('the account already exists on chain: verifying and binding it');
    await bindDeployedAccount(client, journal, (await loadConfig())!, p);
    $('result').textContent = `deployed ${p.account}; both keys read back as active; bound to this wallet`; setState('deployed');
  } catch (e) { log(`deploy failed: ${errText(e)}. If a transaction was sent, reload this window: an interrupted deployment is resumed from the journal and the chain.`); setState('deploy-failed'); }
}
async function deriveForDeploy() {
  const { cfg, client } = S; const id = needIdentity(cfg);
  try {
    const rot = await S.opened!.signer.getAddress(kid(cfg, Role.rotating, 0));
    // an EXTERNALLY supplied emergency authority replaces the derived emergency key: only its public address (no derivation, no secret, no signature from it)
    const extArg = S.req.params.emergencyAddress;
    if (extArg && !S.req.params.confirmed) throw new Error('the typed confirmation for the external emergency authority is missing: create the request from the wallet page');
    const emg = extArg ? await checkExternalAuthority(cfg, extArg, [rot]) : await S.opened!.signer.getAddress(kid(cfg, Role.emergency, 0));
    await releaseAll(); // the device is not needed any more: restore, then release
    const plan = await planDeployment(client, cfg, rot, emg);
    const cost = await estimateDeployment(client, cfg, rot, emg, (await eoaAddress()) as Address | undefined).catch((e) => `could not estimate the deployment cost: ${errText(e)}`);
    $('review').textContent = `rotating key  ${rot}  ${bunkerPathString(kid(cfg, Role.rotating, 0))}\n${extArg ? `EXTERNAL emergency authority ${emg}${S.req.params.label ? ` "${S.req.params.label}"` : ''}  (supplied by you: no derivation path, no key held or requested by this wallet; the account address is not recomputable from the seed alone: keep the recovery descriptor)` : `emergency key ${emg}  ${bunkerPathString(kid(cfg, Role.emergency, 0))}`}\naccount       ${plan.account}  (factory ${id.factory})\n${typeof cost === 'string' ? cost : `\nDEPLOYMENT TRANSACTION (paid by the submission EOA ${cost.payer ?? '(none created yet)'}${cost.payerBalance !== undefined ? `, balance ${formatEther(cost.payerBalance)} ETH` : ''}):\n  estimated gas ${cost.gasEstimate}, authorized gas limit ${cost.gasLimit}\n  fee cap ${cost.maxFeePerGas} wei/gas (priority ${cost.maxPriorityFeePerGas}, current base fee ${cost.baseFee})\n  expected cost ≈ ${formatEther(cost.expectedFeeWei)} ETH; MAXIMUM AUTHORIZED FEE ${formatEther(cost.maxFeeWei)} ETH${cost.payerBalance !== undefined && cost.payerBalance < cost.maxFeeWei ? '\n  WARNING: the submission EOA balance is below the maximum authorized fee' : ''}\n  (estimates; the figures are recomputed when the transaction is built)`}`;
    // persisted BEFORE the deployment transaction exists: an interruption between deployment and binding is resumable
    await (await import('../common/ctx.ts')).updateConfig((c) => { if (c.account) throw new Error('this wallet already has an account'); c.pendingDeploy = { account: plan.account, salt: plan.salt, rot, emg, ...(extArg ? { emgExternal: true, emgLabel: S.req.params.label } : {}) }; });
    setState('deploy-ready');
  } catch (e) {
    // nothing was planned or persisted yet (the plan is written only after BOTH keys were derived): release everything and return to the retryable state, so Connect starts over
    // from the top (fresh configuration, journal and chain checks, a new hardware-session lock, a new device session). No earlier plan, approval or authorization is reused.
    log(`could not derive the initial keys: ${errText(e)}${hint(e)}`); await finish('connect-failed');
  }
}

async function main() {
  try {
    const cfg = await loadConfig(); if (!cfg?.identity) { log('the wallet is not initialised: open the wallet page and initialise it first'); setState('error'); return; }
    let journal: W.ExposureJournal;
    try { journal = await openJournal(cfg); } catch (e) {
      if (isRecovery(e)) { log(`${errText(e)}\nThe signing history of this wallet cannot be trusted, so NOTHING can be signed from this installation. Open the wallet page: restore the journal from an export, or use independent recovery (docs/EXTENSION.md, "Recovery-required").`); setState('recovery-required'); return; }
      log(`the journal storage is unavailable (${errText(e)}): nothing can be signed`); setState('journal-unavailable'); return;
    }
    applyStorageFaults(journal.store as never, q, W.JournalWriteError as never);
    crashBeforeAppend(journal.store as never, q, 'submit.attempt', 'before-outer-persist');
    conflictBeforeIntent(journal.store as never, q, async () => { const o = await W.IdbStore.open(indexedDB, 'bunker-journal', { mode: 'open', journalId: cfg.journalId }); try { await o.append('test.note', { from: 'another context' }); } finally { o.close(); } });
    const req = await kvGet<Req>(`req:${q.get('req')}`); if (!req) { log('unknown request'); setState('error'); return; }
    if (req.walletId && req.walletId !== cfg.walletId) { log('this request was created for a different wallet identity: refused'); setState('error'); return; }
    let client: W.Client;
    try { client = await verifiedClient(cfg); } catch (e) { log(`the configured RPC is not this wallet's chain, or is unreachable: ${errText(e)}`); setState('error'); return; }
    S = { cfg, journal, client, req };
    await journal.sync();
    log(`request ${req.id}: ${req.type}   chain ${needIdentity(cfg).chainId}   signer ${needIdentity(cfg).signer}`);
    if (req.type === 'deploy') {
      show('step-deploy'); show('step-prepare', false); show('step-sign', false); show('step-submit', false);
      const resumed = await resumeDeployment(client, journal, cfg).catch((e) => `could not resume the pending deployment: ${errText(e)}`); if (resumed) log(resumed);
    } else if (!cfg.account) { log('this wallet has no account yet: deploy it first'); setState('error'); return; }
    if (req.type === 'exportKey') { show('step-prepare', false); show('step-sign', false); show('step-submit', false); show('export-key-box'); }
    for (const [id, a] of Object.entries(BUTTON)) { const b = document.getElementById(id); if (!b) continue; b.onclick = () => void act(a, async () => {
      if (a === 'connect') { await connect(); if (S.opened && req.type === 'deploy') await deriveForDeploy(); } else if (a === 'export-external') await exportExternal(); else if (a === 'import-signature') await importSignature(); else if (a === 'export-key') await exportKey(); else if (a === 'verify-export') await verifyExport(); else if (a === 'prepare') await prepare(); else if (a === 'sign') await sign(); else if (a === 'release') await release();
      else if (a === 'abandon') await abandon(); else if (a === 'deploy') await deploy(); else if (a === 'export-unsigned') await exportUnsigned(); else if (a === 'export-signed') await exportSigned();
      else if (a === 'ack-interrupted') { await acknowledgeMarker(); show('interrupted', false); log('acknowledged: the interrupted-session marker was cleared'); setState('idle'); }
      else await submit(a);
    }); }
    ($('allow-exposed') as HTMLInputElement).onchange = syncUi;
    ($('ek-raw-saved') as HTMLButtonElement).onclick = () => { clearRaw(); log('the raw key was cleared from this window'); };
    window.addEventListener('pagehide', clearRaw);
    window.addEventListener('beforeunload', (ev) => { if (S.opened || busy === 'sign') { ev.preventDefault(); ev.returnValue = ''; } });
    setState('idle');
  } catch (e) { log(`error: ${errText(e)}`); setState('error'); }
}
void main();
void formatEther; void short; void bookOf; void createWalletClient; void http; void defineChain;
