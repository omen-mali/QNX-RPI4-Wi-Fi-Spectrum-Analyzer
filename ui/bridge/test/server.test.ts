import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import type { Frame, ServerMsg } from "../src/protocol.ts";
import { allowedOrigins } from "../src/config.ts";
import type { Reach } from "../src/reach.ts";
import { replaySource } from "../src/replay.ts";
import { startServer } from "../src/server.ts";
import { asCycle, handSource } from "./fixtures.ts";

const MAC = /[0-9a-f]{2}(:[0-9a-f]{2}){5}/i;
const REFUSAL =
  "Unsupported analyzer output: schema 2 (this UI reads schema 1). " +
  "Update rpi4-wsa-ui or pin the analyzer to a matching release.";

type Server = Awaited<ReturnType<typeof startServer>>;
let servers: Server[] = [];
let clients: WebSocket[] = [];
let dirs: string[] = [];

afterEach(async () => {
  for (const c of clients) c.terminate();
  await Promise.all(servers.map((s) => s.close()));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  servers = [];
  clients = [];
  dirs = [];
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "wsa-ui-"));
  dirs.push(d);
  return d;
}

// A raw request, so the path reaches the server exactly as written.
function rawGet(port: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    }).on("error", reject).end();
  });
}

const upgradeRequest = (port: string, path: string, origin: string) =>
  `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\n` +
  `Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
  `Sec-WebSocket-Version: 13\r\nOrigin: ${origin}\r\n\r\n`;

// Resolves with the response's status line, or "" when there is none.
function rawUpgrade(port: string, path: string, origin: string, reset = false): Promise<string> {
  return new Promise((resolve) => {
    const sock = tcpConnect(Number(port), "127.0.0.1", () => {
      sock.write(upgradeRequest(port, path, origin));
      if (reset) sock.resetAndDestroy();
    });
    sock.on("error", () => resolve(""));
    sock.on("close", () => resolve(""));
    sock.on("data", (d) => {
      resolve(String(d).split("\r\n")[0] ?? "");
      sock.destroy();
    });
  });
}

function abortedGet(port: string, path: string, early = false): Promise<string> {
  return new Promise((resolve) => {
    const sock = tcpConnect(Number(port), "127.0.0.1", () => {
      sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
      if (early) sock.destroy();
    });
    sock.once("data", (d) => {
      resolve(String(d).split("\r\n")[0] ?? "");
      sock.destroy();
    });
    sock.on("error", () => resolve(""));
    sock.on("close", () => resolve(""));
  });
}

const openFiles = () => readdirSync("/dev/fd").length;

async function start(staticDir: string | null = null) {
  const { source, runs } = handSource();
  const srv = await startServer({ port: 0, mode: "replay", staticDir, sources: { replay: source } });
  servers.push(srv);
  const run = runs[0]!;
  run.on.running();
  return { srv, port: new URL(srv.url).port, run, feed: (lines: string[]) => lines.forEach((l) => run.on.line(l)) };
}

type Client = { ws: WebSocket; frames: string[]; msgs: ServerMsg[]; until(n: number): Promise<ServerMsg[]> };

function connect(port: string, origin = `http://127.0.0.1:${port}`): Client {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin });
  clients.push(ws);
  ws.on("error", () => {}); // a refused upgrade errors, and tests assert on the response instead
  const frames: string[] = [];
  const msgs: ServerMsg[] = [];
  const waiters: (() => void)[] = [];
  ws.on("message", (data) => {
    frames.push(String(data));
    const frame = JSON.parse(String(data)) as Frame;
    msgs.push(...(Array.isArray(frame) ? frame : [frame]));
    waiters.forEach((w) => w());
  });
  const until = (n: number) =>
    new Promise<ServerMsg[]>((resolve, reject) => {
      const check = () => msgs.length >= n && resolve(msgs.slice(0, n));
      const closed = (code: number) => reject(new Error(`closed (${code}) after ${msgs.length} of ${n} messages`));
      waiters.push(check);
      ws.once("close", closed);
      check();
      if (ws.readyState === WebSocket.CLOSED) closed(1006);
    });
  return { ws, frames, msgs, until };
}

