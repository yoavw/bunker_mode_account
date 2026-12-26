// "Primary wallet" side of the rehearsals: the REAL `bunker` CLI (packages/cli) with the software test seed on the rehearsal dev chain. Used ONLY to set an account up and to produce the recovery artifacts a user
// would really hold. After that the wallet directory is made unavailable (`lockAway`) and the recovery phase uses nothing but account/chain/RPC + the artifact + the app.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEther, getAddress, keccak256, toHex } from 'viem';
import * as BL from '../bundler/e2e/lib.mjs';

export const MAIN = new URL('../../packages/cli/dist/src/main.js', import.meta.url).pathname;
export const MNEMONIC = 'test test test test test test test test test test test junk';
export const PHRASE = 'I control this key independently';
export const SW = ['--insecure-software-seed'];
export const OUTPUT = [];   // every byte any CLI run printed: the secret scans
export const keyless = () => getAddress(`0x${keccak256(toHex(crypto.getRandomValues(new Uint8Array(32)))).slice(26)}`);
export const keyState = async (account, a) => Number(await BL.pub.readContract({ address: account, abi: BL.accAbi, functionName: 'keys', args: [a] }));
export const fundNative = async (to, eth) => BL.pub.waitForTransactionReceipt({ hash: await BL.wallet.sendTransaction({ to, value: parseEther(eth) }) });

export function wallet(name, { mnemonic = MNEMONIC, factory, index = 0 } = {}) {
  const home = mkdtempSync(join(tmpdir(), `bunker-r4c-${name}-`));
  const env = { ...process.env, BUNKER_HOME: home, BUNKER_TEST_MNEMONIC: mnemonic };
  const run = (args, input = '', more = {}) => { const r = spawnSync('node', [MAIN, ...args], { env: { ...env, ...more }, input, encoding: 'utf8', timeout: 170_000 }); const out = r.stdout + r.stderr; OUTPUT.push(out); return { out, code: r.status }; };
  const cfgFile = () => join(home, existsSync(join(home, 'config.v2.json')) ? 'config.v2.json' : 'config.json');
  return { home, run, config: () => JSON.parse(readFileSync(cfgFile(), 'utf8')), mnemonic, factory, index,
    async init() {
      run(['init', '--rpc', BL.GETH, '--chain-id', String(BL.CHAIN_ID), '--schedule', 'prague', '--factory', factory, '--bundler', BL.BUNDLER, '--priority-fee-gwei', '1', '--finality-depth', '1', '--signer', 'software', '--index', String(index)]);
      const r = run(['eoa', 'create', '--unattended-plaintext']); const eoa = r.out.match(/submission EOA (0x[0-9a-fA-F]{40})/)?.[1];
      if (!eoa) throw new Error(`eoa create failed: ${r.out}`);
      await fundNative(eoa, '1'); return eoa;
    },
    /** deploy; `ext` = an externally supplied emergency authority (public address) */
    async deploy(ext, label = 'external') {
      const r = ext ? run(['deploy', '--emergency-address', ext, '--label', label, ...SW], `${PHRASE}\nyes\n`) : run(['deploy', ...SW], 'yes\n');
      const account = r.out.match(/deployed (0x[0-9a-fA-F]{40})/)?.[1]; if (!account) throw new Error(`deploy failed: ${r.out}`); return account;
    },
  };
}
/** the wallet's state directory becomes unavailable: moved away and made unreadable. Returns a function that proves it (the recovery phase calls it) and one that cleans up at the very end. */
export function lockAway(w) {
  const gone = `${w.home}.unavailable`; renameSync(w.home, gone); mkdirSync(w.home, { mode: 0 }); chmodSync(w.home, 0); chmodSync(gone, 0);
  const proveUnavailable = () => { for (const d of [w.home, gone]) { let readable = true; try { readdirSync(d); } catch { readable = false; } if (readable) throw new Error(`wallet directory ${d} is readable`); } return true; };
  const cleanup = () => { for (const d of [w.home, gone]) { try { chmodSync(d, 0o700); } catch { /* */ } rmSync(d, { recursive: true, force: true }); } };
  return { proveUnavailable, cleanup, gone };
}
export const mode = (p) => (statSync(p).mode & 0o777).toString(8);
export { BL, existsSync, readFileSync, writeFileSync, mkdirSync, join };
