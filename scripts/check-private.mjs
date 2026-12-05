// Checks the owner's real statements offline and prints counts only (#379). Reads the statements
// that $CAS_PRIVATE_DIR/check-private.json lists in a Bubblewrap sandbox without network
// (check-private-worker.mjs), parses and prepares each as the add-on does, and compares their
// counts with $CAS_PRIVATE_DIR/check-private-baseline.json. Linux and Node 24 or newer only.
//
// Usage, from the repo root, after `pnpm install` and `pnpm runtime`:
//   CAS_PRIVATE_DIR=<directory> node scripts/check-private.mjs [--update-baseline]
//
// It prints only slot IDs, pass or fail, the counts that changed, and fixed error codes.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(import.meta.dirname, "..");
const BWRAP = "/usr/bin/bwrap";
const WORKER = "scripts/check-private-worker.mjs";
/** What the worker needs from the checkout, besides itself, mounted read-only at the same paths. */
const CHECKOUT = ["package.json", "src", "scripts/check-private.mjs", "tests/runtime.mjs", "node_modules", "assets/runtime"];
/** Where the sandbox finds each statement and its password: <slot>.pdf and <slot>.password. */
export const SLOTS_DIR = "/slots";
const MANIFEST = "check-private.json";
const BASELINE = "check-private-baseline.json";
const SLOT = /^S[0-9]{1,4}$/;
const TIMEOUT_MS = 30 * 60 * 1000;
/** Larger manifests, baselines or worker results are refused. */
const MAX_TEXT = 1024 * 1024;

// The SDK's ACTIVITY_TYPES (tests/check-private.test.mjs checks they match).
const ACTIVITY_TYPES = ["BUY", "SELL", "SPLIT", "DIVIDEND", "INTEREST", "DEPOSIT", "WITHDRAWAL", "TRANSFER_IN", "TRANSFER_OUT", "FEE", "TAX", "CREDIT", "ADJUSTMENT", "UNKNOWN"];

/**
 * Every count a statement gets, in this order, each zero where it doesn't apply: casparser's warnings
 * by kind; a detailed statement's folios, schemes, transaction rows, schemes whose rows add up to
 * their closing balance within casparser's tolerance or not, import rows by type, held
 * transactions and rows left out by kind; a summary or depository statement's holdings by kind,
 * holdings left out and accounts whose holdings don't add up to their printed values.
 */
export const COUNT_KEYS = [
  ...["balance", "closing", "skipped", "value", "other"].map((kind) => `warnings.${kind}`),
  "folios",
  "schemes",
  "transactionRows",
  "schemesWithinTolerance",
  "schemesOutsideTolerance",
  ...ACTIVITY_TYPES.map((type) => `rows.${type}`),
  "heldTransactions",
  ...["unchosen", "opening", "scheme", "reversal", "row"].map((kind) => `leftOut.${kind}`),
  ...["fund", "share", "bond", "nps"].map((kind) => `holdings.${kind}`),
  "holdingsLeftOut",
  "accountGaps",
];

/** Why the worker couldn't count a statement. */
export const SLOT_ERRORS = [
  "IncorrectPasswordError",
  "ParseError",
  "UnsupportedStatement",
  "UnreadablePeriod",
  "PrepareError",
  "PasswordNotUtf8",
  "FileChanged",
];

/** Stops the check with a fixed code, and the slot it's about if any. */
class CheckError extends Error {
  constructor(code, slot) {
    super(code);
    this.code = code;
    this.slot = slot;
  }
}

const plainObject = (value) => value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
const hasKeys = (value, keys) => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

/** A record's counts, if it has exactly COUNT_KEYS, each a nonnegative safe integer. */
function validCounts(counts) {
  if (!plainObject(counts) || !hasKeys(counts, COUNT_KEYS)) return undefined;
  const valid = COUNT_KEYS.every((key) => Number.isSafeInteger(counts[key]) && counts[key] >= 0 && !Object.is(counts[key], -0));
  return valid ? Object.fromEntries(COUNT_KEYS.map((key) => [key, counts[key]])) : undefined;
}

/**
 * The worker's output, if it is one line of JSON with a record for each of `slots` and nothing else:
 * `{ slot, counts }` or `{ slot, error }` with a code from SLOT_ERRORS. Undefined otherwise.
 * Returned in the order of `slots`.
 */
