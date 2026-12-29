// Checks the owner's real statements offline and prints counts only (#379). Reads the statements
// that $CAS_PRIVATE_DIR/check-private.json lists in a Bubblewrap sandbox without network
// (check-private-worker.ts), parses and prepares each as the add-on does, compares their
// counts with $CAS_PRIVATE_DIR/check-private-baseline.json, and fails each that breaks an import
// rule (#387). Linux and Node 24 or newer only.
//
// Usage, from the repo root, after `pnpm install` and `pnpm runtime`:
//   CAS_PRIVATE_DIR=<directory> node scripts/check-private.ts [--update-baseline]
//
// It prints only slot IDs, pass or fail, the counts that changed or break a rule, and fixed error
// codes.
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
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { Duplex, Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

const REPO = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const BWRAP = "/usr/bin/bwrap";
const WORKER = "scripts/check-private-worker.ts";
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

/** These counts must be zero in both modes. */
export const RULE_KEYS = ["unheldUnbalancedSchemes", "duplicateRowIds", "heldTransactionsOffered"].map((rule) => `rules.${rule}`);

/**
 * Every count a statement gets, in this order, each zero where it doesn't apply: casparser's warnings
 * by kind; a detailed statement's folios, schemes, transaction rows, schemes whose rows add up to
 * their closing balance within casparser's tolerance or not, import rows by type, held
 * transactions, rows left out by kind and RULE_KEYS; a summary or depository statement's holdings
 * by kind, holdings left out and accounts whose holdings don't add up to their printed values.
 */
export const COUNT_KEYS = [
  ...["balance", "closing", "skipped", "value", "account", "joined", "other"].map((kind) => `warnings.${kind}`),
  "folios",
  "schemes",
  "transactionRows",
  "schemesWithinTolerance",
  "schemesOutsideTolerance",
  ...ACTIVITY_TYPES.map((type) => `rows.${type}`),
  "heldTransactions",
  ...["unchosen", "opening", "scheme", "reversal", "row"].map((kind) => `leftOut.${kind}`),
  ...RULE_KEYS,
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
] as const;

export type SlotErrorCode = (typeof SLOT_ERRORS)[number];
type Counts = Record<string, number>;
export type SlotResultData = { counts: Counts; error?: never } | { error: SlotErrorCode; counts?: never };
type SlotResult = { slot: string } & SlotResultData;
export type FileId = { dev: string; ino: string };
type PlainFile = FileId & { path: string };
type SlotFiles<File> = { slot: string; pdf: File; password: File | null };
export type WorkerJob = { slots: SlotFiles<FileId>[] };
type WorkerResult = { outcome: "ok"; stdout: string } | { outcome: "isolation" | "failed" | "timeout" };

/** Stops the check with a fixed code, and the slot it's about if any. */
class CheckError extends Error {
  readonly code: string;
  readonly slot?: string;

  constructor(code: string, slot?: string) {
    super(code);
    this.code = code;
    this.slot = slot;
  }
}

const plainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
const hasKeys = (value: Record<string, unknown>, keys: readonly string[]) => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

/** A record's counts, if it has exactly COUNT_KEYS, each a nonnegative safe integer. */
function validCounts(counts: unknown): Counts | undefined {
  if (!plainObject(counts) || !hasKeys(counts, COUNT_KEYS)) return undefined;
  const valid: Counts = {};
  for (const key of COUNT_KEYS) {
    const count = counts[key];
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || Object.is(count, -0)) return undefined;
    valid[key] = count;
  }
  return valid;
}

/**
 * The worker's output, if it is one line of JSON with a record for each of `slots` and nothing else:
 * `{ slot, counts }` or `{ slot, error }` with a code from SLOT_ERRORS. Undefined otherwise.
 * Returned in the order of `slots`.
 */
export function validateResult(text: unknown, slots: readonly string[]) {
  if (typeof text !== "string" || text.length > MAX_TEXT || !text.endsWith("\n")) return undefined;
  const body = text.slice(0, -1);
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!plainObject(value) || !hasKeys(value, ["results"]) || !Array.isArray(value.results)) return undefined;
  if (value.results.length !== slots.length) return undefined;
  const expected = new Set(slots);
  const found = new Map<string, SlotResult>();
  for (const record of value.results) {
    if (!plainObject(record) || typeof record.slot !== "string" || !expected.has(record.slot) || found.has(record.slot)) return undefined;
    if (hasKeys(record, ["slot", "error"])) {
      const error = SLOT_ERRORS.find((code) => code === record.error);
      if (!error) return undefined;
      found.set(record.slot, { slot: record.slot, error });
    } else if (hasKeys(record, ["slot", "counts"])) {
      const counts = validCounts(record.counts);
      if (!counts) return undefined;
      found.set(record.slot, { slot: record.slot, counts });
    } else {
      return undefined;
    }
  }
  // The worker emits compact JSON. Re-encoding also catches duplicate keys and rounded numbers.
  return JSON.stringify(value) === body ? slots.map((slot) => found.get(slot)!) : undefined;
}

