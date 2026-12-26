// The wallet page: identity and operational configuration, vault creation, requests, state, per-operation actions, journal export/import and RECOVERY. It holds NO signer. Operations that need
// a device or a decrypted seed run in the signing window it opens; the only secret it can decrypt is the submission EOA (deposit, replacement), in memory, on an explicit password entry.
import { defineChain, keccak256, parseEther, formatEther, getAddress, isAddress, toBytes, type Address, type Hex } from 'viem';
import { generateMnemonic, english } from 'viem/accounts';
import { recoverTransactionAddress } from 'viem';
import { bunkerPathString } from '@bunker/core';
import { W, bookOf, clientOf, feesOf, finalityOf, isRecovery, loadConfig, locks, needIdentity, openJournal, policyOf, SCHEDULES, short, validatorFor, verifiedClient, DEV_CHAIN_IDS, type ExtConfig } from '../common/ctx.ts';
import { kvPut } from '../common/db.ts';
import { createEoa, eoaAddress, unlockEoa } from '../common/vault-eoa.ts';
import { reconcileTick } from '../common/tick.ts';
import { acknowledgeMarker, INTERRUPTED_GUIDANCE, readMarker } from '../common/hwsession.ts';
import { depositData, describeFactory, initializeWallet, parseExport, restoreJournal, retransmitAux, saveDraft, saveOperational, resumeDeployment } from '../common/wallet.ts';
import { download, signedJson, unsignedJson, VERIFY_HELP } from '../common/exports.ts';
import { checkExternalAuthority, createRecoveryKey, descriptorText, verifyRecoveryBackup } from '../common/recovery.ts';
import { TEST } from '../common/test-hooks.ts';
import { authorizeLedger, authorizeTrezor, listAuthorized, revoke } from '../common/hwauth.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const val = (id: string) => ($(id) as HTMLInputElement).value.trim();
const log = (t: string) => { $('log').textContent += `${t}\n`; };
const errText = (e: unknown) => (e as Error)?.message ?? String(e);
const setState = (s: string) => { document.body.dataset.state = s; };
const guard = (name: string, fn: () => Promise<unknown>) => () => void fn().catch((e) => log(`${name}: ${errText(e)}`));
/** Read a password field and empty it immediately (success or failure): the value lives in a local variable only until the operation that needs it has used it. Page JavaScript offers no guarantee that memory is zeroized. */
const takePw = (id: string): string => { const el = $(id) as HTMLInputElement; const v = el.value; el.value = ''; return v; };
const clearPws = (...ids: string[]) => ids.forEach((id) => { ($(id) as HTMLInputElement).value = ''; });

async function origins(urls: Array<string | undefined>): Promise<void> {
  // production builds request access to exactly the configured endpoints (a user gesture is in progress); test builds carry static host permissions
  const o = urls.filter(Boolean).map((u) => `${new URL(u!).origin}/*`);
  if (o.length && !(await chrome.permissions.contains({ origins: o }))) { if (!(await chrome.permissions.request({ origins: o }))) throw new Error('access to the configured endpoints was not granted'); }
}
const draftForm = () => ({ chainId: Number(val('chainId')), rpcUrl: val('rpcUrl'), bundlerUrl: val('bundlerUrl') || undefined, factory: getAddress(val('factory')), family: Number(val('family')), index: Number(val('index')), signer: val('signer') as 'software' | 'trezor' | 'ledger', schedule: val('schedule') as 'prague' | 'eip8037', finalityDepth: Number(val('finalityDepth')) || undefined, implementations: val('implementations').split(',').map((x) => x.trim()).filter(Boolean).map((x) => getAddress(x)) });

async function openRequest(type: string, params: Record<string, unknown>) {
  const cfg = await loadConfig(); needIdentity(cfg); if (type !== 'deploy' && !cfg!.account) throw new Error('deploy the account first');
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await kvPut(`req:${id}`, { id, type, params, walletId: cfg!.walletId, rev: cfg!.rev }); // the request names the wallet it was created for
  await chrome.windows.create({ url: chrome.runtime.getURL(`sign.html?req=${id}${TEST && location.search ? `&${location.search.slice(1)}` : ''}`), type: 'popup', width: 900, height: 900 });
  log(`signing window opened for request ${id}`);
}

