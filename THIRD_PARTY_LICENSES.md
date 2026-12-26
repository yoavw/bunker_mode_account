# Third-party licences

This repository's own code is MIT (`LICENSE`). It depends on the third-party packages below. This file is **generated** by `scripts/third-party-licenses.mjs` from `package-lock.json` and the installed packages' `package.json` metadata; it is an inventory, not legal advice. Re-generate it after changing dependencies.

## Distributing built artifacts

This inventory lists licence *names*. MIT, BSD and Apache-2.0 also require the copyright and licence **text** to accompany redistributed copies. The three bundled artifacts therefore generate and ship their own notices from the packages esbuild actually bundled (`scripts/notices.mjs`): the production extension build writes `dist/THIRD_PARTY_NOTICES.txt` and copies `LICENSE` into `dist/`; `packages/verifier/dist/verifier.html` embeds the notices as an HTML comment; `packages/recovery-app/dist/recovery.html` embeds them as visible text (`Licences` section) and as an HTML comment, **supplemented** by `scripts/notices-supplement.json` (see below). Eight packages bundled into the recovery page ship no licence file (`@bufbuild/protobuf`, `@ethersproject/logger`, `@ledgerhq/domain-service`, `@ledgerhq/evm-tools`, `@ledgerhq/live-env`, `@ledgerhq/logs`, `@trezor/transport-common`, `hash.js`); for these the supplement carries the licence text and copyright line taken from the upstream repository at the matching release, or says plainly that none is published. How each text was verified: `docs/recovery/LICENCE_VERIFICATION.md`. Source-only consumption of this repository does not redistribute these packages. The table below lists installed packages: `@ledgerhq/devices` 8.19.0 and `@ledgerhq/hw-transport` 6.37.0 are installed but are not in the recovery page (which bundles 8.16.0 and 6.35.5).

## Notes on specific components

* **Vendored elliptic.** `@ethersproject/signing-key` 5.8.0 (MIT, Copyright (c) 2019 Richard Moore) embeds, in `lib.esm/elliptic.js` and without any licence header, elliptic 6.6.1 (MIT, "Copyright Fedor Indutny, 2014."), hmac-drbg 1.0.1 and minimalistic-crypto-utils 1.0.1 (MIT, "Copyright Fedor Indutny, 2017."), plus copies of minimalistic-assert and inherits (ISC; also bundled as packages). `brorand` is not embedded. The table rows for `elliptic`, `hmac-drbg`, `minimalistic-crypto-utils` and `brorand` are installed packages; the page contains the vendored copies, whose notices are in the supplement.
* **Trezor transport stack (used directly).** `@trezor/transport-common`, `@trezor/protobuf`, `@trezor/protocol`, `@trezor/utils`, `@trezor/schema-utils`, `@trezor/type-utils` (all pinned at 10.0.1) declare **MIT**. Five of them ship a `LICENSE.md` ("Copyright (c) Trezor Company s.r.o."); `@trezor/transport-common` ships none and has none upstream: its notice reproduces the sibling packages' MIT text and says so. The root licence of the upstream monorepo (`trezor/trezor-suite`) is the Trezor Reference Source License, not MIT. **Trezor Connect** (`@trezor/connect`, `@trezor/connect-core`, `@trezor/connect-data`, `@trezor/crypto-utils`) is under the Trezor Reference Source License and is **not** used or bundled (`docs/PHASE0_FINDINGS.md` §6).
* **Ledger.** `@ledgerhq/*` transport and Ethereum app libraries declare **Apache-2.0** in package.json. **Five bundled packages** (`devices` 8.16.0, `errors` 6.37.0, `hw-app-eth` 7.14.1, `hw-transport` 6.35.5, `hw-transport-webhid` 6.36.0) ship an **MIT** LICENSE.txt ("Copyright (c) 2017-present Ledger"), and the upstream repository root declares "MIT AND Apache-2.0": **which licence applies to them is not established** (unresolved; only Ledger can settle it), so both texts are reproduced. `@ledgerhq/domain-service`, `evm-tools`, `live-env` and `logs` declare Apache-2.0 and ship no licence file; upstream publishes no licence file and no copyright holder, so none is stated (UNRESOLVED). The Ledger libraries are deprecated upstream in favour of the Ledger Device Management Kit (`docs/EXTENSION.md` §14).
* **`@bufbuild/protobuf` 2.17.0**: Apache-2.0 (Copyright 2021-2026 Buf Technologies, Inc.) AND BSD-3-Clause for the varint code derived from Google's protobuf (Copyright 2008 Google Inc.). Both texts are reproduced.
* **Solidity dependencies** are git submodules with their own licences: eth-infinitism `account-abstraction` (v0.9.0 line, `contracts/lib/account-abstraction/LICENSE`), OpenZeppelin Contracts (MIT), forge-std (MIT OR Apache-2.0).
* **Hardware-diagnostics Python backend** (`tests/hardware/python/requirements.txt`) installs `trezor` (trezorlib, LGPL-3.0-or-later) **only as an optional test tool**, not bundled into any shipped artifact; check that file for the pinned versions.
* `@esbuild/*` platform binaries carry no licence field in the lockfile; they are esbuild's, MIT.

