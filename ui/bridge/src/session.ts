import { parseLine, type AnalyzerEvent } from "./contract.ts";
import type { Masker } from "./mask.ts";
import type { ServerMsg } from "./protocol.ts";

const BACKLOG = 2000;
const SKIPPED_EVERY_MS = 1000;
const TOP_CAUSES = 3;

/** One run's lines: parsed, numbered, kept as a backlog, and masked on the way out. */
export class Session {
  showNames = false;
  private readonly masker: Masker;
  private readonly send: (msg: ServerMsg) => void;
  private backlog: AnalyzerEvent[] = [];
  private before = 0; // events numbered before backlog[0]
  private lastStart: AnalyzerEvent | undefined;
  private readonly skips = new Map<string, number>(); // by cause
  private skipTimer: NodeJS.Timeout | undefined;
  private refused: ServerMsg | undefined;

  constructor(masker: Masker, send: (msg: ServerMsg) => void) {
    this.masker = masker;
    this.send = send;
  }

  /** The number of the first event in messages(). */
  get first(): number {
    return this.before - (this.kept().length - this.backlog.length);
  }

  line(line: string): "ok" | "refused" {
    if (this.refused) return "refused";
    const r = parseLine(line);
    if (r.kind === "refuse") {
      this.refused = { t: "refused", message: r.message };
      this.send(this.refused);
      return "refused";
    }
    if (r.kind === "skip") {
      this.skips.set(r.what, (this.skips.get(r.what) ?? 0) + 1);
      this.skipTimer ??= setTimeout(() => {
        this.skipTimer = undefined;
        this.send(this.skipped());
      }, SKIPPED_EVERY_MS);
      return "ok";
    }
    if (r.event.type === "start") this.lastStart = r.event;
    this.backlog.push(r.event);
    if (this.backlog.length > BACKLOG) {
      this.backlog.shift();
      this.before++;
    }
    this.send(this.masked(r.event));
    return "ok";
  }

  /** Forgets the run. Numbering, labels and showNames carry on, so the page never sees a number twice. */
  reset(): void {
    this.close();
    this.before += this.backlog.length;
    this.backlog = [];
    this.lastStart = undefined;
    this.skips.clear();
    this.refused = undefined;
  }

  /** Labels the MACs in a text of the bridge's own, such as an error. */
  maskText(text: string): string {
    return this.masker.macs(text);
  }

  /** What a new client needs to catch up. */
  messages(): ServerMsg[] {
    const msgs = this.kept().map((e) => this.masked(e));
    if (this.skips.size > 0) msgs.push(this.skipped());
    if (this.refused) msgs.push(this.refused);
    return msgs;
  }

  close(): void {
    clearTimeout(this.skipTimer);
    this.skipTimer = undefined;
  }

  // The version is only in start, which leaves the backlog within minutes.
  private kept(): AnalyzerEvent[] {
    const s = this.lastStart;
    return s === undefined || this.backlog.includes(s) ? this.backlog : [s, ...this.backlog];
  }

  private masked(e: AnalyzerEvent): ServerMsg {
    return { t: "event", e: this.masker.maskEvent(e, this.showNames) };
  }

  private skipped(): ServerMsg {
    const causes = [...this.skips].map(([what, count]) => ({ what, count })).sort((a, b) => b.count - a.count);
    return { t: "skipped", count: causes.reduce((n, c) => n + c.count, 0), causes: causes.slice(0, TOP_CAUSES) };
  }
}
