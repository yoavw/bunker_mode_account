import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, http, defineChain, encodeAbiParameters, concat, keccak256, toHex, hexToBigInt, encodeFunctionData, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
export const RPC = process.env.RPC ?? 'http://127.0.0.1:8545';
export const chain = defineChain({ id: 1337, name: 'dev', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
export const pub = createPublicClient({ chain, transport: http(RPC) });
export const funder = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'); // public dev key
export const wallet = createWalletClient({ account: funder, chain, transport: http(RPC) });
// build artifacts: contracts/out by default; BUNKER_OUT=<dir> selects another forge --out directory
export const art = (file, name) => JSON.parse(readFileSync(process.env.BUNKER_OUT ? `${process.env.BUNKER_OUT}/${file}/${name}.json` : new URL(`../../../contracts/out/${file}/${name}.json`, import.meta.url), 'utf8'));
export const helperInit = () => '0x' + readFileSync(new URL('../../../contracts/src/native/yul/FrameHelper.bin', import.meta.url), 'utf8').trim();
export async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json(); if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code, data: j.error.data }); return j.result;
}
export async function deployRaw(data) {
  const hash = await wallet.sendTransaction({ data, gas: 16_000_000n });
  const r = await pub.waitForTransactionReceipt({ hash }); if (r.status !== 'success') throw new Error('deploy failed'); return r.contractAddress;
}
export async function deployArt(a, argTypes = [], args = []) { return deployRaw(argTypes.length ? concat([a.bytecode.object, encodeAbiParameters(argTypes, args)]) : a.bytecode.object); }
export async function waitReceipt(hash, ms = 20_000) {
  const t0 = Date.now(); while (Date.now() - t0 < ms) { const r = await rpc('eth_getTransactionReceipt', [hash]); if (r) return r; await new Promise((x) => setTimeout(x, 400)); } return null;
}
export const sel = (sig) => keccak256(toHex(sig)).slice(0, 10);
export { encodeFunctionData, parseAbi, hexToBigInt, keccak256, toHex, concat };
