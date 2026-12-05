// scripts/check-private.mjs's sandbox, with tests/private/probe.mjs in place of its worker, and the
// launcher when Bubblewrap fails. Needs Linux, Bubblewrap and python3; `pnpm test:private` runs it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { checkPrivate, runWorker, SLOTS_DIR } from "../../scripts/check-private.mjs";

const REPO = resolve(import.meta.dirname, "../..");
const dirs = [];
const servers = [];
after(async () => {
  for (const server of servers) server.close();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function privateDir(files) {
  const dir = await mkdtemp(join(tmpdir(), "check-private-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  return dir;
}

/** A server that accepts and closes connections, listening at `options`. */
async function listen(options) {
  const server = createServer((socket) => socket.destroy());
  servers.push(server);
  await new Promise((resolve, reject) => server.once("error", reject).listen(options, resolve));
  return server;
}

const reach = (options) =>
  new Promise((resolve) => {
    const socket = connect(options);
    socket.on("connect", () => {
      socket.destroy();
      resolve("ok");
    });
    socket.on("error", (error) => resolve(error.code));
  });

test("the worker reaches no host socket, sees only what it needs, and writes nothing", async () => {
  const statement = "made-up statement";
  const password = "made-up password";
  const dir = await privateDir({ "s.pdf": statement, "s.txt": password });
  const loopback = (await listen({ host: "127.0.0.1", port: 0 })).address().port;
  const everywhere = (await listen({ host: "0.0.0.0", port: 0 })).address().port;
  const external = Object.values(networkInterfaces()).flat().find((a) => a.family === "IPv4" && !a.internal)?.address;
  const tcp = [
    { host: "127.0.0.1", port: loopback },
    { host: "127.0.0.1", port: everywhere },
    ...(external ? [{ host: external, port: everywhere }] : []),
  ];
  const sockets = [join(tmpdir(), `check-private-${randomUUID()}.sock`), join(dir, "private.sock"), `\0check-private-${randomUUID()}`];
  for (const path of sockets) await listen({ path });
  // Reachable outside the sandbox.
  for (const target of [...tcp, ...sockets.map((path) => ({ path }))]) assert.equal(await reach(target), "ok", JSON.stringify(target));

  const hidden = [dir, join(dir, "s.pdf"), sockets[0], sockets[1], "/run", "/sys", "/var", "/root", process.env.XDG_RUNTIME_DIR].filter(Boolean);
  const run = await runWorker({
    worker: "tests/private/probe.mjs",
    files: [{ slot: "S1", pdf: join(dir, "s.pdf"), password: join(dir, "s.txt") }],
    job: {
      tcp,
      sockets,
      paths: hidden,
      read: [`${SLOTS_DIR}/S1.pdf`, `${SLOTS_DIR}/S1.password`],
      write: [
        `${SLOTS_DIR}/S1.pdf`,
        `${SLOTS_DIR}/S1.password`,
        `${SLOTS_DIR}/new`,
        join(REPO, "package.json"),
        join(REPO, "src", "new"),
        join(REPO, "node_modules", "new"),
        "/new",
      ],
    },
  });
  assert.equal(run.outcome, "ok");
  const report = JSON.parse(run.stdout);
  for (const [i, result] of report.tcp.entries()) assert.notEqual(result, "ok", JSON.stringify(tcp[i]));
  for (const [i, result] of report.sockets.entries()) assert.notEqual(result, "ok", JSON.stringify(sockets[i]));
  assert.deepEqual(report.paths, hidden.map(() => false), JSON.stringify(hidden));
  // The host's files are readable, and no write gets through: the root and every mount are read-only.
  assert.deepEqual(report.read, [statement, password]);
  assert.deepEqual(report.write, report.write.map(() => "EROFS"));
  assert.equal(await readFile(join(dir, "s.pdf"), "utf8"), statement);
  assert.equal(await readFile(join(dir, "s.txt"), "utf8"), password);
  for (const name of ["tmp", "run", "sys", "var", "root"]) {
    if (!REPO.startsWith(`/${name}/`) && !process.execPath.startsWith(`/${name}/`)) assert.ok(!report.root.includes(name), name);
  }
  assert.ok(report.root.includes("slots"));
  // Bubblewrap keeps only PWD.
  assert.ok(report.env.every((name) => name === "PWD"), JSON.stringify(report.env));
  assert.ok(report.interfaces.every((name) => name === "lo"), JSON.stringify(report.interfaces));
  assert.ok(report.pid < 10, String(report.pid));
  // --new-session: Bubblewrap's init in the sandbox leads a session of its own, without a terminal.
  assert.ok(report.session > 0 && report.session <= report.pid, String(report.session));
  assert.equal(report.terminal, 0);
  assert.deepEqual([report.core, report.capabilities], [true, true]);
});

/** Runs `action` while counting opens and reads of `files`, by any process. */
async function watchOpens(files, action) {
  const watcher = spawn("python3", ["-I", "tests/private/watch_opens.py", ...files], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: watcher.stdout })[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, "ready");
  const result = await action();
  watcher.stdin.end();
  return { result, opens: Number((await lines.next()).value) };
}

test("stops without opening a statement or password when Bubblewrap fails", async () => {
  const dir = await privateDir({
    "a.pdf": await readFile("tests/fixtures/made-up-cas.pdf"),
    "password.txt": "ABCDE1234F",
    "check-private.json": JSON.stringify([{ slot: "S1", pdf: "a.pdf", passwordFile: "password.txt" }]),
  });
  const files = [join(dir, "a.pdf"), join(dir, "password.txt")];
  const options = { argv: ["--update-baseline"], env: { CAS_PRIVATE_DIR: dir } };
  for (const bwrap of ["/usr/bin/false", join(dir, "missing")]) {
    const failed = await watchOpens(files, () => checkPrivate({ ...options, bwrap }));
    assert.deepEqual(failed, { result: { status: 1, stdout: [], stderr: ["error: IsolationFailed"] }, opens: 0 }, bwrap);
  }
  // The watcher sees the sandbox open them.
  const ran = await watchOpens(files, () => checkPrivate(options));
  assert.deepEqual(ran.result, { status: 0, stdout: ["S1 pass", "baseline updated"], stderr: [] });
  assert.ok(ran.opens > 0);
});
