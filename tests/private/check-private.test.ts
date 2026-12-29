// scripts/check-private.ts end to end, as `node scripts/check-private.ts`, on made-up statements in
// fresh temporary directories outside Git. Needs Linux, Bubblewrap, `pnpm install` and `pnpm runtime`;
// `pnpm test:private` runs it, and CI's test job installs Bubblewrap first.
import assert from "node:assert/strict";
import childProcess, { execFile } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, test } from "node:test";
import { checkPrivate, RULE_KEYS } from "../../scripts/check-private.ts";
import { EXPECTED } from "../check-private-counts.ts";

const PASSWORD = "ABCDE1234F";
const pdf = (name: string) => readFile(`tests/fixtures/${name}.pdf`);

const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) {
    await chmod(dir, 0o700).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

/** A fresh private directory with `files`, and `manifest` as its check-private.json. */
async function privateDir(files: Record<string, string | Buffer> = {}, manifest?: unknown) {
  const dir = await mkdtemp("/tmp/check-private-");
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  if (manifest) await writeFile(join(dir, "check-private.json"), JSON.stringify(manifest));
  return dir;
}

/** Everything the command printed and every baseline it wrote, checked for the statements' details at the end. */
const printed: string[] = [];

/** Runs `node scripts/check-private.ts` with `dir` as CAS_PRIVATE_DIR, or none when it's undefined. */
function check(dir: string | undefined, ...args: string[]) {
  const env = { PATH: process.env.PATH, ...(dir === undefined ? {} : { CAS_PRIVATE_DIR: dir }) };
  return new Promise<{ status: number | string | null | undefined; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, ["scripts/check-private.ts", ...args], { env, encoding: "utf8" }, (error, stdout, stderr) => {
      printed.push(stdout, stderr);
      resolve({ status: error ? error.code : 0, stdout, stderr });
    });
  });
}

const failure = (code: string) => ({ status: 1, stdout: "", stderr: `error: ${code}\n` });

const STATEMENTS = {
  "a.pdf": await pdf("made-up-cas-mismatch"),
  "b.pdf": await pdf("made-up-summary-cams"),
  "c.pdf": await pdf("made-up-cdsl-dropped"),
  "d.pdf": await pdf("made-up-cas-no-password"),
  "password.txt": PASSWORD,
};
const MANIFEST = [
  { slot: "S1", pdf: "a.pdf", passwordFile: "password.txt" },
  { slot: "S2", pdf: "b.pdf", passwordFile: "password.txt" },
  { slot: "S3", pdf: "c.pdf", passwordFile: "password.txt" },
  { slot: "S4", pdf: "d.pdf", passwordFile: null },
];
const BASELINE = {
  S1: EXPECTED["made-up-cas-mismatch"],
  S2: EXPECTED["made-up-summary-cams"],
  S3: EXPECTED["made-up-cdsl-dropped"],
  S4: EXPECTED["made-up-cas"],
};
const BASELINE_FILE = "check-private-baseline.json";
/** A slot's counts in the baseline format before the rule counts (#387). */
const withoutRules = (counts: Record<string, number>) => Object.fromEntries(Object.entries(counts).filter(([key]) => !RULE_KEYS.includes(key)));

test("creates a baseline of every statement's counts, then passes against it", async () => {
  const dir = await privateDir({ ...STATEMENTS, "unrelated.txt": "ignored" }, MANIFEST);
  await mkdir(join(dir, "unrelated"));
  assert.deepEqual(await check(dir, "--update-baseline"), {
    status: 0,
    stdout: "S1 pass\nS2 pass\nS3 pass\nS4 pass\n",
    stderr: "",
  });
  const baseline = await readFile(join(dir, BASELINE_FILE), "utf8");
  printed.push(baseline);
  assert.equal(baseline, `${JSON.stringify(BASELINE)}\n`);
  assert.equal((await stat(join(dir, BASELINE_FILE))).mode & 0o777, 0o600);
  // No temporary file is left.
  assert.deepEqual((await readdir(dir)).sort(), [...Object.keys(STATEMENTS), "unrelated", "unrelated.txt", "check-private.json", BASELINE_FILE].sort());
  assert.deepEqual(await check(dir), { status: 0, stdout: "S1 pass\nS2 pass\nS3 pass\nS4 pass\n", stderr: "" });
});

