// `pnpm test:mutation`: changes code in src/cas and src/lib, one change at a time, and checks that
// a test fails. See docs/testing.md.
export default {
  plugins: ["@stryker-mutator/tap-runner"],
  testRunner: "tap",
  // Runs only the test files that run a change's code.
  coverageAnalysis: "perTest",
  concurrency: 1,
  thresholds: { break: Number(process.env.MUTATION_BREAK || 84) },
  mutate: [
    "src/cas/**/*.ts",
    "src/lib/**/*.ts",
    // None of the test files below load these.
    "!src/cas/parser.ts",
    "!src/cas/validate.ts",
    "!src/lib/focus.ts",
    "!src/lib/instrument-type.ts",
  ],
  tap: {
    // The tests that run src/cas or src/lib without Vite or Pyodide.
    testFiles: [
      "tests/account-labels.test.mjs",
      "tests/amfi.test.mjs",
      "tests/asks.test.mjs",
      "tests/bank-entries.test.mjs",
      "tests/check-private.test.mjs",
      "tests/choices.test.mjs",
      "tests/fund-label.test.mjs",
      "tests/fund-name.test.mjs",
      "tests/hegel-properties.test.mjs",
      "tests/holdings.test.mjs",
      "tests/mapping.test.mjs",
      "tests/new-accounts.test.mjs",
      "tests/parse-warnings.test.mjs",
      "tests/plan-checks.test.mjs",
      "tests/plan.test.mjs",
      "tests/questions-left.test.mjs",
      "tests/review-format.test.mjs",
      "tests/review.test.mjs",
      "tests/start.test.mjs",
    ],
    // Node's test runner runs each file in the process Stryker starts and prints TAP for Stryker
    // to read. A file that fails to load fails like a test, as in `pnpm test`.
    nodeArgs: ["--test", "--test-isolation=none", "--test-reporter=tap"],
  },
  // Not copied into Stryker's temporary copy of the checkout (.stryker-tmp/).
  ignorePatterns: ["/.cache", "/assets", "/dist"],
  htmlReporter: { fileName: "reports/mutation/mutation.html" },
};
