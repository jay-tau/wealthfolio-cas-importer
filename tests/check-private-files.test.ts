import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";

const repo = resolve(import.meta.dirname, "..");
const script = join(repo, "scripts", "check-private-files.ts");
const fixture = "tests/fixtures/made-up-cas.pdf";
const unknown = ["LMNOP", "2468", "Q"].join("");
const hash64 = "7ba0117f4212101ee6544044dae45abe1083d30ce7b29c4b5cbdfa2354e07383";
const pdf = Buffer.concat([Buffer.from("made-up\n"), Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]), Buffer.from("1.7\n")]);
const dirs: string[] = [];
const emptyCounts = "PDF: 0\nPAN: 0\nsymlink: 0\nunreadable: 0\n";
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const pdfReport = (path: string, data: string | Buffer) => `${path}: PDF (SHA-256: ${digest(data)})\n`;
const utf32 = (value: string, little = true) => {
  const data = Buffer.alloc(value.length * 4);
  for (let i = 0; i < value.length; i++) data[little ? "writeUInt32LE" : "writeUInt32BE"](value.charCodeAt(i), i * 4);
  return data;
};
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
}

function command(cwd: string, args: string[], input?: string | Buffer) {
  const result = spawnSync("git", args, { cwd, input, env: cleanEnv() });
  assert.equal(result.status, 0, result.stderr?.toString());
  return result.stdout.toString().trim();
}

async function checkout() {
  const dir = await mkdtemp(join(process.platform === "win32" ? tmpdir() : "/var/tmp", "cas-privacy-"));
  dirs.push(dir);
  const root = join(dir, "repo");
  await mkdir(root);
  command(root, ["init", "-q"]);
  command(root, ["config", "user.name", "Made Up"]);
  command(root, ["config", "user.email", "made-up@example.invalid"]);
  command(root, ["config", "commit.gpgsign", "false"]);
  await mkdir(join(root, ".git", "no-hooks"));
  command(root, ["config", "core.hooksPath", ".git/no-hooks"]);
  return { dir, root };
}

async function put(root: string, name: string, data: string | Buffer) {
  const path = join(root, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

function stage(root: string, name: string) {
  command(root, ["add", "--", name]);
}

function unstage(root: string, name: string) {
  command(root, ["rm", "--cached", "-q", "-f", "--", name]);
}

function check(root: string, args: string[] = [], env: NodeJS.ProcessEnv = {}, timeout?: number) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...cleanEnv(), CI: "", GITHUB_ACTIONS: "", ...env },
    timeout,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.stderr, "");
  return [result.status, result.stdout];
}

test("checks PDF extensions, contents and exact fixture paths and hashes", async () => {
  const { root } = await checkout();
  const original = await readFile(join(repo, fixture));
  await put(root, fixture, original);
  stage(root, fixture);
  command(root, ["commit", "-qm", "made-up fixture"]);
  assert.deepEqual(check(root, ["--all"]), [0, ""]);

  await put(root, "plain.PDF", "made-up text");
  stage(root, "plain.PDF");
  assert.deepEqual(check(root), [1, pdfReport("plain.PDF", "made-up text")]);
  assert.deepEqual(check(root, ["--ci"]), [1, "PDF: 1\nPAN: 0\nsymlink: 0\nunreadable: 0\n"]);
  unstage(root, "plain.PDF");

  await put(root, "statement.bin", pdf);
  stage(root, "statement.bin");
  assert.deepEqual(check(root), [1, pdfReport("statement.bin", pdf)]);
  unstage(root, "statement.bin");

  await put(root, fixture, "made-up changed fixture");
  stage(root, fixture);
  assert.deepEqual(check(root), [1, pdfReport(fixture, "made-up changed fixture")]);
  await put(root, fixture, unknown);
  stage(root, fixture);
  assert.deepEqual(check(root), [1, `${pdfReport(fixture, unknown)}${fixture}:1: PAN\n`]);
  await put(root, fixture, original);
  stage(root, fixture);

  command(root, ["mv", fixture, "tests/fixtures/renamed.pdf"]);
  const renamed = "tests/fixtures/renamed.pdf";
  assert.deepEqual(check(root), [1, `${pdfReport(renamed, original)}${renamed}:7: PAN\n${renamed}:78: PAN\n`]);
});

