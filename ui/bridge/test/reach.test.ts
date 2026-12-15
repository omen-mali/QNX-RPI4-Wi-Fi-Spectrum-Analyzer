import { connect, createServer, type Server, Socket } from "node:net";
import { afterEach, expect, test, vi } from "vitest";
import { type Reach, watchReach } from "../src/reach.ts";

// Counts the probes, and can give one that never connects.
vi.mock("node:net", async (original) => {
  const m = await original<typeof import("node:net")>();
  return { ...m, connect: vi.fn(m.connect) };
});
const probes = () => vi.mocked(connect).mock.calls.length;

let stops: (() => void)[] = [];
let servers: Server[] = [];
afterEach(async () => {
  vi.mocked(connect).mockReset(); // back to the real connect
  for (const s of stops) s();
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  stops = [];
  servers = [];
});

const listen = (port = 0) =>
  new Promise<number>((resolve) => {
    const s = createServer((c) => c.destroy()).listen(port, "127.0.0.1", () => resolve((s.address() as { port: number }).port));
    servers.push(s);
  });
const unlisten = () => new Promise((r) => servers.pop()!.close(r));

// Nothing listens there, so a connect is refused at once.
const closedPort = async () => {
  const port = await listen();
  await unlisten();
  return port;
};

const EVERY = 100;
function watch(port: number) {
  const seen: Reach[] = [];
  const stop = watchReach({ host: "127.0.0.1", port }, (r) => seen.push(r), { everyMs: EVERY, timeoutMs: 200 });
  stops.push(stop);
  return { seen, stop };
}

const WAIT = { timeout: 3000, interval: 10 };
const OFFLINE = { online: false, latencyMs: null };

test("online with a latency against a listener", async () => {
  const w = watch(await listen());
  await vi.waitFor(() => expect(w.seen.length).toBeGreaterThan(0), WAIT);
  expect(w.seen[0]).toEqual({ online: true, latencyMs: expect.any(Number) });
  expect(Number.isInteger(w.seen[0]!.latencyMs)).toBe(true);
});

test("offline after three misses in a row, once", async () => {
  const t0 = Date.now();
  const port = await closedPort();
  const seen: Reach[] = [];
  let at = 0;
  stops.push(watchReach({ host: "127.0.0.1", port }, (r) => (seen.push(r), (at = probes())), { everyMs: EVERY, timeoutMs: 200 }));
  const w = { seen };
  await vi.waitFor(() => expect(w.seen).toEqual([OFFLINE]), WAIT);
  expect(at).toBe(3);
  // The first miss is at once, the third two periods later.
  expect(Date.now() - t0).toBeGreaterThanOrEqual(2 * EVERY - 20);
  await new Promise((r) => setTimeout(r, 2 * EVERY));
  expect(w.seen).toEqual([OFFLINE]);
});

test("misses between answers count from zero again", async () => {
  // Probes come one period after each answer: a gap of n.5 periods is n misses.
  const every = 200;
  const port = await listen();
  const seen: Reach[] = [];
  stops.push(watchReach({ host: "127.0.0.1", port }, (r) => seen.push(r), { everyMs: every, timeoutMs: 200 }));
  for (const misses of [1, 2]) {
    const before = seen.length;
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(before), WAIT);
    await unlisten();
    await new Promise((r) => setTimeout(r, every * (misses + 0.5)));
    await listen(port);
  }
  const before = seen.length;
  await vi.waitFor(() => expect(seen.length).toBeGreaterThan(before), WAIT);
  expect(seen.every((r) => r.online)).toBe(true);
});

test("back online after it was offline", async () => {
  const port = await closedPort();
  const w = watch(port);
  await vi.waitFor(() => expect(w.seen).toEqual([OFFLINE]), WAIT);
  await listen(port);
  await vi.waitFor(() => expect(w.seen.at(-1)).toMatchObject({ online: true }), WAIT);
});

test("nothing after it is stopped", async () => {
  const w = watch(await listen());
  await vi.waitFor(() => expect(w.seen.length).toBeGreaterThan(0), WAIT);
  w.stop();
  const n = w.seen.length;
  await new Promise((r) => setTimeout(r, 3 * EVERY));
  expect(w.seen).toHaveLength(n);
});

test("stopped from its own callback, it probes no more", async () => {
  const port = await listen();
  let stop = () => {};
  stop = watchReach({ host: "127.0.0.1", port }, () => stop(), { everyMs: EVERY, timeoutMs: 200 });
  stops.push(stop);
  await vi.waitFor(() => expect(probes()).toBe(1), WAIT);
  await new Promise((r) => setTimeout(r, 3 * EVERY));
  expect(probes()).toBe(1);
});

test("a probe that never connects is a miss at its limit", async () => {
  const stalled: Socket[] = [];
  vi.mocked(connect).mockImplementation(() => {
    const s = new Socket();
    stalled.push(s);
    return s;
  });
  const t0 = Date.now();
  const w = watch(9);
  await vi.waitFor(() => expect(w.seen).toEqual([OFFLINE]), WAIT);
  // Three limits of 200 ms and two periods between them.
  expect(Date.now() - t0).toBeGreaterThanOrEqual(3 * 200 + 2 * EVERY - 20);
  expect(stalled.slice(0, 3).map((s) => s.destroyed)).toEqual([true, true, true]);
});

test("probes every 5 s with a 2 s limit by default", async () => {
  const port = await closedPort();
  const timers = vi.spyOn(globalThis, "setTimeout");
  stops.push(watchReach({ host: "127.0.0.1", port }, () => {}));
  await vi.waitFor(() => expect(timers.mock.calls.map((c) => c[1])).toContain(5000), WAIT);
  expect(timers.mock.calls.map((c) => c[1])).toContain(2000);
  timers.mockRestore();
});
