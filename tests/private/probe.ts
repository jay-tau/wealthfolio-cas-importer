// Runs in scripts/check-private.ts's sandbox in place of its worker, and reports what it can reach:
// the host's TCP listeners and Unix sockets named in the job, the paths it names, the mounted
// files, and the process's environment, limits and namespaces. Writes one line of JSON.
import { appendFileSync, existsSync, readFileSync, readlinkSync, readdirSync } from "node:fs";
import { connect } from "node:net";
import type { NetConnectOpts } from "node:net";
import { networkInterfaces } from "node:os";

type Job = { tcp: NetConnectOpts[]; sockets: string[]; paths: string[]; read: string[]; write: string[]; namespaces: string[] };
export type ProbeReport = {
  tcp: string[]; sockets: string[]; paths: boolean[]; read: string[]; write: string[]; env: string[];
  interfaces: string[]; namespaces: string[]; root: string[]; pid: number; session: number; terminal: number;
  core: boolean; capabilities: boolean;
};

const job: Job = JSON.parse(readFileSync(0, "utf8"));
const outcome = (run: () => void) => {
  try {
    run();
    return "ok";
  } catch (error) {
    // The writes deliberately target read-only paths; Node reports errno codes.
    return (error as NodeJS.ErrnoException).code ?? "error";
  }
};
const reach = (options: NetConnectOpts) =>
  new Promise<string>((resolve) => {
    const socket = connect(options);
    socket.setTimeout(5000);
    socket.on("connect", () => {
      socket.destroy();
      resolve("ok");
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve("timeout");
    });
    socket.on("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
  });
const status = readFileSync("/proc/self/status", "utf8");
const stat = readFileSync("/proc/self/stat", "utf8").split(") ")[1].split(" ");
const report: ProbeReport = {
  tcp: await Promise.all(job.tcp.map((target) => reach(target))),
  sockets: await Promise.all(job.sockets.map((path) => reach({ path }))),
  paths: job.paths.map(existsSync),
  read: job.read.map((path) => readFileSync(path, "utf8")),
  write: job.write.map((path) => outcome(() => appendFileSync(path, "x"))),
  env: Object.keys(process.env),
  interfaces: Object.keys(networkInterfaces()),
  namespaces: job.namespaces.map((path) => readlinkSync(path)),
  root: readdirSync("/").sort(),
  pid: process.pid,
  // The session's ID in the sandbox's PID namespace: 0 for a session that began outside it.
  session: Number(stat[3]),
  terminal: Number(stat[4]),
  core: /^Max core file size\s+0\s+0\s/m.test(readFileSync("/proc/self/limits", "utf8")),
  capabilities: /^CapEff:\s*0+$/m.test(status),
};
process.stdout.write(`${JSON.stringify(report)}\n`);
