import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";

// Run the whole downloader with an in-memory filesystem and PyPI, without network or files.
const source = stripTypeScriptTypes(await readFile("scripts/fetch-runtime.ts", "utf8"))
  .replace(/^import .+;\n/gm, "")
  .replaceAll("import.meta.url", JSON.stringify(import.meta.url));
const platform = "pyemscripten_2026_0_wasm32";
const pure = "demo-1.0-py3-none-any.whl";
const native = `demo-1.0-py3-none-${platform}.whl`;
const digest = (file: string) => createHash("sha256").update(file).digest("hex");
const urls = [pure, native].map((filename) => ({
  filename, url: `https://files.test/${filename}`, digests: { sha256: digest(filename) },
}));
// A Pyodide-built wheel, which Pyodide's CDN serves and its pyodide-lock.json lists.
const locked = "lockdemo-1.0-py3-none-any.whl";
const cdn = "https://cdn.jsdelivr.net/pyodide/v314.0.7/full/";

function fixture() {
  const files = new Map<string, string | Buffer>([
    ["runtime.json", JSON.stringify({ pyodidePackages: [] })],
    ["runtime-requirements.txt", `demo==1.0 \\\n    --hash=sha256:${digest(pure)} \\\n    --hash=sha256:${digest(native)}\n`],
    ["/pyodide/package.json", JSON.stringify({ version: "314.0.7" })],
    ["/pyodide/pyodide-lock.json", JSON.stringify({
      info: { python: "3.14.2", abi_version: "2026_0", arch: "wasm32", platform: "emscripten_5_0_3" },
      packages: { lockdemo: { file_name: locked, sha256: digest(locked) } },
    })],
    ...["pyodide.mjs", "pyodide.asm.mjs", "python_stdlib.zip", "pyodide.asm.wasm"]
      .map((name): [string, Buffer] => [`/pyodide/${name}`, Buffer.from(name)]),
  ]);
  return files;
}

// Each wheel's bytes are its file name, unless `served` maps its URL to others.
async function run(files: Map<string, string | Buffer>, online = true, release = urls, served = new Map<string, string>()): Promise<string[]> {
  const network = new Map<string, string>([...release.map(({ url, filename }): [string, string] => [url, filename]), [cdn + locked, locked], ...served]);
  await vm.runInNewContext(`(async () => { ${source} })()`, {
    Buffer, createHash, dirname, join,
    console: { log() {} },
    createRequire: () => ({ resolve: () => "/pyodide/package.json" }),
    existsSync: (path: string) => files.has(path),
    mkdir: async () => {},
    rm: async (path: string) => {
      for (const name of files.keys()) if (name.startsWith(`${path}/`)) files.delete(name);
    },
    readFile: async (path: string, encoding?: BufferEncoding) => {
      assert.ok(files.has(path), `missing fixture file: ${path}`);
      const bytes = Buffer.from(files.get(path)!);
      return encoding ? bytes.toString(encoding) : bytes;
    },
    writeFile: async (path: string, bytes: string | Buffer) => files.set(path, bytes),
    fetch: async (url: string) => {
      assert.ok(online, `unexpected offline request: ${url}`);
      if (url === "https://pypi.org/pypi/demo/1.0/json") return { ok: true, json: async () => ({ urls: release }) };
      assert.ok(network.has(url), `unexpected request: ${url}`);
      return { ok: true, arrayBuffer: async () => Buffer.from(network.get(url)!) };
    },
  });
  return JSON.parse(String(files.get("assets/runtime/files.json"))).wheels;
}

// A fixture whose runtime.json names Pyodide's lockdemo package.
function withLocked() {
  const files = fixture();
  files.set("runtime.json", JSON.stringify({ pyodidePackages: ["lockdemo"] }));
  return files;
}