const retransmitBundlerAll = async () => {
  const cfg = (await loadConfig())!; const id = needIdentity(cfg); const journal = await openJournal(cfg);
  try {
    await journal.sync(); let n = 0;
    for (const o of journal.ledger().ops.values()) {
      if (!o.signature || o.inclusion || ['void_signer_retired', 'finalized', 'included', 'included_reverted_execution'].includes(o.status)) continue;
      const r = await W.sendToBundler({ journal, url: cfg.bundlerUrl!, signed: W.loadSigned(journal, o.userOpHash), chainId: id.chainId, entryPoint: id.entryPoint }); n++;
      log(`${short(o.userOpHash)} retransmitted through the bundler (the SAME signature, no device): ${r.ok ? 'accepted' : `${r.kind}: ${r.error}`}`);
    }
    if (!n) log('nothing to retransmit');
  } finally { journal.store.close(); }
};

/**
 * What this wallet knows about ONE outer (handleOps) transaction, separated into the four things that must not be confused: whether an RPC accepted it, whether it was included,
 * the receipt status of the OUTER transaction (the operation's own execution result is separate), and whether retransmission / replacement is possible right now.
 */
async function outerReport(client: W.Client, led: ReturnType<W.ExposureJournal['ledger']>, o: { attempts: Array<{ ok?: boolean; kind?: string; outer?: { txHash: Hex; nonce: number; raw?: Hex; from?: Address } }> }, outer: { txHash: Hex; nonce: number; raw?: Hex; from?: Address }): Promise<string[]> {
  const same = o.attempts.filter((a) => a.outer?.txHash === outer.txHash);
  const accepted = same.some((a) => a.ok); const unknown = same.some((a) => a.ok === undefined || a.kind === 'unknown' || a.kind === 'transport'); const refused = same.some((a) => a.ok === false && a.kind === 'rejected');
  const out: string[] = [`outer tx ${outer.txHash} nonce ${outer.nonce}${outer.from ? ` recorded from ${outer.from}` : ''}${outer.raw ? '' : ' (no stored bytes: older journal)'}`];
  out.push(`  RPC acceptance: ${accepted ? 'accepted by an RPC at least once' : refused && !unknown ? 'refused by the RPC' : same.length ? 'no acceptance recorded (an unknown outcome means it MAY be in the network)' : 'no send recorded'}`);
  let rc: { status: string; blockNumber: bigint } | undefined; try { rc = await client.getTransactionReceipt({ hash: outer.txHash }); } catch { /* not mined, or this RPC does not know it */ }
  out.push(rc ? `  inclusion: mined in block ${rc.blockNumber}; outer receipt status ${rc.status} (this is the handleOps transaction, not the operation's execution result)` : '  inclusion: no receipt on the configured RPC (not mined, or unknown to this RPC)');
  let can = 'unknown';
  if (rc) can = 'neither: it is mined; reconcile';
  else if (!outer.raw) can = 'neither: this record has no stored bytes, so its sender cannot be established and it can only be reconciled';
  else { try { const sender = await recoverTransactionAddress({ serializedTransaction: outer.raw as never }); const used = await client.getTransactionCount({ address: sender, blockTag: 'latest' }); can = used > outer.nonce ? `neither: nonce ${outer.nonce} is already consumed on chain (count ${used}); reconcile` : `identical retransmission possible (no unlock); higher-fee replacement possible only if the stored bytes recover to this wallet's submission EOA (checked again under the lock; sender recovered from the bytes: ${sender})`; } catch (e) { can = `could not check the nonce: ${errText(e)}`; } }
  out.push(`  retransmit / replace now: ${can}`);
  void led; return out;
}

