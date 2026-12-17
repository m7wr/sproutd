# Third-party components

sproutd is licensed under the Apache License, Version 2.0 (see `LICENSE`).
This document is the long form of `NOTICE`: it lists every third-party
component that ships in or is linked into sproutd binaries and generations,
with the exact licence of each, its copyright line, its upstream source, and
whether its code is linked into a compiled application module (a worker) or
only into the sproutd frontend, the generation, or the build toolchain. It
also records the integrity pins and the licence-compatibility notes.

`NOTICE` is the attribution file required by the Apache License. Because the
MIT and BSD components require their notices to accompany copies, distribute
`NOTICE` and this file with binary releases as well as in the source tree.

Every pin is fetched and verified by SHA-256 in `build/deps.ts`; the vendored
standalone server's provenance is in
`vendor/toolchain/a21/standalone-server/sources.json`; the Porffor pin is in
`vendor/toolchain/vendor/porffor-patched.json`; and the history of every pin
is in `inputs/PROVENANCE.md`.

## Summary

| Component | Revision | Licence | Linked into user apps |
| --- | --- | --- | --- |
| Porffor | `alpha-28` @ `728a70c3` | MIT | yes (runtime + prelude) |
| uWebSockets / uSockets | `360c276d` / `ae52d1ed` | Apache-2.0 | no (frontend only) |
| BearSSL | `7bea48e` (master) | MIT | yes |
| SQLite | 3.50.4 | Public domain | yes |
| Monocypher | 4.0.2 | BSD-2-Clause OR CC0-1.0 | yes |
| web-streams-polyfill | 4.3.0 | MIT | yes |
| Mozilla CA data | `cacert-2026-08-13.pem` | MPL-2.0 | yes |
| Zig | 0.16.0 | MIT | no (build tool) |
| Zig compiler-rt | Zig 0.16.0 bundle | MIT | yes |
| LLVM libc++ / libc++abi / libunwind | Zig 0.16.0 bundle | Apache-2.0 WITH LLVM-exception | no (native-host only) |
| glibc | 2.31+ (system) | LGPL-2.1-or-later | yes (dynamic) |

All licences above are compatible with distributing sproutd under
Apache-2.0. The compatibility notes at the end call out the five points that
need care: the MPL-2.0 CA file, the LGPL glibc dependency, the modified
Apache-2.0 uWebSockets/uSockets files, the MIT notice that must travel with
the embedded web-streams-polyfill, and the BSD notice for the embedded
Monocypher.

## Components

### Porffor

- **What it is:** the JavaScript-to-C compiler sproutd uses to compile
  Workers ahead of time, and the runtime the compiled modules embed.
- **Revision:** tag `alpha-28`, upstream commit
  `728a70c372c220cd3ec22f6e274879825e5198c5` (npm `0.0.0-alpha.28`), with
  Sproutboat's series applied (25 patches plus the generated precompiled
  builtins table). The series is
  `packages/toolchain/porffor-patches/` in the `sproutboat-packages`
  repository; its sha256 is
  `2ac80cc9420e0266a567bc9aed4fcffdbc3a2590b139f929cfd5ee5e25981695` and
  the patched tarball's sha256 is
  `10abea01f18323308d0fd397fb62d6bd326fd36a283d31895d9eb340ce9912f5`.
  Nothing is patched at build time: the patched tree is unpacked as it is.
  The tarball is seeded from a `sproutboat-packages` checkout or from
  `vendor/toolchain-vendor/` (not committed), or named by
  `SPROUTD_PORFFOR_PATCHED_TARBALL`.
- **Licence:** MIT.
- **Copyright:** Copyright (c) 2023-2025 Oliver Medhurst.
- **Source:** https://github.com/CanadaHonk/porffor
- **Linked into user apps:** yes. The compiled runtime and the shared prelude
  are compiled into `libsprout-native.so`, which every application module
  links. The compiler is a build tool and is not linked into the output.
  `vendor/toolchain/a21/standalone-server/uws-shim.cpp` and
  `web-classes.js` derive from Porffor-generated code and are covered by
  this licence.
- **Modifications:** yes, the 25-patch Sproutboat series above. No patched
  Porffor tree is stored in this repository: it arrives as the pinned
  patched tarball, which the build downloads (or reuses from a local seed)
  and unpacks as it is.
