// scripts/check-private.ts's sandbox, with tests/private/probe.ts in place of its worker, and the
// launcher when Bubblewrap fails. Needs Linux, Bubblewrap and python3; `pnpm test:private` runs it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { createServer, connect } from "node:net";
import type { AddressInfo, ListenOptions, NetConnectOpts, Server } from "node:net";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { checkPrivate, runWorker, SLOTS_DIR } from "../../scripts/check-private.ts";
import { EXPECTED } from "../check-private-counts.ts";
import type { ProbeReport } from "./probe.ts";

const REPO = resolve(import.meta.dirname, "../..");
const dirs: string[] = [];
const servers: Server[] = [];
type TcpServer = Omit<Server, "address"> & { address(): AddressInfo };
after(async () => {
  for (const server of servers) server.close();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function privateDir(files: Record<string, string | Buffer>) {
  const dir = await mkdtemp("/tmp/check-private-");
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  return dir;
}

/** A server that accepts and closes connections, listening at `options`. */
function listen(options: { host: string; port: number }): Promise<TcpServer>;
function listen(options: ListenOptions): Promise<Server>;
async function listen(options: ListenOptions) {
  const server = createServer((socket) => socket.destroy());
  servers.push(server);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(options, resolve));
  return server;
}

const reach = (options: NetConnectOpts) =>
  new Promise((resolve) => {
    const socket = connect(options);
    socket.on("connect", () => {
      socket.destroy();
      resolve("ok");
    });
    socket.on("error", (error: NodeJS.ErrnoException) => resolve(error.code));
  });

test("the worker reaches no host socket, sees only what it needs, and writes nothing", async () => {
  const statement = "made-up statement";
  const password = "made-up password";
  const dir = await privateDir({ "s.pdf": statement, "s.txt": password });
  const loopback = (await listen({ host: "127.0.0.1", port: 0 })).address().port;
  const everywhere = (await listen({ host: "0.0.0.0", port: 0 })).address().port;
  const external = Object.values(networkInterfaces()).flat().find((a) => a!.family === "IPv4" && !a!.internal)?.address;
  const tcp = [
    { host: "127.0.0.1", port: loopback },
    { host: "127.0.0.1", port: everywhere },
    ...(external ? [{ host: external, port: everywhere }] : []),
  ];
  // Linux pathname sockets have a short path limit. Bind relative to the checkout.
  const checkoutSocket = `src/cas/check-${randomUUID().slice(0, 8)}.sock`;
  const sockets = [`/tmp/check-private-${randomUUID()}.sock`, join(dir, "private.sock"), `\0check-private-${randomUUID()}`, checkoutSocket];
  for (const path of sockets) await listen({ path });
  // Reachable outside the sandbox.
  for (const target of [...tcp, ...sockets.map((path) => ({ path }))]) assert.equal(await reach(target), "ok", JSON.stringify(target));

  const hidden = [dir, join(dir, "s.pdf"), sockets[0], sockets[1], join(REPO, checkoutSocket), "/run", "/sys", "/var", "/root", process.env.XDG_RUNTIME_DIR].filter(Boolean);
  const writes = [
    `${SLOTS_DIR}/S1.pdf`,
    `${SLOTS_DIR}/S1.password`,
    `${SLOTS_DIR}/new`,
    join(REPO, "package.json"),
    join(REPO, "src", "new"),
    join(REPO, "node_modules", "new"),
    "/new",
  ];
  const namespaces = ["user", "net", "mnt", "ipc", "pid"].map((name) => `/proc/self/ns/${name}`);
  const run = await runWorker({
    worker: "tests/private/probe.ts",
    files: [{ slot: "S1", pdf: join(dir, "s.pdf"), password: join(dir, "s.txt") }],
    job: {
      tcp,
      sockets,
      paths: hidden,
      read: [`${SLOTS_DIR}/S1.pdf`, `${SLOTS_DIR}/S1.password`],
      write: writes,
      namespaces,
    },
  });
  assert.equal(run.outcome, "ok");
  const report: ProbeReport = JSON.parse(run.stdout);
  assert.equal(report.tcp.length, tcp.length);
  assert.equal(report.sockets.length, sockets.length);
  for (const [i, result] of report.tcp.entries()) assert.ok(typeof result === "string" && result !== "ok", JSON.stringify(tcp[i]));
  for (const [i, result] of report.sockets.entries()) assert.ok(typeof result === "string" && result !== "ok", JSON.stringify(sockets[i]));
  assert.deepEqual(report.paths, hidden.map(() => false), JSON.stringify(hidden));
  // The sandbox root and the host file binds are read-only.
  assert.deepEqual(report.read, [statement, password]);
  assert.deepEqual(report.write, writes.map(() => "EROFS"));
  assert.equal(await readFile(join(dir, "s.pdf"), "utf8"), statement);
  assert.equal(await readFile(join(dir, "s.txt"), "utf8"), password);
  for (const name of ["tmp", "run", "sys", "var", "root"]) {
    if (!REPO.startsWith(`/${name}/`) && !process.execPath.startsWith(`/${name}/`)) assert.ok(!report.root.includes(name), name);
  }
  assert.ok(report.root.includes("slots"));
  // Bubblewrap keeps only PWD.
  assert.ok(report.env.every((name) => name === "PWD"), JSON.stringify(report.env));
  assert.ok(report.interfaces.every((name) => name === "lo"), JSON.stringify(report.interfaces));
  assert.equal(report.namespaces.length, namespaces.length);
  for (const [i, path] of namespaces.entries()) {
    assert.match(report.namespaces[i], /^\w+:\[\d+\]$/);
    assert.notEqual(report.namespaces[i], await readlink(path), path);
  }
  // --new-session: Bubblewrap's init in the sandbox leads a session of its own, without a terminal.
  assert.ok(report.session > 0 && report.session <= report.pid, String(report.session));
  assert.equal(report.terminal, 0);
  assert.deepEqual([report.core, report.capabilities], [true, true]);
});

/** Runs `action` while counting opens and reads of `files`, by any process. */
async function watchOpens<T>(files: string[], action: () => Promise<T>): Promise<{ result: T; opens: number[] }> {
  const watcher = spawn("python3", ["-I", "tests/private/watch_opens.py", ...files], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: watcher.stdout })[Symbol.asyncIterator]();
  let result: T;
  try {
    assert.equal((await lines.next()).value, "ready");
    result = await action();
  } finally {
    watcher.stdin.end();
  }
  return { result, opens: JSON.parse((await lines.next()).value!) };
}