test("finds unlisted PANs in paths and contents, redacts paths and never prints matched text or context", async () => {
  const { root } = await checkout();
  const name = `docs/report_${unknown}.txt`;
  await put(root, name, `first\nprivate context ${unknown}\n${unknown} ${unknown}\n`);
  stage(root, name);
  const output = "docs/report_[PAN].txt: PAN\ndocs/report_[PAN].txt:2: PAN\ndocs/report_[PAN].txt:3: PAN\ndocs/report_[PAN].txt:3: PAN\n";
  assert.deepEqual(check(root), [1, output]);
  assert.ok(!output.includes(unknown));
  assert.ok(!output.includes("private context"));
  const ci = "PDF: 0\nPAN: 4\nsymlink: 0\nunreadable: 0\n";
  assert.deepEqual(check(root, ["--ci"]), [1, ci]);
  assert.deepEqual(check(root, [], { CI: "true" }), [1, ci]);
  unstage(root, name);

  for (const [name, data, output] of [
    [`CAS${unknown}tail.txt`, "safe", "CAS[PAN]tail.txt: PAN\n"],
    [`CAS${unknown}.pdf`, "not a PDF", `CAS[PAN].pdf: PAN\n${pdfReport("CAS[PAN].pdf", "not a PDF")}`],
    ["adjacent.txt", `prefix${unknown}suffix`, "adjacent.txt:1: PAN\n"],
    ["hex.txt", ["ABCDE", "5678", "A"].join(""), "hex.txt:1: PAN\n"],
  ]) {
    await put(root, name, data);
    stage(root, name);
    assert.deepEqual(check(root), [1, output]);
    unstage(root, name);
  }

  const overlap = ["ABCDE", "1234", "F", "JKLM", "2468", "Q"].join("");
  const overlapping = `overlap_${overlap}.txt`;
  await put(root, overlapping, overlap);
  stage(root, overlapping);
  assert.deepEqual(check(root), [1, "overlap_[PAN].txt: PAN\noverlap_[PAN].txt:1: PAN\n"]);
  unstage(root, overlapping);

  const safe = ["safe_", "pqrst", "6789", "z.txt"].join("");
  await put(root, safe, ["ABCDE1234F", "pqrst6789z", hash64, ""].join("\n"));
  stage(root, safe);
  await put(root, "pnpm-lock.yaml", `${unknown}\n`);
  stage(root, "pnpm-lock.yaml");
  assert.deepEqual(check(root), [0, ""]);
  unstage(root, safe);
  unstage(root, "pnpm-lock.yaml");

  const afterHash = ["ABC", "PZ", "2468", "Q"].join("");
  const beforeHash = ["LMNOP", "2468", "A"].join("");
  const boundaryHash = "0".repeat(40);
  await put(root, "hash-boundary.txt", `${boundaryHash}${afterHash}\n${beforeHash}${boundaryHash}`);
  stage(root, "hash-boundary.txt");
  assert.deepEqual(check(root), [1, "hash-boundary.txt:1: PAN\nhash-boundary.txt:2: PAN\n"]);
  unstage(root, "hash-boundary.txt");

  const oddHash = ["ACEDB", "1111", "A"].join("").padEnd(58, "0");
  await put(root, "odd-hash.txt", oddHash);
  stage(root, "odd-hash.txt");
  assert.deepEqual(check(root), [1, "odd-hash.txt:1: PAN\n"]);
  unstage(root, "odd-hash.txt");

  await put(root, "embedded-hash.txt", `prefix${hash64}suffix`);
  stage(root, "embedded-hash.txt");
  assert.deepEqual(check(root), [1, "embedded-hash.txt:1: PAN\n"]);
  unstage(root, "embedded-hash.txt");

  const known = ["safe_", "ABCDE", "1234", "F.PDF"].join("");
  await put(root, known, "not a PDF");
  stage(root, known);
  assert.deepEqual(check(root), [1, pdfReport("safe_[PAN].PDF", "not a PDF")]);
  unstage(root, known);

  for (const [name, data] of [
    ["utf16.txt", Buffer.from(`first\n${unknown}`, "utf16le")],
    ["utf16be.txt", Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(`first\n${unknown}`, "utf16le").swap16()])],
    ["utf16-late.txt", Buffer.from(`${"\u0905".repeat(32)}\n${unknown}`, "utf16le")],
    ["utf16be-late.txt", Buffer.from(`${"\u0905".repeat(32)}\n${unknown}`, "utf16le").swap16()],
    ["utf32.txt", utf32(`first\n${unknown}`)],
    ["utf32be.txt", utf32(`first\n${unknown}`, false)],
    ["utf32-bom.txt", Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), utf32(`first\n${unknown}`)])],
    ["utf32be-bom.txt", Buffer.concat([Buffer.from([0, 0, 0xfe, 0xff]), utf32(`first\n${unknown}`, false)])],
  ] satisfies [string, Buffer][]) {
    await put(root, name, data);
    stage(root, name);
    assert.deepEqual(check(root), [1, `${name}:2: PAN\n`]);
    unstage(root, name);
  }

  const codepoint = `\u090a${unknown}`;
  for (const [name, data] of [
    ["utf16-codepoint.txt", Buffer.from(codepoint, "utf16le")],
    ["utf16be-codepoint.txt", Buffer.from(codepoint, "utf16le").swap16()],
    ["utf32-codepoint.txt", utf32(codepoint)],
    ["utf32be-codepoint.txt", utf32(codepoint, false)],
  ] satisfies [string, Buffer][]) {
    await put(root, name, data);
    stage(root, name);
    assert.deepEqual(check(root), [1, `${name}:1: PAN\n`]);
    assert.deepEqual(check(root, ["--ci"]), [1, "PDF: 0\nPAN: 1\nsymlink: 0\nunreadable: 0\n"]);
    unstage(root, name);
  }
});