let loadedRev = 0; // the configuration revision the form on screen was loaded at: a save made from a stale form is refused
async function render() {
  let cfg: ExtConfig | undefined;
  try { cfg = await loadConfig(); loadedRev = cfg?.rev ?? 0; } catch (e) { $('state').textContent = errText(e); setState('error'); return; }
  const eoa = await eoaAddress(); $('eoa-address').textContent = eoa ?? '(none)';
  const marker = await readMarker(); $('interrupted').hidden = !marker; if (marker) $('interrupted-text').textContent = `${marker.device}, ${marker.phase}, since ${new Date(marker.startedAt).toISOString()}: ${marker.note}\n\n${INTERRUPTED_GUIDANCE}`;
  const initialised = !!cfg?.identity;
  $('operational-box').hidden = !initialised; ($('init-wallet') as HTMLButtonElement).disabled = initialised; ($('save-draft') as HTMLButtonElement).disabled = initialised;
  for (const k of ['chainId', 'factory', 'family', 'index', 'signer', 'implementations']) ($(k) as HTMLInputElement).disabled = initialised;
  if (!cfg) { $('state').textContent = 'not configured'; setState('unconfigured'); return; }
  const id = cfg.identity; const d = cfg.draft;
  const src = id ? { chainId: id.chainId, factory: id.factory, family: id.family, index: id.index, signer: id.signer, implementations: id.implementations.join(',') } : d ? { ...d, implementations: d.implementations.join(',') } : undefined;
  for (const k of ['chainId', 'factory', 'family', 'index', 'signer', 'implementations']) if (src) ($(k) as HTMLInputElement).value = String((src as Record<string, unknown>)[k] ?? '');
  ($('rpcUrl') as HTMLInputElement).value = cfg.rpcUrl; ($('bundlerUrl') as HTMLInputElement).value = cfg.bundlerUrl ?? ''; ($('schedule') as HTMLInputElement).value = cfg.schedule; ($('finalityDepth') as HTMLInputElement).value = String(cfg.finalityDepth ?? '');
  ($('op-rpc') as HTMLInputElement).value = cfg.rpcUrl; ($('op-bundler') as HTMLInputElement).value = cfg.bundlerUrl ?? ''; ($('op-schedule') as HTMLInputElement).value = cfg.schedule; ($('op-finality') as HTMLInputElement).value = String(cfg.finalityDepth ?? ''); ($('op-priority') as HTMLInputElement).value = String(cfg.priorityFeeGwei ?? '');
  $('identity-info').textContent = id ? `BOUND. wallet ${cfg.walletId}\njournal ${cfg.journalId}\nchain ${id.chainId} genesis ${id.genesisHash}\nEntryPoint ${id.entryPoint}  factory ${id.factory}\nderivation family ${id.family} account index ${id.index}  signer ${id.signer}\ntrusted implementations ${id.implementations.join(', ')}\nconfiguration revision ${cfg.rev}` : cfg.pendingInit ? 'initialisation was interrupted: press "Initialise" to resume it (it will not create a second journal)' : 'not initialised';
  $('account').textContent = cfg.account ? `account ${cfg.account}` : 'no account yet';
  $('recovery').hidden = true;
  if (!id) { $('state').textContent = 'wallet not initialised'; setState('uninitialised'); return; }
  const lines: string[] = []; const dash: string[] = [];
  let journal: W.ExposureJournal | undefined;
  try {
    journal = await openJournal(cfg); await journal.sync();
    lines.push(`journal: ${journal.length()} entries, storage durability "${journal.store.durability}"`);
    { const wh = (journal.store as unknown as W.WitnessAware).witnessHealth?.(); if (wh) lines.push(`rollback protection (head witness, separate database): ${wh.state === 'ok' ? 'ok' : `${wh.state.toUpperCase()}${wh.detail ? ` (${wh.detail})` : ''}: signing is refused until it is repaired`}`); }
    const led = journal.ledger();
    let live: W.Client | undefined;
    if (cfg.account) {
      let client: W.Client | undefined;
      try { client = await verifiedClient(cfg); live = client; } catch (e) { lines.push(`CHAIN CHECK FAILED: ${errText(e)}`); }
      if (client) {
        // the dashboard: native balance and EntryPoint deposit are DIFFERENT things (the deposit is held by the EntryPoint and pays gas; only the native balance can be spent by the account's own calls)
        try {
          const [bal, dep, nonce] = await Promise.all([client.getBalance({ address: cfg.account }), client.readContract({ address: id.entryPoint, abi: W.entryPointAbi, functionName: 'balanceOf', args: [cfg.account] }) as Promise<bigint>, client.readContract({ address: id.entryPoint, abi: W.entryPointAbi, functionName: 'getNonce', args: [cfg.account, 0n] }) as Promise<bigint>]);
          dash.push(`account native balance        ${formatEther(bal)} ETH   (spendable by the account's own calls; ALSO pays the prefund when the EntryPoint deposit is short)`);
          dash.push(`EntryPoint deposit            ${formatEther(dep)} ETH   (held by the EntryPoint; pays UserOperation gas; not spendable by calls)`);
          dash.push(`UserOperation nonce (lane 0)  ${nonce}   (sequence ${W.decodeNonce(nonce).seq})`);
          const eoaA = await eoaAddress(); if (eoaA) { const [eb, ec] = await Promise.all([client.getBalance({ address: eoaA as Address }), client.getTransactionCount({ address: eoaA as Address, blockTag: 'latest' })]); dash.push(`submission EOA ${eoaA}   balance ${formatEther(eb)} ETH, transaction count ${ec}   (only for direct submission and deployment/deposit transactions)`); }
          else dash.push('submission EOA                (none created: bundler submission works without one)');
        } catch (e) { dash.push(`dashboard unavailable: ${errText(e)}`); }
        const resumed = await resumeDeployment(client, journal, cfg).catch((e) => `resume: ${errText(e)}`); if (resumed) lines.push(resumed);
        const book = bookOf(cfg, journal);
        const dsc = await W.discoverWithBook({ client, account: cfg.account, chainId: id.chainId, family: id.family, index: id.index, book, derive: null }).catch(() => undefined);
        for (const k of dsc?.keys.filter((x) => x.state !== 0) ?? []) lines.push(`key ${bunkerPathString(k.id)} ${k.address} ${k.state === 1 ? 'ACTIVE' : 'retired'}${led.keys.get(k.address.toLowerCase()) ? `  [exposure: ${led.keys.get(k.address.toLowerCase())!.status}]` : ''}`);
        for (const a of dsc?.foreignActive ?? []) { const x = book.externalOf(a); lines.push(x ? `EXTERNAL authority ${a}${x.label ? ` "${x.label}"` : ''} ACTIVE (no derivation path; never selected for routine operations)` : `ACTIVE key with no derivation path known locally: ${a}`); }
        for (const r of led.authorities.values()) { if ((dsc?.foreignActive ?? []).some((a) => a.toLowerCase() === r.address.toLowerCase())) continue; let st = 'state unreadable'; try { const n = await W.readKeyState(client, cfg.account, r.address); st = n === 1 ? 'ACTIVE' : n === 2 ? 'retired' : 'not authorised (state 0)'; } catch { /* keep */ } lines.push(`EXTERNAL authority ${r.address}${r.label ? ` "${r.label}"` : ''} ${st} (${r.origin}; no derivation path)`); }
      }
    } else if (cfg.pendingDeploy) {
      try { const client = await verifiedClient(cfg); const r = await resumeDeployment(client, journal, cfg); if (r) lines.push(r); } catch (e) { lines.push(`pending deployment: ${errText(e)}`); }
    }
    for (const k of cfg.recoveryKeys ?? []) lines.push(`recovery key ${k.address}${k.label ? ` "${k.label}"` : ''}: backup ${k.backupVerified ? 'VERIFIED' : 'NOT verified (cannot be authorised)'}`);
    for (const x of led.exports) lines.push(`key export: ${x.kind} of ${x.address} (${x.source}${x.role ? `, ${x.role}` : ''}) ${x.verified ? 'verified' : 'NOT verified'} at ${new Date(x.at).toISOString()}`);
    const r = W.exposureReport(led);
    lines.push(`exposure: ${r.possiblyExposed.length} possibly exposed, ${r.exposedActive.length} exposed, ${r.retirementObserved.length} retirement observed only, ${r.retirementFinal.length} retirement confirmed (depth heuristic)`);
    for (const o of led.ops.values()) {
      const outer = [...o.attempts].reverse().find((a) => a.outer)?.outer;
      const outerLines = live && outer ? await outerReport(live, led, o, outer) : [];
      lines.push(`op ${o.userOpHash} ${W.displayStatus(o, led.keys)}${o.signingAttempts.length > 1 ? `  [${o.signingAttempts.length} signing attempts: ${o.signingAttempts.map((a) => a.outcome).join(', ')}]` : ''}${o.signature ? `  [${W.disclosureText(W.disclosureOf(o))}]` : ''}${outerLines.length ? `\n${outerLines.map((l) => `      ${l}`).join('\n')}` : ''}`);
    }
    for (const t of led.eoaTxs.values()) lines.push(`eoa tx ${t.purpose} ${t.txHash} nonce ${t.nonce}${t.outcomes.length === 0 ? ' (result not recorded)' : t.ok ? ' accepted' : ` ${t.kind}`} [${t.attempts} send(s)${t.raw ? ', bytes stored: retransmittable' : ', NO stored bytes'}]`);
    if (led.unresolved.length) lines.push(`UNRESOLVED: ${led.unresolved.map((o) => `${short(o.userOpHash)} ${o.status}`).join('; ')}`);
    setState('ready');
  } catch (e) {
    if (isRecovery(e)) {
      $('recovery').hidden = false; $('recovery-text').textContent = errText(e); lines.push(`RECOVERY REQUIRED (${e.reason}): ${e.detail}`); setState('recovery-required');
    } else { lines.push(`journal unavailable: ${errText(e)}`); setState('journal-unavailable'); }
  } finally { journal?.store.close(); }
  $('dash').textContent = dash.join('\n') || '(no account yet)';
  $('state').textContent = lines.join('\n');
}