test("fails on changed counts, with each one's old and new count", async () => {
  const changed = { ...BASELINE, S1: { ...BASELINE.S1, "rows.BUY": 6, heldTransactions: 24 }, S3: { ...BASELINE.S3, "holdings.fund": 8 } };
  const dir = await privateDir({ ...STATEMENTS, [BASELINE_FILE]: JSON.stringify(changed) }, MANIFEST);
  assert.deepEqual(await check(dir), {
    status: 1,
    stdout: "S1 fail\n  rows.BUY 6 -> 5\n  heldTransactions 24 -> 25\nS2 pass\nS3 fail\n  holdings.fund 8 -> 10\nS4 pass\n",
    stderr: "",
  });
});

test("reports wrong and missing passwords and a damaged PDF, and keeps the baseline when it can't update it", async () => {
  const locked = await pdf("made-up-cas");
  const files = {
    "locked.pdf": locked,
    "open.pdf": await pdf("made-up-cas-no-password"),
    "damaged.pdf": locked.subarray(0, 2048),
    "wrong.txt": "ABCDE1234G",
    "password.txt": PASSWORD,
    // Not trimmed, as the add-on doesn't trim what's typed.
    "newline.txt": `${PASSWORD}\n`,
    "invalid-utf8.txt": Buffer.from([0xff]),
  };
  const manifest = [
    { slot: "S1", pdf: "locked.pdf", passwordFile: "wrong.txt" },
    { slot: "S2", pdf: "locked.pdf", passwordFile: null },
    { slot: "S3", pdf: "open.pdf", passwordFile: null },
    { slot: "S4", pdf: "damaged.pdf", passwordFile: "password.txt" },
    { slot: "S5", pdf: "locked.pdf", passwordFile: "newline.txt" },
    { slot: "S6", pdf: "locked.pdf", passwordFile: "invalid-utf8.txt" },
  ];
  const results = "S1 error IncorrectPasswordError\nS2 error IncorrectPasswordError\nS3 pass\nS4 error ParseError\nS5 error IncorrectPasswordError\nS6 error PasswordNotUtf8\n";
  const dir = await privateDir(files, manifest);
  assert.deepEqual(await check(dir, "--update-baseline"), { status: 1, stdout: results, stderr: "error: BaselineNotUpdated\n" });
  assert.deepEqual((await readdir(dir)).sort(), [...Object.keys(files), "check-private.json"].sort());

  const old = JSON.stringify(Object.fromEntries(manifest.map(({ slot }) => [slot, EXPECTED["made-up-cas"]])));
  await writeFile(join(dir, BASELINE_FILE), old);
  assert.deepEqual(await check(dir, "--update-baseline"), { status: 1, stdout: results, stderr: "error: BaselineNotUpdated\n" });
  assert.equal(await readFile(join(dir, BASELINE_FILE), "utf8"), old);
  assert.deepEqual(await check(dir), { status: 1, stdout: results, stderr: "" });
});

test("keeps the old baseline when it can't write the new one", { skip: process.getuid!() === 0 && "root can write anyway" }, async () => {
  const old = JSON.stringify({ ...BASELINE, S1: { ...BASELINE.S1, folios: 9 } });
  const dir = await privateDir({ ...STATEMENTS, [BASELINE_FILE]: old }, MANIFEST);
  await chmod(dir, 0o500);
  try {
    assert.deepEqual(await check(dir, "--update-baseline"), {
      status: 1,
      stdout: "S1 pass\nS2 pass\nS3 pass\nS4 pass\n",
      stderr: "error: BaselineWriteFailed\n",
    });
  } finally {
    await chmod(dir, 0o700);
  }
  assert.equal(await readFile(join(dir, BASELINE_FILE), "utf8"), old);
  assert.deepEqual((await readdir(dir)).sort(), [...Object.keys(STATEMENTS), "check-private.json", BASELINE_FILE].sort());
});

