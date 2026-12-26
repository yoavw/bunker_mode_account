// Recovery PREPARATION commands of the primary CLI (docs/recovery/R0_DESIGN.md §3, FORMATS.md): an independent recovery-key generator, derived emergency-key export (software test signer on development
// chains only), externally supplied authorities, the public recovery descriptor, and explicit external signing. NOTHING here prints a secret in routine output, takes a password or key from argv, writes
// an unprotected file by default, asks any signature from an externally supplied authority, or exports from a hardware signer.
import { existsSync, readFileSync } from 'node:fs';
import { getAddress, keccak256, type Address, type Hex } from 'viem';
import { bunkerPathString, Role, type BunkerKeyId } from '@bunker/core';
import * as W from '@bunker/wallet';
import { ask, askHidden, confirmTyped, say, warn } from './io.ts';
import { loadConfig, saveConfig, writeSecretFile, type Config } from './config.ts';
import { openSoftwareForExport } from './signers.ts';

export type Flags = Record<string, string | boolean>;
const str = (f: Flags, k: string): string | undefined => (typeof f[k] === 'string' ? (f[k] as string) : undefined);
const need = (f: Flags, k: string): string => { const v = str(f, k); if (!v) throw new Error(`--${k} is required`); return v; };

export const MSG_INDEPENDENT = [
  'Same-seed keys protect against LOSS of the primary signer, not against COMPROMISE of its seed: a key derived from the same seed as your signer falls with it.',
  'For protection against a compromised or lost seed use an INDEPENDENT authority: a recovery key generated here and stored separately, or an address you control elsewhere (a different device or seed).',
].join('\n');

/** a password is read from a hidden prompt (twice when it is being SET) or from an environment variable; it is NEVER accepted on the command line */
export async function passwordFor(f: Flags, what: string, confirm: boolean): Promise<string> {
  if (f.password !== undefined) throw new Error('a password is never accepted on the command line (it would appear in the process list and shell history): use the hidden prompt, or --password-env VAR');
  const env = str(f, 'password-env');
  if (env) { const v = process.env[env]; if (!v) throw new Error(`the environment variable ${env} is empty or not set`); return v; }
  const p1 = await askHidden(`${what}: `); if (!p1) throw new Error('a password is required');
  if (confirm && (await askHidden('Repeat the password: ')) !== p1) throw new Error('the two passwords differ: nothing was written');
  return p1;
}
const modeText = (m: number): string => `0${m.toString(8)}`;
const checkOut = (path: string, what: string): void => { if (existsSync(path)) throw new Error(`${what} ${path} already exists: an existing file is never overwritten (choose another name)`); };

/** Re-read the file that was ACTUALLY SAVED, decrypt it with the password and compare the address. Returns null on success, else the reason. */
export function verifySavedKeystore(path: string, password: string, expected: Address): string | null {
  try { const a = W.keystoreAddress(readFileSync(path, 'utf8'), password); return a.toLowerCase() === expected.toLowerCase() ? null : `the saved file decrypts to ${a}, not ${expected}`; }
  catch (e) { return `the saved file could not be read back: ${(e as Error).message}`; }
}

