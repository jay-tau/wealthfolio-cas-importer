// Reads damaged copies of the made-up statements with the add-on's PDF parser (#402). Each read must
// give a statement the add-on's checks accept, or a read error: a `parse`, `unsupported` or `password`
// CasError. A stopped parser (a `runtime` CasError), any other error, a crashed page or a read with no
// answer in time fails the check.
//
// tests/browser/sandbox.ts runs this in Chromium, after the import sequences, or on its own with
// `node tests/browser/sandbox.ts fuzz`. Its page runs the real parser in the sandboxed frame: the
// add-on's Worker, running Pyodide from the packaged files, through `CasParser.parse` itself rather than
// the harness's wrapper. One parser reads every PDF in turn, so a read may depend on the ones before it.
//
// The default run reads a fixed severe truncation of each statement, which must be a read error. Then
// it reads FUZZ_CASES cases (default 100) that Hegel draws from FUZZ_SEED (default 402): a statement cut
// short, or with 1 to 8 byte flips. It ends with the intact statement without a password, which must
// read as tests/fixtures/made-up-cas.json. A failure prints the inputs through the first failed trial,
// to replay with FUZZ_TRIALS. docs/testing.md says how.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { Frame, Page } from "playwright-core";
import type { CasData } from "../../src/cas/types.ts";

// The made-up statements, and the password each is read with.
const fixtures: Record<string, { password: string; bytes?: Buffer }> = {
  "made-up-cas.pdf": { password: "ABCDE1234F" },
  "made-up-cas-no-password.pdf": { password: "" },
};
for (const [name, fixture] of Object.entries(fixtures)) fixture.bytes = await readFile(`tests/fixtures/${name}`);
const expected: CasData = JSON.parse(await readFile("tests/fixtures/made-up-cas.json", "utf8"));

type Mutation = { truncate: number; flip?: never; xor?: never } | { truncate?: never; flip: number; xor: number };
type Trial = {
  check?: string;
  fixture: string;
  password: string;
  mutations: Mutation[];
  expect?: "read error" | "made-up-cas.json";
};
type SentTrial = Trial & { trial: number; intact?: true };

// This runner's limits on Python's start and on each read. The parser's own are 120 s and 300 s.
const startMs = 90_000;
const readMs = 30_000;

const wholeNumber = (name: string, fallback: string) => {
  const value = process.env[name] || fallback;
  assert.match(value, /^\d+$/, `${name} must be a whole number`);
  return value;
};
const generatedSettings = () => {
  const testCases = Number(wholeNumber("FUZZ_CASES", "100"));
  assert.ok(Number.isSafeInteger(testCases) && testCases > 0, "FUZZ_CASES must be a positive safe integer");
  const seed = BigInt(wholeNumber("FUZZ_SEED", "402"));
  assert.ok(seed < 2n ** 64n, "FUZZ_SEED must fit in an unsigned 64-bit integer");
  return { testCases, seed, suppressHealthCheck: [hegel.HealthCheck.TooSlow] };
};

/**
 * A copy of the fixture with the mutations made in order. `{ truncate: n }` keeps its first n bytes;
 * `{ flip: i, xor: m }` XORs byte i with m.
 */
const damaged = ({ fixture, mutations }: Pick<Trial, "fixture" | "mutations">) => {
  let bytes = Buffer.from(fixtures[fixture].bytes!);
  for (const mutation of mutations) {
    if ("truncate" in mutation) bytes = bytes.subarray(0, mutation.truncate);
    else bytes[mutation.flip] ^= mutation.xor;
  }
  return bytes;
};