- **Licence text:** MIT, below.

### uWebSockets and uSockets

- **What it is:** the frontend's HTTP and WebSocket server.
- **Revision:** uWebSockets commit
  `360c276d609d59af56ae6932adb95154ace9f15f`; uSockets is the submodule at
  `ae52d1edea0182de655bde4d445858b3b02d6219`, the revision that commit
  pins. The pristine source tree's sha256 is
  `5a67d7ebcd10ab4ccf041b6217572cdc717ce62044580a7dcd10291682eea9b9`
  and the patched tree's sha256 is
  `edd82cbcbff70e06683b689239e9ef256fdad09b8b33eafce9762efd42b75547`.
- **Licence:** Apache-2.0.
- **Copyright:** No copyright line is stated in either repository. The
  uWebSockets README says "Intellectual property, all rights reserved" and
  names uNetworking AB; both LICENSE files carry the standard Apache-2.0
  `Copyright [yyyy] [name of copyright owner]` appendix placeholder.
- **Source:** https://github.com/uNetworking/uWebSockets and
  https://github.com/uNetworking/uSockets
- **Linked into user apps:** no. uWebSockets and uSockets are linked into the
  frontend (`native-host`) only; a worker (application module) never links
  them.
- **Modifications:** three vendored patches (remove the default 404,
  shorten error strings, and an HTTP/1.0 request-line fix) plus two
  build-time hooks: a paused read in `uSockets/src/loop.c` and the inherited
  listen socket in `uSockets/src/bsd.c`. The patches are in
  `vendor/toolchain/a21/standalone-server/uws-patches/`; the hooks are
  applied by `build/a21/build-native-host.ts`. Together they modify seven
  files: five in uWebSockets (`src/App.h`, `src/Loop.h`, `src/AsyncSocket.h`,
  `src/HttpContext.h`, `src/HttpParser.h`) and two in uSockets
  (`src/loop.c`, `src/bsd.c`). No patched uWebSockets or uSockets tree is
  stored in this repository either: the build clones the pinned commits into
  its cache and applies the series and the two hooks there. The patch files
  and `build/a21/build-native-host.ts` are the record of every change; see
  the compatibility notes for the Apache-2.0 section 4(b) notice.
- **Licence text:** Apache-2.0, the same text as `LICENSE`.

### BearSSL

- **What it is:** the TLS implementation.
- **Revision:** master commit
  `7bea48e5e850ab4cafbe68d3765cdaba13a86d6f`. There is no release after
  0.6, so the source is the bearssl.org snapshot of that commit
  (`build/deps.ts`). Archive sha256:
  `ed397832b1613582737d9c1ce01c1af74ad6a9e9c52a341e24433987cda0f372`.
- **Licence:** MIT.
- **Copyright:** Copyright (c) 2016 Thomas Pornin <pornin@bolet.org>.
- **Source:** https://bearssl.org
- **Linked into user apps:** yes. BearSSL is compiled into
  `libsprout-native.so` and provides TLS plus the JWT/crypto primitives the
  shared runtime uses.
- **Modifications:** none; the pinned snapshot is compiled as published.
- **Licence text:** MIT, below.

### SQLite

- **What it is:** the per-app SQLite store backing KV, Durable Object
  storage and alarms, queues, R2 metadata and D1.
- **Revision:** 3.50.4 (the amalgamation). Archive sha256:
  `1d3049dd0f830a025a53105fc79fd2ab9431aea99e137809d064d8ee8356b032`.
