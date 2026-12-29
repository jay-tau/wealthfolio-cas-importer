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
      "tests/account-labels.test.ts",
      "tests/amfi.test.ts",
      "tests/asks.test.ts",
      "tests/bank-entries.test.ts",
      "tests/check-private.test.ts",
      "tests/choices.test.mjs",
      "tests/fund-label.test.ts",
      "tests/fund-name.test.ts",
      "tests/hegel-properties.test.ts",
      "tests/holdings.test.mjs",
      "tests/mapping.test.mjs",
      "tests/new-accounts.test.ts",
      "tests/parse-warnings.test.ts",
      "tests/plan-checks.test.ts",
      "tests/plan.test.mjs",
      "tests/questions-left.test.ts",
      "tests/review-format.test.ts",
      "tests/review.test.ts",
      "tests/start.test.ts",
    ],
    // Node's test runner runs each file in the process Stryker starts and prints TAP for Stryker
    // to read. A file that fails to load fails like a test, as in `pnpm test`.
    nodeArgs: ["--test", "--test-isolation=none", "--test-reporter=tap"],
  },
  // Not copied into Stryker's temporary copy of the checkout (.stryker-tmp/).
  ignorePatterns: ["/.cache", "/assets", "/dist"],
  htmlReporter: { fileName: "reports/mutation/mutation.html" },
};