// ------------------------------------------------------------------ B. independent recovery key
export async function recoveryKeyCreate(f: Flags): Promise<void> {
  const cfg = loadConfig();
  const out = need(f, 'out'); checkOut(out, 'the output file');
  const rawOut = str(f, 'raw-out'); if (rawOut) { checkOut(rawOut, 'the raw-key file'); if (rawOut === out) throw new Error('--raw-out must differ from --out'); }
  const label = str(f, 'label'); if (label !== undefined && label.length > 64) throw new Error('--label is at most 64 characters');
  const assoc = f['account-assoc'] === true; if (assoc && !cfg.account) throw new Error('--account-assoc needs a deployed account (the keystore would carry the account address and chain id as informational metadata)');
  say(MSG_INDEPENDENT); say();
  const pw = await passwordFor(f, 'Backup password for the NEW recovery key (store it separately from the file)', true);
  const key = W.generatePrivateKey();
  try {
    const now = new Date().toISOString();
    const { json, address } = W.encryptKeystore(key, pw, { createdAt: now, ...(assoc ? { account: cfg.account, chainId: cfg.chainId } : {}), ...(label ? { note: label } : {}) });
    const mode = writeSecretFile(out, json);
    const failure = verifySavedKeystore(out, pw, address); // the file on DISK, decrypted with the password, address compared
    // only the address and non-secret metadata are kept; no secret reference survives this function
    (cfg.recoveryKeys ??= []).push({ address, ...(label ? { label } : {}), createdAt: now, backupVerified: !failure, ...(failure ? {} : { verifiedAt: now }) }); saveConfig(cfg);
    say(`recovery key address  ${address}${label ? `   (${label})` : ''}\nkeystore written      ${out}  (mode ${modeText(mode)}, Web3 Secret Storage v3, scrypt N=2^17 r=8 p=1)`);
    if (failure) { warn(`BACKUP NOT VERIFIED: ${failure}.\nThe address is recorded as UNVERIFIED and cannot be authorised. Fix the file or create the key again; \`bunker recovery-key verify --file ${out}\` re-checks a saved file.`); process.exitCode = 1; return; }
    say('backup VERIFIED: the saved file was read back from disk, decrypted with your password, and derives the same address. The key itself is now discarded from this process; only the address and non-secret metadata (label, creation time, verified flag) are kept in the configuration.');
    say(`next: keep the keystore file AND its password somewhere independent of this computer and of your wallet seed. Authorise the address with \`bunker keys add --address ${address}\` or at account creation (\`bunker deploy --emergency-address ${address}\`). Nothing else has been authorised.`);
    if (rawOut) {
      warn('You asked for the UNPROTECTED raw private key. Anyone who reads that file controls the key; it is written only to a protected file (never printed) and is NOT needed if the keystore is safe.');
      if (await confirmTyped(`Write the raw private key to ${rawOut}?`, 'export raw key')) { const m = writeSecretFile(rawOut, `${W.formatRawKey(key)}\n`); say(`raw key written to ${rawOut} (mode ${modeText(m)}); it was NOT printed. Delete it as soon as it has been stored somewhere safe.`); } else say('raw export not performed');
    }
  } finally { W.wipe(key); }
}

/** `recovery-key verify --file F`: decrypt a saved keystore and, if its address is one of this wallet's UNVERIFIED recovery-key records, mark it verified */
export async function recoveryKeyVerify(f: Flags): Promise<void> {
  const cfg = loadConfig(); const file = need(f, 'file');
  const pw = await passwordFor(f, 'Backup password', false);
  const a = W.keystoreAddress(readFileSync(file, 'utf8'), pw); // wrong password or a bad file throws
  const rec = cfg.recoveryKeys?.find((k) => k.address.toLowerCase() === a.toLowerCase());
  if (!rec) throw new Error(`the keystore decrypts to ${a}, which is not a recovery key generated by this wallet (nothing was changed)`);
  if (!rec.backupVerified) { rec.backupVerified = true; rec.verifiedAt = new Date().toISOString(); saveConfig(cfg); }
  say(`verified: ${file} decrypts to ${a}; the recovery key is recorded as backup-verified (it may now be authorised).`);
}
export function recoveryKeyList(): void {
  const cfg = loadConfig(); const l = cfg.recoveryKeys ?? [];
  if (!l.length) { say('no recovery keys recorded'); return; }
  for (const k of l) say(`${k.address}  ${k.backupVerified ? 'backup VERIFIED' : 'backup NOT verified (cannot be authorised)'}  created ${k.createdAt}${k.label ? `  "${k.label}"` : ''}`);
}