const HELLO = { t: "hello", mode: "replay", showNames: false, first: 0, run: "running", error: null };
const LIVE_HELLO = { ...HELLO, mode: "live", run: "idle" };
const LOST = "Lost the Pi. Check its power and network, then press Start.";

function handReach() {
  let report: ((r: Reach) => void) | undefined;
  let starts = 0;
  return {
    watchPi: (changed: (r: Reach) => void) => {
      starts++;
      report = changed;
      return () => (report = undefined);
    },
    report: (r: Reach) => report!(r),
    watching: () => report !== undefined,
    starts: () => starts,
  };
}

async function startLive({ hold = false } = {}) {
  const live = handSource({ hold });
  const replay = handSource();
  const reach = handReach();
  const srv = await startServer({
    port: 0, mode: "live", staticDir: null, sources: { live: live.source, replay: replay.source }, watchPi: reach.watchPi,
  });
  servers.push(srv);
  return { srv, port: new URL(srv.url).port, live, replay, reach };
}

const send = (c: Client, msg: unknown) => c.ws.send(JSON.stringify(msg));
const runs = (msgs: ServerMsg[]) => msgs.flatMap((m) => (m.t === "run" || m.t === "hello" ? [m.run] : []));
const events = (msgs: ServerMsg[]) => msgs.flatMap((m) => (m.t === "event" ? [m.e] : []));

