// Regression tests for scripts/immutable-kinds.mjs: immutables are identified by their DECLARATION in the compiler AST, never by a numeric AST id.
// The numeric ids (the keys of deployedBytecode.immutableReferences) differ between compilation contexts: the full repository, the ERC-4337-only copy
// without native/ (scripts/check-native-removal.sh), and different Foundry versions all compile the same sources to different ids. The synthetic artifacts
// below carry the ids observed in each real context (see CONTEXTS) and do not need forge or contracts/out; the last test checks the real artifacts when present.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REPO, artifactPath, haveArtifacts } from './helpers.ts';
import { KNOWN } from '../src/implementation.ts';

const { EXPECTED_IMMUTABLES, outReader, resolveImmutableKinds } = (await import(new URL('packages/recovery-core/scripts/immutable-kinds.mjs', REPO).href)) as typeof import('../scripts/immutable-kinds.mjs');

const ACC = 'SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json';
const FAC = 'BunkerAccountFactory.sol/BunkerAccountFactory.json';
const UUPS = 'UUPSUpgradeable.sol/UUPSUpgradeable.json';
type Ids = { self: number; entryPoint: number; implementation: number };
/** ids observed on this source tree: [context, {…}] (forge build, ast = true) */
const CONTEXTS: [string, Ids][] = [
  ['full repository, Foundry 1.10.1', { self: 48429, entryPoint: 59930, implementation: 59741 }],
  ['native/ removed, Foundry 1.10.1', { self: 48404, entryPoint: 59650, implementation: 59461 }],
  ['full repository, Foundry 1.5.1', { self: 48355, entryPoint: 59856, implementation: 59667 }],
  ['native/ removed, Foundry 1.5.1', { self: 48355, entryPoint: 59601, implementation: 59412 }],
  ['hypothetical: the OpenZeppelin id is larger than the others', { self: 70000, entryPoint: 111, implementation: 222 }],
  ['hypothetical: factory id is the smallest, entry point the largest', { self: 5000, entryPoint: 90000, implementation: 3 }],
];

const decl = (id: number, name: string, scope: number, extra: object = {}) => ({ nodeType: 'VariableDeclaration', id, name, scope, stateVariable: true, mutability: 'immutable', ...extra });
const unit = (absolutePath: string, id: number, contract: { id: number; name: string; bases: number[]; nodes: object[] }) => ({
  nodeType: 'SourceUnit', absolutePath, id,
  nodes: [{ nodeType: 'PragmaDirective', id: id - 5 }, { nodeType: 'ContractDefinition', id: contract.id, name: contract.name, linearizedBaseContracts: [contract.id, ...contract.bases], nodes: contract.nodes }],
});
/** the three artifacts involved, with the AST shape solc 0.8.28 produces; the immutableReferences keys are exactly the declaration ids */
function world(ids: Ids): Record<string, any> {
  const uupsC = ids.self + 150, accC = ids.entryPoint + 372, facC = ids.implementation + 130;
  const mutableState = { nodeType: 'VariableDeclaration', id: ids.self - 4, name: 'someStorage', scope: accC, stateVariable: true, mutability: 'mutable' };
  return {
    [UUPS]: { ast: unit('lib/openzeppelin-contracts/contracts/proxy/utils/UUPSUpgradeable.sol', ids.self + 160, { id: uupsC, name: 'UUPSUpgradeable', bases: [], nodes: [decl(ids.self, '__self', uupsC)] }), deployedBytecode: { immutableReferences: { [ids.self]: [{ start: 1, length: 32 }] } } },
    [ACC]: {
      ast: unit('src/SimpleBunkerModeAccount.sol', ids.entryPoint + 373, { id: accC, name: 'SimpleBunkerModeAccount', bases: [uupsC, 419, 701], nodes: [mutableState, decl(ids.entryPoint, 'ENTRY_POINT', accC)] }),
      deployedBytecode: { immutableReferences: { [ids.self]: [{ start: 10, length: 32 }, { start: 100, length: 32 }], [ids.entryPoint]: [{ start: 200, length: 32 }] } },
    },
    [FAC]: { ast: unit('src/BunkerAccountFactory.sol', ids.implementation + 131, { id: facC, name: 'BunkerAccountFactory', bases: [], nodes: [decl(ids.implementation, 'ACCOUNT_IMPLEMENTATION', facC)] }), deployedBytecode: { immutableReferences: { [ids.implementation]: [{ start: 5, length: 32 }] } } },
  };
}
const reader = (w: Record<string, any>) => (rel: string) => (Object.hasOwn(w, rel) ? structuredClone(w[rel]) : undefined);
const BASE: Ids = { self: 48404, entryPoint: 59650, implementation: 59461 };
const edit = (mut: (w: Record<string, any>) => void, ids: Ids = BASE) => { const w = world(ids); mut(w); return w; };
const accNodes = (w: Record<string, any>) => w[ACC].ast.nodes[1];
const uupsNodes = (w: Record<string, any>) => w[UUPS].ast.nodes[1];