// The first half of a statement, which ends long before its cross-reference table.
const severeTruncation = (fixture: string): Trial => {
  const { bytes, password } = fixtures[fixture]!;
  // All fixture bytes are loaded above before generating or replaying a trial.
  const truncate = Math.floor(bytes!.length / 2);
  assert.ok(truncate < bytes!.indexOf("\nxref\n"), `half of ${fixture} ends before its cross-reference table`);
  return { check: "severe truncation", fixture, password, mutations: [{ truncate }], expect: "read error" };
};
const intact: Trial = { check: "intact statement", fixture: "made-up-cas-no-password.pdf", password: "", mutations: [], expect: "made-up-cas.json" };

// Validate the whole file before sending any trial. The file order is authoritative after editing.
const replayTrials = async (file: string) => {
  const trials: Trial[] = JSON.parse(await readFile(file, "utf8"));
  assert.ok(Array.isArray(trials) && trials.length > 0, "FUZZ_TRIALS must contain a nonempty array");
  for (const [index, trial] of trials.entries()) {
    const label = `FUZZ_TRIALS trial ${index + 1}`;
    assert.ok(trial && typeof trial === "object" && !Array.isArray(trial), `${label}: expected an object`);
    const { check, fixture, password, mutations, expect }: Trial = trial;
    assert.ok(typeof fixture === "string" && Object.hasOwn(fixtures, fixture), `${label}: unknown fixture`);
    assert.equal(typeof password, "string", `${label}: expected a password string`);
    assert.ok(check === undefined || typeof check === "string", `${label}: expected a check name`);
    assert.ok([undefined, "read error", "made-up-cas.json"].includes(expect), `${label}: invalid expectation`);
    assert.ok(Array.isArray(mutations), `${label}: expected a mutations array`);
    let length = fixtures[fixture].bytes!.length;
    for (const mutation of mutations) {
      const keys = Object.keys(mutation ?? {});
      if (keys.length === 1 && Number.isInteger(mutation.truncate) && mutation.truncate! >= 0 && mutation.truncate! <= length) {
        length = mutation.truncate!;
      } else {
        assert.ok(keys.length === 2 && Number.isInteger(mutation.flip) && mutation.flip! >= 0 && mutation.flip! < length &&
          Number.isInteger(mutation.xor) && mutation.xor! >= 1 && mutation.xor! <= 255, `${label}: invalid mutation ${JSON.stringify(mutation)}`);
      }
    }
  }
  return trials;
};

// The parser stopped, or the page crashed or stalled and was closed: no more reads. Hegel stops its
// run at an EngineError, rather than trying the case again or shrinking it.
class Stopped extends hegel.EngineError {}
// Any other failure of the check, which says what went wrong without its stack.
class Failed extends Error {}

