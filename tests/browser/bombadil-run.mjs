import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

// ponytail: 0.9.0 exits 0 on timeout; use a status API if Bombadil adds one.
export const probeExit = (status, stdout) => status !== 0 ? status ?? 1
  : /^Exited as all properties are definite\r?$/m.test(stdout) ? 0 : 1;

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  const limit = args.some((arg) => arg === "--time-limit" || arg.startsWith("--time-limit=")) ? [] : ["--time-limit", "60s"];
  const result = spawnSync("bombadil", [
    "external", "test", ...limit, "--exit-on-violation", "--specification", "tests/browser/bombadil.spec.mjs",
    ...args, "--", "node", "tests/browser/bombadil.mjs",
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (result.error) throw result.error;
  const stdout = result.stdout ?? "";
  process.stdout.write(stdout);
  process.exitCode = probeExit(result.status, stdout);
  if (result.status === 0 && process.exitCode) console.error("Bombadil stopped before all probe properties were satisfied.");
}