test("only exact listed hashes suppress PANs in contents, not paths or changed tokens", async () => {
  const { root } = await checkout();
  const pan = ["ABCDF", "5678", "A"].join("");
  const unlisted: string[] = [];
  for (const length of [40, 64, 128]) {
    for (const value of [pan, pan.toLowerCase()]) {
      unlisted.push(value.padEnd(length, "0"), value.padStart(length, "0"));
    }
  }
  await put(root, "unlisted.txt", unlisted.join("\n"));
  stage(root, "unlisted.txt");
  const reports = unlisted.map((_, i) => `unlisted.txt:${i + 1}: PAN\n`).join("");
  assert.deepEqual(check(root), [1, reports]);
  unstage(root, "unlisted.txt");

  const listed = [
    "de6f9cb01fb0b08060209a057c048fcbab8717b4c1ecd2eac66ebfe39a65b0f2",
    hash64,
    "c8232dd3cdaed5356e0f716d285e4b40b932ac434100fe9b7e0e8e935b9e6246",
    "ee03bf5b708158756d5e0c9af2101bca545df7562347a01ccabee7445b4cc725",
  ];
  await put(root, "listed.txt", listed.flatMap((hash) => [hash, hash.toUpperCase(), `(${hash})`]).join("\n"));
  stage(root, "listed.txt");
  assert.deepEqual(check(root), [0, ""]);
  unstage(root, "listed.txt");

  const changed = [`g${hash64}`, `${hash64}g`, `0${hash64}`, `${hash64}0`, `a${hash64}`, `${hash64}a`];
  await put(root, "changed.txt", changed.join("\n"));
  stage(root, "changed.txt");
  assert.deepEqual(check(root), [1, changed.map((_, i) => `changed.txt:${i + 1}: PAN\n`).join("")]);
  unstage(root, "changed.txt");

  const path = `docs/${hash64}.txt`;
  await put(root, path, "safe");
  stage(root, path);
  assert.deepEqual(check(root, ["--ci"]), [1, "PDF: 0\nPAN: 1\nsymlink: 0\nunreadable: 0\n"]);
});

