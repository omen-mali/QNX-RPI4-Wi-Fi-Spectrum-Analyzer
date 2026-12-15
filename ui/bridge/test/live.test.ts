import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";
import { parseLine } from "../src/contract.ts";
import { eachLine, liveSource } from "../src/live.ts";
import { Masker } from "../src/mask.ts";
import type { Pi } from "../src/pi.ts";
import type { SourceRun } from "../src/source.ts";
import { EVENT, type FakePi, fakePi as makeFakePi, LOG, SHUTDOWN } from "./fakePi.ts";

vi.mock("node:child_process", async (original) => {
  const m = await original<typeof import("node:child_process")>();
  return { ...m, spawn: vi.fn(m.spawn) };
});
vi.mock("../src/contract.ts", async (original) => {
  const m = await original<typeof import("../src/contract.ts")>();
  return { ...m, parseLine: vi.fn(m.parseLine) };
});

const PI: Pi = { target: "me@192.0.2.1", iface: "bcm0", country: "US" };
const SUDO_SENTENCE =
  "sudo on the Pi wants a password, which this UI can't give it. Allow ~/bin/wifi-analyzer and pidin in sudoers with NOPASSWD.";
const OTHER = "ssh failed. The terminal where npm start runs has the details.";
const DOWN = "The Pi doesn't answer on SSH. Check that it's on and on this network.";
const MAY_RUN = "The analyzer may still be running on the Pi. It stops by itself when it next writes.";
const LOST = "Lost the Pi. Check its power and network, then press Start.";
const GONE = `${LOST} ${MAY_RUN}`;

const PATH = process.env.PATH;
let fakes: ReturnType<typeof makeFakePi>[] = [];
let runs: SourceRun[] = [];
afterEach(async () => {
  for (const r of runs) r.abort("test over");
  // A stream left by a failing test, in its own group: only while Node hasn't reaped it.
  for (const r of vi.mocked(spawn).mock.results) {
    const c = r.value as ChildProcess;
    if (r.type === "return" && c.pid !== undefined && c.exitCode === null && c.signalCode === null) {
      try {
        process.kill(-c.pid, "SIGKILL");
      } catch {
        // not a group leader: a plain run, which kills itself at its limit
      }
    }
  }
  vi.mocked(spawn).mockClear();
  vi.mocked(parseLine).mockClear();
  process.env.PATH = PATH;
  for (const f of fakes) f.remove();
  fakes = [];
  runs = [];
  vi.restoreAllMocks();
});

function fakePi(o: FakePi = {}) {
  const f = makeFakePi(o);
  fakes.push(f);
  process.env.PATH = f.path;
  return f;
}

type Hooks = { pi?: Pi; stopMs?: number; onRunning?: (r: SourceRun) => void; onVersion?: (r: SourceRun) => void };

function start({ pi = PI, stopMs, onRunning, onVersion }: Hooks = {}) {
  const lines: string[] = [];
  const logs: string[] = [];
  const versions: (string | null)[] = [];
  const ends: (string | null)[] = [];
  let running = 0;
  let run: SourceRun;
  const source = liveSource(pi, {
    masker: new Masker(),
    onVersion: (v) => {
      versions.push(v);
      onVersion?.(run);
    },
    onLog: (l) => logs.push(l),
    ...(stopMs === undefined ? {} : { stopMs }),
  });
  run = source({
    line: (l) => lines.push(l),
    running: () => {
      running++;
      onRunning?.(run);
    },
    end: (e) => ends.push(e),
  });
  runs.push(run);
  return { run, lines, logs, versions, ends, running: () => running };
}

const WAIT = { timeout: 8000, interval: 20 };
const ended = (s: { ends: unknown[] }) => vi.waitFor(() => expect(s.ends).toHaveLength(1), WAIT);
const isRunning = (s: { running: () => number }) => vi.waitFor(() => expect(s.running()).toBe(1), WAIT);
const stream = () =>
  vi.mocked(spawn).mock.results.find((_r, i) => (vi.mocked(spawn).mock.calls[i]![1] as string[])[0] === "-T")!
    .value as ChildProcess;
const quiet = () => vi.spyOn(process.stderr, "write").mockImplementation(() => true);

