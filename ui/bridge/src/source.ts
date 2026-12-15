/** end is the last call and comes exactly once, also after stop or abort. */
export type SourceEvents = {
  line(line: string): void;
  running(): void;
  end(error: string | null): void;
};

/** stop resolves after end. */
export type SourceRun = { stop(): Promise<void>; abort(error: string): void };

/** A source may report before it returns. */
export type Source = (on: SourceEvents) => SourceRun;