test("counts dense raw inputs without retaining each occurrence", async () => {
  const { root } = await checkout();
  const pan = ["ACEDB", "1111", "A"].join("");
  const pattern = Buffer.from(`${pan} `);
  const block = Buffer.alloc(pattern.length * 1024);
  for (let i = 0; i < block.length; i += pattern.length) pattern.copy(block, i);
  for (const size of [8 * 1024 * 1024, 32 * 1024 * 1024]) {
    const data = Buffer.alloc(size);
    for (let i = 0; i < size; i += block.length) block.copy(data, i, 0, Math.min(block.length, size - i));
    await put(root, "dense.txt", data);
    stage(root, "dense.txt");
    const count = Math.floor((size - pan.length) / pattern.length) + 1;
    assert.deepEqual(check(root, ["--ci"]), [1, `PDF: 0\nPAN: ${count}\nsymlink: 0\nunreadable: 0\n`]);
    unstage(root, "dense.txt");
  }

  const repeats = 100 * 1024;
  await put(root, "single-token.txt", pan.repeat(repeats));
  stage(root, "single-token.txt");
  assert.deepEqual(check(root, ["--ci"], {}, 10_000), [1, `PDF: 0\nPAN: ${repeats}\nsymlink: 0\nunreadable: 0\n`]);
});

test("reads the index, including staged files removed from the working copy, and distinguishes staged from all", async () => {
  const { root } = await checkout();
  await put(root, "base.txt", unknown);
  stage(root, "base.txt");
  command(root, ["commit", "-qm", "made-up baseline"]);

  await put(root, "staged.txt", unknown);
  stage(root, "staged.txt");
  await rm(join(root, "staged.txt"));
  assert.deepEqual(check(root), [1, "staged.txt:1: PAN\n"]);
  assert.deepEqual(check(root, ["--all"]), [1, "base.txt:1: PAN\nstaged.txt:1: PAN\n"]);
  unstage(root, "staged.txt");

  await put(root, "safe.txt", "safe");
  stage(root, "safe.txt");
  await put(root, "safe.txt", unknown);
  await put(root, "untracked.txt", unknown);
  assert.deepEqual(check(root), [0, ""]);
  assert.deepEqual(check(root, ["--all"]), [1, "base.txt:1: PAN\n"]);
});

