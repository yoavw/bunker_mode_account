#!/usr/bin/env node
// Regenerates THIRD_PARTY_LICENSES.md from package-lock.json and the installed packages (run after `npm ci`): node scripts/third-party-licenses.mjs > THIRD_PARTY_LICENSES.md
// It lists every third-party package of the dependency graph with the licence declared in its package.json, and separates what is bundled into shipped artifacts
// (the extension, the verifier page) from development/test-only tooling. It reports metadata; it is not legal advice.
import { readFileSync, existsSync } from 'node:fs';
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const rows = [];
for (const [k, v] of Object.entries(lock.packages)) {
  if (!k || v.link) continue;
  const name = k.replace(/^.*node_modules\//, '');
  let lic = v.license; const pj = `${k}/package.json`;
  if (!lic && existsSync(pj)) { try { lic = JSON.parse(readFileSync(pj, 'utf8')).license; } catch { /* ignore */ } }
  if (!lic && name.startsWith('@esbuild/')) lic = 'MIT (esbuild platform binary; see esbuild)';
  rows.push({ name, version: v.version, license: typeof lic === 'object' ? JSON.stringify(lic) : lic ?? 'UNDECLARED', dev: !!v.dev });
}
rows.sort((a, b) => a.name.localeCompare(b.name));
const by = (dev) => rows.filter((r) => r.dev === dev);
const table = (rs) => ['| Package | Version | Declared licence |', '|---|---|---|', ...rs.map((r) => `| ${r.name} | ${r.version} | ${r.license} |`)].join('\n');
const count = (rs) => Object.entries(rs.reduce((m, r) => ((m[r.license] = (m[r.license] ?? 0) + 1), m), {})).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l}: ${n}`).join(', ');
console.log(`# Third-party licences

This repository's own code is MIT (\`LICENSE\`). It depends on the third-party packages below. This file is **generated** by \`scripts/third-party-licenses.mjs\` from \`package-lock.json\` and the installed packages' \`package.json\` metadata; it is an inventory, not legal advice. Re-generate it after changing dependencies.

## Distributing built artifacts

This inventory lists licence *names*. MIT, BSD and Apache-2.0 also require the copyright and licence **text** to accompany redistributed copies. The two bundled artifacts therefore generate and ship their own notices from the packages esbuild actually bundled (\`scripts/notices.mjs\`): the production extension build writes \`dist/THIRD_PARTY_NOTICES.txt\` and copies \`LICENSE\` into \`dist/\`; \`packages/verifier/dist/verifier.html\` embeds the notices as an HTML comment. Some installed packages ship no licence file (for example the \`@trezor/*\` 10.0.1 packages and \`@noble/hashes\`): the notices then state the licence declared in \`package.json\` and the upstream repository, and a release owner should confirm the exact copyright line upstream before distributing. Source-only consumption of this repository does not redistribute these packages.

## Notes on specific components

* **Trezor transport stack (used directly).** \`@trezor/transport-common\`, \`@trezor/protobuf\`, \`@trezor/protocol\`, \`@trezor/utils\`, \`@trezor/schema-utils\`, \`@trezor/type-utils\` (all pinned at 10.0.1) declare **MIT**. The installed npm packages do not ship a separate LICENSE file; the licence is taken from their \`package.json\` and from the upstream monorepo (\`trezor/trezor-suite\`). **Trezor Connect** (\`@trezor/connect\`, \`@trezor/connect-core\`, \`@trezor/connect-data\`, \`@trezor/crypto-utils\`) is under the Trezor Reference Source License and is **not** used or bundled (\`docs/PHASE0_FINDINGS.md\` §6).
* **Ledger.** \`@ledgerhq/*\` transport and Ethereum app libraries declare **Apache-2.0**. They are deprecated upstream in favour of the Ledger Device Management Kit (\`docs/EXTENSION.md\` §14).
* **\`@bufbuild/protobuf\`**: Apache-2.0 AND BSD-3-Clause.
* **Solidity dependencies** are git submodules with their own licences: eth-infinitism \`account-abstraction\` (v0.9.0 line, \`contracts/lib/account-abstraction/LICENSE\`), OpenZeppelin Contracts (MIT), forge-std (MIT OR Apache-2.0).
* **Hardware-diagnostics Python backend** (\`tests/hardware/python/requirements.txt\`) installs \`trezor\` (trezorlib, LGPL-3.0-or-later) **only as an optional test tool**, not bundled into any shipped artifact; check that file for the pinned versions.
* \`@esbuild/*\` platform binaries carry no licence field in the lockfile; they are esbuild's, MIT.

## Summary

Runtime/bundled graph: ${count(by(false))}.
Development/test-only graph: ${count(by(true))}.

## Packages that may be bundled into shipped artifacts (non-dev)

${table(by(false))}

## Development and test tooling only (dev)

${table(by(true))}
`);
