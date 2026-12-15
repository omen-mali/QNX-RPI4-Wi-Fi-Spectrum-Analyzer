import type { Frame } from "../../bridge/src/protocol.ts";

export class FakeSocket {
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
  }
  send(s: string) { this.sent.push(s); }
  close() { this.readyState = 2; }
  // What the browser does, one event each.
  opens() { this.readyState = 1; }
  gets(...frames: Frame[]) { for (const f of frames) this.onmessage?.({ data: JSON.stringify(f) }); }
  closes() { this.readyState = 3; this.onclose?.(); }
}
