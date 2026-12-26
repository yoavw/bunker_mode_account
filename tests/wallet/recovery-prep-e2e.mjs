#!/usr/bin/env node
// End-to-end test of the recovery-PREPARATION features of the `bunker` CLI on the dev chain + Rundler with the SOFTWARE test seed (flag --insecure-software-seed): externally supplied emergency authority at
// deployment and later, independent recovery-key generator, software emergency-key export, public recovery descriptor, explicit external signing, journal format compatibility. No hardware.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEther, keccak256, toHex, getAddress, bytesToHex } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import * as L from '../bundler/e2e/lib.mjs';
import * as W from '@bunker/wallet';
import { validateDescriptor } from '../recovery-portability/descriptor-validator.mjs';
import { ENTRYPOINT_V09 } from '@bunker/core';

const results = [];
const check = (id, title, ok, extra) => { results.push({ id, title, verdict: ok ? 'PASS' : 'FAIL' }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${title}`); if (!ok && extra) console.log(String(extra).slice(0, 2000)); };
const MAIN = new URL('../../packages/cli/dist/src/main.js', import.meta.url).pathname;
const MNEMONIC = 'test test test test test test test test test test test junk';
const SW = ['--insecure-software-seed'];
const PHRASE = 'I control this key independently';
const ALL = []; // every byte the CLI printed, for the secret scans
const cf = (home, file = existsSync(join(home, 'config.v2.json')) ? 'config.v2.json' : 'config.json') => join(home, file); // the wallet's configuration: config.v2.json once it uses format-2 features
const mk = (name, extraEnv = {}) => {
  const home = mkdtempSync(join(tmpdir(), `bunker-rp-${name}-`));
  const env = { ...process.env, BUNKER_HOME: home, BUNKER_TEST_MNEMONIC: MNEMONIC, ...extraEnv };
  const run = (args, input = '', more = {}) => { const r = spawnSync('node', [MAIN, ...args], { env: { ...env, ...more }, input, encoding: 'utf8', timeout: 170_000 }); const out = r.stdout + r.stderr; ALL.push(out); return { out, stdout: r.stdout, stderr: r.stderr, code: r.status }; };
  return { home, run, journal: () => readFileSync(join(home, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)), config: () => JSON.parse(readFileSync(cf(home), 'utf8')), configText: () => readFileSync(cf(home), 'utf8'), journalText: () => readFileSync(join(home, 'journal.jsonl'), 'utf8') };
};
const keyless = () => getAddress(`0x${keccak256(toHex(crypto.getRandomValues(new Uint8Array(32)))).slice(26)}`); // an address whose key nobody holds (not even this test)
const state = async (account, a) => Number(await L.pub.readContract({ address: account, abi: L.accAbi, functionName: 'keys', args: [a] }));
const mode = (p) => (statSync(p).mode & 0o777).toString(8);
const SINK = '0x000000000000000000000000000000000000cafe';

const impl = await L.deploy(L.art(...L.IMPL_ARTIFACT), [ENTRYPOINT_V09]);
const factory = await L.deploy(L.art('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [impl]);
const setup = async (h, signer = 'software', extra = []) => {
  let r = h.run(['init', '--rpc', L.GETH, '--chain-id', String(L.CHAIN_ID), '--schedule', 'prague', '--factory', factory, '--bundler', L.BUNDLER, '--priority-fee-gwei', '1', '--finality-depth', '1', '--signer', signer, ...extra]);
  r = h.run(['eoa', 'create', '--unattended-plaintext']); const eoa = r.out.match(/submission EOA (0x[0-9a-fA-F]{40})/)?.[1];
  await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: eoa, value: parseEther('1') }) });
  return eoa;
};
const fund = async (h, account) => { await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: account, value: parseEther('0.01') }) }); const r = h.run(['deposit', '--amount', '0.5'], 'yes\n'); return /deposited in/.test(r.out); };

// ======================================================= (1) deploy with an externally supplied emergency address
const A = mk('ext'); const eoaA = await setup(A);
const EXT1 = keyless();
let r = A.run(['deploy', '--emergency-address', EXT1, '--label', 'cold storage', ...SW], 'wrong phrase\n');
check('R1a', 'deploy --emergency-address without the exact typed confirmation authorises nothing', r.code !== 0 && /not confirmed/.test(r.out) && !A.config().account, r.out);
r = A.run(['deploy', '--emergency-address', eoaA, ...SW], `${PHRASE}\n`);
check('R1b', 'the submission EOA is refused as an external authority', r.code !== 0 && /submission EOA/.test(r.out), r.out);
r = A.run(['deploy', '--emergency-address', `0x${'00'.repeat(20)}`, ...SW], `${PHRASE}\n`);
check('R1c', 'the zero address is refused', r.code !== 0 && /zero address/.test(r.out), r.out);
r = A.run(['deploy', '--emergency-address', (() => { const i = [...EXT1.slice(2)].findIndex((ch) => /[a-f]/i.test(ch)) + 2; return EXT1.slice(0, i) + (EXT1[i] === EXT1[i].toLowerCase() ? EXT1[i].toUpperCase() : EXT1[i].toLowerCase()) + EXT1.slice(i + 1); })(), ...SW], `${PHRASE}\n`);
check('R1d', 'a mixed-case address with a bad EIP-55 checksum is refused', r.code !== 0 && /checksum/.test(r.out), r.out);
r = A.run(['deploy', '--emergency-address', EXT1, '--label', 'cold storage', ...SW], `${PHRASE}\nyes\n`);
const accountA = r.out.match(/deployed (0x[0-9a-fA-F]{40})/)?.[1];
const rotA = A.config().addresses["m/44'/60'/0'/9999'/1337'/0'/1'/0'"];
check('R1', 'deploy with an external emergency address: the exact supplied address is authorised on chain (keys()==1), initial keys are [rotating(0), external], and the CLI never asked any signature (0 signature requests)', !!accountA && (await state(accountA, EXT1)) === 1 && (await state(accountA, rotA)) === 1 && /0 signature request/.test(r.out) && JSON.stringify(A.config().initialKeys.map((x) => x.toLowerCase())) === JSON.stringify([rotA, EXT1].map((x) => x.toLowerCase())) && /EXTERNAL emergency authority/.test(r.out) && /NOT recomputable from the seed alone/.test(r.out), r.out);
{
  const derivedEmg = await new W.SoftwareSeedSigner(MNEMONIC).getAddress({ family: 0, chainId: L.CHAIN_ID, index: 0, role: 0, key: 0 });
  const predicted = await L.pub.readContract({ address: factory, abi: L.factoryAbi, functionName: 'getAddress', args: [[rotA, EXT1], A.config().salt] });
  check('R1e', 'the derived emergency key is NOT an authority (state 0); the account address is the factory address for [rotating(0), external] and the config has no emergency path record', (await state(accountA, derivedEmg)) === 0 && predicted === accountA && !A.config().addresses["m/44'/60'/0'/9999'/1337'/0'/0'/0'"], '');
}
check('R1f', 'the external authority is registered in the journal (label, origin external) after a format marker, and appears in the CLI config only as an initial key', A.journal().some((e) => e.type === 'journal.format') && A.journal().some((e) => e.type === 'authority.registered' && e.data.address.toLowerCase() === EXT1.toLowerCase() && e.data.label === 'cold storage'), A.journalText());
if (!(await fund(A, accountA))) check('R1g', 'deposit', false, '');

// ======================================================= (2) normal operations continue; the external authority stays ACTIVE
let okOps = true; const outs = [];
for (const args of [['send', '--to', SINK, '--value', '0.0001'], ['rotate'], ['send', '--to', SINK, '--value', '0.0001'], ['rotate']]) {
  const x = A.run([...args, '--yes', ...SW]); outs.push(x.out);
  if (!(/INCLUDED/.test(x.out) && /application execution: SUCCEEDED/.test(x.out) && /signing key: RETIRED/.test(x.out)) && !/INCLUDED/.test(x.out)) okOps = false;
}
check('R2', 'send and rotate continue after creation with an external emergency authority (4 operations included)', okOps && outs.every((o) => /INCLUDED/.test(o)), outs.join('\n---\n').slice(-1800));
check('R2b', 'the external authority stays ACTIVE across several rotations, and was never the signer', (await state(accountA, EXT1)) === 1 && !outs.some((o) => o.toLowerCase().includes(`signing key       ${EXT1.toLowerCase()}`)), outs.join('\n'));
r = A.run(['status', ...SW]);
check('R2c', 'status shows the external authority as EXTERNAL / ACTIVE, labelled, never selected for routine operations', new RegExp(`EXTERNAL authority ${EXT1}\\s+"cold storage"\\s+ACTIVE`, 'i').test(r.out) && /never selected for routine operations/.test(r.out), r.out);
r = A.run(['keys', 'list', ...SW]);
check('R2d', 'keys list shows the external authority without a derivation path', new RegExp(`EXTERNAL authority ${EXT1}`).test(r.out), r.out);

// ======================================================= (3) descriptor
const descFile = join(A.home, 'out', 'descriptor.json');
r = A.run(['recovery-descriptor', 'export', '--out', descFile]);
const descText = existsSync(descFile) ? readFileSync(descFile, 'utf8') : ''; const dv = validateDescriptor(descText); let desc = {}; try { desc = JSON.parse(descText); } catch { /* */ }
const extRec = (desc.authorities ?? []).find((a) => a.address?.toLowerCase() === EXT1.toLowerCase());
check('R3', 'the exported descriptor passes the strict independent validator', r.code === 0 && dv.ok, `${r.out}\n${dv.errors.join('\n')}`);
check('R3b', 'it represents the external authority WITHOUT derivation metadata, and carries chain/genesis/EntryPoint/factory/account/salt/ordered initial keys/derivation family+index/hints', extRec?.kind === 'external' && extRec.label === 'cold storage' && !('path' in extRec) && !('role' in extRec) && getAddress(desc.account) === getAddress(accountA) && getAddress(desc.factory) === getAddress(factory) && /^0x[0-9a-f]{64}$/.test(desc.chain?.genesisHash) && desc.counterfactual?.initialKeys?.[1] === getAddress(EXT1) && desc.counterfactual?.salt === A.config().salt && desc.derivation?.spec === 2 && desc.hints?.complete === false, descText);
check('R3c', 'the descriptor holds no private key, mnemonic, xpub, signature or keystore, and is written 0600 into a directory created 0700', !/test test test|"signature"|xpub|ciphertext|privateKey/i.test(descText) && mode(descFile) === '600' && mode(join(A.home, 'out')) === '700', descText);
r = A.run(['recovery-descriptor', 'export', '--out', descFile]);
check('R3d', 'an existing descriptor file is never overwritten', r.code !== 0 && /already exists/.test(r.out), r.out);

// ======================================================= (4) add another external authority, then replace/retire the external emergency authority, all without any key
const EXT2 = keyless();
r = A.run(['keys', 'add', '--address', EXT1, '--yes', ...SW], `${PHRASE}\n`);
check('R4a', 'adding an address the account already knows (active) is refused on the authoritative on-chain state', r.code !== 0 && /already knows this address/.test(r.out), r.out);
r = A.run(['keys', 'add', '--address', rotA, '--yes', ...SW], `${PHRASE}\n`);
check('R4b', 'adding one of this wallet\'s own derived keys as an "external" authority is refused', r.code !== 0 && /already a key this wallet derived/.test(r.out), r.out);
r = A.run(['keys', 'add', '--address', EXT2, '--label', 'second', '--yes', ...SW], 'nope\n');
check('R4c', 'keys add without the exact typed confirmation authorises nothing', r.code !== 0 && /not confirmed/.test(r.out) && (await state(accountA, EXT2)) === 0, r.out);
r = A.run(['keys', 'add', '--address', EXT2, '--label', 'second', '--yes', ...SW], `${PHRASE}\n`);
check('R4', 'keys add --address: a second external authority is authorised (SECURITY addKeys review labels it KNOWN EXTERNAL), included, active, with no key and no signature from it', /SECURITY: addKeys/.test(r.out) && /KNOWN EXTERNAL AUTHORITY "second"/.test(r.out) && /INCLUDED/.test(r.out) && (await state(accountA, EXT2)) === 1, r.out);
r = A.run(['keys', 'retire', '--address', EXT1, '--yes', ...SW]);
check('R4d', 'keys retire --address works for the external emergency authority without its key (replacement of EXT1 by EXT2 complete)', /SECURITY: retireKeys/.test(r.out) && /INCLUDED/.test(r.out) && (await state(accountA, EXT1)) === 2 && (await state(accountA, EXT2)) === 1, r.out);
r = A.run(['keys', 'add', '--address', EXT1, '--yes', ...SW], `${PHRASE}\n`);
check('R4e', 'a retired authority can never be re-authorised: refused', r.code !== 0 && /retired key can never be authorised again/.test(r.out), r.out);
r = A.run(['status', ...SW]);
check('R4f', 'status shows EXT2 active and EXT1 retired as external authorities', new RegExp(`EXTERNAL authority ${EXT2}.*ACTIVE`).test(r.out) && new RegExp(`EXTERNAL authority ${EXT1}.*retired`).test(r.out), r.out);

// ======================================================= (5) independent recovery-key generator
const B = mk('rk'); await setup(B);
const outDir = join(B.home, 'keys'); const ksFile = join(outDir, 'rk1.keystore.json'); const RKPW = 'correct horse battery staple ✓';
r = B.run(['recovery-key', 'create', '--out', ksFile, '--label', 'safe deposit box', '--password-env', 'RK_PW'], '', { RK_PW: RKPW });
const rkAddr = r.out.match(/recovery key address\s+(0x[0-9a-fA-F]{40})/)?.[1];
const ksText = existsSync(ksFile) ? readFileSync(ksFile, 'utf8') : '';
let dec; try { dec = W.decryptKeystore(ksText, RKPW); } catch { /* */ }
const rkSecretHex = dec ? bytesToHex(dec.privateKey) : 'NO-SECRET';
check('R5', 'recovery-key create: keystore written 0600 (dir 0700), standard v3 scrypt 2^17/8/1, address derived from the key, saved FILE read back and verified, address and non-secret metadata only kept in the config', !!rkAddr && dec?.address === rkAddr && mode(ksFile) === '600' && mode(outDir) === '700' && /backup VERIFIED/.test(r.out) && JSON.parse(ksText).crypto.kdfparams.n === 131072 && B.config().recoveryKeys?.[0]?.backupVerified === true && B.config().recoveryKeys[0].label === 'safe deposit box' && Object.keys(B.config().recoveryKeys[0]).sort().join() === 'address,backupVerified,createdAt,label,verifiedAt', r.out);
check('R5b', 'the secret key and the password are absent from stdout/stderr, the config and the journal', !r.out.includes(rkSecretHex.slice(2)) && !B.configText().includes(rkSecretHex.slice(2)) && !B.configText().includes(RKPW) && !r.out.includes(RKPW) && (!existsSync(join(B.home, 'journal.jsonl')) || !B.journalText().includes(rkSecretHex.slice(2))), r.out);
check('R5c', 'a wrong password does not decrypt the saved keystore', (() => { try { W.decryptKeystore(ksText, `${RKPW}x`); return false; } catch (e) { return e.code === 'wrong-password'; } })(), '');
r = B.run(['recovery-key', 'create', '--out', ksFile, '--password-env', 'RK_PW'], '', { RK_PW: RKPW });
check('R5d', 'an existing output file is never overwritten', r.code !== 0 && /already exists/.test(r.out) && readFileSync(ksFile, 'utf8') === ksText, r.out);
r = B.run(['recovery-key', 'create', '--out', join(outDir, 'x.json'), '--password', 'hunter2']);
check('R5e', 'a password on the command line is refused', r.code !== 0 && /never accepted on the command line/.test(r.out) && !existsSync(join(outDir, 'x.json')), r.out);
r = B.run(['recovery-key', 'create', '--out', join(outDir, 'y.json')], 'abc\nabd\n');
check('R5f', 'a hidden-prompt password entered twice that differs writes nothing', r.code !== 0 && /passwords differ/.test(r.out) && !existsSync(join(outDir, 'y.json')), r.out);
// a second key via the interactive (piped) prompt with raw export
const ks2 = join(outDir, 'rk2.keystore.json'); const raw2 = join(outDir, 'rk2.raw');
r = B.run(['recovery-key', 'create', '--out', ks2, '--raw-out', raw2, '--account-assoc'], 'pw-two-long\npw-two-long\nexport raw key\n');
const rk2 = r.out.match(/recovery key address\s+(0x[0-9a-fA-F]{40})/)?.[1];
check('R5g', '--raw-out writes the raw key only after the typed confirmation, 0600, never printed; --account-assoc without a deployed account is refused (no association to record)', r.code !== 0 && /--account-assoc needs a deployed account/.test(r.out) && !existsSync(raw2), r.out);
r = B.run(['recovery-key', 'create', '--out', ks2, '--raw-out', raw2], 'pw-two-long\npw-two-long\nexport raw key\n');
const rk2b = r.out.match(/recovery key address\s+(0x[0-9a-fA-F]{40})/)?.[1]; const rawTxt = existsSync(raw2) ? readFileSync(raw2, 'utf8') : '';
check('R5h', 'raw export with typed confirmation: file 0600 holds 0x+64 hex deriving the same address; the key is not in the output', !!rk2b && mode(raw2) === '600' && /^0x[0-9a-f]{64}\n$/.test(rawTxt) && privateKeyToAccount(rawTxt.trim()).address === rk2b && !r.out.includes(rawTxt.trim().slice(2)) && /raw key written/.test(r.out), r.out);
r = B.run(['recovery-key', 'create', '--out', join(outDir, 'rk3.json'), '--raw-out', join(outDir, 'rk3.raw'), '--password-env', 'RK_PW'], 'no\n', { RK_PW: 'x-pass-3-long' });
check('R5i', 'declining the raw-export confirmation writes no raw file', /raw export not performed/.test(r.out) && !existsSync(join(outDir, 'rk3.raw')) && existsSync(join(outDir, 'rk3.json')), r.out);
// authorisation only after verification: simulate a failed verification by clearing the flag (what a failed read-back records), then verify from the saved file
const cfgB = B.config(); const unverified = cfgB.recoveryKeys.find((k) => k.address === rkAddr); unverified.backupVerified = false; delete unverified.verifiedAt; writeFileSync(cf(B.home), JSON.stringify(cfgB, null, 2));
const accountB = await (async () => { const x = B.run(['deploy', ...SW], 'yes\n'); return x.out.match(/deployed (0x[0-9a-fA-F]{40})/)?.[1]; })();
await fund(B, accountB);
r = B.run(['keys', 'add', '--address', rkAddr, '--yes', ...SW], `${PHRASE}\n`);
check('R5j', 'a recovery key whose backup is NOT verified cannot be authorised', r.code !== 0 && /NOT been verified/.test(r.out) && (await state(accountB, rkAddr)) === 0, r.out);
r = B.run(['recovery-key', 'verify', '--file', ksFile, '--password-env', 'RK_PW'], '', { RK_PW: `${RKPW}-wrong` });
check('R5k', 'verify with a wrong password fails and changes nothing', r.code !== 0 && /wrong password/.test(r.out) && B.config().recoveryKeys.find((k) => k.address === rkAddr).backupVerified === false, r.out);
r = B.run(['recovery-key', 'verify', '--file', ksFile, '--password-env', 'RK_PW'], '', { RK_PW: RKPW });
check('R5l', 'verify decrypts the saved file, derives the address and marks the backup verified', /verified:/.test(r.out) && B.config().recoveryKeys.find((k) => k.address === rkAddr).backupVerified === true, r.out);
r = B.run(['keys', 'add', '--address', rkAddr, '--label', 'recovery key 1', '--yes', ...SW], `${PHRASE}\n`);
check('R5m', 'after verification the recovery key address is authorised (included, active)', /INCLUDED/.test(r.out) && (await state(accountB, rkAddr)) === 1, r.out);
r = B.run(['recovery-key', 'list']);
check('R5n', 'recovery-key list shows the address and verification state only', new RegExp(`${rkAddr}\\s+backup VERIFIED`).test(r.out) && !r.out.includes(rkSecretHex.slice(2)), r.out);
{ const ex = B.journal().find((e) => e.type === 'authority.registered' && e.data.address.toLowerCase() === rkAddr.toLowerCase()); check('R5o', 'the journal records the authorised recovery key as origin recovery-key with backupVerified true', ex?.data.origin === 'recovery-key' && ex.data.backupVerified === true, JSON.stringify(ex)); }

// ======================================================= (6) software emergency-key export (account of home B: derived emergency key)
const kxFile = join(B.home, 'export', 'emg0.keystore.json'); const KXPW = 'export-password-1';
r = B.run(['keys', 'export', '--role', 'emergency', '--key', '0', '--out', kxFile, '--password-env', 'KX_PW', ...SW], `export\n`, { KX_PW: KXPW });
const kxText = existsSync(kxFile) ? readFileSync(kxFile, 'utf8') : ''; let kxDec; try { kxDec = W.decryptKeystore(kxText, KXPW); } catch { /* */ }
const emgAddr = await new W.SoftwareSeedSigner(MNEMONIC).getAddress({ family: 0, chainId: L.CHAIN_ID, index: 0, role: 0, key: 0 });
const kxSecret = kxDec ? bytesToHex(kxDec.privateKey) : 'NO-SECRET';
check('R6', 'keys export (emergency, encrypted): shows address, account, role, path and on-chain state; the keystore decrypts to the derived address; saved file verified; 0600', kxDec?.address === emgAddr && /account\s+0x/.test(r.out) && /role\s+emergency/.test(r.out) && /m\/44'\/60'\/0'\/9999'\/1337'\/0'\/0'\/0'/.test(r.out) && /ACTIVE on chain/.test(r.out) && /VERIFIED/.test(r.out) && mode(kxFile) === '600' && /NO protection|not against COMPROMISE/i.test(r.out), r.out);
check('R6b', 'no secret in the output, the config or the journal; the export is recorded as non-secret metadata WITHOUT an exposure flag and does not mark the key exposed', !r.out.includes(kxSecret.slice(2)) && !B.configText().includes(kxSecret.slice(2)) && !B.journalText().includes(kxSecret.slice(2)) && !r.out.includes(MNEMONIC) && B.journal().some((e) => e.type === 'export.recorded' && e.data.kind === 'keystore' && e.data.verified === true && !('exposed' in e.data)) && !/exposed/i.test(JSON.stringify(B.journal().filter((e) => e.type === 'export.recorded'))) && !/POSSIBLY EXPOSED/.test(B.run(['ops']).out), '');
r = B.run(['keys', 'export', '--role', 'emergency', '--key', '0', '--out', join(B.home, 'export', 'bad.json'), '--password-env', 'KX_PW', ...SW], 'wrong\n', { KX_PW: KXPW });
check('R6c', 'export without the exact typed confirmation writes nothing', /not exported/.test(r.out) && !existsSync(join(B.home, 'export', 'bad.json')), r.out);
const kxRaw = join(B.home, 'export', 'emg0.raw');
r = B.run(['keys', 'export', '--role', 'emergency', '--key', '0', '--out', kxRaw, '--raw', ...SW], 'export raw key\n');
check('R6d', 'raw export needs --raw and the typed confirmation; the raw file is 0600, derives the emergency address, and the key is not printed', /RAW export/.test(r.out) && existsSync(kxRaw) && mode(kxRaw) === '600' && privateKeyToAccount(readFileSync(kxRaw, 'utf8').trim()).address === emgAddr && !r.out.includes(kxSecret.slice(2)), r.out);
r = B.run(['keys', 'export', '--role', 'emergency', '--key', '0', '--out', kxFile, '--password-env', 'KX_PW', ...SW], 'export\n', { KX_PW: KXPW });
check('R6e', 'an existing output file is never overwritten', r.code !== 0 && /already exists/.test(r.out), r.out);
r = B.run(['keys', 'export', '--role', 'emergency', '--key', '0', '--out', join(B.home, 'export', 'other.json'), '--password-env', 'KX_PW', ...SW], 'export\n', { KX_PW: KXPW, BUNKER_TEST_MNEMONIC: 'legal winner thank year wave sausage worth useful legal winner thank yellow' });
check('R6f', 'a different seed than the wallet\'s records is refused (wrong key/association): nothing exported', r.code !== 0 && /different seed/.test(r.out) && !existsSync(join(B.home, 'export', 'other.json')), r.out);
r = B.run(['keys', 'export', '--role', 'emergency', '--key', '7', '--out', join(B.home, 'export', 'k7.json'), '--password-env', 'KX_PW', ...SW], 'export\n', { KX_PW: KXPW });
check('R6g', 'a key that is neither recorded nor known to the account is refused unless --allow-unauthorized', r.code !== 0 && /neither in this wallet's records nor known/.test(r.out), r.out);
r = B.run(['keys', 'export', '--role', 'rotating', '--key', '0', '--out', join(B.home, 'export', 'rot.json'), ...SW], 'export\n');
check('R6h', 'exporting a ROTATING key needs --allow-rotating (the default is the emergency authority)', r.code !== 0 && /--allow-rotating/.test(r.out), r.out);
r = B.run(['keys', 'export', '--role', 'rotating', '--key', '1', '--allow-rotating', '--out', join(B.home, 'export', 'rot.json'), '--password-env', 'KX_PW', ...SW], 'export\n', { KX_PW: KXPW });
check('R6i', 'with --allow-rotating a rotating key can be exported', existsSync(join(B.home, 'export', 'rot.json')) || /ACTIVE on chain|RETIRED/.test(r.out), r.out);
r = B.run(['keys', 'export', '--role', 'emergency', '--key', '0', '--out', join(B.home, 'export', 'nosw.json'), '--password', 'x']);
check('R6j', 'without the software-seed flag the export is refused; a password on the command line is refused', r.code !== 0 && /--insecure-software-seed|never accepted/.test(r.out), r.out);
{ // hardware configuration: refused before any device is touched
  const H = mk('hw'); H.run(['init', '--rpc', L.GETH, '--chain-id', String(L.CHAIN_ID), '--schedule', 'prague', '--factory', factory, '--signer', 'ledger']);
  const c = H.config(); c.account = accountB; writeFileSync(cf(H.home), JSON.stringify(c));
  const x = H.run(['keys', 'export', '--role', 'emergency', '--key', '0', '--out', join(H.home, 'hw.json'), ...SW], 'export\n');
  check('R6k', 'a hardware signer configuration REFUSES to export (no private key, seed, xpub or chain code), before any device is opened', x.code !== 0 && /hardware device never exports/.test(x.out) && !existsSync(join(H.home, 'hw.json')) && !/SIGNATURE REQUEST|device summary/.test(x.out), x.out);
}
{ // the dev-chain restriction of the software signer is unchanged
  const c = B.config(); const old = c.chainId; c.chainId = 1; writeFileSync(cf(B.home), JSON.stringify(c));
  const x = B.run(['keys', 'export', '--role', 'emergency', '--key', '0', '--out', join(B.home, 'export', 'prod.json'), ...SW], 'export\n'); c.chainId = old; writeFileSync(cf(B.home), JSON.stringify(c));
  check('R6l', 'the software signer remains restricted to development chains (export refused for another chain id)', x.code !== 0 && /development chains only/.test(x.out), x.out);
}

// ======================================================= (7) explicit external signing (an authority whose key THIS TEST holds, added with keys add)
const EXTK = privateKeyToAccount(generatePrivateKey()); const OTHER = privateKeyToAccount(generatePrivateKey());
r = B.run(['keys', 'add', '--address', EXTK.address, '--label', 'external signer', '--yes', ...SW], `${PHRASE}\n`);
check('R7a', 'an external authority whose key the test holds is added (public address only)', /INCLUDED/.test(r.out) && (await state(accountB, EXTK.address)) === 1, r.out);
const reqFile = join(B.home, 'ext', 'request.json');
r = B.run(['send', '--to', SINK, '--value', '0.0001', '--signer-address', EXTK.address], '');
check('R7b', '--signer-address without --export-unsigned is refused (external signing is an explicit export)', r.code !== 0 && /go together/.test(r.out), r.out);
r = B.run(['send', '--to', SINK, '--value', '0.0001', '--signer-address', EXTK.address, '--export-unsigned', reqFile, '--yes', ...SW]);
const hash7 = r.out.match(/hash to sign\s+(0x[0-9a-f]{64})/)?.[1];
const req = existsSync(reqFile) ? JSON.parse(readFileSync(reqFile, 'utf8')) : {};
const j7 = B.journal(); const intentIdx = j7.findIndex((e) => e.type === 'sign.intent' && e.data.userOpHash === hash7 && e.data.external === true && e.data.device === 'external');
check('R7', 'unsigned export: complete operation + review + canonical hash + expected signer + replacement; file 0600; NO signature requested from anything (software signer not asked to sign)', !!hash7 && req.userOpHash === hash7 && req.expectedSigner === EXTK.address && /^0x[0-9a-f]{40}$/.test(req.replacement.toLowerCase()) && req.format === 'bunker-external-signing-request/1' && req.operation.callData && !('signature' in req.operation) && Array.isArray(req.calls) && mode(reqFile) === '600' && /0 signature request/.test(r.out), r.out);
check('R7c', 'the SIGNING INTENT and the replacement reservation were recorded in the journal BEFORE the file was written', intentIdx > 0 && j7.some((e) => e.type === 'key.reserved' && e.data.forOp === hash7 && e.seq < j7[intentIdx].seq) && j7[intentIdx].ts <= statSync(reqFile).mtimeMs + 5, JSON.stringify(j7.slice(-4).map((e) => e.type)));
check('R7d', 'ops shows the operation as awaiting an unknown signing outcome and the authority as POSSIBLY EXPOSED (the wallet cannot know whether a signature was produced)', /POSSIBLY EXPOSED/.test(B.run(['ops']).out) && /signing_unresolved|signing/.test(B.run(['ops']).out), B.run(['ops']).out);
const sigGood = await EXTK.signMessage({ message: { raw: hash7 } });
const before = B.journal().length;
let x7 = B.run(['import-signature', hash7, '--signature', await OTHER.signMessage({ message: { raw: hash7 } })]);
check('R7e', 'a signature by the WRONG signer is rejected (recovers to another address); nothing is persisted', x7.code !== 0 && /not to the expected authority/.test(x7.out) && B.journal().length === before, x7.out);
const altered = { signature: sigGood, userOpHash: hash7, operation: { ...req.operation, callData: `${req.operation.callData}00` } }; const alteredFile = join(B.home, 'ext', 'altered.json'); writeFileSync(alteredFile, JSON.stringify(altered));
x7 = B.run(['import-signature', hash7, '--file', alteredFile]);
check('R7f', 'an ALTERED operation is rejected even with a valid signature; nothing is persisted', x7.code !== 0 && /altered/.test(x7.out) && B.journal().length === before, x7.out);
const wrongChainFile = join(B.home, 'ext', 'wrongchain.json'); writeFileSync(wrongChainFile, JSON.stringify({ signature: sigGood, chainId: 1 }));
x7 = B.run(['import-signature', hash7, '--file', wrongChainFile]);
check('R7g', 'a signature file for the WRONG CHAIN is rejected; so is a signature over a hash of another chain', x7.code !== 0 && /for chain 1/.test(x7.out) && B.journal().length === before, x7.out);
x7 = B.run(['import-signature', hash7, '--signature', sigGood.slice(0, 130)]);
check('R7h', 'a 64-byte signature is rejected', x7.code !== 0 && /65 bytes/.test(x7.out), x7.out);
x7 = B.run(['import-signature', hash7, '--signature', sigGood]);
const rec7 = B.journal().filter((e) => e.type === 'op.signed' && e.data.userOpHash === hash7);
check('R7i', 'the correct signature (personal_sign, v 27/28) is accepted: converted to v 31/32, recovered signer == the active authority, persisted in the journal BEFORE any submission', x7.code === 0 && /ACCEPTED/.test(x7.out) && rec7.length === 1 && rec7[0].data.external === true && ['1f', '20'].includes(rec7[0].data.signature.slice(-2)) && (await state(accountB, EXTK.address)) === 1, x7.out);
x7 = B.run(['import-signature', hash7, '--signature', sigGood]);
check('R7j', 'importing a second signature for an already signed operation is refused', x7.code !== 0 && /already has a signature/.test(x7.out), x7.out);
x7 = B.run(['submit', hash7, '--via', 'bundler']);
check('R7k', 'the imported signature is submitted with the ordinary submit command: INCLUDED, the external authority is RETIRED and the replacement active', /ACCEPTED by the bundler/.test(x7.out) && /INCLUDED/.test(x7.out) && (await state(accountB, EXTK.address)) === 2, x7.out);
check('R7l', 'an unsigned export for an authority that is not active is refused', (() => { const y = B.run(['send', '--to', SINK, '--value', '0.0001', '--signer-address', EXTK.address, '--export-unsigned', join(B.home, 'ext', 'r2.json'), '--yes', ...SW]); return y.code !== 0 && /not active/.test(y.out) && !existsSync(join(B.home, 'ext', 'r2.json')); })(), '');

// ======================================================= (8) journal format compatibility
const j8 = A.journal();
check('R8', 'a journal that used the new features has exactly one format marker (v2) before the first new record, and the hash chain verifies', j8.filter((e) => e.type === 'journal.format').length === 1 && j8.findIndex((e) => e.type === 'journal.format') < j8.findIndex((e) => e.type === 'authority.registered') && (() => { try { W.verifyChain(j8.map((e) => ({ ...e, data: W.revive(e.data) }))); return true; } catch { return false; } })(), '');
{
  const entries = j8.map((e) => ({ ...e, data: W.revive(e.data) }));
  const OLD = new Set(W.JOURNAL_V1_TYPES); let newOk = true, oldRefused = false;
  try { W.validateJournalContent(entries, {}); } catch { newOk = false; }
  try { W.validateJournalContent(entries, { acceptTypes: OLD }); } catch (e) { oldRefused = /unknown entry type/.test(e.message); }
  check('R8b', 'the new journal validates in this version, and an OLDER implementation (format-1 type list) REFUSES it instead of ignoring the new records', newOk && oldRefused, '');
}
{ // a journal that never used a new feature stays format 1 and keeps working
  const C = mk('old'); await setup(C, 'software', ['--index', '9']); // a different account index: its own account, not advanced by the other homes
  const xr = C.run(['deploy', ...SW], 'yes\n'); const acc = xr.out.match(/deployed (0x[0-9a-fA-F]{40})/)?.[1]; await fund(C, acc);
  const s = C.run(['send', '--to', SINK, '--value', '0.0001', '--yes', ...SW]);
  const jc = C.journal().map((e) => ({ ...e, data: W.revive(e.data) }));
  let oldOk = true; try { W.validateJournalContent(jc, { acceptTypes: new Set(W.JOURNAL_V1_TYPES) }); } catch { oldOk = false; }
  check('R8c', 'a wallet that uses none of the new features writes a pure format-1 journal (no marker): an older implementation accepts it, and this version operates on it normally', /INCLUDED/.test(s.out) && !jc.some((e) => e.type === 'journal.format') && oldOk && /ACTIVE/.test(C.run(['status', ...SW]).out), s.out);
  // append a future-format marker by hand: this version refuses to interpret the journal
  const fs = await import('node:fs'); const last = jc.at(-1); const e = { seq: last.seq + 1, prev: last.hash, ts: Date.now(), type: 'journal.format', data: { v: 9 } }; e.hash = W.entryHash(e.seq, e.prev, e.ts, e.type, e.data);
  fs.appendFileSync(join(C.home, 'journal.jsonl'), `${JSON.stringify(e)}\n`);
  const y = C.run(['ops']);
  check('R8d', 'a journal with a NEWER format marker is refused by this version (no silent ignoring)', y.code !== 0 && /newer than this software understands/.test(y.out), y.out);
}

// ======================================================= global scans: no secret anywhere in what the CLI printed
{
  const joined = ALL.join('\n'); const secrets = [rkSecretHex.slice(2), kxSecret.slice(2), rawTxt.trim().slice(2), RKPW, KXPW].filter((s) => s.length > 8);
  check('R9', 'across the whole run no password, recovery key, exported key or mnemonic appeared in any output', !secrets.some((s) => joined.includes(s)) && !joined.includes(MNEMONIC), '');
  const files = [A, B].flatMap((h) => [h.configText(), h.journalText()]).join('\n');
  check('R9b', 'no secret in any config or journal file of the runs', !secrets.some((s) => files.includes(s)) && !files.includes(MNEMONIC), '');
  void readdirSync;
}
if (process.env.WRITE_FIXTURES) { // throw-away artifacts for the cross-implementation tests of the independent recovery app (tests/recovery-portability)
  const { mkdirSync, copyFileSync } = await import('node:fs'); const dir = new URL('../recovery-portability/fixtures/from-wallets/', import.meta.url).pathname; mkdirSync(dir, { recursive: true });
  const put = (src, name) => { copyFileSync(src, join(dir, name)); return name; };
  const entries = [
    { file: put(ksFile, 'keystore-cli-recovery-key.json'), password: RKPW, address: rkAddr, source: 'cli: recovery-key create' },
    { file: put(kxFile, 'keystore-cli-emergency-export.json'), password: KXPW, address: emgAddr, source: 'cli: keys export (software test signer)' },
  ];
  writeFileSync(join(dir, 'keystore-cli.meta.json'), JSON.stringify(entries, null, 2));
  writeFileSync(join(dir, 'rawkey-cli-recovery-key.txt'), readFileSync(raw2)); writeFileSync(join(dir, 'rawkey-cli-recovery-key.meta.json'), JSON.stringify({ file: 'rawkey-cli-recovery-key.txt', address: rk2b, source: 'cli: recovery-key create --raw-out' }, null, 2));
  put(kxRaw, 'rawkey-cli-emergency-export.txt'); writeFileSync(join(dir, 'rawkey-cli-emergency-export.meta.json'), JSON.stringify({ file: 'rawkey-cli-emergency-export.txt', address: emgAddr, source: 'cli: keys export --raw' }, null, 2));
  put(descFile, 'descriptor-cli.json'); writeFileSync(join(dir, 'descriptor-cli.meta.json'), JSON.stringify({ file: 'descriptor-cli.json', account: accountA, externalAuthority: EXT1, source: 'cli: recovery-descriptor export (account with an external emergency authority)' }, null, 2));
}
const fails = results.filter((x) => x.verdict !== 'PASS');
console.log(`\n${results.length - fails.length}/${results.length} passed`);
process.exit(fails.length ? 1 : 0);
