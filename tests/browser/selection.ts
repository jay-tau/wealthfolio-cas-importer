const groups = ["detailed", "holdings"];

export const browserRuns = (args: string[]) => (args.length ? args : ["chromium", "firefox"]).map((arg) => {
  if (arg === "sequences" || arg === "fuzz") return { name: arg, groups: [], checks: [arg] };
  const [name, group, extra] = arg.split(":");
  if (name === "webkit" && group === "a11y" && extra === undefined) return { name, groups: [], checks: ["a11y"] };
  if (!["chromium", "firefox", "webkit"].includes(name) || extra !== undefined ||
      (group !== undefined && !groups.includes(group))) {
    throw new Error(`Unknown browser check: ${arg}. Use chromium, firefox or webkit, optionally with :detailed or :holdings, webkit:a11y, or use sequences or fuzz.`);
  }
  return {
    name,
    groups: group ? [group] : groups,
    checks: name === "webkit" && !group ? ["a11y"] : name === "chromium" && !args.length ? ["sequences", "fuzz"] : [],
  };
});
