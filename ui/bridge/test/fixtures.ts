import { readFileSync } from "node:fs";
import type { Source, SourceEvents } from "../src/source.ts";

export const fixture = (name: string): string[] =>
  readFileSync(new URL(`../../fixtures/jsonl/${name}`, import.meta.url), "utf8")
    .split("\n")
    .filter((l) => l !== "");

export const asCycle = (n: number): string[] =>
  fixture("basic-cycle.jsonl").map((l) => l.replace('"cycle":3', `"cycle":${n}`));

/** A source the test drives. stop and abort end it, unless hold keeps it stopping until end(). */
export function handSource({ hold = false } = {}) {
  const runs: { on: SourceEvents; stops: number; end(error?: string | null): void }[] = [];
  const source: Source = (on) => {
    const ended = Promise.withResolvers<void>();
    const run = {
      on,
      stops: 0,
      end(error: string | null = null) {
        on.end(error);
        ended.resolve();
      },
    };
    runs.push(run);
    return {
      stop() {
        run.stops++;
        if (!hold) run.end();
        return ended.promise;
      },
      abort: (error) => run.end(error),
    };
  };
  return { source, runs };
}