test("runtime downloads runtime.json's Pyodide packages by pyodide-lock.json, and rejects one it lacks", async () => {
  const files = withLocked();
  assert.deepEqual(await run(files), [locked, native]);
  assert.deepEqual(await run(files, false), [locked, native]);
  assert.deepEqual(files.get(`assets/runtime/${locked}`), Buffer.from(locked));

  files.set("runtime.json", JSON.stringify({ pyodidePackages: ["missing"] }));
  await assert.rejects(run(files), /missing is not in Pyodide 314\.0\.7's pyodide-lock\.json/);
});

test("runtime rejects a downloaded PyPI or Pyodide wheel whose bytes don't match, and keeps none of it", async () => {
  for (const [url, file] of [[urls[1].url, native], [cdn + locked, locked]]) {
    const files = withLocked();
    await assert.rejects(run(files, true, urls, new Map([[url, "made-up bytes"]])), {
      message: `${file}: SHA-256 ${digest("made-up bytes")}, expected ${digest(file)}`,
    });
    for (const dir of [".cache/runtime", "assets/runtime"]) assert.ok(!files.has(`${dir}/${file}`), `${dir}/${file}`);
  }
});

test("runtime downloads a cached wheel again when its bytes don't match", async () => {
  const files = withLocked();
  for (const file of [locked, native]) files.set(`.cache/runtime/${file}`, Buffer.from("made-up bytes"));
  assert.deepEqual(await run(files), [locked, native]);
  for (const file of [locked, native]) {
    for (const dir of [".cache/runtime", "assets/runtime"]) {
      assert.deepEqual(files.get(`${dir}/${file}`), Buffer.from(file), `${dir}/${file}`);
    }
  }
});

test("runtime selects the same pinned wheel with an empty, partial or full cache and offline", async () => {
  for (const cached of [[], [pure], [pure, native]]) {
    const files = fixture();
    for (const file of cached) files.set(`.cache/runtime/${file}`, Buffer.from(file));
    assert.deepEqual(await run(files), [native]);
    assert.deepEqual(await run(files, false), [native]);
  }
});

test("runtime rejects an unpinned wheel and a release without a matching ABI", async () => {
  const wrongHash = [{ ...urls[1], digests: { sha256: "0".repeat(64) } }];
  await assert.rejects(run(fixture(), true, wrongHash), /isn't pinned/);
  const wrongAbi = [{ ...urls[1], filename: native.replace("2026_0", "2025_0") }];
  await assert.rejects(run(fixture(), true, wrongAbi), /has no wheel Pyodide/);
});

test("runtime refreshes metadata when hashes change without a version change", async () => {
  const files = fixture();
  await run(files);
  files.set("runtime-requirements.txt", `demo==1.0 --hash=sha256:${digest(pure)}\n`);
  await assert.rejects(run(files), /isn't pinned/);
});

test("runtime reads the same pins from runtime-requirements.txt with LF and CRLF line endings", async () => {
  const lf = `# A comment\ndemo==1.0 \\\n    --hash=sha256:${digest(pure)} \\\n    --hash=sha256:${digest(native)}\n`;
  const results = [];
  for (const text of [lf, lf.replaceAll("\n", "\r\n")]) {
    const files = fixture();
    files.set("runtime-requirements.txt", text);
    const wheels = await run(files);
    // The cached metadata's name has a hash of the pinned hashes.
    results.push({ wheels, files: [...files.keys()].sort() });
  }
  assert.deepEqual(results[0].wheels, [native]);
  assert.deepEqual(results[1], results[0]);
});

test("runtime accepts compatible Python and Pyodide tags, and rejects incompatible pairs", async () => {
  for (const [tag, compatible] of [
    ["py313-none-any", true],
    [`cp313-abi3-${platform}`, true],
    ["py3-none-pyodide_2026_0_wasm32", true],
    ["cp314-cp314-emscripten_5_0_3_wasm32", true],
    ["py315-none-any", false],
    [`cp313-cp314-${platform}`, false],
    ["cp314-abi3-any", false],
    ["py3-none-pyodide_2025_0_wasm32", false],
  ] satisfies [string, boolean][]) {
    const filename = `demo-1.0-${tag}.whl`;
    const wheel = { filename, url: `https://files.test/${filename}`, digests: { sha256: digest(filename) } };
    const files = fixture();
    files.set("runtime-requirements.txt", `demo==1.0 --hash=sha256:${digest(filename)}\n`);
    if (compatible) assert.deepEqual(await run(files, true, [wheel]), [filename]);
    else await assert.rejects(run(files, true, [wheel]), /has no wheel Pyodide/, tag);
  }
});
