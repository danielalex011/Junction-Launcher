# Crash Assistant fixtures

Trimmed snippets of real crash reports, `latest.log` files and `hs_err_pid*.log` files, used by
`test/crashassistant.test.js`. Each folder is one case; the file names say what the text stands for:

| File | Passed to the analyzer as |
| --- | --- |
| `crash-report.txt` | the crash report from `crash-reports/` |
| `latest.log` | `logs/latest.log` |
| `hs_err.log` | an `hs_err_pid*.log` |
| `output.txt` | the game output Junction captured |

All real snippets were anonymised with the Crash Assistant's own `scrub()` (user names in paths, the player name,
UUIDs, tokens and launch-argument values such as `--xuid`), so they show `<user>`, `<uuid>` and `<hidden>`.

Real snippets come from Junction instances, and from Modrinth App and CurseForge instances on the same PC
(Minecraft 1.20.1 to 26.x; Fabric, Forge, NeoForge, and Sinytra Connector). `harmless-fatal-mixin` puts two real
pieces together: a crash report, and a log whose FATAL mixin line the game survived (it played on for 35 minutes).

Folders starting with `constructed-` are written by hand: no real file showed these messages, so their patterns
are marked `// UNVERIFIED` in `src/core/minecraft/crashanalyzer.js`. Replace them with real snippets when one turns up.
