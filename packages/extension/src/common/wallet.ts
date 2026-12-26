// Wallet-level lifecycle of the extension installation: initialisation (identity + journal, resumable), operational changes, journal restoration, deployment binding, EOA transactions.
// Thin: the decisions are made by @bunker/wallet; this file orders the steps and persists what must survive an interruption.
import { encodeFunctionData, getAddress, isAddress, keccak256, parseAbi, toBytes, type Address, type Hex } from 'viem';
import { accountSaltPreimage, bunkerPathString, Role } from '@bunker/core';
import { BLANK_CONFIG, DEFAULT_ENTRYPOINT, DEV_CHAIN_IDS, feesOf, clientOf, loadConfig, needIdentity, openJournal, updateConfig, validatorFor, witnessFor, dropWitness, W, type ExtConfig, type SignerKind } from './ctx.ts';

const implAbi = parseAbi(['function ACCOUNT_IMPLEMENTATION() view returns (address)']);
export interface DraftForm { chainId: number; rpcUrl: string; bundlerUrl?: string; factory: Address; family: number; index: number; signer: SignerKind; schedule: 'prague' | 'eip8037'; finalityDepth?: number; implementations: Address[] }

/** What the factory reports, for DISPLAY: it never becomes trusted by being reported. */
export async function describeFactory(rpcUrl: string, chainId: number, factory: Address): Promise<{ implementation: Address; codeHash: Hex; genesisHash: Hex }> {
  const client = clientOf({ rpcUrl }, chainId);
  const anchor = await W.readChainAnchor(client);
  if (anchor.chainId !== chainId) throw new Error(`the RPC reports chain id ${anchor.chainId}, not ${chainId}`);
  const code = await client.getCode({ address: factory }); if (!code || code === '0x') throw new Error(`no contract at the factory address ${factory} on this chain`);
  const implementation = await client.readContract({ address: factory, abi: implAbi, functionName: 'ACCOUNT_IMPLEMENTATION' });
  const ic = await client.getCode({ address: implementation }); if (!ic || ic === '0x') throw new Error(`the factory's implementation ${implementation} has no code`);
  return { implementation, codeHash: keccak256(ic), genesisHash: anchor.genesisHash };
}

async function checkEndpoints(f: { rpcUrl: string; bundlerUrl?: string }, id: { chainId: number; genesisHash: Hex }): Promise<void> {
  await W.assertChainAnchor(clientOf(f, id.chainId), id); // the ACTUAL chain, as the RPC reports it
  if (f.bundlerUrl) {
    const r = await fetch(f.bundlerUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) }).then((x) => x.json() as Promise<{ result?: string }>).catch(() => undefined);
    if (!r?.result) throw new Error('the bundler did not answer eth_chainId: it cannot be verified to serve this chain, so it is not accepted');
    if (Number(BigInt(r.result)) !== id.chainId) throw new Error(`the bundler serves chain ${Number(BigInt(r.result))}, this wallet is bound to ${id.chainId}`);
  }
}

/** Save the form BEFORE initialisation (never trusted for anything: it only pre-fills the next step). After initialisation the identity fields are immutable. */
export async function saveDraft(f: DraftForm): Promise<ExtConfig> {
  if (!Number.isInteger(f.chainId) || f.chainId < 1) throw new Error('chain id');
  if (f.signer === 'software' && !DEV_CHAIN_IDS.has(f.chainId)) throw new Error('the software signer is for local development chains only');
  return updateConfig((c) => {
    if (c.identity || c.pendingInit) throw new Error('the wallet identity is already set and cannot be changed: it is immutable. Change only the operational settings, or use a fresh browser profile for a different wallet');
    c.rpcUrl = f.rpcUrl; c.bundlerUrl = f.bundlerUrl; c.schedule = f.schedule; c.finalityDepth = f.finalityDepth;
    c.draft = { chainId: f.chainId, factory: f.factory, family: f.family, index: f.index, signer: f.signer, implementations: f.implementations };
  });
}

/**
 * Initialise the wallet: bind the identity and create ITS journal. Explicit and resumable:
 *  1. verify the RPC (chain id AND genesis hash as the RPC reports them), the factory, and that the factory's implementation is one the user pinned;
 *  2. persist `pendingInit` (identity + the new journal's id) so an interruption can be resumed rather than leaving an orphan or a half-initialised wallet;
 *  3. create the journal database (mode 'create': it must not exist) with its identity, and append the init entry;
 *  4. commit the identity into the configuration and clear `pendingInit`.
 */