test("rejects an old baseline before starting the worker, then replaces it and passes against it", async (t) => {
  const old = JSON.stringify({ S1: withoutRules(BASELINE.S1) });
  const dir = await privateDir({ "a.pdf": STATEMENTS["a.pdf"], "password.txt": PASSWORD, [BASELINE_FILE]: old }, [MANIFEST[0]]);
  const spawn = t.mock.method(childProcess, "spawn", () => { throw new Error("Worker started"); });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await checkPrivate({ env: { CAS_PRIVATE_DIR: dir } }), { status: 1, stdout: [], stderr: ["error: BaselineInvalid"] });
    assert.equal(spawn.mock.callCount(), 0);
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await check(dir, "--update-baseline"), { status: 0, stdout: "S1 pass\n", stderr: "" });
  const baseline = await readFile(join(dir, BASELINE_FILE), "utf8");
  printed.push(baseline);
  assert.equal(baseline, `${JSON.stringify({ S1: BASELINE.S1 })}\n`);
  assert.deepEqual(await check(dir), { status: 0, stdout: "S1 pass\n", stderr: "" });
});

test("fails a statement that breaks an import rule in both modes, whatever the baseline says, and keeps the baseline", async () => {
  const counts = { S1: EXPECTED["made-up-cas"], S2: EXPECTED["made-up-summary-cams"], S3: EXPECTED["made-up-cas-mismatch"] };
  const broken = {
    ...counts,
    S1: { ...counts.S1, "rules.duplicateRowIds": 1 },
    S3: { ...counts.S3, "rules.unheldUnbalancedSchemes": 1, "rules.heldTransactionsOffered": 2 },
  };
  // In place of Bubblewrap: reports the sandbox's process started, and prints the worker's result.
  const tools = await privateDir();
  const bwrap = join(tools, "simulate-worker");
  const result = JSON.stringify({ results: Object.entries(broken).map(([slot, counts]) => ({ slot, counts })) });
  await writeFile(bwrap, `#!/bin/sh\nprintf '%s\\n' '{"child-pid":1}' >&4\nprintf '%s\\n' '${result}'\n`, { mode: 0o700 });
  const files = { "a.pdf": "made-up statement", "b.pdf": "made-up statement", "c.pdf": "made-up statement" };
  const manifest = Object.keys(files).map((pdf, i) => ({ slot: `S${i + 1}`, pdf, passwordFile: null }));
  const run = async (dir: string, ...argv: string[]) => {
    const outcome = await checkPrivate({ argv, env: { CAS_PRIVATE_DIR: dir }, bwrap });
    printed.push(...outcome.stdout, ...outcome.stderr);
    return outcome;
  };
  const failing = [
    "S1 fail",
    "  rules.duplicateRowIds 0 -> 1",
    "S2 pass",
    "S3 fail",
    "  rules.unheldUnbalancedSchemes 0 -> 1",
    "  rules.heldTransactionsOffered 0 -> 2",
  ];

  // A positive worker count still fails when the baseline has the same count.
  // An old positive count in S2 has no effect on its zero result.
  const same = { ...broken, S2: { ...broken.S2, "rules.duplicateRowIds": 1 } };
  const sameDir = await privateDir({ ...files, [BASELINE_FILE]: JSON.stringify(same) }, manifest);
  assert.deepEqual(await run(sameDir), { status: 1, stdout: failing, stderr: [] });

  const changed = { ...counts, S1: { ...counts.S1, "rows.BUY": 28 } };
  const old = JSON.stringify(changed);
  const dir = await privateDir({ ...files, [BASELINE_FILE]: old }, manifest);
  assert.deepEqual(await run(dir), {
    status: 1,
    stdout: ["S1 fail", "  rows.BUY 28 -> 29", ...failing.slice(1)],
    stderr: [],
  });
  assert.deepEqual(await run(dir, "--update-baseline"), { status: 1, stdout: failing, stderr: ["error: BaselineNotUpdated"] });
  assert.equal(await readFile(join(dir, BASELINE_FILE), "utf8"), old);
});

