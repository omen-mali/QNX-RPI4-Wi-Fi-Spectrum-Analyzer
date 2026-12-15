import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { Pi } from "./pi.ts";

type Result = { status: number | null; stdout: string; stderr: string };

const KEY_TIMEOUT_MS = 15_000;
const LOGIN_TIMEOUT_MS = 60_000; // the Pi's sshd drops a prompt left waiting
const KILL_GRACE_MS = 2000;
const MAX_OUTPUT = 1 << 20; // of each stream

const LOGIN = "The Pi wants a login. Answer in the terminal where npm start runs, then press Start again.";
const NO_TTY =
  "The Pi wants a login, and npm start has no terminal to ask in. " +
  "Add this Mac's SSH key to the Pi with ssh-copy-id, then press Start again.";
const OTHER = "ssh failed. The terminal where npm start runs has the details.";
// ssh's text names the Pi, so the page gets one of these instead. First match wins.
const PROBLEMS: [string[], string][] = [
  [
    ["REMOTE HOST IDENTIFICATION HAS CHANGED"],
    "The Pi's SSH host key changed. Make sure it's your Pi, then remove the old key with ssh-keygen -R.",
  ],
  [["Host key verification failed", "Permission denied"], LOGIN],
  [["Could not resolve hostname"], "The Pi's name doesn't resolve here. Set WSA_PI to user@ip-address in ui.env."],
  [
    ["timed out", "refused", "No route", "Host is down"],
    "The Pi doesn't answer on SSH. Check that it's on and on this network.",
  ],
];

/** The same connection sharing as the analyzer's deploy.sh. */
export function sshArgs(pi: Pi, command: string | null, batch: boolean): string[] {
  // Read back literally inside ssh's quotes.
  const home = homedir().replace(/[\\"]/g, "\\$&").replace(/%/g, "%%");
  const options = [
    "ControlMaster=auto",
    `ControlPath="${home}/.ssh/cm-%C"`,
    "ControlPersist=30m",
    "ConnectTimeout=5",
    // A connection whose network went away ends in about 20 s, not minutes.
    "ServerAliveInterval=5",
    "ServerAliveCountMax=3",
    `BatchMode=${batch ? "yes" : "no"}`, // whatever ~/.ssh/config says
  ];
  return [...options.flatMap((o) => ["-o", o]), "--", pi.target, ...(command === null ? [] : [command])];
}

// Up to MAX_OUTPUT bytes, decoded at the end so only the cut can split a character.
function capture() {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    add(d: Buffer) {
      if (size >= MAX_OUTPUT) return; // even an empty piece would hold the whole chunk
      const part = d.subarray(0, MAX_OUTPUT - size);
      chunks.push(part);
      size += part.length;
    },
    text: () => Buffer.concat(chunks).toString("utf8"),
  };
}

function ssh(args: string[], timeoutMs: number, interactive = false, signal?: AbortSignal): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn("ssh", args, { stdio: interactive ? "inherit" : ["ignore", "pipe", "pipe"] });
    const stdout = capture();
    const stderr = capture();
    let failure = "";
    let exited = false;
    let late = false;
    let kill: NodeJS.Timeout | undefined;
    child.stdout?.on("data", stdout.add);
    child.stderr?.on("data", stderr.add);
    // A helper ssh started (a ProxyCommand) can hold the pipes after ssh ends,
    // so past the limit the answer doesn't wait for them.
    const finish = (status: number | null) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cut);
      clearTimeout(kill);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ status, stdout: stdout.text(), stderr: stderr.text() + failure });
    };
    const cut = () => {
      if (late) return;
      late = true;
      if (exited) return finish(child.exitCode);
      // SIGTERM lets ssh put back a terminal it changed for a password prompt.
      child.kill("SIGTERM");
      kill = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => {
      // An interactive ssh has the terminal and was only waiting for an answer.
      if (!exited && !interactive) failure = `ssh timed out after ${timeoutMs / 1000} s\n`;
      cut();
    }, timeoutMs);
    signal?.addEventListener("abort", cut, { once: true });
    child.on("exit", () => {
      exited = true;
      if (late) finish(null);
    });
    child.on("close", (status) => finish(status));
    child.on("error", (e) => {
      failure = `${e.message}\n`;
      finish(null);
    });
  });
}

