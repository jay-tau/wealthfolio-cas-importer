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
const PAN = /(?=([A-Za-z]{5}[0-9]{4}[A-Za-z]))/g;
// ponytail: ignore whole hash-sized hex runs in contents, not paths; fixture pins and licenses contain them.
const HASH = /[0-9a-f]{10,}/gi;
const PDF = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]);
const KINDS = ["PDF", "PAN", "symlink", "unreadable"];

function git(args, cwd) {
  const result = spawnSync("git", args, {
    cwd,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
    // ponytail: blobs over 64 MiB fail closed; stream Git output if larger tracked files are needed.
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.error || result.status !== 0 ? null : result.stdout;
}

function records(data) {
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

function index(data) {
  const lines = records(data);
  if (!lines) return null;
  const files = new Map();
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

function utf32(data, little, offset) {
  const view = Buffer.alloc(Math.max(0, Math.floor((data.length - offset) / 4)));
  const runs = [];
  let start = -1;
  for (let i = 0; i < view.length; i++) {
    const at = offset + i * 4;
    const code = little ? data.readUInt32LE(at) : data.readUInt32BE(at);
    const valid = code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    if (valid) {
      if (start < 0) start = i;
      // Only ASCII PANs and line breaks matter; other code points are separators.
      view[i] = code < 0x80 ? code : 0x20;
    } else {
      view[i] = 0xff;
      if (start >= 0) {
        runs.push([start, i]);
        start = -1;
      }
    }
  }
  if (start >= 0) runs.push([start, view.length]);
  return { text: view.toString("latin1"), runs };
}

function runLength(runs, index) {
  let low = 0, high = runs.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const [start, end] = runs[mid];
    if (index < start) high = mid;
    else if (index >= end) low = mid + 1;
    else return end - start;
  }
  return 0;
}

function* text(data) {
  yield { text: data.toString("latin1"), width: 1 };
  if (!data.includes(0)) return;
  const even = data.length - data.length % 2;
  const bytes = data.subarray(0, even);
  yield { text: bytes.toString("utf16le"), width: 2, little: true };
  yield { text: Buffer.from(bytes).swap16().toString("utf16le"), width: 2, little: false };
  for (let offset = 0; offset < 4; offset++) {
    yield { ...utf32(data, true, offset), width: 4, offset, little: true };
    yield { ...utf32(data, false, offset), width: 4, offset, little: false };
  }
}

function better(a, b) {
  return !b || a.score > b.score || a.score === b.score && (a.hexLength > b.hexLength || a.hexLength === b.hexLength && (a.adjacent && !b.adjacent || a.adjacent === b.adjacent && a.offset < b.offset));
}

function safePath(path) {
  let redacted = "", end = 0;
  for (const match of path.matchAll(PAN)) {
    if (match.index >= end) {
      redacted += path.slice(end, match.index) + "[PAN]";
    }
    end = Math.max(end, match.index + match[1].length);
  }
  return (redacted + path.slice(end)).replace(/[\x00-\x1f\x7f-\x9f]/g, (char) =>
    `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

function check(root, mode, report) {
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
    const matches = new Map();
    for (const view of text(data)) {
      const lines = view.text.split("\n");
      let base = 0;
      for (const [i, line] of lines.entries()) {
        let hashes, hash;
        for (const match of line.matchAll(PAN)) {
          if (!hashes) {
            hashes = line.matchAll(HASH);
            hash = hashes.next().value;
          }
          while (hash && hash.index + hash[0].length <= match.index) hash = hashes.next().value;
          const contained = Boolean(hash && hash.index <= match.index && match.index + match[1].length <= hash.index + hash[0].length);
          const hexLength = contained ? hash[0].length : 0;
          const adjacent = contained && (/[A-Za-z0-9]/.test(line[hash.index - 1] || "") || /[A-Za-z0-9]/.test(line[hash.index + hash[0].length] || ""));
          const left = !contained || hash.index > 0 || i > 0 || view.width !== 4 || !/[A-Za-z0-9]/.test(data.subarray(0, view.offset).toString("latin1"));
          const end = view.width === 4 ? view.offset + (base + line.length) * 4 : data.length;
          const right = !contained || hash.index + hash[0].length < line.length || i < lines.length - 1 || view.width !== 4 || end === data.length;
          const bounded = left && right;
          const inHash = contained && [40, 64, 128].includes(hexLength) && !adjacent && bounded;
          const value = match[1].toUpperCase();
          if (MADE_UP_PANS.has(value)) continue;
          const index = base + match.index;
          if (view.width !== 4) {
            if (!inHash) report(path, "PAN", i + 1);
            continue;
          }
          const start = view.offset + index * 4 + (view.little ? 0 : 3);
          const key = `${start}:${value}`;
          const score = runLength(view.runs, index);
          // Prefer complete offset-0 views unless a longer hex or adjacent run disproves their exemption.
          const candidate = { start, value, line: i + 1, inHash, bounded, score, hexLength, adjacent, offset: view.offset, aligned: view.offset === 0 && bounded };
          const previous = matches.get(key);
          if (!previous) matches.set(key, { best: candidate, finding: bounded && !inHash ? candidate : null, aligned: candidate.aligned ? candidate : null, hash: inHash });
          else {
            if (better(candidate, previous.best)) previous.best = candidate;
            if (bounded && !inHash && better(candidate, previous.finding)) previous.finding = candidate;
            if (candidate.aligned && better(candidate, previous.aligned)) previous.aligned = candidate;
            previous.hash ||= inHash;
          }
        }
        base += line.length + 1;
      }
    }
    const reports = [];
    for (const match of matches.values()) {
      const override = match.aligned?.inHash && match.finding && (match.finding.adjacent && match.finding.score >= match.aligned.score || match.finding.hexLength > match.aligned.hexLength && match.finding.score > match.aligned.score);
      const chosen = match.aligned?.inHash && !override ? match.aligned : match.finding || match.aligned || (!match.hash ? match.best : null);
      if (chosen && !chosen.inHash) reports.push(chosen);
    }
    for (const match of reports.sort((a, b) => a.line - b.line || a.start - b.start)) report(path, "PAN", match.line);
  }
}

const args = process.argv.slice(2);
let mode = "staged";
let ci = ["1", "true"].includes((process.env.CI || "").toLowerCase()) || process.env.GITHUB_ACTIONS === "true";
for (const arg of args) {
  if (arg === "--all" || arg === "--tracked") mode = "all";
  else if (arg === "--staged") mode = "staged";
  else if (arg === "--ci") ci = true;
  else {
    process.stderr.write("Usage: node scripts/check-private-files.mjs [--staged|--all] [--ci]\n");
    process.exitCode = 2;
  }
}
if (process.exitCode !== 2) {
  const counts = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
  const report = (path, kind, line, hash) => {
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