export async function initializeWallet(): Promise<ExtConfig> {
  let c = (await loadConfig()) ?? BLANK_CONFIG;
  if (c.identity) throw new Error('the wallet is already initialised');
  if (!c.pendingInit) {
    const d = c.draft; if (!d) throw new Error('fill in and save the identity form first');
    if (!d.implementations.length) throw new Error('pin at least one trusted account implementation: an implementation is trusted only because YOU list it here (the factory merely reports one)');
    const anchor = await W.readChainAnchor(clientOf(c, d.chainId));
    if (anchor.chainId !== d.chainId) throw new Error(`the RPC reports chain id ${anchor.chainId}, not ${d.chainId}`);
    const fac = await describeFactory(c.rpcUrl, d.chainId, d.factory);
    if (!d.implementations.some((a) => a.toLowerCase() === fac.implementation.toLowerCase())) throw new Error(`the factory's implementation ${fac.implementation} is not among the implementations you pinned (${d.implementations.join(', ')}): not initialising`);
    await checkEndpoints(c, { chainId: d.chainId, genesisHash: anchor.genesisHash });
    const identity: W.WalletBinding = { v: 1, chainId: d.chainId, genesisHash: anchor.genesisHash, entryPoint: DEFAULT_ENTRYPOINT, factory: getAddress(d.factory), family: d.family, index: d.index, signer: d.signer, implementations: d.implementations.map(getAddress) };
    const journalId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    c = await updateConfig((n) => { if (n.identity || n.pendingInit) throw new Error('another window initialised this wallet first'); n.pendingInit = { identity, journalId }; });
  }
  const { identity, journalId } = c.pendingInit!;
  // create (or resume) the journal
  let store: W.IdbStore;
  try { store = await W.IdbStore.open(globalThis.indexedDB, 'bunker-journal', { mode: 'create', journalId, witness: witnessFor(journalId) }); }
  catch (e) {
    if (!(e instanceof W.JournalExists)) throw e;
    store = await W.IdbStore.open(globalThis.indexedDB, 'bunker-journal', { mode: 'open', journalId, witness: witnessFor(journalId) }); // resumed after an interruption: it must be OUR journal
  }
  try {
    if (store.readAll().length === 0) await store.append('journal.init', W.journalInitData(identity, journalId));
    const first = store.readAll()[0]!; if (first.type !== 'journal.init' || (first.data as { walletId?: string }).walletId !== W.walletIdOf(identity)) throw new Error('the journal database does not start with this wallet\'s init entry');
  } finally { store.close(); }
  return updateConfig((n) => { if (n.identity) throw new Error('already initialised'); n.identity = identity; n.walletId = W.walletIdOf(identity); n.journalId = journalId; n.pendingInit = undefined; n.draft = undefined; });
}

/** Operational settings only. The new RPC must serve THIS wallet's chain; `expectedRev` makes a stale form refuse instead of overwriting a newer configuration. */
export async function saveOperational(f: { rpcUrl: string; bundlerUrl?: string; schedule: 'prague' | 'eip8037'; finalityDepth?: number; priorityFeeGwei?: number; expectedRev: number }): Promise<ExtConfig> {
  const cur = await loadConfig(); const id = needIdentity(cur);
  await checkEndpoints(f, { chainId: id.chainId, genesisHash: id.genesisHash });
  return updateConfig((c) => {
    if (c.rev !== f.expectedRev) throw new Error(`the configuration changed in another window (revision ${c.rev}, this form was loaded at ${f.expectedRev}): reload and review it before saving`);
    c.rpcUrl = f.rpcUrl; c.bundlerUrl = f.bundlerUrl; c.schedule = f.schedule; c.finalityDepth = f.finalityDepth; c.priorityFeeGwei = f.priorityFeeGwei;
  });
}

/** A journal export, parsed. */
export const parseExport = (text: string): W.JournalEntry[] => text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const p = JSON.parse(l); return { ...p, data: W.revive(p.data) } as W.JournalEntry; });

/**
 * Explicit RESTORATION of this wallet's journal from an export (the recovery-required state). Refused unless the export
 *  - is a valid hash chain, starts with THIS wallet's init entry and journal identity, and passes the content/identity validation;
 *  - is at least as long as, and contains at its position the very entry of, the furthest head this installation has recorded (it cannot discard newer signing history).
 * A damaged database is replaced only with `replaceDamaged` (after its remains were offered for export). Restoration from a backup that is OLDER than what the lost journal held cannot be
 * detected when the witness is gone too: the caller states that risk.
 */
