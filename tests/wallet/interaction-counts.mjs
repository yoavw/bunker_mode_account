#!/usr/bin/env node
// Measures the hardware interactions of the main commands as the CLI itself counts them ("[device summary for this command: N address derivation(s),
// M signature request(s)]"), with the software test signer on the dev chain + Rundler. Usage:
//   node tests/wallet/interaction-counts.mjs [path/to/cli/dist/src/main.js]
// Point it at another checkout's CLI (for example a worktree of an older revision) to compare before and after on the same scenario.
// Software signer: this counts the wallet's requests to a signer, it says nothing about what a physical device then displays.
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEther } from 'viem';
import * as L from '../bundler/e2e/lib.mjs';
import { ENTRYPOINT_V09 } from '@bunker/core';

const MAIN = process.argv[2] ?? new URL('../../packages/cli/dist/src/main.js', import.meta.url).pathname;
const home = mkdtempSync(join(tmpdir(), 'bunker-counts-'));
const env = { ...process.env, BUNKER_HOME: home, BUNKER_TEST_MNEMONIC: 'test test test test test test test test test test test junk' };
const run = (args, input = '') => { const r = spawnSync('bash', ['-c', 'exec node "$0" "$@" 2>&1', MAIN, ...args], { env, input, encoding: 'utf8', timeout: 170_000 }); return r.stdout; };
const SW = ['--insecure-software-seed'];
const count = (o) => { const m = o.match(/(\d+) address derivation\(s\), (\d+) signature request\(s\)/); return m ? `${m[1]} derivation(s), ${m[2]} signature request(s)` : 'no device contact (no summary line)'; };

const impl = await L.deploy(L.art(...L.IMPL_ARTIFACT), [ENTRYPOINT_V09]);
const factory = await L.deploy(L.art('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [impl]);
run(['init', '--rpc', L.GETH, '--chain-id', String(L.CHAIN_ID), '--schedule', 'prague', '--factory', factory, '--bundler', L.BUNDLER, '--priority-fee-gwei', '1', '--finality-depth', '1', '--signer', 'software']);
const eoa = run(['eoa', 'create', '--unattended-plaintext']).match(/submission EOA (0x[0-9a-fA-F]{40})/)[1];
await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: eoa, value: parseEther('1') }) });
const rows = [];
let o = run(['deploy', ...SW], 'yes\n'); rows.push(['deploy', count(o)]);
const account = o.match(/deployed (0x[0-9a-fA-F]{40})/)[1];
await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: account, value: parseEther('0.01') }) });
run(['deposit', '--amount', '0.5'], 'yes\n');
o = run(['rotate', '--yes', ...SW]); rows.push(['rotate (first ordinary operation)', count(o)]);
o = run(['rotate', '--yes', ...SW]); rows.push(['rotate (steady state)', count(o)]);
o = run(['keys', 'add', '--key', 'next', '--yes', ...SW]); rows.push(['keys add --key next', count(o)]);
o = run(['keys', 'list', ...SW]); rows.push(['keys list', count(o)]);
o = run(['keys', 'list', '--verbose', ...SW]); rows.push(['keys list --verbose', count(o)]);
o = run(['status', ...SW]); rows.push(['status', count(o)]);
o = run(['ops']); rows.push(['ops', count(o)]);
console.log(`CLI ${MAIN}`);
for (const [c, n] of rows) console.log(`${c.padEnd(38)} ${n}`);