for (const [name, ids] of CONTEXTS) {
  test(`kinds follow the declarations in the compilation context: ${name}`, () => {
    const w = world(ids);
    assert.deepEqual(resolveImmutableKinds(reader(w), ACC), { [ids.self]: 'self', [ids.entryPoint]: 'entryPoint' });
    assert.deepEqual(resolveImmutableKinds(reader(w), FAC), { [ids.implementation]: 'implementation' });
  });
}
test('the ids of the old pinned table are NOT trusted: in a context where they mean something else the kinds still follow the declarations', () => {
  const w = world({ self: 59930, entryPoint: 48429, implementation: 59741 });   // the old table said 48429 -> self, 59930 -> entryPoint
  assert.deepEqual(resolveImmutableKinds(reader(w), ACC), { 59930: 'self', 48429: 'entryPoint' });
});
test('a contract with no immutables (ERC1967Proxy) resolves to nothing, and rejects any immutable the compiler reports', () => {
  const ok = { ERC1967Proxy: { ast: unit('lib/openzeppelin-contracts/contracts/proxy/ERC1967/ERC1967Proxy.sol', 900, { id: 899, name: 'ERC1967Proxy', bases: [], nodes: [] }), deployedBytecode: {} } };
  assert.deepEqual(resolveImmutableKinds(reader({ 'ERC1967Proxy.sol/ERC1967Proxy.json': ok.ERC1967Proxy }), 'ERC1967Proxy.sol/ERC1967Proxy.json'), {});
  const bad = structuredClone(ok.ERC1967Proxy) as any; bad.deployedBytecode.immutableReferences = { 77: [{ start: 0, length: 32 }] };
  assert.throws(() => resolveImmutableKinds(reader({ 'ERC1967Proxy.sol/ERC1967Proxy.json': bad }), 'ERC1967Proxy.sol/ERC1967Proxy.json'), /reported but not expected: 77/);
});

