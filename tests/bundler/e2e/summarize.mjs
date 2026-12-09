#!/usr/bin/env node
// Renders a report JSON (default: the newest in ../reports) as the markdown tables used in docs/BUNDLER_VALIDATION.md.
import { readFileSync, readdirSync } from 'node:fs';
const dir = new URL('../reports/', import.meta.url);
const file = process.argv[2] ?? new URL(readdirSync(dir).filter((f) => f.endsWith('.json')).sort().at(-1), dir);
const r = JSON.parse(readFileSync(file, 'utf8'));
const o = (x) => (x === undefined ? 'n/a' : String(x));
const L = [];
L.push(`Report: \`${String(file).split('/').pop()}\`  (${r.env.when}); implementation under test: **${r.env.implementation ?? 'minimal'}**`, '', `geth: ${r.env.geth}; images: ${r.env.dockerImages?.join(', ')}; chain ${r.env.chainId}; supported EntryPoints: ${r.env.supportedEntryPoints?.join(', ')}; EntryPoint code hash ${r.env.entryPointCodeHash}`, '');
L.push('| Scenario | Bundler RPC accepted | Included | Execution success | Result |', '|---|---|---|---|---|');
for (const t of r.results) {
  if (['S8a', 'S8b', 'S8c', 'S8d'].includes(t.id)) continue;
  const rpc = t.rpc ? (t.rpc.accepted ? 'yes' : `no: ${(t.rpc.error ?? '').slice(0, 70)}`) : t.cases ? `${t.cases.filter((c) => !c.accepted).length}/${t.cases.length} refused` : t.rotations ? `${t.rotations.filter((x) => x.rpcAccepted).length}/${t.rotations.length} accepted` : 'n/a';
  const inc = t.included !== undefined ? o(t.included) : t.rotations ? `${t.rotations.filter((x) => x.included).length}/${t.rotations.length}` : t.rotationBeforeRetiredTests ? o(t.rotationBeforeRetiredTests.included) : 'n/a';
  const ok = t.onChain ? o(t.onChain.success) : t.rotations ? `${t.rotations.filter((x) => x.success).length}/${t.rotations.length}` : 'n/a';
  L.push(`| **${t.id}** ${t.title} | ${rpc} | ${inc} | ${ok} | **${t.verdict}** |`);
}
const a = r.results.find((t) => t.id === 'S8a'), b = r.results.find((t) => t.id === 'S8b');
if (a) { L.push('', '**S8a** verificationGasLimit (independent of the number of retired keys)', '', '| true minimum | local simulation (dummy key + override) | bundler estimate | bundler undercount | conservative bound |', '|---|---|---|---|---|'); for (const x of a.rows) L.push(`| ${x.trueMinimumVerificationGas} | ${x.localSimulationDummyKeyStateOverride} | ${x.bundlerEstimate} | ${x.bundlerUndercount} | ${x.conservativeBound} |`); }
if (b) { L.push('', '**S8b** real operations with each strategy', '', '| strategy | verificationGasLimit | RPC accepted | included | execution success |', '|---|---|---|---|---|'); for (const x of b.trials) L.push(`| ${x.strategy} | ${x.verificationGasLimit} | ${x.rpcAccepted ? 'yes' : 'no'} | ${x.included ? 'yes' : 'no'} | ${x.success === undefined ? 'n/a' : x.success ? 'yes' : 'no'} |`); }
const c = r.results.find((t) => t.id === 'S8c');
if (c) { L.push('', '**S8c** counterfactual first operation (twin simulation)', '', '| smallest verificationGasLimit | conservative bound |', '|---|---|'); for (const x of c.rows) L.push(`| ${x.localSimulationWithTwin} | ${x.conservativeBound} |`); }
const d = r.results.find((t) => t.id === 'S8d');
if (d) { L.push('', '**S8d** recovery: retireKeys of k never-used keys in execution (callGasLimit from the bundler estimate)', '', '| k | estimated callGasLimit | verificationGasLimit | included | success | actual gas used |', '|---|---|---|---|---|---|'); for (const x of d.rows) L.push(`| ${x.retiredKeys} | ${x.estimatedCallGasLimit} | ${x.verificationGasLimit} | ${x.included ? 'yes' : 'no'} | ${x.success ? 'yes' : 'no'} | ${x.actualGasUsed} |`); }
console.log(L.join('\n'));
