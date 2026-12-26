import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";

const repo = resolve(import.meta.dirname, "..");
const script = join(repo, "scripts", "check-private-files.mjs");
const fixture = "tests/fixtures/made-up-cas.pdf";
const unknown = ["LMNOP", "2468", "Q"].join("");
const pdf = Buffer.concat([Buffer.from("made-up\n"), Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]), Buffer.from("1.7\n")]);
const dirs = [];
const emptyCounts = "PDF: 0\nPAN: 0\nsymlink: 0\nunreadable: 0\n";
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

function command(cwd, args, input) {
  const result = spawnSync("git", args, { cwd, input });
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
  return { dir, root };
}

async function put(root, name, data) {
  const path = join(root, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

function stage(root, name) {
  command(root, ["add", "--", name]);
}

function unstage(root, name) {
  command(root, ["rm", "--cached", "-q", "-f", "--", name]);
}

function check(root, args = [], env = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, CI: "", GITHUB_ACTIONS: "", ...env },
  });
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
  assert.deepEqual(check(root), [1, "plain.PDF: PDF\n"]);
  unstage(root, "plain.PDF");

  await put(root, "statement.bin", pdf);
  stage(root, "statement.bin");
  assert.deepEqual(check(root), [1, "statement.bin: PDF\n"]);
  unstage(root, "statement.bin");

  await put(root, fixture, "made-up changed fixture");
  stage(root, fixture);
  assert.deepEqual(check(root), [1, `${fixture}: PDF\n`]);
  await put(root, fixture, original);
  stage(root, fixture);

  command(root, ["mv", fixture, "tests/fixtures/renamed.pdf"]);
  assert.deepEqual(check(root), [1, "tests/fixtures/renamed.pdf: PDF\n"]);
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

  const safe = ["safe_", "pqrst", "6789", "z.txt"].join("");
  await put(root, safe, "ABCDE1234F\npqrst6789z\n7ba0117f4212101ee6544044dae45abe1083d30ce7b29c4b5cbdfa2354e07383\n");
  stage(root, safe);
  await put(root, "pnpm-lock.yaml", `${unknown}\n`);
  stage(root, "pnpm-lock.yaml");
  assert.deepEqual(check(root), [0, ""]);
  unstage(root, safe);
  unstage(root, "pnpm-lock.yaml");

  const known = ["safe_", "ABCDE", "1234", "F.PDF"].join("");
  await put(root, known, "not a PDF");
  stage(root, known);
  assert.deepEqual(check(root), [1, "safe_[PAN].PDF: PDF\n"]);
  unstage(root, known);

  for (const [name, data] of [
    ["utf16.txt", Buffer.from(`first\n${unknown}`, "utf16le")],
    ["utf16be.txt", Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(`first\n${unknown}`, "utf16le").swap16()])],
  ]) {
    await put(root, name, data);
    stage(root, name);
    assert.deepEqual(check(root), [1, `${name}:2: PAN\n`]);
    unstage(root, name);
  }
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

test("the opt-in hook stops a commit and CI reports zero counts for a clean index", async () => {
  const { root } = await checkout();
  await put(root, "safe.txt", "safe");
  stage(root, "safe.txt");
  command(root, ["commit", "-qm", "made-up baseline"]);
  assert.deepEqual(check(root, ["--all", "--ci"]), [0, emptyCounts]);

  await mkdir(join(root, ".githooks"));
  await mkdir(join(root, "scripts"));
  await copyFile(join(repo, ".githooks", "pre-commit"), join(root, ".githooks", "pre-commit"));
  await chmod(join(root, ".githooks", "pre-commit"), 0o755);
  await copyFile(script, join(root, "scripts", "check-private-files.mjs"));
  command(root, ["config", "core.hooksPath", ".githooks"]);
  const name = `bad_${unknown}.txt`;
  await put(root, name, "safe");
  stage(root, name);
  const result = spawnSync("git", ["commit", "-qm", "made-up bad commit"], {
    cwd: root, encoding: "utf8", env: { ...process.env, CI: "", GITHUB_ACTIONS: "" },
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout + result.stderr, "bad_[PAN].txt: PAN\n");
  assert.ok(!result.stderr.includes(unknown));
  assert.equal(command(root, ["log", "-1", "--format=%s"]), "made-up baseline");
});