export function validateResult(text, slots) {
  if (typeof text !== "string" || text.length > MAX_TEXT || !text.endsWith("\n")) return undefined;
  let value;
  try {
    value = JSON.parse(text.slice(0, -1));
  } catch {
    return undefined;
  }
  if (text.slice(0, -1).includes("\n") || !plainObject(value) || !hasKeys(value, ["results"]) || !Array.isArray(value.results)) return undefined;
  if (value.results.length !== slots.length) return undefined;
  const found = new Map();
  for (const record of value.results) {
    if (!plainObject(record) || typeof record.slot !== "string" || !slots.includes(record.slot) || found.has(record.slot)) return undefined;
    if (hasKeys(record, ["slot", "error"]) && SLOT_ERRORS.includes(record.error)) {
      found.set(record.slot, { slot: record.slot, error: record.error });
    } else if (hasKeys(record, ["slot", "counts"])) {
      const counts = validCounts(record.counts);
      if (!counts) return undefined;
      found.set(record.slot, { slot: record.slot, counts });
    } else {
      return undefined;
    }
  }
  return slots.map((slot) => found.get(slot));
}

/** Whether a directory is in a Git worktree or in Git's own metadata, by the files Git looks for. */
function inGit(dir) {
  const exists = (path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  // HEAD with objects, or in a linked worktree's metadata with commondir; a .git without them isn't Git's.
  const metadata = (path) => exists(join(path, "HEAD")) && (exists(join(path, "objects")) || exists(join(path, "commondir")));
  for (let path = dir; ; path = dirname(path)) {
    if (basename(path) === ".git" || metadata(path)) return true;
    const git = lstatSync(join(path, ".git"), { throwIfNoEntry: false });
    // A .git file points to a linked worktree's or submodule's metadata.
    if (git && (!git.isDirectory() || metadata(join(path, ".git")))) return true;
    if (path === dirname(path)) return false;
  }
}

function privateDir(value) {
  if (!value) throw new CheckError("PrivateDirUnset");
  let dir;
  try {
    dir = realpathSync(value);
    if (!statSync(dir).isDirectory()) throw new Error();
  } catch {
    throw new CheckError("PrivateDirNotFound");
  }
  let git;
  try {
    git = inGit(dir);
  } catch {
    git = true;
  }
  if (git) throw new CheckError("PrivateDirInGit");
  return dir;
}

/** A file directly in `dir`, which must be a regular file with no other links, or undefined if there's none. */
function plainFile(dir, name, slot) {
  const path = join(dir, name);
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.nlink !== 1n) throw new CheckError("UnsafePath", slot);
  return { path, dev: String(stat.dev), ino: String(stat.ino) };
}

/** A manifest's or baseline's text, read without following links. */
function readText(file, slot) {
  let fd;
  try {
    fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new CheckError("UnsafePath", slot);
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || String(stat.dev) !== file.dev || String(stat.ino) !== file.ino) {
      throw new CheckError("UnsafePath", slot);
    }
    if (stat.size > BigInt(MAX_TEXT)) return undefined;
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** A plain file name, which neither the manifest nor the baseline has. */
const plainName = (name) =>
  typeof name === "string" &&
  name !== "" &&
  name !== "." &&
  name !== ".." &&
  !name.includes("/") &&
  !name.includes("\0") &&
  Buffer.byteLength(name) <= 255 &&
  name !== MANIFEST &&
  name !== BASELINE;

/** The manifest's statements: [{ slot, pdf, password }], each file `{ path, dev, ino }` and password null when there's none. */
function readManifest(dir) {
  const file = plainFile(dir, MANIFEST);
  if (!file) throw new CheckError("ManifestMissing");
  let entries;
  try {
    entries = JSON.parse(readText(file) ?? "");
  } catch (error) {
    if (error instanceof CheckError) throw error;
    throw new CheckError("ManifestInvalid");
  }
  const valid = (entry) =>
    plainObject(entry) &&
    hasKeys(entry, ["slot", "pdf", "passwordFile"]) &&
    typeof entry.slot === "string" &&
    typeof entry.pdf === "string" &&
    (entry.passwordFile === null || typeof entry.passwordFile === "string");
  if (!Array.isArray(entries) || entries.length === 0 || !entries.every(valid)) throw new CheckError("ManifestInvalid");
  const slots = new Set();
  for (const { slot } of entries) {
    if (!SLOT.test(slot)) throw new CheckError("SlotInvalid");
    if (slots.has(slot)) throw new CheckError("SlotDuplicate", slot);
    slots.add(slot);
  }
  for (const { slot, pdf, passwordFile } of entries) {
    if (!plainName(pdf) || (passwordFile !== null && !plainName(passwordFile))) throw new CheckError("UnsafePath", slot);
  }
  return entries.map(({ slot, pdf, passwordFile }) => {
    const statement = plainFile(dir, pdf, slot);
    const password = passwordFile === null ? null : plainFile(dir, passwordFile, slot);
    if (!statement || password === undefined) throw new CheckError("FileMissing", slot);
    return { slot, pdf: statement, password };
  });
}

/** The baseline's counts by slot, which must be the manifest's slots. */
function readBaseline(dir, slots) {
  const file = plainFile(dir, BASELINE);
  if (!file) throw new CheckError("BaselineMissing");
  let value;
  try {
    value = JSON.parse(readText(file) ?? "");
  } catch (error) {
    if (error instanceof CheckError) throw error;
    throw new CheckError("BaselineInvalid");
  }
  if (!plainObject(value)) throw new CheckError("BaselineInvalid");
  const baseline = new Map();
  for (const [slot, counts] of Object.entries(value)) {
    const valid = SLOT.test(slot) && validCounts(counts);
    if (!valid) throw new CheckError("BaselineInvalid");
    baseline.set(slot, valid);
  }
  if (baseline.size !== slots.length || !slots.every((slot) => baseline.has(slot))) throw new CheckError("SlotsChanged");
  return baseline;
}

/** Writes the baseline to a new owner-only file in `dir` and renames it over the old one, which a failure leaves as it was. */
function writeBaseline(dir, results) {
  const text = `${JSON.stringify(Object.fromEntries(results.map(({ slot, counts }) => [slot, counts])), null, 2)}\n`;
  const temp = join(dir, `.${BASELINE}.${randomBytes(8).toString("hex")}.tmp`);
  let fd;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    fchmodSync(fd, 0o600);
    const bytes = Buffer.from(text);
    for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, join(dir, BASELINE));
  } catch {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      unlinkSync(temp);
    } catch {}
    throw new CheckError("BaselineWriteFailed");
  }
  // The rename is done; syncing the directory only makes it durable sooner.
  try {
    const dirFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {}
}

