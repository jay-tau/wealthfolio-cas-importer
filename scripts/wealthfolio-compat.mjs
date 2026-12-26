import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const packages = ["@wealthfolio/addon-sdk", "@wealthfolio/ui"];
const tracked = ["package.json", "pnpm-lock.yaml"];

function version(value) {
  if (typeof value !== "string" || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(value)) {
    throw new Error(`Expected an exact Wealthfolio package version, got ${JSON.stringify(value)}`);
  }
  return value;
}

function pnpm(args, root, capture = false) {
  return execFileSync("pnpm", args, {
    cwd: root,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  })?.trim();
}

export function selectVersions(mode, manifest, view) {
  if (mode === "minimum") {
    const minimum = version(manifest.minWealthfolioVersion);
    return Object.fromEntries(packages.map((name) => [name, minimum]));
  }
  if (mode === "latest") {
    return Object.fromEntries(packages.map((name) => [name, version(view(name))]));
  }
  throw new Error(`Expected minimum or latest, got ${JSON.stringify(mode)}`);
}

export function installVersions(versions, root = ".", run = pnpm) {
  const originals = tracked.map((file) => [join(root, file), readFileSync(join(root, file))]);
  try {
    run(["add", "--workspace-root", "--save-dev", "--save-exact",
      ...packages.map((name) => `${name}@${versions[name]}`)], root);
  } finally {
    // ponytail: pnpm add saves both files; restore them even when it fails.
    for (const [file, contents] of originals) writeFileSync(file, contents);
  }
}

export function installedVersion(name, root = ".") {
  try {
    return JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")).version;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
}

export function verifyVersions(versions, installed = installedVersion) {
  for (const name of packages) {
    const actual = installed(name);
    if (actual !== versions[name]) {
      throw new Error(`${name}: expected ${versions[name]}, installed ${actual ?? "nothing"}`);
    }
    console.log(`${name}: ${actual}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
  const versions = selectVersions(process.argv[2], manifest, (name) => pnpm(["view", name, "version"], ".", true));
  installVersions(versions);
  verifyVersions(versions);
}
