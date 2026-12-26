#!/usr/bin/env node
// bunker: command-line wallet. Workflow for every operation: Prepare → Estimate → Review → Sign → Submit (no remote request ever carries a real
// signature except the submission itself). Hardware devices are used for addresses and signatures only.
import { createPublicClient, createWalletClient, defineChain, formatEther, http, keccak256, parseEther, toBytes, isAddress, getAddress, formatGwei, type Address, type Hex } from 'viem';
import { accountSaltPreimage, bunkerPathString, Role, ENTRYPOINT_V09, encodeAddKeysCall, encodeRetireKeysCall, SCHEDULE_PRAGUE, SCHEDULE_EIP8037, type BunkerKeyId, type Call, type GasSchedule } from '@bunker/core';
import * as W from '@bunker/wallet';
import * as WN from '@bunker/wallet/node';
import { assertNoWallet, ensureDir, guardLayout, loadConfig, paths, saveConfig, writeSecretFile, type Config } from './config.ts';
import { ask, askHidden, confirmTyped, say, warn } from './io.ts';
import { openSigner, type OpenedSigner } from './signers.ts';
import * as R from './recovery.ts';
import { existsSync, mkdirSync as _mk, writeFileSync as _wf } from 'node:fs';
import { dirname as _dn } from 'node:path';
import { parseAbi } from 'viem';

type Flags = Record<string, string | boolean>;
function parseArgs(argv: string[]): { cmd: string[]; flags: Flags } {
  const cmd: string[] = []; const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) { const k = a.slice(2); const n = argv[i + 1]; if (n !== undefined && !n.startsWith('--')) { flags[k] = n; i++; } else flags[k] = true; } else cmd.push(a);
  }
  return { cmd, flags };
}
const str = (f: Flags, k: string): string | undefined => (typeof f[k] === 'string' ? (f[k] as string) : undefined);
const need = (f: Flags, k: string): string => { const v = str(f, k); if (!v) throw new Error(`--${k} is required`); return v; };
const num = (f: Flags, k: string, d: number): number => (str(f, k) !== undefined ? Number(str(f, k)) : d);

const SCHEDULES: Record<string, GasSchedule> = { prague: SCHEDULE_PRAGUE, eip8037: SCHEDULE_EIP8037 };

const HELP = `bunker: Bunker Mode ERC-4337 account, command line

  init      --rpc URL --chain-id N --schedule prague|eip8037 --factory ADDR [--bundler URL] [--family 0] [--index 0]
            [--signer ledger|trezor|software] [--entry-point ADDR] [--priority-fee-gwei X] [--fee-multiplier 2] [--finality-depth N]
  eoa       create [--passphrase-env VAR | --unattended-plaintext] | address | show | export | sweep [--to ADDR (default: the account)] [--token A,B] [--erc721 ADDR:ID,…] [--erc1155 ADDR:ID,…] [--drain | --reserve-wei N] [--execute] | delete
  account    print the account address only
  deploy    [--emergency-address ADDR [--label L]]  deploy the account through the factory, paid by the submission EOA (keys derived on the device). --emergency-address authorises an EXTERNALLY supplied address
            (public address only: no key, no signature) instead of the derived emergency key; the account address then depends on it (see docs/recovery/R1B_STATUS.md)
  deposit   --amount ETH   fund the account's EntryPoint deposit from the submission EOA
  status    account, keys, deposit, nonce, submission EOA, unresolved operations and pending exposure
  send      [--export FILE] [--no-submit] [--allow-eoa-recipient] [--require-fallback] [--check-fallback] --to ADDR [--value ETH] [--data 0x] [--role rotating|emergency] [--signer-key N] [--lane N] [--call-gas N] [--pvg N] (explicit limits when estimation is unavailable) [--via bundler|direct] [--yes] [--no-wait]
  rotate    rotation only (same as send with no calls)
  keys      export --role emergency --key N --out FILE [--raw] [--password-env VAR] [--allow-unauthorized]   (SOFTWARE test signer on a development chain only; encrypted Web3 keystore by default; hardware REFUSES; --allow-rotating for role rotating)
            add --address ADDR [--label L]   authorise an EXTERNALLY supplied authority (public address only; typed confirmation; never asks it to sign)
            list [--rederive [--scan-gap N, default 4]] [--record-external [--label L]] [--verbose] | prederive [--count N] [--role normal|emergency|both] [--clear] | verify --role normal|emergency --key N | add --key N|next [--role rotating] | retire --address ADDR   (add/retire are self-calls inside a rotating operation, checked by the lock-out check)
            'list' is read-only and contacts no hardware; --rederive re-derives on the device and compares with the local records. 'prederive' derives PUBLIC addresses in advance (nothing signed).
  submit    HASH [--via bundler|direct] [--bundler URL] [--beneficiary ADDR] [--outer-gas N] [--outer-max-fee-wei N] [--outer-priority-wei N] [--replace-outer]   retransmit the SAME signed operation (no device, no new signature): again, through another bundler, or directly
  replace   HASH [--yes]   FEE-ONLY replacement of an unresolved operation: same nonce, replacement signer and calls; needs one device confirmation; changed calls = a new send
  export    HASH --out FILE [--with-signature]   write the operation JSON for the independent verifier (unsigned by default)
  send/rotate/keys add/keys retire ... --signer-address ADDR --export-unsigned FILE   EXTERNAL SIGNING: authenticate with an active authority this wallet need not control; records the signing intent, writes the unsigned request, signs nothing
  import-signature HASH (--signature 0x… | --file FILE)   verify (hash, 65 bytes, v, recovered authority, unchanged operation) and persist an externally produced signature; then "bunker submit HASH"
  recovery-key create --out FILE [--raw-out FILE] [--label L] [--account-assoc] [--password-env VAR] | verify --file FILE | list   an INDEPENDENT recovery key (encrypted backup verified from the saved file before it may be authorised)
  recovery-descriptor export --out FILE   public descriptor of the account (no secrets; no signer needed)
  ops       [--verbose | --porcelain]  list operations (concise by default) and key exposure from the journal
  reconcile [HASH] [--watch SECONDS] [--fallback-after SECONDS]   observe the chain; optional automatic direct fallback
Global: --password-env VAR (passwords are never accepted on the command line), --allow-pending-exposed, --insecure-software-seed (dev chain only), --passphrase-env VAR (submission EOA passphrase), --home DIR`;

function chainOf(cfg: Config) { return defineChain({ id: cfg.chainId, name: `chain-${cfg.chainId}`, nativeCurrency: { name: 'native', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [cfg.rpcUrl] } } }); }
const publicClient = (cfg: Config): W.Client => createPublicClient({ chain: chainOf(cfg), transport: http(cfg.rpcUrl) }) as W.Client;
const feePolicy = (cfg: Config): W.FeePolicy => ({ baseFeeMultiplier: cfg.fees?.baseFeeMultiplier, maxPriorityFeePerGas: cfg.fees?.maxPriorityFeePerGas ? BigInt(cfg.fees.maxPriorityFeePerGas) : undefined, maxFeePerGasCap: cfg.fees?.maxFeePerGasCap ? BigInt(cfg.fees.maxFeePerGasCap) : undefined });
const finalityOf = (cfg: Config): W.Finality => (cfg.finality?.depth ? { kind: 'depth', depth: BigInt(cfg.finality.depth) } : { kind: 'tag' });
/** Early-block hash: stable on a real chain, different after a dev chain was reset and rebuilt (its genesis alone is identical every time). */
async function fingerprintOf(cfg: Config): Promise<{ block: string; hash: string } | undefined> {
  const client = publicClient(cfg);
  const tip = await client.getBlockNumber();
  const n = tip >= 1n ? 1n : 0n;
  const b = await client.getBlock({ blockNumber: n });
  if (n === 0n) return undefined; // a chain with only a genesis block cannot be fingerprinted yet
  return { block: String(n), hash: b.hash! };
}
/** Refuse to use a state directory against a different chain than the one it was initialised on (stale config + reset dev chain). */
async function guardChain(cfg: Config): Promise<void> {
  const client = publicClient(cfg);
  const id = await client.getChainId();
  if (id !== cfg.chainId) throw new Error(`the RPC reports chain id ${id} but this state directory is for chain ${cfg.chainId}`);
  if (!cfg.chainFingerprint) { const fp = await fingerprintOf(cfg); if (fp) { cfg.chainFingerprint = fp; saveConfig(cfg); } return; }
  let b; try { b = await client.getBlock({ blockNumber: BigInt(cfg.chainFingerprint.block) }); } catch { b = null; }
  if (!b || b.hash !== cfg.chainFingerprint.hash) throw new Error(`this state directory (${paths().dir}) belongs to a DIFFERENT chain than the one the RPC serves (block ${cfg.chainFingerprint.block} differs): the chain was probably reset. Its journal, addresses and account are stale. Delete the directory (or use a new BUNKER_HOME) and start again with init; do not reuse it`);
}
/**
 * The account recorded in the configuration must be the account that the recorded initial key list and salt compute to (the factory's CREATE2 address). A PRE-format-2 binary's `bunker deploy` knows
 * nothing about an externally supplied emergency authority: on such a wallet it deploys a DIFFERENT account (derived keys only) and overwrites `account` in the configuration (docs/recovery/JOURNAL_COMPAT.md).
 * This version then refuses to continue on a configuration whose account no longer matches the recipe it recorded at deployment. A wallet without a recorded recipe (made by an older version) is unaffected.
 */
async function guardAccount(cfg: Config): Promise<void> {
  if (!cfg.account || !cfg.initialKeys?.length) return;
  const predicted = await publicClient(cfg).readContract({ address: cfg.factory, abi: W.factoryAbi, functionName: 'getAddress', args: [cfg.initialKeys, cfg.salt] }) as Address;
  if (predicted.toLowerCase() !== cfg.account.toLowerCase()) throw Object.assign(new Error(`the configuration (${paths().config}) names account ${cfg.account}, but the initial key list and salt recorded when this wallet was created compute to ${predicted}. The configuration was changed after deployment (an older version's \`deploy\` does this on a wallet with an externally supplied emergency authority: it creates a different account). Refusing to operate. Restore "account" to ${predicted} in the configuration (and never run an older binary on this directory), or use a new BUNKER_HOME`), { name: 'ConfigAccountMismatch' }); // the name lets best-effort commands (descriptor, key export) re-throw instead of treating it as an unreachable RPC
}
const saltOf = (cfg: Config): Hex => keccak256(toBytes(accountSaltPreimage(cfg.family, cfg.index)));
const kid = (cfg: Config, role: number, key: number): BunkerKeyId => ({ family: cfg.family, chainId: cfg.chainId, index: cfg.index, role: role as 0 | 1, key });

