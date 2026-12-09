#!/usr/bin/env node
// bunker-recover end to end WITHOUT any wallet database or journal: only the seed (software TEST seed here), the factory and the chain.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256, toBytes, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import * as L from '../bundler/e2e/lib.mjs';
import { ENTRYPOINT_V09, accountSaltPreimage, Role } from '@bunker/core';
import * as W from '@bunker/wallet';
import * as WN from '@bunker/wallet/node';

const results = [];
const check = (id, title, ok, extra) => { results.push({ id, title, verdict: ok ? 'PASS' : 'FAIL' }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${title}`); if (!ok && extra) console.log(String(extra).slice(-3500)); };
const MAIN = new URL('../../packages/recovery/dist/src/main.js', import.meta.url).pathname;
const eoaKey = generatePrivateKey();
const env = { ...process.env, BUNKER_TEST_MNEMONIC: 'test test test test test test test test test test test junk', RECOVERY_EOA_KEY: eoaKey };
const state = mkdtempSync(join(tmpdir(), 'bunker-recovery-e2e-'));
const run = (args, input = '') => { const r = spawnSync('bash', ['-c', 'exec node "$0" "$@" 2>&1', MAIN, ...args], { env, input, encoding: 'utf8', timeout: 200_000, cwd: state }); return r.stdout; }; // one pipe: line order is what the user sees

const impl = await L.deploy(L.art(...L.IMPL_ARTIFACT), [ENTRYPOINT_V09]);
const factory = await L.deploy(L.art('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [impl]);
const signer = new W.SoftwareSeedSigner(env.BUNKER_TEST_MNEMONIC);
const kid = (role, key) => ({ family: 0, chainId: L.CHAIN_ID, index: 0, role, key });
const rot0 = await signer.getAddress(kid(Role.rotating, 0)), emg0 = await signer.getAddress(kid(Role.emergency, 0));
const salt = keccak256(toBytes(accountSaltPreimage(0, 0)));
const account = await L.pub.readContract({ address: factory, abi: L.factoryAbi, functionName: 'getAddress', args: [[rot0, emg0], salt] });
await L.pub.waitForTransactionReceipt({ hash: await L.wallet.writeContract({ address: factory, abi: L.factoryAbi, functionName: 'createAccount', args: [[rot0, emg0], salt] }) });
await L.pub.waitForTransactionReceipt({ hash: await L.wallet.writeContract({ address: L.ENTRY_POINT, abi: L.epAbi, functionName: 'depositTo', args: [account], value: 10n ** 18n }) });
await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: privateKeyToAccount(eoaKey).address, value: parseEther('0.5') }) });
const common = ['--rpc', L.GETH, '--chain-id', String(L.CHAIN_ID), '--factory', factory, '--family', '0', '--index', '0', '--schedule', 'prague', '--signer', 'software', '--insecure-software-seed', '--finality-depth', '1'];

let out = run(['scan', ...common]);
check('R1', 'scan rebuilds the account address from seed + factory + the salt convention alone (no database) and lists the active keys', out.includes(`account ${account}`) && out.includes('deployed') && /ACTIVE/.test(out) && /possibly exposed/.test(out), out);
out = run(['retire', ...common, '--eoa-key-env', 'RECOVERY_EOA_KEY', '--retire', rot0, '--state-dir', join(state, 'st')], 'yes\n');
check('R2', 'retire: dedicated operation signed by the emergency key, replacement from a fresh index with a gap, submitted directly, included', /REPLACEMENT KEY/.test(out) && /SECURITY: retireKeys/.test(out) && /m\/44'\/60'\/0'\/9999'\/1337'\/0'\/0'\/2'/.test(out) && /handleOps sent/.test(out) && /application execution SUCCEEDED/.test(out) && /Fee policy: priority fee 1 gwei/.test(out) && /LIMITS: without the original journal/.test(out), out);
check('R2b', 'the device is released right after the signature is persisted and BEFORE the direct submission and the watch (a Trezor would be back in Strict before any network activity)', out.indexOf('persisted in') > 0 && out.indexOf('[device summary') > out.indexOf('persisted in') && out.indexOf('[device summary') < out.indexOf('handleOps sent:'), out);
check('R3', 'retirement is confirmed by authoritative keys() reads, observed and finalized (depth heuristic, labelled) reported separately', /authenticating emergency key/.test(out) && /replacement emergency key \(must be ACTIVE\)/.test(out) && /requested target \(must be RETIRED\)/.test(out) && (out.match(/✔ as expected/g) ?? []).length === 3 && /SAME block/.test(out) && /every expectation holds at the chain tip/.test(out) && /HEURISTIC/.test(out) && /known bunker implementation/.test(out), out);
out = run(['verify', ...common.filter((x, i, a) => !['--signer', '--insecure-software-seed', '--family', '--index'].includes(x) && !['--signer', '--family', '--index'].includes(a[i - 1])), '--account', account, '--addresses', `${rot0},${emg0}`]);
check('R4', 'verify (no device, no wallet): the compromised key is retired, the emergency key that signed is retired too (rotated), states read from the chain', (out.match(/✔ as expected/g) ?? []).length === 2 && /every expectation holds at the chain tip/.test(out), out);
out = run(['retire', ...common, '--eoa-key-env', 'RECOVERY_EOA_KEY', '--retire', emg0, '--state-dir', join(state, 'st2')], 'yes\n');
check('R5', 'a second recovery with a fresh state directory (no journal): the emergency key rotated in R2 is found by the scan; retiring an already retired key (2 -> 2) is idempotent; the next replacement comes from a higher fresh index', /SECURITY: retireKeys/.test(out) && /m\/44'\/60'\/0'\/9999'\/1337'\/0'\/0'\/4'/.test(out) && /application execution SUCCEEDED/.test(out), out);

// ---- R6/R7: fewer device derivations. Hints and the cache are UNTRUSTED; the signing and replacement keys are always derived live --------
import { readFileSync, writeFileSync as wf } from 'node:fs';
const derivs = (o) => Number(o.match(/device derivations: (\d+)/)?.[1] ?? NaN);
const cacheFile = join(state, 'scan-cache.json');
const fullScan = run(['scan', ...common, '--scan-cache', cacheFile]);
const nFull = derivs(fullScan);
const cacheTxt = readFileSync(cacheFile, 'utf8');
check('R6a', 'the full scan writes an address-only cache (no secrets) and reports its derivation count', nFull >= 8 && /"paths"/.test(cacheTxt) && !/mnemonic|private|test test/i.test(cacheTxt) && /UNTRUSTED/.test(cacheTxt), fullScan + cacheTxt.slice(0, 400));
const common2 = common.filter((x, i, a) => !['--family', '--index'].includes(x) && !['--family', '--index'].includes(a[i - 1]));
const activeEmg = fullScan.match(/m\/44'\/60'\/0'\/9999'\/1337'\/0'\/0'\/(\d+)'  0x[0-9a-fA-F]{40}  ACTIVE/)?.[1];
out = run(['retire', ...common2, '--family', '0', '--index', '0', '--account', account, '--hint-emergency', activeEmg, '--next-emergency-key', String(Number(activeEmg) + 3), '--scan-cache', cacheFile, '--eoa-key-env', 'RECOVERY_EOA_KEY', '--retire', rot0, '--state-dir', join(state, 'st3')], 'yes\n');
const nHint = derivs(out);
check('R6b', `targeted retire (--account, hint, explicit next index, cache): ${nHint} device derivation(s) instead of ${nFull} for the full scan; says it is NOT exhaustive; everything still re-checked and verified`, nHint <= 3 && nHint < nFull && /TARGETED scan from your hints/.test(out) && /NOT an exhaustive discovery/.test(out) && /Account given explicitly/.test(out) && /application execution SUCCEEDED/.test(out) && (out.match(/✔ as expected/g) ?? []).length === 3, `${nFull} vs ${nHint}\n${out}`);
out = run(['retire', ...common2, '--family', '0', '--index', '0', '--account', account, '--hint-emergency', String(Number(activeEmg) + 3), '--eoa-key-env', 'RECOVERY_EOA_KEY', '--retire', rot0, '--state-dir', join(state, 'st4')], 'yes\n');
check('R6c', 'with hints the replacement index must be explicit: the tool refuses to guess which indices are unused (nothing signed)', /--next-emergency-key/.test(out) && !/signed: 0x/.test(out), out);
{ const j = JSON.parse(cacheTxt); for (const k of Object.keys(j.paths)) if (/\/0'\/\d+'$/.test(k) && k.includes("/0'/")) j.paths[k] = '0x00000000000000000000000000000000000000dd'; wf(cacheFile, JSON.stringify(j)); }
out = run(['retire', ...common2, '--family', '0', '--index', '0', '--account', account, '--hint-emergency', String(Number(activeEmg) + 3), '--next-emergency-key', '12', '--scan-cache', cacheFile, '--no-cache-write', '--eoa-key-env', 'RECOVERY_EOA_KEY', '--retire', rot0, '--state-dir', join(state, 'st5')], 'yes\n');
check('R7', 'a WRONG cache is untrusted: the on-chain state of the bogus address shows no active emergency key, so the tool refuses before anything is signed', !/signed: 0x/.test(out) && /no active emergency key/.test(out), out);

out = run(['retire', ...common2, '--family', '0', '--index', '0', '--account', account, '--hint-emergency', '0', '--next-emergency-key', '12', '--retire-active-others', '--eoa-key-env', 'RECOVERY_EOA_KEY', '--state-dir', join(state, 'st7')], 'yes\n');
check('R9', '--retire-active-others after a TARGETED (hinted) scan is refused before anything is derived or signed, unless acknowledged', /would retire only the keys the TARGETED scan examined/.test(out) && /Nothing was derived or signed/.test(out) && !/signed: 0x/.test(out) && !/device derivations/.test(out), out);
// ---- R8: the requested retirement FAILS in execution while the emergency key still rotates: reported precisely --------------------------------
{
  const idx1 = (role, key) => ({ family: 0, chainId: L.CHAIN_ID, index: 1, role, key });
  const r1 = await signer.getAddress(idx1(Role.rotating, 0)), e1 = await signer.getAddress(idx1(Role.emergency, 0));
  const salt1 = keccak256(toBytes(accountSaltPreimage(0, 1)));
  const acc1 = await L.pub.readContract({ address: factory, abi: L.factoryAbi, functionName: 'getAddress', args: [[r1, e1], salt1] });
  await L.pub.waitForTransactionReceipt({ hash: await L.wallet.writeContract({ address: factory, abi: L.factoryAbi, functionName: 'createAccount', args: [[r1, e1], salt1] }) });
  await L.pub.waitForTransactionReceipt({ hash: await L.wallet.writeContract({ address: L.ENTRY_POINT, abi: L.epAbi, functionName: 'depositTo', args: [acc1], value: 10n ** 18n }) });
  out = run(['retire', ...common.filter((x, i, a) => x !== '--index' && a[i - 1] !== '--index'), '--index', '1', '--eoa-key-env', 'RECOVERY_EOA_KEY', '--retire', r1, '--call-gas', '4000', '--state-dir', join(state, 'st6')], 'yes\n');
  check('R8', 'execution fails (call gas too small) but validation succeeded: reported precisely as REVERTED with the emergency key ROTATED, the authenticating key retired and the replacement active, the target NOT retired', /THE APPLICATION CALL REVERTS IN SIMULATION/.test(out) && /application execution REVERTED/.test(out) && /was ROTATED/.test(out) && /authenticating emergency key[^\n]*\n\s+tip: RETIRED ✔ as expected/.test(out) && /replacement emergency key[^\n]*\n\s+tip: ACTIVE ✔ as expected/.test(out) && /requested target[^\n]*\n\s+tip: ACTIVE ✘ NOT as expected/.test(out) && /AT LEAST ONE EXPECTATION DOES NOT HOLD/.test(out), out);
}
const failed = results.filter((x) => x.verdict === 'FAIL').length;
mkdirSync(new URL('./reports', import.meta.url), { recursive: true });
writeFileSync(new URL(`./reports/recovery-e2e-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ when: new Date().toISOString(), impl, factory, account, results }, null, 2));
console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
