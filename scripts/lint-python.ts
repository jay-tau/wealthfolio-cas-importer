import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const requirements = readFileSync("lint-requirements.txt");
const hash = createHash("sha256").update(requirements).digest("hex").slice(0, 12);
const cache = join("node_modules", ".cache");
const legacy = join(cache, `ruff-${hash}`);
const venv = `${legacy}-ready`;
const windows = process.platform === "win32";
const bin = windows ? "Scripts" : "bin";
const executable = windows ? "ruff.exe" : "ruff";
const ready = "installed";

function run(command: string, args: string[]) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function install() {
  mkdirSync(cache, { recursive: true });
  const temp = mkdtempSync(`${legacy}-tmp-`);
  try {
    const created = run(windows ? "python" : "python3", ["-m", "venv", temp]);
    if (created !== 0) return created;
    const python = join(temp, bin, windows ? "python.exe" : "python");
    const installed = run(python, ["-m", "pip", "--disable-pip-version-check", "install", "--index-url", "https://pypi.org/simple",
      "--timeout", "10", "--retries", "1", "--only-binary=:all:", "--require-hashes", "-r", "lint-requirements.txt"]);
    if (installed !== 0) return installed;
    writeFileSync(join(temp, ready), "");
    try {
      // Only Ruff's native executable runs after the move.
      renameSync(temp, venv);
    } catch (error) {
      if (!existsSync(join(venv, ready))) throw error;
    }
    return 0;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

let ruff = join(venv, bin, executable);
if (!existsSync(join(venv, ready))) {
  const oldRuff = join(legacy, bin, executable);
  const version = /^ruff==(\S+)/m.exec(requirements.toString("utf8"))?.[1];
  const old = version && existsSync(oldRuff) ? spawnSync(oldRuff, ["--version"], { encoding: "utf8" }) : undefined;
  if (old?.status === 0 && old.stdout.trim() === `ruff ${version}`) {
    ruff = oldRuff;
  } else {
    const status = install();
    if (status !== 0) process.exit(status);
  }
}
process.exit(run(ruff, ["check", "--no-cache", "src", "scripts", "tests"]));