$('read-factory').onclick = guard('factory', async () => { const f = draftForm(); await origins([f.rpcUrl]); /* FIRST: in production no host access exists until it is granted, from this click */ const r = await describeFactory(f.rpcUrl, f.chainId, f.factory); $('identity-info').textContent = `the factory reports implementation ${r.implementation}\nruntime code hash ${r.codeHash}\nchain genesis ${r.genesisHash}\nNOT trusted: list the implementation address in the box above only if you have verified it yourself (the deployment record or the build you audited)`; });
$('save-draft').onclick = guard('configuration', async () => { const f = draftForm(); await origins([f.rpcUrl, f.bundlerUrl]); await saveDraft(f); log('identity form saved (not yet bound)'); await render(); });
$('init-wallet').onclick = guard('initialise', async () => { const f = draftForm(); await origins([f.rpcUrl, f.bundlerUrl]); await saveDraft(f).catch(() => undefined); await initializeWallet(); log('wallet initialised: identity bound, journal created'); await render(); });
$('save-operational').onclick = guard('operational settings', async () => {
  const url = val('op-rpc'); const bundler = val('op-bundler') || undefined; await origins([url, bundler]);
  await saveOperational({ rpcUrl: url, bundlerUrl: bundler, schedule: val('op-schedule') as 'prague' | 'eip8037', finalityDepth: Number(val('op-finality')) || undefined, priorityFeeGwei: Number(val('op-priority')) || undefined, expectedRev: loadedRev });
  log('operational settings saved'); await render();
});
$('create-eoa').onclick = guard('EOA', () => createEoa(takePw('eoa-pw')).then((a) => { log(`submission EOA ${a} created (encrypted; fund it with a small balance only)`); return render(); }));
$('create-software').onclick = guard('software signer', async () => {
  const cfg = await loadConfig(); const id = needIdentity(cfg); if (id.signer !== 'software' || !DEV_CHAIN_IDS.has(id.chainId)) throw new Error('the software signer needs a wallet bound to a local development chain with signer "software"');
  const m = val('mnemonic') || generateMnemonic(english);
  const swPw = takePw('sw-pw'); ($('mnemonic') as HTMLInputElement).value = ''; // neither the password nor the typed mnemonic stays in the form
  await kvPut('vault:mnemonic', { rec: await W.sealSecret(swPw, new TextEncoder().encode(m), 'software-mnemonic') });
  log('software signer stored (encrypted). It is for development chains only.');
});
// ---- hardware AUTHORIZATION: a direct user gesture on this normal tab invokes the browser chooser (the FIRST await of each handler); nothing is opened, derived, signed or reconfigured
const hwLines = async (note?: string) => { const a = await listAuthorized().catch(() => []); $('hw-status').textContent = `${note ? `${note}\n` : ''}authorized and connected: ${a.length ? a.map((d) => `${d.kind} (${d.name})`).join(', ') : 'none'}`; };
const authClick = (kind: 'trezor' | 'ledger') => () => { const p = kind === 'trezor' ? authorizeTrezor((TEST && (globalThis as { __fakeUsb?: unknown }).__fakeUsb) || undefined) : authorizeLedger(); // called synchronously from the click: no await precedes the chooser
  void p.then((r) => hwLines(r.cancelled ? 'no device was selected: nothing changed' : `${kind} authorized`)).catch((e) => hwLines(`authorization failed: ${errText(e)}`).then(() => log(`hardware authorization (${kind}): ${errText(e)}`))); };
