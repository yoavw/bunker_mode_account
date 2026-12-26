// Identifies the immutables of a compiled contract by their DECLARATION, never by a numeric AST id.
//
// solc keys `deployedBytecode.immutableReferences` by the AST id of the immutable's VariableDeclaration. AST ids are assigned per compilation job: they depend on
// the set of source files compiled together, the compiler front end and the way the build tool splits sources into jobs. The same source therefore gets different
// ids in the full repository, in the ERC-4337-only copy without `native/` (scripts/check-native-removal.sh) and under a different Foundry version. A table of
// pinned ids is wrong in every other context; this module replaces it.
//
// Method (needs the AST in the artifacts: `ast = true` in contracts/foundry.toml, or `forge build --ast`):
//   1. EXPECTED_IMMUTABLES names each immutable that may exist: declaring source file, declaring contract, variable name, and the kind this repository gives it.
//   2. The declaring contract's artifact must carry an AST whose `absolutePath` is that source file and which contains exactly one ContractDefinition of that
//      name; that definition must appear in `linearizedBaseContracts` of the contract being resolved. Both ids come from the same compilation, so artifacts of
//      different compilations (a stale or mixed `out/`) cannot be combined silently: the ids would not match.
//   3. In that ContractDefinition exactly one state VariableDeclaration with the expected name must exist, be `immutable`, and have `scope` equal to the
//      definition's id. Its id is the key solc uses in `immutableReferences`.
//   4. The keys found that way must equal the keys of `immutableReferences` EXACTLY: an immutable the table does not know, a declared one the compiler did not
//      report, two kinds that resolve to one id, a missing or ambiguous declaration, a missing AST: all throw. Nothing is guessed, ordered or defaulted.
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const OZ = 'lib/openzeppelin-contracts/contracts';
export const EXPECTED_IMMUTABLES = {
  SimpleBunkerModeAccount: {
    source: 'src/SimpleBunkerModeAccount.sol',
    immutables: [
      { kind: 'self', variable: '__self', contract: 'UUPSUpgradeable', source: `${OZ}/proxy/utils/UUPSUpgradeable.sol` },
      { kind: 'entryPoint', variable: 'ENTRY_POINT', contract: 'SimpleBunkerModeAccount', source: 'src/SimpleBunkerModeAccount.sol' },
    ],
  },
  BunkerAccountFactory: {
    source: 'src/BunkerAccountFactory.sol',
    immutables: [{ kind: 'implementation', variable: 'ACCOUNT_IMPLEMENTATION', contract: 'BunkerAccountFactory', source: 'src/BunkerAccountFactory.sol' }],
  },
  ERC1967Proxy: { source: `${OZ}/proxy/ERC1967/ERC1967Proxy.sol`, immutables: [] },
};

const NO_AST = 'rebuild with the AST in the artifacts: `ast = true` in contracts/foundry.toml (or `forge build --ast`)';

/** reads `<outDir>/<relative path>`; returns undefined when the file does not exist */
export const outReader = (outDir) => (rel) => {
  const p = join(outDir, rel);
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : undefined;
};

const contractsNamed = (ast, name) => (ast.nodes ?? []).filter((n) => n?.nodeType === 'ContractDefinition' && n.name === name);

/**
 * @param read      (relative artifact path) => parsed artifact JSON | undefined
 * @param file      artifact path relative to `out`, e.g. 'SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json'
 * @param table     the expected declarations (default EXPECTED_IMMUTABLES; a parameter so the tests can drive every failure mode)
 * @returns         { [immutableReferences key]: kind }, covering every key of immutableReferences and nothing else
 */
export function resolveImmutableKinds(read, file, table = EXPECTED_IMMUTABLES) {
  const contract = basename(file, '.json');
  const spec = Object.hasOwn(table, contract) ? table[contract] : undefined;
  if (!spec) throw new Error(`${contract}: no expected immutable declarations are recorded for this contract`);
  const art = read(file);
  if (!art) throw new Error(`${contract}: artifact ${file} not found`);
  const ast = art.ast;
  if (!ast || ast.nodeType !== 'SourceUnit') throw new Error(`${contract}: the artifact carries no AST; ${NO_AST}`);
  if (ast.absolutePath !== spec.source) throw new Error(`${contract}: the artifact is for ${ast.absolutePath}, expected ${spec.source}`);
  const own = contractsNamed(ast, contract);
  if (own.length !== 1) throw new Error(`${contract}: expected exactly one contract definition of that name in ${spec.source}, found ${own.length}`);
  const linear = own[0].linearizedBaseContracts;
  if (!Array.isArray(linear) || !linear.includes(own[0].id)) throw new Error(`${contract}: the AST has no usable linearizedBaseContracts`);

  const resolved = {};
  const kinds = new Set();
  for (const e of spec.immutables) {
    if (kinds.has(e.kind)) throw new Error(`${contract}: the expected table lists the kind ${e.kind} twice`);
    kinds.add(e.kind);
    const declArt = e.contract === contract && e.source === spec.source ? art : read(`${basename(e.source)}/${e.contract}.json`);
    if (!declArt?.ast || declArt.ast.nodeType !== 'SourceUnit') throw new Error(`${contract}: no artifact with an AST for ${e.contract} (${e.source}); ${NO_AST}`);
    if (declArt.ast.absolutePath !== e.source) throw new Error(`${contract}: the artifact for ${e.contract} is ${declArt.ast.absolutePath}, expected ${e.source}`);
    const defs = contractsNamed(declArt.ast, e.contract);
    if (defs.length !== 1) throw new Error(`${contract}: expected exactly one definition of ${e.contract} in ${e.source}, found ${defs.length}`);
    const def = defs[0];
    if (!linear.includes(def.id)) throw new Error(`${contract}: ${e.contract} (id ${def.id}) is not among the linearized base contracts of ${contract}; the artifacts come from different compilations or the inheritance changed`);
    const decls = (def.nodes ?? []).filter((n) => n?.nodeType === 'VariableDeclaration' && n.name === e.variable);
    if (decls.length !== 1) throw new Error(`${contract}: expected exactly one declaration ${e.contract}.${e.variable}, found ${decls.length}`);
    const d = decls[0];
    if (d.mutability !== 'immutable' || d.stateVariable !== true || d.scope !== def.id) throw new Error(`${contract}: ${e.contract}.${e.variable} is not an immutable state variable of ${e.contract}`);
    if (!Number.isSafeInteger(d.id)) throw new Error(`${contract}: ${e.contract}.${e.variable} has no usable AST id`);
    const key = String(d.id);
    if (Object.hasOwn(resolved, key)) throw new Error(`${contract}: two expected immutables resolve to the same AST id ${key}`);
    resolved[key] = e.kind;
  }

  const refs = art.deployedBytecode?.immutableReferences ?? {};
  const reported = Object.keys(refs).sort();
  const known = Object.keys(resolved).sort();
  const unexpected = reported.filter((k) => !known.includes(k));
  const missing = known.filter((k) => !reported.includes(k));
  if (unexpected.length || missing.length) {
    throw new Error(`${contract}: the immutables the compiler reports do not equal the expected declarations (reported but not expected: ${unexpected.join(', ') || 'none'}; expected but not reported: ${missing.map((k) => `${resolved[k]}#${k}`).join(', ') || 'none'})`);
  }
  return resolved;
}
