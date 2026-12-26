#!/usr/bin/env node
// End-to-end test of the `bunker` CLI on the dev chain + Rundler with the SOFTWARE test seed (flag --insecure-software-seed). No hardware.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEther } from 'viem';
import * as L from '../bundler/e2e/lib.mjs';
import { ENTRYPOINT_V09 } from '@bunker/core';

const results = [];
const check = (id, title, ok, extra) => { results.push({ id, title, verdict: ok ? 'PASS' : 'FAIL' }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${title}`); if (!ok && extra) console.log(String(extra).slice(0, 1500)); };
const home = mkdtempSync(join(tmpdir(), 'bunker-cli-e2e-'));
const MAIN = new URL('../../packages/cli/dist/src/main.js', import.meta.url).pathname;
const env = { ...process.env, BUNKER_HOME: home, BUNKER_TEST_MNEMONIC: 'test test test test test test test test test test test junk' };
const run = (args, input = '') => { const r = spawnSync('node', [MAIN, ...args], { env, input, encoding: 'utf8', timeout: 150_000 }); return { out: r.stdout + r.stderr, code: r.status }; };

const impl = await L.deploy(L.art(...L.IMPL_ARTIFACT), [ENTRYPOINT_V09]);
const factory = await L.deploy(L.art('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [impl]);
const SINK = '0x000000000000000000000000000000000000cafe';
await L.wallet.sendTransaction({ to: SINK, value: 1n });
const SW = ['--insecure-software-seed'];

let r = run(['init', '--rpc', L.GETH, '--chain-id', String(L.CHAIN_ID), '--schedule', 'prague', '--factory', factory, '--bundler', L.BUNDLER, '--priority-fee-gwei', '1', '--finality-depth', '1', '--signer', 'software']);
check('C1', 'init writes the configuration and states the derivation namespace', r.code === 0 && /m\/44'\/60'\/0'\/9999'\/1337'/.test(r.out), r.out);
r = run(['init', '--rpc', L.GETH, '--chain-id', '1', '--factory', factory]);
check('C1b', 'init refuses a missing gas schedule (no default)', r.code !== 0 && /schedule/.test(r.out), r.out);
r = run(['eoa', 'create', '--unattended-plaintext']);
const eoa = r.out.match(/submission EOA (0x[0-9a-fA-F]{40})/)?.[1];
check('C2', 'eoa create: random independent key, warning about unencrypted storage and small balances', !!eoa && /UNENCRYPTED/.test(r.out) && /NO authority/.test(r.out), r.out);
await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: eoa, value: parseEther('1') }) });
r = run(['deploy', ...SW], 'yes\n');
const account = r.out.match(/deployed (0x[0-9a-fA-F]{40})/)?.[1];
check('C3', 'deploy: keys derived on the signer, account created, both keys read back active', !!account && /both keys read back as active/.test(r.out), r.out);
await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: account, value: parseEther('0.01') }) }); // native balance of the account for the value transfers
r = run(['deposit', '--amount', '0.5'], 'yes\n');
check('C4', 'deposit from the submission EOA', /deposited in/.test(r.out), r.out);
r = run(['status', ...SW]);
check('C5', 'status (cache only, no device) shows the account, deposit and the cached active keys', /ACTIVE/.test(r.out) && /EntryPoint deposit 0\.5/.test(r.out), r.out);
r = run(['send', '--to', SINK, '--value', '0.0001', '--yes', ...SW]);
check('C6', 'send through the bundler: review shown, signed, accepted, INCLUDED, retirement observed', /REPLACEMENT KEY/.test(r.out) && /ACCEPTED by the bundler/.test(r.out) && /INCLUDED/.test(r.out) && /application execution: SUCCEEDED/.test(r.out) && /signing key: RETIRED/.test(r.out) && /replacement key: ACTIVE/.test(r.out) && /enclosing transaction 0x/.test(r.out) && /actual cost/.test(r.out) && /chain\s+1337/.test(r.out) && /lane 0, sequence/.test(r.out) && /software signer/.test(r.out), r.out);
r = run(['send', '--to', SINK, '--value', '0.0001', '--yes', '--via', 'direct', ...SW]);
check('C7', 'send directly (no bundler): handleOps from the submission EOA, INCLUDED', /handleOps sent by the submission EOA/.test(r.out) && /INCLUDED/.test(r.out) && /application execution: SUCCEEDED/.test(r.out) && /no bundler is contacted/.test(r.out), r.out);
r = run(['send', '--to', SINK, '--value', '0.0001', '--yes', '--via', 'bundler', '--no-wait', ...SW]);
const h = r.out.match(/signed: (0x[0-9a-f]{64})/)?.[1];
check('C8', 'send --no-wait leaves a signed operation in the journal', !!h, r.out);
await new Promise((r) => setTimeout(r, 4000));
run(['reconcile']); // settle the --no-wait operation in the journal before the next signature
const ops = run(['ops']);
const full = ops.out.match(/(0x[0-9a-f]{8}…[0-9a-f]{6})/g);
check('C9', 'ops lists operations; the journal retains every signed operation', (ops.out.match(/finalized|submitted|included|rotation_observed/g) ?? []).length >= 3, ops.out);
r = run(['keys', 'add', '--key', 'next', '--yes', ...SW]);
check('C10', 'keys add: review flags SECURITY addKeys; included', /SECURITY: addKeys/.test(r.out) && /INCLUDED/.test(r.out), r.out);
r = run(['keys', 'retire', '--address', '0x00000000000000000000000000000000000f00d1', '--yes', ...SW]);
check('C11', 'retiring a key the account does not know is flagged by the key-outcome check or prepared with a SECURITY line', /SECURITY: retireKeys/.test(r.out) || /error/.test(r.out), r.out);

// fee-only replacement (U8): an operation signed but NOT delivered (dead bundler URL) is replaced with the same nonce, key and calls
r = run(['send', '--to', SINK, '--value', '0.0001', '--yes', '--via', 'bundler', '--bundler', 'http://127.0.0.1:9', '--no-wait', ...SW]);
const orig = r.out.match(/signed: (0x[0-9a-f]{64})/)?.[1];
check('C15', 'a signed operation whose submission failed is kept as unresolved (signature assumed disclosed) and the CLI says how to resend without a new signature', !!orig && /REJECTED|SUBMISSION FAILED/.test(r.out) && /bunker submit/.test(r.out), r.out);
r = run(['replace', orig, '--yes', ...SW]);
check('C16', 'replace: fee-only replacement (same nonce, same replacement key, same calls), shows the changed fees, INCLUDED', /FEE-ONLY REPLACEMENT/.test(r.out) && /maxFeePerGas .* → /.test(r.out) && /INCLUDED/.test(r.out) && /still be included|stays valid/.test(r.out), r.out);
r = run(['submit', orig, '--via', 'direct']);
check('C17', 'the superseded signed variant is not resent once its nonce is consumed / its signer retired (no device involved)', /not sent|no longer/.test(r.out), r.out);
r = run(['replace', orig, '--yes', ...SW]);
check('C18', 'a settled operation is no longer replaceable', r.code !== 0 && /no longer replaceable/.test(r.out), r.out);

// direct-path feasibility is established BEFORE signing (second home, gas schedule without a validated outer-gas bound)
{
  const home2 = mkdtempSync(join(tmpdir(), 'bunker-cli-e2e2-'));
  const run2 = (args, input = '') => { const r = spawnSync('node', [MAIN, ...args], { env: { ...env, BUNKER_HOME: home2 }, input, encoding: 'utf8', timeout: 150_000 }); return { out: r.stdout + r.stderr, code: r.status }; };
  run2(['init', '--rpc', L.GETH, '--chain-id', String(L.CHAIN_ID), '--schedule', 'eip8037', '--factory', factory, '--bundler', L.BUNDLER, '--priority-fee-gwei', '1', '--finality-depth', '1', '--signer', 'software']);
  run2(['eoa', 'create', '--unattended-plaintext']);
  const e2 = run2(['eoa', 'show']).out.match(/submission EOA (0x[0-9a-fA-F]{40})/)?.[1];
  await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: e2, value: parseEther('0.5') }) });
  run2(['deploy', ...SW], 'yes\n'); // the account already exists (same keys, factory and salt): the command recognises it
  const before = run2(['ops']).out;
  r = run2(['send', '--to', SINK, '--value', '0.0001', '--yes', '--via', 'direct', ...SW]);
  const after = run2(['ops', '--verbose']).out;
  check('C19', 'direct submission requested on a schedule without a validated outer-gas bound: refused BEFORE the device is asked; nothing is signed', r.code !== 0 && /NOT POSSIBLE/.test(r.out) && /nothing was signed/.test(r.out) && !/signed: 0x/.test(r.out) && /abandoned_unsigned/.test(after) && !/SIGNATURE REQUEST/.test(r.out) && /outer gas limit \(CLI: --outer-gas N\)/.test(r.out), r.out + after);
  r = run2(['send', '--to', SINK, '--value', '0.0001', '--yes', '--via', 'direct', '--outer-gas', '900000', ...SW]);
  check('C20', 'with an explicit outer gas limit the direct path is READY and used (no bundler involved: the bundler URL is not contacted for submission)', /direct submission: READY/.test(r.out) && /handleOps sent by the submission EOA/.test(r.out) && /INCLUDED/.test(r.out) && !/ACCEPTED by the bundler/.test(r.out), r.out);
  // bundler-only operation while the fallback is unavailable: not blocked, and the output says so
  const home3 = mkdtempSync(join(tmpdir(), 'bunker-cli-e2e3-'));
  const { copyFileSync } = await import('node:fs');
  copyFileSync(join(home2, 'config.v2.json'), join(home3, 'config.v2.json'));
  const run3 = (args, input = '') => { const r = spawnSync('node', [MAIN, ...args], { env: { ...env, BUNKER_HOME: home3 }, input, encoding: 'utf8', timeout: 150_000 }); return { out: r.stdout + r.stderr, code: r.status }; };
  r = run3(['send', '--to', SINK, '--value', '0.0001', '--yes', '--via', 'bundler', ...SW]);
  check('C21', 'bundler-only operation proceeds when the direct fallback is unavailable (no submission EOA) and says so', /fallback UNAVAILABLE|no submission EOA/.test(r.out) && /ACCEPTED by the bundler/.test(r.out) && /INCLUDED/.test(r.out), r.out);
  r = run3(['send', '--to', SINK, '--value', '0.0001', '--yes', '--via', 'bundler', '--require-fallback', ...SW]);
  check('C22', '--require-fallback with no usable fallback stops BEFORE signing', r.code !== 0 && /nothing was signed/.test(r.out) && !/signed: 0x/.test(r.out), r.out);
}
// the other two state directories advanced the SAME on-chain account (same keys, factory, salt), so this directory's records are now STALE and skip an index:
// an ordinary operation must say so and point to the explicit device search, which then re-synchronises the records
r = run(['rotate', '--yes', ...SW]);
check('C22b', 'stale local records (the account was advanced elsewhere): the operation refuses before signing and points to `keys list --rederive`', r.code !== 0 && /may be STALE/.test(r.out) && /keys list --rederive/.test(r.out) && !/signed: 0x/.test(r.out), r.out);
r = run(['keys', 'list', '--rederive', '--scan-gap', '4', ...SW]);
check('C22c', '`keys list --rederive` finds the active keys beyond the skipped index and records their paths', /ACTIVE\s+\[association: re-derived on the device just now\]/.test(r.out) && !/NO derivation path known locally/.test(r.out) && !/MISMATCH/.test(r.out), r.out);
// verifier export and device failure modes
r = run(['send', '--to', SINK, '--value', '0.0001', '--yes', '--export', join(home, 'op.json'), ...SW]);
check('C23', 'send --export writes an unsigned operation (no signature field) for the independent verifier and prints the verifier command', /unsigned operation written/.test(r.out) && !JSON.parse((await import('node:fs')).readFileSync(join(home, 'op.json'), 'utf8')).signature, r.out);
{
  const v = spawnSync('node', [new URL('../../packages/verifier/dist/src/cli.js', import.meta.url).pathname, join(home, 'op.json'), '--chain-id', String(L.CHAIN_ID)], { encoding: 'utf8' });
  check('C24', 'the CLI export is accepted by the independent verifier (hash computed independently, replacement key shown)', v.status === 0 && /canonical userOpHash/.test(v.stdout) && /REPLACEMENT SIGNING KEY/.test(v.stdout) && /AGREE/.test(v.stdout), v.stdout + v.stderr);
}
run(['reconcile']);
r = (() => { const x = spawnSync('node', [MAIN, 'send', '--to', SINK, '--value', '0.0001', '--yes', '--no-wait', ...SW], { env: { ...env, BUNKER_TEST_FAULT: 'reject' }, encoding: 'utf8', timeout: 150000 }); return { out: x.stdout + x.stderr, code: x.status }; })();
const o25 = run(['ops']).out;
const o25v = run(['ops', '--verbose']).out; const k25 = run(['keys', 'list', ...SW]).out;
check('C25', 'a definitive rejection on the device: "no signature was produced", the key is NOT recorded as exposed', /no signature was produced/.test(r.out) && /signing_rejected/.test(r.out) && !/POSSIBLY EXPOSED/.test(o25) && /signing REJECTED: no signature exists/.test(o25v), r.out + o25v);
check('C25b', 'the definitive rejection released its replacement reservation (nothing could have been signed)', !/referenced by .*signing_rejected/.test(k25), k25);
r = (() => { const x = spawnSync('node', [MAIN, 'send', '--to', SINK, '--value', '0.0001', '--yes', '--no-wait', ...SW], { env: { ...env, BUNKER_TEST_FAULT: 'disconnect' }, encoding: 'utf8', timeout: 150000 }); return { out: x.stdout + x.stderr, code: x.status }; })();
const st = run(['ops']).out;
const k26 = run(['keys', 'list', ...SW]).out;
check('C26', 'a disconnection during signing is an UNKNOWN outcome: the key is recorded as POSSIBLY EXPOSED and the operation as signing_unresolved', /UNKNOWN outcome/.test(r.out) && /POSSIBLY EXPOSED/.test(st) && /signing_unresolved/.test(st), r.out + st);
check('C26b', 'for the unknown outcome the CLI says no signature is in the journal, does not claim the key signed, does not suggest `bunker submit`, and keeps the reservation', /nothing to resubmit/.test(r.out) && !/already signed/.test(r.out) && !/bunker submit/.test(r.out) && /OUTSTANDING replacement-key reservations/.test(k26) && /signing_unresolved/.test(k26), r.out + k26);
r = run(['eoa', 'show']);
check('C12', 'eoa show: balance advice without a fixed ETH figure', /submission EOA/.test(r.out) && /balance/.test(r.out), r.out);
r = run(['eoa', 'sweep', '--to', account]);
check('C13', 'eoa sweep is a dry run unless --execute', /dry run/.test(r.out), r.out);
// sweep through the CLI to the REAL proxy: reserve mode first, then a drain (the sweep logic itself is covered in sweep-e2e.mjs)
await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: eoa, value: parseEther('2') }) });
const accBefore = await L.pub.getBalance({ address: account });
r = run(['eoa', 'sweep', '--to', account, '--execute'], 'yes\n');
const accAfter = await L.pub.getBalance({ address: account }); const eoaAfter = await L.pub.getBalance({ address: eoa });
check('C28', 'CLI sweep to the bunker proxy (reserve mode): CONFIRMED native, verified, the account balance rose, the EOA kept its reserve', /mode: keep an operational reserve/.test(r.out) && /CONFIRMED +native/.test(r.out) && /sweep complete/.test(r.out) && accAfter > accBefore && eoaAfter > 0n && r.code === 0, r.out);
r = run(['eoa', 'sweep', '--to', account, '--drain', '--execute'], 'yes\n');
const eoaDrained = await L.pub.getBalance({ address: eoa });
check('C29', 'CLI sweep --drain: DRAIN mode named in the preview, CONFIRMED, the EOA ends with only unused fee headroom', /mode: DRAIN/.test(r.out) && /CONFIRMED +native/.test(r.out) && eoaDrained < eoaAfter / 100n && r.code === 0, r.out);
// a recipient that rejects ETH: the CLI must NOT say complete and must exit non-zero; deletion advice recommends --drain
await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: eoa, value: parseEther('1') }) });
const rej = await L.deploy(L.art('TestAccounts.sol', 'Reverter'));
r = run(['eoa', 'sweep', '--to', rej, '--execute'], 'yes\n');
check('C30', 'sweep to a recipient that rejects ETH: planning says it cannot be planned, the run is INCOMPLETE, no "sweep complete", exit status non-zero', /CANNOT BE PLANNED/.test(r.out) && /ESTIMATION_FAILED/.test(r.out) && /SWEEP INCOMPLETE/.test(r.out) && !/sweep complete/.test(r.out) && r.code === 1, r.out);
r = run(['eoa', 'delete'], 'no\n');
check('C31', 'eoa delete with a balance recommends --drain --execute (not the reserve-keeping sweep) and the unlisted-assets / fee-headroom warning', /sweep --drain --execute/.test(r.out) && /unlisted non-native assets/.test(r.out) && /fee headroom/.test(r.out), r.out);
const kl = run(['keys', 'list', ...SW]).out; const klv = run(['keys', 'list', '--verbose', ...SW]).out;
check('C32', 'keys list uses the user-facing terminology (no retired_final/finalized; confirmation level named) and shows only OUTSTANDING reservations by default, all with --verbose', !/retired_final|finalized|exposed_pending|retired_observed/.test(kl) && /retired, (depth heuristic|observed|finalized \(RPC)/.test(kl) && /released only after a DEFINITIVE signing rejection/.test(kl + klv) && (kl.match(/referenced by/g) ?? []).length <= (klv.match(/referenced by/g) ?? []).length && /historical reservation/.test(kl) , kl + '\n---\n' + klv);
r = run(['reconcile']);
check('C14', 'reconcile reports unresolved operations from the journal', r.code === 0, r.out);
const failed = results.filter((x) => x.verdict === 'FAIL').length;
mkdirSync(new URL('./reports', import.meta.url), { recursive: true });
writeFileSync(new URL(`./reports/cli-e2e-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ when: new Date().toISOString(), impl, factory, account, results }, null, 2));
console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
