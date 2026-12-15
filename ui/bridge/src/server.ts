import { createReadStream, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { allowedOrigins } from "./config.ts";
import { Control } from "./control.ts";
import { Masker } from "./mask.ts";
import type { Frame, Mode, ServerMsg } from "./protocol.ts";
import { LOST, type Reach } from "./reach.ts";
import { Session } from "./session.ts";
import type { Source } from "./source.ts";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
};

export type ServerOpts = {
  port: number;
  host?: string;
  staticDir: string | null;
  sources: Partial<Record<Mode, Source>>;
  mode: Mode;
  masker?: Masker;
  /** Watches whether the Pi answers, and returns its stop. */
  watchPi?: (changed: (r: Reach) => void) => () => void;
};

export type Bridge = {
  url: string;
  address: string;
  close(): Promise<void>;
  setPiVersion(version: string | null): void;
  /** Ends the run at once, without stopping the analyzer first. */
  abort(error: string): void;
};

const MAX_QUEUED = 8 << 20; // bytes a client may leave unread
// No other page can frame this one and click its buttons.
const HEADERS = { "content-security-policy": "frame-ancestors 'none'" };

function serveStatic(dir: string | null, req: IncomingMessage, res: ServerResponse): void {
  const notFound = (): void => {
    res.writeHead(404, { ...HEADERS, "content-type": "text/plain" }).end("not found\n");
  };
  if (dir === null || req.method !== "GET") return notFound();
  const root = resolve(dir);
  let file: string;
  try {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    file = resolve(join(root, path === "/" ? "index.html" : path));
    if (!file.startsWith(root + sep) || !statSync(file).isFile()) return notFound();
  } catch {
    return notFound();
  }
  const type = MIME[extname(file)];
  if (type === undefined) return notFound();
  // Opened before the 200 goes out, so a file that can't be read is a 404.
  const stream = createReadStream(file);
  stream.on("error", () => (res.headersSent ? res.destroy() : notFound()));
  stream.on("open", () => {
    // pipeline throws if the client hung up while the file was opening.
    if (res.destroyed) return void stream.destroy();
    res.writeHead(200, { ...HEADERS, "content-type": type });
    // pipeline, unlike pipe, closes the file when the client hangs up.
    pipeline(stream, res, () => {});
  });
}

export async function startServer(opts: ServerOpts): Promise<Bridge> {
  const host = opts.host ?? "127.0.0.1";
  const http = createServer((req, res) => serveStatic(opts.staticDir, req, res));
  const wss = new WebSocketServer({ noServer: true });

  await new Promise<void>((ok, fail) => {
    http.once("error", fail);
    http.listen(opts.port, host, () => ok());
  });
  const { address, port } = http.address() as AddressInfo;
  const allowed = new Set(allowedOrigins(port));

  // Loopback binding keeps other devices out, and the Origin check keeps out
  // other sites open in the same browser.
  // The HTTP server drops its own socket error handler on upgrade.
  http.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const path = URL.parse(req.url ?? "/", "http://x")?.pathname;
    if (path !== "/ws" || !allowed.has(req.headers.origin ?? "")) {
      // Destroyed once sent: close() would wait on a client that keeps its side open.
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n", () => socket.destroy());
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws));
  });

  // A client that stops reading would hold every message in memory.
  const send = (ws: WebSocket, text: string) => {
    if (ws.bufferedAmount > MAX_QUEUED) ws.terminate();
    else ws.send(text);
  };
  const broadcast = (msg: ServerMsg) => {
    const frame = JSON.stringify(msg);
    wss.clients.forEach((ws) => send(ws, frame));
  };
  const session = new Session(opts.masker ?? new Masker(), broadcast);

  // Reach comes only from a probe, so it's null without a monitor (through a proxy).
  let reach: Reach | null = null;
  let version: string | null = null;
  const piMsg = (): ServerMsg[] =>
    control.mode === "live" && reach !== null ? [{ t: "pi", ...reach, version }] : [];
  const greet = (clients: Iterable<WebSocket>) => {
    const { mode, run, error } = control;
    const { showNames, first } = session;
    const frame: Frame = [{ t: "hello", mode, showNames, first, run, error }, ...piMsg(), ...session.messages()];
    const text = JSON.stringify(frame);
    for (const ws of clients) send(ws, text);
  };
  const reached = (r: Reach) => {
    reach = r;
    piMsg().forEach(broadcast);
    // A stop under way ends by itself, and says if the analyzer may still run.
    if (!r.online && control.run !== "stopping") control.abort(LOST);
  };

  let closed = false;
  let unwatch: (() => void) | undefined;
  const watch = () => {
    const want = !closed && control.mode === "live" && (wss.clients.size > 0 || control.run !== "idle");
    if (want && unwatch === undefined) unwatch = opts.watchPi?.(reached);
    else if (!want && unwatch !== undefined) {
      unwatch();
      unwatch = undefined;
      reach = null;
    }
  };
  const control: Control = new Control({
    sources: opts.sources,
    mode: opts.mode,
    session,
    changed: (why) => {
      if (why === "reset") greet(wss.clients);
      else broadcast({ t: "run", run: control.run, error: control.error });
      watch();
    },
  });

  wss.on("connection", (ws) => {
    greet([ws]);
    watch();
    ws.on("close", watch);
    ws.on("error", () => ws.terminate());
    ws.on("message", (data) => {
      let msg: { t?: unknown; on?: unknown; mode?: unknown } | null;
      try {
        msg = JSON.parse(String(data)) as typeof msg;
      } catch {
        return;
      }
      if (typeof msg !== "object" || msg === null) return;
      if (msg.t === "showNames" && typeof msg.on === "boolean") {
        session.showNames = msg.on;
        greet(wss.clients);
      } else if (msg.t === "start" || msg.t === "stop") {
        // Late from another page, they could end a replay that no button starts again.
        if (control.mode !== "live") return;
        if (msg.t === "start") control.start();
        else void control.stop();
      } else if (msg.t === "mode" && (msg.mode === "live" || msg.mode === "replay")) {
        // Only these two, as a name like __proto__ would still index the sources.
        void control.setMode(msg.mode);
      }
    });
  });

  if (opts.mode === "replay") control.start();

  return {
    url: `http://${host}:${port}`,
    address,
    setPiVersion: (v) => {
      version = v;
      // Afresh, as misses counted before it no longer say anything.
      if (unwatch !== undefined) {
        unwatch();
        unwatch = opts.watchPi?.(reached);
      }
      piMsg().forEach(broadcast);
    },
    abort: (error) => control.abort(error),
    close: async () => {
      closed = true;
      await control.close();
      unwatch?.();
      unwatch = undefined;
      session.close();
      wss.clients.forEach((ws) => ws.terminate());
      wss.close();
      await new Promise<void>((ok) => {
        http.close(() => ok());
        http.closeAllConnections();
      });
    },
  };
}
