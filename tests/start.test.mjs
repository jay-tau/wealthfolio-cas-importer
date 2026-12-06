// Work started from a click or an effect, which can't wait for it: a rejection it lets through goes
// to Wealthfolio's log.
import assert from "node:assert/strict";
import { test } from "node:test";
import { invalidateQueries, start } from "../src/lib/start.ts";

const logger = () => {
  const logged = [];
  return { logged, error: (message) => logged.push(message) };
};
const settled = () => new Promise((resolve) => setImmediate(resolve));

test("a rejection the work lets through is logged instead of going unhandled", async () => {
  const log = logger();
  start(log, Promise.reject(new Error("boom")));
  await settled();
  assert.deepEqual(log.logged, ["Unexpected failure: Error: boom"]);
});

test("work that finishes logs nothing", async () => {
  const log = logger();
  start(log, Promise.resolve("done"));
  await settled();
  assert.deepEqual(log.logged, []);
});

test("query invalidation handles both the iframe promise and a void return", async () => {
  const log = logger();
  const calls = [];
  const api = {
    logger: log,
    query: {
      invalidateQueries: (keys) => {
        calls.push(keys);
        if (keys[0] === "holdings") return Promise.reject(new Error("refresh"));
      },
    },
  };
  invalidateQueries(api, "holdings");
  invalidateQueries(api, "activities");
  assert.deepEqual(calls, [["holdings"], ["activities"]]);
  await settled();
  assert.deepEqual(log.logged, ["Unexpected failure: Error: refresh"]);
});