// `promise`'s result, or `late` if `ms` pass first.
const race = <T, Late = undefined>(promise: Promise<T>, ms: number, late?: Late) => {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<Late | undefined>((resolve) => { timer = setTimeout(resolve, ms, late); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};
const tooLate = Symbol("too late");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const readErrorKinds = ["parse", "unsupported", "password"];

/** Fuzzes the parser on the page at `url`, in a tab from `open`. Returns whether every read passed. */
export async function checkParserFuzz({ open, url }: { open: () => Promise<Page>; url: string }) {
  const { FUZZ_TRIALS: file, FUZZ_REPLAY: replay } = process.env;
  assert.ok(!(file && replay), "Set only one of FUZZ_TRIALS and FUZZ_REPLAY");
  const settings = file || replay ? undefined : generatedSettings();
  if (settings) console.log(`  parser fuzz: seed ${settings.seed}, case budget ${settings.testCases}`);
  const tab = await open();
  const browser = tab.context?.().browser();
  let crashed = false;
  let notifyCrash: (() => void) | undefined;
  tab.on("crash", () => {
    crashed = true;
    notifyCrash?.();
  });
  // Abandon the Playwright call on a crash or timeout. It may reject later, when the page closes.
  const within = async <T>(action: () => Promise<T>, ms: number, what: string) => {
    if (crashed) throw new Stopped("the page crashed");
    const crash = new Promise<void>((resolve) => { notifyCrash = resolve; });
    try {
      const result = await race<Awaited<T> | void, typeof tooLate>(Promise.race([crash, Promise.resolve().then(action)]), ms, tooLate);
      if (crashed) throw new Stopped("the page crashed");
      if (result === tooLate) throw new Stopped(`${what} took over ${ms / 1000} s`);
      return result!;
    } finally {
      notifyCrash = undefined;
    }
  };

  let frame!: Frame;
  // Every attempted trial, in order, each noted before sending it.
  const sent: SentTrial[] = [];
  let firstFailure: { trial: number; message: string } | undefined;
  const failure = (trial: SentTrial, message: string, stopped?: boolean) => {
    message = `trial ${trial.trial}: ${message}`;
    firstFailure ??= { trial: trial.trial, message };
    return stopped ? new Stopped(message) : new Failed(message);
  };
  const changed = Object.fromEntries(Object.keys(fixtures).map((fixture) => [fixture, { truncation: 0, flips: 0 }]));
  const outcomes: Record<string, number> = { statement: 0 };

  const read = async ({ check, fixture, password, mutations, expect }: Trial) => {
    const pdf = damaged({ fixture, mutations });
    const unchanged = pdf.equals(fixtures[fixture].bytes!) || undefined;
    const trial: SentTrial = { trial: sent.length + 1, check, fixture, password, mutations, intact: unchanged, expect };
    sent.push(trial);
    let result;
    try {
      result = await within(() => frame.evaluate(([base64, password]) => window.fuzz!(base64, password),
        [pdf.toString("base64"), password]), readMs, "the read");
    } catch (error) {
      const what = error instanceof Stopped ? error.message : crashed ? "the page crashed"
        : `the page failed: ${String((error as { message?: string } | null | undefined)?.message ?? error).split("\n")[0]}`;
      throw failure(trial, what, true);
    }
    if (result?.outcome === "runtime") throw failure(trial, `the parser stopped: ${result.message}`, true);
    if (result?.outcome === "thrown") throw failure(trial, `the parser threw ${result.detail}`);
    if (result?.outcome === "unchecked statement") throw failure(trial, "the parser returned a reply that isStatement or readablePeriod refuses");
    const statement = result?.outcome === "statement" && result.data && typeof result.data === "object";
    const readError = result?.outcome === "read error" && readErrorKinds.includes(result.kind);
    if (!statement && !readError) throw failure(trial, "the browser harness returned an invalid fuzz reply");
    if (expect === "read error" && !readError) throw failure(trial, "read as a statement, not a read error");
    if (expect === "made-up-cas.json") {
      if (!statement) throw failure(trial, `a read error (${result.kind}), not tests/fixtures/made-up-cas.json`);
      try {
        assert.deepEqual(result.data, expected);
      } catch (error) {
        throw failure(trial, `doesn't read as tests/fixtures/made-up-cas.json: ${(error as Error).message}`);
      }
    }
    const key = statement ? "statement" : result.kind!;
    outcomes[key] = (outcomes[key] ?? 0) + 1;
    return !unchanged;
  };

  // A case Hegel draws: one of the statements, cut short or with some bytes changed.
  const fuzzCase = async (tc: hegel.TestCase) => {
    const fixture = tc.draw(gs.sampledFrom(Object.keys(fixtures)), "fixture");
    const size = fixtures[fixture].bytes!.length;
    const damage = tc.draw(gs.sampledFrom(["truncation", "flips"] as const), "damage");
    const offset = gs.integers({ minValue: 0, maxValue: size - 1 });
    const mutations = damage === "truncation"
      ? [{ truncate: tc.draw(offset, "length") }]
      : tc.draw(gs.arrays(gs.record({ flip: offset, xor: gs.integers({ minValue: 1, maxValue: 255 }) }), { minSize: 1, maxSize: 8 }), "flips");
    if (await read({ fixture, password: fixtures[fixture].password, mutations })) changed[fixture][damage]++;
  };

  let passed = true;
  let what;
  let alreadyClosed;
  try {
    const trials = file ? await replayTrials(file) : null;
    const { fuzz: started, error } = await within(async () => {
      await tab.goto(url, { timeout: 0 });
      await tab.waitForFunction(() => window.result, null, { timeout: 0 });
      return tab.evaluate(() => window.result!);
    }, startMs, "Python's start");
    if (started !== "ready") throw new Failed(`the parser didn't start: ${error}`);
    frame = tab.frames()[1];

    if (trials) {
      for (const trial of trials) await read(trial);
      what = `the trials in ${file}`;
    } else if (replay) {
      // Fails again, or throws a DidNotReproduceError.
      await new hegel.Hegel(fuzzCase).reproduceFailure(replay).run();
    } else {
      for (const fixture of Object.keys(fixtures)) await read(severeTruncation(fixture));
      await new hegel.Hegel(fuzzCase).settings(settings!).run();
      await read(intact);
      // Count damage only if it changed the PDF: two flips can cancel each other.
      const missed = Object.entries(changed).flatMap(([fixture, kinds]) =>
        Object.entries(kinds).filter(([, n]) => n === 0).map(([damage]) => `${fixture} ${damage}`));
      if (missed.length) throw new Failed(`Hegel's cases had no ${missed.join(", no ")}: raise FUZZ_CASES or change FUZZ_SEED`);
      const cut = Object.entries(changed).map(([fixture, { truncation, flips }]) =>
        `${fixture} ${plural(truncation, "truncation")} and ${flips} with flipped bytes`);
      what = `seed ${settings!.seed}, case budget ${settings!.testCases} (${cut.join("; ")})`;
    }
  } catch (error) {
    passed = false;
    // The check's own failures say what went wrong; anything else may need its stack.
    console.log(`  FAILED: parser fuzz: ${error instanceof Stopped || error instanceof Failed ? error.message : (error as { stack?: string } | null | undefined)?.stack ?? error}`);
  } finally {
    alreadyClosed = tab.isClosed();
    if (!alreadyClosed) {
      try {
        await race(tab.close(), 10_000);
        if (!tab.isClosed()) {
          passed = false;
          console.log("  FAILED: parser fuzz: closing the page: the page was still open after the close attempt");
        }
      } catch (error) {
        passed = false;
        console.log(`  FAILED: parser fuzz: closing the page: ${(error as { message?: string } | null | undefined)?.message ?? error}`);
      }
    }
  }
  // Playwright can treat a browser disconnect as a successful page close.
  const interruption = crashed ? "the page crashed"
    : browser?.isConnected() === false ? "the browser disconnected"
    : alreadyClosed ? "the page closed unexpectedly"
    : undefined;
  if (interruption && !firstFailure && sent.length) {
    passed = false;
    console.log(`  FAILED: parser fuzz: ${interruption} after the reads`);
  }
  if (!passed) {
    if (firstFailure) console.log(`  First failure: ${firstFailure.message}`);
    const through = firstFailure?.trial ?? (interruption ? sent.length : 0);
    if (through) {
      console.log(`  Attempted trials, in order, through trial ${through}. To give them to a new parser, ` +
        "save the lines from [ to ] as a file, and run FUZZ_TRIALS=<file> pnpm test:browser fuzz:");
      console.log(`[\n${sent.slice(0, through).map((trial) => JSON.stringify(trial)).join(",\n")}\n]`);
    }
    return false;
  }
  const { statement, ...errors } = outcomes;
  const readErrors = Object.values(errors).reduce((sum, n) => sum + n, 0);
  const kinds = Object.entries(errors).map(([kind, n]) => `${kind} ${n}`).join(", ");
  console.log(`  parser fuzz: ${what}; ${plural(sent.length, "read")}: ${plural(statement, "statement")}, ` +
    `${plural(readErrors, "read error")}${kinds && ` (${kinds})`}`);
  return true;
}
