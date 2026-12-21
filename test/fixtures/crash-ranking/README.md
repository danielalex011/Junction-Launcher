# Crash Assistant ranking fixtures

Each JSON file is one case for the suspect ranking and the "what changed since the last good launch" diff
(test/crashassistant.test.js runs them all).

- `crash`: a folder in `../crash` (the real, anonymised crash files the analyzer reads).
- `installed`: the instance's mods now. `lastGood`: the snapshot of the last session that ended without crashing
  (`null`: there was none yet). Mods are `{ modId, title, version }`; `sha1` defaults to `sha-<modId>-<version>`,
  `layer` to `mine`, `enabled` to `true`, `source` to `modrinth`.
- `expect`: the verdict line (`label`, `text`), the change sentence, the ranked suspects as `[modId, tier]`, the other
  suspects shown when Junction isn't sure, the buttons right under the verdict (`lead`, first one's `firstLabel`) and
  whether Find the culprit is offered (`hunt`).

The mods and versions are made up; the crash files are real.
