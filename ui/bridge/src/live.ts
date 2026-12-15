import { type ChildProcess, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { parseLine } from "./contract.ts";
import type { Masker } from "./mask.ts";
import type { Pi } from "./pi.ts";
import { LOST } from "./reach.ts";
import type { Source } from "./source.ts";
import { login, logSsh, run, sshArgs, sshProblem } from "./ssh.ts";

const CHECK_MS = 15_000;
const CLOSE_GRACE_MS = 1000; // for pipes a helper holds after ssh ended
const TAIL = 8192; // of stderr, for ssh's own failure
const MAX_LINE = 1 << 20; // characters
const MAX_SAID = 300; // characters of analyzer text on the page

const NO_LAUNCHER = "The analyzer isn't on the Pi. Run scripts/deploy.sh in the analyzer repo.";
const SUDO =
  "sudo on the Pi wants a password, which this UI can't give it. " +
  "Allow ~/bin/wifi-analyzer and pidin in sudoers with NOPASSWD.";
const RUNNING = "An analyzer is already running on the Pi. Stop it there first, or wait for it to finish.";
const NOTHING = "The analyzer sent nothing this UI reads.";
const MAY_RUN = "The analyzer may still be running on the Pi. It stops by itself when it next writes.";
const STOPPED = "The analyzer stopped: ";

// pidin needs sudo, and `sudo -n true` would fail on a Pi whose sudoers
// allows only these two. `pidin -p` exits 0 when nothing matches, so a failed
// pidin shows only in the status of a full listing.
const CHECK = [
  "h=$HOME/bin/wifi-analyzer",
  '[ -x "$h" ] || { echo launcher=0; exit 0; }',
  "echo launcher=1",
  'help=$("$h" -h 2>&1); echo "help_status=$?"',
  `echo "version=$(printf '%s\\n' "$help" | head -n 1)"`,
  `if printf '%s\\n' "$help" | grep -qE "(^|[[:space:]])-j([[:space:],]|$)"; then echo json=1; else echo json=0; fi`,
  'if sudo -n -l "$h" >/dev/null 2>&1 && sudo -n -l pidin >/dev/null 2>&1; then echo sudo=1; else echo sudo=0; fi',
  `if names=$(sudo -n pidin -F '%n' 2>/dev/null); then echo "running=$(printf '%s\\n' "$names" | grep -cE '(^|/)wifi_spectrum_analyzer[[:space:]]*$')"; else echo "running=?"; fi`,
].join("\n");

// Only a log line's own level, so "[ERROR]" inside a network name doesn't count.
const ERROR_LINE = /^\[\d{4}-\d\d-\d\d [\d:.]+\] \[ERROR\] (?:\[[^\]]*\] )?(.*)$/;
const LOG_LINE = /^\[\d{4}-\d\d-\d\d [\d:.]+\] \[[A-Z]+\]/;
// The lines of the wpa_supplicant STATUS it logs at startup, which name the network.
const STATUS_LINE = /^[\w ]+=/;
const SUDO_REFUSED = /^sudo: a (password|terminal) is required/m;
const IPV4 = /(?<!\d)\d{1,3}(?:\.\d{1,3}){3}(?!\d)/g;

/** The returned flush delivers a last line that has no newline. */
export function eachLine(stream: Readable, each: (line: string) => void): () => void {
  let rest = "";
  let cut = false; // the rest of a line cut at MAX_LINE is dropped
  stream.setEncoding("utf8");
  stream.on("data", (d: string) => {
    const parts = (rest + d).split("\n");
    rest = parts.pop()!;
    if (cut) {
      if (parts.length === 0) {
        rest = "";
        return;
      }
      parts.shift();
      cut = false;
    }
    for (const p of parts) each(p.replace(/\r$/, "").slice(0, MAX_LINE));
    if (rest.length > MAX_LINE) {
      each(rest.slice(0, MAX_LINE));
      rest = "";
      cut = true;
    }
  });
  const flush = () => {
    if (rest !== "" && !cut) each(rest);
    rest = "";
  };
  stream.on("end", flush);
  return flush;
}

