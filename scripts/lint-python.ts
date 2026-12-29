import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

const requirements = readFileSync("lint-requirements.txt");
const hash = createHash("sha256").update(requirements).digest("hex").slice(0, 12);
const cache = join("node_modules", ".cache");
const legacy = join(cache, `ruff-${hash}`);
const windows = process.platform === "win32";
const bin = windows ? "Scripts" : "bin";
const executable = windows ? "ruff.exe" : "ruff";

function removeTemp(path: string) {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // A later run can retry cleanup.
  }
}

function run(command: string, args: string[]) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function install(ruff: string) {
  const temp = mkdtempSync(`${legacy}-tmp-${process.pid}-`);
  try {
    const created = run(windows ? "python" : "python3", ["-m", "venv", temp]);
    if (created !== 0) return created;
    const python = join(temp, bin, windows ? "python.exe" : "python");
    const installed = run(python, ["-m", "pip", "--disable-pip-version-check", "install", "--index-url", "https://pypi.org/simple",
      "--timeout", "10", "--retries", "1", "--only-binary=:all:", "--require-hashes", "--ignore-installed",
      "-r", "lint-requirements.txt"]);
    if (installed !== 0) return installed;
    const staged = join(temp, bin, executable);
    if (!existsSync(staged)) throw new Error("pip completed without installing the Ruff executable");
    mkdirSync(dirname(ruff), { recursive: true });
    try {
      // Publishing only the native executable repairs a missing file without removing a peer's install.
      renameSync(staged, ruff);
    } catch (error) {
      if (!existsSync(ruff)) throw error;
    }
    return 0;
  } finally {
    removeTemp(temp);
  }
}

mkdirSync(cache, { recursive: true });
for (const name of readdirSync(cache)) {
  const owner = /^ruff-[a-f0-9]{12}-tmp-([1-9][0-9]*)-[A-Za-z0-9]{6}$/.exec(name);
  if (!owner) continue;
  const path = join(cache, name);
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry?.isDirectory() || Date.now() - entry.mtimeMs <= 24 * 60 * 60 * 1000) continue;
    try {
      process.kill(Number(owner[1]), 0);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") removeTemp(path);
    }
  } catch {
    // An inaccessible temporary folder can be checked on the next run.
  }
}

let ruff = join(`${legacy}-ready`, bin, executable);
if (!existsSync(ruff)) {
  const oldRuff = join(legacy, bin, executable);
  const version = /^ruff==(\S+)/m.exec(requirements.toString("utf8"))?.[1];
  const old = version && existsSync(oldRuff) ? spawnSync(oldRuff, ["--version"], { encoding: "utf8" }) : undefined;
  if (old?.status === 0 && old.stdout.trim() === `ruff ${version}`) {
    ruff = oldRuff;
  } else {
    const status = install(ruff);
    if (status !== 0) process.exit(status);
  }
}
process.exit(run(ruff, ["check", "--no-cache", "src", "scripts", "tests"]));