export async function restoreJournal(entries: readonly W.JournalEntry[], opts: { replaceDamaged?: boolean } = {}): Promise<{ restored: number }> {
  const c = await loadConfig(); const id = needIdentity(c); const journalId = c!.journalId!;
  W.verifyChain(entries); validatorFor(c!)(entries);
  const w = await witnessFor(journalId).load();
  if (w) {
    if (entries.length < w.length) throw new Error(`this export holds ${entries.length} entries but this installation has recorded ${w.length}: restoring it would discard newer signing history. Use a newer export; if none exists, do not use this wallet's keys again (see the recovery guidance)`);
    if (entries[w.length - 1]!.hash !== w.lastHash) throw new Error('this export disagrees with the history this installation recorded: it is not a copy of this wallet\'s journal');
  }
  try { const ok = await openJournal(c); ok.store.close(); throw new Error('the journal is intact: use the ordinary import, not restoration'); }
  catch (e) {
    if (!(e instanceof Error) || e.name !== 'RecoveryRequired') throw e;
    if ((e as { reason?: string }).reason !== 'missing') {
      if (!opts.replaceDamaged) throw new Error(`a damaged journal database exists (${e.message}). Export what remains first, then confirm replacing it`);
      await new Promise<void>((res, rej) => { const r = indexedDB.deleteDatabase('bunker-journal'); r.onsuccess = () => res(); r.onerror = () => rej(r.error); r.onblocked = () => rej(new Error('another extension window still holds the damaged journal open: close the other extension windows and try again')); });
    }
  }
  const store = await W.IdbStore.open(globalThis.indexedDB, 'bunker-journal', { mode: 'create', journalId, witness: witnessFor(journalId) });
  try { await store.appendEntries(entries); } finally { store.close(); }
  void id; return { restored: entries.length };
}

// ------------------------------------------------------------------ account deployment (resumable)
const salt = (family: number, index: number): Hex => keccak256(toBytes(accountSaltPreimage(family, index)));
/** What the deployment transaction will cost, BEFORE approval: the same gas rule as `sendEoaTx` (estimate × 1.2) and the same fee policy, so the figures shown are the limits that will be signed. */
export async function estimateDeployment(client: W.Client, c: ExtConfig, rot: Address, emg: Address, from?: Address): Promise<{ gasEstimate: bigint; gasLimit: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; baseFee: bigint; maxFeeWei: bigint; expectedFeeWei: bigint; payer?: Address; payerBalance?: bigint }> {
  const id = needIdentity(c); const s = salt(id.family, id.index);
  const data = encodeFunctionData({ abi: W.factoryAbi, functionName: 'createAccount', args: [[rot, emg], s] });
  const gasEstimate = await client.estimateGas({ account: from ?? '0x000000000000000000000000000000000000dEaD', to: id.factory, data });
  const gasLimit = (gasEstimate * 12n) / 10n; const f = await W.computeFees(client, feesOf(c));
  return { gasEstimate, gasLimit, maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas, baseFee: f.baseFee, maxFeeWei: gasLimit * f.maxFeePerGas, expectedFeeWei: gasEstimate * (f.baseFee + f.maxPriorityFeePerGas), payer: from, payerBalance: from ? await client.getBalance({ address: from }) : undefined };
}
export async function planDeployment(client: W.Client, c: ExtConfig, rot: Address, emg: Address): Promise<{ account: Address; salt: Hex }> {
  const id = needIdentity(c); const s = salt(id.family, id.index);
  const account = await client.readContract({ address: id.factory, abi: W.factoryAbi, functionName: 'getAddress', args: [[rot, emg], s] });
  return { account, salt: s };
}
/**
 * Bind a DEPLOYED account to this wallet: set once in the configuration, recorded in the journal. Safe to call again after an interruption between the deployment and this step. The account
 * must exist on chain with both initial keys active under the PINNED implementation; an account already bound can never be changed.
 */
