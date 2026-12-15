# QNX RPi4 Wi-Fi Spectrum Analyzer

A Wi-Fi analyzer for the Raspberry Pi 4 on QNX, with a browser page that runs it and shows its
output live. This repo puts both in one place for a demo: building, deploying and a live run.

- [`analyzer/`](analyzer/README.md): the real-time C application for QNX 8.0
- [`ui/`](ui/README.md): the local bridge and the page
- [`SOURCES.md`](SOURCES.md): the versions these were copied from

## You need

- The QNX SDP 8.0 with its wpa_supplicant 2.11 package, and a QNX license. See the analyzer's
  [prerequisites](analyzer/README.md#prerequisites) and [card setup](analyzer/README.md#1-prepare-the-sd-card).
- On a Mac: Apple `container` or Docker, for the build.
- Node 24 or later, for the page.
- An SSH key on the Pi, and `NOPASSWD` in its sudoers for `~/bin/wifi-analyzer` and `pidin`.

## Set up once

```bash
cp analyzer/local.env.example analyzer/local.env   # set WSA_PI and WSA_COUNTRY
cp ui/ui.env.example ui/ui.env                     # set WSA_REPO=../analyzer
(cd ui && npm ci)
```

Git ignores both files. If `WSA_LOCAL_ENV` is set, the file it names is read instead of `local.env`.
For a replay recorded from this analyzer version, also set
`WSA_REPLAY=fixtures/jsonl/pi-capture-v2.0.0.jsonl` in `ui.env`.

## Demo

```bash
analyzer/scripts/qnx-build.sh     # cross-compile into analyzer/build/qnx
analyzer/scripts/deploy.sh        # copy it to the Pi
(cd ui && npm start)              # open the page
```

On the page, **Start** runs the analyzer on the Pi and **Stop** ends it. **replay** plays a recorded
capture, which needs no Pi.

- Run one `npm start` at a time, and no other analyzer on the Pi.
- The page hides network names and addresses. The analyzer's own terminal output doesn't.
- With about 150 or more networks nearby, every scan fails
  ([#32](https://github.com/omen-mali/RPI4-Wi-Fi-Spectrum-Analyzer/issues/32)). After each boot of
  the Pi, run `sudo sysctl -w net.local.dgram.maxdgram=65536` on it.

## Test

```bash
analyzer/scripts/host-test.sh
(cd ui && npm run typecheck && npm test)
```

## License

Everything in this repo is under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE).

Not in this repo, and under their own licenses:

- **QNX.** The SDP, the libraries the binary links and the Pi's image. The non-commercial QNX license
  doesn't cover commercial use, and limits how built binaries may be shared. See the analyzer's
  [License](analyzer/README.md#license) section.
- **npm packages**, which `npm ci` downloads. These end up in the built page (`ui/web/dist`, ignored
  by git), so include their licenses if you share that build:

  | Package | License |
  |---|---|
  | React, React DOM, Scheduler | MIT |
  | Geist and JetBrains Mono fonts | SIL Open Font License 1.1 |

  The bridge also uses `ws` (MIT). The rest are build and test tools, listed with their licenses in
  `ui/package-lock.json`.
