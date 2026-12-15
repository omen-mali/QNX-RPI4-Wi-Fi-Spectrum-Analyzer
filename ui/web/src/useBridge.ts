import { useCallback, useEffect, useRef, useState } from "react";
import type { ClientMsg, Frame, ServerMsg } from "../../bridge/src/protocol.ts";
import { initialState, reduce, type UiState } from "./state.ts";

const RETRY_MS = 2000;

export function useBridge(): [UiState, (msg: ClientMsg) => void] {
  const [state, setState] = useState(initialState);
  const ws = useRef<WebSocket | null>(null);

  useEffect(() => {
    let done = false;
    let retry: number | undefined;
    let flush: number | undefined;
    let queue: ServerMsg[] = [];

    const apply = () => {
      clearTimeout(flush);
      flush = undefined;
      const msgs = queue;
      queue = [];
      setState((s) => msgs.reduce(reduce, s));
    };

    const open = () => {
      const sock = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
      ws.current = sock;
      sock.onmessage = (m) => {
        queue = queue.concat(JSON.parse(String(m.data)) as Frame);
        flush ??= window.setTimeout(apply, 16); // one render per cycle, not per event
      };
      sock.onclose = () => {
        if (done) return;
        apply(); // or a late hello would set the state back to open
        setState((s) => reduce(s, { t: "conn", conn: "closed" }));
        retry = window.setTimeout(open, RETRY_MS);
      };
    };
    open();

    return () => {
      done = true;
      clearTimeout(retry);
      clearTimeout(flush);
      ws.current?.close();
    };
  }, []);

  const send = useCallback((msg: ClientMsg) => {
    if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify(msg));
  }, []);
  return [state, send];
}
