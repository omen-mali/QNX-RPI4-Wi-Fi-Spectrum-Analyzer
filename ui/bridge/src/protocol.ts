// WebSocket messages between the bridge and the page. Events are already masked.

import type { AnalyzerEvent } from "./contract.ts";

export type Mode = "replay" | "live";
export type RunState = "idle" | "starting" | "running" | "stopping";

// first numbers the first event that follows, counting from the bridge's start, so
// an event keeps its number when the backlog is resent.
// error says why the last run ended.
export type ServerMsg =
  | { t: "hello"; mode: Mode; showNames: boolean; first: number; run: RunState; error: string | null }
  | { t: "run"; run: RunState; error: string | null }
  | { t: "event"; e: AnalyzerEvent }
  | { t: "refused"; message: string }
  | { t: "skipped"; count: number; causes: { what: string; count: number }[] } // the most common causes
  // Live mode only, once the Pi has answered or been missed.
  | { t: "pi"; online: boolean; latencyMs: number | null; version: string | null };

/** What one WebSocket frame holds. The greeting is an array, so the page applies it at once. */
export type Frame = ServerMsg | ServerMsg[];

export type ClientMsg = { t: "showNames"; on: boolean } | { t: "start" } | { t: "stop" } | { t: "mode"; mode: Mode };