test("stops without opening a statement or password when Bubblewrap fails", async () => {
  const dir = await privateDir({
    "a.pdf": await readFile("tests/fixtures/made-up-cas.pdf"),
    "password.txt": "ABCDE1234F",
    "check-private.json": JSON.stringify([{ slot: "S1", pdf: "a.pdf", passwordFile: "password.txt" }]),
  });
  const files = [join(dir, "a.pdf"), join(dir, "password.txt")];
  const options = { argv: ["--update-baseline"], env: { CAS_PRIVATE_DIR: dir } };
  const noBaseline = await watchOpens(files, () => checkPrivate({ ...options, argv: [] }));
  assert.deepEqual(noBaseline, { result: { status: 1, stdout: [], stderr: ["error: BaselineMissing"] }, opens: [0, 0] });
  for (const bwrap of ["/usr/bin/false", join(dir, "missing")]) {
    const failed = await watchOpens(files, () => checkPrivate({ ...options, bwrap }));
    assert.deepEqual(failed, { result: { status: 1, stdout: [], stderr: ["error: IsolationFailed"] }, opens: [0, 0] }, bwrap);
  }
  // The watcher sees the sandbox open them.
  const ran = await watchOpens(files, () => checkPrivate(options));
  assert.deepEqual(ran.result, { status: 0, stdout: ["S1 pass"], stderr: [] });
  assert.deepEqual(ran.opens.map((count) => count > 0), [true, true]);
});

test("opens no statements if a later mount is not the file the launcher checked", async () => {
  const dir = await privateDir({ "a.pdf": await readFile("tests/fixtures/made-up-cas-no-password.pdf") });
  const path = join(dir, "a.pdf");
  const { dev, ino } = await stat(path, { bigint: true });
  const watched = await watchOpens([path], () => runWorker({
    files: ["S1", "S2"].map((slot) => ({ slot, pdf: path, password: null })),
    job: { slots: [
      { slot: "S1", pdf: { dev: String(dev), ino: String(ino) }, password: null },
      { slot: "S2", pdf: { dev: String(dev), ino: String(ino + 1n) }, password: null },
    ] },
  }));
  assert.deepEqual(watched, { result: { outcome: "failed" }, opens: [0] });
});

test("keeps a baseline in its original directory if its pathname is replaced", async () => {
  const root = await privateDir({});
  const dir = join(root, "private");
  const baseline = "check-private-baseline.json";
  await mkdir(dir);
  await mkdir(join(root, "elsewhere"));
  await writeFile(join(dir, "a.pdf"), "made-up statement");
  await writeFile(join(dir, "check-private.json"), JSON.stringify([{ slot: "S1", pdf: "a.pdf", passwordFile: null }]));
  await writeFile(join(dir, baseline), "old baseline");
  const bwrap = join(root, "simulate-worker");
  const result = JSON.stringify({ results: [{ slot: "S1", counts: EXPECTED["made-up-cas"] }] });
  await writeFile(bwrap, String.raw`#!/bin/sh
set -eu
root=$(dirname "$0")
mv "$root/private" "$root/original"
ln -s "$root/elsewhere" "$root/private"
printf '%s\n' '{"child-pid":1}' >&4
printf '%s\n' '${result}'
`, { mode: 0o700 });
  assert.deepEqual(await checkPrivate({ argv: ["--update-baseline"], env: { CAS_PRIVATE_DIR: dir }, bwrap }), {
    status: 1, stdout: ["S1 pass"], stderr: ["error: BaselineWriteFailed"],
  });
  assert.equal(await readFile(join(root, "original", baseline), "utf8"), "old baseline");
  await assert.rejects(readFile(join(root, "elsewhere", baseline)), { code: "ENOENT" });
});
