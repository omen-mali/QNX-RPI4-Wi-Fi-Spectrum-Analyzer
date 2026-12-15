import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import type { Frame, ServerMsg } from "../src/protocol.ts";
import { EVENT, fakePi, LOG, RUNS, SHUTDOWN } from "./fakePi.ts";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const FIXTURES = join(REPO, "fixtures", "jsonl");

// The bridge's code without this checkout's ui.env, whose settings could reach a real Pi.
function copyRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "wsa-ui-main-"));
  cpSync(join(REPO, "bridge", "src"), join(root, "bridge", "src"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  symlinkSync(join(REPO, "node_modules"), join(root, "node_modules"));
  return root;
}
const ROOT = copyRoot();
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

let dirs: string[] = [];
let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  for (const c of cleanups) c();
  dirs = [];
  cleanups = [];
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

// Keeps the child clear of ambient WSA_* settings.
async function runMain(root: string, port: number, env: Record<string, string> = {}, readyMs = 3000) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("WSA_")));
  const child = spawn(process.execPath, [join(root, "bridge", "src", "main.ts")], {
    env: { ...clean, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let said = "";
  child.stderr.on("data", (d) => (said += String(d)));
  const exited = new Promise<{ code: number | null; signal: string | null }>((r) =>
    child.once("exit", (code, signal) => r({ code, signal })));
  // A failed test still takes its main with it.
  cleanups.push(() => child.exitCode === null && child.signalCode === null && child.kill("SIGKILL"));
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no startup line in ${readyMs} ms`)), readyMs);
      child.stdout.on("data", (d) => String(d).includes(`127.0.0.1:${port}`) && resolve());
      child.once("exit", () => reject(new Error("main exited early")));
      exited.finally(() => clearTimeout(timer));
    });
  } catch (e) {
    child.kill("SIGKILL");
    await exited;
    throw e;
  }
  return { child, exited, stderr: () => said };
}

// Fails if done is still false after 1 s.
function watch(port: number, done: (msgs: ServerMsg[]) => boolean): Promise<ServerMsg[]> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` });
  const msgs: ServerMsg[] = [];
  return new Promise<ServerMsg[]>((resolve, reject) => {
    ws.on("error", reject);
    ws.on("message", (data) => {
      const frame = JSON.parse(String(data)) as Frame;
      msgs.push(...(Array.isArray(frame) ? frame : [frame]));
      if (done(msgs)) resolve(msgs.slice());
    });
    setTimeout(() => reject(new Error(`${msgs.length} messages in 1 s`)), 1000);
  }).finally(() => ws.terminate());
}

const analyses = (msgs: ServerMsg[]) => msgs.filter((m) => m.t === "event" && m.e.type === "analysis").length;

test.each(["SIGTERM", "SIGINT"] as const)("main replays at WSA_REPLAY_PERIOD_MS and exits 0 on %s", async (sig) => {
  const port = await freePort();
  const { child, exited } = await runMain(ROOT, port, {
    WSA_UI_PORT: String(port),
    WSA_REPLAY: join(FIXTURES, "basic-cycle.jsonl"),
    WSA_REPLAY_PERIOD_MS: "50",
  });
  try {
    // Three cycles inside 1 s means the 50 ms period, not the 10 s default.
    expect(analyses(await watch(port, (m) => analyses(m) === 3))).toBe(3);
  } finally {
    child.kill(sig);
  }
  expect(await exited).toEqual({ code: 0, signal: null });
});

test("main reads ui.env, plays WSA_REPLAY and serves web/dist", async () => {
  const root = copyRoot();
  dirs.push(root);
  const edge = readFileSync(join(FIXTURES, "edge-cycle.jsonl"), "utf8").split("\n");
  mkdirSync(join(root, "captures"));
  writeFileSync(join(root, "captures", "edge.jsonl"), [edge[0], "   ", ...edge.slice(1)].join("\r\n"));
  mkdirSync(join(root, "web", "dist"), { recursive: true });
  writeFileSync(join(root, "web", "dist", "index.html"), "page");
  const port = await freePort();
  writeFileSync(join(root, "ui.env"), `WSA_UI_PORT=${port}\nWSA_REPLAY=captures/edge.jsonl\nWSA_REPLAY_PERIOD_MS=50\n`);

  const { child, exited } = await runMain(root, port);
  try {
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("page");
    // The whitespace-only line counts as skipped, once per lap.
    const msgs = await watch(port, (m) => m.some((x) => x.t === "skipped"));
    expect(msgs.find((m) => m.t === "event")).toMatchObject({ e: { type: "scan", cycle: 1099511627776 } });
    expect(msgs.find((m) => m.t === "skipped")).toMatchObject({ t: "skipped", count: expect.any(Number) });
  } finally {
    child.kill("SIGTERM");
  }
  expect((await exited).code).toBe(0);
});

