# pdfwright

pdfwright is a TypeScript PDF library for print production, licensed MIT OR Apache-2.0. Its packages are built for npm as ESM with type declarations, and library code uses web-standard APIs only, so that the same build runs on Node, Deno, Bun, Cloudflare Workers and browsers.

## Layout

- `packages/core` is `@pdfwright/core`, the core package. Its subpath `@pdfwright/core/testing` exports `buildPdf`, the fixture builder this repository's tests use, from `src/testing/pdfBuilder.ts`.
- `@pdfwright/core/codec`, from `packages/core/src/codec.ts`, holds the low-level functions that work on bytes alone: DEFLATE and zlib, Adler-32, MD5, the JPEG and PNG decoders, and `isUint8Array`, `allocateBytes` and `sampleAt`, which Illustrator shares with core.
- `@pdfwright/core/inspect`, from `packages/core/src/inspect.ts`, holds the functions that read loaded documents without changing them, `compareDocuments` among them, from `packages/core/src/inspect/` and `packages/core/src/compare/`.
- `@pdfwright/core/print`, from `packages/core/src/print.ts`, holds `convertToCmyk`, from `packages/core/src/colorConvert/`, and the PDF/X-4 functions, from `packages/core/src/pdfx/`.
- `@pdfwright/core/render`, from `packages/core/src/render.ts`, is the page renderer: it exports `renderPage`, which draws a page to 8-bit sRGB pixels, `encodePng`, which encodes them as PNG, `resampleRows`, which reduces rows of image samples with the box filter `renderPage` reduces images with, `subsampleRows`, which reduces them by nearest selection in their own packing, `RENDER_REVISION`, and their option, result and warning types. Its implementation is under `packages/core/src/render/`, with `resampleRows`, `subsampleRows` and the box filter and sample unpacking `resampleRows` shares with `renderPage` under `packages/core/src/resample/`, and `docs/rendering.md` documents it.
- `packages/illustrator` is `@pdfwright/illustrator`, which writes Illustrator-layered PDFs from a print-production artwork model, reads them back into it, and converts the artwork of other PDF pages into its items.
- `tests/` holds tests that span packages. `runtime.test.ts` asserts that every Vitest project runs its test bodies in the runtime it names, with the property-test setup loaded and `WeakRef` defined and, in the workers project, workerd at a compatibility date no earlier than 2025-05-05, and that every entry the packages' exports maps name loads there. `publicApi.test.ts` imports each entry by its specifier, pins the names of its value exports and runs one round trip through each. Both compare their lists with the exports maps, so a new subpath fails them until it is added. `setupFastCheck.ts` is the setup file every project loads.
- `scripts/` holds repository scripts, which run on Node.
- `docs/` holds the usage guides the root README links to. The README keeps one short example per topic, and `packages/core/src/document/testing/readmeExample.oracle.test.ts` pins each to a source file that a test runs. A guide holds prose, and an example a guide does need, such as the positioned run in `docs/writing.md`, is pinned to its source file there too. `docs/charge-revisions.md` lists the figures `CHARGE_REVISION` covers.

## Setup

```sh
git clone https://github.com/eve0415/pdfwright.git
cd pdfwright
pnpm install
pnpm exec playwright install --with-deps --only-shell chromium
```

Install pnpm 11 or newer from <https://pnpm.io/installation>. pnpm downloads and runs the version the `packageManager` field pins (its `pmOnFail` setting defaults to `download`), and it installs the Node version `devEngines.runtime` pins into `node_modules/.bin`, where package scripts find it. Bun and Deno are npm devDependencies, so `pnpm install` provides them too.

## The gate

`pnpm run check` runs the following checks in order.

```sh
pnpm exec oxlint
pnpm exec oxfmt --check
pnpm run check:type-aware-coverage
pnpm run check:runtime-types
pnpm test            # the node, browser (headless Chromium), workers, workers-floor (workerd) and oracle projects
pnpm run test:bun
pnpm run test:deno
pnpm run build
pnpm run check:packages
```

Run each as a separate command and read its exit code. **Never pipe the gate into `head` or `tail` before reading its exit code**: a pipeline exits with the status of its last command, so a failure reads as a pass. CI (`.github/workflows/ci.yaml`) runs the same checks, with the test projects split across jobs.

