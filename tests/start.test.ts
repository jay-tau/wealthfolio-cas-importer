// Work started from a click or an effect, which can't wait for it: a rejection it lets through goes
// to Wealthfolio's log.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AddonContext } from "@wealthfolio/addon-sdk";
import { invalidateQueries, start } from "../src/lib/start.ts";

const logger = () => {
  const logged: string[] = [];
  // Fake host: only the error method is used.
  return ({ logged, error: (message: string) => logged.push(message) } satisfies Pick<AddonContext["api"]["logger"], "error"> & { logged: string[] }) as unknown as AddonContext["api"]["logger"] & { logged: string[] };
};
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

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
  const calls: string[][] = [];
  // Fake host: only the logger and query invalidation are used.
  const api = ({
    logger: log,
    query: {
      invalidateQueries: (keys: string[]): void | Promise<never> => {
        calls.push(keys);
        if (keys[0] === "holdings") return Promise.reject(new Error("refresh"));
      },
    },
  } satisfies { logger: AddonContext["api"]["logger"]; query: { invalidateQueries(keys: string[]): void | Promise<never> } }) as unknown as AddonContext["api"];
  invalidateQueries(api, "holdings");
  invalidateQueries(api, "activities");
  assert.deepEqual(calls, [["holdings"], ["activities"]]);
  await settled();
  assert.deepEqual(log.logged, ["Unexpected failure: Error: refresh"]);
});