// ------------------------------------------------------------------ C. derived key export (software test signer, development chains only)
export interface ExportDeps { publicClient: (cfg: Config) => W.Client; openJournal: () => Promise<W.ExposureJournal>; /** throws unless the RPC serves the chain this state directory was initialised on */ guard: (cfg: Config) => Promise<void> }
export async function keysExport(f: Flags, d: ExportDeps): Promise<void> {
  const cfg = loadConfig();
  const roleWord = str(f, 'role') ?? 'emergency';
  if (roleWord !== 'emergency' && roleWord !== 'rotating') throw new Error('--role must be emergency (the default and the purpose of this command) or rotating');
  if (roleWord === 'rotating' && f['allow-rotating'] !== true) throw new Error('exporting a ROTATING key is refused by default: rotating keys are used for routine operations and are retired as they sign, so a copy is rarely what you want. This command exists to back up the EMERGENCY authority. Add --allow-rotating only if you really mean it');
  const keyN = Number(need(f, 'key')); if (!Number.isInteger(keyN) || keyN < 0) throw new Error('--key N (a non-negative integer) is required');
  const out = need(f, 'out'); checkOut(out, 'the output file'); const raw = f.raw === true;
  if (!cfg.account) throw new Error('no account yet: run `bunker deploy` first (the export shows the key\'s association with the account)');
  const sw = openSoftwareForExport(cfg, { insecureSoftwareSeed: f['insecure-software-seed'] === true }); // refuses a hardware configuration, a non-development chain and a missing flag, before anything is derived
  const id: BunkerKeyId = { family: cfg.family, chainId: cfg.chainId, index: cfg.index, role: roleWord === 'emergency' ? Role.emergency : Role.rotating, key: keyN };
  const path = bunkerPathString(id);
  const address = getAddress(await sw.getAddress(id));
  const recorded = cfg.addresses?.[path];
  if (recorded && recorded.toLowerCase() !== address.toLowerCase()) throw new Error(`the key derived for ${path} is ${address}, but this wallet's records say ${recorded}: a different seed/passphrase than the one this wallet was set up with (or a damaged record). Refusing: nothing was exported`);
  let state: number | undefined; let stateNote = 'the RPC is not reachable: on-chain state unknown';
  try { await d.guard(cfg); state = await W.readKeyState(d.publicClient(cfg), cfg.account, address); stateNote = state === 1 ? 'ACTIVE on chain' : state === 2 ? 'RETIRED on chain (it can never be authorised again)' : 'never authorised (state 0): not an authority of this account yet'; } catch (e) { if ((e as Error).name === 'ConfigAccountMismatch') throw e; /* offline */ }
  if (!recorded && !state && f['allow-unauthorized'] !== true) throw new Error(`${address} (${path}) is neither in this wallet's records nor known to the account on chain (${stateNote}): it cannot be shown to be the key you intend. Refusing. If you want a copy of a key that is not authorised yet (to authorise it later), add --allow-unauthorized`);
  say(`EXPORT of a derived private key\n  address       ${address}\n  account       ${cfg.account}  (chain ${cfg.chainId})\n  role          ${roleWord}   key index ${keyN}\n  derivation    ${path}\n  recorded      ${recorded ? 'yes, matches the derived address' : 'no record (the account state above is the only evidence)'}\n  on-chain      ${stateNote}`);
  say(MSG_INDEPENDENT);
  warn(raw ? 'RAW export: the file will hold the private key UNPROTECTED. This is the weakest form; prefer the encrypted keystore.' : 'The key will be written as an encrypted keystore (Web3 Secret Storage v3) protected by a password you choose.');
  warn('Exporting is NOT recorded as an on-chain exposure, and this wallet cannot vouch for the confidentiality of the copy. Never paste the key anywhere; this command never prints it.');
  if (!(await confirmTyped(raw ? 'Write the RAW private key to a file?' : 'Write the encrypted keystore?', raw ? 'export raw key' : 'export'))) { say('not exported'); return; }
  const pw = raw ? undefined : await passwordFor(f, 'Backup password for the keystore', true);
  const key = sw.exportPrivateKey(id);
  try {
    const now = new Date().toISOString(); let mode: number; let verified: boolean;
    if (raw) { mode = writeSecretFile(out, `${W.formatRawKey(key)}\n`); try { verified = W.addressOfKey(W.parseRawKey(readFileSync(out, 'utf8'))).toLowerCase() === address.toLowerCase(); } catch { verified = false; } }
    else {
      const { json } = W.encryptKeystore(key, pw!, { account: cfg.account, chainId: cfg.chainId, role: roleWord === 'emergency' ? 'emergency' : 'rotating', path, createdAt: now });
      mode = writeSecretFile(out, json); verified = verifySavedKeystore(out, pw!, address) === null;
    }
    say(`${raw ? 'raw key' : 'keystore'} written to ${out} (mode ${modeText(mode)}); ${verified ? 'the saved file was read back from disk and derives the same address: VERIFIED' : 'WARNING: the saved file could NOT be verified, do not rely on it'}`);
    const j = await d.openJournal();
    try { await W.recordExport(j, { kind: raw ? 'raw' : 'keystore', source: 'software-derived', address, account: cfg.account, role: roleWord, path, verified }); } finally { j.store.close(); }
    if (!verified) process.exitCode = 1;
  } finally { W.wipe(key); }
}