test("refuses its arguments and private directories it doesn't take", async () => {
  const dir = await privateDir(STATEMENTS, MANIFEST);
  assert.deepEqual(await check(dir, "--update"), failure("UsageError"));
  assert.deepEqual(await check(dir, "--update-baseline", "--update-baseline"), failure("UsageError"));
  assert.deepEqual(await check(undefined), failure("PrivateDirUnset"));
  assert.deepEqual(await check(""), failure("PrivateDirUnset"));
  assert.deepEqual(await check(join(dir, "missing")), failure("PrivateDirNotFound"));
  assert.deepEqual(await check(join(dir, "a.pdf")), failure("PrivateDirNotFound"));

  const repo = await privateDir();
  const bare = await privateDir();
  const gitInit = (...args: string[]) => new Promise<void>((resolve, reject) => execFile("git", ["init", "-q", ...args], (error) => (error ? reject(error) : resolve())));
  await gitInit(repo);
  await gitInit("--bare", bare);
  const inRepo = join(repo, "private");
  const inMetadata = join(repo, ".git", "private");
  // A linked worktree's .git is a file.
  const worktree = await privateDir({ ".git": "gitdir: /nowhere\n" });
  const inWorktree = join(worktree, "private");
  for (const path of [inRepo, inMetadata, inWorktree]) {
    await mkdir(path);
    await writeFile(join(path, "check-private.json"), JSON.stringify(MANIFEST));
  }
  const linked = join(await privateDir(), "link");
  await symlink(inRepo, linked);
  for (const path of [repo, bare, inRepo, inMetadata, join(repo, ".git"), inWorktree, linked]) {
    assert.deepEqual(await check(path), failure("PrivateDirInGit"), path);
  }
  // A .git directory without Git's files, like an empty one in a home directory, isn't a repository.
  const stub = await privateDir();
  await mkdir(join(stub, ".git", "info"), { recursive: true });
  await mkdir(join(stub, "private"));
  assert.deepEqual(await check(join(stub, "private")), failure("ManifestMissing"));
});