test("main names a capture it can't read anything in", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsa-ui-main-"));
  dirs.push(root);
  writeFileSync(join(root, "junk.jsonl"), "not json\n");
  const port = await freePort();
  const { child, exited } = await runMain(ROOT, port, { WSA_UI_PORT: String(port), WSA_REPLAY: join(root, "junk.jsonl") });
  try {
    const msgs = await watch(port, (m) => m.some((x) => (x.t === "hello" || x.t === "run") && x.error !== null));
    // The name only: a full path would put the user's folders on the page.
    expect(msgs.findLast((m) => m.t === "hello" || m.t === "run")).toMatchObject({
      run: "idle", error: "no events this UI reads in junk.jsonl",
    });
  } finally {
    child.kill("SIGTERM");
  }
  expect((await exited).code).toBe(0);
});

test("a failed start kills main", async () => {
  const port = await freePort();
  const env = { WSA_UI_PORT: String(port), WSA_REPLAY: join(FIXTURES, "basic-cycle.jsonl") };
  // Waits for a startup line that names another port, so it never comes.
  await expect(runMain(ROOT, port + 1, env, 500)).rejects.toThrow("no startup line in 500 ms");
  await new Promise<void>((resolve, reject) => {
    const s = createServer().once("error", reject).listen(port, "127.0.0.1", () => s.close(() => resolve()));
  });
});

