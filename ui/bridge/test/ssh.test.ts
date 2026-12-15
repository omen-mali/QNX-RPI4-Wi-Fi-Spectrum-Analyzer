import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Pi } from "../src/pi.ts";
import { endpoint, login, run, sshArgs, sshProblem } from "../src/ssh.ts";
import { fakeSsh } from "./fakeSsh.ts";

vi.mock("node:child_process", async (original) => {
  const m = await original<typeof import("node:child_process")>();
  return { ...m, spawn: vi.fn(m.spawn) };
});

const PI: Pi = { target: "me@192.0.2.1", iface: "bcm0", country: "" };
const OPTIONS = [
  "-o", "ControlMaster=auto",
  "-o", `ControlPath="${homedir()}/.ssh/cm-%C"`,
  "-o", "ControlPersist=30m",
  "-o", "ConnectTimeout=5",
  "-o", "ServerAliveInterval=5",
  "-o", "ServerAliveCountMax=3",
];

const PATH = process.env.PATH;
let fakes: ReturnType<typeof fakeSsh>[] = [];
afterEach(() => {
  process.env.PATH = PATH;
  for (const f of fakes) f.remove();
  fakes = [];
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  // Through Node's handle, which never signals a process that has already ended.
  for (const r of vi.mocked(spawn).mock.results) if (r.type === "return") (r.value as ChildProcess).kill("SIGKILL");
  vi.mocked(spawn).mockClear();
});

// A helper that holds ssh's output. endHelper kills it while it's known to run.
const HELPER = 'sleep 30 >&2 & echo $! > "${0%/*}/helper";';
const helperOf = (f: ReturnType<typeof fakeSsh>) => {
  const pid = readFileSync(join(f.dir, "helper"), "utf8").trim();
  return /^[1-9][0-9]*$/.test(pid) ? Number(pid) : null;
};
const endHelper = (f: ReturnType<typeof fakeSsh>) => {
  const pid = helperOf(f);
  if (pid !== null && alive(pid)) process.kill(pid);
};
const lastChild = () => vi.mocked(spawn).mock.results.at(-1)!.value as ChildProcess;
const launched = () => vi.mocked(spawn).mock.calls.map((c) => (c[1] as string[]).includes("BatchMode=yes"));
// Long enough for the fake to start on a loaded machine, and to set a trap.
const LIMIT = 1000;
const TRAP_LIMIT = 2000;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function useSsh(script: string, first = "") {
  const f = fakeSsh(script, first);
  fakes.push(f);
  process.env.PATH = f.path;
  return f;
}

describe("sshArgs", () => {
  test("puts the options first and -- before the target", () => {
    expect(sshArgs(PI, "true", false)).toEqual([...OPTIONS, "-o", "BatchMode=no", "--", PI.target, "true"]);
    expect(sshArgs(PI, null, false)).toEqual([...OPTIONS, "-o", "BatchMode=no", "--", PI.target]);
  });

  test("batch mode is always said, so ~/.ssh/config can't choose it", () => {
    expect(sshArgs(PI, "true", true)).toEqual([...OPTIONS, "-o", "BatchMode=yes", "--", PI.target, "true"]);
  });

  test("the shared socket is under $HOME, as deploy.sh's is, with a space, quotes, % or \\ in it", () => {
    const home = '/tmp/a "home" %h \\x';
    vi.stubEnv("HOME", home);
    // -G only prints the settings: nothing connects.
    const r = spawnSync("ssh", ["-G", "-F", "/dev/null", ...sshArgs(PI, null, true)], { encoding: "utf8" });
    const path = /^controlpath (.*)\/\.ssh\/cm-[0-9a-f]+$/m.exec(r.stdout)?.[1];
    expect([r.status, path]).toEqual([0, home]);
  });
});