test("refuses a manifest without a slot, statement and password file for each statement", async () => {
  const entry = { slot: "S1", pdf: "a.pdf", passwordFile: "password.txt" };
  for (const [manifest, code] of [
    ["{", "ManifestInvalid"],
    [[], "ManifestInvalid"],
    [{ S1: entry }, "ManifestInvalid"],
    [[{ slot: "S1", pdf: "a.pdf" }], "ManifestInvalid"],
    [[{ ...entry, password: "password.txt" }], "ManifestInvalid"],
    [[{ ...entry, pdf: ["a.pdf"] }], "ManifestInvalid"],
    [[{ ...entry, passwordFile: 1 }], "ManifestInvalid"],
    [[{ ...entry, slot: 1 }], "ManifestInvalid"],
    [[entry, "S2"], "ManifestInvalid"],
    ...["", "S", "s1", "S12345", "S1 ", "1", "SS1", "S١", "Ｓ1", "S-1"].map((slot): [unknown, string] => [[{ ...entry, slot }], "SlotInvalid"]),
    [[entry, { ...entry, slot: "S2" }, entry], "SlotDuplicate S1"],
  ] satisfies [unknown, string][]) {
    const dir = await privateDir(STATEMENTS);
    await writeFile(join(dir, "check-private.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
    assert.deepEqual(await check(dir), failure(code), JSON.stringify(manifest));
  }
  assert.deepEqual(await check(await privateDir(STATEMENTS)), failure("ManifestMissing"));
});

test("reads only regular files with no other links, directly in the private directory", async () => {
  const entry = { slot: "S2", pdf: "a.pdf", passwordFile: "password.txt" };
  const manifest = (change: { pdf?: string; passwordFile?: string }) => [MANIFEST[0], { ...entry, ...change }];
  for (const [change, code] of [
    ...["../a.pdf", "./a.pdf", "sub/a.pdf", ".", "..", "", "check-private.json", "check-private-baseline.json", "x".repeat(256)].map((name): [{ pdf: string }, string] => [
      { pdf: name },
      "UnsafePath S2",
    ]),
    [{ passwordFile: "../password.txt" }, "UnsafePath S2"],
    [{ passwordFile: "check-private.json" }, "UnsafePath S2"],
    [{ pdf: "missing.pdf" }, "FileMissing S2"],
    [{ passwordFile: "missing.txt" }, "FileMissing S2"],
  ] satisfies [{ pdf?: string; passwordFile?: string }, string][]) {
    const dir = await privateDir(STATEMENTS, manifest(change));
    assert.deepEqual(await check(dir, "--update-baseline"), failure(code), JSON.stringify(change));
  }

  // S1's files keep their single link.
  const linkedFiles = [
    ["a symlink", (dir) => symlink(join(dir, "a.pdf"), join(dir, "x.pdf"))],
    ["a hard link", async (dir) => {
      await writeFile(join(dir, "y.pdf"), "made-up");
      await link(join(dir, "y.pdf"), join(dir, "x.pdf"));
    }],
    ["a directory", (dir) => mkdir(join(dir, "x.pdf"))],
  ] satisfies [string, (dir: string) => unknown][];
  for (const [what, make] of linkedFiles) {
    for (const change of [{ pdf: "x.pdf" }, { passwordFile: "x.pdf" }]) {
      const dir = await privateDir(STATEMENTS, manifest(change));
      await make(dir);
      assert.deepEqual(await check(dir, "--update-baseline"), failure("UnsafePath S2"), `${what} ${JSON.stringify(change)}`);
    }
  }
  // Linked metadata.
  for (const name of ["check-private.json", BASELINE_FILE]) {
    for (const [what, make] of [
      ["a symlink", (dir, file) => symlink(file, join(dir, name))],
      ["a hard link", (dir, file) => link(file, join(dir, name))],
    ] satisfies [string, (dir: string, file: string) => unknown][]) {
      const other = await privateDir({ [name]: JSON.stringify(name === BASELINE_FILE ? BASELINE : MANIFEST) });
      const dir = await privateDir(STATEMENTS, name === BASELINE_FILE ? MANIFEST : undefined);
      await make(dir, join(other, name));
      assert.deepEqual(await check(dir), failure("UnsafePath"), `${name} as ${what}`);
    }
  }
});

test("refuses a missing or invalid baseline, or one of other slots, before starting the worker", async () => {
  const without = (slot: string) => Object.fromEntries(Object.entries(BASELINE).filter(([key]) => key !== slot));
  for (const [baseline, code] of [
    [undefined, "BaselineMissing"],
    ["{", "BaselineInvalid"],
    [[BASELINE.S1], "BaselineInvalid"],
    [{ ...BASELINE, S1: { ...BASELINE.S1, folios: -1 } }, "BaselineInvalid"],
    [{ ...BASELINE, S1: { ...BASELINE.S1, other: 0 } }, "BaselineInvalid"],
    [{ ...without("S1"), s1: BASELINE.S1 }, "BaselineInvalid"],
    [without("S4"), "SlotsChanged"],
    [{ ...BASELINE, S5: BASELINE.S4 }, "SlotsChanged"],
    [{ ...without("S4"), S5: BASELINE.S4 }, "SlotsChanged"],
  ] satisfies [unknown, string][]) {
    const files = baseline === undefined ? STATEMENTS : { ...STATEMENTS, [BASELINE_FILE]: typeof baseline === "string" ? baseline : JSON.stringify(baseline) };
    const dir = await privateDir(files, MANIFEST);
    assert.deepEqual(await check(dir), failure(code), JSON.stringify(baseline));
    // With a program that always fails in place of Bubblewrap, starting the worker first would give IsolationFailed.
    assert.deepEqual(
      await checkPrivate({ env: { CAS_PRIVATE_DIR: dir }, bwrap: "/usr/bin/false" }),
      { status: 1, stdout: [], stderr: [`error: ${code}`] },
      JSON.stringify(baseline),
    );
  }
});

test("prints nothing from the statements, their passwords or the private directories", async () => {
  // The made-up statements' details: names, ISINs, folios, amounts, dates, and values in casparser's warnings.
  const values = new Set([PASSWORD, "ABCDE1234G", "check-private.json", BASELINE_FILE, ...dirs]);
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.length >= 6 && /[\d @]/.test(value)) values.add(value);
    } else if (value && typeof value === "object") {
      Object.values(value).forEach(collect);
    }
  };
  for (const name of [...Object.keys(EXPECTED), "made-up-cdsl"]) {
    const data = JSON.parse(await readFile(`tests/fixtures/${name}.json`, "utf8"));
    collect(data);
    for (const warning of data.parse_warnings) {
      for (const [, quoted] of warning.matchAll(/'([^']+)'/g)) values.add(quoted);
      for (const [figure] of warning.matchAll(/\d[\d.:-]{3,}/g)) values.add(figure);
      for (const [, code] of warning.matchAll(/\[([A-Z0-9]+)\]/g)) values.add(code);
    }
  }
  assert.ok(values.has("1925.629") && values.has("FFCDG") && values.has("91234567 / 12"));
  const output = printed.join("\n");
  assert.ok(output.includes("heldTransactions 24 -> 25"));
  for (const value of values) assert.ok(!output.includes(value), value);
  // No paths or file names.
  assert.doesNotMatch(output, /[/\\]|\.pdf|\.txt/);
});