/** Whether a directory is in a Git worktree or in Git's own metadata, by the files Git looks for. */
function inGit(dir: string) {
  const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  // HEAD with objects, or in a linked worktree's metadata with commondir; a .git without them isn't Git's.
  const metadata = (path: string) => exists(join(path, "HEAD")) && (exists(join(path, "objects")) || exists(join(path, "commondir")));
  for (let path = dir; ; path = dirname(path)) {
    if (basename(path) === ".git" || metadata(path)) return true;
    const git = lstatSync(join(path, ".git"), { throwIfNoEntry: false });
    // A .git file points to a linked worktree's or submodule's metadata.
    if (git && (!git.isDirectory() || metadata(join(path, ".git")))) return true;
    if (path === dirname(path)) return false;
  }
}

function privateDir(value: string | undefined) {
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
function plainFile(dir: string, name: string, slot?: string): PlainFile | undefined {
  const path = join(dir, name);
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.nlink !== 1n) throw new CheckError("UnsafePath", slot);
  return { path, dev: String(stat.dev), ino: String(stat.ino) };
}

/** A manifest's or baseline's text, read without following links. */
function readText(file: PlainFile) {
  let fd;
  try {
    fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new CheckError("UnsafePath");
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || String(stat.dev) !== file.dev || String(stat.ino) !== file.ino) {
      throw new CheckError("UnsafePath");
    }
    if (stat.size > BigInt(MAX_TEXT)) return undefined;
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** A plain file name, which neither the manifest nor the baseline has. */
const plainName = (name: string) =>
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
function readManifest(dir: string) {
  const file = plainFile(dir, MANIFEST);
  if (!file) throw new CheckError("ManifestMissing");
  let entries: unknown;
  try {
    entries = JSON.parse(readText(file) ?? "");
  } catch (error) {
    if (error instanceof CheckError) throw error;
    throw new CheckError("ManifestInvalid");
  }
  const valid = (entry: unknown): entry is { slot: string; pdf: string; passwordFile: string | null } =>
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
function readBaseline(dir: string, slots: readonly string[]) {
  const file = plainFile(dir, BASELINE);
  if (!file) throw new CheckError("BaselineMissing");
  let value: unknown;
  try {
    value = JSON.parse(readText(file) ?? "");
  } catch (error) {
    if (error instanceof CheckError) throw error;
    throw new CheckError("BaselineInvalid");
  }
  if (!plainObject(value)) throw new CheckError("BaselineInvalid");
  const baseline = new Map<string, Counts>();
  for (const [slot, counts] of Object.entries(value)) {
    const valid = SLOT.test(slot) && validCounts(counts);
    if (!valid) throw new CheckError("BaselineInvalid");
    baseline.set(slot, valid);
  }
  if (baseline.size !== slots.length || !slots.every((slot) => baseline.has(slot))) throw new CheckError("SlotsChanged");
  return baseline;
}

/** Writes the baseline to a new owner-only file in `dir` and renames it over the old one, which a failure leaves as it was. */
function writeBaseline(dir: string, results: readonly SlotResult[]) {
  // This is smaller than the validated worker result, so it fits the reader's limit.
  const text = `${JSON.stringify(Object.fromEntries(results.map(({ slot, counts }) => [slot, counts])))}\n`;
  const temp = join(dir, `.${BASELINE}.${randomBytes(8).toString("hex")}.tmp`);
  let fd;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch {
    throw new CheckError("BaselineWriteFailed");
  }
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, join(dir, BASELINE));
  } catch {
    try {
      unlinkSync(temp);
    } catch {
      // Keep the baseline write error if cleanup also fails.
    }
    throw new CheckError("BaselineWriteFailed");
  }
}

/** Node's shared libraries as [file, path in the sandbox], from ldd: the loader goes where Node's ELF header names it. */
type Bind = [source: string, destination: string];

