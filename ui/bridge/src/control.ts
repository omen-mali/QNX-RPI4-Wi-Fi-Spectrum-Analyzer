import type { Mode, RunState } from "./protocol.ts";
import type { Session } from "./session.ts";
import type { Source, SourceRun } from "./source.ts";

export type ControlOpts = {
  sources: Partial<Record<Mode, Source>>;
  mode: Mode;
  session: Session;
  /** "run": mode, run or error changed. "reset": the session did too, so every client needs a greeting. */
  changed: (why: "run" | "reset") => void;
};

type Active = { source?: SourceRun; ended: Promise<void> };

/** Owns the mode and the one run there can be. */
export class Control {
  private readonly opts: ControlOpts;
  private state: { mode: Mode; run: RunState; error: string | null };
  private active: Active | undefined;
  private pending: { mode: Mode } | undefined; // the switch waiting for the run to end
  private closed = false;

  constructor(opts: ControlOpts) {
    this.opts = opts;
    this.state = { mode: opts.mode, run: "idle", error: null };
  }

  get mode(): Mode { return this.state.mode; }
  get run(): RunState { return this.state.run; }
  get error(): string | null { return this.state.error; }

  start(): void {
    this.begin(null);
  }

  private begin(error: string | null): void {
    const source = this.opts.sources[this.mode];
    if (this.active || this.pending || this.closed || source === undefined) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    const active: Active = { ended: promise };
    this.active = active;
    this.reset("starting", error);
    active.source = source({
      line: (line) => {
        if (this.opts.session.line(line) === "refused") void this.stop();
      },
      running: () => {
        if (this.run === "starting") this.set("running", this.error);
      },
      end: (error) => {
        this.active = undefined;
        this.set("idle", error === null ? null : this.opts.session.maskText(error));
        resolve();
      },
    });
    // Stopped from inside the call above, before there was anything to stop.
    if (this.run === "stopping") void active.source.stop();
  }

  /** A pending switch still happens after it. */
  async stop(): Promise<void> {
    const { active } = this;
    if (!active) return;
    if (this.run !== "stopping") {
      this.set("stopping", null);
      void active.source?.stop();
    }
    await active.ended;
  }

  /** Replay starts by itself, live waits for start. The error of the run it ends stays visible. */
  async setMode(mode: Mode): Promise<void> {
    if (this.closed || !this.opts.sources[mode] || mode === (this.pending?.mode ?? this.mode)) return;
    const pending = { mode };
    this.pending = pending;
    const ending = this.active !== undefined;
    await this.stop();
    if (this.pending !== pending) return; // a later switch or close took over
    this.pending = undefined;
    const error = ending ? this.error : null;
    this.state.mode = mode;
    if (mode === "replay") this.begin(error);
    else this.reset("idle", error);
  }

  abort(error: string): void {
    this.active?.source?.abort(error);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.pending = undefined;
    await this.stop();
  }

  private reset(run: RunState, error: string | null): void {
    this.opts.session.reset();
    this.state = { mode: this.mode, run, error };
    this.opts.changed("reset");
  }

  private set(run: RunState, error: string | null): void {
    this.state = { mode: this.mode, run, error };
    this.opts.changed("run");
  }
}
