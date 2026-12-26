# Licence verification for recovery.html (R6)

**Status: applied in the release.** The verified texts below are the content of `scripts/notices-supplement.json`, which `scripts/notices.mjs` merges into the recovery page's notices (visible `Licences` section and HTML comment). Items marked UNRESOLVED / DISCREPANCY remain unresolved and are stated as such in the page and in `THIRD_PARTY_LICENSES.md`.

Scope: the installed dependency tree of the exact release commit and the built page `packages/recovery-app/dist/recovery.html`. Upstream sources were fetched on 2026-12-26 from raw.githubusercontent.com, api.github.com and registry.npmjs.org (public URLs only) by an automated review agent; the release builder independently re-fetched and checked, byte for byte, the licence sections of elliptic 6.6.1, hash.js 1.1.7, hmac-drbg 1.0.1 and minimalistic-crypto-utils 1.0.1, the Buf Technologies copyright line and the Google header in `@bufbuild/protobuf` 2.17.0, and the Ledger root `LICENSE.txt` and package.json (`MIT AND Apache-2.0`) at the cited tags, and confirmed that ts-libs has no LICENSE file at `@ledgerhq/logs@6.20.0` (the other checks are the agent's). Licence blocks below were inserted by script from the fetched files (byte-faithful, trailing newline trimmed). Fence marker is `~~~~`.

Legend: **[F]** = fetched upstream or read from installed files; **[I]** = my inference (always labelled).

## 0. Summary table

| Item | Package@version | Finding | Status | Source (URL @ tag/commit) |
|---|---|---|---|---|
| A | `@ethersproject/signing-key@5.8.0` | Own licence MIT, "Copyright (c) 2019 Richard Moore" (package.json + LICENSE.md, identical to ethers.js v5.8.0 file). Its `lib.esm/elliptic.js` (62248 bytes, no licence header, no copyright line) is a rollup of elliptic 6.6.1 plus inlined copies of `minimalistic-crypto-utils`, `hmac-drbg`, `minimalistic-assert`, `inherits` (browser shim); `brorand` is NOT embedded (stubbed to throw); `bn.js` and `hash.js` are imported, not embedded. | VERIFIED | https://github.com/ethers-io/ethers.js @ v5.8.0 (packages/signing-key) |
| A | elliptic 6.6.1 | MIT. The repo has NO LICENSE file at v6.6.1; the licence and copyright line are in README.md: "Copyright Fedor Indutny, 2014." (not "(c) 2014 ...") | VERIFIED | https://github.com/indutny/elliptic @ v6.6.1 (9b77436a59cc35eccf4ffb848259c8762a492ee7), README.md; package.json `"license": "MIT"` |
| A | hmac-drbg 1.0.1 (inlined) | MIT, README: "Copyright Fedor Indutny, 2017." No LICENSE file upstream | VERIFIED | https://github.com/indutny/hmac-drbg @ v1.0.1 (2592375270a7a689d3752a6ba7235a47eb234d15) README.md |
| A | minimalistic-crypto-utils 1.0.1 (inlined) | MIT, README: "Copyright Fedor Indutny, 2017." No LICENSE file upstream | VERIFIED | https://github.com/indutny/minimalistic-crypto-utils @ v1.0.1 README.md |
| A | minimalistic-assert 1.0.1, inherits 2.0.4 (inlined shims) | ISC; both are also separately bundled packages whose LICENSE files are already in the page notices; upstream LICENSE byte-identical to installed | VERIFIED (already covered) | https://github.com/calvinmetcalf/minimalistic-assert @ v1.0.1; https://github.com/isaacs/inherits @ v2.0.4 |
| B | `@ledgerhq/devices@8.16.0`, `errors@6.37.0`, `hw-app-eth@7.14.1`, `hw-transport@6.35.5`, `hw-transport-webhid@6.36.0` | package.json `license: Apache-2.0` AND shipped LICENSE.txt = MIT text (all five byte-identical, md5 1486c878c4cc24732b18d2363130f01a). Upstream repo root LICENSE.txt = same MIT text; root package.json `"license": "MIT AND Apache-2.0"`; `libs/ledgerjs/LICENSE` = Apache-2.0 template with NO copyright holder filled in; `libs/ledgerjs/README.md` badge says Apache 2.0, root README says "most of them are under the MIT licence". The registry has declared Apache-2.0 for every published version ever. | DISCREPANCY / UNRESOLVED which single licence applies; conservative dual reproduction proposed | see section B |
| C | `@bufbuild/protobuf@2.17.0` | No licence file installed. Apache-2.0 for the library (repo LICENSE: "Copyright 2021-2026 Buf Technologies, Inc."); BSD-3-Clause applies to the code derived from Google protobuf in `wire/varint` ("Copyright 2008 Google Inc."). No NOTICE file upstream. | VERIFIED | https://github.com/bufbuild/protobuf-es @ v2.17.0 (LICENSE; packages/protobuf/src/wire/varint.ts) |
| C | `@ethersproject/logger@5.8.0` | No licence file installed or in the package dir upstream; MIT per package.json; the repo root LICENSE.md at v5.8.0 (Richard Moore 2019) is the covering text | VERIFIED (covering text is the repo-root file) | https://github.com/ethers-io/ethers.js @ v5.8.0 |
| C | `@ledgerhq/domain-service@1.10.1`, `evm-tools@2.1.1`, `live-env@4.2.0`, `logs@6.20.0` | No licence file installed. Upstream repo LedgerHQ/ts-libs has NO LICENSE file at the tags (root or package) and no copyright holder anywhere; only package.json `Apache-2.0` (and README of logs: "Apache-2.0"). | UNRESOLVED (copyright holder not establishable); Apache-2.0 text available | https://github.com/LedgerHQ/ts-libs @ tags `@ledgerhq/<pkg>@<ver>` |
| C | `@trezor/transport-common@10.0.1` | No licence file installed, and none upstream either (dir has CHANGELOG, src, package.json...). package.json `MIT` at npm gitHead 2ee7bd06. Sibling packages (utils, protobuf, protocol, schema-utils, type-utils) ship an identical MIT LICENSE.md "Copyright (c) Trezor Company s.r.o."; the monorepo root LICENSE.md is NOT MIT (T-RSL, see D). | VERIFIED for licence name; copyright line is by sibling inference [I] | https://github.com/trezor/trezor-suite @ 2ee7bd0636889196bab33e6069e2736393a58f3c |
| C | `hash.js@1.1.7` | No licence file installed or upstream. MIT, README: "Copyright Fedor Indutny, 2014." | VERIFIED | https://github.com/indutny/hash.js @ v1.1.7 README.md |
| D | rest of the bundle | All 47 other rows of the R6 section 6 table: installed licence text matches the declared licence. No non-permissive licence in the bundle. Trezor: the six bundled `@trezor/*` 10.0.1 packages are MIT. | VERIFIED (installed files) | installed files; trezor-suite @ 2ee7bd06 |
| E | THIRD_PARTY_LICENSES.md | Several wrong/misleading statements, see section E | DISCREPANCY | repo file |

Two further points found on the way:
* The previous review's copyright lines were wrong: elliptic is "Copyright Fedor Indutny, 2014." (not "(c) 2014"); `@bufbuild/protobuf` is Buf Technologies (Apache part) and **Google Inc. 2008** (BSD part), not "Google LLC"; "Copyright Ledger SAS" for the four ts-libs packages has no upstream support.
* The Ledger packages named in the task as 8.16.0 / 6.35.5 are the nested copies (under `@ledgerhq/hw-transport-webhid/node_modules/@ledgerhq/`). The top-level `@ledgerhq/devices@8.19.0` and `@ledgerhq/hw-transport@6.37.0` are not in the built page [F: page notices list devices 8.16.0 and hw-transport 6.35.5 only]. Those two (ts-libs) also have no LICENSE file installed.

---

## A. Vendored elliptic in `@ethersproject/signing-key`

### A.1 What the file is [F, from the installed file]

`node_modules/@ethersproject/signing-key/lib.esm/elliptic.js` (version 5.8.0, package.json `"license": "MIT"`, dependency `"elliptic": "6.6.1"` exact pin). Structure (line numbers in that file):
* line 1-2: `import BN from 'bn.js'; import hash from 'hash.js';` (external, bundled as packages; both have notices: bn.js has LICENSE, hash.js does not, see C).
* 47-57 `minimalisticAssert` (= minimalistic-assert 1.0.1, ISC)
* 59-118 `utils_1` (toArray/zero2/toHex/encode: identical to minimalistic-crypto-utils 1.0.1 `lib/utils.js` [F: diffed against installed package; only a closing line differs due to rollup wrapping])
* 120-247 `utils_1$1` (elliptic's `lib/elliptic/utils.js`: getNAF, getJSF, cachedProperty, parseBytes, intFromLE)
* 248-1594 elliptic `curve/base.js` and `curve/short.js`; 626-660 `inherits_browser` (= inherits 2.0.4 `inherits_browser.js`, ISC)
* 1595-1815 `curve`, `curves` (secp256k1 only; precomputed table stubbed `/*RicMoo:ethers:require(./precomputed/secp256k1)*/(null).crash()`)
* 1818-1930 `HmacDRBG` (= hmac-drbg 1.0.1 `lib/hmac-drbg.js`, diffed: only identifier renames from rollup)
* 1933-2506 elliptic `ec/key.js`, `ec/signature.js`, `ec/index.js` (diffed against installed elliptic 6.6.1 `ec/index.js`: only rollup renames)
* 2234 and 2514: `elliptic.rand = /*RicMoo:ethers:require(brorand)*/(function(){ throw new Error('unsupported'); })` so **brorand is not embedded**.
* 2512: `elliptic.version = ... { version: "6.6.1" }`. eddsa, edwards, mont: stubbed to `null`.
* The file contains no licence or copyright header at all [F: `grep -i -E "licen|copyright"` finds nothing]. The marker `/*RicMoo:ethers:...*/` shows it was generated by the ethers v5 build tooling from the elliptic package (the generator script itself was not located: the admin/ listing at ethers.js v5.8.0 could not be retrieved; not needed for the attribution).
* ethers.js repo at v5.8.0: `packages/signing-key/package.json` pins `"elliptic": "6.6.1"` and `"hash.js": "1.1.7"`, `"license": "MIT"`; `packages/signing-key/LICENSE.md` and repo-root `LICENSE.md` are byte-identical to the installed LICENSE.md (md5 14d49e4e4efba69c163a607de61772e4). Neither mentions elliptic.

Embedded third-party libraries and versions (all [F] except the version of the inlined copies of the small libs, which is **[I] taken from elliptic 6.6.1's declared dependency ranges** `hmac-drbg ^1.0.1`, `minimalistic-crypto-utils ^1.0.1`, `minimalistic-assert ^1.0.1`, `inherits ^2.0.4` and from the installed versions 1.0.1 / 1.0.1 / 1.0.1 / 2.0.4, whose code I diffed):

| Library | Version | Licence | Copyright line upstream | Notice already in page? |
|---|---|---|---|---|
| elliptic | 6.6.1 | MIT | Copyright Fedor Indutny, 2014. | NO |
| hmac-drbg | 1.0.1 | MIT | Copyright Fedor Indutny, 2017. | NO |
| minimalistic-crypto-utils | 1.0.1 | MIT | Copyright Fedor Indutny, 2017. | NO |
| minimalistic-assert | 1.0.1 | ISC | Copyright 2015 Calvin Metcalf | yes (bundled package) |
| inherits (browser shim) | 2.0.4 | ISC | Copyright (c) Isaac Z. Schlueter | yes (bundled package) |

`@ethersproject/signing-key` itself: MIT, "Copyright (c) 2019 Richard Moore" (already in the page via its LICENSE.md).

### A.2 Text to add (upstream README "LICENSE" sections, verbatim)

elliptic 6.6.1: https://raw.githubusercontent.com/indutny/elliptic/v6.6.1/README.md (section "#### LICENSE"; there is no LICENSE file at that tag; the installed `elliptic/README.md` is byte-identical to it):

~~~~
This software is licensed under the MIT License.

Copyright Fedor Indutny, 2014.

Permission is hereby granted, free of charge, to any person obtaining a
copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the
following conditions:

The above copyright notice and this permission notice shall be included
in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN
NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE
USE OR OTHER DEALINGS IN THE SOFTWARE.
~~~~

hmac-drbg 1.0.1: https://raw.githubusercontent.com/indutny/hmac-drbg/v1.0.1/README.md (section "#### LICENSE"; installed README identical; no LICENSE file upstream):

~~~~
This software is licensed under the MIT License.

Copyright Fedor Indutny, 2017.

Permission is hereby granted, free of charge, to any person obtaining a
copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the
following conditions:

The above copyright notice and this permission notice shall be included
in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN
NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE
USE OR OTHER DEALINGS IN THE SOFTWARE.
~~~~

minimalistic-crypto-utils 1.0.1: https://raw.githubusercontent.com/indutny/minimalistic-crypto-utils/v1.0.1/README.md (section "#### LICENSE"; installed README identical):

~~~~
This software is licensed under the MIT License.

Copyright Fedor Indutny, 2017.

Permission is hereby granted, free of charge, to any person obtaining a
copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the
following conditions:

The above copyright notice and this permission notice shall be included
in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN
NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE
USE OR OTHER DEALINGS IN THE SOFTWARE.
~~~~

minimalistic-assert 1.0.1 (ISC; already printed in the page from the installed file; upstream https://raw.githubusercontent.com/calvinmetcalf/minimalistic-assert/v1.0.1/LICENSE is byte-identical to the installed file):

~~~~
Copyright 2015 Calvin Metcalf

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE
OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.
~~~~

inherits 2.0.4 (ISC; https://raw.githubusercontent.com/isaacs/inherits/v2.0.4/LICENSE byte-identical to installed):

~~~~
The ISC License

Copyright (c) Isaac Z. Schlueter

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.
~~~~

`@ethersproject/signing-key` / ethers v5 (https://raw.githubusercontent.com/ethers-io/ethers.js/v5.8.0/LICENSE.md and packages/signing-key/LICENSE.md, identical to the installed LICENSE.md):

~~~~
MIT License

Copyright (c) 2019 Richard Moore

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
~~~~

---

## B. Five Ledger packages: declared Apache-2.0, shipped MIT text

### B.1 Installed [F]
All five: package.json `"license": "Apache-2.0"`, `LICENSE.txt` = MIT, identical md5 `1486c878c4cc24732b18d2363130f01a`. Installed versions confirmed: devices 8.16.0 and hw-transport 6.35.5 (nested under hw-transport-webhid), errors 6.37.0, hw-app-eth 7.14.1, hw-transport-webhid 6.36.0. Their package.json `repository` is https://github.com/LedgerHQ/ledger-live.git; `gitHead` of four of them is `dd0dea64b58e5a9125c8a422dcffd29e5ef6abec`, which does not exist in the public repository (GitHub returns 404 for that commit; the release tags below do exist).

### B.2 Upstream, read at the release tags [F]
Tags `@ledgerhq/errors@6.37.0`, `@ledgerhq/hw-transport@6.35.5`, `@ledgerhq/devices@8.16.0`, `@ledgerhq/hw-transport-webhid@6.36.0` all resolve to commit 782f01be6c85e51cb55bd2c22dba091686bdc888; `@ledgerhq/hw-app-eth@7.14.1` to c6c2e916fac6ee296080f07ff919e5afcf25dbd1 (repo https://github.com/LedgerHQ/ledger-live).
* Root `LICENSE.txt` at each tag: MIT, "Copyright (c) 2017-present Ledger https://www.ledger.com/", byte-identical to what is shipped in the npm packages.
* Root `package.json` at tag `@ledgerhq/errors@6.37.0`, line 4: `"license": "MIT AND Apache-2.0"`.
* The package directories in the repo (`libs/ledgerjs/packages/errors`, `.../hw-app-eth`) contain NO LICENSE file at the tag; the published `LICENSE.txt` is therefore the root file added at publish time [I: the npm pack evidently takes it from the monorepo root].
* Package `package.json` at the tags: `"license": "Apache-2.0"` (errors 6.37.0, hw-transport 6.35.5, devices 8.16.0, webhid 6.36.0 and hw-app-eth 7.14.1 each read).
* `libs/ledgerjs/LICENSE` at the tag: Apache-2.0 text, but the appendix still reads `Copyright {yyyy} {name of copyright owner}` (unfilled template, with `{}` instead of the canonical `[]`; md5 fa818a259cbed7ce8bc2a22d35a464fc). No copyright holder is named in it.
* `libs/ledgerjs/README.md`: licence badge "Apache 2.0". Root `README.md` "License" section: "Please check each project `LICENSE` file, most of them are under the MIT license." These two statements contradict each other for the ledgerjs directory.
* No NOTICE file at any of the tags (404 for NOTICE at root).
* Source files: no per-file copyright headers in the installed Ledger packages [F: grep over src/ finds none].
* Archived predecessor repo https://github.com/LedgerHQ/ledgerjs (archived, GitHub licence detection: Apache-2.0); its LICENSE has md5 fa818a259cbed7ce8bc2a22d35a464fc, i.e. the same unfilled template.

### B.3 History: how the discrepancy arose, and which way [F]
* npm packuments (`https://registry.npmjs.org/@ledgerhq/<pkg>`): the `license` field is `Apache-2.0` in EVERY published version of all five packages from their first publication (checked every version: devices 476, errors 405, hw-app-eth 1320, hw-transport 588, hw-transport-webhid 425 versions; no change, never MIT).
* Tarball contents (sampled across all versions, then bisected for errors): until early 2023 the packages shipped `LICENSE` = the Apache-2.0 template (identical md5 to the repo file) or no licence file; `@ledgerhq/errors@6.12.5` (2023-05-09) shipped none; `6.16.1` (2023-12-12) is the first to ship `LICENSE.txt` = MIT, and every later version does (hw-transport 6.31.0 2024-06-18, hw-app-eth 6.35.5 2024-02-19 likewise). So the direction of change was Apache-2.0 text (until 2022/23) -> no file -> MIT text; the package.json declaration never changed.
* Cause: ledger-live commit 26060dbf570ce486e49aafb6259c3f2414ce80e1 "chore: add licence" (2023-11-10), merged as PR https://github.com/LedgerHQ/ledger-live/pull/5389 "LIVE-10117: Add license to Ledger Live repo" (merged 2023-11-16; changed files: `LICENSE.txt` (+21 lines, the MIT text) and the root `package.json` licence field). No issue or commit discussing the package-level Apache-2.0 vs MIT mismatch was found (searched issues of LedgerHQ/ledger-live for "license MIT Apache" and "LICENSE.txt").
* The same repo's later PR https://github.com/LedgerHQ/ledger-live/pull/17481 "chore(wallet-cli): ship Apache-2.0 LICENSE in tarballs" shows that Ledger treats licensing per package, but says nothing about the five ledgerjs packages.
* Newer ts-libs releases (`@ledgerhq/hw-transport@6.37.1`, 2026-12-04, repo https://github.com/LedgerHQ/ts-libs) declare Apache-2.0 and ship no licence file at all.

### B.4 Conclusion
**The applicable terms cannot be established with confidence.** Evidence for Apache-2.0: every package.json and registry record, the ledgerjs README badge, the unfilled Apache LICENSE in `libs/ledgerjs`, and all pre-2023 tarballs. Evidence for MIT: the repository-root LICENSE.txt that is shipped inside the packages and states a copyright holder (Ledger), the root README. The root package.json says "MIT AND Apache-2.0", which suggests Ledger itself regards both as applying to the repository, but does not say which applies to which package. I do not choose a reading.

Conservative way to comply with both readings:
1. Reproduce the MIT licence text with its copyright line (the installed LICENSE.txt, as the notices already do): satisfies MIT ("Copyright (c) 2017-present Ledger https://www.ledger.com/").
2. Also reproduce the full Apache-2.0 text once for these packages (Apache-2.0 section 4(a): give recipients a copy of the licence) and retain the notices. There is no NOTICE file (4(d) not triggered) and no per-file copyright notices in the sources to retain (4(c)). The only upstream copyright line that exists for these packages is the MIT one above; no copyright holder is named in the Apache template, so do not invent one.
3. State plainly in the notices that package.json declares Apache-2.0 while the shipped file is MIT.

Exact upstream MIT text (https://raw.githubusercontent.com/LedgerHQ/ledger-live/%40ledgerhq%2Ferrors%406.37.0/LICENSE.txt, same at the other tags; identical to installed):

~~~~
The MIT License

Copyright (c) 2017-present Ledger https://www.ledger.com/

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
~~~~

Apache-2.0 text as published by Ledger (https://raw.githubusercontent.com/LedgerHQ/ledger-live/%40ledgerhq%2Ferrors%406.37.0/libs/ledgerjs/LICENSE; note the unfilled `{yyyy} {name of copyright owner}` appendix, which is boilerplate, not a copyright claim). The canonical text is https://www.apache.org/licenses/LICENSE-2.0.txt (fetched; differs from the Ledger copy only in the appendix brackets `[]` vs `{}` and a leading/trailing blank line):

~~~~
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "{}"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright {yyyy} {name of copyright owner}

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
~~~~

---

## C. Eight bundled packages without a licence file

Installed directories verified [F]: none of the eight contains LICENSE/COPYING/NOTICE (listings: `@bufbuild/protobuf`: README.md dist package.json; `@ethersproject/logger`: README.md lib lib.esm package.json src.ts; the four ledger libs: CHANGELOG.md README.md lib lib-es package.json src [live-env also MIGRATION.md]; `@trezor/transport-common`: CHANGELOG.md lib package.json; `hash.js`: README.md lib package.json test).

### C.1 `@bufbuild/protobuf@2.17.0` (declared `(Apache-2.0 AND BSD-3-Clause)`, matches upstream package.json at v2.17.0) [F]
* Upstream https://github.com/bufbuild/protobuf-es @ v2.17.0: root `LICENSE` is Apache-2.0 with the appendix filled in: `Copyright 2021-2026 Buf Technologies, Inc.` No NOTICE file (root and packages/protobuf: 404); packages/protobuf has no LICENSE of its own.
* BSD-3-Clause part: `packages/protobuf/src/wire/varint.ts` (shipped as `dist/{esm,cjs}/wire/varint.js`) carries a header "Copyright 2008 Google Inc. All rights reserved." with the full BSD-3-Clause text; the functions are derived from Google's protobuf JS runtime. These are the only files mentioning it (`wire/varint.js` and `wire/varint.d.ts` in dist/esm). The installed header is byte-identical to the upstream v2.17.0 source header. Because the build uses `legalComments: 'none'` and the bundle is minified, this header does not survive into recovery.html, so it must be in the notices.
* The Apache-2.0 text is the canonical text with `Copyright 2021-2026 Buf Technologies, Inc.` in the appendix:

~~~~
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright 2021-2026 Buf Technologies, Inc.

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
~~~~

BSD-3-Clause header of the Google-derived code (verbatim, from https://raw.githubusercontent.com/bufbuild/protobuf-es/v2.17.0/packages/protobuf/src/wire/varint.ts lines 1-27 and from the installed dist/esm/wire/varint.js):

~~~~
// Copyright 2008 Google Inc.  All rights reserved.
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are
// met:
//
// * Redistributions of source code must retain the above copyright
// notice, this list of conditions and the following disclaimer.
// * Redistributions in binary form must reproduce the above
// copyright notice, this list of conditions and the following disclaimer
// in the documentation and/or other materials provided with the
// distribution.
// * Neither the name of Google Inc. nor the names of its
// contributors may be used to endorse or promote products derived from
// this software without specific prior written permission.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
// "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
// LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
// A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
// OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
// SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
// LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
// DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
// THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
// (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
// OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
//
// Code generated by the Protocol Buffer compiler is owned by the owner
// of the input file used when generating it.  This code is not
// standalone and requires a support library to be linked with it.  This
// support library is itself covered by the above license.
~~~~

### C.2 `@ethersproject/logger@5.8.0` (MIT) [F]
https://github.com/ethers-io/ethers.js @ v5.8.0: `packages/logger/` contains .npmignore README.md lib.esm lib package.json src.ts tsconfig.json (no licence file); package.json `"license": "MIT"`; package README: "MIT License."; the repo-root `LICENSE.md` (printed in A.2: "Copyright (c) 2019 Richard Moore") is the covering text. The same text is already printed in the page for the other @ethersproject packages.

### C.3 `@ledgerhq/domain-service@1.10.1`, `evm-tools@2.1.1`, `live-env@4.2.0`, `logs@6.20.0` (declared Apache-2.0) [F]
Repo https://github.com/LedgerHQ/ts-libs (package.json repository for all four). Tags read: `@ledgerhq/domain-service@1.10.1` and `@ledgerhq/evm-tools@2.1.1` -> commit ee6443dcf742f07f1c27bf9ac740f3d58a4f8346; `@ledgerhq/live-env@4.2.0` and `@ledgerhq/logs@6.20.0` -> fb31a5a9ee39dbacbe6645272abad529c4e6d302. At each tag: package.json (`libs/<name>/package.json`) `"license": "Apache-2.0"`, version matches; no LICENSE, LICENSE.txt, LICENSE.md or NOTICE at the repo root or in the package directory (all 404; root listing shows no licence file; GitHub reports `license: null` for the repository); root package.json has no licence field; `logs` README says "Apache-2.0". No copyright header in the installed sources.
Result: the licence is Apache-2.0 per package.json, but **no copyright holder is stated anywhere upstream, and no licence text is distributed by upstream**. UNRESOLVED: the copyright line. I cannot confirm "Copyright Ledger SAS"; that was from memory and is not supported. What can be reproduced faithfully: the Apache-2.0 text (printed in B.4 as published by Ledger, or the canonical text) and a note "declared Apache-2.0 in package.json; upstream https://github.com/LedgerHQ/ts-libs publishes no licence file or copyright notice at this tag". The only Ledger copyright statement in existence is the MIT line "Copyright (c) 2017-present Ledger https://www.ledger.com/" for the ledger-live packages; applying it to ts-libs packages would be an inference [I] and I do not recommend writing it as fact. Ask Ledger (or accept the stated gap).

### C.4 `@trezor/transport-common@10.0.1` (declared MIT) [F]
npm registry gitHead for `@trezor/transport-common@10.0.1` is `2ee7bd0636889196bab33e6069e2736393a58f3c` (same gitHead for `@trezor/utils|protobuf|protocol|schema-utils|type-utils@10.0.1`). https://github.com/trezor/trezor-suite @ that commit: `packages/transport-common/` = CHANGELOG.md eslint.config.mjs jest.config.cjs jest.config.fuzz.cjs package.json src tsconfig.json tsconfig.lib.json; package.json version 10.0.1, `"license": "MIT"`; no LICENSE file (the same holds at tags v26.10.1 and v26.12.1, which also carry 10.0.1). The five sibling packages have a `LICENSE.md` at that commit, byte-identical to each other and to the installed files (md5 8dd4d45c5644f12991b36baaff6204b2). The monorepo root `LICENSE.md` is the Trezor Reference Source License (T-RSL), not MIT. So: the package's own declaration is MIT and no copyright holder is stated for this package specifically; "Copyright (c) Trezor Company s.r.o." is the line the sibling packages from the same commit carry [I: applying it to transport-common is an inference from siblings, high confidence but not stated upstream]. Text (sibling file https://raw.githubusercontent.com/trezor/trezor-suite/2ee7bd0636889196bab33e6069e2736393a58f3c/packages/utils/LICENSE.md; already printed in the page under the siblings):

~~~~
MIT License

Copyright (c) Trezor Company s.r.o.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
~~~~

### C.5 `hash.js@1.1.7` (declared MIT) [F]
https://github.com/indutny/hash.js @ v1.1.7: no LICENSE file at the tag; package.json `"license": "MIT"`, version 1.1.7; README.md (identical to installed) section "#### LICENSE":

~~~~
This software is licensed under the MIT License.

Copyright Fedor Indutny, 2014.

Permission is hereby granted, free of charge, to any person obtaining a
copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the
following conditions:

The above copyright notice and this permission notice shall be included
in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN
NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE
USE OR OTHER DEALINGS IN THE SOFTWARE.
~~~~

---

## D. Rest of the bundle

Method: parsed the 60-row table in `DEPENDENCY_REVIEW.md` section 6, located each name@version in the installed tree, classified the text of every LICENSE/COPYING/NOTICE file by content (not by name), and compared with the declared `license` field. Result [F]: for all rows with a licence file, text and declaration agree (MIT rows contain the MIT permission text, ISC rows the ISC text, `ieee754` BSD-3-Clause text, no row differs) except the five Ledger packages (B). The rows without a file are exactly the eight in C. Copyright lines seen (informational): @adraffy/ens-normalize "Copyright (c) 2021 Andrew Raffensperger"; @ethersproject/* "Copyright (c) 2019 Richard Moore"; @noble/* and @scure/base "Copyright (c) 2022 Paul Miller (https://paulmillr.com)" (@noble/ciphers' file additionally carries "Copyright (c) 2016 Thomas Pornin"); @scure/bip32|bip39 "Copyright (c) 2022 Patricio Palladino, Paul Miller (paulmillr.com)"; @sinclair/typebox "Copyright (c) 2017-2026 Haydn Paterson"; @trezor/* "Copyright (c) Trezor Company s.r.o."; abitype "weth, LLC"; viem/isows "weth, LLC"; ox "wevm"; base64-js 2014 Jameson Little; bignumber.js Michael Mclaughlin; bn.js "Copyright Fedor Indutny, 2015."; buffer Feross Aboukhadijeh; cross-fetch Leonardo Quixada; eventemitter3 Arnout Kazemier; events Joyent; ieee754 "Copyright 2008 Fair Oaks Labs, Inc."; inherits/semver Isaac Z. Schlueter; js-sha3 Chen, Yi-Cyuan; minimalistic-assert Calvin Metcalf; ts-mixer Tanner Nielsen.

Trezor: the page bundles `@trezor/protobuf`, `protocol`, `schema-utils`, `transport-common`, `type-utils`, `utils`, all 10.0.1, all `"license": "MIT"`, five with LICENSE.md MIT "Copyright (c) Trezor Company s.r.o.", `transport-common` without file (C.4). `@trezor/connect*` is not in the page notices (build notices list only the six above) [F]. The trezor-suite monorepo root licence is the Trezor Reference Source License (T-RSL; "Reference use ... specifically excludes the right to distribute the software outside of your company", fetched from https://raw.githubusercontent.com/trezor/trezor-suite/develop/LICENSE.md and at 2ee7bd06). That is NOT permissive, but it is the licence of the repository root/other packages, not of the six bundled packages (each has its own MIT declaration and, for five, an MIT file). Residual risk [I]: the repo-level T-RSL and the per-package MIT declaration are in tension for any package that does not ship its own MIT file, notably `transport-common`; the only evidence for MIT there is its package.json. Flag this for the maintainer; it does not change the attribution text.

Non-permissive licence anywhere in the bundle: none found. Compound/dual: `@bufbuild/protobuf` (Apache-2.0 AND BSD-3-Clause) and the Ledger ambiguity (B).

---

## E. THIRD_PARTY_LICENSES.md (`THIRD_PARTY_LICENSES.md`, generated by `scripts/third-party-licenses.mjs`; edit the generator or its static section, not just the output)

Wrong, missing or misleading statements (quoted):

1. Paragraph "Distributing built artifacts": "Some installed packages ship no licence file (for example the `@trezor/*` 10.0.1 packages and `@noble/hashes`): the notices then state the licence declared in `package.json` and the upstream repository, and a release owner should confirm the exact copyright line upstream before distributing." Wrong: five of six `@trezor/*` packages and `@noble/hashes` DO ship a LICENSE file; the packages that do not are the eight in C. Also "the notices then state ... the upstream repository" is only true of the repository URL.
2. "Notes on specific components" bullet "Trezor transport stack": "The installed npm packages do not ship a separate LICENSE file; the licence is taken from their `package.json` and from the upstream monorepo". Wrong: only `@trezor/transport-common` lacks a file. And the upstream monorepo root is T-RSL, not MIT; the MIT comes from per-package declarations/LICENSE.md.
3. Bullet "Ledger": "`@ledgerhq/*` transport and Ethereum app libraries declare **Apache-2.0**." Misleading: it omits that five bundled packages ship an MIT LICENSE.txt, that upstream does not make clear which applies (B), and that four (domain-service, evm-tools, live-env, logs) have no licence file or copyright holder upstream (C.3).
4. Bullet "`@bufbuild/protobuf`": "Apache-2.0 AND BSD-3-Clause." Incomplete: no statement of where each applies (BSD-3 = Google protobuf-derived varint code, "Copyright 2008 Google Inc."; Apache = rest, "Copyright 2021-2026 Buf Technologies, Inc.").
5. Table "Packages that may be bundled into shipped artifacts": rows `elliptic | 6.6.1 | MIT`, `brorand | 1.1.0`, `hmac-drbg | 1.0.1`, `minimalistic-crypto-utils | 1.0.1` suggest these packages are bundled as packages; the page contains copies of elliptic, hmac-drbg and minimalistic-crypto-utils vendored inside `@ethersproject/signing-key` (brorand is not embedded), and there is no statement about the vendored copy or its copyright lines. Also rows `@ledgerhq/devices 8.19.0` and `@ledgerhq/hw-transport 6.37.0` are not in recovery.html (the page bundles 8.16.0 / 6.35.5).
6. The page's own generated notice for the no-file packages says "the licence above is taken from its package.json. See the upstream repository for the copyright holder's notice." It reproduces neither licence text nor copyright line for the eight packages. (`scripts/notices.mjs` generates it; changed in the release.)

Proposed replacement text (all facts as established above; items marked UNRESOLVED stay marked):

~~~~
## Distributing built artifacts

This inventory lists licence *names*. MIT, BSD and Apache-2.0 also require the copyright and licence **text** to accompany redistributed copies. The bundled artifacts therefore generate and ship their own notices from the packages esbuild actually bundled (`scripts/notices.mjs`), supplemented by the static entries in the section "Notices that cannot be taken from the installed packages" below. Eight bundled packages ship no licence file (`@bufbuild/protobuf`, `@ethersproject/logger`, `@ledgerhq/domain-service`, `@ledgerhq/evm-tools`, `@ledgerhq/live-env`, `@ledgerhq/logs`, `@trezor/transport-common`, `hash.js`); for these the text was taken from the upstream repository at the matching release (see that section). Source-only consumption of this repository does not redistribute these packages.

## Notes on specific components

* **Vendored elliptic.** `@ethersproject/signing-key@5.8.0` (MIT, Copyright (c) 2019 Richard Moore) embeds, in `lib.esm/elliptic.js`, elliptic 6.6.1 (MIT, "Copyright Fedor Indutny, 2014."), hmac-drbg 1.0.1 (MIT, "Copyright Fedor Indutny, 2017."), minimalistic-crypto-utils 1.0.1 (MIT, "Copyright Fedor Indutny, 2017."), and copies of minimalistic-assert 1.0.1 and inherits 2.0.4 (ISC; also bundled as packages). brorand is not embedded. The elliptic, hmac-drbg and minimalistic-crypto-utils texts are reproduced in the page notices.
* **Trezor transport stack.** `@trezor/protobuf`, `protocol`, `schema-utils`, `type-utils`, `utils` (10.0.1) are MIT and ship `LICENSE.md` ("Copyright (c) Trezor Company s.r.o."). `@trezor/transport-common` 10.0.1 declares MIT in package.json but ships no licence file (nor does its upstream directory); the MIT text of its sibling packages from the same commit is reproduced for it. The upstream monorepo root (`trezor/trezor-suite`) is under the Trezor Reference Source License, which is not a free licence; it does not govern these per-package MIT packages as declared, but **Trezor Connect** (`@trezor/connect`, `@trezor/connect-core`, `@trezor/connect-data`, `@trezor/crypto-utils`) is under it and is **not** used or bundled.
* **Ledger.** `@ledgerhq/devices` 8.16.0, `errors` 6.37.0, `hw-app-eth` 7.14.1, `hw-transport` 6.35.5, `hw-transport-webhid` 6.36.0 declare **Apache-2.0** in package.json but ship the **MIT** text ("Copyright (c) 2017-present Ledger https://www.ledger.com/"); the upstream repository root (`LedgerHQ/ledger-live`) declares "MIT AND Apache-2.0" and it is not established which applies to these packages. Both licence texts are reproduced. `@ledgerhq/domain-service` 1.10.1, `evm-tools` 2.1.1, `live-env` 4.2.0, `logs` 6.20.0 (repository `LedgerHQ/ts-libs`) declare Apache-2.0 and ship no licence file; upstream publishes none and names no copyright holder (UNRESOLVED), so the Apache-2.0 text is reproduced without a copyright line. The Ledger libraries are deprecated upstream in favour of the Ledger Device Management Kit (`docs/EXTENSION.md` §14).
* **`@bufbuild/protobuf` 2.17.0**: Apache-2.0 (Copyright 2021-2026 Buf Technologies, Inc.) except the varint code in `wire/varint`, which is derived from Google's protobuf and is BSD-3-Clause (Copyright 2008 Google Inc.). Both texts are reproduced.
~~~~

and in the packages table, replace the four rows elliptic/brorand/hmac-drbg/minimalistic-crypto-utils annotations with `elliptic | 6.6.1 | MIT (vendored inside @ethersproject/signing-key; not bundled as a package)` etc. (the generator marks any package that is only reached through vendoring), and drop or annotate the `8.19.0` / `6.37.0` rows as "installed, not in recovery.html".

Suggested static entries for `scripts/notices.mjs` (so they land in the page): the texts printed above, in this order, each with its source URL + tag: (1) elliptic 6.6.1, hmac-drbg 1.0.1, minimalistic-crypto-utils 1.0.1 (A.2); (2) `@bufbuild/protobuf` Apache-2.0 text with Buf copyright + the Google BSD-3-Clause header (C.1); (3) `@ethersproject/logger` -> the ethers MIT text (A.2); (4) `hash.js` (C.5); (5) `@trezor/transport-common` -> Trezor MIT text with the "inferred from siblings" wording (C.4); (6) Ledger: MIT text + Apache-2.0 text + the declared/shipped note (B.4), and the Apache-2.0 text for the four ts-libs packages with the "no copyright holder published upstream" wording (C.3).

---

## Unresolved or uncertain

1. **Ledger packages (B): which licence applies is not established.** Tried: installed package.json and LICENSE.txt; ledger-live tags (package.json, root LICENSE.txt, libs/ledgerjs/LICENSE, READMEs, NOTICE); npm packuments for every version of all five packages; tarball LICENSE contents across versions; commit/PR history of the root LICENSE.txt (PR #5389); GitHub issue search; the archived ledgerjs repo. No Ledger statement resolves the conflict. Conservative course: reproduce both texts (above). Only an answer from Ledger can settle it.
2. **Copyright holder for domain-service, evm-tools, live-env, logs (C.3): UNRESOLVED.** Upstream publishes no licence file, notice or header. Tried: tags at the matching versions in LedgerHQ/ts-libs, root and package dirs, READMEs, sources, GitHub licence detection (null). "Copyright Ledger SAS" in the previous review is unsupported.
3. `@trezor/transport-common` copyright line is inferred from the sibling packages at the same commit (C.4). Also the tension between the repo-root T-RSL and the per-package MIT declaration (D).
4. Version of the inlined small libraries inside elliptic.js (hmac-drbg, minimalistic-crypto-utils, minimalistic-assert, inherits): the file records no versions for them; versions are inferred from elliptic 6.6.1's dependency ranges and the code diff against the installed copies (identical modulo rollup renames). The licence text for these is the same across 1.0.x/2.0.x anyway.
5. The ethers v5 generator script for `lib.esm/elliptic.js` was not located (GitHub contents API for `admin/` returned nothing); only the `/*RicMoo:ethers...*/` markers and the package.json alias are evidence of how it was produced.
6. Git commit hashes for tags of minimalistic-crypto-utils, hash.js, protobuf-es, ethers.js, minimalistic-assert, inherits, trezor-suite v26.10.1 could not be resolved through the API (possibly rate-limited); those sources are cited by tag, all of which were confirmed to exist via the tag listings (v1.0.1, v1.1.7, v2.17.0 not individually listed for ethers/protobuf but their raw files were fetched successfully at the tag name).
7. The Apache-2.0 canonical text (apache.org) was fetched and compared to Ledger's copy; the page can use either. The BSD/MIT/ISC texts above are verbatim from the sources named, not re-typed.
