# Coverage and mutation testing

`pnpm test:coverage` reports Node's test coverage for `src/`. `pnpm test:mutation` changes code in
`src/cas` and `src/lib` to see whether a test fails. Both checks are opt-in and have no minimum score.

Use Node 24.23.0 or a newer 24.x release and pnpm 10. Run `pnpm install` first.

## Coverage

```bash
pnpm runtime          # Pyodide and the wheels some of the tests load
pnpm test:coverage
```

`pnpm test:coverage` runs the same tests as `pnpm test` (`node --test tests/*.test.mjs`) with
Node's built-in coverage. Node 24.23.0 added `--test-coverage-include-all`. A failing test fails
the command. After the test results, Node prints each file's line, branch and function percentages
and lists its uncovered lines. The last row gives the totals.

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
By default, `tests/hegel-properties.test.mjs` draws random cases locally, so the mutants it kills
can vary from run to run. In CI, Hegel seeds its generator from each test's identity.

Open `reports/mutation/mutation.html` in a browser to see the changes in each file and their
results. The terminal shows totals per file. The following results count toward the score.

- **Killed** means a test failed. A test file that throws while loading also counts as a failure.
- **Timeout** means the run reached a time limit or a limit on how many times the code can run.
- **Survived** means all tests run against the mutant passed.
- **NoCoverage** means none of the selected test files ran the changed code in the initial run,
  so Stryker skips that mutant. Other tests may still reach the code.

The mutation score, **Of total** in the report, divides killed and timed-out mutants by the total
of those four results. **Of covered** also drops `NoCoverage` from the total. Errors and ignored
mutants are outside both scores.

Stryker runs one test file at a time. Measured default runs took about 48 to 64 minutes on a
16-thread laptop. During the 64-minute run, Stryker and its child processes averaged 1.4 CPU cores
over one minute. Their highest combined resident memory reading was 303 MiB in a separate
one-minute sample. Stryker removes its temporary copy after a successful run.

To run it on GitHub, open the repository's Actions tab, pick **Mutation testing** and press
**Run workflow**. It runs `pnpm test:mutation` on Ubuntu 24.04 with Node 24 and pnpm 10 and
uploads `mutation.html` as the `mutation-report` artifact.
