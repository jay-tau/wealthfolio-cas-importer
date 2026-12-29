import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

const FIXTURES = new Map([
  ["tests/fixtures/made-up-cas-mismatch.pdf", "de48f54bd7171533df4e4d8ac955f32b95cdaf61349acc46d94fa4cc917edc06"],
  ["tests/fixtures/made-up-cas-no-password.pdf", "9563b0eb5c9fcfff6a2bfaaceb77c01614e13334f88fb594bdadaba9aa903d73"],
  ["tests/fixtures/made-up-cas-no-price.pdf", "024430452eb2b0952ccebb1ea3315e668f0bbe3ab3685557e9c94b3f8e5e9e9d"],
  ["tests/fixtures/made-up-cas-segregated.pdf", "c800bc53c2b76b27addc49a737c3319a5dc6696e1f9c653d6b2aa4a8db9ad764"],
  ["tests/fixtures/made-up-cas.pdf", "8bdc802577af7cfd9fa09d527ebfcc989284d3a536a39c9d0b7f2de816924ffb"],
  ["tests/fixtures/made-up-cdsl-dropped.pdf", "131ef5c68d020e7515fe4c831e24107a54606f4098728a210898825b2cd43519"],
  ["tests/fixtures/made-up-cdsl-unresolved.pdf", "f05008c5e3957106a885ff65b0b9f99e34084831582a095218ae24b057d94199"],
  ["tests/fixtures/made-up-cdsl.pdf", "8a723079fdd89ca75933fa29312d64be69d0b1fe1a63cf222a79253399713528"],
  ["tests/fixtures/made-up-nsdl.pdf", "ee03bf5b708158756d5e0c9af2101bca545df7562347a01ccabee7445b4cc725"],
  ["tests/fixtures/made-up-summary-cams.pdf", "383c05de3c410fab7cbba27720f313b8f22e904e893b3ddb9807edd2b306938e"],
  ["tests/fixtures/made-up-summary-kfintech.pdf", "1685efc1cefd829bfad9349cfdd92f9fda972cb6c20d9052dabfc1a8c715147d"],
  ["tests/fixtures/made-up-summary-wide.pdf", "587f71cf9832940ec58caf3a13325c67549073311f59c81279341d8627a9ac5b"],
]);
const MADE_UP_PANS = new Set([
  "ABCDE1234F", "ABCDE1234G", "ABCDE5678K", "BBBBB2222B", "FGHIJ5678K",
  "KLMNO5678K", "KLMPS6789Q", "OTHER1234F", "PQRST5678G", "PQRST6789Z", "ZZZZZ9999Z",
]);
// ponytail: only these exact hashes are exempt; keep boundaries so edits to them are still checked.
const HASH_EXCEPTIONS = new Set([
  "de6f9cb01fb0b08060209a057c048fcbab8717b4c1ecd2eac66ebfe39a65b0f2",
  "7ba0117f4212101ee6544044dae45abe1083d30ce7b29c4b5cbdfa2354e07383",
  "c8232dd3cdaed5356e0f716d285e4b40b932ac434100fe9b7e0e8e935b9e6246",
  "ee03bf5b708158756d5e0c9af2101bca545df7562347a01ccabee7445b4cc725",
]);
// ponytail: a dense token can contain many PANs; don't normalize unlisted token lengths repeatedly.
const HASH_LENGTHS = new Set([...HASH_EXCEPTIONS].map((hash) => hash.length));
const PAN = /(?=([A-Za-z]{5}[0-9]{4}[A-Za-z]))/g;
const HASH = /(?<![A-Za-z0-9])[0-9a-f]{40,}(?![A-Za-z0-9])/gi;
const PDF = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]);
const KINDS = ["PDF", "PAN", "symlink", "unreadable"] as const;
type Kind = (typeof KINDS)[number];
type Report = (path: string, kind: Kind, line?: number, hash?: string | null) => void;
type Mode = "staged" | "all";
type IndexEntry = { path: string; mode: string; oid: string; stage: string; unmerged: boolean };

