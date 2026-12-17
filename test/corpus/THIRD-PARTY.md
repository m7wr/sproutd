# Test corpus: third-party licences

This is the long form of [NOTICE.md](NOTICE.md): it records the licence,
copyright line, upstream source and pin for every corpus that is not
first-party sproutd code, and the reason each is compatible with distributing
sproutd under Apache-2.0. It covers `test/corpus/` only; binaries and the build
toolchain are covered by the root `THIRD-PARTY.md`.

## Summary

| Corpus | Where it comes from | Pin | Licence | Stored in this repository? |
| --- | --- | --- | --- | --- |
| Cloudflare Workers examples | `cloudflare/cloudflare-docs` | `d723a5f4` | CC-BY-4.0 | no — fetched by `test/fetch-examples.ts` |
| Second corpus: templates | `cloudflare/templates` | `9674298a` | MIT | no — fetched by the 077 harness |
| Second corpus: Hono starters | `honojs/starter` | `c59d1991` | MIT | no — fetched by the 077 harness |
| Second corpus: Hono examples | `honojs/examples` | `3b0b6287` | MIT | no — fetched by the 077 harness |
| `realapps`, probes, spec JSON | sproutd contributors | — | Apache-2.0 (first-party) | yes |

No third-party corpus is vendored under `test/corpus/`. The only vendored
corpora are first-party generated apps and test specifications, which carry
the Apache-2.0 licence of this repository. They embed the web-streams-polyfill
and the Porffor runtime; both notices are in the root `NOTICE`.

## Cloudflare Workers examples — CC-BY-4.0

- **Source:** <https://github.com/cloudflare/cloudflare-docs>, path
  `src/content/docs/workers/examples`, pinned at commit
  `d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd` (2026-10-19).
- **Licence:** Creative Commons Attribution 4.0 International (CC-BY-4.0). The
  repository's root `LICENSE` is the CC-BY-4.0 text.
- **Copyright:** Cloudflare, Inc. and the Cloudflare documentation
  contributors.
- **Use:** `test/fetch-examples.ts` sparse-checkouts the pin into a cache
  outside the tree and extracts 48 handlers into a work directory; they are
  compiled and exercised by the tests. They are not redistributed.
- **Modification:** yes — the JavaScript (or TypeScript) tab is extracted from
  a documentation page into a module and compiled. CC-BY-4.0 section 3 requires
  attribution and an indication of modification for adapted material; both are
  in `NOTICE.md` and repeated here.
- **Compatibility:** CC-BY-4.0 is not a software licence, but it is
  attribution-only and does not restrict combining the material with
  Apache-2.0 code. The corpus is test data, not linked into a sproutd binary.
- **Attribution:** "Worker examples from the Cloudflare Workers documentation,
  © Cloudflare, Inc., licensed under CC BY 4.0
  (<https://creativecommons.org/licenses/by/4.0/>), extracted at commit
  `d723a5f4`. Modified for testing. Cloudflare does not endorse or sponsor
  sproutd."

## Second corpus — MIT

Three repositories are fetched at pinned commits by the compatibility harness
by the compatibility harness (`fetch-corpus.ts` / `corpus-second.ts`). Nothing from them is committed.

| Repository | Pin | Copyright |
| --- | --- | --- |
| <https://github.com/cloudflare/templates> | `9674298a122ac464f8d4d8d2b38c3491d6b35d18` | © 2018 Cloudflare, Inc. |
| <https://github.com/honojs/starter> | `c59d199151b2f54d03dc2c2ccd9dd18654e9e7a2` | © Yusuke Wada and Hono contributors |
| <https://github.com/honojs/examples> | `3b0b62875a0e1265763fea1c6388866d5697ef81` | © Yusuke Wada and Hono contributors |

`cloudflare/templates` carries the MIT licence in its root `LICENSE`; the two
Hono repositories declare `"license": "MIT"` in their root `package.json` and
carry no separate `LICENSE` file at those pins. The MIT permission text below
is the notice those repositories require when their code is copied or
distributed; because the harness fetches them at run time and does not commit
them, it is recorded here for completeness.

```
MIT License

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
```

## First-party corpora — Apache-2.0

`test/corpus/realapps/`, `test/corpus/probes/`, `test/corpus/a5-probes/`,
`test/corpus/analysis-probes.json`, `test/corpus/globals-probes.json`,
`test/corpus/b10-specs.json`, `test/corpus/b10-real-specs.json` and
`test/corpus/density-workloads.json` are written for this repository and
licensed under Apache-2.0 (see the root `LICENSE`).

The `.generated.js` modules under `realapps/` are compiled output; they embed
two MIT components whose notices are in the root `NOTICE` and root
`THIRD-PARTY.md`:

- **web-streams-polyfill 4.3.0**, MIT, © Mattias Buelens and © Diwank Singh
  Tomer, <https://github.com/MattiasBuelens/web-streams-polyfill>.
- **Porffor (patched alpha-28 runtime)**, MIT, © 2023–2025 Oliver Medhurst,
  <https://github.com/CanadaHonk/porffor>.

## Compatibility notes

1. The Cloudflare docs corpus is CC-BY-4.0, not a software licence. It is kept
   as test data and never linked into a binary; the attribution in `NOTICE.md`
   satisfies section 3. A public binary release does not contain it.
2. The CC-BY-4.0 material is modified (extracted into modules). The NOTICE says
   so; do not remove that line if the extraction changes.
3. MIT requires the copyright and permission notice to travel with copies.
   Because the second corpus is fetched and not shipped, the notice here and in
   `NOTICE.md` is enough; if any of those files is ever vendored, copy its
   upstream `LICENSE` beside it and update this table.
4. The `b10` and density corpora are first-party generated JavaScript. If a
   future change copies a Worker from elsewhere into them, add a row to the
   table above before committing it.