/** Node's shared libraries as [file, path in the sandbox], from ldd: the loader goes where Node's ELF header names it. */
function sharedLibraries(node) {
  const output = execFileSync("ldd", [node], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const binds = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    // "libc.so.6 => /usr/lib/libc.so.6 (0x…)", "/lib64/ld-linux-x86-64.so.2 (0x…)", or Arch's
    // "/lib64/ld-linux-x86-64.so.2 => /usr/lib64/ld-linux-x86-64.so.2 (0x…)"; linux-vdso has no file.
    const match = /^\s*(\S+)(?:\s+=>\s+(\/\S+))?\s+\(0x[0-9a-f]+\)$/.exec(line);
    if (!match) throw new Error("Unexpected ldd output");
    const [, name, file] = match;
    if (file) binds.push([file, name.startsWith("/") ? name : file]);
    else if (name.startsWith("/")) binds.push([name, name]);
  }
  return binds;
}

/**
 * Bubblewrap's arguments, but the statements': new user, network, mount, IPC, PID, UTS and cgroup
 * namespaces, a clean environment and session, and a read-only root with only /proc, a minimal
 * /dev, Node, its libraries and what `worker` needs from the checkout, at their own paths.
 */
function sandboxArgs(worker) {
  const node = realpathSync(process.execPath);
  const binds = [...sharedLibraries(node), [node, node], ...[...CHECKOUT, worker].map((path) => [join(REPO, path), join(REPO, path)])];
  for (const [file] of binds) if (!existsSync(file)) throw new Error("Missing file for the sandbox");
  return [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    "--cap-drop",
    "ALL",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    ...binds.flatMap(([file, path]) => ["--ro-bind", file, path]),
    "--ro-bind-try",
    "/etc/ld.so.cache",
    "/etc/ld.so.cache",
    "--json-status-fd",
    "4",
    // The statements' and passwords' binds, read from this pipe so their paths aren't in any process's arguments.
    "--args",
    "3",
    "--remount-ro",
    "/",
    "--chdir",
    REPO,
    node,
    join(REPO, worker),
  ];
}

/**
 * Runs `worker` in the sandbox with each statement and password at /slots/<slot>.pdf and
 * /slots/<slot>.password, read-only, and `job` as JSON on its standard input. Its standard error
 * is discarded. Resolves to `{ outcome: "ok", stdout }`, or the outcome "isolation" when Bubblewrap
 * couldn't start the sandbox's process, "failed" when the worker exited with an error or a signal or
 * wrote more than MAX_TEXT bytes, or "timeout".
 */