describe("main explains a bad start in one line", () => {
  const fails = (env: Record<string, string>) => {
    const r = spawnSync(process.execPath, [join(ROOT, "bridge", "src", "main.ts")], {
      env: { PATH: process.env.PATH, WSA_REPLAY: join(FIXTURES, "basic-cycle.jsonl"), ...env }, encoding: "utf8", timeout: 4000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    return r.stderr;
  };

  test("a port in use", async () => {
    const taken = createServer();
    const port = await new Promise<number>((resolve) =>
      taken.listen(0, "127.0.0.1", () => resolve((taken.address() as { port: number }).port)));
    try {
      expect(fails({ WSA_UI_PORT: String(port) })).toMatch(new RegExp(`port ${port} is in use.*WSA_UI_PORT`));
    } finally {
      taken.close();
    }
  });

  test("a missing capture", () => {
    expect(fails({ WSA_REPLAY: "/no/such.jsonl" })).toMatch(/\/no\/such\.jsonl.*WSA_REPLAY/);
  });

  test("a bad setting", () => {
    expect(fails({ WSA_UI_PORT: "80a" })).toContain("WSA_UI_PORT must be an integer from 1 to 65535");
  });

  test("a bad Pi setting", () => {
    expect(fails({ WSA_PI: "qnxpi" })).toContain("WSA_PI must be user@host");
  });
});

describe("live", () => {
  // A fake Pi whose SSH port answers, so the run isn't lost.
  const pi = async (o: Parameters<typeof fakePi>[0] = {}) => {
    let probes = 0;
    const sshd = createServer((c) => (probes++, c.destroy()));
    const port = await new Promise<number>((r) => sshd.listen(0, "127.0.0.1", () => r((sshd.address() as { port: number }).port)));
    const f = fakePi({ ...o, port });
    cleanups.push(() => {
      f.remove();
      sshd.close();
    });
    return { ...f, probes: () => probes };
  };
  const env = (port: number, path: string, more: Record<string, string> = {}) => ({
    WSA_UI_PORT: String(port), WSA_REPLAY: join(FIXTURES, "basic-cycle.jsonl"), PATH: path, ...more,
  });
  const PI = { WSA_PI: "me@192.0.2.1", WSA_IFACE: "bcm0", WSA_COUNTRY: "" };

  function page(port: number) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` });
    const msgs: ServerMsg[] = [];
    ws.on("message", (data) => {
      const frame = JSON.parse(String(data)) as Frame;
      msgs.push(...(Array.isArray(frame) ? frame : [frame]));
    });
    cleanups.push(() => ws.terminate());
    const opened = new Promise((r) => ws.once("open", r));
    return {
      close: () => ws.close(),
      msgs,
      send: async (m: unknown) => (await opened, ws.send(JSON.stringify(m))),
      until: (ok: (m: ServerMsg[]) => boolean) => vi.waitFor(() => expect(ok(msgs)).toBe(true), { timeout: 8000, interval: 20 }),
    };
  }
  const running = (m: ServerMsg[]) => m.some((x) => x.t === "run" && x.run === "running");
  const probed = (m: ServerMsg[]) => m.some((x) => x.t === "pi" && typeof x.latencyMs === "number");

  test("opens in live when a Pi is configured, else in replay", async () => {
    const f = await pi();
    for (const [more, mode] of [[PI, "live"], [{}, "replay"]] as const) {
      const port = await freePort();
      const { child, exited } = await runMain(ROOT, port, env(port, f.path, more));
      try {
        const p = page(port);
        await p.until((m) => m.length > 0);
        expect(p.msgs[0]).toMatchObject({ t: "hello", mode });
      } finally {
        child.kill("SIGTERM");
      }
      expect((await exited).code).toBe(0);
    }
  }, 20_000);

  test.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("%s stops the live run, then main exits 0", async (sig) => {
    // Slow to stop, so a second signal comes while the first is still at work.
    const f = await pi({ stream: RUNS.replace("trap 'echo", "trap 'sleep 0.5; echo") });
    const port = await freePort();
    const { child, exited } = await runMain(ROOT, port, env(port, f.path, PI));
    const p = page(port);
    try {
      await p.send({ t: "start" });
      // The event comes in a frame of its own, after running.
      await p.until((m) => running(m) && m.some((x) => x.t === "event" && x.e.type === "dropped"));
      await p.until((m) => probed(m) && m.some((x) => x.t === "pi" && x.online && x.version === "2.0.0"));
    } finally {
      // As under npm start, which passes on the terminal's Ctrl-C: one press, two
      // signals. Apart, so they aren't merged into one.
      child.kill(sig);
      await new Promise((r) => setTimeout(r, 100));
      child.kill(sig);
    }
    expect(await exited).toEqual({ code: 0, signal: null });
    const stream = readFileSync(join(f.d, "stream"), "utf8").trim();
    expect(f.kills()).toEqual([`kill -s INT ${stream}`]);
    expect(p.msgs).toContainEqual({ t: "event", e: JSON.parse(SHUTDOWN) });
  }, 20_000);

  test("a second SIGINT exits at once, and takes the stream with it", async () => {
    // Deaf to both signals, and gone by itself after 5 s.
    const f = await pi({ stream: `trap '' INT TERM; echo '${EVENT}'; i=0; while [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done` });
    const port = await freePort();
    const { child, exited, stderr } = await runMain(ROOT, port, env(port, f.path, PI));
    const p = page(port);
    await p.send({ t: "start" });
    await p.until(running);
    const stream = Number(readFileSync(join(f.d, "stream"), "utf8"));
    child.kill("SIGINT");
    const t1 = Date.now();
    await vi.waitFor(() => expect(f.kills()).toHaveLength(1), { timeout: 3000, interval: 20 });
    // A second press, not npm passing on the first.
    await new Promise((r) => setTimeout(r, Math.max(0, t1 + 600 - Date.now())));
    const t0 = Date.now();
    child.kill("SIGINT");
    expect(await exited).toEqual({ code: 130, signal: null });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(stderr()).toContain("The analyzer may still be running on the Pi.");
    const alive = () => {
      try {
        return process.kill(stream, 0);
      } catch {
        return false;
      }
    };
    await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 1000, interval: 20 });
  }, 20_000);

  test("one SIGINT is enough for an analyzer that ignores every signal", async () => {
    const f = await pi({ stream: `trap '' INT TERM; echo '${EVENT}'; i=0; while [ $i -lt 300 ]; do sleep 0.05; i=$((i+1)); done` });
    const port = await freePort();
    const { child, exited, stderr } = await runMain(ROOT, port, env(port, f.path, PI));
    const p = page(port);
    await p.send({ t: "start" });
    await p.until(running);
    const t0 = Date.now();
    child.kill("SIGINT");
    expect(await exited).toEqual({ code: 0, signal: null });
    expect(Date.now() - t0).toBeLessThan(12_000);
    expect(f.kills().map((k) => k.split(" ")[2])).toEqual(["INT", "TERM"]);
    expect(stderr()).toContain("The analyzer may still be running on the Pi.");
  }, 25_000);

  test("an error names an AP as the events do", async () => {
    const ap = (mac: string) => `{"schema":1,"type":"ap","cycle":3,"bssid":"${mac}","ssid":"net-01","freq":2412,"ch":1,"band":"2.4","dbm":-45,"own":false,"same_radio":false,"same_router":false}`;
    const f = await pi({
      stream: `echo '${ap("02:00:00:00:00:0a")}'; echo '${ap("02:00:00:00:00:0b")}'; sleep 0.2; echo '${LOG} [ERROR] scan of 02:00:00:00:00:0b failed' >&2; exit 1`,
    });
    const port = await freePort();
    const { child, exited } = await runMain(ROOT, port, env(port, f.path, PI));
    try {
      const p = page(port);
      await p.send({ t: "start" });
      await p.until((m) => m.some((x) => x.t === "run" && x.error !== null));
      const label = p.msgs.flatMap((x) => (x.t === "event" && x.e.type === "ap" ? [x.e.bssid] : [])).at(-1);
      expect(label).toMatch(/^AP-\d+$/);
      expect(p.msgs.findLast((x) => x.t === "run")).toMatchObject({ error: `The analyzer stopped: scan of ${label} failed` });
    } finally {
      child.kill("SIGTERM");
    }
    await exited;
  }, 20_000);

  test("a Pi behind a proxy isn't probed", async () => {
    const f = await pi({ proxy: true, stream: `echo '${EVENT}'; exit 255` });
    const port = await freePort();
    const { child, exited } = await runMain(ROOT, port, env(port, f.path, PI));
    try {
      const p = page(port);
      await p.until((m) => m.length > 0);
      await new Promise((r) => setTimeout(r, 500));
      // The check's version says nothing about a Pi that then goes away.
      await p.send({ t: "start" });
      await p.until((m) => m.some((x) => x.t === "run" && x.error !== null));
      expect([f.probes(), p.msgs.filter((x) => x.t === "pi")]).toEqual([0, []]);
    } finally {
      child.kill("SIGTERM");
    }
    await exited;
  }, 20_000);

  test("a failed lookup of the Pi's port is tried again", async () => {
    const f = await pi({ findFails: 1 });
    const port = await freePort();
    const { child, exited } = await runMain(ROOT, port, env(port, f.path, PI));
    try {
      const p = page(port);
      await p.until(probed);
    } finally {
      child.kill("SIGTERM");
    }
    await exited;
  }, 20_000);

  test("a lookup that answers after its page closed starts no monitor", async () => {
    const f = await pi({ findSlow: true });
    const port = await freePort();
    const { child, exited } = await runMain(ROOT, port, env(port, f.path, PI));
    try {
      const p = page(port);
      await p.until((m) => m.length > 0);
      p.close();
      await new Promise((r) => setTimeout(r, 1000));
      expect(f.probes()).toBe(0);
    } finally {
      child.kill("SIGTERM");
    }
    await exited;
  }, 20_000);

  test("a lookup that fails after its page closed isn't tried again", async () => {
    const f = await pi({ findSlow: true, findFails: 1 });
    const port = await freePort();
    const { child, exited } = await runMain(ROOT, port, env(port, f.path, PI));
    try {
      const p = page(port);
      await p.until((m) => m.length > 0);
      p.close();
      // Past the 5 s a retry waits.
      await new Promise((r) => setTimeout(r, 6000));
      expect(f.calls().filter((c) => c[0] === "-G")).toHaveLength(1);
    } finally {
      child.kill("SIGTERM");
    }
    await exited;
  }, 20_000);

  test("a lookup that keeps failing is told once", async () => {
    const f = await pi({ findFails: 2 });
    const port = await freePort();
    const { child, exited, stderr } = await runMain(ROOT, port, env(port, f.path, PI));
    try {
      for (let i = 1; i <= 2; i++) {
        const p = page(port);
        await p.until((m) => m.length > 0);
        await vi.waitFor(() => expect(f.calls().filter((c) => c[0] === "-G")).toHaveLength(i), { timeout: 3000, interval: 20 });
        p.close();
        await new Promise((r) => setTimeout(r, 300));
      }
      const count = (s: string) => stderr().split(s).length - 1;
      expect([count("Could not resolve hostname"), count("can't watch the Pi yet")]).toEqual([1, 1]);
    } finally {
      child.kill("SIGTERM");
    }
    await exited;
  }, 20_000);
});
