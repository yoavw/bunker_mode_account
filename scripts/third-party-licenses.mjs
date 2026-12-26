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

This inventory lists licence *names*. MIT, BSD and Apache-2.0 also require the copyright and licence **text** to accompany redistributed copies. The three bundled artifacts therefore generate and ship their own notices from the packages esbuild actually bundled (\`scripts/notices.mjs\`): the production extension build writes \`dist/THIRD_PARTY_NOTICES.txt\` and copies \`LICENSE\` into \`dist/\`; \`packages/verifier/dist/verifier.html\` embeds the notices as an HTML comment; \`packages/recovery-app/dist/recovery.html\` embeds them as visible text (\`Licences\` section) and as an HTML comment, **supplemented** by \`scripts/notices-supplement.json\` (see below). Eight packages bundled into the recovery page ship no licence file (\`@bufbuild/protobuf\`, \`@ethersproject/logger\`, \`@ledgerhq/domain-service\`, \`@ledgerhq/evm-tools\`, \`@ledgerhq/live-env\`, \`@ledgerhq/logs\`, \`@trezor/transport-common\`, \`hash.js\`); for these the supplement carries the licence text and copyright line taken from the upstream repository at the matching release, or says plainly that none is published. How each text was verified: \`docs/recovery/LICENCE_VERIFICATION.md\`. Source-only consumption of this repository does not redistribute these packages. The table below lists installed packages: \`@ledgerhq/devices\` 8.19.0 and \`@ledgerhq/hw-transport\` 6.37.0 are installed but are not in the recovery page (which bundles 8.16.0 and 6.35.5).

## Notes on specific components

* **Vendored elliptic.** \`@ethersproject/signing-key\` 5.8.0 (MIT, Copyright (c) 2019 Richard Moore) embeds, in \`lib.esm/elliptic.js\` and without any licence header, elliptic 6.6.1 (MIT, "Copyright Fedor Indutny, 2014."), hmac-drbg 1.0.1 and minimalistic-crypto-utils 1.0.1 (MIT, "Copyright Fedor Indutny, 2017."), plus copies of minimalistic-assert and inherits (ISC; also bundled as packages). \`brorand\` is not embedded. The table rows for \`elliptic\`, \`hmac-drbg\`, \`minimalistic-crypto-utils\` and \`brorand\` are installed packages; the page contains the vendored copies, whose notices are in the supplement.
* **Trezor transport stack (used directly).** \`@trezor/transport-common\`, \`@trezor/protobuf\`, \`@trezor/protocol\`, \`@trezor/utils\`, \`@trezor/schema-utils\`, \`@trezor/type-utils\` (all pinned at 10.0.1) declare **MIT**. Five of them ship a \`LICENSE.md\` ("Copyright (c) Trezor Company s.r.o."); \`@trezor/transport-common\` ships none and has none upstream: its notice reproduces the sibling packages' MIT text and says so. The root licence of the upstream monorepo (\`trezor/trezor-suite\`) is the Trezor Reference Source License, not MIT. **Trezor Connect** (\`@trezor/connect\`, \`@trezor/connect-core\`, \`@trezor/connect-data\`, \`@trezor/crypto-utils\`) is under the Trezor Reference Source License and is **not** used or bundled (\`docs/PHASE0_FINDINGS.md\` §6).
* **Ledger.** \`@ledgerhq/*\` transport and Ethereum app libraries declare **Apache-2.0** in package.json. **Five bundled packages** (\`devices\` 8.16.0, \`errors\` 6.37.0, \`hw-app-eth\` 7.14.1, \`hw-transport\` 6.35.5, \`hw-transport-webhid\` 6.36.0) ship an **MIT** LICENSE.txt ("Copyright (c) 2017-present Ledger"), and the upstream repository root declares "MIT AND Apache-2.0": **which licence applies to them is not established** (unresolved; only Ledger can settle it), so both texts are reproduced. \`@ledgerhq/domain-service\`, \`evm-tools\`, \`live-env\` and \`logs\` declare Apache-2.0 and ship no licence file; upstream publishes no licence file and no copyright holder, so none is stated (UNRESOLVED). The Ledger libraries are deprecated upstream in favour of the Ledger Device Management Kit (\`docs/EXTENSION.md\` §14).
* **\`@bufbuild/protobuf\` 2.17.0**: Apache-2.0 (Copyright 2021-2026 Buf Technologies, Inc.) AND BSD-3-Clause for the varint code derived from Google's protobuf (Copyright 2008 Google Inc.). Both texts are reproduced.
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