test("refuses symlinks without opening their targets and fails closed on unreadable Git objects", async () => {
  const { dir, root } = await checkout();
  const outside = join(dir, "outside.txt");
  await writeFile(outside, `${unknown}\n`);
  await symlink(outside, join(root, "link"), "file");
  stage(root, "link");
  assert.deepEqual(check(root), [1, "link: symlink\n"]);
  assert.deepEqual(check(root, ["--ci"]), [1, "PDF: 0\nPAN: 0\nsymlink: 1\nunreadable: 0\n"]);
  unstage(root, "link");

  await put(root, "broken.txt", "made-up object");
  stage(root, "broken.txt");
  const oid = command(root, ["rev-parse", ":broken.txt"]);
  await rm(join(root, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
  assert.deepEqual(check(root, ["--all"]), [1, "broken.txt: unreadable\n"]);
  assert.deepEqual(check(root, ["--ci"]), [1, "PDF: 0\nPAN: 0\nsymlink: 0\nunreadable: 1\n"]);

  assert.deepEqual(check(dir, ["--ci"]), [1, "PDF: 0\nPAN: 0\nsymlink: 0\nunreadable: 1\n"]);
  assert.deepEqual(check(dir), [1, "Git index: unreadable\n"]);
});

test("refuses staged gitlinks even when Git is configured to ignore submodules", async () => {
  const { root } = await checkout();
  await put(root, "safe.txt", "safe");
  stage(root, "safe.txt");
  command(root, ["commit", "-qm", "made-up baseline"]);
  const oid = command(root, ["rev-parse", "HEAD"]);
  command(root, ["config", "diff.ignoreSubmodules", "all"]);
  command(root, ["update-index", "--add", "--cacheinfo", "160000", oid, "module"]);
  assert.deepEqual(check(root), [1, "module: unreadable\n"]);
  assert.deepEqual(check(root, ["--all"]), [1, "module: unreadable\n"]);
});

test("does not redirect temporary repositories to the caller's Git hook environment", async () => {
  const caller = await checkout();
  await put(caller.root, "sentinel.txt", "safe");
  stage(caller.root, "sentinel.txt");
  command(caller.root, ["commit", "-qm", "caller baseline"]);
  const before = command(caller.root, ["rev-parse", "HEAD"]);
  const variables = {
    GIT_DIR: join(caller.root, ".git"),
    GIT_WORK_TREE: caller.root,
    GIT_INDEX_FILE: join(caller.root, ".git", "sentinel-index"),
    GIT_OBJECT_DIRECTORY: join(caller.root, ".git", "objects"),
  };
  const saved = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, variables);
    const isolated = await checkout();
    await put(isolated.root, "file.txt", "safe");
    stage(isolated.root, "file.txt");
    command(isolated.root, ["commit", "-qm", "isolated baseline"]);
    assert.equal(resolve(command(isolated.root, ["rev-parse", "--show-toplevel"])), resolve(isolated.root));
    assert.deepEqual(check(isolated.root, ["--all", "--ci"]), [0, emptyCounts]);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.equal(command(caller.root, ["rev-parse", "HEAD"]), before);
  assert.equal(await readFile(join(caller.root, "sentinel.txt"), "utf8"), "safe");
  await assert.rejects(readFile(variables.GIT_INDEX_FILE), { code: "ENOENT" });
});

test("isolates temporary commits from globally configured hooks", async () => {
  const dir = await mkdtemp(join(process.platform === "win32" ? tmpdir() : "/var/tmp", "cas-privacy-"));
  dirs.push(dir);
  const home = join(dir, "home"), hooks = join(dir, "global-hooks");
  await mkdir(home);
  await mkdir(hooks);
  await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n");
  await chmod(join(hooks, "pre-commit"), 0o755);
  command(dir, ["config", "--file", join(home, ".gitconfig"), "core.hooksPath", hooks]);
  const saved = process.env.HOME;
  try {
    process.env.HOME = home;
    const { root } = await checkout();
    assert.equal(command(root, ["config", "--local", "core.hooksPath"]), ".git/no-hooks");
    await put(root, "safe.txt", "safe");
    stage(root, "safe.txt");
    command(root, ["commit", "-qm", "made-up baseline"]);
    assert.equal(command(root, ["log", "-1", "--format=%s"]), "made-up baseline");
  } finally {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
  }
});

test("the opt-in hook stops a commit and CI reports zero counts for a clean index", async () => {
  const { root } = await checkout();
  assert.equal(command(root, ["config", "--local", "commit.gpgsign"]), "false");
  await put(root, "safe.txt", "safe");
  stage(root, "safe.txt");
  command(root, ["commit", "-qm", "made-up baseline"]);
  assert.deepEqual(check(root, ["--all", "--ci"]), [0, emptyCounts]);

  await mkdir(join(root, ".githooks"));
  await mkdir(join(root, "scripts"));
  await copyFile(join(repo, ".githooks", "pre-commit"), join(root, ".githooks", "pre-commit"));
  await chmod(join(root, ".githooks", "pre-commit"), 0o755);
  await copyFile(script, join(root, "scripts", "check-private-files.ts"));
  command(root, ["config", "core.hooksPath", ".githooks"]);
  const name = `bad_${unknown}.txt`;
  await put(root, name, "safe");
  stage(root, name);
  const result = spawnSync("git", ["commit", "-qm", "made-up bad commit"], {
    cwd: root, encoding: "utf8", env: { ...cleanEnv(), CI: "", GITHUB_ACTIONS: "" },
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout + result.stderr, "bad_[PAN].txt: PAN\n");
  assert.ok(!result.stderr.includes(unknown));
  assert.equal(command(root, ["log", "-1", "--format=%s"]), "made-up baseline");
});
