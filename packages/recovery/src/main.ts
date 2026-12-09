#!/usr/bin/env node
// bunker-recover: emergency recovery WITHOUT the original wallet's database or journal.
// Everything is rebuilt from parameters you give explicitly: the chain, the factory, the derivation family and bunker account index, and the signer
// (hardware). It never reads ~/.bunker. It keeps its own small journal in a fresh state directory only so that its own signing intent is durable.
//
// What recovery can and cannot establish (docs/RECOVERY.md items 8 and 10):
//   * Retiring a known-compromised key does not show an attacker has not already used it.
//   * State 0, a zero EOA nonce or absent activity do not prove a key never signed; replacement keys come from a FRESH index range with a gap.
//   * Success = authoritative keys()==2 reads, with OBSERVED (tip) reported separately from FINALIZED; events alone are never enough.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseAbi, createPublicClient, defineChain, getAddress, http, isAddress, keccak256, toBytes, formatEther, formatGwei, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { accountSaltPreimage, bunkerPathString, encodeRetireKeysCall, ENTRYPOINT_V09, Role, SCHEDULE_PRAGUE, SCHEDULE_EIP8037, type BunkerKeyId, type GasSchedule } from '@bunker/core';
import * as W from '@bunker/wallet';
import * as WN from '@bunker/wallet/node';
import { openSigner } from '@bunker/cli/signers';
import { ask, confirmTyped, say, warn } from '@bunker/cli/io';

type Flags = Record<string, string | boolean>;
function parse(argv: string[]) { const cmd: string[] = []; const f: Flags = {}; for (let i = 0; i < argv.length; i++) { const a = argv[i]!; if (a.startsWith('--')) { const n = argv[i + 1]; if (n !== undefined && !n.startsWith('--')) { f[a.slice(2)] = n; i++; } else f[a.slice(2)] = true; } else cmd.push(a); } return { cmd, f }; }
const s = (f: Flags, k: string): string | undefined => (typeof f[k] === 'string' ? (f[k] as string) : undefined);
const need = (f: Flags, k: string): string => { const v = s(f, k); if (!v) throw new Error(`--${k} is required`); return v; };
const list = (f: Flags, k: string): string[] => (s(f, k) ?? '').split(',').map((x) => x.trim()).filter(Boolean);

const HELP = `bunker-recover (works without the wallet database)

  scan    derive keys on the signer, read authoritative states, show the account
  retire  --retire ADDR,ADDR… | --retire-active-others   dedicated emergency retirement (rotate the emergency key + retireKeys)
  export-addresses  --factory ADDR --out FILE [--from N] [--count N (1-256, default 16)] [--role normal|emergency|both]   bounded list of PUBLIC path/address associations (no signature, xpub or key) for the independent verifier's --expected-list
  verify  --addresses ADDR,ADDR… [--authenticating-key A] [--replacement-key B]   authoritative reads at one block per observation, observed vs confirmed (no device, no wallet)

Common: --implementation A,B (extra known bunker implementations; the factory's is always included) --rpc URL --chain-id N --factory ADDR --family F --index I --schedule prague|eip8037 [--account ADDR] [--entry-point ADDR]
        --signer ledger|trezor|software [--insecure-software-seed] [--finality-depth N] [--state-dir DIR]
retire also needs: --eoa-key-env VAR  (a funded EOA private key in an environment variable; any EOA, it only pays outer gas)
        [--emergency-key N] (the active emergency key index to sign with; default: found by the scan) [--call-gas N] [--gap N]
Fees (retire): --priority-fee-gwei X (default: the node's suggestion, floor 1 gwei) --base-fee-multiplier M (default 2) --max-fee-cap-gwei X
Fewer device derivations (hardware): --account ADDR (skip deriving keys 0 to compute it) --hint-normal 0,3 --hint-emergency 0,2 (examine ONLY these indices: not exhaustive;
        retire then also needs --next-emergency-key N) --accept-targeted-others (allow --retire-active-others after a hinted scan; other active keys may remain) --scan-cache FILE (UNTRUSTED address cache: used to examine, never to sign; rechecked on-chain; --no-cache-write)`;