/** The known bunker implementations: configured, else the factory's immutable ACCOUNT_IMPLEMENTATION (read once and stored). */
async function policyOf(cfg: Config, client: W.Client): Promise<W.ImplementationPolicy> {
  if (!cfg.implementations?.length) {
    const impl = await client.readContract({ address: cfg.factory, abi: parseAbi(['function ACCOUNT_IMPLEMENTATION() view returns (address)']), functionName: 'ACCOUNT_IMPLEMENTATION' });
    cfg.implementations = [impl]; saveConfig(cfg);
  }
  return { addresses: cfg.implementations };
}
/** Operation export for the independent verifier: the same JSON the bundler RPC uses (EntryPoint v0.9 unpacked form). Unsigned unless `withSignature` (a signed operation is sensitive: written 0600, never printed). */
function exportOp(file: string, fields: W.OpFields, signature?: Hex) {
  _mk(_dn(file) || '.', { recursive: true });
  _wf(file, W.operationJson(fields, signature), { mode: 0o600 });
}
const verifierHint = (cfg: Config, file: string, signer?: Address, next?: Address) => `node packages/verifier/dist/src/cli.js ${file} --chain-id ${cfg.chainId}${signer ? ` --expected-signer ${signer}` : ''}${next ? ` --expected-next ${next}  # obtain this address independently of this wallet` : ''}`;

async function eoaSession(f: Flags): Promise<W.EoaSession> {
  const p = paths().eoa;
  const info = WN.eoaInfo(p);
  let pass: string | undefined;
  if (info.mode === 'encrypted') { const env = str(f, 'passphrase-env'); pass = env ? process.env[env] : await askHidden('Submission EOA passphrase: '); if (!pass) throw new Error('no passphrase'); }
  return new W.EoaSession(WN.loadEoaKey(p, pass));
}
async function openJournal(): Promise<W.ExposureJournal> {
  ensureDir();
  const store = new WN.FileStore(paths().journal, { onRecovered: (i) => warn(`journal: a damaged tail (${i.discardedBytes} bytes) from an interrupted write was cut off and saved to ${i.savedTo}`) });
  return new W.ExposureJournal(store);
}
/** Prominent warning (never a refusal): the journal holds records for an account that is not this wallet's. */
function warnForeign(cfg: Config, journal: W.ExposureJournal): void {
  if (!cfg.account) return;
  const f = WN.foreignAccountRecords(journal.store.readAll(), cfg.account);
  if (f.length) warn(`WARNING: the journal contains ${f.length} record(s) for a DIFFERENT account (${[...new Set(f.map((x) => x.account))].join(', ')}; entries ${f.map((x) => x.seq).join(', ')}) than this wallet's ${cfg.account}. An older bunker binary was probably run in this directory (see docs/recovery/JOURNAL_COMPAT.md section 7). Nothing is refused and nothing is removed; keys named in those records are treated as exposed. Do not use an older binary here`);
}
const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;
const viaOf = (cfg: Config, f: Flags): 'bundler' | 'direct' => ((str(f, 'via') ?? (cfg.bundlerUrl ? 'bundler' : 'direct')) === 'direct' ? 'direct' : 'bundler');
const reviewOpts = (cfg: Config, f: Flags, signerKind: string): W.ReviewOptions => ({ signerKind, submission: viaOf(cfg, f) === 'direct' ? 'directly: handleOps sent by the submission EOA; no bundler is contacted (not even for estimation)' : `through the bundler ${str(f, 'bundler') ?? cfg.bundlerUrl ?? '(none configured)'}` });
const signerWord = (kind: string) => (kind === 'software' ? 'the software signer' : 'the device');