$('hw-auth-trezor').onclick = authClick('trezor');
$('hw-auth-ledger').onclick = authClick('ledger');
$('hw-revoke-trezor').onclick = guard('revoke', async () => { const n = await revoke('trezor'); await hwLines(`${n} Trezor permission(s) revoked`); });
$('hw-revoke-ledger').onclick = guard('revoke', async () => { const n = await revoke('ledger'); await hwLines(`${n} Ledger permission(s) revoked`); });
for (const api of ['usb', 'hid'] as const) { const t = (navigator as unknown as Record<string, EventTarget | undefined>)[api]; t?.addEventListener('connect', () => void hwLines()); t?.addEventListener('disconnect', () => void hwLines('a device was disconnected: reconnect it, then connect again in the signing window')); }
void hwLines();
const EXTERNAL_PHRASE = W.EXTERNAL_AUTHORITY_CONFIRMATION;
$('new-deploy').onclick = guard('request', async () => {
  const ext = val('dep-ext');
  if (!ext) return openRequest('deploy', {});
  // an EXTERNALLY supplied emergency authority: public address only. Validated here (format, checksum, non-zero, not the submission EOA, not a derived key, a recovery key only when its backup is verified) and confirmed by the exact typed text; the signing window validates again.
  const cfg = (await loadConfig())!; if (val('dep-ext-confirm') !== EXTERNAL_PHRASE) throw new Error(`not confirmed: type exactly "${EXTERNAL_PHRASE}" to use an external emergency authority`);
  const address = await checkExternalAuthority(cfg, ext); ($('dep-ext-confirm') as HTMLInputElement).value = '';
  await openRequest('deploy', { emergencyAddress: address, label: val('dep-ext-label') || undefined, confirmed: true });
});
$('new-op').onclick = guard('request', async () => {
  const type = val('op-type'); const to = val('op-to'); const signerAddress = val('op-signer') || undefined;
  if (signerAddress && !isAddress(signerAddress)) throw new Error('the external signer address is not an address');
  if (type === 'addExternal') {
    const cfg = (await loadConfig())!; if (val('op-confirm') !== EXTERNAL_PHRASE) throw new Error(`not confirmed: type exactly "${EXTERNAL_PHRASE}" to authorise an externally supplied authority`);
    const address = await checkExternalAuthority(cfg, to, [], await verifiedClient(cfg)); ($('op-confirm') as HTMLInputElement).value = '';
    return openRequest('addExternal', { address, label: val('op-label') || undefined, confirmed: true, ...(signerAddress ? { signerAddress } : {}) });
  }
  if (type === 'exportKey') {
    const raw = ($('op-export-raw') as HTMLInputElement).checked; const unauth = ($('op-export-unauth') as HTMLInputElement).checked; ($('op-export-raw') as HTMLInputElement).checked = false; ($('op-export-unauth') as HTMLInputElement).checked = false; // each request is explicit: never remembered
    return openRequest('exportKey', { role: val('op-role'), key: Number(to), ...(raw ? { raw: true } : {}), ...(unauth ? { allowUnauthorized: true } : {}) });
  }
  await openRequest(type, { ...(type === 'send' ? { to, valueWei: parseEther(val('op-value') || '0').toString() } : type === 'retire' ? { address: to } : type === 'addKey' ? { key: 'next' } : {}), ...(signerAddress ? { signerAddress } : {}) });
});
// ---- 7. recovery preparation: an independent recovery key with a VERIFIED backup (nothing secret is stored), the public descriptor
let rawHeld: Uint8Array | undefined; // the raw key, only between generation and the user's "I have saved it" (page memory only)
const clearRaw = () => { W.wipe(rawHeld); rawHeld = undefined; ($('rk-raw-out') as HTMLTextAreaElement).value = ''; ($('rk-raw-box') as HTMLElement).hidden = true; };
$('rk-create').onclick = guard('recovery key', async () => {
  const pw = takePw('rk-pw'); const pw2 = takePw('rk-pw2'); if (pw !== pw2) throw new Error('the two passwords differ: nothing was generated');
  const wantRaw = ($('rk-raw') as HTMLInputElement).checked; if (wantRaw && val('rk-raw-confirm') !== 'show raw key') throw new Error('to display the raw key type exactly "show raw key"'); ($('rk-raw-confirm') as HTMLInputElement).value = '';
  const r = await createRecoveryKey(pw, val('rk-label') || undefined, wantRaw);
  ($('rk-keystore-out') as HTMLTextAreaElement).value = r.keystore; download(`bunker-recovery-key-${r.address.slice(2, 10)}.json`, r.keystore);
  if (r.raw) { rawHeld = r.raw; ($('rk-raw-out') as HTMLTextAreaElement).value = W.formatRawKey(r.raw); ($('rk-raw-box') as HTMLElement).hidden = false; }
  $('rk-status').textContent = `recovery key ${r.address} generated; the encrypted keystore was downloaded. The address is recorded as UNVERIFIED. Now select the DOWNLOADED file below and enter its password to verify the saved backup; until then the address cannot be authorised. Keep the file and its password separately from this browser and from your signer seed.`;
  log(`recovery key ${r.address} generated (backup not verified yet)`); await render();
});
$('rk-raw-saved').onclick = () => { clearRaw(); log('the raw key was cleared from the page'); };
$('rk-verify').onclick = guard('verify backup', async () => {
  const f = ($('rk-file') as HTMLInputElement).files?.[0]; if (!f) throw new Error('select the downloaded keystore file first');
  const a = await verifyRecoveryBackup(await f.text(), takePw('rk-verify-pw')); ($('rk-file') as HTMLInputElement).value = '';
  $('rk-status').textContent = `verified: the file you saved decrypts to ${a}; the backup is recorded as verified, so the address may now be authorised (at account creation or with addExternal).`; log(`backup of ${a} verified`); await render();
});
$('descriptor-export').onclick = guard('descriptor', async () => { const t = await descriptorText(); ($('descriptor-out') as HTMLTextAreaElement).value = t; download(`bunker-recovery-descriptor-${Date.now()}.json`, t); log('recovery descriptor exported (public information only)'); });
$('deposit').onclick = guard('deposit', async () => {
  const cfg = (await loadConfig())!; const id = needIdentity(cfg); if (!cfg.account) throw new Error('deploy the account first');
  const client = await verifiedClient(cfg); const journal = await openJournal(cfg);
  try {
    const eoa = await unlockEoa(takePw('deposit-pw')); const amount = parseEther(val('deposit-amount'));
    const before = await client.readContract({ address: id.entryPoint, abi: W.entryPointAbi, functionName: 'balanceOf', args: [cfg.account] }) as bigint;
    // one lock, one nonce policy, the exact bytes journalled before sending (the same path as deployment and direct submission)
    const r = await W.sendEoaTx({ client, journal, eoa, chainId: id.chainId, purpose: 'deposit', to: id.entryPoint, data: depositData(cfg.account), value: amount, locks: locks() });
    const rc = await W.requireReceipt(client, r.txHash, 'deposit');
    // verified from the receipt (the EntryPoint's own Deposited event for THIS account) and the resulting balance; a delta check alone would be fooled by a second deposit landing at the same time
    const topic = keccak256(toBytes('Deposited(address,uint256)')); const who = `0x${cfg.account.slice(2).toLowerCase().padStart(64, '0')}`;
    if (!rc.logs.some((l) => l.address.toLowerCase() === id.entryPoint.toLowerCase() && l.topics[0] === topic && l.topics[1]?.toLowerCase() === who)) throw new Error('the receipt carries no Deposited event for this account');
    const after = await client.readContract({ address: id.entryPoint, abi: W.entryPointAbi, functionName: 'balanceOf', args: [cfg.account] }) as bigint;
    if (after < before + amount) throw new Error(`the EntryPoint deposit is ${after}, expected at least ${before + amount}`);
    log(`deposited ${formatEther(amount)} ETH to the EntryPoint deposit (verified by reading the balance): ${r.txHash}`);
  } finally { journal.store.close(); }
});
$('refresh').onclick = guard('refresh', () => reconcileTick().then((r) => { r.notes.forEach(log); log(`reconcile state: ${r.state}`); return render(); }));
$('retransmit').onclick = guard('retransmit', () => retransmitBundlerAll().then(render));