test('fail closed: no AST in the artifact (plain forge build)', () => {
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { delete w[ACC].ast; })), ACC), /no AST.*ast = true/);
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { delete w[UUPS].ast; })), ACC), /no artifact with an AST for UUPSUpgradeable/);
});
test('fail closed: artifact missing, unknown contract', () => {
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { delete w[UUPS]; })), ACC), /no artifact with an AST for UUPSUpgradeable/);
  assert.throws(() => resolveImmutableKinds(reader(world(BASE)), 'Other.sol/Other.json'), /no expected immutable declarations/);
  assert.throws(() => resolveImmutableKinds(reader({}), ACC), /artifact .* not found/);
  assert.throws(() => resolveImmutableKinds(reader(world(BASE)), 'constructor.sol/constructor.json'), /no expected immutable declarations/);
  assert.throws(() => resolveImmutableKinds(reader(world(BASE)), 'x/__proto__.json'), /no expected immutable declarations/);
});
test('fail closed: an immutable the compiler reports that no expected declaration explains', () => {
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { w[ACC].deployedBytecode.immutableReferences[12345] = [{ start: 300, length: 32 }]; })), ACC), /reported but not expected: 12345/);
});
test('fail closed: an expected immutable the compiler does not report (optimised away, renamed or removed)', () => {
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { delete w[ACC].deployedBytecode.immutableReferences[BASE.entryPoint]; })), ACC), /expected but not reported: entryPoint#59650/);
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { w[ACC].deployedBytecode.immutableReferences = {}; })), ACC), /expected but not reported: .*self#48404/);
});
test('fail closed: the reported key belongs to a different declaration than the expected one', () => {
  // the compiler reports id 777, the AST declares ENTRY_POINT with id 59650: no mapping by position, order or guess
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { const r = w[ACC].deployedBytecode.immutableReferences; r[777] = r[BASE.entryPoint]; delete r[BASE.entryPoint]; })), ACC), /reported but not expected: 777/);
});
test('fail closed: declaration missing, renamed, duplicated or not an immutable', () => {
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { accNodes(w).nodes = accNodes(w).nodes.filter((n: any) => n.name !== 'ENTRY_POINT'); })), ACC), /exactly one declaration SimpleBunkerModeAccount.ENTRY_POINT, found 0/);
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { accNodes(w).nodes.find((n: any) => n.name === 'ENTRY_POINT').name = 'ENTRYPOINT'; })), ACC), /found 0/);
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { accNodes(w).nodes.push(decl(99999, 'ENTRY_POINT', accNodes(w).id)); })), ACC), /found 2/);
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { accNodes(w).nodes.find((n: any) => n.name === 'ENTRY_POINT').mutability = 'constant'; })), ACC), /not an immutable state variable/);
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { uupsNodes(w).nodes[0].mutability = 'mutable'; })), ACC), /UUPSUpgradeable.__self is not an immutable state variable/);
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { accNodes(w).nodes.find((n: any) => n.name === 'ENTRY_POINT').scope = 1; })), ACC), /not an immutable state variable/);
});
test('fail closed: artifacts of different compilations are never combined (declaring contract not among the linearized bases)', () => {
  const other = world({ self: 48355, entryPoint: 59601, implementation: 59412 });
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { w[UUPS] = other[UUPS]; })), ACC), /not among the linearized base contracts/);
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { w[ACC].ast.nodes[1].linearizedBaseContracts = [accNodes(w).id]; })), ACC), /not among the linearized base contracts/);
});
test('fail closed: wrong or duplicated source units and contract definitions', () => {
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { w[ACC].ast.absolutePath = 'src/Other.sol'; })), ACC), /expected src\/SimpleBunkerModeAccount.sol/);
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { w[UUPS].ast.absolutePath = 'lib/openzeppelin-contracts-upgradeable/contracts/proxy/utils/UUPSUpgradeable.sol'; })), ACC), /for UUPSUpgradeable is/);
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { w[ACC].ast.nodes.push(structuredClone(w[ACC].ast.nodes[1])); })), ACC), /exactly one contract definition .* found 2/);
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { w[ACC].ast.nodes = w[ACC].ast.nodes.slice(0, 1); })), ACC), /found 0/);
  assert.throws(() => resolveImmutableKinds(reader(edit((w) => { delete accNodes(w).linearizedBaseContracts; })), ACC), /no usable linearizedBaseContracts/);
});
test('fail closed: an expected table that is itself ambiguous (two kinds on one declaration, one kind twice)', () => {
  const one = { SimpleBunkerModeAccount: { source: 'src/SimpleBunkerModeAccount.sol', immutables: [{ kind: 'a', variable: 'ENTRY_POINT', contract: 'SimpleBunkerModeAccount', source: 'src/SimpleBunkerModeAccount.sol' }, { kind: 'b', variable: 'ENTRY_POINT', contract: 'SimpleBunkerModeAccount', source: 'src/SimpleBunkerModeAccount.sol' }] } };
  assert.throws(() => resolveImmutableKinds(reader(world(BASE)), ACC, one), /resolve to the same AST id/);
  const twice = { SimpleBunkerModeAccount: { source: 'src/SimpleBunkerModeAccount.sol', immutables: [EXPECTED_IMMUTABLES.SimpleBunkerModeAccount!.immutables[1]!, EXPECTED_IMMUTABLES.SimpleBunkerModeAccount!.immutables[1]!] } };
  assert.throws(() => resolveImmutableKinds(reader(world(BASE)), ACC, twice), /lists the kind entryPoint twice/);
});
test('the expected table is the documented one (one entry per immutable the repository trusts)', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(EXPECTED_IMMUTABLES).map(([k, v]) => [k, v.immutables.map((i) => `${i.kind}=${i.contract}.${i.variable}`)])),
    { SimpleBunkerModeAccount: ['self=UUPSUpgradeable.__self', 'entryPoint=SimpleBunkerModeAccount.ENTRY_POINT'], BunkerAccountFactory: ['implementation=BunkerAccountFactory.ACCOUNT_IMPLEMENTATION'], ERC1967Proxy: [] });
});

test('real artifacts: the declarations resolve to exactly the compiler\'s immutableReferences, and the regions equal the checked-in list', { skip: haveArtifacts ? false : 'contracts/out missing (run forge build)' }, async () => {
  const { fileURLToPath } = await import('node:url');
  const read = outReader(fileURLToPath(new URL('contracts/out', REPO)));
  for (const [file, contract] of [[ACC, KNOWN.account], [FAC, KNOWN.factory]] as const) {
    const kinds = resolveImmutableKinds(read, file);
    const refs = read(file).deployedBytecode.immutableReferences as Record<string, { start: number; length: number }[]>;
    assert.deepEqual(Object.keys(kinds).sort(), Object.keys(refs).sort());
    const regions = Object.entries(refs).flatMap(([id, l]) => l.map((r) => ({ kind: kinds[id]!, start: r.start, length: r.length }))).sort((a, b) => a.start - b.start);
    assert.deepEqual(regions, contract.immutables.map(({ kind, start, length }) => ({ kind, start, length })));
  }
  assert.ok(artifactPath(ACC));
});