/** The wallet's address book: recorded associations (config), the journal's, and prepared (prederived) ones; plus a per-process memo of live device derivations. */
function bookOf(cfg: Config, journal: W.ExposureJournal): W.AddressBook {
  cfg.addresses ??= {};
  const pre = cfg.account ? W.validPrederived(cfg.prederived, { account: cfg.account, chainId: cfg.chainId, family: cfg.family, index: cfg.index }) : { entries: {}, dropped: 0 };
  if (pre.reason || pre.dropped) warn(`prepared addresses: ${pre.reason ?? `${pre.dropped} entr${pre.dropped === 1 ? 'y' : 'ies'} outside this wallet's namespace or malformed`} (ignored; \`bunker keys prederive --clear\` removes them)`);
  const led = journal.ledger();
  return new W.AddressBook({ recorded: cfg.addresses, journal: W.journalAssociations(led), prederived: pre.entries, external: Object.fromEntries([...led.authorities.values()].map((a) => [a.address.toLowerCase(), a.label])) });
}
const PATH_RE = /^m\/44'\/60'\/(\d+)'\/9999'\/(\d+)'\/(\d+)'\/(\d+)'\/(\d+)'$/;
/** Key discovery lives in the shared wallet library (W.discoverWithBook); this wrapper only persists the address records after a live derivation. */
async function discover(cfg: Config, client: W.Client, book: W.AddressBook, derive: ((id: BunkerKeyId) => Promise<Address>) | null, roles?: readonly number[], forceLive = false, onMismatch?: (e: W.AddressMismatch) => void, gap = 1) {
  if (!cfg.account) throw new Error('no account yet: run `bunker deploy`');
  const d = await W.discoverWithBook({ client, account: cfg.account, chainId: cfg.chainId, family: cfg.family, index: cfg.index, book, derive, roles, forceLive, onMismatch, gap }); // shared with the browser extension
  if (derive) saveConfig(cfg); // a read-only discovery writes nothing
  return d;
}

async function cmdInit(f: Flags) {
  const sched = SCHEDULES[need(f, 'schedule')];
  if (!sched) throw new Error(`--schedule must be one of ${Object.keys(SCHEDULES).join(', ')} (there is no default: the verification-gas bound belongs to one gas schedule)`);
  assertNoWallet(); // before anything is created or written
  ensureDir();
  const cfg: Config = {
    version: 1, chainId: num(f, 'chain-id', NaN), rpcUrl: need(f, 'rpc'), bundlerUrl: str(f, 'bundler'), entryPoint: (str(f, 'entry-point') as Address | undefined) ?? ENTRYPOINT_V09, schedule: sched,
    factory: need(f, 'factory') as Address, salt: '0x', family: num(f, 'family', 0), index: num(f, 'index', 0), signer: (str(f, 'signer') as Config['signer'] | undefined) ?? 'ledger',
    fees: { baseFeeMultiplier: str(f, 'fee-multiplier') ? Number(str(f, 'fee-multiplier')) : undefined, maxPriorityFeePerGas: str(f, 'priority-fee-gwei') ? String(BigInt(Math.round(Number(str(f, 'priority-fee-gwei')) * 1e9))) : undefined },
    finality: f['finality-depth'] ? { depth: Number(str(f, 'finality-depth')) } : undefined,
    implementations: str(f, 'implementation') ? str(f, 'implementation')!.split(',').map((x) => getAddress(x.trim())) : undefined,
  };
  if (!Number.isInteger(cfg.chainId)) throw new Error('--chain-id is required');
  cfg.salt = saltOf(cfg);
  cfg.chainFingerprint = await fingerprintOf(cfg);
  saveConfig(cfg);
  say(`configuration written to ${paths().config}`);
  say(`derivation: m/44'/60'/${cfg.family}'/9999'/${cfg.chainId}'/${cfg.index}'/role'/key'   (role 0 = emergency, 1 = rotating; 9999' is a proposed, unregistered identifier)`);
  say('next: `bunker eoa create`, fund it with a small amount, then `bunker deploy`');
}

async function cmdEoa(sub: string | undefined, f: Flags) {
  const cfg = loadConfig(); const p = paths().eoa;
  if (sub === 'create') {
    const unattended = f['unattended-plaintext'] === true;
    let pass: string | undefined;
    if (!unattended) { const env = str(f, 'passphrase-env'); pass = env ? process.env[env] : await askHidden('New submission EOA passphrase: '); if (!pass) throw new Error('a passphrase is required (or --unattended-plaintext)'); if (!env && (await askHidden('Repeat: ')) !== pass) throw new Error('passphrases differ'); }
    else warn('WARNING: the key will be stored UNENCRYPTED (mode 0600) so that unattended fallback works without a passphrase. Anyone who can read this file controls the EOA\'s balance. Keep that balance small.');
    const addr = WN.saveEoa(p, W.generateEoaKey(), { passphrase: pass, plaintextUnattended: unattended });
    say(`submission EOA ${addr}  (independent random key; NOT derived from any bunker seed)`);
    say('It is an ordinary software-key EOA for paying outer transaction gas only. It has NO authority over the account. Fund a small operational balance only; never send assets or large amounts to it.');
  } else if (sub === 'address') {
    say(WN.eoaInfo(p).address); // address only, for scripting (no network, no key access)
  } else if (sub === 'show') {
    const info = WN.eoaInfo(p); const client = publicClient(cfg);
    const bal = await client.getBalance({ address: info.address });
    const fee = await W.computeFees(client, feePolicy(cfg));
    const adv = W.balanceAdvice(bal, 1_500_000n * fee.maxFeePerGas);
    say(`submission EOA ${info.address} (${info.mode})\nbalance ${formatEther(bal)}\n${adv.message}`);
  } else if (sub === 'export') {
    warn('The submission key controls the EOA balance only. Exporting it puts it on your screen.');
    if (!(await confirmTyped('Export the private key?', 'export'))) return;
    say(WN.loadEoaKey(p, str(f, 'passphrase-env') ? process.env[str(f, 'passphrase-env')!] : await askHidden('Passphrase: ')));
  } else if (sub === 'sweep') {
    const s = await eoaSession(f); const client = publicClient(cfg);
    const to = getAddress(str(f, 'to') ?? cfg.account ?? need(f, 'to')); // default destination: the bunker account
    const csv = (k: string) => (str(f, k) ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const pair = (x: string) => { const [t, id] = x.split(':'); if (!t || id === undefined) throw new Error(`expected ADDRESS:ID, got ${x}`); return { token: getAddress(t), id: BigInt(id) }; };
    const items: W.SweepItem[] = [
      ...csv('token').map((t) => ({ standard: 'erc20' as const, token: getAddress(t) })),
      ...csv('erc721').map((x) => ({ standard: 'erc721' as const, ...pair(x) })),
      ...csv('erc1155').map((x) => ({ standard: 'erc1155' as const, ...pair(x) })),
    ];
    const fee = await W.computeFees(client, feePolicy(cfg));
    const drain = f.drain === true;
    const reserve = str(f, 'reserve-wei') ? BigInt(str(f, 'reserve-wei')!) : 3n * 1_500_000n * fee.maxFeePerGas; // same operational reserve as `eoa show`
    if (drain && str(f, 'reserve-wei')) throw new Error('--drain and --reserve-wei contradict each other');
    const plan = await W.planSweep(client, s.address, to, items, drain ? { kind: 'drain' } : { kind: 'reserve', reserve }, fee);
    say(`sweep ${s.address} → ${to}   mode: ${drain ? 'DRAIN (send everything, leave nothing for future gas: use when retiring or replacing this EOA)' : `keep an operational reserve of ${formatEther(reserve)} (ordinary maintenance; use --drain to empty the EOA)`}`);
    plan.transfers.forEach((t) => say(`  ${t.description} → ${to}   (gas limit ${t.gas})`));
    plan.skipped.forEach((k) => say(`  NOT ATTEMPTED ${k.description}: ${k.reason}`));
    { const n = plan.native; say(`  native: balance ${formatEther(plan.eoaBalance)}; token transfers can cost up to ${formatEther(plan.tokenMaxCost)}; ${W.NATIVE_FAILURES.includes(n.outcome) ? `THE NATIVE TRANSFER CANNOT BE PLANNED (${n.note}); a real run would report the sweep as INCOMPLETE` : n.amount > 0n ? `about ${formatEther(n.amount)} would be sent (estimated gas ${n.gasLimit} for a transfer to ${to}, up to ${formatEther(n.maxCost)} at ${formatGwei(fee.maxFeePerGas)} gwei max)` : `nothing would be sent: ${n.note}`}`);
      say(`  estimated native balance remaining on the EOA: at least ${formatEther(plan.estimatedRemaining)}${drain ? '' : ` (reserve ${formatEther(reserve)})`}`); }
    say('  The sweep is NOT atomic: each transfer is a separate transaction, and each is verified afterwards. A retry re-plans from the current balances, but is only safe once no earlier sweep transaction is still pending: if a step reports UNKNOWN, nothing further is sent and you must check the EOA\'s transactions first.');
    say(`  ${plan.note}`);
    if (f.execute !== true) { say('dry run; pass --execute to send'); return; }
    if (!(await confirmTyped(`Sweep to ${to}${drain ? ' (FULL DRAIN)' : ''}?`))) return;
    const wallet = createWalletClient({ account: s.account, chain: chainOf(cfg), transport: http(cfg.rpcUrl) });
    const r = await W.executeSweep(client, plan, (tx) => wallet.sendTransaction(tx), (st) => say(`  ${st.status.toUpperCase().padEnd(13)} ${st.description}${st.hash ? `  tx ${st.hash}` : ''}\n                ${st.detail}`));
    say(r.complete ? 'sweep complete: every attempted transfer was verified.' : r.uncertain ? 'SWEEP STOPPED, OUTCOME UNCERTAIN: a transaction may still be pending or mined. Nothing further was sent. Check the EOA\'s transactions (and the hash above), then run the sweep again.' : 'SWEEP INCOMPLETE OR UNVERIFIED: see the steps above. Nothing was undone; run the sweep again to retry what is left (nothing is pending).');
    if (r.remaining.length) say(`  still on the EOA:\n${r.remaining.map((x) => `    ${x}`).join('\n')}`);
    say(`  native balance remaining on the EOA: ${r.nativeRemaining === null ? 'could not be read' : formatEther(r.nativeRemaining)}`);
    if (!r.complete) process.exitCode = 1;
  } else if (sub === 'delete') {
    const info = WN.eoaInfo(p); const client = publicClient(cfg);
    const bal = await client.getBalance({ address: info.address });
    if (bal > 0n) { warn(`the submission EOA still holds ${formatEther(bal)}. To retire this key, empty it first with \`bunker eoa sweep --drain --execute\` (the default sweep keeps an operational reserve). Only the assets you list (--token, --erc721, --erc1155) plus native are swept: unlisted non-native assets are NOT checked and would be lost with the key, and a little unused fee headroom may remain.`); if (!(await confirmTyped('Delete the key file anyway and give up this balance?', 'delete anyway'))) return; }
    else if (!(await confirmTyped('Delete the submission key file? Make sure no tokens or NFTs remain on that address', 'delete'))) return;
    const { unlinkSync } = await import('node:fs'); unlinkSync(p); say('deleted');
  } else throw new Error('eoa: create | show | export | sweep | delete');
}

async function cmdDeploy(f: Flags) {
  const cfg = loadConfig();
  if (!cfg.account && WN.existingWallet(paths().dir).journalEntries) throw new Error(`${paths().dir} has a journal with entries but its configuration names no account: this directory already holds a wallet. Refusing to deploy a new account into it: use a new BUNKER_HOME`);
  const client = publicClient(cfg); const opened = await openSigner(cfg, { insecureSoftwareSeed: f['insecure-software-seed'] === true });
  try {
    const extArg = str(f, 'emergency-address');
    const rot = await opened.signer.getAddress(kid(cfg, Role.rotating, 0));
    // an EXTERNALLY supplied emergency authority replaces the derived emergency key: only its public address is needed (no derivation, no secret, no signature)
    const emg = extArg ? undefined : await opened.signer.getAddress(kid(cfg, Role.emergency, 0));
    await releaseDevice(opened); // the derivations are done: no further device interaction is needed (a Trezor returns to Strict before the review and the network steps)
    let external: { address: Address; label?: string } | undefined;
    if (extArg) {
      let eoaAddr: Address | undefined; try { eoaAddr = WN.eoaInfo(paths().eoa).address; } catch { /* none yet */ }
      external = await R.acceptExternalAuthority(cfg, f, { address: extArg, derived: [rot, ...Object.values(cfg.addresses ?? {})], submissionEoa: eoaAddr, plan: [rot] }); // no chain state to read: the account does not exist yet
    }
    const keys: Address[] = external ? [rot, external.address] : [rot, emg!];
    const predicted = await client.readContract({ address: cfg.factory, abi: W.factoryAbi, functionName: 'getAddress', args: [keys, cfg.salt] });
    if (cfg.account && cfg.account.toLowerCase() !== predicted.toLowerCase()) throw new Error(`this wallet directory already has account ${cfg.account}; these keys would create a DIFFERENT account (${predicted}) and replace it in the configuration. Refusing: use a new BUNKER_HOME for a second account`);
    say(`rotating key  ${rot}  ${bunkerPathString(kid(cfg, Role.rotating, 0))}\n${external ? `EXTERNAL emergency authority ${external.address}${external.label ? `  "${external.label}"` : ''}  (supplied by you: no derivation path, no key held or requested by this wallet)` : `emergency key ${emg}  ${bunkerPathString(kid(cfg, Role.emergency, 0))}`}\naccount       ${predicted}  (factory ${cfg.factory})`);
    if (external) say('NOTE: with an external emergency address the account address is NOT recomputable from the seed alone: it depends on the initial key list [rotating(0), external] and the salt, which `bunker recovery-descriptor export` records explicitly. Keep that descriptor.');
    W.assertNotBunkerAuthority((await eoaSession(f)).address, keys);
    const finish = async (record: boolean): Promise<void> => {
      cfg.account = predicted; cfg.initialKeys = keys; // (an account that already existed keeps the earlier behaviour: no address records are written for it, so the stale-record guards work as before)
      if (record) { (cfg.addresses ??= {})[bunkerPathString(kid(cfg, Role.rotating, 0))] = rot; if (emg) cfg.addresses[bunkerPathString(kid(cfg, Role.emergency, 0))] = emg; }
      saveConfig(cfg);
      if (external) { const j = await openJournal(); try { await W.registerAuthority(j, { address: external.address, origin: 'external', label: external.label, account: predicted, note: 'initial emergency authority supplied at account creation', ...(cfg.recoveryKeys?.some((k) => k.address.toLowerCase() === external!.address.toLowerCase()) ? { backupVerified: true } : {}) }); } finally { j.store.close(); } }
    };
    if ((await client.getCode({ address: predicted })) && (await client.getCode({ address: predicted })) !== '0x') { say('already deployed'); await finish(false); return; }
    if (!(await confirmTyped(external ? 'Deploy the account with the rotating key and the external emergency authority?' : 'Deploy the account with these two keys?'))) return;
    const s = await eoaSession(f);
    const wallet = createWalletClient({ account: s.account, chain: chainOf(cfg), transport: http(cfg.rpcUrl) });
    const hash = await wallet.writeContract({ address: cfg.factory, abi: W.factoryAbi, functionName: 'createAccount', args: [keys, cfg.salt] });
    const r = await client.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`deployment transaction ${hash} reverted`);
    const states = await W.readKeyStates(client, predicted, keys);
    if (keys.some((k) => states[k.toLowerCase()] !== 1)) throw new Error('deployed, but the keys are not active as expected: do not use this account');
    await finish(true);
    say(`deployed ${predicted} in ${hash}; both keys read back as active (observed at the chain tip, not finalized)`);
    say('Funding: the account has TWO separate funding destinations.\n  - the EntryPoint DEPOSIT pays the gas of operations: `bunker deposit --amount ETH` (from the submission EOA)\n  - the account\'s own BALANCE is what its calls can spend (send ETH to the account address directly); the EntryPoint can also draw a missing prefund from it\n  `bunker status` shows both.');
  } finally { await releaseDevice(opened); }
}

async function cmdDeposit(f: Flags) {
  const cfg = loadConfig(); const client = publicClient(cfg); if (!cfg.account) throw new Error('deploy first');
  const s = await eoaSession(f); const amount = parseEther(need(f, 'amount'));
  say(`deposit ${formatEther(amount)} from the submission EOA ${s.address} to the account's EntryPoint deposit`);
  if (!(await confirmTyped('Proceed?'))) return;
  const wallet = createWalletClient({ account: s.account, chain: chainOf(cfg), transport: http(cfg.rpcUrl) });
  const h = await wallet.writeContract({ address: cfg.entryPoint, abi: W.entryPointAbi, functionName: 'depositTo', args: [cfg.account], value: amount });
  await client.waitForTransactionReceipt({ hash: h }); say(`deposited in ${h}`);
}

/**
 * Authorities WITHOUT a derivation path: ACTIVE keys discovered on chain (known as external, or unknown) and every registered external authority / recovery key with its authoritative state.
 * Display only: this wallet never selects any of them for routine operations and never falls back to them.
 */
async function printExternal(cfg: Config, client: W.Client, book: W.AddressBook, journal: W.ExposureJournal, d: W.Discovery | null, printForeign = true): Promise<void> {
  const led = journal.ledger(); const shown = new Set<string>();
  for (const a of d?.foreignActive ?? []) {
    shown.add(a.toLowerCase()); const x = book.externalOf(a);
    if (!printForeign || book.ofAddress(a)) continue; // a derived key found by its record (or printed by the caller): not repeated here
    say(x ? `  EXTERNAL authority ${a}${x.label ? `  "${x.label}"` : ''}  ACTIVE  [no derivation path; supplied by the user; never selected for routine operations]` : `  ACTIVE key with no derivation path known locally: ${a}  (run \`bunker keys list --rederive\` to search for it on the device)`);
  }
  for (const r of led.authorities.values()) {
    if (shown.has(r.address.toLowerCase())) continue;
    let st: string; try { const n = await W.readKeyState(client, cfg.account!, r.address); st = n === 1 ? 'ACTIVE' : n === 2 ? 'retired' : 'not authorised (state 0)'; } catch { st = 'state unreadable'; }
    say(`  EXTERNAL authority ${r.address}${r.label ? `  "${r.label}"` : ''}  ${st}  [${r.origin === 'recovery-key' ? 'generated recovery key' : r.origin}; no derivation path]`);
  }
  for (const k of cfg.recoveryKeys ?? []) if (!led.authorities.has(k.address.toLowerCase())) say(`  recovery key ${k.address}${k.label ? `  "${k.label}"` : ''}  ${k.backupVerified ? 'backup verified' : 'backup NOT verified'}; not authorised on this account`);
}

async function cmdStatus(f: Flags) {
  const cfg = loadConfig(); const client = publicClient(cfg); const journal = await openJournal();
  try {
    warnForeign(cfg, journal);
    say(`chain ${cfg.chainId}  rpc ${cfg.rpcUrl}  bundler ${cfg.bundlerUrl ?? '(none: direct submission only)'}  schedule ${cfg.schedule}`);
    say(`derivation family ${cfg.family}, bunker account index ${cfg.index}`);
    if (!cfg.account) { say('no account deployed yet'); return; }
    const code = await client.getCode({ address: cfg.account });
    say(`account ${cfg.account}  ${code && code !== '0x' ? 'deployed' : 'NOT deployed'}`);
    const fund = await W.readFunding(client, cfg.account, cfg.entryPoint);
    say(`EntryPoint deposit ${formatEther(fund.deposit)}, native balance ${formatEther(fund.balance)}, nonce(lane 0) ${await W.readNonce(client, cfg.account, 0n, cfg.entryPoint)}`);
    const book = bookOf(cfg, journal);
    const d = await discover(cfg, client, book, null).catch((e) => { warn(`discovery from the local records failed (${(e as Error).message}); run \`bunker keys list --rederive\``); return null; });
    if (d) {
      for (const k of d.keys.filter((x) => x.state !== 0)) say(`  ${k.id.role === Role.emergency ? 'EMERGENCY' : 'normal   '} key ${bunkerPathString(k.id)}  ${k.address}  ${k.state === 1 ? 'ACTIVE' : k.state === 2 ? 'retired' : 'unknown'}`);
    }
    await printExternal(cfg, client, book, journal, d);
    try { const e = WN.eoaInfo(paths().eoa); say(`submission EOA ${e.address} (${e.mode}) balance ${formatEther(await client.getBalance({ address: e.address }))}`); } catch { say('submission EOA: not created'); }
    for (const n of await W.reconcileAllKeys(client, journal, await policyOf(cfg, client), finalityOf(cfg))) say(`  note: ${n}`);
    printLedger(journal);
  } finally { journal.store.close(); }
}
function printLedger(journal: W.ExposureJournal, verbose = false) {
  const l = journal.ledger();
  if (l.unresolved.length) say(`\nUNRESOLVED operations (${l.unresolved.length}): ${l.unresolved.map((o) => `${short(o.userOpHash)} ${o.status}`).join('; ')}`);
  const r = W.exposureReport(l);
  const ops = (k: W.KeyExposure) => k.operations.map(short).join(', ');
  const list = (title: string, ks: W.KeyExposure[], fmt: (k: W.KeyExposure) => string) => {
    if (!ks.length) return;
    say(`  ${title} [${ks.length}]`);
    for (const k of verbose ? ks : ks.slice(0, 5)) say(`    ${fmt(k)}`);
    if (!verbose && ks.length > 5) say(`    … ${ks.length - 5} more (use --verbose)`);
  };
  say('\nKey exposure (four different situations):');
  list('POSSIBLY EXPOSED, still active (a signing was ATTEMPTED; whether a signature exists is not known)', r.possiblyExposed, (k) => `${k.address}  operations ${ops(k)}`);
  list('EXPOSED, still active (a signature exists in the journal; assume it can be used)', r.exposedActive.filter((k) => !k.source), (k) => `${k.address}  operations ${ops(k)}`);
  list('SIGNED LOCALLY by an address that was NOT the requested key (a device answered a refused attempt with another key\'s signature: wrong seed/passphrase/device or a wrong address record). The signature was discarded and never submitted; the address is tracked so it is never offered as a fresh key, and it is NOT assumed to belong to this wallet or to be an authority of this account', r.exposedActive.filter((k) => k.source), (k) => `${k.address}  operations ${ops(k)}`);
  list('RETIREMENT OBSERVED at the chain tip only (NOT confirmed, may be reorganized: do NOT treat as resolved)', r.retirementObserved, (k) => `${k.address}  retired at block ${k.retiredBlock ?? '?'}`);
  list(`RETIREMENT CONFIRMED (${[...new Set(r.retirementFinal.map((k) => k.finalBasis === 'tag' ? 'RPC-reported finalized block' : 'confirmation-depth HEURISTIC, not protocol finality'))].join(' / ')})`, r.retirementFinal, (k) => `${k.address}  (${k.finalBasis === 'tag' ? 'finalized block' : 'depth heuristic'})`);
  for (const k of l.keys.values()) if (k.implementationUnrecognized) say(`  NOTE ${k.address}: ${k.implementationUnrecognized}`);
  if (!l.keys.size) say('  none recorded');
}

/**
 * Feasibility of the submission path, established BEFORE any bunker signature is requested (nothing here needs a signature):
 *  - `--via direct`: the direct path is REQUIRED; if it is not ready the operation is abandoned unsigned.
 *  - bundler (default): the direct fallback is reported as ready / UNAVAILABLE; `--require-fallback` makes "not ready" fatal before signing.
 * Returns the unlocked submission EOA session (reused for the actual submission) or null.
 */
async function planSubmission(cfg: Config, f: Flags, client: W.Client, journal: W.ExposureJournal, prepared: W.PreparedOperation): Promise<W.EoaSession | null> {
  const via = str(f, 'via') ?? (cfg.bundlerUrl ? 'bundler' : 'direct');
  const required = via === 'direct';
  const wantCheck = required || f['require-fallback'] === true || f['check-fallback'] === true;
  let session: W.EoaSession | null = null; let skipped: string | null = null; let eoaProblem: string | null = null;
  let info: ReturnType<typeof WN.eoaInfo> | null = null;
  try { info = WN.eoaInfo(paths().eoa); } catch { eoaProblem = 'no submission EOA exists (run `bunker eoa create`)'; }
  if (info) {
    const unattended = info.mode === 'plaintext' || (str(f, 'passphrase-env') && process.env[str(f, 'passphrase-env')!]);
    if (wantCheck || unattended) { try { session = await eoaSession(f); } catch (e) { eoaProblem = `the submission EOA could not be unlocked (${(e as Error).message})`; } }
    else skipped = 'not checked (the submission EOA is encrypted and no passphrase was given); add --check-fallback to unlock it now';
  }
  const beneficiary = str(f, 'beneficiary'); if (beneficiary && !isAddress(beneficiary)) throw new Error('--beneficiary must be an address');
  let ready: W.DirectReadiness | null = null;
  if (!skipped) {
    ready = await W.checkDirectReadiness({ client, op: prepared.unsigned, eoaAddress: session?.address ?? null, schedule: cfg.schedule, beneficiary: beneficiary ? getAddress(beneficiary) : undefined, fees: feePolicy(cfg), explicitOuterGas: str(f, 'outer-gas') ? BigInt(str(f, 'outer-gas')!) : undefined });
    if (eoaProblem) ready.problems.unshift(eoaProblem);
    ready.ready = ready.problems.length === 0;
  }
  if (ready?.ready) say(`direct submission: READY (outer gas limit ${ready.outerGasLimit}, worst-case cost ${formatEther(ready.worstCaseCost ?? 0n)}, submission EOA balance ${formatEther(ready.balance ?? 0n)})`);
  else if (ready) say(`direct submission: ${required ? 'NOT POSSIBLE' : 'fallback UNAVAILABLE'}:\n${ready.problems.map((p) => `  - ${p}`).join('\n')}`);
  else say(`direct fallback: ${skipped}`);
  if (ready && !ready.ready && (required || f['require-fallback'] === true)) {
    await journal.append('op.abandoned', { userOpHash: prepared.userOpHash });
    throw new Error(`${required ? 'direct submission was requested' : '--require-fallback was given'} but the direct path is not ready; nothing was signed. Fix the problems above and run again`);
  }
  return session;
}

/** Release the device as soon as the last hardware interaction is over (restores a Trezor's Strict setting before any network activity). Never throws, idempotent. */
async function releaseDevice(opened: OpenedSigner): Promise<void> { try { await opened.close(); } catch (e) { warn(`closing the device session failed (${(e as Error).message}); the signature and the journal are unaffected. If this is a Trezor, check its safety checks (Settings > Safety checks) or unplug and replug it.`); } }

async function runOperation(cfg: Config, f: Flags, opts: { calls: (ctx: { client: W.Client; opened: OpenedSigner; d: W.Discovery; cfg: Config; nextIdx: number; journal: W.ExposureJournal; derive: (id: BunkerKeyId) => Promise<Address> }) => Promise<Call[]>; role: number }) {
  const signerAddr = str(f, 'signer-address'); const exportFile = str(f, 'export-unsigned');
  if (!!signerAddr !== !!exportFile) throw new Error('--signer-address ADDR and --export-unsigned FILE go together: external signing exports the unsigned operation for the named authority (nothing is signed here)');
  if (signerAddr && !isAddress(signerAddr)) throw new Error('--signer-address must be an address');
  if (exportFile && existsSync(exportFile)) throw new Error(`${exportFile} already exists: an existing file is never overwritten`);
  const client = publicClient(cfg); const journal = await openJournal(); const opened = await openSigner(cfg, { insecureSoftwareSeed: f['insecure-software-seed'] === true });
  try {
    const book = bookOf(cfg, journal);
    // discovery, choice of the signing key, live derivation of the replacement and prepare() are the SHARED wallet logic (also used by the browser extension)
    const plan = await W.prepareNextOperation({
      client, journal, book, derive: (x) => opened.signer.getAddress(x), onRecord: () => saveConfig(cfg),
      account: cfg.account!, chainId: cfg.chainId, family: cfg.family, index: cfg.index, entryPoint: cfg.entryPoint, schedule: cfg.schedule, implementations: await policyOf(cfg, client), fees: feePolicy(cfg),
      bundlerUrl: f['no-bundler-estimate'] === true || viaOf(cfg, f) === 'direct' ? undefined : cfg.bundlerUrl, // direct submission never contacts a bundler, not even for optional estimation
      lane: BigInt(num(f, 'lane', 0)), gas: { callGasLimit: str(f, 'call-gas') ? BigInt(str(f, 'call-gas')!) : undefined, preVerificationGas: str(f, 'pvg') ? BigInt(str(f, 'pvg')!) : undefined },
      signerAddress: signerAddr ? getAddress(signerAddr) : undefined,
      role: opts.role, signerKey: f['signer-key'] !== undefined ? Number(str(f, 'signer-key')) : undefined, // --signer-key N selects which ACTIVE key signs (--key is the key `keys add` authorises)
      onChosen: ({ chosen: c, exposure: pending, ledger: led }) => {
        if (pending && (pending.status === 'possibly_exposed' || pending.status === 'exposed_pending')) {
          const withSig = pending.operations.filter((h) => led.ops.get(h)?.signature);
          warn(`WARNING: key ${c.address} has ${pending.operations.length} unresolved operation(s): ${pending.operations.map(short).join(', ')}. ${pending.status === 'possibly_exposed' ? 'A signing was ATTEMPTED; it is not known whether a signature exists.' : 'A signature exists in the journal.'}\nSigning again with it adds another signed variant.${withSig.length ? ` To resend an operation that already has a signature use \`bunker submit <hash>\` (no new signature): ${withSig.map(short).join(', ')}.` : ' None of them has a signature in the journal, so there is nothing to resubmit.'}`);
          if (f.yes === true && f['allow-pending-exposed'] !== true) throw new Error('refusing to sign again with an unresolved exposed key under --yes; add --allow-pending-exposed to confirm');
        }
      },
      calls: ({ nextIdx, derive, discovery }) => opts.calls({ client, opened, d: discovery, cfg, nextIdx, journal, derive }),
      onCalls: (calls) => {
        // the submission EOA is an ordinary software key for outer gas only: a wallet-built transfer of anything to it is refused unless explicitly confirmed
        try {
          const eoa = WN.eoaInfo(paths().eoa).address.toLowerCase();
          const words = (data: string) => { const out: string[] = []; for (let i = 10; i + 64 <= data.length; i += 64) out.push(`0x${data.slice(i + 24, i + 64)}`.toLowerCase()); return out; };
          const toEoa = calls.some((c) => c.target.toLowerCase() === eoa || (c.data.length >= 74 && words(c.data).slice(0, 3).includes(eoa)));
          if (toEoa) {
            warn(`WARNING: this operation sends native currency, tokens or approvals to the submission EOA ${eoa}. That key is an ordinary software key for paying outer gas only; keep its balance small and never park assets on it. Use \`bunker eoa sweep\` to bring assets back.`);
            if (f['allow-eoa-recipient'] !== true) throw new Error('refusing; add --allow-eoa-recipient if you really mean to fund the submission EOA from the account');
          }
        } catch (e) { if ((e as Error).message.startsWith('refusing')) throw e; /* no submission EOA configured */ }
      },
    });
    const { prepared, chosen, nextAddr } = plan;
    say(`\n${W.formatReview(prepared.review, reviewOpts(cfg, f, opened.signer.kind))}\n`);
    if (str(f, 'export')) { exportOp(str(f, 'export')!, W.fieldsOf(prepared.unsigned)); say(`unsigned operation written to ${str(f, 'export')} (no signature in it). Independent check, offline:\n  ${verifierHint(cfg, str(f, 'export')!, chosen.address, nextAddr)}`); }
    if (signerAddr) { // EXTERNAL SIGNING: the named authority is never contacted; nothing is signed here
      warn(`EXTERNAL SIGNING with ${chosen.address}${chosen.id ? '' : ' (an authority this wallet does not derive)'}: this records that a signature MAY be produced (the authority is then treated as possibly exposed), and exports the complete unsigned operation. It will be RETIRED by this operation and replaced by ${nextAddr}.`);
      if (f.yes !== true && !(await confirmTyped('Record the signing intent and write the unsigned request?'))) { await journal.append('op.abandoned', { userOpHash: prepared.userOpHash }); say('nothing exported'); return; }
      const req = await W.beginExternalSigning(client, journal, prepared, {}); // the INTENT is durable BEFORE the file exists
      writeSecretFile(exportFile!, `${JSON.stringify(req, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
      say(`signing intent recorded; unsigned request written to ${exportFile} (mode 0600).\n  hash to sign   ${prepared.userOpHash}   (personal_sign over these 32 raw bytes, key ${chosen.address})\n  independent check, offline:\n  ${verifierHint(cfg, exportFile!, chosen.address, nextAddr)}\nThen: bunker import-signature ${prepared.userOpHash} --signature 0x…   (or --file FILE). This wallet cannot know whether a signature was produced; until ${chosen.address} is retired it is recorded as possibly exposed.`);
      return;
    }
    const session = await planSubmission(cfg, f, client, journal, prepared);
    if (f.yes !== true && !(await confirmTyped(`Sign this operation with ${signerWord(opened.signer.kind)}?`))) { await journal.append('op.abandoned', { userOpHash: prepared.userOpHash }); say('not signed'); return; }
    let signed;
    try { signed = await W.signPrepared(client, journal, opened.signer, prepared); }
    catch (e) {
      if (e instanceof W.SignerCancelled) { say(W.rejectionText(journal.ledger(), prepared.userOpHash, signerWord(opened.signer.kind), chosen.address)); return; }
      if (e instanceof W.SignatureMismatch) { warn(`THE DEVICE ANSWERED, BUT THE SIGNATURE IS NOT FROM THE EXPECTED KEY: ${e.message}.\nNothing was submitted and no other path or signer was tried. A signing took place: key ${chosen.address} stays recorded as POSSIBLY EXPOSED and the operation as signing_unresolved; the unusable answer is not stored. The usual causes are a different seed, passphrase or device than this wallet was set up with, or a wrong address record: run \`bunker keys list --rederive\` (it compares the device with every local record) before anything else.`); throw e; }
      warn(`signing failed with an UNKNOWN outcome (${(e as Error).message}). It is not known whether a signature was produced. Key ${chosen.address} is recorded as POSSIBLY EXPOSED (a signing was attempted) and the operation as signing_unresolved. The journal holds no signature for it, so there is nothing to resubmit; resolve the exposure by rotating that key (see \`bunker status\`).`); throw e;
    }
    say(`signed: ${prepared.userOpHash} (persisted before submission)`);
    await releaseDevice(opened); // the last hardware interaction is over: a Trezor goes back to Strict NOW, not after submission and confirmation. The signature is already durable.
    if (f['no-submit'] === true) { say(`NOT submitted (--no-submit). The signed operation is in the journal; submit it later with \`bunker submit ${prepared.userOpHash}\` (no new signature). Until it is retired, key ${chosen.address} is EXPOSED.`); return; }
    await submitSigned(cfg, f, client, journal, signed, prepared.userOpHash, session);
    if (f['no-wait'] !== true) await waitAndReport(cfg, client, journal, prepared.userOpHash);
  } finally { await releaseDevice(opened); journal.store.close(); }
}