export async function bindDeployedAccount(client: W.Client, journal: W.ExposureJournal, c: ExtConfig, a: { account: Address; salt: Hex; rot: Address; emg: Address; emgExternal?: boolean; emgLabel?: string }): Promise<void> {
  const id = needIdentity(c);
  const code = await client.getCode({ address: a.account }); if (!code || code === '0x') throw new Error('the account is not deployed (yet)');
  const impl = await W.readImplementation(client, a.account, { addresses: id.implementations }); if (!impl.recognized) throw new Error(impl.reason ?? 'implementation not recognised');
  const st = await W.readKeyStates(client, a.account, [a.rot, a.emg]);
  if (st[a.rot.toLowerCase()] !== 1 || st[a.emg.toLowerCase()] !== 1) throw new Error('deployed, but the keys are not active as expected: do not use this account');
  await journal.sync();
  if (!journal.store.readAll().some((e) => e.type === 'account.bound')) await journal.append('account.bound', { account: a.account });
  else if ((journal.store.readAll().find((e) => e.type === 'account.bound')!.data as { account: string }).account.toLowerCase() !== a.account.toLowerCase()) throw new Error('a different account is already bound in the journal');
  // an externally supplied emergency authority is registered (journal format 2) BEFORE the configuration binds the account, so a resumed binding finds it
  if (a.emgExternal && !journal.ledger().authorities.has(a.emg.toLowerCase())) await W.registerAuthority(journal, { address: a.emg, origin: c.recoveryKeys?.some((k) => k.address.toLowerCase() === a.emg.toLowerCase()) ? 'recovery-key' : 'external', label: a.emgLabel, account: a.account, note: 'initial emergency authority supplied at account creation', ...(c.recoveryKeys?.some((k) => k.address.toLowerCase() === a.emg.toLowerCase() && k.backupVerified) ? { backupVerified: true } : {}) });
  await updateConfig((n) => {
    if (n.account && n.account.toLowerCase() !== a.account.toLowerCase()) throw new Error(`this wallet is already bound to account ${n.account}`);
    n.account = a.account; n.pendingDeploy = undefined; n.initialKeys = [a.rot, a.emg];
    n.addresses[bunkerPathString({ family: id.family, chainId: id.chainId, index: id.index, role: Role.rotating, key: 0 })] = a.rot;
    if (!a.emgExternal) n.addresses[bunkerPathString({ family: id.family, chainId: id.chainId, index: id.index, role: Role.emergency, key: 0 })] = a.emg;
  });
}
/** Resume an interrupted deployment: if the pending account exists on chain, bind it. Returns what happened, never throws for "not deployed". */
export async function resumeDeployment(client: W.Client, journal: W.ExposureJournal, c: ExtConfig): Promise<string | undefined> {
  if (!c.pendingDeploy || c.account) return undefined;
  const code = await client.getCode({ address: c.pendingDeploy.account });
  if (!code || code === '0x') { const dep = [...journal.ledger().eoaTxs.values()].find((t) => t.purpose === 'deploy' && !!t.raw); return `a deployment of ${c.pendingDeploy.account} was started and no contract exists there yet.${dep ? ` Its signed transaction ${dep.txHash} (nonce ${dep.nonce}) is stored in the journal: if it was never broadcast, press Retransmit the identical stored EOA transaction with that hash (no unlock); if it is pending, wait.` : ' No transaction was recorded: start the deployment again.'}`; }
  await bindDeployedAccount(client, journal, c, c.pendingDeploy); return `the interrupted deployment was completed: account ${c.pendingDeploy.account} is now bound to this wallet`;
}

export const depositData = (account: Address): Hex => encodeFunctionData({ abi: W.entryPointAbi, functionName: 'depositTo', args: [account] });
export { isAddress, dropWitness };

/**
 * Retransmit the identical stored bytes of an interrupted DEPLOYMENT or DEPOSIT transaction (no unlock). What is expected of the transaction comes from this wallet, not from the journal alone:
 * a deployment must go to the bound factory, carry exactly createAccount(rot, emg, salt) of the pending plan and transfer nothing; a deposit must go to the bound EntryPoint carrying exactly
 * depositTo(this wallet's account) (its amount is the journalled value, which is re-checked against the bytes). Anything else is refused: this is not a raw-transaction broadcaster.
 */
export async function retransmitAux(client: W.Client, journal: W.ExposureJournal, c: ExtConfig, txHash: Hex): Promise<W.SendOutcome> {
  const id = needIdentity(c); await journal.sync(); const t = journal.ledger().eoaTxs.get(txHash); if (!t) throw new Error('this transaction is not an EOA transaction recorded in the journal');
  const from = await (await import('./vault-eoa.ts')).eoaAddress();
  let expect: Parameters<typeof W.retransmitEoaTx>[0]['expect'];
  if (t.purpose === 'deploy') {
    const p = c.pendingDeploy; if (!p) throw new Error('there is no pending deployment plan to check this transaction against');
    expect = { purpose: 'deploy', to: id.factory, data: encodeFunctionData({ abi: W.factoryAbi, functionName: 'createAccount', args: [[p.rot, p.emg], p.salt] }), value: 0n, ...(from ? { from } : {}) };
  } else if (t.purpose === 'deposit') {
    if (!c.account) throw new Error('no account is bound: a deposit cannot be checked');
    expect = { purpose: 'deposit', to: id.entryPoint, data: depositData(c.account), ...(from ? { from } : {}) };
  } else throw new Error(`purpose ${t.purpose} has no retransmission rule: not retransmitted`);
  return W.retransmitEoaTx({ client, journal, txHash, chainId: id.chainId, locks: W.webLocks(), expect });
}