// ------------------------------------------------------------------ D. externally supplied authority
/** validate an externally supplied address and obtain the user's explicit typed confirmation. Never asks anything of the address itself. */
export async function acceptExternalAuthority(cfg: Config, f: Flags, a: { address: string; derived: readonly Address[]; submissionEoa?: Address; plan?: readonly Address[]; client?: W.Client }): Promise<{ address: Address; label?: string }> {
  const label = str(f, 'label'); if (label !== undefined && label.length > 64) throw new Error('--label is at most 64 characters');
  const address = await W.validateExternalAuthority({ address: a.address, derived: a.derived, submissionEoa: a.submissionEoa, plan: a.plan, recoveryKeys: cfg.recoveryKeys, chain: a.client && cfg.account ? { client: a.client, account: cfg.account } : undefined });
  say(`EXTERNALLY SUPPLIED AUTHORITY ${address}${label ? `  "${label}"` : ''}\n${W.EXTERNAL_AUTHORITY_WARNING}\n${MSG_INDEPENDENT}`);
  if ((await ask(`Type exactly "${W.EXTERNAL_AUTHORITY_CONFIRMATION}" to authorise ${address}: `)) !== W.EXTERNAL_AUTHORITY_CONFIRMATION) throw new Error('not confirmed: nothing was authorised');
  return { address, ...(label ? { label } : {}) };
}