describe("run", () => {
  test("runs the command in batch mode and returns what it printed", async () => {
    const f = useSsh("echo out; echo err >&2; exit 3");
    expect(await run(PI, "uname -a\necho hi", 5000)).toEqual({ status: 3, stdout: "out\n", stderr: "err\n" });
    expect(f.calls()).toEqual([sshArgs(PI, "uname -a\necho hi", true)]);
  });

  test("kills the child at the timeout", async () => {
    useSsh("exec sleep 30");
    const t0 = Date.now();
    expect((await run(PI, "x", LIMIT)).status).toBeNull();
    expect(Date.now() - t0).toBeLessThan(LIMIT + 2000);
    expect(alive(lastChild().pid!)).toBe(false);
  }, 10_000);

  test("asks ssh to end first, so it can put the terminal back", async () => {
    const f = useSsh('sleep 30 & echo $! > "${0%/*}/helper"; wait', `trap 'echo TERM > "\${0%/*}/got"; exit 0' TERM`);
    expect((await run(PI, "x", TRAP_LIMIT)).status).toBeNull();
    expect(readFileSync(join(f.dir, "got"), "utf8")).toBe("TERM\n");
    endHelper(f);
  }, 10_000);

  test("kills an ssh that won't end", async () => {
    useSsh("exec sleep 30", "trap '' TERM");
    const t0 = Date.now();
    expect((await run(PI, "x", TRAP_LIMIT)).status).toBeNull();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(TRAP_LIMIT + 2000);
    expect(Date.now() - t0).toBeLessThan(TRAP_LIMIT + 5000);
    expect(alive(lastChild().pid!)).toBe(false);
  }, 10_000);

  test("doesn't wait for a helper that holds ssh's output, and lets go of it", async () => {
    const f = useSsh(`${HELPER} exec sleep 30`);
    const t0 = Date.now();
    expect((await run(PI, "x", LIMIT)).status).toBeNull();
    expect(Date.now() - t0).toBeLessThan(LIMIT + 2000);
    const child = lastChild();
    expect([child.stdout!.destroyed, child.stderr!.destroyed]).toEqual([true, true]);
    expect(alive(helperOf(f)!)).toBe(true);
    endHelper(f);
  }, 10_000);

  test("an ssh that ended is answered at the limit, though a helper holds its output", async () => {
    const f = useSsh(`${HELPER} exit 4`);
    const t0 = Date.now();
    expect(await run(PI, "x", LIMIT)).toEqual({ status: 4, stdout: "", stderr: "" });
    expect(Date.now() - t0).toBeLessThan(LIMIT + 2000);
    endHelper(f);
  }, 10_000);

  test("an ssh killed before the limit is answered at it, though a helper holds its output", async () => {
    const f = useSsh(`${HELPER} kill -TERM $$`);
    const t0 = Date.now();
    expect((await run(PI, "x", LIMIT)).status).toBeNull();
    expect(Date.now() - t0).toBeLessThan(LIMIT + 2000);
    endHelper(f);
  }, 10_000);

  test("keeps what comes after ssh ends, until the limit", async () => {
    useSsh("(sleep 0.3; echo late) & exit 4");
    expect(await run(PI, "x", 3000)).toEqual({ status: 4, stdout: "late\n", stderr: "" });
  });

  test("keeps at most 1 MiB of each stream", async () => {
    useSsh("head -c 3145728 /dev/zero | tr '\\0' a; head -c 3145728 /dev/zero | tr '\\0' b >&2");
    const concat = vi.spyOn(Buffer, "concat");
    const r = await run(PI, "x", 5000);
    expect([r.status, r.stdout.length, r.stderr.length]).toEqual([0, 1 << 20, 1 << 20]);
    // An empty piece would still hold its whole chunk in memory.
    expect(concat.mock.calls.flatMap(([parts]) => parts.map((p) => p.length))).not.toContain(0);
  });

  test("the limit is in bytes, and a character cut there leaves no half", async () => {
    useSsh("printf a; yes 😀 | tr -d '\\n' | head -c 3145728");
    const r = await run(PI, "x", 5000);
    expect(Buffer.byteLength(r.stdout)).toBe(1 << 20);
    expect(r.stdout.endsWith("\uFFFD")).toBe(true);
    expect(r.stdout).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  test("says so when the limit ends it", async () => {
    useSsh("echo first >&2; exec sleep 30");
    const r = await run(PI, "x", LIMIT);
    expect(r.stderr).toBe(`first\nssh timed out after ${LIMIT / 1000} s\n`);
    expect(sshProblem(r.stderr)).toBe(DOWN);
  }, 10_000);

  test("a missing ssh is an answer, not a throw", async () => {
    process.env.PATH = "/nonexistent";
    const r = await run(PI, "x", 1000);
    expect(r.status).toBeNull();
    expect(sshProblem(r.stderr)).toBe("ssh failed. The terminal where npm start runs has the details.");
  });
});

const KEY = "The Pi's SSH host key changed. Make sure it's your Pi, then remove the old key with ssh-keygen -R.";
const LOGIN = "The Pi wants a login. Answer in the terminal where npm start runs, then press Start again.";
const NAME = "The Pi's name doesn't resolve here. Set WSA_PI to user@ip-address in ui.env.";
const NO_TTY =
  "The Pi wants a login, and npm start has no terminal to ask in. " +
  "Add this Mac's SSH key to the Pi with ssh-copy-id, then press Start again.";
const DOWN = "The Pi doesn't answer on SSH. Check that it's on and on this network.";
const OTHER = "ssh failed. The terminal where npm start runs has the details.";

describe("sshProblem", () => {
  test.each([
    [
      "@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n" +
        "Host key verification failed.\n",
      KEY,
    ],
    ["Host key verification failed.\n", LOGIN],
    ["me@192.0.2.1: Permission denied (publickey,password).\n", LOGIN],
    ["ssh: Could not resolve hostname qnxpi.local: nodename nor servname provided, or not known\n", NAME],
    ["ssh: connect to host 192.0.2.1 port 22: Operation timed out\n", DOWN],
    ["ssh: connect to host 192.0.2.1 port 22: Connection refused\n", DOWN],
    ["ssh: connect to host 192.0.2.1 port 22: No route to host\n", DOWN],
    ["ssh: connect to host 192.0.2.1 port 22: Host is down\n", DOWN],
    ["kex_exchange_identification: read: Connection reset by peer\n", OTHER],
    ["", OTHER],
  ])("%j", (said, sentence) => {
    expect(sshProblem(said)).toBe(sentence);
  });

  test("no sentence names the target", () => {
    for (const s of [KEY, LOGIN, NO_TTY, NAME, DOWN, OTHER]) {
      expect(s).not.toContain("192.0.2.1");
      expect(s).not.toContain("qnxpi");
    }
  });
});

describe("endpoint", () => {
  test("reads the host and port ssh would use", async () => {
    const f = useSsh('[ "$1" = -G ] && printf "user me\\nhostname 192.0.2.7\\nport 2222\\n"');
    expect(await endpoint(PI)).toEqual({ host: "192.0.2.7", port: 2222 });
    expect(f.calls()[0]).toEqual(["-G", ...sshArgs(PI, null, true)]);
  });

  test("gives none through a proxy, which only ssh can pass", async () => {
    for (const proxy of ["proxyjump jump", "proxycommand nc %h %p"]) {
      useSsh(`[ "$1" = -G ] && printf '%s\\n' 'hostname 10.0.0.7' 'port 22' '${proxy}'`);
      expect(await endpoint(PI), proxy).toBeNull();
    }
    useSsh('[ "$1" = -G ] && printf "hostname 10.0.0.7\\nport 22\\nproxycommand none\\n"');
    expect(await endpoint(PI)).toEqual({ host: "10.0.0.7", port: 22 });
  });

  test("fails with the ssh sentence when ssh can't say", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    useSsh("echo 'config line 3: Bad configuration option: foo' >&2; exit 255");
    await expect(endpoint(PI)).rejects.toThrow(OTHER);
  });
});

describe("login", () => {
  // The master file stands in for the shared connection. after is what batch
  // mode says once an interactive login was tried.
  const ssh = (batchSays: string, interactive = 'touch "$d/master"; exit 0', after = batchSays) =>
    useSsh(
      'd=${0%/*}\n' +
        'case "$*" in *BatchMode=yes*) [ -e "$d/master" ] && exit 0\n' +
        `  if [ -e "$d/asked" ]; then echo '${after}' >&2; else echo '${batchSays}' >&2; fi; exit 255;; esac\n` +
        `touch "$d/asked"\n${interactive}`,
    );
  const batch = (calls: string[][]) => calls.map((c) => c.includes("BatchMode=yes"));

  test("a working key is enough", async () => {
    const f = useSsh("exit 0");
    expect(await login(PI, { tty: true })).toBeNull();
    expect(batch(f.calls())).toEqual([true]);
  });

  test("asks in the terminal when the key isn't enough", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = ssh("me@192.0.2.1: Permission denied (publickey,password).");
    expect(await login(PI, { tty: true })).toBeNull();
    expect(batch(f.calls())).toEqual([true, false, true]);
    expect(vi.mocked(spawn).mock.calls[1]).toEqual(["ssh", sshArgs(PI, "true", false), { stdio: "inherit" }]);
  });

  // A shared connection whose network went away takes a session and never answers.
  const STUCK = '[ "$1" = -O ] && { touch "${0%/*}/stopped"; exit 0; }; [ -e "${0%/*}/stopped" ] || exec sleep 30; ';

  test("a stuck shared connection is given up for a new one", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = useSsh(`${STUCK} exit 0`);
    expect(await login(PI, { tty: true, keyMs: 1000 })).toBeNull();
    // stop, not exit: whatever still uses the old one goes on.
    expect(f.calls()).toEqual([sshArgs(PI, "true", true), ["-O", "stop", ...sshArgs(PI, null, true)], sshArgs(PI, "true", true)]);
  }, 10_000);

  test("a Pi that is really gone is said once the new connection fails", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    useSsh(`${STUCK} echo 'ssh: connect to host 192.0.2.1 port 22: Operation timed out' >&2; exit 255`);
    expect(await login(PI, { tty: true, keyMs: 1000 })).toBe(DOWN);
  }, 10_000);

  test("a cancelled login tries no new connection", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = useSsh(`${STUCK} exit 0`);
    await login(PI, { tty: true, keyMs: 1000, signal: AbortSignal.abort() });
    expect(f.calls()).toHaveLength(1);
  }, 10_000);

  test("a login cancelled meanwhile asks nothing", async () => {
    const f = ssh("me@192.0.2.1: Permission denied (publickey).");
    await login(PI, { tty: true, signal: AbortSignal.abort() });
    expect(batch(f.calls())).toEqual([true]);
  });

  test("an abort ends a login prompt, and nothing more is asked", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    ssh("Permission denied (publickey).", "exec sleep 30");
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 200);
    const t0 = Date.now();
    expect(await login(PI, { tty: true, loginMs: 20_000, signal: cancel.signal })).toBe(LOGIN);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(launched()).toEqual([true, false]);
    expect(vi.mocked(spawn).mock.results[1]!.value).toMatchObject({ signalCode: "SIGTERM" });
  });

  test("gives the login 60 s", async () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((s) => (writes.push(String(s)), true));
    const timers = vi.spyOn(globalThis, "setTimeout");
    ssh("Permission denied (publickey).");
    await login(PI, { tty: true });
    expect(writes.join("")).toContain("within 60 s");
    const limits = timers.mock.calls.map((c) => c[1]).filter((ms) => ms === 15_000 || ms === 60_000);
    expect(limits).toEqual([15_000, 60_000, 15_000]);
  });

  test("a login that leaves no shared connection isn't one", async () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((s) => (writes.push(String(s)), true));
    const f = ssh("Permission denied (publickey).", "exit 0");
    expect(await login(PI, { tty: true })).toBe(OTHER);
    expect(batch(f.calls())).toEqual([true, false, true]);
    expect(writes.join("")).toContain("kept no shared connection");
  });

  test("a failed interactive login says why, from a batch call that goes to the terminal marked", async () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((s) => (writes.push(String(s)), true));
    const refused = "ssh: connect to host 192.0.2.1 port 22: Connection refused";
    const f = ssh("Permission denied (publickey).", "exit 255", refused);
    expect(await login(PI, { tty: true })).toBe(DOWN);
    expect(batch(f.calls())).toEqual([true, false, true]);
    expect(writes.join("")).toContain(`wsa-ui ssh: ${refused}\n`);
  });

  test("a Pi that goes away right after the login isn't blamed on the shared connection", async () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((s) => (writes.push(String(s)), true));
    ssh("Permission denied (publickey).", "exit 0", "ssh: connect to host 192.0.2.1 port 22: Connection refused");
    expect(await login(PI, { tty: true })).toBe(DOWN);
    expect(writes.join("")).not.toContain("shared connection");
  });

  test("a failed interactive login is the login sentence", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = ssh("Permission denied (publickey).", "exit 255");
    expect(await login(PI, { tty: true })).toBe(LOGIN);
    expect(batch(f.calls())).toEqual([true, false, true]);
  });

  test("an unanswered login ends at its limit", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    ssh("Permission denied (publickey).", "exec sleep 30");
    const t0 = Date.now();
    expect(await login(PI, { tty: true, loginMs: 200 })).toBe(LOGIN);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(launched()).toEqual([true, false]);
  });

  test("a failed interactive login with a working shared connection after it is a login", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    ssh("Permission denied (publickey).", 'touch "$d/master"; exit 255');
    expect(await login(PI, { tty: true })).toBeNull();
    expect(launched()).toEqual([true, false, true]);
  });

  test("an interactive ssh that can't start says so", async () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((s) => (writes.push(String(s)), true));
    const real = (await vi.importActual<typeof import("node:child_process")>("node:child_process")).spawn;
    vi.mocked(spawn).mockImplementation(((cmd: string, args: string[], opts: object) =>
      real(args.includes("BatchMode=no") ? "/nonexistent/ssh" : cmd, args, opts)) as typeof spawn);
    try {
      ssh("Permission denied (publickey).");
      expect(await login(PI, { tty: true })).toBe(OTHER);
      expect(writes.join("")).toContain("wsa-ui ssh: spawn /nonexistent/ssh ENOENT");
    } finally {
      vi.mocked(spawn).mockImplementation(real);
    }
  });

  test("without a terminal it doesn't ask, and says how to fix it", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = ssh("Permission denied (publickey).");
    expect(await login(PI, { tty: false })).toBe(NO_TTY);
    expect(batch(f.calls())).toEqual([true]);
  });

  test("it doesn't ask when the problem isn't a login", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = ssh("ssh: connect to host 192.0.2.1 port 22: Connection refused");
    expect(await login(PI, { tty: true })).toBe(DOWN);
    expect(batch(f.calls())).toEqual([true]);
  });

  test("warnings from a working key go to the terminal too", async () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((s) => (writes.push(String(s)), true));
    useSsh("echo 'Warning: Permanently added 192.0.2.1' >&2; exit 0");
    expect(await login(PI, { tty: false })).toBeNull();
    expect(writes.join("")).toBe("wsa-ui ssh: Warning: Permanently added 192.0.2.1\n");
  });

  test("ssh's own text goes to the terminal, marked", async () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((s) => (writes.push(String(s)), true));
    ssh("ssh: connect to host 192.0.2.1 port 22: Connection refused");
    await login(PI, { tty: false });
    expect(writes.join("")).toBe("wsa-ui ssh: ssh: connect to host 192.0.2.1 port 22: Connection refused\n");
  });
});