describe("liveSource", () => {
  test("streams lines, whole and in order, from the first one after the pid", async () => {
    fakePi({ stream: `printf '{"schema":1,'; sleep 0.1; printf '"type":"dropped","count":1}\\n${EVENT}\\n'` });
    const s = start();
    await ended(s);
    expect(s.lines).toEqual([EVENT, EVENT]);
    expect([s.running(), s.ends[0]]).toEqual([1, null]);
    expect(s.versions).toEqual(["2.0.0"]);
  });

  test("splits lines whole, also a character split across chunks", () => {
    const p = new PassThrough();
    const lines: string[] = [];
    eachLine(p, (l) => lines.push(l));
    p.write(Buffer.from([0x63, 0x61, 0x66, 0xc3]));
    p.write(Buffer.from([0xa9, 0x0a, 0x78, 0x0d, 0x0a]));
    expect(lines).toEqual(["café", "x"]);
  });

  test("drops the rest of a line cut at 1 MiB", () => {
    const p = new PassThrough();
    const lines: string[] = [];
    eachLine(p, (l) => lines.push(l));
    p.write("a".repeat((1 << 20) + 1));
    p.write(`${EVENT}\n${EVENT}\n`);
    expect(lines.map((l) => (l === EVENT ? l : l.length))).toEqual([1 << 20, EVENT]);
  });

  test("cuts a long line at 1 MiB also when its end is in the same chunk", () => {
    const p = new PassThrough();
    const lines: string[] = [];
    eachLine(p, (l) => lines.push(l));
    p.write(`${"a".repeat((1 << 20) + 5)}\n${EVENT}\n`);
    expect(lines.map((l) => (l === EVENT ? l : l.length))).toEqual([1 << 20, EVENT]);
  });

  test("delivers a last line without an end", () => {
    const p = new PassThrough();
    const lines: string[] = [];
    const flush = eachLine(p, (l) => lines.push(l));
    p.write("x\ny");
    flush();
    flush();
    expect(lines).toEqual(["x", "y"]);
  });

  test("reads events only until the first one", async () => {
    fakePi({ stream: `echo '${EVENT}'; echo '${EVENT}'; echo '${EVENT}'; exit 0` });
    const s = start();
    await ended(s);
    expect([s.lines.length, s.ends[0]]).toEqual([3, null]);
    expect(vi.mocked(parseLine)).toHaveBeenCalledTimes(1);
  });

  test("starts the analyzer as the plan says, without a terminal", async () => {
    const { commands } = fakePi({ stream: `echo '${EVENT}'; exit 0` });
    const s = start();
    await ended(s);
    expect(commands().filter((c) => c.includes("exec sudo"))).toEqual([
      'echo "pid=$$"; exec sudo -n ~/bin/wifi-analyzer -j -i bcm0 -c US',
    ]);
    expect((vi.mocked(spawn).mock.calls.find((c) => (c[1] as string[])[0] === "-T")![1] as string[]).at(-1)).toContain(
      "exec sudo",
    );
  });

  test("starts without -c when no country is set", async () => {
    const { commands } = fakePi({ stream: `echo '${EVENT}'; exit 0` });
    const s = start({ pi: { ...PI, country: "" } });
    await ended(s);
    expect(commands().filter((c) => c.includes("exec sudo"))).toEqual(['echo "pid=$$"; exec sudo -n ~/bin/wifi-analyzer -j -i bcm0']);
  });

  test.each<[string, FakePi, string | null]>([
    ["no launcher", { launcher: false }, "The analyzer isn't on the Pi. Run scripts/deploy.sh in the analyzer repo."],
    ["a help that fails without a word", { help: "exit 3" }, "The analyzer stopped with exit code 3."],
    [
      "a broken install",
      { help: "echo 'ldd:FATAL: Could not load library libwpa_client.so' >&2; exit 1" },
      "The analyzer stopped: ldd:FATAL: Could not load library libwpa_client.so",
    ],
    [
      "no -j",
      { help: "echo 'Wi-Fi Spectrum Analyzer v1.0.1'; echo 'Usage: wifi_spectrum_analyzer [-i <iface>]'; exit 0" },
      "The analyzer on the Pi (v1.0.1) is too old for this UI. Deploy a newer one.",
    ],
    ["sudo wants a password", { sudo: "password" }, SUDO_SENTENCE],
    ["sudo won't list the commands", { sudo: "nolist" }, SUDO_SENTENCE],
    ["pidin can't run", { pidinFails: true }, SUDO_SENTENCE],
    ["sudo wants a password only to start", { sudo: "exec-password" }, SUDO_SENTENCE],
    ["already running", { running: true }, "An analyzer is already running on the Pi. Stop it there first, or wait for it to finish."],
    ["another program in a folder named like the analyzer", { others: true, stream: `echo '${EVENT}'; exit 0` }, null],
    [
      "ends by itself with an error",
      { stream: `echo '${EVENT}'; echo '${LOG} [ERROR] [main.c:1] bcm0 is down' >&2; exit 1` },
      "The analyzer stopped: bcm0 is down",
    ],
    [
      "an error before other text",
      { stream: `echo '${EVENT}'; echo '${LOG} [ERROR] [main.c:1] bcm0 is down' >&2; echo 'something after it' >&2; exit 1` },
      "The analyzer stopped: bcm0 is down",
    ],
    [
      "a loader message",
      { stream: "echo 'ldd:FATAL: Could not load library libwpa_client.so' >&2; exit 1" },
      "The analyzer stopped: ldd:FATAL: Could not load library libwpa_client.so",
    ],
    ["a crash without a word", { stream: `echo '${EVENT}'; exit 1` }, "The analyzer stopped with exit code 1."],
    ["ends without any event", { stream: "exit 0" }, "The analyzer sent nothing this UI reads."],
    ["only lines it can't read", { stream: "echo 'not json'; echo '{\"schema\":1,\"type\":\"future\"}'; exit 0" }, "The analyzer sent nothing this UI reads."],
    [
      "an error it recovered from, then a clean end",
      { stream: `echo '${EVENT}'; echo '${LOG} [ERROR] [scan.c:1] scan retry' >&2; echo '${EVENT}'; exit 0` },
      null,
    ],
    [
      "a network named like sudo's refusal, then a clean end",
      { stream: `echo '${EVENT}'; echo '${LOG} [INFO] [scan.c:1] ssid=sudo: a password is required' >&2; exit 0` },
      null,
    ],
    ["sudo's words on a clean end", { stream: `echo '${EVENT}'; echo 'sudo: a password is required' >&2; exit 0` }, null],
    [
      "sudo's words inside other text",
      { stream: `echo '${EVENT}'; echo 'bad: sudo: a password is required' >&2; exit 1` },
      "The analyzer stopped: bad: sudo: a password is required",
    ],
    [
      "a crash by a signal, which ssh gives as 255",
      { stream: `echo '${EVENT}'; echo '${LOG} [ERROR] [ctrl.c:1] Could not reopen the control connection' >&2; exit 255` },
      "The analyzer stopped: Could not reopen the control connection",
    ],
    [
      "an error it recovered from, then the connection drops without a word",
      { stream: `echo '${EVENT}'; echo '${LOG} [ERROR] [scan.c:1] scan retry' >&2; sleep 0.1; echo '${EVENT}'; exit 255` },
      GONE,
    ],
    [
      "an error, then more log, then the connection drops without a word",
      { stream: `echo '${EVENT}'; echo '${LOG} [ERROR] [scan.c:1] scan retry' >&2; echo '${LOG} [INFO] [scan.c:2] scan' >&2; exit 255` },
      GONE,
    ],
    [
      "a loader message, then ssh's debug text",
      { stream: "echo 'ldd:FATAL: Could not load library libwpa_client.so' >&2; echo 'debug1: Exit status 1' >&2; exit 1" },
      "The analyzer stopped: ldd:FATAL: Could not load library libwpa_client.so",
    ],
    [
      "the analyzer's own timeout, then the connection drops",
      {
        stream:
          `echo '${EVENT}'; echo "${LOG} [ERROR] [wifi_scanner.c:173] wpa_ctrl_request('SCAN') timed out" >&2; ` +
          "echo 'client_loop: send disconnect: Broken pipe' >&2; exit 255",
      },
      GONE,
    ],
    [
      "the connection drops mid-run",
      { stream: `echo '${EVENT}'; echo 'Connection reset by 10.0.0.7 port 22' >&2; exit 255` },
      GONE,
    ],
    ["the Pi doesn't answer the check", { check: "echo 'ssh: connect to host 192.0.2.1 port 22: Connection refused' >&2; exit 255" }, DOWN],
    ["the Pi doesn't answer the start", { connect: "echo 'ssh: connect to host 192.0.2.1 port 22: Connection refused' >&2; exit 255" }, DOWN],
    [
      "a login it can't do",
      { login: "echo 'me@192.0.2.1: Permission denied (publickey).' >&2; exit 255" },
      "The Pi wants a login, and npm start has no terminal to ask in. " +
        "Add this Mac's SSH key to the Pi with ssh-copy-id, then press Start again.",
    ],
  ])("ends with the right sentence: %s", async (_name, pi, sentence) => {
    quiet();
    const { commands } = fakePi(pi);
    const s = start();
    await ended(s);
    expect(s.ends).toEqual([sentence]);
    if (!("stream" in pi) && !("connect" in pi) && pi.sudo !== "exec-password") {
      expect(commands().some((c) => c.includes("exec sudo"))).toBe(false);
    }
  });

  test("the status the analyzer logs at startup is neither ssh's text nor a reason", async () => {
    const stderr = quiet();
    const status = ["bssid=02:00:00:00:00:42", "ssid=home", "Supplicant PAE state=AUTHENTICATED", "ip_address=10.0.0.7"];
    const said = [`${LOG} [INFO] [wifi_scanner.c:524] wpa_supplicant STATUS at init:`, ...status];
    fakePi({ stream: `echo '${EVENT}'; echo '${said.join("\n")}' >&2; echo 'Connection to the Pi is slow' >&2; echo '${status[0]}' >&2; exit 1` });
    const s = start();
    await ended(s);
    expect(stderr.mock.calls).toEqual([["wsa-ui ssh: Connection to the Pi is slow\n"]]);
    expect(s.logs).toEqual([...said, "Connection to the Pi is slow", status[0]]);
    expect(s.ends).toEqual(["The analyzer stopped: Connection to the Pi is slow"]);
  });

  test("a check that finds no launcher forgets the version", async () => {
    fakePi({ launcher: false });
    const s = start();
    await ended(s);
    expect(s.versions).toEqual([null]);
  });

  test("errors carry no raw names or addresses, and the raw line goes to onLog", async () => {
    const raw = `${LOG} [ERROR] [wifi.c:9] join ssid="home" 02:00:00:00:00:42 via me@192.0.2.1 from 10.0.0.7 failed`;
    fakePi({ stream: `echo '${raw}' >&2; exit 1` });
    const s = start();
    await ended(s);
    expect(s.ends[0]).toMatch(/^The analyzer stopped: /);
    expect(s.ends[0]).not.toMatch(/home|02:00:00|192\.0\.2\.1|me@|10\.0\.0\.7/);
    expect(s.logs).toEqual([raw]);
  });

  test("a short host name doesn't break the masking", async () => {
    fakePi({ stream: `echo '${LOG} [ERROR] [wifi.c:9] join ssid="home" via me@id failed' >&2; exit 1` });
    const s = start({ pi: { ...PI, target: "me@id" } });
    await ended(s);
    expect(s.ends[0]).not.toMatch(/home/);
    expect(s.ends[0]).toContain("the Pi");
  });

  test("the host is taken out at any edge, and an address inside a word", async () => {
    const said = "cannot reach wsa-pi.lan. as root@wsa-pi.lan, on wlan_10.0.0.7";
    fakePi({ stream: `echo '${LOG} [ERROR] [wifi.c:9] ${said}' >&2; exit 1` });
    const s = start({ pi: { ...PI, target: "me@wsa-pi.lan" } });
    await ended(s);
    expect(s.ends[0]).toMatch(/^The analyzer stopped: cannot reach the Pi/);
    expect(s.ends[0]).not.toMatch(/wsa-pi|10\.0\.0\.7/);
  });

  test("the host is taken out whatever its case", async () => {
    fakePi({ stream: `echo '${LOG} [ERROR] [wifi.c:9] via ME@WSA-PI.LAN and Wsa-Pi.lan' >&2; exit 1` });
    const s = start({ pi: { ...PI, target: "me@wsa-pi.lan" } });
    await ended(s);
    expect(s.ends[0]).not.toMatch(/wsa-pi|me@/i);
  });

  test("the end sentence stays short", async () => {
    quiet();
    fakePi({ stream: "head -c 300000 /dev/zero | tr '\\0' x >&2; echo >&2; exit 1" });
    const s = start();
    await ended(s);
    expect(s.ends[0]).toMatch(/^The analyzer stopped: x+…$/);
    expect(s.ends[0]!.length).toBeLessThan(400);
  });

  test("the stream's ssh text goes to the terminal, marked", async () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((t) => (writes.push(String(t)), true));
    fakePi({ connect: "echo 'ssh: connect to host 192.0.2.1 port 22: Connection refused' >&2; exit 255" });
    const s = start();
    await ended(s);
    expect(s.ends).toEqual([DOWN]);
    expect(writes.join("")).toContain("wsa-ui ssh: ssh: connect to host 192.0.2.1 port 22: Connection refused\n");
  });

  test("a host named like a key doesn't unmask a network name", async () => {
    fakePi({ help: `echo 'ssid="private"'; exit 1` });
    const s = start({ pi: { ...PI, target: "me@ssid" } });
    await ended(s);
    expect(s.ends[0]).toMatch(/^The analyzer stopped: /);
    expect(s.ends[0]).not.toMatch(/private/);
  });

  test("[ERROR] inside a network name isn't an error", async () => {
    fakePi({ stream: `echo '${EVENT}'; echo 'ssid=before[ERROR]private' >&2; exit 1` });
    const s = start();
    await ended(s);
    expect(s.ends[0]).not.toMatch(/private/);
  });

  test("a line without an end is cut at 1 MiB", async () => {
    fakePi({ stream: `head -c 2097152 /dev/zero | tr '\\\\0' a; echo; echo '${EVENT}'; exit 0` });
    const s = start();
    await ended(s);
    expect(s.lines.at(-1)).toBe(EVENT);
    expect(Math.max(...s.lines.map((l) => l.length))).toBeLessThanOrEqual(1 << 20);
  });

  test("the check's ssh text goes to the terminal, marked", async () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((t) => (writes.push(String(t)), true));
    fakePi({ check: "echo 'kex_exchange_identification: read: Connection reset by peer' >&2; exit 255" });
    const s = start();
    await ended(s);
    expect(s.ends).toEqual([OTHER]);
    expect(writes.join("")).toContain("wsa-ui ssh: kex_exchange_identification: read: Connection reset by peer\n");
  });

  test("stop sends SIGINT to its own pid, waits, and ends without an error", async () => {
    const { d, kills } = fakePi();
    const s = start();
    await isRunning(s);
    await s.run.stop();
    expect(kills()).toEqual([`kill -s INT ${readFileSync(join(d, "stream"), "utf8").trim()}`]);
    expect(s.ends).toEqual([null]);
    expect(s.lines.at(-1)).toBe(SHUTDOWN);
  });

  test("stop never signals by name", async () => {
    const { commands } = fakePi();
    const s = start();
    await isRunning(s);
    await s.run.stop();
    for (const c of commands().filter((c) => !c.includes("launcher=") && !c.includes("exec sudo"))) {
      expect(c).not.toMatch(/slay|wifi_spectrum_analyzer|wifi-analyzer|sudo/);
    }
  });

  test("needs sudo only for the analyzer and pidin", async () => {
    const { d, commands } = fakePi();
    const s = start();
    await isRunning(s);
    await s.run.stop();
    expect(s.ends).toEqual([null]);
    expect(existsSync(join(d, "denied"))).toBe(false);
    const allowed = [/sudo -n -l "\$h"/g, /sudo -n -l pidin/g, /sudo -n pidin -F '%n'/g, /exec sudo -n ~\/bin\/wifi-analyzer/g];
    const rest = commands().map((c) => allowed.reduce((t, re) => t.replace(re, ""), c));
    expect(rest.filter((c) => /\bsudo(?![=\w])/.test(c))).toEqual([]);
  });

  test("stop without a pid signals nothing", async () => {
    const { kills } = fakePi({ pid: "none" });
    const s = start();
    await isRunning(s);
    await s.run.stop();
    expect(kills()).toEqual([]);
    expect(s.ends).toEqual([MAY_RUN]);
  });

  test("a pid that isn't all digits is never sent to the Pi", async () => {
    const { kills } = fakePi({ pid: "bad" });
    const s = start();
    await isRunning(s);
    await s.run.stop();
    expect(kills()).toEqual([]);
  });

  test("falls back to SIGTERM", async () => {
    const { kills } = fakePi({ stream: `trap '' INT; trap 'exit 0' TERM; echo '${EVENT}'; while :; do sleep 0.05; done` });
    const s = start({ stopMs: 300 });
    await isRunning(s);
    await s.run.stop();
    expect(kills().map((k) => k.split(" ")[2])).toEqual(["INT", "TERM"]);
    expect(s.ends).toEqual([null]);
  });

  test("gives up when neither signal works, and kills the local ssh", async () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((t) => (writes.push(String(t)), true));
    const { kills } = fakePi({ stream: `trap '' INT TERM; echo '${EVENT}'; while :; do sleep 0.05; done` });
    const s = start({ stopMs: 300 });
    await isRunning(s);
    const t0 = Date.now();
    await s.run.stop();
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(kills().map((k) => k.split(" ")[2])).toEqual(["INT", "TERM"]);
    expect(s.ends).toEqual([MAY_RUN]);
    // A stop at exit has no page to show it.
    expect(writes).toContain(`wsa-ui: ${MAY_RUN}\n`);
    await vi.waitFor(() => expect(stream().signalCode).toBe("SIGKILL"), WAIT);
  }, 10_000);

  test("ends when ssh ends, though a helper still holds its output", async () => {
    const { kills } = fakePi({
      stream: `trap 'sleep 2 >&2 & exit 0' INT; echo '${EVENT}'; while :; do sleep 0.05; done`,
    });
    const s = start({ stopMs: 2000 });
    await isRunning(s);
    const t0 = Date.now();
    await s.run.stop();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(kills().map((k) => k.split(" ")[2])).toEqual(["INT"]);
    expect(s.ends).toEqual([null]);
  }, 10_000);

  test("nothing more comes after the end, from a helper that holds the pipes", async () => {
    fakePi({ stream: `(sleep 1.5; echo late-log >&2) & echo '${EVENT}'; exit 0` });
    const s = start();
    await ended(s);
    await new Promise((r) => setTimeout(r, 1500));
    expect(s.logs).not.toContain("late-log");
  }, 10_000);

  test("a last line without an end still counts when a helper holds the pipes", async () => {
    fakePi({ stream: `(sleep 1.5) & printf '%s' '${EVENT}'; exit 0` });
    const s = start();
    await ended(s);
    expect(s.lines).toEqual([EVENT]);
    expect(s.ends).toEqual([null]);
  }, 10_000);

  test("a last error without an end still counts when a helper holds the pipes", async () => {
    fakePi({ stream: `(sleep 1.5) & printf '%s' '${LOG} [ERROR] [main.c:1] bcm0 is down' >&2; exit 1` });
    const s = start();
    await ended(s);
    expect(s.ends).toEqual(["The analyzer stopped: bcm0 is down"]);
  }, 10_000);

  test("stop past its deadline still reads what a helper writes after ssh exited", async () => {
    const { kills } = fakePi({
      stream: `trap '(sleep 0.5; printf "%s" '"'"'${SHUTDOWN}'"'"'; sleep 1.5) & exit 0' INT; echo '${EVENT}'; while :; do sleep 0.05; done`,
    });
    const s = start({ stopMs: 300 });
    await isRunning(s);
    await s.run.stop();
    expect(s.lines).toEqual([EVENT, SHUTDOWN]);
    expect(s.ends).toEqual([null]);
    expect(kills().map((k) => k.split(" ")[2])).toEqual(["INT"]);
  }, 10_000);

  test("a connection lost mid-run is told in the terminal too, once", async () => {
    const stderr = quiet();
    fakePi({ stream: `echo '${EVENT}'; exit 255` });
    const s = start();
    await ended(s);
    await s.run.stop();
    expect(s.ends).toEqual([GONE]);
    expect(stderr.mock.calls).toEqual([[`wsa-ui: ${MAY_RUN}\n`]]);
  });

  test("a stop after the connection went, while a helper holds the pipes, says the same", async () => {
    const stderr = quiet();
    const { kills } = fakePi({ stream: `echo '${EVENT}'; sleep 3 & exit 255` });
    const s = start();
    await isRunning(s);
    await vi.waitFor(() => expect(stream().exitCode).toBe(255), WAIT);
    await s.run.stop();
    expect(s.ends).toEqual([GONE]);
    expect(stderr.mock.calls).toEqual([[`wsa-ui: ${MAY_RUN}\n`]]);
    expect(kills()).toEqual([]);
  }, 10_000);

  test("a connection lost during stop may leave it running", async () => {
    fakePi({ stream: `trap 'exit 255' INT; echo '${EVENT}'; while :; do sleep 0.05; done` });
    const s = start();
    await isRunning(s);
    await s.run.stop();
    expect(s.ends).toEqual([MAY_RUN]);
  });

  test("a failed kill says why in the terminal", async () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((t) => (writes.push(String(t)), true));
    fakePi({ killFails: true, stream: `echo '${EVENT}'; while :; do sleep 0.05; done` });
    const s = start({ stopMs: 300 });
    await isRunning(s);
    await s.run.stop();
    expect(s.ends).toEqual([MAY_RUN]);
    await vi.waitFor(() => expect(writes.join("")).toContain("wsa-ui ssh: kill: Operation not permitted\n"), WAIT);
  }, 10_000);

  test("stop after ssh exited still reads what a helper writes before the end", async () => {
    fakePi({ stream: `(sleep 0.5; echo '${SHUTDOWN}'; sleep 1) & echo '${EVENT}'; exit 0` });
    const s = start();
    await isRunning(s);
    await vi.waitFor(() => expect(stream().exitCode).toBe(0), WAIT);
    await s.run.stop();
    expect(s.lines).toEqual([EVENT, SHUTDOWN]);
    expect(s.ends).toEqual([null]);
  }, 10_000);

  test("stop isn't held up by a slow kill command", async () => {
    const { d } = fakePi({ stream: `trap 'exit 0' INT; echo '${EVENT}'; while :; do sleep 0.05; done` });
    const sshFake = join(d, "ssh");
    writeFileSync(
      sshFake,
      readFileSync(sshFake, "utf8").replace('kill -s "$3" "$4"; exit 0', 'kill -s "$3" "$4"; sleep 1.5; exit 0'),
    );
    const s = start();
    await isRunning(s);
    const t0 = Date.now();
    await s.run.stop();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(s.ends).toEqual([null]);
  }, 10_000);

  test("stop during a login starts no prompt", async () => {
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    try {
      const { d } = fakePi({
        login: `while [ ! -e "$d/go" ]; do sleep 0.02; done; echo 'me@192.0.2.1: Permission denied (publickey).' >&2; exit 255`,
      });
      const s = start();
      await vi.waitFor(() => expect(vi.mocked(spawn).mock.calls).toHaveLength(1), WAIT);
      await s.run.stop();
      expect(s.ends).toEqual([null]);
      quiet();
      writeFileSync(join(d, "go"), "");
      await new Promise((r) => setTimeout(r, 500));
      expect(vi.mocked(spawn).mock.calls.filter((c) => (c[1] as string[]).includes("BatchMode=no"))).toEqual([]);
    } finally {
      if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  test("stop during the check starts nothing", async () => {
    const { d, commands } = fakePi({ gate: true });
    const s = start();
    await vi.waitFor(() => expect(commands().some((c) => c.includes("launcher="))).toBe(true), WAIT);
    await s.run.stop();
    expect(s.ends).toEqual([null]);
    writeFileSync(join(d, "go"), "");
    await vi.waitFor(() => expect(existsSync(join(d, "checked"))).toBe(true), WAIT);
    await new Promise((r) => setTimeout(r, 200));
    expect(commands().some((c) => c.includes("exec sudo"))).toBe(false);
  });

  test("abort ends at once with its error, kills the local ssh, and signals nothing on the Pi", async () => {
    const stderr = quiet();
    const { kills } = fakePi();
    const s = start();
    await isRunning(s);
    s.run.abort("Lost the Pi.");
    s.run.abort("again");
    expect(s.ends).toEqual([`Lost the Pi. ${MAY_RUN}`]);
    await vi.waitFor(() => expect(stream().signalCode).toBe("SIGKILL"), WAIT);
    await new Promise((r) => setTimeout(r, 300));
    expect(stderr.mock.calls).toEqual([[`wsa-ui: ${MAY_RUN}\n`]]);
    expect(kills()).toEqual([]);
  });

  test("abort before the stream starts leaves nothing to warn about", async () => {
    const stderr = quiet();
    const { d } = fakePi({ gate: true });
    const s = start();
    s.run.abort("Lost the Pi.");
    expect(s.ends).toEqual(["Lost the Pi."]);
    expect(stderr.mock.calls).toEqual([]);
    writeFileSync(join(d, "go"), "");
  });

  test("abort kills the whole group, a helper too", async () => {
    const { d } = fakePi({ stream: `sleep 5 & echo $! > "$D/helper"; echo '${EVENT}'; while :; do sleep 0.05; done` });
    const s = start();
    await isRunning(s);
    const helper = Number(readFileSync(join(d, "helper"), "utf8"));
    s.run.abort("Lost the Pi.");
    const alive = () => {
      try {
        return process.kill(helper, 0);
      } catch {
        return false;
      }
    };
    await vi.waitFor(() => expect(alive()).toBe(false), WAIT);
  });

  test("abort while stop waits ends once, and sends no more signals", async () => {
    const stderr = quiet();
    const { kills } = fakePi({ stream: `trap '' INT; echo '${EVENT}'; while :; do sleep 0.05; done` });
    const s = start({ stopMs: 2000 });
    await isRunning(s);
    const stopped = s.run.stop();
    await vi.waitFor(() => expect(kills()).toHaveLength(1), WAIT);
    s.run.abort("Lost the Pi.");
    await stopped;
    await new Promise((r) => setTimeout(r, 300));
    expect(s.ends).toEqual([`Lost the Pi. ${MAY_RUN}`]);
    expect(stderr.mock.calls).toEqual([[`wsa-ui: ${MAY_RUN}\n`]]);
    expect(kills().map((k) => k.split(" ")[2])).toEqual(["INT"]);
  }, 10_000);

  test("ends exactly once when abort, stop and the stream's own end meet", async () => {
    const { kills } = fakePi();
    const s = start({ stopMs: 2000 });
    await isRunning(s);
    stream().on("exit", () => s.run.abort("Lost the Pi."));
    await s.run.stop();
    await new Promise((r) => setTimeout(r, 300));
    expect(s.ends).toEqual(["Lost the Pi."]);
    expect(kills().map((k) => k.split(" ")[2])).toEqual(["INT"]);
  });

  test("an abort from running delivers no line after the end", async () => {
    fakePi();
    const s = start({ onRunning: (r) => r.abort("Lost the Pi.") });
    await ended(s);
    expect(s.lines).toEqual([]);
  });

  test("a stop from onVersion starts nothing", async () => {
    const { commands } = fakePi();
    const s = start({ onVersion: (r) => void r.stop() });
    await ended(s);
    await new Promise((r) => setTimeout(r, 300));
    expect(s.ends).toEqual([null]);
    expect(commands().some((c) => c.includes("exec sudo"))).toBe(false);
  });

  test("stop resolves after end, also when it has already ended", async () => {
    fakePi({ stream: "exit 0" });
    const s = start();
    await ended(s);
    await s.run.stop();
    expect(s.ends).toHaveLength(1);
  });
});
