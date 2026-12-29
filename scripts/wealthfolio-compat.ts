import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const packages = ["@wealthfolio/addon-sdk", "@wealthfolio/ui"] as const;
const tracked = ["package.json", "pnpm-lock.yaml"];

type PackageName = (typeof packages)[number];
type Versions = Record<PackageName, string>;

function version(value: unknown) {
  if (typeof value !== "string" || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(value)) {
    throw new Error(`Expected an exact Wealthfolio package version, got ${JSON.stringify(value)}`);
  }
  return value;
}

function pnpm(args: string[], root: string, capture = false) {
  return execFileSync("pnpm", args, {
    cwd: root,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  })?.trim();
}

export function selectVersions(mode: string | undefined, manifest: { minWealthfolioVersion?: unknown }, view: (name: PackageName) => unknown) {
  if (mode === "minimum") {
    const minimum = version(manifest.minWealthfolioVersion);
    return Object.fromEntries(packages.map((name) => [name, minimum])) as Versions;
  }
  if (mode === "latest") {
    return Object.fromEntries(packages.map((name) => [name, version(view(name))])) as Versions;
  }
  throw new Error(`Expected minimum or latest, got ${JSON.stringify(mode)}`);
}

export function installVersions(versions: Versions, root = ".", run: (args: string[], root: string) => void = pnpm) {
  const originals = tracked.map((file) => [join(root, file), readFileSync(join(root, file))] as const);
  try {
    run(["add", "--workspace-root", "--save-dev", "--save-exact",
      ...packages.map((name) => `${name}@${versions[name]}`)], root);
  } finally {
    // ponytail: pnpm add saves both files; restore them even when it fails.
    for (const [file, contents] of originals) writeFileSync(file, contents);
  }
}

export function installedVersion(name: string, root = ".") {
  try {
    const { version }: { version?: string } = JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8"));
    return version;
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error;
    return undefined;
  }
}

export function verifyVersions(versions: Versions, installed: (name: PackageName) => string | undefined = installedVersion) {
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