function git(args: string[], cwd?: string) {
  const result = spawnSync("git", args, {
    cwd,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
    // ponytail: blobs over 64 MiB fail closed; stream Git output if larger tracked files are needed.
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.error || result.status !== 0 ? null : result.stdout;
}

function records(data: Buffer | null) {
  if (!data) return null;
  const result = [];
  for (let start = 0; start < data.length; start++) {
    const end = data.indexOf(0, start);
    if (end < 0) return null;
    result.push(data.subarray(start, end));
    start = end;
  }
  return result;
}

function index(data: Buffer | null) {
  const lines = records(data);
  if (!lines) return null;
  const files = new Map<string, IndexEntry>();
  for (const line of lines) {
    const tab = line.indexOf(9);
    const header = tab < 0 ? "" : line.subarray(0, tab).toString("ascii");
    const match = /^([0-7]{6}) ([0-9a-f]+) ([0-3])$/.exec(header);
    const name = line.subarray(tab + 1);
    if (!match || !name.length) return null;
    const [, mode, oid, stage] = match;
    const key = name.toString("hex");
    const previous = files.get(key);
    if (previous) {
      if (stage !== "0" || previous.stage !== "0" || oid !== previous.oid || mode !== previous.mode) previous.unmerged = true;
    } else {
      files.set(key, { path: name.toString("utf8"), mode, oid, stage, unmerged: stage !== "0" });
    }
  }
  return files;
}

function utf32(data: Buffer, little: boolean) {
  const view = Buffer.alloc(Math.floor(data.length / 4));
  for (let i = 0; i < view.length; i++) {
    const code = little ? data.readUInt32LE(i * 4) : data.readUInt32BE(i * 4);
    // Only ASCII PANs and line breaks matter; other code points are separators.
    view[i] = code < 0x80 ? code : 0x20;
  }
  return view.toString("ascii");
}

function text(data: Buffer) {
  const raw = data.toString("utf8");
  if (!data.includes(0)) return [raw];
  const even = data.length - data.length % 2;
  const bytes = data.subarray(0, even);
  return [raw, bytes.toString("utf16le"), Buffer.from(bytes).swap16().toString("utf16le"), utf32(data, true), utf32(data, false)];
}

function safePath(path: string) {
  let redacted = "", end = 0;
  for (const match of path.matchAll(PAN)) {
    if (match.index >= end) {
      redacted += path.slice(end, match.index) + "[PAN]";
    }
    end = Math.max(end, match.index + match[1].length);
  }
  return (redacted + path.slice(end)).replace(/\p{Cc}/gu, (char) =>
    `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

function check(root: string, mode: Mode, report: Report) {
  const selected = mode === "all" ? null : records(git(["diff", "--cached", "--name-only", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none", "--diff-filter=ACMTU", "-z", "--"], root));
  if (mode !== "all" && !selected) {
    report("Git index", "unreadable");
    return;
  }
  const names = selected && new Set(selected.map((name) => name.toString("hex")));
  const files = index(git(["ls-files", "--stage", "-z"], root));
  if (!files) {
    report("Git index", "unreadable");
    return;
  }
  for (const [key, file] of files) {
    if (names && !names.has(key)) continue;
    const { path, mode, oid, unmerged } = file;
    for (const match of path.matchAll(PAN)) {
      if (!MADE_UP_PANS.has(match[1].toUpperCase())) report(path, "PAN");
    }
    if (unmerged) {
      report(path, "unreadable");
      continue;
    }
    const type = Number.parseInt(mode, 8) & 0o170000;
    if (type === 0o120000) {
      report(path, "symlink");
      continue;
    }
    if (type !== 0o100000) {
      report(path, "unreadable");
      continue;
    }
    const data = git(["cat-file", "blob", oid], root);
    if (data === null) {
      report(path, "unreadable");
      continue;
    }
    const pdf = /\.pdf$/i.test(path) || data.subarray(0, 1024).includes(PDF);
    const hash = pdf ? createHash("sha256").update(data).digest("hex") : null;
    const fixture = pdf && FIXTURES.get(path) === hash;
    if (pdf && !fixture) report(path, "PDF", undefined, hash);
    // ponytail: pinned fixture bytes are trusted; binary data can accidentally look like a PAN.
    if (path === "pnpm-lock.yaml" || fixture) continue;
    const found = new Map<string, number>();
    for (const content of text(data)) {
      const seen = new Map<string, number>();
      for (const [i, line] of content.split("\n").entries()) {
        let hashes: RegExpStringIterator<RegExpExecArray> | undefined;
        let hash: RegExpExecArray | undefined;
        for (const match of line.matchAll(PAN)) {
          if (!hashes) {
            hashes = line.matchAll(HASH);
            hash = hashes.next().value;
          }
          while (hash && hash.index + hash[0].length <= match.index) hash = hashes.next().value;
          if (hash && hash.index <= match.index && match.index + match[1].length <= hash.index + hash[0].length &&
              HASH_LENGTHS.has(hash[0].length) && HASH_EXCEPTIONS.has(hash[0].toLowerCase())) continue;
          const value = match[1].toUpperCase();
          if (MADE_UP_PANS.has(value)) continue;
          const key = `${i + 1}:${value}`;
          const occurrence = (seen.get(key) || 0) + 1;
          seen.set(key, occurrence);
          if (occurrence > (found.get(key) || 0)) {
            found.set(key, occurrence);
            report(path, "PAN", i + 1);
          }
        }
      }
    }
  }
}

const args = process.argv.slice(2);
let mode: Mode = "staged";
let ci = ["1", "true"].includes((process.env.CI || "").toLowerCase()) || process.env.GITHUB_ACTIONS === "true";
for (const arg of args) {
  if (arg === "--all" || arg === "--tracked") mode = "all";
  else if (arg === "--staged") mode = "staged";
  else if (arg === "--ci") ci = true;
  else {
    process.stderr.write("Usage: node scripts/check-private-files.ts [--staged|--all] [--ci]\n");
    process.exitCode = 2;
  }
}
if (process.exitCode !== 2) {
  const counts = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
  const report: Report = (path, kind, line, hash) => {
    counts[kind]++;
    if (!ci) process.stdout.write(`${safePath(path)}${line ? `:${line}` : ""}: ${kind}${hash ? ` (SHA-256: ${hash})` : ""}\n`);
  };
  try {
    const root = git(["rev-parse", "--show-toplevel"]);
    if (root === null) report("Git index", "unreadable");
    else check(root.toString("utf8").replace(/\r?\n$/, ""), mode, report);
  } catch {
    report("Git index", "unreadable");
  }
  if (ci) for (const kind of KINDS) process.stdout.write(`${kind}: ${counts[kind]}\n`);
  if (KINDS.some((kind) => counts[kind])) process.exitCode = 1;
}