- **Licence:** public domain.
- **Copyright:** none; the authors have dedicated the code to the public
  domain (https://www.sqlite.org/copyright.html).
- **Source:** https://sqlite.org
- **Linked into user apps:** yes, compiled into `libsprout-native.so`.
- **Modifications:** none; the amalgamation is compiled as published.
- **Licence text:** not applicable; SQLite is public domain.

### Monocypher

- **What it is:** the cryptography library behind `crypto.subtle`.
- **Revision:** 4.0.2, embedded in the shared prelude (generated from
  `@sproutboat/runtime`, which vendors `monocypher.c` and `monocypher.h`
  without comments, including the optional Ed25519 module).
- **Licence:** BSD-2-Clause OR CC0-1.0 (dual-licensed). This distribution
  relies on the BSD-2-Clause option.
- **Copyright:** Copyright (c) 2017-2023, Loup Vaillant; Copyright (c)
  2017-2019, Michael Savage; Copyright (c) 2017-2023, Fabio Scotoni. All
  rights reserved.
- **Source:** https://github.com/LoupVaillant/Monocypher
- **Linked into user apps:** yes. The C is compiled into
  `libsprout-native.so` as part of the prelude; application modules link
  that library.
- **Licence text:** BSD-2-Clause, below. The upstream `LICENCE.md` also
  offers CC0-1.0; choosing BSD-2-Clause keeps the attribution requirement.

### web-streams-polyfill

- **What it is:** the Web Streams implementation (ReadableStream,
  WritableStream, TransformStream and their readers/writers) installed as
  globals by the shared prelude.
- **Revision:** 4.3.0, minified and embedded in `inputs/shared-prelude.js`
  by `@sproutboat/runtime`'s `gen:streams` step. The prelude carries a short
  provenance comment; the full notice is here.
- **Licence:** MIT.
- **Copyright:** Copyright (c) 2026 Mattias Buelens; Copyright (c) 2016
  Diwank Singh Tomer.
- **Source:** https://github.com/MattiasBuelens/web-streams-polyfill
- **Linked into user apps:** yes. The prelude is compiled into
  `libsprout-native.so`, which every application module links.
- **Licence text:** MIT, below.

### Mozilla CA certificate data (the trust anchors)

- **What it is:** the CA roots compiled into every runtime
  (`vendor/trust-anchors.c`).
- **Revision:** generated by the sproutboat CLI from curl's
  `cacert-2026-08-13.pem`, a conversion of the Mozilla CA certificate list.
  The generated `vendor/trust-anchors.c` has sha256
  `24f517c176db2148d14aec66095d0a73636186026e8c8706512a07c79383af06`.
- **Licence:** MPL-2.0. curl's `caextract` page states that the bundle is
  licensed under the same licence as the Mozilla source file, MPL 2.0. The
  individual CA certificates remain the property of their owners.
- **Copyright:** Mozilla Foundation and the respective certificate
  authorities.
- **Source:** https://curl.se/docs/caextract.html ; the Mozilla source file
  is `certdata.txt` in mozilla-central.
- **Linked into user apps:** yes, compiled into `libsprout-native.so`.
- **Licence text:** MPL-2.0, https://mozilla.org/MPL/2.0/. The file-level
  copyleft applies to `vendor/trust-anchors.c`; see the compatibility notes.

### Zig

- **What it is:** the cross-compiler and linker that build the generation
  and application modules.
- **Revision:** Zig 0.16.0. Pins in `build/deps.ts`:
  `x86_64-linux` `70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00`,
  `aarch64-linux` `ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17`,
  `x86_64-macos` `0387557ed1877bc6a2e1802c8391953baddba76081876301c522f52977b52ba7`,
  `aarch64-macos` `b23d70deaa879b5c2d486ed3316f7eaa53e84acf6fc9cc747de152450d401489`.
- **Licence:** MIT (Expat).
- **Copyright:** Copyright (c) Zig contributors.
- **Source:** https://ziglang.org/download/0.16.0/
- **Linked into user apps:** no. Zig is a build tool and is not linked into
  the output. A compile kit that ships Zig must carry Zig's `LICENSE` and
  the licences of its bundled components listed here.
- **Licence text:** MIT, below.

### Zig's compiler-rt

- **What it is:** the compiler runtime builtins Zig links into generated
  binaries.
- **Revision:** bundled with Zig 0.16.0 (`lib/compiler_rt`).
- **Licence:** MIT.
- **Copyright:** Copyright (c) Zig contributors; several files are ported
  from musl and carry `Copyright (c) 2005-2020 Rich Felker, et al.` (MIT).
- **Source:** bundled with Zig 0.16.0 (https://ziglang.org).
- **Linked into user apps:** yes. The builtins are linked into the generated
  binaries, application modules included.
- **Licence text:** MIT, below.

### LLVM C++ runtime bundled with Zig (libc++, libc++abi, libunwind)

- **What it is:** the C++ standard library, its ABI support, and the
  unwinder that the C++ frontend needs.
- **Revision:** bundled with Zig 0.16.0 (`lib/libcxx`, `lib/libcxxabi`,
  `lib/libunwind`).
- **Licence:** Apache-2.0 WITH LLVM-exception. The bundled `LICENSE.TXT`
  also records the legacy dual UIUC/MIT licence for older libc++ code.
- **Copyright:** Copyright (c) 2009-2019 by the contributors listed in
  LLVM's `CREDITS.TXT`.
- **Source:** https://llvm.org (bundled with Zig 0.16.0).
- **Linked into user apps:** no. The LLVM C++ runtime is linked statically
  into `native-host`, the C++ frontend; application modules are C and do
  not link it.
- **Licence text:** Apache-2.0, the same text as `LICENSE`, plus the LLVM
  exception reproduced below.

### glibc (the system C library)

- **What it is:** the C library of the Linux target. The build targets
  `x86_64-linux-gnu.2.31` and links glibc dynamically.
- **Revision:** the target system's glibc, 2.31 or later. Zig does not
  bundle glibc; it generates the import stubs and the binary loads the
  system library at run time.
- **Licence:** LGPL-2.1-or-later.
- **Copyright:** Copyright (C) Free Software Foundation, Inc. and the glibc
  contributors.
- **Source:** https://www.gnu.org/software/libc/
- **Linked into user apps:** yes, dynamically. The built binaries need
  `libc.so.6`, `libm.so.6`, `libpthread.so.0`, `libdl.so.2` and
  `ld-linux-x86-64.so.2` from the target system. glibc is not redistributed
  with sproutd; this is the ordinary dynamic-linking case the LGPL permits.
- **Licence text:** LGPL-2.1-or-later,
  https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html.

### First-party code, listed for the boundary

The modules vendored under `vendor/toolchain/` (`@sproutboat/toolchain`,
`vendor/package.json`) and the shared prelude generated from
`@sproutboat/runtime` are Sproutboat's own code, MIT-licensed; the copyright
line is in the `LICENSE` file of the `sproutboat-packages` repository they
come from. They are not third-party components; they are listed here so the
boundary is explicit.

## Integrity pins

| Component | Pin |
| --- | --- |
| Patched Porffor tarball (`porffor-patched.tar.gz`) | sha256 `10abea01f18323308d0fd397fb62d6bd326fd36a283d31895d9eb340ce9912f5` |
| Porffor patch series | sha256 `2ac80cc9420e0266a567bc9aed4fcffdbc3a2590b139f929cfd5ee5e25981695` |
| uWebSockets commit | `360c276d609d59af56ae6932adb95154ace9f15f` |
| uSockets commit (submodule) | `ae52d1edea0182de655bde4d445858b3b02d6219` |
| uWebSockets pristine source | sha256 `5a67d7ebcd10ab4ccf041b6217572cdc717ce62044580a7dcd10291682eea9b9` |
| uWebSockets patched source | sha256 `edd82cbcbff70e06683b689239e9ef256fdad09b8b33eafce9762efd42b75547` |
| BearSSL archive | sha256 `ed397832b1613582737d9c1ce01c1af74ad6a9e9c52a341e24433987cda0f372` |
| SQLite amalgamation | sha256 `1d3049dd0f830a025a53105fc79fd2ab9431aea99e137809d064d8ee8356b032` |
| Zig 0.16.0 (`x86_64-linux`) | sha256 `70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00` |
| Zig 0.16.0 (`aarch64-linux`) | sha256 `ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17` |
| Mozilla CA data (`vendor/trust-anchors.c`) | sha256 `24f517c176db2148d14aec66095d0a73636186026e8c8706512a07c79383af06` |
| web-streams-polyfill | version 4.3.0 (no separate pin; embedded in the prelude, whose sha256 is in `inputs/PROVENANCE.md`) |

## Full licence texts

### MIT

Applies to Porffor, BearSSL, Zig, Zig's compiler-rt and
web-streams-polyfill, with the copyright lines given in their sections
above.

```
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
```

### BSD-2-Clause (Monocypher)

```
Copyright (c) 2017-2023, Loup Vaillant
Copyright (c) 2017-2019, Michael Savage
Copyright (c) 2017-2023, Fabio Scotoni
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.
```

### LLVM exception

```
---- LLVM Exceptions to the Apache 2.0 License ----

As an exception, if, as a result of your compiling your source code, portions
of this Software are embedded into an Object form of such source code, you
may redistribute such embedded portions in such Object form without complying
with the conditions of Sections 4(a), 4(b) and 4(d) of the License.

In addition, if you combine or link compiled forms of this Software with
software that is licensed under the GPLv2 ("Combined Software") and if a
court of competent jurisdiction determines that the patent provision (Section
3), the indemnity provision (Section 9) or other Section of the License
conflicts with the conditions of the GPLv2, you may retroactively and
prospectively choose to deem waived or otherwise exclude such Section(s) of
the License, but only in their entirety and only with respect to the Combined
Software.
```

### Apache-2.0

Applies to sproutd itself, uWebSockets and uSockets, and the LLVM C++
runtime (with the exception above). The full text is in `LICENSE`.

### MPL-2.0

Applies to the Mozilla CA certificate data in `vendor/trust-anchors.c`. The
full text is at https://mozilla.org/MPL/2.0/.

### LGPL-2.1-or-later

Applies to the dynamically linked system glibc. The full text is at
https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html.

## Compatibility notes

No component's licence is incompatible with distributing sproutd under
Apache-2.0. No GPL- or AGPL-licensed code is shipped or linked. Five points
need care:

- **Mozilla CA data (MPL-2.0).** MPL-2.0 is file-level copyleft: the
  generated `vendor/trust-anchors.c` must remain under MPL-2.0, and a
  recipient must be able to obtain its source (the pinned curl bundle and
  the generator in the sproutboat CLI). The generated file intentionally
  carries no licence header: it is kept byte-identical to the pinned
  sha256, so anyone can check it against the generator's output, and the
  MPL-2.0 notice travels in `NOTICE` instead. Keeping the file separate
  from Apache-2.0 code is not enough on its own; that is why `NOTICE`
  states the file-level copyleft and the source it comes from.
- **glibc (LGPL-2.1-or-later).** The generated binaries link the target
  system's glibc dynamically (the dynamic section needs `libc.so.6`,
  `libm.so.6`, `libpthread.so.0`, `libdl.so.2` and the loader). The LGPL
  permits this without imposing copyleft on sproutd, and users can replace
  the system glibc in the ordinary way. No static LGPL linking happens.
- **uWebSockets and uSockets (Apache-2.0, modified).** The build changes
  five upstream files through the vendored patch series and two more
  through inline hooks. Apache-2.0 section 4(b) requires modified files to
  carry prominent notices that they were changed. No assembled third-party
  tree is stored in this repository: Porffor ships as the pinned patched
  tarball and uWebSockets/uSockets are cloned and patched at build time, so
  nothing here is redistributed with silent modifications. The patch files
  and `build/a21/build-native-host.ts` record every change, and `NOTICE`
  names the components that are modified (Porffor and uWebSockets/uSockets);
  BearSSL and SQLite are used as published. A compile kit or source bundle
  that redistributes an assembled tree must add the per-file notice, and
  the patch series names exactly which files need it.
- **web-streams-polyfill (MIT).** The minified code is embedded in the
  prelude with a one-line provenance comment, not the full MIT text. The
  generator also adapts it for Porffor (dynamic array iterator lookup).
  Distributing `NOTICE` and this file with binaries supplies the required
  copyright and permission notice. Do not ship a binary with only
  `LICENSE` and no third-party notice file.
- **Monocypher (BSD-2-Clause).** The prelude embeds Monocypher with its
  comments stripped, so the BSD copyright and permission notice are not in
  the generated C. `NOTICE` and this file are that notice; keep them with
  binary releases. The same applies to Porffor's generated runtime, whose
  MIT notice is here rather than in the generated C.

## Not covered by this file

- The Rust adapter and host agent in `deploy/api-rs/` is a separate binary built
  from crates.io dependencies, not listed here. `cargo deny check licenses`
  (`deploy/api-rs/deny.toml`) runs in the pre-publish gate; see
  `docs/prepublish.md`.
- Test corpora and benchmarks (including the Cloudflare Workers examples
  under `test/corpus/` and the pinned second-corpus apps) are development
  inputs, not linked into sproutd binaries or generations. Their upstream
  licences need their own review before any of them is redistributed.
- The build tools themselves (Bun, Rust, Python for the legacy generation
  scripts) are not shipped in the runtime artifacts. A compile kit must
  carry their licences separately.