`pnpm run test:coverage` reports statement and branch coverage of the node project in `coverage/`. It is outside the gate and has no threshold: read its uncovered branches as a list of untested decisions, not as a number to raise.

`pnpm lint` is the fix mode: it applies every oxlint fix, including the ones oxlint marks dangerous, formats with oxfmt, and then runs the coverage check. Review its diff before committing it.

- **The lint rules are `@cloudflare/oxlint-config` plus typescript-eslint's `strict-type-checked` and oxlint's `correctness` category.** `oxlint.config.ts` extends the preset and turns on every strict-type-checked rule, in test files too, where the preset would turn some off. The preset turns every category off, and the config turns `correctness` back on.
- **oxlint is the type checker.** It runs type-aware with `typeCheck` on through `tsrs-lint` from [tsrs](https://github.com/oxc-project/tsrs), the Rust port of the TypeScript 7 compiler, so it reports TypeScript's own diagnostics for every file it lints.
- **`check:runtime-types` checks core and Illustrator sources against DOM and Workers declarations separately.** It checks each package with `lib.dom`, then with `@cloudflare/workers-types` and no DOM or WebWorker library. Each `tsconfig.runtime.json` lists the package's entries in `files`, so the check reads what they import and no test or test helper, whose dependencies could supply extra globals; `scripts/packageEntries.node.test.ts` compares the list with the exports map.
- **A file no tsconfig covers is checked with TypeScript's default options, not this repository's** (<https://github.com/oxc-project/oxc/issues/26822>). `check:type-aware-coverage` plants a type error that only the repository's options report in every `packages/*/src`, in `scripts/`, in `tests/`, in every directory that holds an `*.oracle.test.ts` file (tracked or not, as Git lists them), and in a `*.config.ts` file at the root and in each package, and fails unless oxlint reports each one. A new TypeScript directory needs a tsconfig whose `include` covers it; each package's `src/tsconfig.json` covers its oracle tests, the only files there that see Node types, and `tsconfig.config.json` covers config files.
- **oxlint reports `isolatedDeclarations` errors (TS9xxx) in every package source file.** The tsdown build does not report all of them, so `pnpm exec oxlint` is the check for an exported signature.
- **The packages' modules have no runtime import cycle, and their directories no new one.** oxlint's `import/no-cycle` refuses a cycle of value imports between modules, and `scripts/importLayers.node.test.ts` pins the pairs of directories of each package that import each other: move a module both sides need below them rather than adding a pair, and remove a pair a change ends.
- **`check:packages` tests what a consumer installs.** It deletes each package's `dist`, builds, packs every package with `pnpm pack`, installs all the tarballs together with `npm install --offline` into a temporary project outside the repository, and imports every entry of each package there under Node, Bun and Deno. It fails when `exports` and `publishConfig.exports` name different subpaths, when a file the published `exports` map names is missing from a tarball, when a tarball holds a file that neither the exports map, the modules it loads, nor the `files` list names, when a built module lacks a copyright or modification notice that a comment of its source holds (the build drops ordinary `//` and `/* … */` comments, so a notice is written as `/*! … */`), when an import fails, when the export names a runtime sees differ from the source entry's, or when a name the source entry exports does not type-check through the published declarations under `deno check` or under `tsrs` with node16 or bundler module resolution, each value used where only a value can stand. It needs an `npm` on `PATH`, which no devDependency provides; the Node installation that ships it is enough.
- **`test:bun` and `test:deno` start `node_modules/vitest/vitest.mjs` directly.** The `node_modules/.bin/vitest` shim runs Node whichever runtime launched it. Their `--project bun` and `--project deno` filters turn a run in the wrong runtime into a `No projects were found` error rather than a pass.

The oracle project runs on Node and checks generated files with external tools, qpdf among them. `scripts/installOracleTools.sh`, which the devcontainer and the CI oracle job both run, is the one list of the apt packages they need; name a new tool or font there.

## Tests

Tests are colocated with the code they test, and the file suffix decides where a test runs. `scripts/testCollection.node.test.ts` fails when a test file is collected by no project or by a project its suffix does not name.

- `X.test.ts` runs in the node, browser, workers, Bun and Deno projects.
- `X.oracle.test.ts` runs only in the oracle project, on Node with the external tools installed.
- `X.node.test.ts` runs only in the node project; scripts are tested this way.

What only tests import, the fixtures and the source files of the README examples among them, stands in the nearest `testing/` directory. `scripts/shippedModules.node.test.ts` fails when a module outside one is reached from no package entry, and when an entry other than `@pdfwright/core/testing` reaches a module inside one.

| Level       | What it checks                                                                                            | Where                                                    | Runs in                             |
| ----------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ----------------------------------- |
| Static      | types and lint                                                                                            | oxlint with `typeCheck`, and `check:type-aware-coverage` | the gate                            |
| Unit        | one module through its exports: each class of input, both sides of every limit, every kind of error       | `X.test.ts` beside `X.ts`                                | the five runtime projects           |
| Integration | several modules together on PDFs the test generates, in memory, with no doubles of this repository's code | `X.test.ts` beside the entry module                      | the five runtime projects           |
| Property    | round trips and invariants over generated inputs, with fast-check                                         | a `describe('properties')` block in the same `X.test.ts` | the five runtime projects           |
| Oracle      | the library's output as qpdf, Ghostscript, MuPDF, LittleCMS, Chromium and the corpus judge it             | `X.oracle.test.ts`                                       | the oracle project                  |
| Public API  | each package entry through its specifier only, and the names it exports                                   | `tests/publicApi.test.ts`                                | the five runtime projects           |
| Package     | the packed tarballs, installed outside the repository and imported                                        | `scripts/checkPackages.ts`                               | Node, Bun and Deno, after the build |

When identical input and options produce different written bytes, raise the `OUTPUT_REVISION` of each package whose written bytes change and re-record its pinned hashes, including when correcting output. A core change that moves an Illustrator hash raises both revisions.

When identical input and options produce different pixels from `renderPage`, different PNG bytes from `encodePng`, different codes from `resampleRows` or different rows from `subsampleRows`, raise `RENDER_REVISION` in `@pdfwright/core` and re-record its pinned hashes, including when correcting output. A change to `deflateZlib` that moves PNG bytes raises it, and raises `OUTPUT_REVISION` too when PDF bytes move; a change anywhere else in core that moves a render hash raises it.

`CHARGE_REVISION` in `@pdfwright/core` follows one rule. The revision is raised whenever identical input and options are charged differently, including to correct an undercount or an overcharge; a change to a charge that no pinned figure reaches adds a figure with it. Re-record the charges in the same change. A change that adds a charge site adds a figure that the test pins and that moves with that site. `docs/charge-revisions.md` lists every pinned figure, and `scripts/chargeRevisionDocs.node.test.ts` fails when its table and the pinned figures differ.

Inside the test suite the package names resolve to the source entries through each package's `exports`. The `publishConfig.exports` that npm consumers receive must name the same subpaths, which `scripts/packageManifest.ts` checks wherever a manifest is read, and only `check:packages` imports through it.

Every new or changed test follows these rules.

- **Test at the lowest level that can see the behaviour.** When an oracle test finds a defect, add a unit test of its cause on a minimal generated input as well, so the next regression does not hide behind a tool install.
- **A fixture must separate the rule from its nearest wrong version.** A symmetric value such as tint 0.5, keys inserted in their sorted order, or a single item where "first" and "any" agree passes a broken implementation too.
- **Test a limit at the limit and one past it**, so that `>` and `>=` cannot be swapped unnoticed.
- **An error assertion names the error class and the field that distinguishes the failure**, such as `reason` or `offset`, never the whole message: `toThrow(XError)` for the class, and `toThrow(expect.objectContaining({ reason: 'image-truncated' }))` for the field. `toThrow(new XError(message))` compares the message and the error's own properties, including `name`, but not its class.
- **Assert the whole output against inputs whose results differ.** A length, a prefix or a "not empty" check passes when most of the output is lost.
- **No double of this repository's own code.** Run the real modules; double only what the repository does not own.
- **No new assertion on elapsed time in the five runtime projects.** A time limit flakes on a loaded runner and can be vacuous where a clock does not advance; bound work by counting it instead. A longer per-test timeout for a slow test is not such an assertion.
- **A property asserts with `expect` inside its predicate**, because `expect.requireAssertions` fails a test that makes no assertion, and states an equality (a round trip, an invariant, agreement with an independent implementation) rather than a range. `setupFastCheck.ts` fixes the seed and the number of runs in every project, and a failure prints the seed and path that replay it.
- **An oracle test that cannot find its tool or a committed corpus fails.** A test that reads a local-only reference file through an environment variable is skipped when the variable is unset, and says so. A test over every installed face skips a face the library refuses by design, such as one with CFF2 outlines, and names why, but still fails when a family it requires is missing or refused.
- **A test asserts the behaviour the specification or the documentation states.** When the library disagrees, fix the library in the same change or leave the test out; never pin the wrong behaviour.

## Runtime rules

- **Library source uses web-standard APIs only**: no Node built-ins, no WebAssembly, no native code. oxlint's `import/no-nodejs-modules` rejects `node:` imports in `packages/*/src` and `tests/` except oracle tests, the root tsconfig sets `types: []` so Node globals such as `process` and `Buffer` do not type-check, and the browser project runs the suite where neither exists.
- **The workers project cannot prove the absence of Node APIs**, because `@cloudflare/vitest-plugin` enables `nodejs_compat`. The lint rule, the tsconfigs and the browser project are what enforce the rule above.
- **Cloudflare Workers is supported from compatibility date 2025-05-05.** Library source may rely on globals available from that date, `WeakRef` among them. The workers project runs the suite at a newer date, and the workers-floor project runs `tests/publicApi.test.ts` and `tests/runtime.test.ts` at 2025-05-05 itself; `tests/runtime.test.ts` checks that neither runs earlier.
- **Pixels and geometry are identical in every runtime.** Arithmetic that reaches pixels or geometry uses only `+ - * /`, `Math.sqrt`, `Math.fround`, `Math.abs`, `Math.floor`, `Math.ceil`, `Math.round`, `Math.min`, `Math.max`, integer operations (`BigInt` included, which `render/guardBand.ts` uses for exact crossings) and typed-array stores, never `**`, `Math.hypot`, `Math.pow` or a transcendental function of the engine; where one is needed, use core's kernels in `number/`, `color/` and `icc/`. oxlint's `no-restricted-properties` refuses every `Math` function ECMA-262 leaves approximated in library source, and `scripts/refusedExpressions.node.test.ts` refuses `**` there except for two powers that are exact: one of a bigint literal, and one of the literal 2 whose exponent reads as a whole number, made only of whole literals, variables, properties and calls of `Math.floor`, `Math.ceil`, `Math.round` or `Math.trunc`, joined by `+`, `-`, `*` or `%`. Sorts take total comparators. This binds every change to pixel or geometry code.
- **`TextDecoder` labelled `latin1` or `ascii` reads windows-1252**, which changes bytes 0x80 to 0x9F. The text of a name or token is `latin1` of `object/objectValues.ts`. Library source calls `new TextDecoder` with no label or with a string literal, except in `metadata/xmp/xmlTokenizer.ts`, which passes the encoding it detects; the same test refuses any other use of the class as a value, and every label but `windows-1252` that reads windows-1252.
- **`scripts/` and `*.config.ts` run on Node** and may import `node:` modules.

## Type safety

Banned in source: `any`, `as` except `as const`, non-null assertions (`x!`), `@ts-ignore`, `@ts-nocheck`, `@ts-expect-error` outside tests, and lint-disable comments. Each one hides a type error instead of fixing it.

Narrow `unknown` with `typeof`, `in` and equality checks, and validate untrusted input where it enters. Exported declarations carry explicit types, because `isolatedDeclarations` is on in every package.

## Specifications

Code that implements behaviour a specification defines cites the clause in a comment, for example `// ISO 32000-1:2008, 7.3.4.2`. The specifications are ISO 32000-1 and ISO 32000-2 (PDF), ISO 15930-7 (PDF/X-4) and ICC.1 (ICC profiles). A citation lets a reviewer check the code against the text rather than against memory.

## Dependencies

Publish packages with pnpm. npm ignores `publishConfig.exports` and would package source export paths that are absent from the tarball.

- **Pin exact versions** with `pnpm add -E` (`saveExact` is on). A loose range lets a compromised release in on the next install.
- **Commit `pnpm-lock.yaml` in the same commit as the manifest change**, or the commit does not install as it was tested.
- **A version written by hand must be one pnpm's `minimumReleaseAge` accepts** (1440 minutes by default). Never add `minimumReleaseAgeExclude`.
- **A dependency more than one package declares goes in the `catalog`** of `pnpm-workspace.yaml` and is referenced as `catalog:`, so the packages cannot drift apart.
- **A tool the packages' scripts run, such as tsdown, is a devDependency of the root alone**, so that a repository that holds the packages as a submodule in its own workspace needs no version of it.
- **`allowBuilds` names every dependency that has an install script**, set to `true` or `false`. `pnpm install` fails on one it does not name.
- **Add or update `bun` and `deno` only through the `npm:` alias form**, with the version inside the alias: `"bun": "npm:bun@1.4.2"`. `pnpm add bun` with the bare name records Bun as the package manager and removes `packageManager`, and the next install fails with `ERR_PNPM_OTHER_PM_EXPECTED`. `pnpm add -E bun@npm:bun` writes an unpinned alias, so check the manifest afterwards.
- **GitHub Actions are pinned to a full commit SHA** with the version in a trailing comment (`# v7.0.1`). A tag can be moved; a commit cannot.
- **`.github/workflows/actions.lock` locks every action a workflow uses**, including the actions those actions call. After changing a `uses:` line, run `gh actions-lock --no-narrow` from the [gh-actions-lock](https://github.com/github/gh-actions-lock) extension and commit the lockfile with the workflow; without `--no-narrow` it rewrites the SHA pins to tags, which zizmor rejects. CI runs the same tool with `--verify`, from a release binary it checks against a SHA-256.
- **The container image of the oracle job and the devcontainer is pinned to a digest** after its tag, the same in `.github/workflows/ci.yaml` and `.devcontainer/devcontainer.json`.

## Releasing

Both packages carry the same version and are released together by `.github/workflows/release.yaml`. CI stages them on npm through trusted publishing, and nothing is installable until a maintainer approves it with two-factor authentication.

1. Set the new `version` in every `packages/*/package.json` and commit it to `main`.
2. Push a signed tag of that commit, together with it or later: `git tag -s v0.1.0 -m v0.1.0 && git push origin main v0.1.0`. The workflow waits for CI on the commit, and refuses a tag that is unsigned, names another version, or points at a commit that is not on `main` or has failed CI.
3. Once the workflow has staged both packages, check that it ran for your tag, then run `pnpm stage approve`, which lists them and approves the chosen ones in dependency order.
4. Publish the draft GitHub release.

Run the workflow by hand from the Actions tab to rehearse the build and the packing without staging anything. A version with a prerelease suffix, such as `0.2.0-beta.1`, is staged under the `next` tag. npm refuses to stage a version that is already staged, so if only one package was staged, reject it with `pnpm stage reject <stage-id>` and rerun the failed jobs. An approved version can be neither rejected nor staged again, so if only one package was approved and the other cannot be, release a new version of both.

The checks live in the workflow file of the pushed tag, so these settings are what stop a changed copy of it from staging:

- The `release` environment allows deployments only from `v*` tags and requires a reviewer. GitHub creates a missing environment without any protection, so it must exist before the first release.
- A tag ruleset restricts who can create, move and delete `v*` tags.
- Each package's trusted publisher on npm names this repository, `release.yaml` and the `release` environment, and allows staging only. Renaming the file or the environment breaks publishing until the trusted publisher is replaced.

npm accepts a trusted publisher only for a package that exists, and drops a new one that has no successful publish within two days. Before the first release of a new package, a maintainer therefore stages a stub of it by hand, which makes npm create the public placeholder version `0.0.0-stage`, rejects the stub, and adds the trusted publisher with `npm trust github <package> --file release.yaml --repo eve0415/pdfwright --env release --allow-stage-publish`.

## Commits

Conventional commits (`feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `build`, `ci`, `chore`) with a lowercase imperative subject that names the change. One concern per commit, and a body of at most about three short lines: a small commit is one a reviewer can read whole and revert alone.

## Prose

Never break a line inside a sentence, in Markdown, comments or commit messages. A line ends where a sentence or paragraph ends. oxfmt preserves line breaks in Markdown, so a hard-wrapped sentence stays wrapped.

## Fixtures

A test fixture is generated by code in this repository or is licence-clean, with its source and licence recorded next to it. A fixture of unknown origin cannot be redistributed under this repository's licences.
