import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, join } from "node:path";
import { configOrExit, fail } from "./config.ts";
import { liveSource } from "./live.ts";
import { Masker } from "./mask.ts";
import { type Pi, piSettings } from "./pi.ts";
import { watchReach } from "./reach.ts";
import { captureLines, replaySource } from "./replay.ts";
import { type Bridge, startServer } from "./server.ts";
import { endpoint } from "./ssh.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const config = configOrExit(ROOT);
let lines: string[];
try {
  lines = captureLines(readFileSync(config.replayFile, "utf8"));
} catch (e) {
  fail(`can't read the capture ${config.replayFile} (${(e as NodeJS.ErrnoException).code}), check WSA_REPLAY`);
}
let pi: Pi;
let configured: boolean;
try {
  ({ pi, configured } = piSettings(config));
} catch (e) {
  fail((e as Error).message);
}
const dist = join(ROOT, "web", "dist");
const masker = new Masker(); // the session's, so an error names an AP as the page does

const FIND_AGAIN_MS = 5000;

// Once per bridge, as the monitor starts again with each page.
const said = new Set<string>();
const once = (line: string) => {
  if (said.has(line)) return;
  said.add(line);
  console.error(line);
};
let lookupFailed = false;

// ssh's own settings say where the Pi's SSH port is.
const watchPi = (changed: Parameters<typeof watchReach>[1]) => {
  let stop: (() => void) | undefined;
  let again: NodeJS.Timeout | undefined;
  let stopped = false;
  const find = () =>
    endpoint(pi, { log: !lookupFailed }).then(
      (at) => {
        if (stopped) return;
        if (at !== null) stop = watchReach(at, changed);
        else once("wsa-ui bridge: the Pi is behind a proxy in ~/.ssh/config, so a lost Pi isn't noticed");
      },
      (e: Error) => {
        lookupFailed = true;
        once(`wsa-ui bridge: can't watch the Pi yet: ${e.message}`);
        if (!stopped) again = setTimeout(find, FIND_AGAIN_MS);
      },
    );
  void find();
  return () => {
    stopped = true;
    clearTimeout(again);
    stop?.();
  };
};

export const bridge: Bridge = await startServer({
  port: config.port,
  staticDir: existsSync(dist) ? dist : null,
  sources: {
    replay: replaySource(lines, basename(config.replayFile), { periodMs: config.periodMs, loop: true }),
    // The page has no log panel yet.
    live: liveSource(pi, { masker, onVersion: (v) => bridge.setPiVersion(v), onLog: () => {} }),
  },
  mode: configured ? "live" : "replay",
  masker,
  watchPi,
}).catch((e: NodeJS.ErrnoException) => {
  if (e.code !== "EADDRINUSE") throw e;
  return fail(`port ${config.port} is in use: is the UI already running? If not, set another WSA_UI_PORT`);
});
console.log(`wsa-ui bridge: ${bridge.url} (${configured ? "live, press Start on the page" : `replaying ${config.replayFile}`})`);
if (!existsSync(dist)) console.log("page not built yet (web/dist is missing)");

// The first signal stops the run on the Pi. A second ends it here at once,
// unless it comes right after: npm passes on the terminal's Ctrl-C, which
// also reaches the bridge itself. SIGHUP: the terminal was closed.
const ECHO_MS = 500;
const CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
let first: number | undefined;
for (const sig of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (first === undefined) {
      first = Date.now();
      void bridge.close().then(() => process.exit(0));
      return;
    }
    if (Date.now() - first < ECHO_MS) return;
    bridge.abort("The bridge was stopped.");
    process.exit(CODES[sig]);
  });
}
