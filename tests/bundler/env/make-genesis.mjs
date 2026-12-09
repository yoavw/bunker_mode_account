// Regenerates genesis.json from a mainnet RPC (needs network). The canonical EntryPoint v0.9.0 (0x4337...D009) and its SenderCreator, plus the
// Prague system contracts, are copied from Ethereum mainnet so that the bundler sees the REAL deployed bytes and state. The committed
// genesis.json is what the tests use; this script documents its provenance. Usage: node make-genesis.mjs [rpcUrl]
import { createPublicClient, http } from 'viem';
import { writeFileSync } from 'node:fs';
const rpc = process.argv[2] ?? 'https://ethereum-rpc.publicnode.com';
const c = createPublicClient({ transport: http(rpc) });
const EP = '0x433709009B8330FDa32311DF1C2AFA402eD8D009';
const SENDER_CREATOR = '0x0A630A99dF908a81115A3022927BE82f9299987E';
const SYSTEM = ['0x000F3df6D732807Ef1319fB7B8bB8522d0Beac02', '0x0000F90827F1C53a10cb7A02335B175320002935', '0x00000961Ef480Eb55e80D19ad83579A64c007002', '0x0000BBdDc7CE488642fb579F8B00f3a590007251'];
const alloc = { f39Fd6e51aad88F6F4ce6aB8827279cffFb92266: { balance: '0x' + (10n ** 24n).toString(16) } };
const add = async (a, nonce) => { alloc[a.slice(2)] = { balance: '0x0', nonce: '0x' + nonce.toString(16), code: await c.getCode({ address: a }) }; };
await add(EP, 2); await add(SENDER_CREATOR, 1); for (const s of SYSTEM) await add(s, 1);
const g = { config: { chainId: 1337, homesteadBlock: 0, eip150Block: 0, eip155Block: 0, eip158Block: 0, byzantiumBlock: 0, constantinopleBlock: 0, petersburgBlock: 0, istanbulBlock: 0, berlinBlock: 0, londonBlock: 0, mergeNetsplitBlock: 0, terminalTotalDifficulty: 0, shanghaiTime: 0, cancunTime: 0, pragueTime: 0,
  blobSchedule: { cancun: { target: 3, max: 6, baseFeeUpdateFraction: 3338477 }, prague: { target: 6, max: 9, baseFeeUpdateFraction: 5007716 } } },
  nonce: '0x0', timestamp: '0x0', extraData: '0x', gasLimit: '0x1c9c380', difficulty: '0x0', mixHash: '0x' + '00'.repeat(32), coinbase: '0x' + '00'.repeat(20), alloc };
writeFileSync(new URL('./genesis.json', import.meta.url), JSON.stringify(g, null, 1));
console.log('wrote genesis.json');
