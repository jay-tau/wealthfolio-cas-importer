import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { chromium } from "playwright-core";

assert.ok(process.argv[2], "Pass the directory of the extracted Wealthfolio server release");
const release = resolve(process.argv[2]);
const server = join(release, "wealthfolio-server");
const web = join(release, "dist");
assert.ok(lstatSync(release).isDirectory() && lstatSync(server).isFile() && lstatSync(web).isDirectory(),
  "Use an extracted Wealthfolio server release");

const node = realpathSync(process.execPath);
const systemNode = node.startsWith("/usr/");
// Playwright keeps Chromium and its headless shell in sibling revision directories.
const browserCache = resolve(chromium.executablePath(), "../../..");
const catalog = new URL("browsers.json", import.meta.resolve("playwright-core/package.json"));
const { revision }: { revision: string } = JSON.parse(readFileSync(catalog, "utf8")).browsers
  .find(({ name }: { name: string }) => name === "chromium-headless-shell");
const browser = `chromium_headless_shell-${revision}`;
const homes = [...new Set([homedir(), userInfo().homedir].map((path) => realpathSync(path)))];
const systemMounts = [
  "/usr", "/bin", "/lib",
  ...["/lib64", "/etc/ld.so.cache", "/etc/os-release", "/etc/fonts"].filter(existsSync),
].map((path) => [realpathSync(path), path]);
const isWithin = (path: string, root: string) => root === "/" || path === root || path.startsWith(`${root}/`);
for (const path of [realpathSync(process.cwd()), ...homes]) {
  assert.ok(!systemMounts.some(([source]) => isWithin(path, source)),
    "The checkout and home directories must be outside the mounted system directories");
}
const { name, version }: { name: string; version: string } = JSON.parse(readFileSync("package.json", "utf8"));
const zip = `dist/${name}-${version}.zip`;
assert.ok(existsSync(zip), `Missing add-on ZIP ${zip}. Run pnpm bundle first.`);
const checkoutInputs = [
  "package.json",
  "tests/browser/wealthfolio.ts",
  "tests/fixtures/made-up-cas.pdf",
  "tests/fixtures/made-up-cas.json",
  zip,
  "node_modules/playwright-core",
];
const inputs = [
  ...checkoutInputs.map((path) => [path, `/checkout/${path}`]),
  [server, "/wealthfolio/wealthfolio-server"],
  [web, "/wealthfolio/dist"],
  [join(browserCache, browser), `/browsers/${browser}`],
];
if (!systemNode) inputs.push([node, "/node/bin/node"]);
const binds = inputs.flatMap(([input, target]) => {
  const source = realpathSync(input);
  assert.ok(!homes.some((home) => isWithin(home, source)),
    "A test input cannot expose the host home directory");
  return ["--ro-bind", source, target];
});

const sandbox = spawn("bwrap", [
  "--unshare-all", "--unshare-user", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--clearenv",
  "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", "/var/tmp",
  ...systemMounts.flatMap(([source, target]) => ["--ro-bind", source, target]),
  ...binds,
  "--chdir", "/checkout", "--setenv", "HOME", "/var/tmp", "--setenv", "PATH", "/usr/bin:/bin",
  "--setenv", "PLAYWRIGHT_BROWSERS_PATH", "/browsers",
  "--", systemNode ? node : "/node/bin/node", "tests/browser/wealthfolio.ts", "/wealthfolio", ...homes,
], { stdio: ["ignore", "pipe", "pipe"] });
const forward = (source: Readable, destination: Writable) => source && pipeline(
  source.setEncoding("utf8"),
  async function* (chunks: AsyncIterable<string>) {
    for await (const chunk of chunks) {
      yield chunk.replace(/(?![\n\t])\p{Cc}/gu, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
    }
  },
  destination,
  { end: false },
);
try {
  const [[code]] = await Promise.all([
    once(sandbox, "close"),
    forward(sandbox.stdout, process.stdout),
    forward(sandbox.stderr, process.stderr),
  ]);
  process.exitCode = code ?? 1;
} catch (error) {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") throw new Error("Install Bubblewrap (bwrap) to run the Wealthfolio test", { cause: error });
  throw error;
}
