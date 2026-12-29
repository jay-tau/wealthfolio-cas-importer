# Coverage, mutation testing and fuzzing

`pnpm test:coverage` reports Node's test coverage for `src/` and CI enforces minimums.
`pnpm test:mutation` changes code in `src/cas` and `src/lib` to see whether a test fails;
it runs weekly and fails below its configured score.
The [parser fuzz check](#parser-fuzz-check) reads damaged PDFs with the add-on's parser. CI runs it
in `browser (sequences-fuzz)`, alongside the import sequences in Chromium.

Use Node 24.23.0 or a newer 24.x release and pnpm 10.5.1 or a newer 10.x release. Run
`pnpm install` first. `pnpm lint` type-checks scripts and other TypeScript, runs ESLint on scripts,
tests and the worker, and runs Ruff on Python.
It needs Python 3 with venv and pip; Ruff's version and wheel hashes are in `lint-requirements.txt`.

## Browser accessibility

WebKit's CI job scans the file form, both Review screens with questions open, and both results
with axe-core. It runs in the add-on's CSP frame, without changing that policy; the package is
development-only. The scan fails on serious and critical findings, except exact Wealthfolio UI
elements listed with their reason in `tests/browser/accessibility.mjs` (none currently). It checks
Classic's real colours in light and dark before including contrast; if either is missing, it reports
that contrast was skipped. Run just this check with `pnpm exec playwright-core install webkit` and
`pnpm test:browser webkit:a11y`.

## Wealthfolio compatibility

CI's `wealthfolio-minimum` job installs `@wealthfolio/addon-sdk` and `@wealthfolio/ui` at
`manifest.json`'s `minWealthfolioVersion` on every pull request and on pushes to `main`. It
checks both installed versions, then runs `pnpm runtime`, `pnpm lint`, `pnpm test:coverage` and
`pnpm build`, in that order. The `wealthfolio-latest` job does the same with each package's
newest published version, every Monday at 06:17 UTC and when **CI** is run manually from GitHub's
Actions tab. GitHub emails the user who last changed the schedule when a scheduled run fails
(the repository owner for this schedule); that user must enable Actions email notifications.
It does not open issues. The existing `test` job still uses the pinned dependencies and publishes
the zip for releases; neither compatibility check changes `package.json`, `pnpm-lock.yaml` or
the published zip.

These compatibility checks cover the packages' types and components, not the Wealthfolio app
itself. The separate `wealthfolio-import-minimum` and `wealthfolio-import-latest` jobs install
the ZIP in released Wealthfolio servers and import and reread the made-up CAS on pull requests,
weekly/manual CI and release tags via `pnpm test:wealthfolio`. The browser jobs use the add-on's
sandbox harness instead.

## Random tests

The **Random tests** workflow runs every Monday at 06:23 UTC and can also be run from GitHub's
Actions tab. It has no pull-request trigger: `CI` keeps the fixed checks on pull requests so a PR
only fails because of its own changes. The fixed runs use 100 parser cases from seed `402`,
15 import sequences of up to 6 steps and 50 cases per property; Hegel derives seeds from the
sequence and property tests' identities in CI.

The weekly jobs use a fresh seed for each workflow run (the GitHub run ID), plus:

| Job | Cases |
| --- | --- |
| `random-browser (sequences)` | 200 import sequences, up to 10 steps each |
| `random-browser (fuzz)` | 500 damaged PDFs, in addition to the fixed parser checks |
| `random-properties` | 500 cases per property |

Each job logs its seed and budget before running. The same `HEGEL_SEED` is used for all properties
and the import sequences; it overrides Hegel's per-test identity seeds in the `ci` profile.
`FUZZ_SEED` gives the parser the same seed, since it explicitly sets its own Hegel seed. The
workflow's optional `seed` input can replay a run: enter the seed printed in its log. Rerunning
the same GitHub run keeps its run ID and seed. A new manual or scheduled run gets a new ID.
GitHub only lists a new workflow for manual dispatch once it exists on `main`; until then, PR CI
still runs the fixed checks. If a browser job takes over an hour, lower its cases or steps in
`.github/workflows/random.yml`.

To rerun generated cases locally with the logged seed and budgets:

```bash
HEGEL_SEED=123 PROPERTY_CASES=500 node --test tests/hegel-properties.test.mjs
HEGEL_SEED=123 SEQUENCE_EXAMPLES=200 SEQUENCE_STEPS=10 pnpm test:browser sequences
FUZZ_SEED=123 FUZZ_CASES=500 pnpm test:browser fuzz
```

For a confirmed failure, Hegel also prints a reproduction token. For sequences set `SEQUENCE_REPLAY`
to the quoted token and keep `SEQUENCE_STEPS` unchanged; for parser fuzz set `FUZZ_REPLAY` and use
`FUZZ_TRIALS` instead if the failure depends on earlier reads (see [Parser fuzz check](#parser-fuzz-check)).
For properties, select the failing test with Node's `--test-name-pattern` and put the token in
`new hegel.Hegel((tc) => { ... }).reproduceFailure("token").runSync()` in that test, as shown in
`tests/hegel-properties.test.mjs`. The run seed is still useful when no token is printed.

GitHub turns off scheduled workflows after 60 days without repository activity, even if their
last runs succeeded. If either weekly workflow stops, re-enable it in Actions and check the
repository's activity.

## Coverage

```bash
pnpm runtime          # Pyodide and the wheels some of the tests load
pnpm test:coverage
```

`pnpm test:coverage` runs the same top-level `*.test.mjs` and `*.test.ts` files as `pnpm test` with
Node's built-in coverage. Node 24.23.0 added `--test-coverage-include-all`. A failing test fails
the command, as do totals below 90% lines, 97% branches or 98% functions. After the test results,
Node prints each file's line, branch and function percentages and lists its uncovered lines. The
last row gives the totals. These minimums are just below the current totals; they catch drops, not
how well everything is tested: the report leaves out the pages and Python code, as detailed below.

### Files in the report

- The `src/**` filter limits the report to source files under `src/`. It includes coverage that
  Node can attribute to those files, such as `src/cas/decimal.ts` from `tests/holdings.test.mjs`.
- `--test-coverage-include-all` adds `.js`, `.cjs`, `.mjs`, `.ts`, `.cts` and `.mts`
  files under `src/` with no recorded execution, including `.d.ts` files. These files add lines
  to the totals. They add zero branches and functions, so Node displays 100% in those columns.
  Node counts TypeScript lines it strips away as covered. If it can't strip a file's types, it
  still counts standalone `import type` lines. Two such imports give `src/cas/parser.ts` about 1%
  line coverage. The scan skips `.tsx` and Python files.

### Gaps in this suite's coverage report

- `tests/counts.test.mjs`, `tests/detailed-review.test.mjs`,
  `tests/holdings-review.test.mjs` and `tests/import-page.test.mjs` load the pages and components
  through Vite's server. This setup leaves the execution of those modules unattributed to the
  original files in `src/`. For example, only the stripped type lines in
  `src/components/review/search.ts` count as covered.
- `tests/parser.test.mjs` runs a Vite bundle of `src/cas/parser.ts` and the contents of
  `src/cas/worker.js` as strings in `node:vm`, without file URLs. Node cannot attribute those
  runs to the source files. `worker.js` shows 0% line coverage.
- Pyodide runs casparser and `src/cas/*.py` as Python, outside Node's coverage report.

## Mutation testing

```bash
pnpm test:mutation                              # all targets
pnpm test:mutation --mutate src/cas/decimal.ts  # one file
```

You can run mutation testing right after `pnpm install`. [Stryker](https://stryker-mutator.io)
copies the checkout to `.stryker-tmp/`, leaves out `.cache/`, `assets/`, `dist/`, `.git/` and the
mutation report, and links `node_modules/`. In the copy it makes one small change at a time, called
a mutant, such as turning `<` into `<=`. It uses an initial run to find which test files to run
for each mutant. The settings are in `stryker.config.mjs`.

Stryker 10.1.1's dependency ranges can resolve vulnerable versions of glob, minimatch and qs. The
`overrides` in `pnpm-workspace.yaml` raise glob and minimatch for Stryker 10.1.1 only. pnpm 10
applies them starting with 10.5.1. The lockfile selects typed-rest-client 2.3.0, which allows qs
6.16.1. Version 2.3.1 pins the vulnerable qs 6.15.1. When upgrading Stryker, remove each override if
the new parent resolves a patched version on its own. If the parent still needs the override,
update its version in the selector. Check the resolved versions with
`pnpm why glob minimatch qs --depth Infinity`.

The targets are the `.ts` files under `src/cas/` and `src/lib/`, except `src/cas/parser.ts`,
`src/cas/validate.ts`, `src/lib/focus.ts` and `src/lib/instrument-type.ts`, which none of the
tests below load.
`src/cas/worker.js` and the Python files are outside the `.ts` scope. `--mutate` replaces the
configured targets with a file or a glob for that run.

The selected tests run code in `src/cas` or `src/lib` with Node alone, without Vite or Pyodide.

- `tests/account-labels.test.mjs`
- `tests/amfi.test.mjs`
- `tests/asks.test.mjs`
- `tests/bank-entries.test.mjs`
- `tests/check-private.test.mjs`
- `tests/choices.test.mjs`
- `tests/fund-label.test.mjs`
- `tests/fund-name.test.mjs`
- `tests/hegel-properties.test.mjs`
- `tests/holdings.test.mjs`
- `tests/mapping.test.mjs`
- `tests/new-accounts.test.mjs`
- `tests/parse-warnings.test.mjs`
- `tests/plan-checks.test.mjs`
- `tests/plan.test.mjs`
- `tests/questions-left.test.mjs`
- `tests/review-format.test.mjs`
- `tests/review.test.mjs`
- `tests/start.test.mjs`

A new test file that does the same belongs in `tap.testFiles` in `stryker.config.mjs`.
By default, `tests/hegel-properties.test.mjs` draws 50 random cases locally, so the mutants it
kills can vary from run to run. `PROPERTY_CASES` changes that budget; it must be a positive safe
integer. In CI, Hegel seeds its generator from each test's identity unless `HEGEL_SEED` is set.

Open `reports/mutation/mutation.html` in a browser to see the changes in each file and their
results. The terminal shows totals per file. The following results count toward the score.

- **Killed** means a test failed. A test file that throws while loading also counts as a failure.
- **Timeout** means the run reached a time limit or a limit on how many times the code can run.
- **Survived** means all tests run against the mutant passed.
- **NoCoverage** means none of the selected test files ran the changed code in the initial run,
  so Stryker skips that mutant. Other tests may still reach the code.

The mutation score, **Of total** in the report, divides killed and timed-out mutants by the total
of those four results. **Of covered** also drops `NoCoverage` from the total. Errors and ignored
mutants are outside both scores. `thresholds.break` in `stryker.config.mjs` fails the run if
**Of total** falls below the configured score.

Stryker runs one test file at a time. Measured default runs took about 48 to 64 minutes on a
16-thread laptop. During the 64-minute run, Stryker and its child processes averaged 1.4 CPU cores
over one minute. Their highest combined resident memory reading was 303 MiB in a separate
one-minute sample. Stryker removes its temporary copy after a successful run.

To run it on GitHub, open the repository's Actions tab, pick **Mutation testing** and press
**Run workflow**. It runs every Tuesday at 06:37 UTC, as well as by hand, using `pnpm test:mutation`
on Ubuntu 24.04 with Node 24 and pnpm 10. It uploads `mutation.html` as the `mutation-report`
artifact even when the score is below the threshold. To check that behavior, dispatch it with
the optional `threshold` input set to `100`; use a normal run for the configured threshold.
`MUTATION_BREAK` is the equivalent environment override for local runs.

## Parser fuzz check

`tests/browser/parser-fuzz.mjs` gives the add-on's parser damaged copies of two made-up statements:
`tests/fixtures/made-up-cas.pdf`, read with its password `ABCDE1234F`, and
`tests/fixtures/made-up-cas-no-password.pdf`, read with an empty password. A plain
`pnpm test:browser` runs it after the import sequences in Chromium; CI runs both separately from
the browser page checks in `browser (sequences-fuzz)`. To run fuzz alone:

```bash
pnpm runtime                               # Pyodide and the wheels the parser loads
pnpm exec playwright-core install chromium
pnpm test:browser fuzz
```

To run both checks as CI does, use `pnpm test:browser sequences fuzz`.

Its page runs the parser in the same sandboxed frame as the other browser checks. It starts one parser,
with the add-on's Worker running Pyodide from the packaged files, and reads one PDF at a time through
`CasParser.parse` in `src/cas/parser.ts`. Each read must end in one of these:

- a statement that `isStatement` and `readablePeriod` in `src/cas/validate.ts` accept
- a read error: a `CasError` of kind `parse`, `unsupported` or `password`

A `runtime` error, which stops the parser, fails the check. So does any other error, a page crash
or unexpected close, a browser disconnect, a read that takes over 30 seconds or a parser that
takes over 90 seconds to start. On a stall, the runner closes the page and reports any failure to
close it.

The default run gives the parser these PDFs, in order:

1. The first half of each statement, which ends before its cross-reference table. Both must be read
   errors.
2. 100 cases that [Hegel](https://hegel.dev/) draws from seed 402. Each takes one of the two statements
   and either cuts it short or applies 1 to 8 XOR operations with masks from 1 to 255. Two operations
   can touch the same byte.
3. `made-up-cas-no-password.pdf`, intact, with an empty password. It must read as
   `tests/fixtures/made-up-cas.json`.

Hegel's cases must successfully exercise both kinds of damage on each fixture. The summary shows
the counts for each fixture and damage type and how the reads ended.

For more cases, set `FUZZ_CASES` to a positive safe integer. For different cases, set `FUZZ_SEED` to a
whole number from 0 through 2⁶⁴ − 1.

```bash
FUZZ_CASES=500 pnpm test:browser fuzz
FUZZ_CASES=500 FUZZ_SEED=$RANDOM pnpm test:browser fuzz
```

### Replaying a failure

The parser reads every PDF in turn, so a failure may depend on the PDFs it read before. When a trial
fails, the runner prints the first failure and every attempted trial through it. If a page crash,
unexpected close or browser disconnect follows the reads and no trial has failed, it prints all
attempted trials. The replay is a JSON array with one trial per line.

```json
[
{"trial":1,"check":"severe truncation","fixture":"made-up-cas.pdf","password":"ABCDE1234F","mutations":[{"truncate":4435}],"expect":"read error"},
{"trial":2,"check":"severe truncation","fixture":"made-up-cas-no-password.pdf","password":"","mutations":[{"truncate":3802}],"expect":"read error"},
{"trial":3,"fixture":"made-up-cas.pdf","password":"ABCDE1234F","mutations":[{"flip":4021,"xor":90},{"flip":12,"xor":1}]}
]
```

Each trial gives the statement, the password it was read with, and its mutations in order:
`{"truncate": n}` keeps the first n bytes, and `{"flip": i, "xor": m}` XORs byte i with m.
`"intact": true` marks a PDF that the mutations left unchanged. `check` names a fixed check, and
`expect` says what that check requires. Save the array, from `[` to `]`, as a file, and give its
trials to a new parser, with the same checks:

```bash
FUZZ_TRIALS=fuzz-trials.json pnpm test:browser fuzz
```

`FUZZ_TRIALS` runs the file's trials in order, including any fixed checks recorded in the file. Delete
trials to see which ones the failure needs. Leave at least one trial. The runner numbers the trials
again in file order and checks that every mutation fits the buffer at that point in the trial.

A `runtime` error, a crash or a timeout ends Hegel's run at once. For other failures in generated
cases, Hegel retries on the same parser and tries to shrink failures it can reproduce. When Hegel
confirms a failure, it prints its draws and a `.reproduceFailure("…")` line. Set `FUZZ_REPLAY` to the
quoted text to try that case on a fresh parser. Hegel can retry the same input there, too.

```bash
FUZZ_REPLAY='paste the quoted text here' pnpm test:browser fuzz
```

If the case no longer fails, Hegel reports `DidNotReproduceError`. Use the ordered trial file for
failures that depend on earlier inputs. Set one replay option at a time. `FUZZ_CASES` and `FUZZ_SEED`
apply to generated runs. Local generated runs use Hegel's `.hegel/` database to save and retry
confirmed failures. Hegel's CI profile disables the database.
