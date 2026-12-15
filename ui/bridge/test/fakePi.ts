import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeSsh } from "./fakeSsh.ts";

export const EVENT = '{"schema":1,"type":"dropped","count":1}';
export const SHUTDOWN = '{"schema":1,"type":"shutdown","exit_code":0}';
export const LOG = "[2026-12-13 10:00:00.000]";
// The analyzer as it behaves through sudo: SIGINT ends it cleanly. Gone
// after 30 s by itself, so a failed test can't leave it running.
export const RUNS = `trap 'echo '"'"'${SHUTDOWN}'"'"'; exit 0' INT; echo '${EVENT}'; i=0; while [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done`;
export const HELP = [
  "echo 'Wi-Fi Spectrum Analyzer v2.0.0'",
  "echo 'Usage: wifi_spectrum_analyzer [-i <interface>] [-c <country>] [-j|-J]'",
  "echo '  -j              Write JSON events to stdout'",
  "exit 0",
].join("; ");

export type FakePi = {
  login?: string; // sh for the key login
  launcher?: boolean;
  help?: string; // the launcher's -h
  stream?: string; // the launcher's run, after it wrote its pid
  sudo?: "ok" | "password" | "nolist" | "exec-password";
  pidinFails?: boolean;
  running?: boolean; // another analyzer runs
  others?: boolean; // a process in a folder named like the analyzer
  check?: string; // sh sourced before the check runs
  connect?: string; // sh sourced before the start runs
  pid?: "ok" | "none" | "bad";
  gate?: boolean; // the check waits for $d/go
  killFails?: boolean;
  port?: number; // the SSH port ssh -G gives, 9 if not set
  proxy?: boolean; // ssh -G gives a ProxyJump
  findFails?: number; // how many ssh -G fail first
  findSlow?: boolean; // ssh -G takes 0.5 s
};

const script = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
};

/**
 * A fake Pi: the real check and start run with sh, beside a fake launcher, a
 * sudo that allows only the launcher and pidin, and a fake pidin. A kill
 * reaches only the stream's own pid. ssh -G gives 127.0.0.1 and o.port.
 * Put path first on PATH, and call remove when done.
 */
export function fakePi(o: FakePi = {}) {
  const f = fakeSsh(
    [
      "d=${0%/*}",
      `[ "$1" = -G ] && [ -e "$d/find-slow" ] && sleep 0.5`,
      `[ "$1" = -G ] && [ "$(cat "$d/find-fails")" -gt 0 ] && { echo $(($(cat "$d/find-fails") - 1)) > "$d/find-fails"; echo 'ssh: Could not resolve hostname' >&2; exit 255; }`,
      `[ "$1" = -G ] && { echo 'hostname 127.0.0.1'; echo 'port ${o.port ?? 9}'; ${o.proxy ? "echo 'proxyjump jump'; " : ""}exit 0; }`,
      "for a; do last=$a; done",
      'case "$last" in',
      '  true) . "$d/login.sh" ;;',
      '  "kill -s "*) [ -e "$d/kill-fails" ] && { echo "kill: Operation not permitted" >&2; exit 1; }',
      '    set -- $last; [ "$4" = "$(cat "$d/stream" 2>/dev/null)" ] && kill -s "$3" "$4"; exit 0 ;;',
      "  *launcher=*)",
      '    [ -e "$d/check.sh" ] && . "$d/check.sh"',
      '    if [ -e "$d/gate" ]; then while [ ! -e "$d/go" ]; do sleep 0.02; done; fi',
      '    env HOME="$d/home" PATH="$d/bin:$PATH" D="$d" sh -c "$last"; st=$?; touch "$d/checked"; exit $st ;;',
      "  *)",
      '    [ -e "$d/connect.sh" ] && . "$d/connect.sh"',
      "    cmd=$last",
      '    [ -e "$d/nopid" ] && cmd=${cmd#*; }',
      `    [ -e "$d/badpid" ] && cmd="echo 'pid=1; reboot'; \${cmd#*; }"`,
      '    exec env HOME="$d/home" PATH="$d/bin:$PATH" D="$d" sh -c "$cmd" ;;',
      "esac",
    ].join("\n"),
  );
  const d = f.dir;
  mkdirSync(join(d, "home", "bin"), { recursive: true });
  mkdirSync(join(d, "bin"));
  writeFileSync(join(d, "login.sh"), o.login ?? "exit 0");
  if (o.check) writeFileSync(join(d, "check.sh"), o.check);
  if (o.connect) writeFileSync(join(d, "connect.sh"), o.connect);
  if (o.pid === "none") writeFileSync(join(d, "nopid"), "");
  if (o.pid === "bad") writeFileSync(join(d, "badpid"), "");
  if (o.gate) writeFileSync(join(d, "gate"), "");
  if (o.killFails) writeFileSync(join(d, "kill-fails"), "");
  writeFileSync(join(d, "find-fails"), String(o.findFails ?? 0));
  if (o.findSlow) writeFileSync(join(d, "find-slow"), "");
  if (o.running) writeFileSync(join(d, "running"), "");
  if (o.others) writeFileSync(join(d, "others"), "");
  if (o.pidinFails) writeFileSync(join(d, "pidin-fails"), "");
  writeFileSync(join(d, "sudo-mode"), o.sudo ?? "ok");
  if (o.launcher !== false) {
    script(
      join(d, "home", "bin", "wifi-analyzer"),
      `if [ "$1" = -h ]; then ${o.help ?? HELP}; fi\necho $$ > "$D/stream"\n${o.stream ?? RUNS}`,
    );
  }
  script(
    join(d, "bin", "sudo"),
    [
      'mode=$(cat "$D/sudo-mode")',
      '[ "$1" = -n ] || exit 1; shift',
      '[ "$mode" = password ] && { echo "sudo: a password is required" >&2; exit 1; }',
      'case "$1" in',
      '  -l) [ "$mode" = nolist ] && exit 1; [ "$2" = "$HOME/bin/wifi-analyzer" ] || [ "$2" = pidin ] || exit 1; exit 0 ;;',
      '  pidin) shift; exec "$D/bin/pidin" "$@" ;;',
      '  "$HOME/bin/wifi-analyzer")',
      '    [ "$mode" = exec-password ] && { echo "sudo: a password is required" >&2; exit 1; }',
      '    shift; exec "$HOME/bin/wifi-analyzer" "$@" ;;',
      "esac",
      'echo "$*" >> "$D/denied"; exit 1',
    ].join("\n"),
  );
  script(
    join(d, "bin", "pidin"),
    '[ -e "$D/pidin-fails" ] && exit 1\necho procnto-smp-instr; echo bin/sh\n' +
      '[ -e "$D/others" ] && echo opt/wifi_spectrum_analyzer/bin/watch\n' +
      '[ -e "$D/running" ] && echo data/home/qnxuser/bin/wifi_spectrum_analyzer\nexit 0',
  );
  const commands = () => f.calls().map((c) => c.at(-1)!);
  return { d, path: f.path, remove: f.remove, calls: f.calls, commands, kills: () => commands().filter((c) => c.startsWith("kill")) };
}
