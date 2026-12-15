# rpi4-wsa-ui

A browser UI for the [RPI4 Wi-Fi Spectrum Analyzer](https://github.com/omen-mali/RPI4-Wi-Fi-Spectrum-Analyzer).
A local bridge reads the analyzer's `-j` JSON lines, masks network IDs and streams them to the
page. The format is the analyzer's `docs/JSON-OUTPUT.md`. `fixtures/jsonl/SOURCE` names the analyzer
commit the fixtures and parser are pinned to.

## Analyzer versions

The UI reads the `-j` output of every analyzer release, so a Pi or a capture doesn't have to match
it. `-j` arrived in 2.0.0. The analyzer keeps schema 1 when it adds a key or an event, and raises
the schema for anything else. When it changes:

- **New key, same schema:** mark it `"added"` in `bridge/src/contract.ts`. It is null when an older
  analyzer leaves it out, and the page copes with that.
- **New schema:** add its keys beside the old ones instead of replacing them.
- **New release:** add a capture from it to `fixtures/jsonl/`, and keep the older ones. Copy its
  `docs/jsonl.schema.json` there too, and update its line in `SOURCE`.

A test checks `contract.ts` against that schema: the same events, the same keys in the same
order within each event, the same types, `true` exactly where a key can be null, and `"added"` on
every key the schema doesn't require.

## Setup

Node 24 or later (`.nvmrc` pins 26).

```bash
npm install
npm test
npm run typecheck
```

CI runs both on every push. Daily, it also checks `contract.ts` against the analyzer's schema on
`dev` (`node bridge/test/dev-schema.ts <file>`): a break fails the run, and new keys and events are
listed in its log for the next re-pin.

## Run

```bash
npm start
```

This builds the page, starts the bridge and, on macOS, opens the page in the browser (not with
`WSA_UI_NO_OPEN=1` in the environment). The status bar shows the Pi's Wi-Fi link, the analyzer
version and the cycle (in live mode also whether the Pi answers, and how fast). Its `live` and
`replay` pills switch modes at any time. Below it, the console prints each analyzer event as one
line.

With a Pi configured, the bridge opens in live mode: Start runs the analyzer on the Pi over ssh and
streams its `-j` lines, and Stop ends it. Without one it replays a `-j` capture, one cycle per
period, in a loop.

It listens on `127.0.0.1` (port 8787 by default), so other devices can't reach it. A WebSocket
must carry the page's Origin (`127.0.0.1` or `localhost` on that port), which keeps out other sites
open in the browser but not other programs on this machine.
The bridge's settings go in `ui.env` (copy `ui.env.example`). BSSIDs reach the page as `AP-N`, and
SSIDs as `net-NN` until `show names` is pressed.

To work on the page, run `node bridge/src/main.ts` and `npm run dev -w web` side by side. Vite
proxies `/ws` to the bridge.

## Live

Set `WSA_PI` or `WSA_REPO` in `ui.env`, and deploy the analyzer with
`scripts/deploy.sh` from its checkout first.

The bridge runs the system `ssh`, so `~/.ssh/config` and its keys apply. With a key on the Pi
(`ssh-copy-id`), Start just works. Without one, ssh asks for the password in the terminal where
`npm start` runs, and the shared connection keeps that login for the next calls. sudoers on the Pi
must allow `~/bin/wifi-analyzer` and `pidin` with `NOPASSWD`. Allowing `~/bin/wifi-analyzer` gives
the login user root, as `deploy.sh` installs it and its libraries as that user.

While a page is open or a run is active, the bridge connects to the Pi's SSH port every 5 s, and
after three misses in a row a run ends as lost. Through a ProxyJump or ProxyCommand it can't, so
a lost Pi isn't noticed there. The analyzer repo's `scripts/measure-remote.sh` stops every analyzer
by name, so a measurement ends a live run. Ctrl-C stops the run on the Pi before the bridge exits.
Another Ctrl-C, half a second or more after the first, exits at once and leaves the analyzer to
stop by itself.
