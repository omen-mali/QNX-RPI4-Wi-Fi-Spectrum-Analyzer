import { connect, type Socket } from "node:net";

export type Reach = { online: boolean; latencyMs: number | null };

export const LOST = "Lost the Pi. Check its power and network, then press Start.";
const MISSES = 3; // in a row, so one lost probe on Wi-Fi isn't offline

/**
 * Connects to the Pi's SSH port and closes at once, every everyMs. Reports
 * each answer, and offline once on the third miss in a row. Returns its stop.
 */
export function watchReach(
  at: { host: string; port: number },
  changed: (r: Reach) => void,
  { everyMs = 5000, timeoutMs = 2000 } = {},
): () => void {
  let stopped = false;
  let misses = 0;
  let next: NodeJS.Timeout | undefined;
  let limit: NodeJS.Timeout | undefined;
  let socket: Socket | undefined;

  const probe = () => {
    const t0 = performance.now();
    const s = connect(at.port, at.host);
    socket = s;
    const done = (ok: boolean) => {
      if (socket !== s) return;
      socket = undefined;
      clearTimeout(limit);
      s.destroy();
      if (ok) {
        misses = 0;
        changed({ online: true, latencyMs: Math.round(performance.now() - t0) });
      } else if (++misses === MISSES) changed({ online: false, latencyMs: null });
      if (!stopped) next = setTimeout(probe, everyMs);
    };
    limit = setTimeout(() => done(false), timeoutMs);
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  };
  probe();

  return () => {
    stopped = true;
    clearTimeout(next);
    clearTimeout(limit);
    socket?.destroy();
    socket = undefined;
  };
}
