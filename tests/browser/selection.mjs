export const browserRuns = (args) => (args.length ? args : ["chromium", "firefox"]).map((name) => ({
  name,
  checks: name === "sequences" || name === "fuzz" ? [name]
    : name === "chromium" && !args.length ? ["sequences", "fuzz"] : [],
}));