const opHash = (): Hex => { const h = val('op-hash'); if (!/^0x[0-9a-fA-F]{64}$/.test(h)) throw new Error('enter the 32-byte operation hash'); return h as Hex; };
$('eoa-tx-retransmit').onclick = guard('EOA retransmit', async () => {
  const cfg = (await loadConfig())!; const client = await verifiedClient(cfg); const journal = await openJournal(cfg);
  try {
    const h = val('eoa-tx-hash'); if (!/^0x[0-9a-fA-F]{64}$/.test(h)) throw new Error('enter the 32-byte transaction hash shown in the state list');
    const r = await retransmitAux(client, journal, cfg, h as Hex);
    log(r.kind === 'known' ? `the identical stored transaction is with the node (${r.detail}); a deployment completes when it is mined: reload this page to bind the account` : `retransmission ${r.kind === 'rejected' ? 'REFUSED by the RPC' : 'FAILED with an unknown outcome'}: ${r.detail}. The nonce stays held; try again, or wait.`);
  } finally { journal.store.close(); }
  await render();
});
$('op-export-unsigned').onclick = guard('export', async () => { const j = await openJournal(); try { await j.sync(); const t = unsignedJson(j, opHash()); ($('op-export-out') as HTMLTextAreaElement).value = t; download(`op-${opHash().slice(2, 12)}-unsigned.json`, t); log(`unsigned export written (no signature in it).\n${VERIFY_HELP}`); } finally { j.store.close(); } });
$('op-export-signed').onclick = guard('export', async () => {
  if (!($('op-export-ack') as HTMLInputElement).checked) throw new Error('tick the acknowledgement: a SIGNED operation carries a real signature; keep the file private');
  const j = await openJournal(); try { await j.sync(); const t = signedJson(j, opHash()); ($('op-export-out') as HTMLTextAreaElement).value = t; download(`op-${opHash().slice(2, 12)}-SIGNED.json`, t); log('SIGNED operation exported: do not paste it into a website'); } finally { j.store.close(); }
});
$('op-retransmit-direct').onclick = guard('retransmit', async () => {
  const cfg = (await loadConfig())!; const id = needIdentity(cfg); const client = await verifiedClient(cfg); const journal = await openJournal(cfg);
  try {
    await journal.sync(); const h = opHash();
    const r = await W.retransmitDirect({ client, journal, signed: W.loadSigned(journal, h), chainId: id.chainId, entryPoint: id.entryPoint, locks: locks(), expectedEoa: await eoaAddress(), finality: finalityOf(cfg), implementations: policyOf(cfg) }); // no unlock
    log(r.sent ? `the identical outer transaction was retransmitted: ${r.txHash}` : `not retransmitted: ${r.skipped}`);
  } finally { journal.store.close(); }
});
$('op-submit-direct').onclick = guard('submit', async () => {
  const cfg = (await loadConfig())!; const id = needIdentity(cfg); const client = await verifiedClient(cfg); const journal = await openJournal(cfg);
  try {
    await journal.sync(); const h = opHash(); const eoa = await unlockEoa(takePw('op-submit-pw'));
    const r = await W.sendDirect({ client, journal, eoa, signed: W.loadSigned(journal, h), chainId: id.chainId, entryPoint: id.entryPoint, schedule: SCHEDULES[cfg.schedule]!, finality: finalityOf(cfg), implementations: policyOf(cfg), fees: feesOf(cfg), locks: locks() });
    log(r.sent ? `handleOps sent by the submission EOA: ${r.txHash} (nonce ${r.outerNonce})` : `not sent: ${r.skipped}`);
  } finally { journal.store.close(); }
});
$('op-replace-outer').onclick = guard('replace', async () => {
  const cfg = (await loadConfig())!; const id = needIdentity(cfg); const client = await verifiedClient(cfg); const journal = await openJournal(cfg);
  try {
    await journal.sync(); const h = opHash(); const outer = [...(journal.ledger().ops.get(h)?.attempts ?? [])].reverse().find((a) => a.channel === 'direct' && a.outer)?.outer;
    if (!outer) throw new Error('this operation has no outer transaction of ours to replace');
    const eoa = await unlockEoa(takePw('op-eoa-pw'));
    const r = await W.sendDirect({ client, journal, eoa, signed: W.loadSigned(journal, h), chainId: id.chainId, entryPoint: id.entryPoint, schedule: SCHEDULES[cfg.schedule]!, finality: finalityOf(cfg), implementations: policyOf(cfg), fees: feesOf(cfg), locks: locks(), replaceOuter: { nonce: outer.nonce, maxFeePerGas: outer.maxFeePerGas, maxPriorityFeePerGas: outer.maxPriorityFeePerGas } });
    log(r.sent ? `replacement outer transaction sent: ${r.txHash} (same nonce ${r.outerNonce})` : `not replaced: ${r.skipped}`);
  } finally { journal.store.close(); }
});
$('export').onclick = guard('export', async () => {
  const cfg = await loadConfig(); const journal = await openJournal(cfg);
  try { await journal.sync(); ($('journal-text') as HTMLTextAreaElement).value = journal.store.readAll().map((e) => JSON.stringify({ ...e, data: JSON.parse(W.canonical(e.data)) })).join('\n'); log(`exported ${journal.length()} entries (security-sensitive: pending signatures and signed outer transactions; keep it private)`); } finally { journal.store.close(); }
});
$('import').onclick = () => void (async () => {
  const cfg = (await loadConfig())!; const entries = parseExport(($('journal-text') as HTMLTextAreaElement).value);
  const journal = await openJournal(cfg);
  try { const r = await W.importJournal(journal.store, entries, { validate: validatorFor(cfg) }); $('import-result').textContent = `import ${r.kind}: ${r.appended} entr${r.appended === 1 ? 'y' : 'ies'} appended`; }
  catch (e) { $('import-result').textContent = e instanceof W.JournalDivergence ? `REFUSED: ${errText(e)} Export the current journal first and decide offline.` : `REFUSED: ${errText(e)}`; }
  finally { journal.store.close(); }
  await render();
})().catch((e) => { $('import-result').textContent = `REFUSED: ${errText(e)}`; });
$('dump-remains').onclick = guard('dump', async () => { const lines = await W.IdbStore.dumpRaw(indexedDB, 'bunker-journal'); ($('restore-text') as HTMLTextAreaElement).value = ''; ($('journal-text') as HTMLTextAreaElement).value = lines.join('\n'); log(`${lines.length} raw entr${lines.length === 1 ? 'y' : 'ies'} remain in the damaged journal database: they are in the export box (section 6). Save them somewhere safe before replacing the database.`); });
$('restore').onclick = guard('restore', async () => {
  const r = await restoreJournal(parseExport(val('restore-text')), { replaceDamaged: ($('replace-damaged') as HTMLInputElement).checked });
  $('restore-result').textContent = `restored ${r.restored} entries. If this backup is OLDER than the journal that was lost, signing done after it is unknown to this wallet: reconcile now, and treat any key that may have signed since as exposed.`; await render();
});
$('ack-interrupted').onclick = guard('acknowledge', async () => { await acknowledgeMarker(); log('acknowledged'); await render(); });
void render();
void clientOf; void defineChain; void isAddress; void (undefined as unknown as Address);