async function submitSigned(cfg: Config, f: Flags, client: W.Client, journal: W.ExposureJournal, signed: W.SignedUserOp, hash: Hex, preparedSession?: W.EoaSession | null) {
  const via = str(f, 'via') ?? (cfg.bundlerUrl ? 'bundler' : 'direct');
  if (via === 'bundler') {
    const url = str(f, 'bundler') ?? cfg.bundlerUrl; // `--bundler URL` submits the SAME signed operation through another bundler (no new signature)
    if (!url) throw new Error('no bundler configured');
    const r = await W.sendToBundler({ journal, url, signed, chainId: cfg.chainId, entryPoint: cfg.entryPoint });
    if (!r.ok) {
      if (r.kind === 'rejected') warn(`the bundler REJECTED the operation: ${r.error}\nIt received the signature, so treat the signing key as exposed. Retry through another bundler or directly: \`bunker submit ${hash} --via direct\` (no new signature needed).`);
      else warn(`SUBMISSION FAILED, outcome unknown: ${r.error}\nThere was no answer from the bundler: it is NOT known that it rejected the operation, and the request may or may not have arrived, so the signature MAY have been disclosed. Treat the signing key as exposed. Resend with \`bunker submit ${hash}\` (no new signature needed).`);
      process.exitCode = 2; return;
    }
    say('submission attempted → ACCEPTED by the bundler (an acceptance only; nothing is included yet)');
  } else {
    const s = preparedSession ?? (await eoaSession(f));
    const beneficiary = str(f, 'beneficiary'); if (beneficiary && !isAddress(beneficiary)) throw new Error('--beneficiary must be an address');
    const outerGas = str(f, 'outer-gas');
    // replacing OUR OWN outer transaction (same nonce, fees bumped by at least 12.5 %): a different transaction of the submission EOA, the bunker operation is unchanged and needs no new signature
    let replaceOuter: { nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | undefined;
    if (f['replace-outer'] === true) {
      const last = [...(journal.ledger().ops.get(hash)?.attempts ?? [])].reverse().find((a) => a.channel === 'direct' && a.outer);
      if (!last?.outer) throw new Error('no earlier direct (outer) transaction of this operation is recorded: nothing to replace');
      replaceOuter = { nonce: last.outer.nonce, maxFeePerGas: last.outer.maxFeePerGas, maxPriorityFeePerGas: last.outer.maxPriorityFeePerGas };
    }
    const r = await W.sendDirect({ client, journal, eoa: s.account, signed, chainId: cfg.chainId, entryPoint: cfg.entryPoint, schedule: cfg.schedule, fees: feePolicy(cfg), finality: finalityOf(cfg), implementations: await policyOf(cfg, client), beneficiary: beneficiary ? getAddress(beneficiary) : undefined, explicitOuterGas: outerGas ? BigInt(outerGas) : undefined, replaceOuter, feeOverride: { maxFeePerGas: str(f, 'outer-max-fee-wei') ? BigInt(str(f, 'outer-max-fee-wei')!) : undefined, maxPriorityFeePerGas: str(f, 'outer-priority-wei') ? BigInt(str(f, 'outer-priority-wei')!) : undefined } });
    if (!r.sent) say(`not sent: ${r.skipped}`); else say(`handleOps sent by the submission EOA: ${r.txHash} (gas limit ${r.outerGas})`);
  }
}

async function waitAndReport(cfg: Config, client: W.Client, journal: W.ExposureJournal, hash: Hex, seconds = 90) {
  const t0 = Date.now();
  let last: W.Observation | undefined;
  while (Date.now() - t0 < seconds * 1000) {
    last = await W.reconcile(client, journal, hash, finalityOf(cfg), await policyOf(cfg, client));
    if (last.included || last.nonceUsedByOther || last.bundleReverted.length) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (!last) return;
  report(last);
}
function report(o: W.Observation) {
  say(`UserOperation  ${o.userOpHash}`);
  if (o.included) {
    say(`INCLUDED in block ${o.inclusionBlock}${o.txHash ? `, enclosing transaction ${o.txHash}` : ''}`);
    say(`  application execution: ${o.executionSucceeded ? 'SUCCEEDED' : 'REVERTED: the intended action did NOT happen (validation and the rotation still persisted)'}`);
    if (o.actualGasUsed !== undefined) say(`  actual cost: ${o.actualGasUsed} gas, ${formatEther(o.actualGasCost ?? 0n)} native (charged to the account's EntryPoint deposit/balance)`);
  } else say('not included (yet): still pending, or lost. The signature remains usable by anyone who has it: the key stays listed as exposed');
  if (o.bundleReverted.length) say(`outer transaction(s) reverted: ${o.bundleReverted.join(', ')} (the rotation did NOT happen; the key is still active and exposed): resend`);
  if (o.nonceUsedByOther) say('the nonce was consumed by a different operation');
  if (o.signerState === null) say(`signing key state: NOT INTERPRETED (${o.implementation.reason ?? 'unrecognized implementation'}); no retirement is claimed`);
  else {
    say(`signing key: ${['unused', 'ACTIVE', 'RETIRED'][o.signerState]} (authoritative keys() read)`);
    if (o.signerState === 2) say(`  retirement: ${o.retiredFinal ? (o.finalityKind === 'tag' ? 'CONFIRMED at the RPC-reported finalized block' : 'confirmed only by a CONFIRMATION-DEPTH HEURISTIC; this is NOT protocol finality') : 'OBSERVED at the chain tip only; NOT confirmed, may be reorganized'}`);
    if (o.replacementState !== undefined && o.replacementState !== null) say(`replacement key: ${['not yet active', 'ACTIVE', 'retired'][o.replacementState]}`);
  }
  o.note.forEach((n) => say(`  note: ${n}`));
}

/** How a path↔address association is known, in words that never promote a record to a verification. */
const assocText = (pv: W.Provenance | undefined): string => ({
  live: 're-derived on the device just now',
  recorded: 'locally recorded, NOT re-verified now',
  journal: 'taken from the journal, NOT re-verified now',
  prederived: 'prepared in advance, NOT re-verified now',
} as Record<string, string>)[pv ?? ''] ?? 'no local association';

/**
 * `keys list` is a READ-ONLY command: key STATES are authoritative keys() reads from the chain; path↔address associations come from local records
 * (address record, journal, prepared addresses) and are labelled as such. No device is contacted unless `--rederive` is given.
 */
async function cmdKeysList(cfg: Config, f: Flags) {
  const client = publicClient(cfg); const journal = await openJournal();
  const rederive = f.rederive === true;
  const opened = rederive ? await openSigner(cfg, { insecureSoftwareSeed: f['insecure-software-seed'] === true }) : null;
  try {
    const book = bookOf(cfg, journal);
    const mismatches: W.AddressMismatch[] = [];
    const d = await discover(cfg, client, book, opened ? (id) => opened.signer.getAddress(id) : null, undefined, rederive, (e) => mismatches.push(e), rederive ? num(f, 'scan-gap', 4) : 1);
    if (opened) await releaseDevice(opened); // nothing else needs the device: restore a Trezor's Strict before printing
    const l = journal.ledger();
    // scripting forms (no decoration): `--active normal|emergency` prints "KEYINDEX ADDRESS" per ACTIVE key; `--role normal|emergency --key N` prints one address
    const roleOf = (r?: string) => (r === 'emergency' ? Role.emergency : Role.rotating);
    if (str(f, 'active')) { for (const k of d.keys.filter((x) => x.state === 1 && x.id.role === roleOf(str(f, 'active'))).sort((a, b) => a.id.key - b.id.key)) say(`${k.id.key} ${k.address}`); return; }
    if (str(f, 'role') && str(f, 'key')) { const k = d.keys.find((x) => x.id.role === roleOf(str(f, 'role')) && x.id.key === Number(str(f, 'key'))); if (!k) throw new Error('that key index is not known locally (run with --rederive to search the device)'); say(k.address); return; }
    say(`account ${cfg.account}`);
    say(rederive ? 'mode: device contacted (--rederive): every path examined was derived on the device now and compared with the local records' : 'mode: READ-ONLY, no hardware contacted. Key states below are authoritative on-chain keys() reads; path↔address associations are LOCAL RECORDS (not re-verified) unless stated');
    for (const k of d.keys.filter((x) => x.state !== 0).sort((a, b) => a.id.role - b.id.role || a.id.key - b.id.key)) {
      const ex = l.keys.get(k.address.toLowerCase());
      say(`  ${k.id.role === Role.emergency ? 'EMERGENCY' : 'normal   '}  ${bunkerPathString(k.id)}  ${k.address}  ${k.state === 1 ? 'ACTIVE ' : k.state === 2 ? 'retired' : 'unknown'}  [association: ${assocText(book.lookup(k.id)?.provenance)}]${ex ? `  [exposure: ${ex.status === 'possibly_exposed' ? 'possibly exposed (a signing was attempted)' : ex.status === 'exposed_pending' ? 'exposed (a signature exists)' : `retired, ${W.confirmationLabel(ex)}`}]` : ''}`);
    }
    if (f['record-external'] === true) { // a discovered ACTIVE address with no known path is recorded as a labelled "known external authority" (journal format 2); nothing on chain changes
      const label = str(f, 'label'); let n = 0;
      for (const a of d.foreignActive) { if (book.ofAddress(a) || book.externalOf(a)) continue; await W.registerAuthority(journal, { address: a, origin: 'discovered', label, account: cfg.account, note: 'active on chain, no derivation path known to this wallet' }); n++; }
      say(n ? `${n} discovered authority address(es) recorded as KNOWN EXTERNAL authorities (labelled; this proves nothing about who controls them)` : 'nothing to record');
    }
    const bookNow = bookOf(cfg, journal); // after a possible --record-external
    for (const a of d.foreignActive) {
      const x = bookNow.ofAddress(a); const ext = bookNow.externalOf(a);
      if (ext && !x) say(`  EXTERNAL authority ${a}${ext.label ? `  "${ext.label}"` : ''}  ACTIVE  [no derivation path; supplied by the user; never selected for routine operations]`);
      else say(x ? `  ACTIVE  ${a}  ${x.path}  [association: ${assocText(x.provenance)}]` : `  ACTIVE  ${a}  [NO derivation path known locally: not in the address record, the journal or the prepared addresses. It may be a key of this wallet that was authorised elsewhere, or someone else's. Nothing is assumed: ${rederive ? 'it was not found in the scanned window' : 'run `bunker keys list --rederive` to search the device for it'}]`);
    }
    await printExternal(cfg, client, bookNow, journal, d, false);
    for (const e of mismatches) warn(`MISMATCH ${e.path}: the device derived ${e.live} but the ${e.source === 'prederived' ? 'prepared (pre-derived)' : e.source === 'recorded' ? 'locally recorded' : e.source} record says ${e.earlier}. Different seed, passphrase or device, or a damaged/altered record. Do not authorise anything until this is explained.`);
    if (mismatches.length) process.exitCode = 1;
    const prep = W.validPrederived(cfg.prederived, { account: cfg.account!, chainId: cfg.chainId, family: cfg.family, index: cfg.index });
    const prepPaths = Object.keys(prep.entries).sort();
    if (prepPaths.length) {
      say(`prepared (pre-derived) addresses: ${prepPaths.length} (public records only. PREPARING an address does not reserve or authorise a key and is not evidence that it never signed; whether any of them has SINCE been reserved, authorised or used is shown by the key list above and by \`bunker status\`, not by this line; a replacement is still derived live)`);
      if (f.verbose === true) for (const p of prepPaths) say(`    ${p}  ${prep.entries[p]}`);
      else say(`    (--verbose lists them)`);
    }
    const rsv = W.reservationReport(l); const verbose = f.verbose === true;
    const deadOp = new Set(['signing_rejected', 'abandoned_unsigned', 'void_signer_retired']);
    const rows: Array<{ r: (typeof rsv)[number]; st: number | null; outstanding: boolean }> = [];
    for (const r of rsv) { let st: number | null = null; try { st = await W.readKeyState(client, cfg.account!, r.address); } catch { /* unreadable */ } rows.push({ r, st, outstanding: st !== 1 && st !== 2 && r.referencedBy.some((h) => !deadOp.has(l.ops.get(h)?.status ?? '')) }); }
    const shownRows = verbose ? rows : rows.filter((x) => x.outstanding);
    if (!verbose && rows.length > shownRows.length) say(`(${rows.length - shownRows.length} historical reservation(s) hidden: keys already active or retired, or whose operation was rejected/abandoned; --verbose lists them)`);
    if (shownRows.length) {
      say(verbose ? 'replacement-key reservations (all, including historical):' : 'OUTSTANDING replacement-key reservations (a key named as the replacement of an unresolved operation: not offered for any other operation):');
      say('  (a reservation is released only after a DEFINITIVE signing rejection when no other operation names the key; otherwise it stays, and a key that ever signed is never reused)');
      for (const { r, st: stn } of shownRows) { const st = stn === null ? 'unreadable' : ['0 (unused on-chain)', '1 (active)', '2 (retired)'][stn] ?? '?'; const refs = r.referencedBy.map((h) => `${short(h)} (${l.ops.get(h)?.status})`).join(', ') || 'no operation'; say(`  ${r.external ? 'EXTERNAL  ' : r.role === Role.emergency ? 'EMERGENCY' : 'normal   '}  ${r.external ? '(no derivation path)' : bunkerPathString({ family: r.family!, chainId: r.chainId!, index: r.index!, role: r.role as 0 | 1, key: r.key! })}  ${r.address}  on-chain state ${st}  referenced by ${refs}`); }
    }
    const active = d.keys.filter((k) => k.state === 1);
    say(`${active.filter((k) => k.id.role === Role.rotating).length} active normal key(s) and ${active.filter((k) => k.id.role === Role.emergency).length} active emergency key(s) with a known derivation path${d.foreignActive.length ? `; ${d.foreignActive.length} further ACTIVE key(s) without one` : ''}. This is NOT an exhaustive discovery: ${rederive ? `a bounded scan was made on the device (up to ${num(f, 'scan-gap', 4)} consecutive untouched indices beyond the last used one per role; a key placed further away, for example by the recovery tool with a larger gap, needs a larger --scan-gap)` : 'only paths known locally were examined'}.`);
  } finally { if (opened) await releaseDevice(opened); journal.store.close(); }
}

/**
 * `bunker keys verify --role normal|emergency --key N`: ONE live derivation, ZERO signatures. Derives that one path on the device now and compares it with everything this wallet knows
 * (recorded, journal and prepared associations) and with the account's on-chain key state. A key the account authorises (state 1 or 2) that the device reproduces proves that this seed,
 * passphrase and device are the ones the key came from: the association is then recorded as a LIVE derivation. No xpub or key leaves the device; nothing is reserved or authorised.
 */
async function cmdKeysVerify(cfg: Config, f: Flags) {
  if (!cfg.account) throw new Error('no account yet: run `bunker deploy`');
  const which = str(f, 'role'); if (which !== 'normal' && which !== 'emergency') throw new Error('--role normal|emergency is required');
  const n = Number(str(f, 'key')); if (!Number.isInteger(n) || n < 0) throw new Error('--key N (a non-negative integer) is required');
  const id = kid(cfg, which === 'emergency' ? Role.emergency : Role.rotating, n); const path = bunkerPathString(id);
  const client = publicClient(cfg); const journal = await openJournal();
  try {
    const book = bookOf(cfg, journal);
    const opened = await openSigner(cfg, { insecureSoftwareSeed: f['insecure-software-seed'] === true });
    let live: Address;
    try { live = await book.derive(id, (x) => opened.signer.getAddress(x), { record: false }); } finally { await releaseDevice(opened); }
    const st = await W.readKeyStateChecked(client, cfg.account, live, await policyOf(cfg, client));
    const state = st.state === null ? 'not interpreted (the account implementation is not a known bunker implementation)' : ['0 (not authorised on this account)', '1 (ACTIVE on this account)', '2 (RETIRED on this account)'][st.state]!;
    say(`${which === 'emergency' ? 'EMERGENCY' : 'normal'} ${path}`); say(`  derived on the device now: ${live}  (1 derivation, 0 signatures)`); say(`  on-chain state: ${state}`);
    const ex = journal.ledger().keys.get(live.toLowerCase()); if (ex) say(`  exposure: ${ex.status} (${W.confirmationLabel(ex)})`);
    if (st.state === 1 || st.state === 2) { (cfg.addresses ??= {})[path] = live; saveConfig(cfg); say('  verified: the device reproduces a key this account authorises, so this seed, passphrase and device are the ones it came from. The association is recorded as a live derivation.'); }
    else say('  not recorded: the account does not authorise this address, so a match here proves nothing about this wallet (it may be a key that is not yet authorised, or a different seed).');
  } finally { journal.store.close(); }
}

/**
 * Derive PUBLIC addresses for the next unused key indices in ONE device session (one passphrase entry, one safety relaxation). Nothing is signed, no
 * xpub or key is exported, nothing is reserved or authorised, and a replacement key is still derived live when it is needed.
 */
async function cmdKeysPrederive(cfg: Config, f: Flags) {
  if (!cfg.account) throw new Error('no account yet: run `bunker deploy`');
  if (f.clear === true) { delete cfg.prederived; saveConfig(cfg); say('prepared-address RECORDS removed from the local configuration. Only those records were deleted: any of those addresses may since have been reserved, authorised or used, and nothing on-chain, in the journal or in the address records changed'); return; }
  const count = num(f, 'count', 10);
  if (!Number.isInteger(count) || count < 1 || count > 64) throw new Error('--count must be an integer from 1 to 64');
  const which = str(f, 'role') ?? 'normal';
  if (!['normal', 'emergency', 'both'].includes(which)) throw new Error('--role must be normal, emergency or both');
  const roles = which === 'both' ? [Role.rotating, Role.emergency] : [which === 'emergency' ? Role.emergency : Role.rotating];
  const client = publicClient(cfg); const journal = await openJournal();
  try {
    const book = bookOf(cfg, journal);
    const anchor = kid(cfg, Role.rotating, 0);
    if (!book.lookup(anchor)) throw new Error('this wallet has no recorded address for its first normal key (the identity anchor): refusing to prepare addresses it cannot tie to this wallet. Run `bunker keys list --rederive` first');
    const led = journal.ledger();
    const d = await discover(cfg, client, book, null); // read-only: where the used indices end
    const plan = roles.flatMap((role) => { const start = W.nextKeyIndex(d, role, led); return Array.from({ length: count }, (_, n) => kid(cfg, role, start + n)); });
    const opened = await openSigner(cfg, { insecureSoftwareSeed: f['insecure-software-seed'] === true });
    const fresh: Record<string, { address: Address; at: number; device?: string }> = {};
    try {
      // identity check first: the device must reproduce the address this wallet recorded for its first normal key (a different seed or passphrase fails here, before anything is written)
      await book.derive(anchor, (x) => opened.signer.getAddress(x));
      for (const id of plan) fresh[bunkerPathString(id)] = { address: await book.derive(id, (x) => opened.signer.getAddress(x), { record: false }), at: Date.now(), device: opened.signer.kind };
    } finally { await releaseDevice(opened); }
    const keep = cfg.prederived && W.validPrederived(cfg.prederived, { account: cfg.account, chainId: cfg.chainId, family: cfg.family, index: cfg.index }).entries;
    cfg.prederived = { scheme: W.DERIVATION_SCHEME, account: cfg.account, chainId: cfg.chainId, family: cfg.family, index: cfg.index, entries: { ...Object.fromEntries(Object.entries(cfg.prederived?.entries ?? {}).filter(([p]) => keep && keep[p])), ...fresh } };
    saveConfig(cfg);
    say(`prepared ${plan.length} public address(es) (${roles.length === 2 ? 'normal and emergency' : which}), indices ${plan.map((i) => i.key).join(', ')} per role; identity anchor (${bunkerPathString(anchor)}) re-derived and matched.`);
    for (const id of plan) say(`  ${bunkerPathString(id)}  ${fresh[bunkerPathString(id)]!.address}`);
    say('Preparing these addresses does NOT reserve or authorise them and is NOT evidence that the keys never signed (they may be reserved, authorised or used LATER; the key list shows their current state). A replacement key is still derived live on the device when an operation needs it; prepared addresses are used only to recognise keys in read-only listings.');
    say(`They are stored together in ${paths().config} (mode 0600): anyone who can read it learns your future public addresses and can link them to this account. Keep the state directory private; \`bunker keys prederive --clear\` removes them.`);
  } finally { journal.store.close(); }
}

/** Fee-only replacement (decision U8): same nonce, same replacement signer, same calls; fees raised. Everything else must be unchanged, so whichever signed variant lands produces the same signing-authority state. */
/**
 * `keys add --address ADDR`: authorise an EXTERNALLY supplied authority inside an ordinary rotating operation. Only the public address is needed: it is validated (format, checksum, non-zero, unique, not the
 * submission EOA, not one of this wallet's derived keys, a verified recovery key if it is one, authoritative on-chain state 0), the user types the confirmation, the address is registered as a known external
 * authority, and the addKeys call is signed by an ordinary ACTIVE derived key. The new authority is never asked for anything.
 */
async function keysAddExternal(cfg: Config, f: Flags) {
  if (!cfg.account) throw new Error('no account yet: run `bunker deploy`');
  const client = publicClient(cfg); const journal = await openJournal(); let ext: { address: Address; label?: string };
  try {
    const book = bookOf(cfg, journal); let eoaAddr: Address | undefined; try { eoaAddr = WN.eoaInfo(paths().eoa).address; } catch { /* none */ }
    ext = await R.acceptExternalAuthority(cfg, f, { address: need(f, 'address'), derived: [...new Set([...Object.values(cfg.addresses ?? {}), ...Object.values(book.all())])], submissionEoa: eoaAddr, client });
    await W.registerAuthority(journal, { address: ext.address, origin: cfg.recoveryKeys?.some((k) => k.address.toLowerCase() === ext.address.toLowerCase()) ? 'recovery-key' : 'external', label: ext.label, account: cfg.account, note: 'authorised with keys add --address', ...(cfg.recoveryKeys?.some((k) => k.address.toLowerCase() === ext.address.toLowerCase() && k.backupVerified) ? { backupVerified: true } : {}) });
  } finally { journal.store.close(); }
  return runOperation(cfg, f, { role: Role.rotating, calls: async () => [encodeAddKeysCall(cfg.account!, [ext.address])] });
}

async function cmdReplace(hash: Hex, f: Flags) {
  const cfg = loadConfig(); const client = publicClient(cfg); const journal = await openJournal(); const opened = await openSigner(cfg, { insecureSoftwareSeed: f['insecure-software-seed'] === true });
  try {
    const rec = journal.ledger().ops.get(hash); if (!rec) throw new Error(`unknown operation ${hash}`);
    const o = await W.reconcile(client, journal, hash, finalityOf(cfg), await policyOf(cfg, client));
    if (o.included || o.nonceUsedByOther || o.signerState !== 1) { report(o); throw new Error('this operation is no longer replaceable (included, nonce consumed, or its signer is no longer active); see the report above'); }
    const prep = rec.prepared as { calls: Call[]; signerId: BunkerKeyId; nextId: BunkerKeyId; fields: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; preVerificationGas: bigint; callGasLimit: bigint; verificationGasLimit: bigint }; signer: Address; next: Address };
    const book = bookOf(cfg, journal);
    const nextAddr = await book.derive(prep.nextId, (x) => opened.signer.getAddress(x)); saveConfig(cfg); // re-derived on the device and compared with every record (a disagreement is an error)
    if (nextAddr.toLowerCase() !== prep.next.toLowerCase()) throw new Error('the replacement signer re-derived on the device differs from the one recorded for this operation: refusing');
    const d = await discover(cfg, client, book, (id) => opened.signer.getAddress(id), [prep.signerId.role]);
    const bump = (v: bigint) => (v * 1125n + 999n) / 1000n;
    const prepared = await W.prepare({
      client, journal, account: cfg.account!, chainId: cfg.chainId, entryPoint: cfg.entryPoint, schedule: cfg.schedule, implementations: await policyOf(cfg, client),
      signer: { id: prep.signerId, address: prep.signer }, next: { id: prep.nextId, address: nextAddr },
      controlled: [...new Set([...d.keys.map((k) => k.address), nextAddr, ...Object.values(book.known()), ...book.liveAddresses()])], calls: prep.calls, knownKeys: book.all(), provenanceOf: (a) => book.ofAddress(a)?.provenance,
      lane: rec.nonce >> 64n, fees: feePolicy(cfg), bundlerUrl: undefined,
      replaces: { userOpHash: hash, nonce: rec.nonce, fees: { maxFeePerGas: bump(prep.fields.maxFeePerGas), maxPriorityFeePerGas: bump(prep.fields.maxPriorityFeePerGas) } },
    });
    say(`FEE-ONLY REPLACEMENT of ${short(hash)}: same nonce ${rec.nonce}, same replacement key, same calls.`);
    say(`fees: maxFeePerGas ${formatGwei(prep.fields.maxFeePerGas)} → ${formatGwei(prepared.unsigned.maxFeePerGas)} gwei, priority ${formatGwei(prep.fields.maxPriorityFeePerGas)} → ${formatGwei(prepared.unsigned.maxPriorityFeePerGas)} gwei`);
    { const u = prepared.unsigned; const ch = (a: bigint, b: bigint) => (a === b ? `${a} (unchanged)` : `${a} → ${b} (CHANGED)`);
      say(`preVerificationGas: ${ch(prep.fields.preVerificationGas, u.preVerificationGas)}${prep.fields.preVerificationGas !== u.preVerificationGas ? ' (it is derived from the encoded operation, whose fee fields changed)' : ''}\ncallGasLimit: ${ch(prep.fields.callGasLimit, u.callGasLimit)}   verificationGasLimit: ${ch(prep.fields.verificationGasLimit, u.verificationGasLimit)}\nreplaces operation ${hash} (the relationship is recorded in the journal)`); }
    say(`\n${W.formatReview(prepared.review, reviewOpts(cfg, f, opened.signer.kind))}\n`);
    const session = await planSubmission(cfg, f, client, journal, prepared);
    warn(`The original signed operation stays valid and may still be included; it is kept in the exposure records until key ${prep.signer} is retired and the retirement is final.`);
    if (f.yes !== true && !(await confirmTyped(`Sign the replacement with ${signerWord(opened.signer.kind)}?`))) { say('not signed'); return; }
    let signed;
    try { signed = await W.signPrepared(client, journal, opened.signer, prepared); }
    catch (e) {
      if (e instanceof W.SignerCancelled) { say(`${W.rejectionText(journal.ledger(), prepared.userOpHash, signerWord(opened.signer.kind), prep.signer)}\nThe original operation ${short(hash)} is unchanged.`); return; }
      if (e instanceof W.SignatureMismatch) { warn(`THE DEVICE ANSWERED, BUT THE SIGNATURE IS NOT FROM THE EXPECTED KEY: ${e.message}. Nothing was submitted; the signing key stays recorded as possibly exposed. Run \`bunker keys list --rederive\`.`); throw e; }
      warn(`signing the replacement failed with an UNKNOWN outcome (${(e as Error).message}); the signing key stays recorded as possibly exposed.`); throw e;
    }
    say(`signed: ${prepared.userOpHash} (persisted before submission; replaces ${short(hash)})`);
    await releaseDevice(opened);
    await submitSigned(cfg, f, client, journal, signed, prepared.userOpHash, session);
    if (f['no-wait'] !== true) await waitAndReport(cfg, client, journal, prepared.userOpHash);
  } finally { await releaseDevice(opened); journal.store.close(); }
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (flags.home) process.env.BUNKER_HOME = String(flags.home);
  const [c, sub] = cmd;
  const chainFree = new Set(['init', undefined, 'help', 'ops', 'export']);
  const eoaLocal = c === 'eoa' && (sub === 'create' || sub === 'address' || sub === 'export' || sub === 'delete');
  const bestEffort = c === 'recovery-key' || c === 'recovery-descriptor' || (c === 'keys' && sub === 'export'); // these guard the chain themselves, only when they read it
  if (!chainFree.has(c) && !eoaLocal && !bestEffort && c !== 'account') { const g = loadConfig(); await guardChain(g); await guardAccount(g); }
  if (c === 'ops' || c === 'export') guardLayout(); // journal-only commands: no configuration is needed, but an ambiguous layout is refused
  switch (c) {
    case 'init': return cmdInit(flags);
    case 'eoa': return cmdEoa(sub, flags);
    case 'deploy': return cmdDeploy(flags);
    case 'deposit': return cmdDeposit(flags);
    case 'account': { const cfg = loadConfig(); if (!cfg.account) throw new Error('no account yet: run `bunker deploy`'); say(cfg.account); return; }
    case 'status': return cmdStatus(flags);
    case 'rotate': return runOperation(loadConfig(), flags, { role: flags.role === 'emergency' ? Role.emergency : Role.rotating, calls: async () => [] });
    case 'send': {
      const cfg = loadConfig();
      return runOperation(cfg, flags, { role: flags.role === 'emergency' ? Role.emergency : Role.rotating, calls: async () => {
        const to = getAddress(need(flags, 'to'));
        return [{ target: to, value: str(flags, 'value') ? parseEther(str(flags, 'value')!) : 0n, data: (str(flags, 'data') as Hex | undefined) ?? '0x' }];
      } });
    }
    case 'keys': {
      const cfg = loadConfig();
      if (sub === 'list') return cmdKeysList(cfg, flags);
      if (sub === 'prederive') return cmdKeysPrederive(cfg, flags);
      if (sub === 'verify') return cmdKeysVerify(cfg, flags);
      if (sub === 'export') return R.keysExport(flags, { publicClient, openJournal, guard: async (g) => { await guardChain(g); await guardAccount(g); } });
      if (sub === 'add' && str(flags, 'address')) return keysAddExternal(cfg, flags);
      if (sub === 'add') return runOperation(cfg, flags, { role: Role.rotating, calls: async ({ derive, nextIdx }) => {
        // `--key next`: the first index above everything this wallet used, skipping the replacement signer of this very operation (nextIdx)
        const k = str(flags, 'key') === 'next' ? nextIdx + 1 : num(flags, 'key', NaN);
        if (!Number.isInteger(k)) throw new Error('--key N or --key next is required');
        return [encodeAddKeysCall(cfg.account!, [await derive(kid(cfg, flags.role === 'emergency' ? Role.emergency : Role.rotating, k))])]; // derived live in this command: recorded, counted as controlled, and labelled as live in the review
      } });
      if (sub === 'retire') return runOperation(cfg, flags, { role: Role.rotating, calls: async () => { const a = need(flags, 'address'); if (!isAddress(a)) throw new Error('--address must be an address'); return [encodeRetireKeysCall(cfg.account!, [getAddress(a)])]; } });
      throw new Error('keys: list | prederive | verify --role normal|emergency --key N | add --key N | add --address ADDR | export --role emergency --key N --out FILE | retire --address ADDR');
    }
    case 'submit': {
      const cfg = loadConfig(); const client = publicClient(cfg); const journal = await openJournal();
      try { const h = sub as Hex; const rec = journal.ledger().ops.get(h); if (!rec) throw new Error(`unknown operation ${h}`); if (!rec.signature) throw new Error(`operation ${h} has NO signature in the journal (${rec.signing?.outcome === 'rejected' ? 'signing was definitively refused' : rec.signing ? 'the signing outcome is unknown: a signature may exist outside this wallet, but none is recorded here' : 'it was never signed'}): there is nothing to submit`); const signed = W.loadSigned(journal, h); await submitSigned(cfg, flags, client, journal, signed, h); await waitAndReport(cfg, client, journal, h, num(flags, 'wait', 60)); } finally { journal.store.close(); }
      return;
    }
    case 'replace': return cmdReplace(sub as Hex, flags);
    case 'recovery-key': { if (sub === 'create') return R.recoveryKeyCreate(flags); if (sub === 'verify') return R.recoveryKeyVerify(flags); if (sub === 'list') return R.recoveryKeyList(); throw new Error('recovery-key: create --out FILE [--raw-out FILE] [--label L] [--account-assoc] | verify --file FILE | list'); }
    case 'recovery-descriptor': { if (sub !== 'export') throw new Error('recovery-descriptor: export --out FILE'); return R.descriptorExport(flags, { publicClient, openJournal, guard: async (g) => { await guardChain(g); await guardAccount(g); } }); }
    case 'import-signature': return R.importSignature(sub as Hex, flags, { publicClient, openJournal, policyOf });
    case 'export': {
      const cfg = loadConfig(); const journal = await openJournal();
      try {
        const rec = journal.ledger().ops.get(sub as Hex); if (!rec) throw new Error(`unknown operation ${sub}`);
        const file = need(flags, 'out'); const p = rec.prepared as { fields: W.OpFields };
        exportOp(file, p.fields, flags['with-signature'] === true ? rec.signature : undefined);
        say(`written to ${file} (${flags['with-signature'] === true ? 'WITH the signature: sensitive, mode 0600, do not upload it anywhere' : 'unsigned'})\n  ${verifierHint(cfg, file, rec.signer, rec.next)}`);
      } finally { journal.store.close(); }
      return;
    }
    case 'ops': {
      const journal = await openJournal();
      try {
        { const rc = WN.resolveConfig(paths().dir, { migrate: false }).config as unknown as Config | undefined; if (rc?.account && flags.porcelain !== true) warnForeign(rc, journal); }
        const l = journal.ledger(); const verbose = flags.verbose === true;
        if (flags.porcelain === true) { for (const o of l.ops.values()) say(`${o.userOpHash} ${o.status} ${o.signer} ${o.next} ${o.nonce}`); return; } // stable, undecorated: hash status signer next nonce (status = the internal journal status)
        const all = [...l.ops.values()];
        const shown = verbose ? all : all.filter((o) => !['abandoned_unsigned', 'signing_rejected'].includes(o.status)).slice(-15);
        if (!verbose && shown.length < all.length) say(`(showing the last ${shown.length} of ${all.length} operations; rejected/abandoned ones hidden; --verbose shows everything)`);
        for (const o of shown) {
          const { lane, seq } = W.decodeNonce(o.nonce);
          say(`${o.userOpHash}  ${W.displayStatus(o, l.keys)}  lane ${lane} seq ${seq}${o.variantOf ? `  replaces ${short(o.variantOf)}` : ''}${(() => { const v = all.filter((x) => x.variantOf === o.userOpHash).map((x) => short(x.userOpHash)); return v.length ? `  replaced-by ${v.join(',')}` : ''; })()}`);
          say(`    signer ${o.signer} → next ${o.next}${o.signature ? `   [${W.disclosureText(W.disclosureOf(o))}]` : o.signing ? `   [signing ${o.signing.outcome === 'rejected' ? 'REJECTED: no signature exists' : o.signing.outcome === 'error' || o.signing.outcome === 'pending' ? 'outcome UNKNOWN: a signature may exist outside this wallet; none is in the journal' : o.signing.outcome}]` : '   [never sent for signing]'}`);
          if (!verbose && o.signingAttempts.length > 1) say(`    ${o.signingAttempts.length} signing attempts for this operation (--verbose lists each one)`);
          if (o.inclusion) say(`    included block ${o.inclusion.block}${o.inclusion.txHash ? ` tx ${o.inclusion.txHash}` : ''}${o.inclusion.actualGasCost !== undefined ? `, cost ${formatEther(o.inclusion.actualGasCost)}` : ''}`);
          if (verbose) { for (const a of o.signingAttempts) say(`    signing attempt #${a.n} (${a.device ?? 'device'}, ${new Date(a.intentAt).toISOString()}): ${W.signingAttemptText(a)}`); for (const a of o.attempts) say(`    attempt ${a.channel}: ${a.ok === undefined ? 'no result recorded (outcome unknown)' : a.ok ? 'ok' : `failed${a.kind ? ` (${a.kind})` : ''}`}${a.detail ? ` ${a.detail}` : ''}`); if (o.unresolvedReason) say(`    [${o.unresolvedReason}]`); }
          else if (o.unresolvedReason) say(`    [${o.unresolvedReason.slice(0, 120)}]`);
        }
        printLedger(journal, verbose);
      } finally { journal.store.close(); }
      return;
    }
    case 'reconcile': {
      const cfg = loadConfig(); const client = publicClient(cfg); const journal = await openJournal();
      try {
        const watch = num(flags, 'watch', 0); const fallbackAfter = num(flags, 'fallback-after', 0);
        const once = async () => {
          const hashes = sub ? [sub as Hex] : journal.ledger().unresolved.map((o) => o.userOpHash);
          for (const h of hashes) {
            const o = await W.reconcile(client, journal, h, finalityOf(cfg), await policyOf(cfg, client)); say(`${short(h)}:`); report(o);
            const rec = journal.ledger().ops.get(h)!;
            if (fallbackAfter && !o.included && !o.nonceUsedByOther && rec.signature && o.signerState === 1) {
              const first = journal.store.readAll().find((e) => e.type === 'op.signed' && (e.data as { userOpHash: Hex }).userOpHash === h);
              if (first && Date.now() - first.ts > fallbackAfter * 1000 && !rec.attempts.some((a) => a.channel === 'direct' && a.ok)) { say('  automatic fallback: submitting directly (opt-in)'); await submitSigned(cfg, { ...flags, via: 'direct' }, client, journal, W.loadSigned(journal, h), h); }
            }
          }
        };
        const keyNotes = async () => { for (const n of await W.reconcileAllKeys(client, journal, await policyOf(cfg, client), finalityOf(cfg))) say(`  note: ${n}`); printLedger(journal); };
        await once(); await keyNotes();
        while (watch) { await new Promise((r) => setTimeout(r, watch * 1000)); await once(); await keyNotes(); }
      } finally { journal.store.close(); }
      return;
    }
    default: say(HELP);
  }
}
main().catch((e) => { warn(`error: ${(e as Error).message}`); process.exit(1); });
export { ask, formatGwei };
