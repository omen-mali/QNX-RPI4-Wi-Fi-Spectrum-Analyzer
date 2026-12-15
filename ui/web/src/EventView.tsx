import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { analyzerVersion, type UiState } from "./state.ts";

const AT_BOTTOM_PX = 4; // less than a line, more than subpixel rounding

function skippedLine(s: UiState): string {
  const causes = s.causes.map((c) => `${c.count} ${c.what}`);
  const other = s.skipped - s.causes.reduce((n, c) => n + c.count, 0); // the bridge lists only the top causes
  if (other > 0) causes.push(`${other} other`);
  const version = s.mode === "live" ? analyzerVersion(s) : null;
  return `${s.skipped} ${s.skipped === 1 ? "line" : "lines"} skipped: ${causes.join(", ")}` +
    (version === null ? "" : ` (analyzer v${version})`);
}

// A replay prints a whole cycle at once, so between cycles only this shows it plays.
function Clock({ conn, mode, run, cycle }: UiState) {
  if (conn === "closed") return "disconnected";
  if (mode === "live" && run === "running") return <span className="ok"><span className="live-dot" />live</span>;
  if (mode === "replay" && run === "running")
    return <span><span className="live-dot" />{cycle === null ? "replaying" : `replaying · cycle #${cycle}`}</span>;
  return mode === "live" ? "not running" : mode;
}

const atBottom = (b: HTMLElement) => b.scrollHeight - b.scrollTop - b.clientHeight < AT_BOTTOM_PX;

export function EventView({ state }: { state: UiState }) {
  const { lines, first, skipped, refused, error, mode, run } = state;
  const body = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  // The line at the top of the view, and how far it is scrolled past.
  const reading = useRef<{ el: HTMLElement; past: number } | null>(null);
  const size = useRef("");

  // Follows the newest line, or keeps the one being read where it is.
  const place = useCallback(() => {
    const b = body.current;
    if (!b) return;
    size.current = `${b.clientWidth}x${b.clientHeight}`;
    const r = reading.current;
    if (follow.current) b.scrollTop = b.scrollHeight;
    else if (r) b.scrollTop = r.el.isConnected ? r.el.offsetTop + Math.min(r.past, r.el.offsetHeight - 1) : 0;
    follow.current ||= atBottom(b);
  }, []);

  useLayoutEffect(place, [place, lines, first, skipped, refused, error]);
  useEffect(() => {
    const resize = new ResizeObserver(place);
    if (body.current) resize.observe(body.current);
    return () => resize.disconnect();
  }, [place]);

  const onScroll = () => {
    const b = body.current;
    // After a resize the browser may scroll by itself. place puts that right.
    if (!b || size.current !== `${b.clientWidth}x${b.clientHeight}`) return;
    follow.current = atBottom(b);
    const el = ([...b.children] as HTMLElement[]).find((c) => c.offsetTop + c.offsetHeight > b.scrollTop);
    reading.current = el ? { el, past: b.scrollTop - el.offsetTop } : null;
  };

  return (
    <div className="console">
      <div className="console-bar">
        <div className="console-dots" aria-hidden="true"><span /><span /><span /></div>
        <span className="console-title">wifi-analyzer -j</span>
        <span className="console-clock"><Clock {...state} /></span>
      </div>
      <div ref={body} className="console-body events" onScroll={onScroll} tabIndex={0}
        role="region" aria-label="Analyzer output">
        {lines.length === 0 && refused === null && error === null && (
          <div className="dim">{mode === "live" && run === "idle" ? "press Start to scan" : "waiting for events"}</div>
        )}
        {lines.map((line, i) => <div key={first + i}>{line}</div>)}
        {skipped > 0 && <div className="warn">{skippedLine(state)}</div>}
        {refused !== null && <div className="err">{refused}</div>}
        {error !== null && <div className="err">{error}</div>}
      </div>
    </div>
  );
}