/** Known bunker implementations: the factory's immutable ACCOUNT_IMPLEMENTATION plus any given with --implementation A,B (e.g. the second supported implementation). */
async function policyOf(f: Flags, client: W.Client): Promise<W.ImplementationPolicy> {
  const list = (s(f, 'implementation') ?? '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => getAddress(x));
  if (s(f, 'factory')) list.push(await client.readContract({ address: s(f, 'factory') as Address, abi: parseAbi(['function ACCOUNT_IMPLEMENTATION() view returns (address)']), functionName: 'ACCOUNT_IMPLEMENTATION' }));
  return { addresses: list };
}
const SCHEDULES: Record<string, GasSchedule> = { prague: SCHEDULE_PRAGUE, eip8037: SCHEDULE_EIP8037 };
const ctx = (f: Flags) => {
  const chainId = Number(need(f, 'chain-id')); const rpc = need(f, 'rpc');
  const chain = defineChain({ id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: 'native', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const client = createPublicClient({ chain, transport: http(rpc) }) as W.Client;
  const sched = SCHEDULES[need(f, 'schedule')]; if (!sched) throw new Error('--schedule must be prague or eip8037 (no default)');
  return { chainId, rpc, chain, client, schedule: sched, family: Number(s(f, 'family') ?? 0), index: Number(s(f, 'index') ?? 0), entryPoint: (s(f, 'entry-point') as Address | undefined) ?? ENTRYPOINT_V09, finality: (s(f, 'finality-depth') ? { kind: 'depth', depth: BigInt(s(f, 'finality-depth')!) } : { kind: 'tag' }) as W.Finality };
};
/** Release the device (a Trezor goes back to Strict, read back). Never throws, idempotent: a failure is reported and cannot affect a persisted signature. */
async function release(opened: { close(): Promise<void> }): Promise<void> { try { await opened.close(); } catch (e) { warn(`closing the device session failed (${(e as Error).message}); the signature and this tool's journal are unaffected. If this is a Trezor, check Settings > Safety checks or unplug and replug it.`); } }
const kid = (c: { family: number; chainId: number; index: number }, role: number, key: number): BunkerKeyId => ({ family: c.family, chainId: c.chainId, index: c.index, role: role as 0 | 1, key });

// ---- fee policy: explicit, practical by default, reviewed before signing -------------------------------------------------------------
const GWEI = 1_000_000_000n;
const gweiOf = (v: string): bigint => { const [i, d = ''] = v.split('.'); return BigInt(i || '0') * GWEI + BigInt((d + '000000000').slice(0, 9)); };
/** Priority fee default: the node's suggestion, but never below 1 gwei (a 1-wei tip may never be included on a production network). Everything can be set explicitly. */
async function feesOf(f: Flags, client: W.Client): Promise<W.FeePolicy> {
  let tip: bigint;
  if (s(f, 'priority-fee-gwei')) tip = gweiOf(s(f, 'priority-fee-gwei')!);
  else { let sug = 0n; try { sug = await client.estimateMaxPriorityFeePerGas(); } catch { /* none */ } tip = sug > GWEI ? sug : GWEI; }
  return { baseFeeMultiplier: Number(s(f, 'base-fee-multiplier') ?? 2), maxPriorityFeePerGas: tip, maxFeePerGasCap: s(f, 'max-fee-cap-gwei') ? gweiOf(s(f, 'max-fee-cap-gwei')!) : undefined };
}

// ---- derivation economy (hardware): hints and an UNTRUSTED scan cache -----------------------------------------------------------------
// The cache and the hints only decide WHICH addresses are examined and let the tool skip re-deriving them. They never decide what is signed or
// whether anything is authorised: the signing key and the replacement key are always derived live on the device (and must equal any cached value),
// and every state, the account's implementation and the replacement's eligibility are read from the chain again before anything is signed.
interface ScanCache { version: 1; note: string; chainId: number; family: number; index: number; factory?: string; account?: string; paths: Record<string, string> }
function loadCache(f: Flags, c: { chainId: number; family: number; index: number }, factory?: string): Map<string, Address> {
  const m = new Map<string, Address>(); const file = s(f, 'scan-cache'); if (!file) return m;
  if (!existsSync(file)) return m;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as ScanCache;
    if (j.version !== 1 || j.chainId !== c.chainId || j.family !== c.family || j.index !== c.index || (factory && j.factory && j.factory.toLowerCase() !== factory.toLowerCase())) { warn(`scan cache ${file} is for a different chain/family/index/factory: ignored`); return m; }
    for (const [p, a] of Object.entries(j.paths)) if (isAddress(a)) m.set(p, getAddress(a));
  } catch (e) { warn(`scan cache ${file} is unreadable (${(e as Error).message}): ignored`); }
  return m;
}
function saveCache(f: Flags, c: { chainId: number; family: number; index: number }, factory: string | undefined, account: string, m: Map<string, Address>): void {
  const file = s(f, 'scan-cache'); if (!file || f['no-cache-write'] === true) return;
  const j: ScanCache = { version: 1, note: 'UNTRUSTED hint file written by bunker-recover: derived addresses only (no secrets). Never used to decide what is signed; every use is re-checked against the chain and the device.', chainId: c.chainId, family: c.family, index: c.index, factory, account, paths: Object.fromEntries(m) };
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file, JSON.stringify(j, null, 2), { mode: 0o600 });
}
const indices = (f: Flags, k: string): number[] | undefined => { const v = s(f, k); if (v === undefined) return undefined; return v.split(',').map((x) => x.trim()).filter(Boolean).map((x) => { const n = Number(x); if (!Number.isInteger(n) || n < 0) throw new Error(`--${k}: ${x} is not a key index`); return n; }); };

interface Scan { c: ReturnType<typeof ctx>; opened: Awaited<ReturnType<typeof openSigner>>; account: Address; d: W.Discovery; targeted: boolean; stats: { device: number; cached: number }; live: (id: BunkerKeyId) => Promise<Address>; policy: W.ImplementationPolicy }
async function scan(f: Flags): Promise<Scan | null> {
  const c = ctx(f);
  const opened = await openSigner({ signer: (s(f, 'signer') as 'ledger' | 'trezor' | 'software') ?? 'ledger', chainId: c.chainId }, { insecureSoftwareSeed: f['insecure-software-seed'] === true });
  try {
    const factory = s(f, 'factory') as Address | undefined;
    const cache = loadCache(f, c, factory); const stats = { device: 0, cached: 0 };
    const fresh = new Map(cache);
    /** cache-aware derivation: only for EXAMINING addresses. */
    const derive = async (id: BunkerKeyId): Promise<Address> => { const p = bunkerPathString(id); const hit = cache.get(p); if (hit) { stats.cached++; return hit; } stats.device++; const a = await opened.signer.getAddress(id); fresh.set(p, a); return a; };
    /** live derivation: used for anything that will SIGN or become authorised; a cached value that disagrees is an error, never silently preferred. */
    const live = async (id: BunkerKeyId): Promise<Address> => { const p = bunkerPathString(id); stats.device++; const a = await opened.signer.getAddress(id); const hit = cache.get(p); if (hit && hit.toLowerCase() !== a.toLowerCase()) throw new Error(`the scan cache says ${p} is ${hit} but the device derives ${a}: the cache is wrong or belongs to a different seed. Refusing; delete it`); fresh.set(p, a); return a; };
    const hintN = indices(f, 'hint-normal'); const hintE = indices(f, 'hint-emergency'); const targeted = hintN !== undefined || hintE !== undefined;
    say(`Deriving keys on the signer${cache.size ? ` (${cache.size} cached address(es) are used only to examine, never to sign)` : ''}. On a Trezor each non-standard path asks for a confirmation (UnknownDerivationPath).`);
    let account = s(f, 'account') as Address | undefined;
    if (!account) {
      if (!factory) throw new Error('--factory (or --account) is required');
      const rot0 = await derive(kid(c, Role.rotating, 0)); const emg0 = await derive(kid(c, Role.emergency, 0));
      account = await c.client.readContract({ address: factory, abi: W.factoryAbi, functionName: 'getAddress', args: [[rot0, emg0], keccak256(toBytes(accountSaltPreimage(c.family, c.index)))] });
    } else say('Account given explicitly (--account): rotating/emergency key 0 are not derived to compute it. Its identity is established below by the implementation check and by the keys found ACTIVE on it.');
    const code = await c.client.getCode({ address: account });
    say(`account ${account} ${code && code !== '0x' ? 'deployed' : 'NOT DEPLOYED (check family/index/factory; the default initial keys are rotating 0 and emergency 0)'}`);
    if (!code || code === '0x') { await release(opened); return null; }
    const policy = await policyOf(f, c.client);
    const impl = await W.readImplementation(c.client, account, policy);
    say(`implementation ${impl.address ?? 'none'}: ${impl.recognized ? 'a known bunker implementation' : `NOT RECOGNIZED (${impl.reason}); key states are not interpreted`}`);
    if (!impl.recognized) { await release(opened); return null; }
    let d: W.Discovery;
    if (targeted) {
      const keys: W.DerivedKey[] = [];
      for (const [role, list] of [[Role.rotating, hintN ?? []], [Role.emergency, hintE ?? []]] as const) for (const key of list) { const id = kid(c, role, key); const address = await derive(id); let state: W.DerivedKey['state']; try { state = await W.readKeyState(c.client, account, address); } catch { state = 'unknown'; } keys.push({ id, address, state }); }
      d = { keys, foreignActive: [], highestExamined: {} };
      say(`TARGETED scan from your hints: ${keys.length} path(s) examined. This is NOT an exhaustive discovery: other active keys may exist that were not examined, and nothing below says they do not.`);
    } else {
      d = await W.discoverKeys({ client: c.client, account, chainId: c.chainId, family: c.family, index: c.index, gap: Number(s(f, 'scan-gap') ?? 3), maxKeys: Number(s(f, 'max-keys') ?? 32), deriveAddress: derive, eventsFromBlock: 0n });
    }
    for (const k of d.keys) if (k.state !== 0) say(`  ${bunkerPathString(k.id)}  ${k.address}  ${k.state === 1 ? 'ACTIVE' : k.state === 2 ? 'retired' : 'unknown'}`);
    d.foreignActive.forEach((a) => say(`  active key that cannot be derived here: ${a} (found in events; authoritative keys() = 1)`));
    say(`device derivations: ${stats.device}${stats.cached ? `   (answered from the scan cache: ${stats.cached})` : ''}`);
    say('NOTE: with no journal every ACTIVE key must be treated as possibly exposed, and state 0 does not prove a key never signed.');
    saveCache(f, c, factory, account, fresh);
    return { c, opened, account, d, targeted, stats, live, policy };
  } catch (e) { await release(opened); throw e; }
}

/**
 * Derive a bounded list of PUBLIC path/address associations for the independent verifier (`bunker-verify --expected-list`, or the offline HTML page). The account
 * is computed from the initial keys derived on the device and the factory (the same identity anchor as everywhere else); an --account that differs is an error.
 * Nothing is signed; no xpub, chain code or key leaves the device. The file says where it came from, as a CLAIM: the user must obtain it independently of the
 * wallet whose operations it will check (another machine, no wallet database), and a match in the verifier is not proof that the list is authentic.
 */
async function exportAddresses(f: Flags) {
  const out = need(f, 'out'); const factory = need(f, 'factory') as Address;
  if (!s(f, 'schedule')) f.schedule = 'prague'; // not used here (nothing is submitted)
  const c = ctx(f);
  const from = Number(s(f, 'from') ?? 0); const count = Number(s(f, 'count') ?? 16);
  if (!Number.isInteger(from) || from < 0 || !Number.isInteger(count) || count < 1 || count > 256) throw new Error('--from must be >= 0 and --count 1 to 256');
  const which = s(f, 'role') ?? 'both'; if (!['normal', 'emergency', 'both'].includes(which)) throw new Error('--role must be normal, emergency or both');
  const roles = which === 'both' ? [Role.rotating, Role.emergency] : [which === 'emergency' ? Role.emergency : Role.rotating];
  const opened = await openSigner({ signer: (s(f, 'signer') as 'ledger' | 'trezor' | 'software') ?? 'ledger', chainId: c.chainId }, { insecureSoftwareSeed: f['insecure-software-seed'] === true });
  try {
    say('Deriving PUBLIC addresses on the signer (nothing is signed). On a Trezor each non-standard path asks for a confirmation (UnknownDerivationPath).');
    const rot0 = await opened.signer.getAddress(kid(c, Role.rotating, 0)); const emg0 = await opened.signer.getAddress(kid(c, Role.emergency, 0));
    const account = await c.client.readContract({ address: factory, abi: W.factoryAbi, functionName: 'getAddress', args: [[rot0, emg0], keccak256(toBytes(accountSaltPreimage(c.family, c.index)))] });
    if (s(f, 'account') && getAddress(s(f, 'account')!) !== getAddress(account)) throw new Error(`--account ${s(f, 'account')} is not the account computed from the keys on this device and the factory (${account}): different seed, passphrase, factory, family or index. Nothing was written`);
    const entries: Array<{ role: number; key: number; path: string; address: Address }> = [];
    for (const role of roles) for (let key = from; key < from + count; key++) {
      const id = kid(c, role, key);
      const address = key === 0 ? (role === Role.rotating ? rot0 : emg0) : await opened.signer.getAddress(id);
      entries.push({ role, key, path: bunkerPathString(id), address: getAddress(address) });
    }
    await release(opened);
    const doc = { format: 'bunker-expected-addresses/1', scheme: "m/44'/60'/family'/9999'/chain'/index'/role'/key'", account: getAddress(account), chainId: c.chainId, family: c.family, index: c.index,
      origin: { tool: 'bunker-recover export-addresses', generated: new Date().toISOString(), note: 'a claim by this file, informational only: obtain the list independently of the wallet whose operations you check' }, entries };
    mkdirSync(dirname(out) || '.', { recursive: true }); writeFileSync(out, JSON.stringify(doc, null, 2), { mode: 0o600 });
    say(`wrote ${entries.length} public path/address association(s) for account ${getAddress(account)} (chain ${c.chainId}, family ${c.family}, index ${c.index}) to ${out}`);
    say('PRIVACY: the file links your account to these (including future) public addresses for anyone who reads it; keep it as private as the wallet state directory. It contains no signature, xpub, chain code or key.');
    say(`Check an operation with:  bunker-verify op.json --chain-id ${c.chainId} --expected-list ${out}   (a match shows only that the replacement equals an entry of THIS list)`);
  } finally { await release(opened); }
}

async function retire(f: Flags) {
  const eoaEnv = need(f, 'eoa-key-env'); const eoaKey = process.env[eoaEnv] as Hex | undefined; if (!eoaKey) throw new Error(`environment variable ${eoaEnv} is empty`);
  const eoa = privateKeyToAccount(eoaKey);
  // --retire-active-others acts on the keys the scan FOUND; a targeted (hinted) scan is not exhaustive, so other active authorities may remain unretired
  if (f['retire-active-others'] === true && (s(f, 'hint-normal') !== undefined || s(f, 'hint-emergency') !== undefined) && f['accept-targeted-others'] !== true) throw new Error('--retire-active-others with --hint-normal/--hint-emergency would retire only the keys the TARGETED scan examined: other active authorities may remain, and the result would not mean "everything else is retired". Do a full scan (drop the hints), list the addresses with --retire, or add --accept-targeted-others to acknowledge this. Nothing was derived or signed');
  const r = await scan(f); if (!r) return;
  const { c, opened, account, d, targeted, live, policy } = r;
  try {
    const derived = d.keys.map((k) => k.address);
    W.assertNotBunkerAuthority(eoa.address, [...derived, ...d.foreignActive]);
    const emergencyActive = d.keys.filter((k) => k.id.role === Role.emergency && k.state === 1);
    const chosen = s(f, 'emergency-key') !== undefined ? emergencyActive.find((k) => k.id.key === Number(s(f, 'emergency-key'))) : emergencyActive[0];
    if (!chosen) throw new Error('no active emergency key was found among the examined paths for this (family, index); recovery needs an ACTIVE emergency key (with hints: --hint-emergency must include it)');
    // the signing key is re-derived LIVE and rechecked on-chain, whatever the cache or the hints said
    const chosenLive = await live(chosen.id);
    if (chosenLive.toLowerCase() !== chosen.address.toLowerCase()) throw new Error('the emergency key derived live differs from the one examined: refusing');
    if ((await W.readKeyState(c.client, account, chosenLive)) !== 1) throw new Error(`the emergency key ${chosenLive} is not active on the account any more: refusing`);
    // no journal: choose the replacement from a fresh range with a gap (state 0 is not proof of never-signed)
    let nextIdx: number;
    if (s(f, 'next-emergency-key') !== undefined) nextIdx = Number(s(f, 'next-emergency-key'));
    else if (targeted) throw new Error('with hints the tool cannot know which indices are unused: give the replacement emergency index explicitly with --next-emergency-key N (a fresh, never-used index; the tool checks that it is state 0 on-chain, which does NOT prove it never signed)');
    else nextIdx = W.nextKeyIndex(d, Role.emergency, null, Number(s(f, 'gap') ?? 1));
    if (!Number.isInteger(nextIdx) || nextIdx < 0) throw new Error('--next-emergency-key must be a key index');
    const nextId = kid(c, Role.emergency, nextIdx);
    const nextAddr = await live(nextId);
    const toRetire = f['retire-active-others'] === true ? [...d.keys.filter((k) => k.state === 1 && k.address.toLowerCase() !== chosen.address.toLowerCase()).map((k) => k.address), ...d.foreignActive] : list(f, 'retire').map((x) => getAddress(x));
    if (!toRetire.length) throw new Error('nothing to retire: use --retire ADDR,… or --retire-active-others');
    // the rotation retires the emergency key by itself; retiring other keys is the call
    const stateDir = s(f, 'state-dir') ?? `./bunker-recovery-${Date.now()}`; mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const journal = new W.ExposureJournal(new WN.FileStore(join(stateDir, 'journal.jsonl')));
    // keep ONLY the keys this tool can derive as "controlled": the lock-out check then insists that a usable key we control remains
    const controlled = [...derived, nextAddr];
    const fees = await feesOf(f, c.client);
    const prepared = await W.prepare({
      client: c.client, journal, account, chainId: c.chainId, entryPoint: c.entryPoint, schedule: c.schedule, implementations: policy, signer: { id: chosen.id, address: chosen.address }, next: { id: nextId, address: nextAddr }, controlled,
      calls: [encodeRetireKeysCall(account, toRetire)], gas: s(f, 'call-gas') ? { callGasLimit: BigInt(s(f, 'call-gas')!) } : undefined,
      // every key found active is treated as possibly exposed: it must not be chosen as the survivor
      exposed: d.keys.filter((k) => k.state === 1).map((k) => k.address), fees,
      knownKeys: Object.fromEntries(d.keys.map((k) => [bunkerPathString(k.id), k.address])),
    });
    say(`\n${W.formatReview(prepared.review, { signerKind: opened.signer.kind, submission: 'directly: handleOps sent by the EOA given with --eoa-key-env; this tool never contacts a bundler' })}\n`);
    say(`Fee policy: priority fee ${formatGwei(fees.maxPriorityFeePerGas ?? 0n)} gwei (explicit with --priority-fee-gwei; default is the node's suggestion with a 1 gwei floor), base-fee multiplier ${fees.baseFeeMultiplier}${fees.maxFeePerGasCap ? `, max fee cap ${formatGwei(fees.maxFeePerGasCap)} gwei` : ''}. The outer transaction uses the same policy.`);
    say(`Retiring: ${toRetire.join(', ')}`);
    // the direct path is the ONLY path here: establish it BEFORE the emergency key signs
    const ready = await W.checkDirectReadiness({ client: c.client, op: prepared.unsigned, eoaAddress: eoa.address, schedule: c.schedule, fees, explicitOuterGas: s(f, 'outer-gas') ? BigInt(s(f, 'outer-gas')!) : undefined });
    if (!ready.ready) throw new Error(`direct submission is not possible, nothing was signed:\n  - ${ready.problems.join('\n  - ')}`);
    say(`direct submission: READY (outer gas limit ${ready.outerGasLimit}, worst-case cost ${formatEther(ready.worstCaseCost ?? 0n)}, EOA balance ${formatEther(ready.balance ?? 0n)})`);
    say('This signs ONE operation with the emergency key. The submission is DIRECT (this tool never uses a bundler).');
    say('LIMITS: without the original journal the active keys may already be exposed; state 0 does not prove a key never signed; skipping indices does not establish the absence of historical exposure; retiring a key does not show an attacker has not already moved assets, upgraded the account or authorised another key.');
    if (!(await confirmTyped('Sign and submit?'))) { say('not signed'); return; }
    let signed;
    try { signed = await W.signPrepared(c.client, journal, opened.signer, prepared); }
    catch (e) {
      if (e instanceof W.SignerCancelled) { const r = W.rejectionOutcome(journal.ledger(), prepared.userOpHash); warn(r.kind === 'safe' ? 'signing was refused on the device: no signature was produced.' : `signing was refused for THIS attempt, but an earlier attempt of the same operation is not resolved (${r.kind === 'earlier_signature' ? 'a verified signature exists' : 'its outcome is unknown'}): the key stays recorded as exposed.`); return; }
      if (e instanceof W.SignatureMismatch) warn(`THE DEVICE ANSWERED, BUT THE SIGNATURE IS NOT FROM THE EXPECTED KEY: ${e.message}. Nothing was submitted; a signing took place and the requested key is treated as possibly exposed. Check the seed, passphrase and device.`);
      throw e;
    }
    say(`signed: ${prepared.userOpHash} (persisted in ${stateDir}/journal.jsonl before submission)`);
    await release(opened); // the last hardware interaction is over: restore the device NOW, before submission and the confirmation wait. The signature is already durable
    const res = await W.sendDirect({ client: c.client, journal, eoa, signed, chainId: c.chainId, entryPoint: c.entryPoint, schedule: c.schedule, fees, finality: c.finality, implementations: policy });
    say(res.sent ? `handleOps sent: ${res.txHash}` : `not sent: ${res.skipped}`);
    await watch(c, account, { authenticating: chosen.address, replacement: nextAddr, targets: toRetire }, journal, prepared.userOpHash, policy, { nextIdx });
  } finally { await release(opened); }
}

interface Outcome { authenticating?: Address; replacement?: Address; targets: Address[] }
async function watch(c: ReturnType<typeof ctx>, account: Address, o: Outcome, journal: W.ExposureJournal, hash: Hex, policy: W.ImplementationPolicy, extra: { nextIdx?: number } = {}, seconds = 120) {
  const t0 = Date.now(); let ob;
  while (Date.now() - t0 < seconds * 1000) { ob = await W.reconcile(c.client, journal, hash, c.finality, policy); if (ob.included || ob.bundleReverted.length) break; await new Promise((r) => setTimeout(r, 2000)); }
  if (!ob?.included) { say('not included yet; rerun `verify` later. The signed operation remains in the state-dir journal, and the emergency key is still exposed until it is retired.'); return; }
  say(`included in block ${ob.inclusionBlock}${ob.txHash ? `, enclosing transaction ${ob.txHash}` : ''}; application execution ${ob.executionSucceeded ? 'SUCCEEDED' : 'REVERTED'}`);
  if (!ob.executionSucceeded) say(`The execution (retireKeys) FAILED, but validation succeeded: the emergency key was ROTATED (it is retired and the replacement${extra.nextIdx !== undefined ? ` (emergency index ${extra.nextIdx})` : ''} is active) while NOTHING requested was retired. Run \`scan\` again, then retry with --emergency-key ${extra.nextIdx ?? '<the new index>'}.`);
  await verify(c, account, o, policy);
}

/** Authoritative reads. ONE block per observation: the implementation and every key state are read at the same block. Observed (tip) is kept apart from confirmed (RPC finalized block, or a depth heuristic that is labelled as such). */
async function verify(c: ReturnType<typeof ctx>, account: Address, o: Outcome, policy: W.ImplementationPolicy) {
  const items: Array<{ label: string; address: Address; want: 1 | 2 }> = [];
  if (o.authenticating) items.push({ label: 'authenticating emergency key (must be RETIRED: a rotation retires the key that signed)', address: o.authenticating, want: 2 });
  if (o.replacement) items.push({ label: 'replacement emergency key (must be ACTIVE)', address: o.replacement, want: 1 });
  for (const t of o.targets) items.push({ label: 'requested target (must be RETIRED)', address: t, want: 2 });
  say('\nAuthoritative reads (events are never used as evidence). In each observation the implementation and all key states are read at the SAME block:');
  const tipBlock = await c.client.getBlockNumber();
  let confirmBlock: bigint | null = null; let confirmWhy = '';
  try {
    if (c.finality.kind === 'tag') { confirmBlock = (await c.client.getBlock({ blockTag: 'finalized' })).number!; confirmWhy = `block ${confirmBlock}: the finalized block as REPORTED BY THE RPC PROVIDER`; }
    else { confirmBlock = tipBlock >= c.finality.depth ? tipBlock - c.finality.depth : 0n; confirmWhy = `block ${confirmBlock}: ${c.finality.depth} blocks below the tip, a confirmation-DEPTH HEURISTIC, NOT protocol finality`; }
  } catch (e) { confirmWhy = `unavailable (${(e as Error).message.split('\n')[0]})`; }
  const read = async (at: bigint) => {
    const impl = await W.readImplementation(c.client, account, policy, at);
    if (!impl.recognized) return { impl, states: null as null };
    const states: Record<string, number> = {};
    for (const it of items) states[it.address.toLowerCase()] = (await W.readKeyStateChecked(c.client, account, it.address, policy, at)).state ?? -1;
    return { impl, states };
  };
  const tip = await read(tipBlock);
  say(`  observation at the chain tip (block ${tipBlock}): implementation ${tip.impl.address ?? 'none'} ${tip.impl.recognized ? '(a known bunker implementation)' : `NOT RECOGNIZED: ${tip.impl.reason}`}`);
  if (!tip.states) { say('  The account is not (or no longer) running a bunker implementation known to this tool. A deliberate migration is not a failed rotation, but it is NOT a bunker retirement: nothing below can be claimed.'); return; }
  let conf: Awaited<ReturnType<typeof read>> | null = null;
  if (confirmBlock !== null) { try { conf = await read(confirmBlock); } catch (e) { confirmWhy += ` (read failed: ${(e as Error).message.split('\n')[0]})`; } }
  say(`  confirmation observation at ${confirmWhy}${conf && !conf.states ? ' — implementation not recognized there: no state is interpreted' : ''}`);
  const name = (v: number | undefined) => (v === undefined ? 'unknown' : v === 0 ? 'state 0 (unused)' : v === 1 ? 'ACTIVE' : v === 2 ? 'RETIRED' : 'not interpreted');
  let allObserved = true; let allConfirmed = conf !== null;
  for (const it of items) {
    const k = it.address.toLowerCase(); const t = tip.states[k]; const cf = conf?.states?.[k];
    const okT = t === it.want; const okC = cf === it.want; if (!okT) allObserved = false; if (!okC) allConfirmed = false;
    say(`  ${getAddress(it.address)}  ${it.label}\n      tip: ${name(t)} ${okT ? '✔ as expected' : '✘ NOT as expected'};   confirmation level: ${conf?.states ? `${name(cf)} ${okC ? '✔' : '✘'}` : 'not established'}`);
  }
  say(`  RESULT: ${allObserved ? 'every expectation holds at the chain tip (observed)' : 'AT LEAST ONE EXPECTATION DOES NOT HOLD at the chain tip'}; ${allConfirmed ? `all are also in the confirmation-level observation (${c.finality.kind === 'tag' ? 'RPC-finalized' : 'depth heuristic, not protocol finality'})` : 'NOT all are confirmed at the confirmation level yet (re-run `verify` later)'}.`);
  say('Retiring a key does not show an attacker has not already used its authority (moved assets, upgraded the account, authorised another key). State 0 does not prove a key never signed.');
}

async function main() {
  const { cmd, f } = parse(process.argv.slice(2));
  switch (cmd[0]) {
    case 'scan': { const r = await scan(f); if (r) await release(r.opened); return; }
    case 'retire': return retire(f);
    case 'export-addresses': return exportAddresses(f);
    case 'verify': { const c = ctx(f); const account = need(f, 'account') as Address; return verify(c, account, { authenticating: s(f, 'authenticating-key') ? getAddress(s(f, 'authenticating-key')!) : undefined, replacement: s(f, 'replacement-key') ? getAddress(s(f, 'replacement-key')!) : undefined, targets: list(f, 'addresses').map((x) => getAddress(x)) }, await policyOf(f, c.client)); }
    default: say(HELP);
  }
}
main().catch((e) => { warn(`error: ${(e as Error).message}`); process.exit(1); });
export { ask, formatEther };