// ------------------------------------------------------------------ F. public recovery descriptor
export interface DescriptorDeps { publicClient: (cfg: Config) => W.Client; openJournal: () => Promise<W.ExposureJournal>; guard: (cfg: Config) => Promise<void> }
export async function descriptorExport(f: Flags, d: DescriptorDeps): Promise<void> {
  const cfg = loadConfig(); if (!cfg.account) throw new Error('no account yet: the descriptor describes a bound account (run `bunker deploy` first)');
  const out = need(f, 'out'); checkOut(out, 'the output file');
  const j = await d.openJournal();
  try {
    const led = j.ledger(); const client = d.publicClient(cfg);
    let genesisHash: Hex | undefined; let observedAtBlock: number | undefined; let codeHash: Hex | undefined; const states: Record<string, number> = {};
    try {
      await d.guard(cfg); // never take chain facts from an RPC that serves another chain
      genesisHash = (await client.getBlock({ blockNumber: 0n })).hash ?? undefined; observedAtBlock = Number(await client.getBlockNumber());
      const impl = cfg.implementations?.[0]; if (impl) { const c = await client.getCode({ address: impl }); if (c && c !== '0x') codeHash = keccak256(c); }
      const addrs = new Set<string>([...Object.values(cfg.addresses ?? {}), ...led.authorities.keys()]); for (const a of addrs) { try { states[a.toLowerCase()] = await W.readKeyState(client, cfg.account, a as Address); } catch { /* skip */ } }
    } catch (e) { if ((e as Error).name === 'ConfigAccountMismatch') throw e; warn('the RPC is not reachable: the descriptor is written WITHOUT the genesis hash, code hash, key states and observed block (it is public information either way)'); }
    const rec = (role: number): Address | undefined => cfg.addresses?.[bunkerPathString({ family: cfg.family, chainId: cfg.chainId, index: cfg.index, role: role as 0 | 1, key: 0 })];
    const initialKeys: Address[] = cfg.initialKeys ?? [rec(Role.rotating), rec(Role.emergency)].filter((x): x is Address => !!x); // an account deployed before initialKeys was recorded used exactly these two
    const { authorities, highWater } = W.authoritiesOf({ recorded: cfg.addresses ?? {}, ledger: led, initialKeys, states: Object.keys(states).length ? states : undefined });
    const text = W.descriptorJson({
      origin: { tool: 'bunker-cli', version: '0.0.1' }, createdAt: new Date(), chainId: cfg.chainId, genesisHash, entryPoint: cfg.entryPoint, factory: cfg.factory, account: cfg.account,
      implementation: { address: cfg.implementations?.[0], codeHash }, counterfactual: initialKeys.length ? { salt: cfg.salt, initialKeys } : undefined, derivation: { family: cfg.family, index: cfg.index },
      authorities, hints: { highWater: { ...(highWater.rotating >= 0 ? { rotating: highWater.rotating } : {}), ...(highWater.emergency >= 0 ? { emergency: highWater.emergency } : {}) }, ...(observedAtBlock !== undefined ? { observedAtBlock } : {}), complete: false },
    });
    const mode = writeSecretFile(out, text);
    say(`recovery descriptor written to ${out} (mode ${modeText(mode)}): ${authorities.length} authorit${authorities.length === 1 ? 'y' : 'ies'} (${authorities.filter((a) => a.kind === 'external').length} external, without any derivation metadata).\nIt contains PUBLIC information only (no key, seed, extended key, signature or keystore) and every field is an untrusted claim that a recovery tool verifies on chain. The hints are not proof of anything, and no discovery completeness is claimed.`);
  } finally { j.store.close(); }
}

// ------------------------------------------------------------------ G. import an externally produced signature
export async function importSignature(hash: Hex, f: Flags, d: { publicClient: (cfg: Config) => W.Client; openJournal: () => Promise<W.ExposureJournal>; policyOf: (cfg: Config, c: W.Client) => Promise<W.ImplementationPolicy> }): Promise<void> {
  const cfg = loadConfig(); if (!cfg.account) throw new Error('no account yet');
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash ?? '')) throw new Error('usage: bunker import-signature HASH (--signature 0x… | --file FILE)');
  const sig = str(f, 'signature'); const file = str(f, 'file'); if (!!sig === !!file) throw new Error('give exactly one of --signature 0x… or --file FILE');
  const input = W.parseSignatureInput(sig ?? readFileSync(file!, 'utf8'));
  const client = d.publicClient(cfg); const j = await d.openJournal();
  try {
    const signed = await W.importExternalSignature(client, j, hash.toLowerCase() as Hex, input, { chainId: cfg.chainId, account: cfg.account, entryPoint: cfg.entryPoint, implementations: await d.policyOf(cfg, client) });
    const rec = j.ledger().ops.get(hash.toLowerCase() as Hex)!;
    say(`signature ACCEPTED for ${hash}: it recovers to the expected active authority ${rec.signer}, the operation is unchanged, and the signature was saved to the journal (durably) BEFORE anything is submitted.\nIt authorises this operation: ${rec.signer} will be retired and ${rec.next} activated when it is included. Submit it with \`bunker submit ${hash}\` (no new signature needed). The authority stays recorded as exposed until it is retired.`);
    void signed;
  } finally { j.store.close(); }
}
export { loadConfig };