// Only between letters and digits, so an edge like "." or "@" doesn't hide it.
const word = (s: string) => new RegExp(`(?<![A-Za-z0-9])${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`, "gi");
const SSH_DEBUG = /^debug\d: /;

/**
 * Runs the analyzer on the Pi with -j over ssh. Stop signals only the sudo
 * process this run started, by its pid, which passes the signal on.
 */
export function liveSource(
  pi: Pi,
  opts: { masker: Masker; onVersion(version: string | null): void; onLog(line: string): void; stopMs?: number },
): Source {
  const stopMs = opts.stopMs ?? 5000;
  const host = pi.target.slice(pi.target.indexOf("@") + 1);
  // Names first, so a host named like a key can't hide a value from the masker.
  const clean = (text: string) =>
    (opts.masker.maskLine(text, false) ?? "")
      .replace(word(pi.target), "the Pi")
      .replace(word(host), "the Pi")
      .replace(IPV4, "<address>")
      .trim();
  const stopped = (text: string | undefined, code: number | string | undefined) => {
    const all = text === undefined ? "" : clean(text);
    const said = all.length > MAX_SAID ? `${all.slice(0, MAX_SAID)}…` : all;
    return said !== "" ? STOPPED + said : `The analyzer stopped with exit code ${code ?? "?"}.`;
  };
  const command = `echo "pid=$$"; exec sudo -n ~/bin/wifi-analyzer -j -i ${pi.iface}${pi.country ? ` -c ${pi.country}` : ""}`;

  const checked = (stdout: string): { problem: string | null; version: string | null } => {
    const v = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(stdout)?.[1];
    const first = v("version") ?? "";
    const version = /v(\d+\.\d+\.\d+)/.exec(first)?.[1] ?? null;
    if (v("launcher") === "0") return { problem: NO_LAUNCHER, version };
    if (v("help_status") !== "0") return { problem: stopped(first, v("help_status")), version };
    if (v("json") !== "1") {
      return { problem: `The analyzer on the Pi (v${version ?? "?"}) is too old for this UI. Deploy a newer one.`, version };
    }
    if (v("sudo") !== "1" || v("running") === "?") return { problem: SUDO, version };
    return { problem: v("running") === "0" ? null : RUNNING, version };
  };

  return (on) => {
    let ended = false;
    let stopping = false;
    let child: ChildProcess | undefined;
    let pid: string | undefined;
    let exited = false; // ssh is gone, though a helper may still hold its pipes
    let code: number | null = null;
    const done = Promise.withResolvers<void>(); // exited, and its output read
    const over = Promise.withResolvers<void>();
    const cancel = new AbortController(); // for a login prompt still open

    const end = (error: string | null) => {
      if (ended) return;
      ended = true;
      cancel.abort();
      // Its own group, so a ProxyCommand goes too. Only before Node has
      // reaped ssh, so the pid can't belong to anything else yet.
      if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      on.end(error);
      over.resolve();
    };

    // Also for the terminal, as there may be no page to show it.
    const unconfirmed = (error: string | null) => {
      process.stderr.write(`wsa-ui: ${MAY_RUN}\n`);
      return error === null ? MAY_RUN : `${error} ${MAY_RUN}`;
    };
    // 255: the connection went. null: ssh was killed.
    const confirmed = () => exited && code !== 255 && code !== null;

    const startStream = () => {
      // -T: a terminal would merge stderr into stdout. Its own process group,
      // so Ctrl-C in the terminal reaches the bridge first.
      const c = spawn("ssh", ["-T", ...sshArgs(pi, command, true)], { stdio: ["ignore", "pipe", "pipe"], detached: true });
      child = c;
      let first = true;
      let lines = 0;
      let evented = false;
      let lastError: string | undefined;
      let lastOther: string | undefined; // a loader message, or ssh's own after the pid
      let errorLast = false; // nothing came after the last [ERROR]
      let sshTail = ""; // stderr without the analyzer's log lines
      const out = eachLine(c.stdout!, (l) => {
        if (first) {
          first = false;
          const m = /^pid=([1-9][0-9]*)$/.exec(l);
          if (m) {
            pid = m[1];
            return;
          }
        }
        if (ended) return;
        if (lines++ === 0) {
          on.running();
          if (ended) return;
        }
        errorLast = false;
        if (!evented && parseLine(l).kind === "event") evented = true;
        on.line(l);
      });
      const err = eachLine(c.stderr!, (l) => {
        opts.onLog(l);
        const e = ERROR_LINE.exec(l);
        if (e) {
          lastError = e[1];
          errorLast = true;
        } else if (LOG_LINE.test(l) || STATUS_LINE.test(l)) errorLast = false;
        else {
          logSsh(l);
          sshTail = (sshTail + l + "\n").slice(-TAIL);
          // Before the pid line, stderr is ssh's. Its debug text isn't the analyzer's.
          if (l.trim() !== "" && !SSH_DEBUG.test(l)) {
            errorLast = false;
            if (pid !== undefined) lastOther = l;
          }
        }
      });

      const verdict = (): string | null => {
        if (code !== 0 && SUDO_REFUSED.test(sshTail)) return SUDO;
        // ssh's own failure, whose text names the Pi. A crash by a signal is
        // 255 too, with nothing after the analyzer's [ERROR].
        if (code === 255 && errorLast) return stopped(lastError, code);
        if (!confirmed()) return pid === undefined ? sshProblem(sshTail) : unconfirmed(LOST);
        if (code === 0) return evented ? null : NOTHING;
        return stopped(lastError ?? lastOther, code ?? undefined);
      };
      let grace: NodeJS.Timeout | undefined;
      const finish = () => {
        clearTimeout(grace);
        // Partial lines, as a helper may keep the streams from ending.
        if (!ended) {
          out();
          err();
        }
        done.resolve();
        if (!stopping && !ended) end(verdict());
      };
      c.on("exit", (status) => {
        exited = true;
        code = status;
        grace = setTimeout(finish, CLOSE_GRACE_MS);
      });
      c.on("close", finish);
      c.on("error", (e) => {
        opts.onLog(e.message);
        exited = true;
        done.resolve();
        if (!stopping) end(sshProblem(e.message));
      });
    };

    void (async () => {
      const problem = await login(pi, { signal: cancel.signal });
      if (ended) return;
      if (problem !== null) return end(problem);
      const r = await run(pi, CHECK, CHECK_MS);
      if (ended) return;
      logSsh(r.stderr);
      if (r.status !== 0) return end(sshProblem(r.stderr));
      const { problem: why, version } = checked(r.stdout);
      opts.onVersion(version);
      if (ended) return;
      if (why !== null) return end(why);
      startStream();
    })();

    const ends = async (ms: number) => {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<boolean>((ok) => (timer = setTimeout(() => ok(false), ms)));
      const gone = await Promise.race([done.promise.then(() => true), late]);
      clearTimeout(timer);
      return gone;
    };

    return {
      async stop() {
        // Once ssh has exited, its own end follows with all its output.
        if (ended || stopping || exited) return over.promise;
        if (child === undefined) return end(null); // nothing on the Pi yet
        stopping = true;
        for (const signal of ["INT", "TERM"]) {
          // Only while this run's own ssh is alive, so a reused pid isn't hit.
          if (pid === undefined || exited || ended) break;
          void run(pi, `kill -s ${signal} ${pid}`, stopMs).then((r) => logSsh(r.stderr));
          if (await ends(stopMs)) break;
        }
        if (exited) await done.promise; // the grace, for its last lines
        // Also when the connection went, as the kill may not have landed.
        if (!ended) end(confirmed() ? null : unconfirmed(null));
        await over.promise;
      },
      abort: (error) => {
        if (!ended) end(child === undefined || confirmed() ? error : unconfirmed(error));
      },
    };
  };
}
