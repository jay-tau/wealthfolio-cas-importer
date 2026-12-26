import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { strFromU8, unzipSync } from "fflate";

const files = unzipSync(await readFile(process.env.CAS_BROWSER_TRACE));
const trace = Object.keys(files).find((name) => name.endsWith(".trace"));
assert.ok(trace, "Playwright trace is missing");
const calls = new Map();
const totals = new Map();
const add = (name, ms) => {
  const { count, total } = totals.get(name) ?? { count: 0, total: 0 };
  totals.set(name, { count: count + 1, total: total + ms });
};

for (const line of strFromU8(files[trace]).trim().split("\n")) {
  const event = JSON.parse(line);
  if (event.type === "before") calls.set(event.callId, event);
  const call = calls.get(event.callId);
  if (!call) continue;
  if (event.type === "log" && event.message.trim() === "performing click action") {
    call.clickStarted ??= event.time;
  }
  if (event.type === "after") {
    calls.delete(event.callId);
    const elapsed = event.endTime - call.startTime;
    const name = `${call.class}.${call.method}`;
    add(name, elapsed);
    if (call.clickStarted !== undefined) add("Before click dispatch (locator, actionability, scroll, hit test)", call.clickStarted - call.startTime);
    if (name === "Frame.evaluateExpression") {
      add(call.params.expression.includes("requestAnimationFrame") ? "Frame evaluation with paint waits" : "Other frame evaluations", elapsed);
    }
  }
}

assert.ok(totals.has("Frame.click") && totals.has("Before click dispatch (locator, actionability, scroll, hit test)"));
for (const [name, { count, total }] of [...totals].sort((a, b) => b[1].total - a[1].total)) {
  console.log(`${name}\t${count} calls\t${(total / 1000).toFixed(2)} s\t${(total / count).toFixed(2)} ms/call`);
}