/** Runs command on the Pi without asking for anything. status is null when ssh was killed or missing. */
export function run(pi: Pi, command: string, timeoutMs: number): Promise<Result> {
  return ssh(sshArgs(pi, command, true), timeoutMs);
}

export function sshProblem(stderr: string): string {
  return PROBLEMS.find(([said]) => said.some((s) => stderr.includes(s)))?.[1] ?? OTHER;
}

/** ssh's own text, for the terminal only, as it names the Pi. */
export function logSsh(stderr: string): void {
  for (const line of stderr.split("\n")) if (line !== "") process.stderr.write(`wsa-ui ssh: ${line}\n`);
}

/**
 * null once ssh gets in, else the sentence for the page. A login typed in the
 * terminal stays with the shared connection. Once signal aborts, it asks
 * nothing more, and a prompt it shows ends.
 */
export async function login(
  pi: Pi,
  { tty = process.stdin.isTTY === true, loginMs = LOGIN_TIMEOUT_MS, keyMs = KEY_TIMEOUT_MS, signal }:
    { tty?: boolean; loginMs?: number; keyMs?: number; signal?: AbortSignal } = {},
): Promise<string | null> {
  let key = await run(pi, "true", keyMs);
  logSsh(key.stderr);
  // A new connection gives up after ConnectTimeout, so this one is likely a
  // shared one whose network went away (deploy.sh's has no keepalive). stop
  // makes it take no more sessions, and leaves those it has alone.
  if (key.status === null && key.stderr.includes("timed out") && !signal?.aborted) {
    await ssh(["-O", "stop", ...sshArgs(pi, null, true)], keyMs);
    key = await run(pi, "true", keyMs);
    logSsh(key.stderr);
  }
  if (key.status === 0) return null;
  const problem = sshProblem(key.stderr);
  if (problem !== LOGIN) return problem;
  if (!tty) return NO_TTY;
  if (signal?.aborted) return LOGIN;
  process.stderr.write(`wsa-ui: the Pi wants a login. Answer ssh here within ${Math.round(loginMs / 1000)} s.\n`);
  const asked = await ssh(sshArgs(pi, "true", false), loginMs, true, signal);
  if (signal?.aborted) return LOGIN;
  // With the terminal ssh's, only a failure to start it is captured.
  logSsh(asked.stderr);
  if (asked.status === null) return asked.stderr === "" ? LOGIN : OTHER;
  // ssh's text went to the terminal, so a batch call says how it ended. Later
  // calls are batch ones too, which only the shared connection lets in.
  const again = await run(pi, "true", KEY_TIMEOUT_MS);
  logSsh(again.stderr);
  if (again.status === 0) return null;
  const after = sshProblem(again.stderr);
  if (asked.status !== 0 || after !== LOGIN) return after;
  process.stderr.write("wsa-ui: ssh took the login but kept no shared connection, so the UI can't use it.\n");
  return OTHER;
}

/** Where ssh connects, after ~/.ssh/config. null through a proxy, which only ssh can pass. */
export async function endpoint(pi: Pi, { log = true } = {}): Promise<{ host: string; port: number } | null> {
  const r = await ssh(["-G", ...sshArgs(pi, null, true)], KEY_TIMEOUT_MS);
  const host = /^hostname (\S+)$/m.exec(r.stdout)?.[1];
  const port = Number(/^port (\d+)$/m.exec(r.stdout)?.[1]);
  if (r.status !== 0 || host === undefined || !Number.isInteger(port)) {
    if (log) logSsh(r.stderr);
    throw new Error(sshProblem(r.stderr));
  }
  if (/^proxy(?:jump|command) (?!none$)/m.test(r.stdout)) return null;
  return { host, port };
}