function sharedLibraries(node: string) {
  const output = execFileSync("ldd", [node], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const binds: Bind[] = [];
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

// Bind regular files, since a read-only directory bind can still expose a live host socket.
function regularBinds(source: string, dest = source) {
  return readdirSync(source, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry): Bind => {
    const file = join(entry.parentPath, entry.name);
    return [file, join(dest, relative(source, file))];
  });
}

function sandboxArgs(worker: string) {
  const node = realpathSync(process.execPath);
  const pyodide = require.resolve("pyodide/package.json");
  const ws = createRequire(pyodide).resolve("ws/package.json");
  const runtime = join(REPO, "assets/runtime");
  const loaderCache = "/etc/ld.so.cache";
  const pyodideFiles = ["package.json", "pyodide.mjs", "pyodide.asm.mjs", "pyodide.asm.wasm", "python_stdlib.zip", "pyodide-lock.json"];
  const binds = [
    ...sharedLibraries(node),
    [node, node],
    ...(existsSync(loaderCache) ? [[loaderCache, loaderCache]] : []),
    ...["package.json", "scripts/check-private.ts", "tests/runtime.ts", worker].map((path) => [join(REPO, path), join(REPO, path)]),
    ...["src/cas", "src/lib"].flatMap((path) => regularBinds(join(REPO, path))),
    ...regularBinds(runtime).filter(([file]) => file === join(runtime, "files.json") || file.endsWith(".whl")),
    ...pyodideFiles.map((file) => [join(dirname(pyodide), file), join(REPO, "node_modules/pyodide", file)]),
    ...regularBinds(dirname(ws), join(REPO, "node_modules/ws")),
  ];
  if (!binds.every(([file]) => statSync(file).isFile())) throw new Error("Unsafe file for the sandbox");
  return [
    "--unshare-user",
    "--unshare-net",
    "--unshare-ipc",
    "--unshare-pid",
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
export function runWorker({ files, job, worker = WORKER, bwrap = BWRAP }: {
  files: readonly SlotFiles<string>[];
  job: unknown;
  worker?: string;
  bwrap?: string;
}): Promise<WorkerResult> {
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
    const [stdin, stdoutPipe, , argsPipe, statusPipe] = child.stdio as [Writable, Readable, null, Duplex, Duplex];
    let stdout = "";
    let status = "";
    let timedOut = false;
    let overflow = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, TIMEOUT_MS);
    stdoutPipe.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length + chunk.length > MAX_TEXT) {
        overflow = true;
        child.kill("SIGKILL");
      } else {
        stdout += chunk;
      }
    });
    statusPipe.setEncoding("utf8").on("data", (chunk: string) => {
      if (status.length < MAX_TEXT) status += chunk;
    });
    for (const stream of [stdin, argsPipe, statusPipe, stdoutPipe]) stream.on("error", () => {});
    // Nothing comes back on the arguments' pipe, but read it to its end so that the child's "close" comes.
    argsPipe.resume();
    const finish = (result: WorkerResult) => {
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
    argsPipe.end(binds.map((arg) => `${arg}\0`).join(""));
    stdin.end(JSON.stringify(job));
  });
}

const RUN_ERRORS = { isolation: "IsolationFailed", failed: "WorkerFailed", timeout: "WorkerTimedOut" };

/**
 * Runs the check, and returns its exit status and the lines it prints to standard output and error.
 * `bwrap` replaces Bubblewrap in tests.
 */
export async function checkPrivate({ argv = [], env = {}, bwrap = BWRAP }: {
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  bwrap?: string;
} = {}) {
  const stdout: string[] = [];
  let dirFd;
  try {
    if (argv.length > 1 || (argv.length === 1 && argv[0] !== "--update-baseline")) throw new CheckError("UsageError");
    const update = argv.length === 1;
    if (process.platform !== "linux" || Number(process.versions.node.split(".")[0]) < 24) throw new CheckError("UnsupportedPlatform");
    if (!existsSync(join(REPO, "assets/runtime/files.json")) || !existsSync(join(REPO, "node_modules/pyodide/package.json"))) {
      throw new CheckError("RuntimeMissing");
    }
    const dir = privateDir(env.CAS_PRIVATE_DIR);
    dirFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const pinnedDir = `/proc/self/fd/${dirFd}`;
    if (readlinkSync(pinnedDir) !== dir) throw new CheckError("UnsafePath");
    const statements = readManifest(pinnedDir);
    const slots = statements.map(({ slot }) => slot);
    const baseline = update ? undefined : readBaseline(pinnedDir, slots);
    const run = await runWorker({
      files: statements.map(({ slot, pdf, password }) => ({
        slot,
        pdf: join(dir, basename(pdf.path)),
        password: password && join(dir, basename(password.path)),
      })),
      job: {
        slots: statements.map(({ slot, pdf, password }) => ({
          slot,
          pdf: { dev: pdf.dev, ino: pdf.ino },
          password: password && { dev: password.dev, ino: password.ino },
        })),
      } satisfies WorkerJob,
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
      const changed = (update ? RULE_KEYS : COUNT_KEYS).flatMap((key) => {
        const expected = RULE_KEYS.includes(key) ? 0 : baseline?.get(slot)?.[key];
        return expected === counts[key] ? [] : [`  ${key} ${expected} -> ${counts[key]}`];
      });
      if (changed.length) failed = true;
      stdout.push(`${slot} ${changed.length ? "fail" : "pass"}`, ...changed);
    }
    if (update) {
      if (failed) throw new CheckError("BaselineNotUpdated");
      if (readlinkSync(pinnedDir) !== dir || inGit(dir)) throw new CheckError("BaselineWriteFailed");
      writeBaseline(pinnedDir, results);
    }
    return { status: failed ? 1 : 0, stdout, stderr: [] };
  } catch (error) {
    // Any other error's message could name a private file.
    const line = error instanceof CheckError ? `error: ${error.code}${error.slot ? ` ${error.slot}` : ""}` : "error: LauncherFailed";
    return { status: 1, stdout, stderr: [line] };
  } finally {
    if (dirFd !== undefined) closeSync(dirFd);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { status, stdout, stderr } = await checkPrivate({ argv: process.argv.slice(2), env: process.env });
  if (stdout.length) process.stdout.write(`${stdout.join("\n")}\n`);
  if (stderr.length) process.stderr.write(`${stderr.join("\n")}\n`);
  process.exitCode = status;
}