export function runWorker({ files, job, worker = WORKER, bwrap = BWRAP, timeoutMs = TIMEOUT_MS }) {
  let args;
  try {
    args = sandboxArgs(worker);
  } catch {
    return Promise.resolve({ outcome: "isolation" });
  }
  const binds = files.flatMap(({ slot, pdf, password }) => [
    "--ro-bind",
    pdf,
    `${SLOTS_DIR}/${slot}.pdf`,
    ...(password ? ["--ro-bind", password, `${SLOTS_DIR}/${slot}.password`] : []),
  ]);
  return new Promise((resolvePromise) => {
    // No core dumps of the worker's memory, which holds the statements: systemd-coredump honours the limit.
    const child = spawn("/bin/sh", ["-c", 'ulimit -c 0 && exec "$0" "$@"', bwrap, ...args], {
      cwd: REPO,
      env: { PATH: "/usr/bin:/bin" },
      stdio: ["pipe", "pipe", "ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let status = "";
    let timedOut = false;
    let overflow = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (stdout.length + chunk.length > MAX_TEXT) {
        overflow = true;
        child.kill("SIGKILL");
      } else {
        stdout += chunk;
      }
    });
    child.stdio[4].setEncoding("utf8").on("data", (chunk) => {
      if (status.length < MAX_TEXT) status += chunk;
    });
    for (const stream of [child.stdin, child.stdio[3], child.stdio[4], child.stdout]) stream.on("error", () => {});
    // Nothing comes back on the arguments' pipe, but read it to its end so that the child's "close" comes.
    child.stdio[3].resume();
    const finish = (result) => {
      clearTimeout(timer);
      resolvePromise(result);
    };
    child.on("error", () => {
      child.kill("SIGKILL");
      finish({ outcome: "isolation" });
    });
    child.on("close", (code, signal) => {
      // Bubblewrap reports the PID of the sandbox's process once it has started it; a later setup error is "failed".
      const started = /"child-pid"\s*:\s*\d+/.test(status);
      if (timedOut) finish({ outcome: "timeout" });
      else if (!started) finish({ outcome: "isolation" });
      else if (overflow || code !== 0 || signal !== null) finish({ outcome: "failed" });
      else finish({ outcome: "ok", stdout });
    });
    child.stdio[3].end(binds.map((arg) => `${arg}\0`).join(""));
    child.stdin.end(JSON.stringify(job));
  });
}

const RUN_ERRORS = { isolation: "IsolationFailed", failed: "WorkerFailed", timeout: "WorkerTimedOut" };

/**
 * Runs the check, and returns its exit status and the lines it prints to standard output and error.
 * `bwrap` replaces Bubblewrap in tests.
 */
export async function checkPrivate({ argv = [], env = {}, bwrap = BWRAP } = {}) {
  const stdout = [];
  try {
    if (argv.length > 1 || (argv.length === 1 && argv[0] !== "--update-baseline")) throw new CheckError("UsageError");
    const update = argv.length === 1;
    if (process.platform !== "linux" || Number(process.versions.node.split(".")[0]) < 24) throw new CheckError("UnsupportedPlatform");
    if (!existsSync(join(REPO, "assets/runtime/files.json")) || !existsSync(join(REPO, "node_modules/pyodide/package.json"))) {
      throw new CheckError("RuntimeMissing");
    }
    const dir = privateDir(env.CAS_PRIVATE_DIR);
    const statements = readManifest(dir);
    const slots = statements.map(({ slot }) => slot);
    const baseline = update ? undefined : readBaseline(dir, slots);
    const run = await runWorker({
      files: statements.map(({ slot, pdf, password }) => ({ slot, pdf: pdf.path, password: password?.path ?? null })),
      job: {
        slots: statements.map(({ slot, pdf, password }) => ({
          slot,
          pdf: { dev: pdf.dev, ino: pdf.ino },
          password: password && { dev: password.dev, ino: password.ino },
        })),
      },
      bwrap,
    });
    if (run.outcome !== "ok") throw new CheckError(RUN_ERRORS[run.outcome]);
    const results = validateResult(run.stdout, slots);
    if (!results) throw new CheckError("ResultInvalid");
    let failed = false;
    for (const { slot, error, counts } of results) {
      if (error) {
        failed = true;
        stdout.push(`${slot} error ${error}`);
        continue;
      }
      const changed = update ? [] : COUNT_KEYS.filter((key) => baseline.get(slot)[key] !== counts[key]);
      if (changed.length) failed = true;
      stdout.push(`${slot} ${changed.length ? "fail" : "pass"}`);
      for (const key of changed) stdout.push(`  ${key} ${baseline.get(slot)[key]} -> ${counts[key]}`);
    }
    if (update) {
      if (failed) throw new CheckError("BaselineNotUpdated");
      writeBaseline(dir, results);
      stdout.push("baseline updated");
    }
    return { status: failed ? 1 : 0, stdout, stderr: [] };
  } catch (error) {
    // Any other error's message could name a private file.
    const line = error instanceof CheckError ? `error: ${error.code}${error.slot ? ` ${error.slot}` : ""}` : "error: LauncherFailed";
    return { status: 1, stdout, stderr: [line] };
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { status, stdout, stderr } = await checkPrivate({ argv: process.argv.slice(2), env: process.env });
  if (stdout.length) process.stdout.write(`${stdout.join("\n")}\n`);
  if (stderr.length) process.stderr.write(`${stderr.join("\n")}\n`);
  process.exitCode = status;
}