describe("server", () => {
  test("a new client gets the backlog", async () => {
    const { port, feed } = await start();
    feed([...asCycle(3), ...asCycle(4)]);
    const msgs = await connect(port).until(1 + 88);
    expect(msgs[0]).toEqual(HELLO);
    expect(events(msgs).map((e) => ("cycle" in e ? e.cycle : null))).toEqual([
      ...Array<number>(44).fill(3),
      ...Array<number>(44).fill(4),
    ]);
  });

  test("the greeting is one frame, on connect and on a toggle", async () => {
    const { port, feed } = await start();
    feed(["{", ...asCycle(3)]);
    const c = connect(port);
    await c.until(46);
    expect(c.frames).toHaveLength(1);
    c.ws.send(JSON.stringify({ t: "showNames", on: true }));
    await c.until(92);
    expect(c.frames).toHaveLength(2);
  });

  test("a connected client gets new events", async () => {
    const { port, feed } = await start();
    const c = connect(port);
    await c.until(1);
    feed(asCycle(3));
    expect(events(await c.until(45))).toHaveLength(44);
  });

  test("no MAC-shaped token in any frame", async () => {
    const { port, feed } = await start();
    feed([...asCycle(3), '{"schema":1,"type":"dropped","count":1,"x":"02:00:00:00:00:09"}', ...asCycle(4)]);
    const c = connect(port);
    const msgs = await c.until(1 + 89);
    for (const f of c.frames) expect(f).not.toMatch(/[0-9a-f]{2}(:[0-9a-f]{2}){5}/i);
    const link = events(msgs).find((e) => e.type === "link");
    expect(link).toMatchObject({ ssid: "net-05", bssid: "AP-6" });
  });

  test("toggle resends the backlog in the new form", async () => {
    const { port, feed } = await start();
    feed(asCycle(3));
    const a = connect(port);
    const b = connect(port);
    await Promise.all([a.until(45), b.until(45)]);
    a.ws.send(JSON.stringify({ t: "showNames", on: true }));
    for (const c of [a, b]) {
      const msgs = (await c.until(90)).slice(45);
      expect(msgs[0]).toEqual({ ...HELLO, showNames: true });
      expect(events(msgs).find((e) => e.type === "link")).toMatchObject({ ssid: "net-06", bssid: "AP-6" });
    }
  });

  test("refuses another schema", async () => {
    const { port, feed, run } = await start();
    const c = connect(port);
    await c.until(1);
    feed(['{"schema":2,"type":"scan"}']);
    const refused = { t: "refused", message: REFUSAL };
    expect((await c.until(4)).slice(1)).toEqual([
      refused,
      { t: "run", run: "stopping", error: null },
      { t: "run", run: "idle", error: null },
    ]);
    expect(run.stops).toBe(1);
    expect(await connect(port).until(2)).toEqual([{ ...HELLO, run: "idle" }, refused]);
  });

  test("a new client gets the run and its error", async () => {
    const { port, run } = await start();
    const c = connect(port);
    expect((await c.until(1))[0]).toEqual(HELLO);
    run.end("no events");
    expect((await c.until(2))[1]).toEqual({ t: "run", run: "idle", error: "no events" });
    expect((await connect(port).until(1))[0]).toEqual({ ...HELLO, run: "idle", error: "no events" });
  });

  test("an error carries no raw MAC, sent or in a greeting", async () => {
    const { port, run } = await start();
    const c = connect(port);
    await c.until(1);
    run.end("no events this UI reads in cap-02:00:00:00:00:42.jsonl");
    await c.until(2);
    const later = connect(port);
    await later.until(1);
    expect(later.msgs[0]).toMatchObject({ error: "no events this UI reads in cap-AP-1.jsonl" });
    expect(JSON.stringify([c.frames, later.frames])).not.toMatch(MAC);
  });

  test("a client that joins after the backlog overflowed gets its number", async () => {
    const { port, feed } = await start();
    feed(Array.from({ length: 2001 }, (_, i) => `{"schema":1,"type":"dropped","count":${i + 1}}`));
    const msgs = await connect(port).until(1 + 2000);
    expect(msgs[0]).toEqual({ ...HELLO, first: 1 });
    expect(msgs[1]).toMatchObject({ t: "event", e: { count: 2 } });
  });

  test("opened in live, it waits for start", async () => {
    const { source, runs } = handSource();
    const srv = await startServer({ port: 0, mode: "live", staticDir: null, sources: { live: source } });
    servers.push(srv);
    expect((await connect(new URL(srv.url).port).until(1))[0]).toEqual({ ...HELLO, mode: "live", run: "idle" });
    expect(runs).toHaveLength(0);
  });

  describe("live mode", () => {
    test("start, stop and mode reach the controller", async () => {
      const { port, live, replay } = await startLive();
      const c = connect(port);
      await c.until(1);
      send(c, { t: "start" });
      await vi.waitFor(() => expect(live.runs).toHaveLength(1));
      live.runs[0]!.on.running();
      send(c, { t: "stop" });
      await vi.waitFor(() => expect(live.runs[0]!.stops).toBe(1));
      send(c, { t: "mode", mode: "replay" });
      await vi.waitFor(() => expect(c.msgs.findLast((m) => m.t === "hello")).toMatchObject({ mode: "replay", run: "starting" }));
      expect(replay.runs).toHaveLength(1);
      expect(runs(c.msgs)).toEqual(["idle", "starting", "running", "stopping", "idle", "starting"]);
    });

    test("start and stop leave a replay alone", async () => {
      const { port, live, replay } = await startLive();
      const c = connect(port);
      await c.until(1);
      send(c, { t: "mode", mode: "replay" });
      await vi.waitFor(() => expect(replay.runs).toHaveLength(1));
      for (const t of ["stop", "start"]) send(c, { t });
      send(c, { t: "showNames", on: true }); // answered after them
      await vi.waitFor(() => expect(c.msgs.at(-1)).toMatchObject({ t: "hello", showNames: true, run: "starting" }));
      expect([live.runs.length, replay.runs.length, replay.runs[0]!.stops]).toEqual([0, 1, 0]);
    });

    test("ignores an unknown mode", async () => {
      const { port, live, replay } = await startLive();
      const c = connect(port);
      await c.until(1);
      for (const mode of ["other", "__proto__", "toString", 1, null]) send(c, { t: "mode", mode });
      send(c, { t: "mode" });
      send(c, { t: "start" });
      await vi.waitFor(() => expect(live.runs).toHaveLength(1));
      expect([replay.runs.length, c.msgs.filter((m) => m.t === "hello").length]).toEqual([0, 2]);
      expect(c.ws.readyState).toBe(WebSocket.OPEN);
    });

    test("switching mode greets every client again", async () => {
      const { port } = await startLive();
      const a = connect(port);
      const b = connect(port);
      await Promise.all([a.until(1), b.until(1)]);
      send(a, { t: "mode", mode: "replay" });
      for (const c of [a, b]) expect((await c.until(2))[1]).toEqual({ ...HELLO, run: "starting" });
      send(b, { t: "mode", mode: "live" });
      for (const c of [a, b]) expect((await c.until(5)).slice(2)).toEqual([
        { t: "run", run: "stopping", error: null },
        { t: "run", run: "idle", error: null },
        LIVE_HELLO,
      ]);
    });

    test("the Pi's reach and version go to every client, and into a greeting", async () => {
      const { srv, port, reach } = await startLive();
      const a = connect(port);
      expect(await a.until(1)).toEqual([LIVE_HELLO]);
      reach.report({ online: true, latencyMs: 7 });
      expect((await a.until(2))[1]).toEqual({ t: "pi", online: true, latencyMs: 7, version: null });
      srv.setPiVersion("2.0.0");
      expect((await a.until(3))[2]).toEqual({ t: "pi", online: true, latencyMs: 7, version: "2.0.0" });
      expect(await connect(port).until(2)).toEqual([LIVE_HELLO, { t: "pi", online: true, latencyMs: 7, version: "2.0.0" }]);
      reach.report({ online: false, latencyMs: null });
      expect((await a.until(4))[3]).toEqual({ t: "pi", online: false, latencyMs: null, version: "2.0.0" });
    });

    test("a version isn't reach: it waits for a probe, which a proxy never gives", async () => {
      const { srv, port, reach } = await startLive();
      const c = connect(port);
      await c.until(1);
      srv.setPiVersion("2.0.0");
      await new Promise((r) => setTimeout(r, 50));
      expect(await connect(port).until(1)).toEqual([LIVE_HELLO]);
      expect(c.msgs).toEqual([LIVE_HELLO]);
      reach.report({ online: true, latencyMs: 7 });
      expect((await c.until(2))[1]).toEqual({ t: "pi", online: true, latencyMs: 7, version: "2.0.0" });
      srv.setPiVersion(null);
      expect((await c.until(3))[2]).toEqual({ t: "pi", online: true, latencyMs: 7, version: null });
    });

    test("a version after an offline report counts misses afresh, and the run goes on", async () => {
      const { srv, port, live, reach } = await startLive();
      const c = connect(port);
      await c.until(1);
      reach.report({ online: false, latencyMs: null });
      send(c, { t: "start" });
      await vi.waitFor(() => expect(live.runs).toHaveLength(1));
      srv.setPiVersion("2.0.0");
      await new Promise((r) => setTimeout(r, 50));
      expect(runs(c.msgs).at(-1)).toBe("starting");
      // Afresh, so three new misses say offline again.
      expect([reach.starts(), reach.watching()]).toEqual([2, true]);
    });

    test("a lost Pi leaves a stop under way to end by itself", async () => {
      const { port, live, reach } = await startLive({ hold: true });
      const c = connect(port);
      await c.until(1);
      send(c, { t: "start" });
      await vi.waitFor(() => expect(live.runs).toHaveLength(1));
      live.runs[0]!.on.running();
      send(c, { t: "stop" });
      await vi.waitFor(() => expect(live.runs[0]!.stops).toBe(1));
      reach.report({ online: false, latencyMs: null });
      await new Promise((r) => setTimeout(r, 50));
      expect(runs(c.msgs).at(-1)).toBe("stopping");
      live.runs[0]!.end();
      await vi.waitFor(() => expect(c.msgs.at(-1)).toEqual({ t: "run", run: "idle", error: null }));
    });

    test("closing with pages open doesn't start the monitor again", async () => {
      const { srv, port, reach } = await startLive();
      const [a, b] = [connect(port), connect(port)];
      await Promise.all([a.until(1), b.until(1)]);
      servers = servers.filter((s) => s !== srv);
      const gone = Promise.all([a, b].map((c) => new Promise((r) => c.ws.once("close", r))));
      await srv.close();
      await gone;
      await new Promise((r) => setTimeout(r, 50));
      expect([reach.starts(), reach.watching()]).toEqual([1, false]);
    });

    test("a stopped monitor's reach isn't in a later greeting", async () => {
      const { port, reach } = await startLive();
      const a = connect(port);
      await a.until(1);
      reach.report({ online: true, latencyMs: 7 });
      await a.until(2);
      a.ws.close();
      await vi.waitFor(() => expect(reach.watching()).toBe(false));
      const b = connect(port);
      await b.until(1);
      // The greeting is one frame, so a pi in it would be here.
      expect(b.msgs).toEqual([LIVE_HELLO]);
    });

    test("replay's greeting has no Pi", async () => {
      const { port, reach } = await startLive();
      const c = connect(port);
      await c.until(1);
      reach.report({ online: true, latencyMs: 7 });
      await c.until(2);
      send(c, { t: "mode", mode: "replay" });
      expect((await c.until(3))[2]).toMatchObject({ t: "hello", mode: "replay" });
      await new Promise((r) => setTimeout(r, 50));
      expect(c.msgs.slice(3).filter((m) => m.t === "pi")).toEqual([]);
    });

    test("the monitor runs while a page is connected or a run is active, in live mode only", async () => {
      const { port, live, reach } = await startLive();
      expect(reach.watching()).toBe(false);
      const c = connect(port);
      await c.until(1);
      expect(reach.watching()).toBe(true);
      send(c, { t: "start" });
      await vi.waitFor(() => expect(live.runs).toHaveLength(1));
      c.ws.close();
      await new Promise((r) => setTimeout(r, 50));
      expect(reach.watching()).toBe(true);
      live.runs[0]!.end();
      expect(reach.watching()).toBe(false);
      const e = connect(port);
      await e.until(1);
      expect(reach.watching()).toBe(true);
      e.ws.close();
      await vi.waitFor(() => expect(reach.watching()).toBe(false));
      const d = connect(port);
      await d.until(1);
      send(d, { t: "mode", mode: "replay" });
      await d.until(2);
      expect(reach.watching()).toBe(false);
    });

    test("a lost Pi ends the run", async () => {
      const { port, live, reach } = await startLive();
      const c = connect(port);
      await c.until(1);
      reach.report({ online: false, latencyMs: null }); // while idle, nothing to end
      send(c, { t: "start" });
      await vi.waitFor(() => expect(live.runs).toHaveLength(1));
      live.runs[0]!.on.running();
      reach.report({ online: false, latencyMs: null });
      await vi.waitFor(() => expect(c.msgs.at(-1)).toEqual({ t: "run", run: "idle", error: LOST }));
      expect(c.msgs.some((m) => m.t === "run" && m.error !== null && m.error !== LOST)).toBe(false);
    });
  });

  test("no page can frame it", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "index.html"), "page");
    writeFileSync(join(dir, "a.js"), "js");
    const { srv } = await start(dir);
    for (const path of ["/", "/a.js", "/missing.js"]) {
      const res = await fetch(`${srv.url}${path}`);
      expect(res.headers.get("content-security-policy"), path).toBe("frame-ancestors 'none'");
    }
  });

  test("drops a client that stops reading", async () => {
    const { port, feed } = await start();
    const slow = connect(port);
    const good = connect(port);
    await Promise.all([slow.until(1), good.until(1)]);
    (slow.ws as unknown as { _socket: { pause(): void } })._socket.pause();
    // 100 KB each, 24 MB in all: past the 8 MB a client may have queued, and past the socket buffers.
    const big = (i: number) => `{"schema":1,"type":"scan_failed","cycle":${i},"reason":"${"x".repeat(100_000)}"}`;
    // One at a time, as lines come from a pipe, so a client that reads keeps up.
    for (let i = 0; i < 240; i++) {
      feed([big(i)]);
      await new Promise((r) => setTimeout(r, 1));
    }
    expect((await good.until(241)).at(-1)).toMatchObject({ e: { cycle: 239 } });
    const closed = new Promise((r) => slow.ws.once("close", r));
    (slow.ws as unknown as { _socket: { resume(): void } })._socket.resume();
    await closed;
    expect(slow.msgs.length).toBeLessThan(241);
  }, 20_000);

  test("close waits for the source to end", async () => {
    const { source, runs } = handSource({ hold: true });
    const srv = await startServer({ port: 0, mode: "replay", staticDir: null, sources: { replay: source } });
    let closed = false;
    const closing = srv.close().then(() => (closed = true));
    try {
      await new Promise((r) => setTimeout(r, 50));
      expect([closed, runs[0]!.stops]).toEqual([false, 1]);
    } finally {
      runs[0]!.end();
      await closing;
    }
  });

  test("close stops the source, once", async () => {
    for (const refusedFirst of [false, true]) {
      const { srv, run, feed } = await start();
      if (refusedFirst) feed(['{"schema":2,"type":"scan"}']);
      servers = servers.filter((s) => s !== srv);
      await srv.close();
      expect(run.stops).toBe(1);
    }
  });

  test("listens on loopback only", async () => {
    const { srv } = await start();
    expect(srv.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(srv.address).toBe("127.0.0.1");
  });

  test("refuses a foreign origin", async () => {
    const { port } = await start();
    for (const origin of ["http://evil.example", `http://127.0.0.1:${Number(port) + 1}`, ""]) {
      const c = connect(port, origin);
      const status = await new Promise<number>((resolve) =>
        c.ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0)));
      expect(status, origin).toBe(403);
      expect(c.msgs).toHaveLength(0);
    }
    expect((await connect(port, `http://localhost:${port}`).until(1))[0]).toMatchObject({ t: "hello" });
  });

  test("serves the page", async () => {
    const dir = join(tempDir(), "dist");
    mkdirSync(dir);
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>t</title>");
    const { srv } = await start(dir);
    const res = await fetch(`${srv.url}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/html/);
    expect(await res.text()).toBe("<!doctype html><title>t</title>");
    expect((await fetch(`${srv.url}/missing.js`)).status).toBe(404);
    for (const method of ["HEAD", "POST"]) expect((await fetch(`${srv.url}/`, { method })).status, method).toBe(404);
  });

  test("serves the page's assets with their types", async () => {
    const dir = tempDir();
    const types = { "a.js": /^text\/javascript/, "a.css": /^text\/css/, "a.woff2": /^font\/woff2$/, "a.svg": /^image\/svg\+xml$/ };
    for (const name of Object.keys(types)) writeFileSync(join(dir, name), name);
    const { srv } = await start(dir);
    for (const [name, type] of Object.entries(types)) {
      const res = await fetch(`${srv.url}/${name}`);
      expect(res.status, name).toBe(200);
      expect(res.headers.get("content-type"), name).toMatch(type);
      expect(await res.text()).toBe(name);
    }
  });

  test("a cancelled download closes its file", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "big.js"), Buffer.alloc(8 * 1024 * 1024, 0x20));
    const { port } = await start(dir);
    const before = openFiles();
    const statuses = await Promise.all(Array.from({ length: 20 }, () => abortedGet(port, "/big.js")));
    expect(new Set(statuses)).toEqual(new Set(["HTTP/1.1 200 OK"]));
    await new Promise((r) => setTimeout(r, 200));
    expect(openFiles()).toBeLessThanOrEqual(before + 2);
  });

  test("never serves a file outside the page folder", async () => {
    const parent = tempDir();
    const dir = join(parent, "dist");
    mkdirSync(dir);
    writeFileSync(join(parent, "outside.js"), "secret");
    const { port } = await start(dir);
    expect(await rawGet(port, "/..%2foutside.js")).toBe(404);
    expect(await rawGet(port, "/%2e%2e%2foutside.js")).toBe(404);
  });

  // Root opens a mode-000 file anyway.
  test.skipIf(process.getuid?.() === 0)("an unreadable file is a 404, and the bridge keeps serving", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "index.html"), "ok");
    writeFileSync(join(dir, "locked.js"), "x");
    chmodSync(join(dir, "locked.js"), 0);
    const { port, srv } = await start(dir);
    expect(await rawGet(port, "/locked.js")).toBe(404);
    expect((await fetch(`${srv.url}/`)).status).toBe(200);
  });

  test("live events are masked too", async () => {
    const { port, feed } = await start();
    const c = connect(port);
    await c.until(1);
    feed(asCycle(3));
    const msgs = await c.until(45);
    for (const f of c.frames) expect(f).not.toMatch(MAC);
    expect(events(msgs).find((e) => e.type === "link")).toMatchObject({ ssid: "net-05", bssid: "AP-6" });
  });

  test("a client that connects while names are shown gets them", async () => {
    const { port, feed } = await start();
    feed(asCycle(3));
    const a = connect(port);
    await a.until(45);
    a.ws.send(JSON.stringify({ t: "showNames", on: true }));
    await a.until(90);
    const b = connect(port);
    const msgs = await b.until(45);
    expect(msgs[0]).toEqual({ ...HELLO, showNames: true });
    expect(events(msgs).find((e) => e.type === "link")).toMatchObject({ ssid: "net-06" });
    feed(asCycle(4));
    for (const [c, n] of [[a, 134], [b, 89]] as const) {
      expect(events((await c.until(n)).slice(n - 44)).find((e) => e.type === "link")).toMatchObject({ ssid: "net-06" });
    }
  });

  test("hiding names again remasks everything", async () => {
    const { port, feed } = await start();
    feed(asCycle(3));
    const c = connect(port);
    await c.until(45);
    c.ws.send(JSON.stringify({ t: "showNames", on: true }));
    await c.until(90);
    c.ws.send(JSON.stringify({ t: "showNames", on: false }));
    const back = (await c.until(135)).slice(90);
    expect(back[0]).toEqual(HELLO);
    expect(events(back).find((e) => e.type === "link")).toMatchObject({ ssid: "net-05" });
    feed(asCycle(4));
    expect(events((await c.until(179)).slice(135)).find((e) => e.type === "link")).toMatchObject({ ssid: "net-05" });
    expect((await connect(port).until(1))[0]).toEqual(HELLO);
  });

  test("allows the page's origin on any port", () => {
    expect(allowedOrigins(8787)).toEqual(["http://127.0.0.1:8787", "http://localhost:8787"]);
    expect(allowedOrigins(80)).toEqual(["http://127.0.0.1", "http://localhost"]);
  });

  test("refuses another path from the page's origin", async () => {
    const { port } = await start();
    const origin = `http://127.0.0.1:${port}`;
    for (const path of ["/other", "//", "/ws/x"]) {
      expect(await rawUpgrade(port, path, origin), path).toBe("HTTP/1.1 403 Forbidden");
    }
    expect(await rawUpgrade(port, "/ws", origin)).toBe("HTTP/1.1 101 Switching Protocols");
  });

  test("ignores a names toggle that isn't a boolean", async () => {
    const { port, feed } = await start();
    feed(asCycle(3));
    const c = connect(port);
    await c.until(45);
    c.ws.send(JSON.stringify({ t: "showNames", on: "false" }));
    expect((await connect(port).until(1))[0]).toEqual(HELLO);
    expect(c.msgs).toHaveLength(45);
  });

  test("closes while a refused client holds its side open", async () => {
    const { port, srv } = await start();
    const sock = tcpConnect({ port: Number(port), host: "127.0.0.1", allowHalfOpen: true });
    sock.on("error", () => {});
    sock.resume();
    sock.write(upgradeRequest(port, "/nope", `http://127.0.0.1:${port}`));
    await new Promise((r) => sock.once("end", r));
    servers = servers.filter((s) => s !== srv);
    const closing = srv.close();
    const closed = await Promise.race([
      closing.then(() => true),
      new Promise((r) => setTimeout(() => r(false), 1000)),
    ]);
    sock.destroy();
    await closing;
    expect(closed).toBe(true);
  });

  describe("survives a hostile client", () => {
    const alive = async (port: string) =>
      expect((await connect(port).until(1))[0]).toMatchObject({ t: "hello" });

    test("an upgrade to an unparsable path", async () => {
      const { port } = await start();
      await rawUpgrade(port, "//", "http://evil.example");
      await alive(port);
    });

    test("downloads cancelled before the file opens", async () => {
      const dir = tempDir();
      writeFileSync(join(dir, "big.js"), Buffer.alloc(1024 * 1024, 0x20));
      const { port } = await start(dir);
      const before = openFiles();
      // Paced so the accept queue keeps up and the check below can connect.
      for (let round = 0; round < 6; round++) {
        await Promise.all(Array.from({ length: 50 }, () => abortedGet(port, "/big.js", true)));
        await new Promise((r) => setTimeout(r, 20));
      }
      await alive(port);
      await new Promise((r) => setTimeout(r, 200));
      expect(openFiles()).toBeLessThanOrEqual(before + 2);
    });

    test("a refused upgrade that resets", async () => {
      const { port } = await start();
      await Promise.all(Array.from({ length: 20 }, () => rawUpgrade(port, "/ws", "http://evil.example", true)));
      await alive(port);
    });

    test("messages that aren't objects", async () => {
      const { port } = await start();
      const c = connect(port);
      await c.until(1);
      for (const m of ["null", "42", "[]", '"x"', '{"t":"showNames"}']) c.ws.send(m);
      await alive(port);
      expect(c.ws.readyState).toBe(WebSocket.OPEN);
    });

    test("a malformed frame closes only that client", async () => {
      const { port, feed } = await start();
      const bad = connect(port);
      const good = connect(port);
      await Promise.all([bad.until(1), good.until(1)]);
      // FIN + reserved opcode 3, masked, empty payload.
      (bad.ws as unknown as { _socket: { write(b: Buffer): void } })._socket.write(
        Buffer.from([0x83, 0x80, 0, 0, 0, 0]));
      await new Promise((r) => bad.ws.once("close", r));
      feed(asCycle(3));
      expect(events(await good.until(45))).toHaveLength(44);
    });
  });

  describe("with the real replay", () => {
    const serve = async (lines: string[], opts: { periodMs: number; loop: boolean }) => {
      const srv = await startServer({
        port: 0, mode: "replay", staticDir: null, sources: { replay: replaySource(lines, "cap.jsonl", opts) },
      });
      servers.push(srv);
      return new URL(srv.url).port;
    };

    test("a new client gets the cycles replayed so far", async () => {
      const port = await serve([...asCycle(3), ...asCycle(4)], { periodMs: 20, loop: false });
      await new Promise((r) => setTimeout(r, 100));
      expect(events(await connect(port).until(1 + 88))).toHaveLength(88);
    });

    test("a refused schema stops the replay", async () => {
      const port = await serve(['{"schema":2,"type":"scan"}', ...asCycle(3)], { periodMs: 20, loop: true });
      await new Promise((r) => setTimeout(r, 150));
      expect(await connect(port).until(2)).toMatchObject([{ t: "hello", run: "idle" }, { t: "refused" }]);
    });
  });
});
