// Funds the Rundler builder EOA on the chain at BUNKER_GETH_PORT (public throw-away dev keys only). Explicit gas/nonce: a fresh geth dev chain has no pending state yet.
import { createWalletClient, http, parseEther, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
const RPC = `http://127.0.0.1:${process.env.BUNKER_GETH_PORT ?? '8646'}`;
const chain = defineChain({ id: 1337, name: 'dev', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const funder = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'); // genesis-funded, anvil #0
const w = createWalletClient({ account: funder, chain, transport: http() });
const hash = await w.sendTransaction({ to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', value: parseEther('100'), gas: 21000n, gasPrice: 10_000_000_000n, nonce: 0 });
console.log('funded builder:', hash);
await new Promise((r) => setTimeout(r, 2500));