## Summary

Runtime/bundled graph: MIT: 198, Apache-2.0: 36, ISC: 15, BSD-2-Clause: 6, BSD-3-Clause: 3, (Apache-2.0 AND BSD-3-Clause): 1, (MIT OR WTFPL): 1, (MIT OR X11): 1, (BSD-2-Clause OR MIT OR Apache-2.0): 1, 0BSD: 1.
Development/test-only graph: MIT: 31, MIT (esbuild platform binary; see esbuild): 24, Apache-2.0: 4, ISC: 3, MIT-0: 1, BSD-2-Clause: 1, BSD-3-Clause: 1.

## Packages that may be bundled into shipped artifacts (non-dev)

| Package | Version | Declared licence |
|---|---|---|
| @adraffy/ens-normalize | 1.11.1 | MIT |
| @bufbuild/protobuf | 2.17.0 | (Apache-2.0 AND BSD-3-Clause) |
| @ethersproject/abi | 5.8.0 | MIT |
| @ethersproject/abstract-provider | 5.8.0 | MIT |
| @ethersproject/abstract-signer | 5.8.0 | MIT |
| @ethersproject/address | 5.8.0 | MIT |
| @ethersproject/base64 | 5.8.0 | MIT |
| @ethersproject/bignumber | 5.8.0 | MIT |
| @ethersproject/bytes | 5.8.0 | MIT |
| @ethersproject/constants | 5.8.0 | MIT |
| @ethersproject/hash | 5.8.0 | MIT |
| @ethersproject/keccak256 | 5.8.0 | MIT |
| @ethersproject/logger | 5.8.0 | MIT |
| @ethersproject/networks | 5.8.0 | MIT |
| @ethersproject/properties | 5.8.0 | MIT |
| @ethersproject/rlp | 5.8.0 | MIT |
| @ethersproject/signing-key | 5.8.0 | MIT |
| @ethersproject/strings | 5.8.0 | MIT |
| @ethersproject/transactions | 5.8.0 | MIT |
| @ethersproject/web | 5.8.0 | MIT |
| @ledgerhq/devices | 8.19.0 | Apache-2.0 |
| @ledgerhq/devices | 8.16.0 | Apache-2.0 |
| @ledgerhq/devices | 8.16.0 | Apache-2.0 |
| @ledgerhq/devices | 8.16.0 | Apache-2.0 |
| @ledgerhq/domain-service | 1.10.1 | Apache-2.0 |
| @ledgerhq/errors | 6.37.0 | Apache-2.0 |
| @ledgerhq/evm-tools | 2.1.1 | Apache-2.0 |
| @ledgerhq/hw-app-eth | 7.14.1 | Apache-2.0 |
| @ledgerhq/hw-transport | 6.37.0 | Apache-2.0 |
| @ledgerhq/hw-transport | 6.35.5 | Apache-2.0 |
| @ledgerhq/hw-transport | 6.35.5 | Apache-2.0 |
| @ledgerhq/hw-transport | 6.35.5 | Apache-2.0 |
| @ledgerhq/hw-transport-mocker | 6.36.0 | Apache-2.0 |
| @ledgerhq/hw-transport-node-hid | 6.33.5 | Apache-2.0 |
| @ledgerhq/hw-transport-node-hid-noevents | 6.36.0 | Apache-2.0 |
| @ledgerhq/hw-transport-webhid | 6.36.0 | Apache-2.0 |
| @ledgerhq/live-env | 4.2.0 | Apache-2.0 |
| @ledgerhq/logs | 6.20.0 | Apache-2.0 |
| @ledgerhq/types-live | 6.134.0 | Apache-2.0 |
| @noble/ciphers | 1.3.0 | MIT |
| @noble/curves | 1.9.7 | MIT |
| @noble/curves | 1.9.1 | MIT |
| @noble/curves | 1.9.1 | MIT |
| @noble/hashes | 2.4.0 | MIT |
| @noble/hashes | 1.8.0 | MIT |
| @noble/hashes | 1.8.0 | MIT |
| @noble/hashes | 1.8.0 | MIT |
| @noble/hashes | 1.8.0 | MIT |
| @puppeteer/browsers | 2.7.0 | Apache-2.0 |
| @scure/base | 1.2.6 | MIT |
| @scure/base | 1.2.6 | MIT |
| @scure/bip32 | 1.7.0 | MIT |
| @scure/bip39 | 1.6.0 | MIT |
| @sinclair/typebox | 0.34.52 | MIT |
| @tootallnate/quickjs-emscripten | 0.23.0 | MIT |
| @trezor/protobuf | 10.0.1 | MIT |
| @trezor/protocol | 10.0.1 | MIT |
| @trezor/schema-utils | 10.0.1 | MIT |
| @trezor/transport-common | 10.0.1 | MIT |
| @trezor/type-utils | 10.0.1 | MIT |
| @trezor/utils | 10.0.1 | MIT |
| @types/node | 22.15.0 | MIT |
| @types/w3c-web-usb | 1.0.14 | MIT |
| @types/yauzl | 2.10.3 | MIT |
| abitype | 1.2.3 | MIT |
| agent-base | 6.0.2 | MIT |
| agent-base | 7.1.4 | MIT |
| agent-base | 7.1.4 | MIT |
| agent-base | 7.1.4 | MIT |
| agent-base | 7.1.4 | MIT |
| ansi-regex | 5.0.1 | MIT |
| ansi-styles | 4.3.0 | MIT |
| ast-types | 0.13.4 | MIT |
| asynckit | 0.4.0 | MIT |
| axios | 1.21.1 | MIT |
| b4a | 1.9.1 | Apache-2.0 |
| bare-buffer | 3.7.4 | Apache-2.0 |
| bare-events | 2.10.3 | Apache-2.0 |
| bare-fs | 4.8.8 | Apache-2.0 |
| bare-path | 3.1.3 | Apache-2.0 |
| bare-stream | 2.13.4 | Apache-2.0 |
| bare-url | 2.7.0 | Apache-2.0 |
| base64-js | 1.5.1 | MIT |
| basic-ftp | 5.3.1 | MIT |
| bignumber.js | 11.1.5 | MIT |
| bignumber.js | 9.3.1 | MIT |
| bindings | 1.5.0 | MIT |
| bl | 4.1.0 | MIT |
| bn.js | 5.2.5 | MIT |
| bn.js | 4.12.5 | MIT |
| brorand | 1.1.0 | MIT |
| buffer | 5.7.1 | MIT |
| buffer | 6.0.3 | MIT |
| buffer | 5.7.1 | MIT |
| buffer-crc32 | 0.2.13 | MIT |
| call-bind-apply-helpers | 1.0.2 | MIT |
| chownr | 1.1.4 | ISC |
| chromium-bidi | 0.11.0 | Apache-2.0 |
| cliui | 8.0.1 | ISC |
| color-convert | 2.0.1 | MIT |
| color-name | 1.1.4 | MIT |
| combined-stream | 1.0.8 | MIT |
| cross-fetch | 4.1.0 | MIT |
| data-uri-to-buffer | 6.0.2 | MIT |
| debug | 4.4.3 | MIT |
| decompress-response | 6.0.0 | MIT |
| deep-extend | 0.6.0 | MIT |
| degenerator | 5.0.1 | MIT |
| delayed-stream | 1.0.0 | MIT |
| detect-libc | 2.1.2 | Apache-2.0 |
| devtools-protocol | 0.0.1380148 | BSD-3-Clause |
| dunder-proto | 1.0.1 | MIT |
| eip55 | 2.1.1 | MIT |
| elliptic | 6.6.1 | MIT |
| emoji-regex | 8.0.0 | MIT |
| end-of-stream | 1.4.5 | MIT |
| es-define-property | 1.0.1 | MIT |
| es-errors | 1.3.0 | MIT |
| es-object-atoms | 1.1.2 | MIT |
| es-set-tostringtag | 2.1.0 | MIT |
| escalade | 3.2.0 | MIT |
| escodegen | 2.1.0 | BSD-2-Clause |
| esprima | 4.0.1 | BSD-2-Clause |
| estraverse | 5.3.0 | BSD-2-Clause |
| esutils | 2.0.3 | BSD-2-Clause |
| eventemitter3 | 5.0.1 | MIT |
| events | 3.3.0 | MIT |
| events-universal | 1.0.1 | Apache-2.0 |
| expand-template | 2.0.3 | (MIT OR WTFPL) |
| extract-zip | 2.0.1 | BSD-2-Clause |
| fake-indexeddb | 6.0.1 | Apache-2.0 |
| fast-fifo | 1.3.2 | MIT |
| fd-slicer | 1.1.0 | MIT |
| file-uri-to-path | 1.0.0 | MIT |
| follow-redirects | 1.16.3 | MIT |
| form-data | 4.0.6 | MIT |
| fs-constants | 1.0.0 | MIT |
| function-bind | 1.1.2 | MIT |
| get-caller-file | 2.0.5 | ISC |
| get-intrinsic | 1.3.0 | MIT |
| get-proto | 1.0.1 | MIT |
| get-stream | 5.2.0 | MIT |
| get-uri | 6.0.5 | MIT |
| github-from-package | 0.0.0 | MIT |
| gopd | 1.2.0 | MIT |
| has-symbols | 1.1.0 | MIT |
| has-tostringtag | 1.0.2 | MIT |
| hash.js | 1.1.7 | MIT |
| hasown | 2.0.4 | MIT |
| hmac-drbg | 1.0.1 | MIT |
| http-proxy-agent | 7.0.2 | MIT |
| https-proxy-agent | 5.0.1 | MIT |
| https-proxy-agent | 7.0.6 | MIT |
| https-proxy-agent | 7.0.6 | MIT |
| ieee754 | 1.2.1 | BSD-3-Clause |
| inherits | 2.0.4 | ISC |
| ini | 1.3.8 | ISC |
| ip-address | 10.7.7 | MIT |
| is-fullwidth-code-point | 3.0.0 | MIT |
| isows | 1.0.7 | MIT |
| js-sha3 | 0.8.0 | MIT |
| keccak | 3.0.4 | MIT |
| lodash | 4.18.1 | MIT |
| lru-cache | 7.18.3 | ISC |
| math-intrinsics | 1.1.0 | MIT |
| mime-db | 1.52.0 | MIT |
| mime-types | 2.1.35 | MIT |
| mimic-response | 3.1.0 | MIT |
| minimalistic-assert | 1.0.1 | ISC |
| minimalistic-crypto-utils | 1.0.1 | MIT |
| minimist | 1.2.8 | MIT |
| mitt | 3.0.1 | MIT |
| mkdirp-classic | 0.5.3 | MIT |
| ms | 2.1.3 | MIT |
| napi-build-utils | 2.0.0 | MIT |
| netmask | 2.1.2 | MIT |
| node-abi | 3.104.0 | MIT |
| node-addon-api | 6.1.0 | MIT |
| node-addon-api | 2.0.2 | MIT |
| node-addon-api | 3.2.1 | MIT |
| node-addon-api | 8.9.2 | MIT |
| node-fetch | 2.7.0 | MIT |
| node-gyp-build | 4.8.4 | MIT |
| node-hid | 2.1.2 | (MIT OR X11) |
| once | 1.4.0 | ISC |
| ox | 0.14.67 | MIT |
| pac-proxy-agent | 7.2.0 | MIT |
| pac-resolver | 7.0.1 | MIT |
| packages/cli | 0.0.1 | MIT |
| packages/core | 0.0.1 | MIT |
| packages/extension | 0.1.0 | MIT |
| packages/recovery | 0.0.1 | MIT |
| packages/recovery-app | 0.0.1 | MIT |
| packages/recovery-core | 0.0.1 | MIT |
| packages/signer-trezor | 0.0.1 | MIT |
| packages/signers-hw | 0.0.1 | MIT |
| packages/verifier | 0.0.1 | MIT |
| packages/wallet | 0.0.1 | MIT |
| pend | 1.2.0 | MIT |
| prebuild-install | 7.1.3 | MIT |
| progress | 2.0.3 | MIT |
| proxy-agent | 6.5.0 | MIT |
| proxy-from-env | 1.1.0 | MIT |
| proxy-from-env | 2.1.0 | MIT |
| pump | 3.0.4 | MIT |
| punycode | 2.3.1 | MIT |
| puppeteer-core | 24.1.0 | Apache-2.0 |
| rc | 1.2.8 | (BSD-2-Clause OR MIT OR Apache-2.0) |
| react | 19.3.1 | MIT |
| readable-stream | 3.6.2 | MIT |
| require-directory | 2.1.1 | MIT |
| rxjs | 7.8.2 | Apache-2.0 |
| safe-buffer | 5.2.1 | MIT |
| semver | 7.7.3 | ISC |
| semver | 7.7.3 | ISC |
| semver | 7.7.3 | ISC |
| semver | 7.8.5 | ISC |
| simple-concat | 1.0.1 | MIT |
| simple-get | 4.0.1 | MIT |
| smart-buffer | 4.2.0 | MIT |
| socks | 2.8.11 | MIT |
| socks-proxy-agent | 8.0.5 | MIT |
| source-map | 0.6.1 | BSD-3-Clause |
| streamx | 2.28.1 | MIT |
| string_decoder | 1.4.0 | MIT |
| string-width | 4.2.3 | MIT |
| strip-ansi | 6.0.1 | MIT |
| strip-json-comments | 2.0.1 | MIT |
| tar-fs | 3.1.4 | MIT |
| tar-fs | 2.1.6 | MIT |
| tar-stream | 3.3.0 | MIT |
| tar-stream | 2.2.0 | MIT |
| teex | 1.0.1 | MIT |
| tests/bundler | 0.1.0 | MIT |
| tests/extension | 0.1.0 | MIT |
| tests/hardware | 0.1.0 | MIT |
| tests/native | 0.1.0 | MIT |
| tests/recovery | 0.1.0 | MIT |
| tests/wallet | 0.1.0 | MIT |
| text-decoder | 1.2.7 | Apache-2.0 |
| through | 2.3.8 | MIT |
| tr46 | 5.1.1 | MIT |
| ts-mixer | 6.0.4 | MIT |
| tslib | 2.9.1 | 0BSD |
| tunnel-agent | 0.6.0 | Apache-2.0 |
| typed-query-selector | 2.12.4 | MIT |
| typescript | 5.9.3 | Apache-2.0 |
| unbzip2-stream | 1.4.3 | MIT |
| undici-types | 6.21.0 | MIT |
| usb | 2.9.0 | MIT |
| usb | 2.19.2 | MIT |
| util-deprecate | 1.0.2 | MIT |
| viem | 2.58.10 | MIT |
| webidl-conversions | 7.0.0 | BSD-2-Clause |
| whatwg-url | 14.2.0 | MIT |
| wrap-ansi | 7.0.0 | MIT |
| wrappy | 1.0.2 | ISC |
| ws | 8.23.1 | MIT |
| y18n | 5.0.8 | ISC |
| yargs | 17.7.3 | MIT |
| yargs-parser | 21.1.1 | ISC |
| yauzl | 2.10.0 | MIT |
| zod | 3.23.8 | MIT |

