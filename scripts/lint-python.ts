import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const requirements = readFileSync("lint-requirements.txt");
const hash = createHash("sha256").update(requirements).digest("hex").slice(0, 12);
const venv = join("node_modules", ".cache", `ruff-${hash}`);
const windows = process.platform === "win32";
const bin = join(venv, windows ? "Scripts" : "bin");
const python = join(bin, windows ? "python.exe" : "python");
const ruff = join(bin, windows ? "ruff.exe" : "ruff");
const ready = join(venv, "installed");

function run(command: string, args: string[]) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (!existsSync(ready)) {
  run(windows ? "python" : "python3", ["-m", "venv", venv]);
  run(python, ["-m", "pip", "--disable-pip-version-check", "install", "--index-url", "https://pypi.org/simple",
    "--timeout", "10", "--retries", "1", "--only-binary=:all:", "--require-hashes", "--ignore-installed",
    "-r", "lint-requirements.txt"]);
  writeFileSync(ready, "");
}
run(ruff, ["check", "--no-cache", "src", "scripts", "tests"]);