## Development and test tooling only (dev)

| Package | Version | Declared licence |
|---|---|---|
| @asamuzakjp/css-color | 3.2.0 | MIT |
| @csstools/color-helpers | 5.1.0 | MIT-0 |
| @csstools/css-calc | 2.1.4 | MIT |
| @csstools/css-color-parser | 3.1.0 | MIT |
| @csstools/css-parser-algorithms | 3.0.5 | MIT |
| @csstools/css-tokenizer | 3.0.4 | MIT |
| @esbuild/aix-ppc64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/android-arm | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/android-arm64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/android-x64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/darwin-arm64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/darwin-x64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/freebsd-arm64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/freebsd-x64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/linux-arm | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/linux-arm64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/linux-ia32 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/linux-loong64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/linux-mips64el | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/linux-ppc64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/linux-riscv64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/linux-s390x | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/linux-x64 | 0.25.0 | MIT |
| @esbuild/netbsd-arm64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/netbsd-x64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/openbsd-arm64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/openbsd-x64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/sunos-x64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/win32-arm64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/win32-ia32 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @esbuild/win32-x64 | 0.25.0 | MIT (esbuild platform binary; see esbuild) |
| @ledgerhq/devices | 8.16.0 | Apache-2.0 |
| @ledgerhq/hw-transport | 6.35.5 | Apache-2.0 |
| @ledgerhq/hw-transport-webusb | 6.35.0 | Apache-2.0 |
| @types/chrome | 0.0.326 | MIT |
| @types/filesystem | 0.0.36 | MIT |
| @types/filewriter | 0.0.33 | MIT |
| @types/har-format | 1.2.16 | MIT |
| agent-base | 7.1.4 | MIT |
| cssstyle | 4.6.0 | MIT |
| data-urls | 5.0.0 | MIT |
| decimal.js | 10.6.0 | MIT |
| entities | 6.0.1 | BSD-2-Clause |
| esbuild | 0.25.0 | MIT |
| html-encoding-sniffer | 4.0.0 | MIT |
| https-proxy-agent | 7.0.6 | MIT |
| iconv-lite | 0.6.3 | MIT |
| is-potential-custom-element-name | 1.0.1 | MIT |
| jsdom | 26.1.0 | MIT |
| lru-cache | 10.4.3 | ISC |
| nwsapi | 2.2.28 | MIT |
| parse5 | 7.3.0 | MIT |
| rrweb-cssom | 0.8.0 | MIT |
| safer-buffer | 2.1.2 | MIT |
| saxes | 6.0.0 | ISC |
| semver | 7.7.3 | ISC |
| symbol-tree | 3.2.4 | MIT |
| tldts | 6.1.86 | MIT |
| tldts-core | 6.1.86 | MIT |
| tough-cookie | 5.1.2 | BSD-3-Clause |
| w3c-xmlserializer | 5.0.0 | MIT |
| whatwg-encoding | 3.1.1 | MIT |
| whatwg-mimetype | 4.0.0 | MIT |
| xml-name-validator | 5.0.0 | Apache-2.0 |
| xmlchars | 2.2.0 | MIT |

