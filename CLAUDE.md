# CLAUDE.md — working on Junction

Junction is an Electron Minecraft launcher that installs mods/modpacks from **both Modrinth and CurseForge**. Plain JavaScript (CommonJS), no framework, no TypeScript, no bundler. The maintainer develops on **Windows** and commits with GitHub Desktop.

## Commit messages
- The first line is the summary itself, e.g. `v0.1.44: Warn about unknown files`.
  Never start it with "Summary:" and never put two spaces after anything.
- Leave out empty sections; don't write "(nothing)".
- Before suggesting a message, check `git log`. If earlier work in this session is
  already committed, write a message for only the uncommitted changes.
- The first line uses the current version from package.json; until it is released, every commit reuses it.

## Commands

```bash
npm install          # once
npm start            # run the app from source
npm test             # node:test suites in test/*.test.js — must pass before every commit
npm run test:quiet   # same suites, prints only failures + one pass/fail line (use this one)
npm run dist:win     # release build into dist/: .exe installer, .msi and .zip (run on Windows; first see Before a release)
npm run deploy:dev   # fast build (no zip/installer) into the dev folder + desktop shortcut; see Conventions
```

- `npm test` uses a simulated network, never the real APIs. When you change something that talks to Modrinth, CurseForge, Mojang, Fabric/Quilt/Forge/NeoForge or Microsoft, **also try it for real with `npm start`**. The test fixtures reflect API shapes as of late 2026; if a real response differs, fix the code *and* update the fixture.
- To test a build, the maintainer unzips `dist/Junction-<version>-win-x64.zip` into a separate folder outside the repo. His instances live in `%APPDATA%\Junction\data`, not in that folder.

- `npm run vendor` re-copies the skinview3d bundle and the licenses of the code inside it (skinview3d, three.js, skinview-utils) from node_modules into src/renderer/vendor/. Run it when the skinview3d version changes. Keep the LICENSE files there: MIT requires them to ship with the bundle (electron-builder's `src/**/*` already includes them).

## Before a release

1. Check the latest release on GitHub before choosing the version number.
2. Ask the maintainer to confirm that the list of changes is final. Don't start the release build before he says yes. New ideas after that go in the next version.
3. After he has pushed, clone the repo from GitHub into a temp folder and run `npm ci` and `npm test` there.
4. Only if everything passes, run `npm run dist:win` in the normal repo folder (the clone has no `build-config.json`), with a clean tree on the same commit. Then follow "Publishing a release" in README.md.

## Layout

```
src/core/            engine — plain Node, must NEVER require('electron') (keeps it testable)
  context.js         builds ctx { paths, settings, http, tasks, crypto } passed to everything
  http.js            fetch wrapper; download() hashes while streaming, verifies, then renames; obeys the running task's Cancel / Pause
  tasks.js           TaskManager: progress, speed/ETA, cancel, pause/resume, heavy-install queue, saved history (activity.json)
  taskcontext.js     AsyncLocalStorage that lets http.download() and pool() find the running task (no signal threading needed)
  settings.js        settings.json; secrets encrypted; built-in defaults from build-config.js
  build-config.js    official-build sign-in ID + CurseForge key (build-config.json / env vars)
  instances.js       instance folders, content.json index, listContent(), icons
  minecraft/         versions (inheritsFrom merge), install (libs/natives/assets), java (Mojang runtimes; when the Java is installed, Play waits at most 4 s for Mojang's list of newer builds), launch args; Crash Assistant: crashanalyzer.js (pure: crash texts + mod list -> cause, mods, fixes; one rule table in priority order; patterns not seen in a real file are marked // UNVERIFIED; scrub() hides paths, tokens, ids) and crashfiles.js (the files a session left, the jar package index cached per sha1 in cache/crash-packages.json, <instance>/crash-assistant.json kept until a clean session), modchanges.js (mods snapshot at launch, kept as <instance>/last-good-launch.json when the session ends without crashing and wasn't stopped or a culprit test; diffMods feeds the suspect ranking: rule's mod > changed and named in the crash > changed > stack trace > Suspected Mods; the card is short: headline ("Cause:" / "Most likely cause:", or the change itself when it IS the cause, e.g. "This started after you turned off Fabric API"), one sentence, one main fix, mod chips, Copy summary, "What the logs say"; with a definite cause, changed mods that aren't the cause are no suspects and get no Go back; Go back is content/manager.rollbackMod, recorded like an update) and culprit.js (Find the culprit: half-split over the switched-on non-library mods, state in <instance>/culprit-hunt.json, a last check with only the final mod off, the culprit stays off and the rest is turned back on; modpack mods are only turned off and the start dialog says so); fixtures in test/fixtures/crash and test/fixtures/crash-ranking
  loaders/           Fabric/Quilt (meta JSON) and Forge/NeoForge (headless official installer)
  sources/           modrinth.js, curseforge.js (normalised shapes), index.js (merged search), fingerprint.js
  content/           manager.js (install/deps/dedupe/updates/undo), sharedlookups.js (stands in for sources while Home checks all instances for updates: every mod and pack is asked about once, in full batches; made for one check, failures are never remembered), modpacks.js, packlink.js (linked packs: labels, compare, pack updates, backups), secondpack.js (a second linked pack: convert a template layer, add missing files, unlink), shared.js (mods both packs ship: which copy is used), templates.js (instance templates: save, plan/review matching, apply; also on top of a modpack), export.js, importer.js, blocked.js, metadata.js, fit.js (loader + Minecraft version: whether two packs / a mod and an instance can be combined at all, and the sentences saying why not; refused from the site's version listing before any download, an empty list never blocks), modreqs.js (what jars declare: dependencies, ranges, incompatibilities; the loader's own rules, pure), depfix.js (check before Play, fix review, apply + backup; misfits(): switched-on jars made for another loader, flagged in the Mods list; Undo via packlink.undo, action 'fix'; warnings waved through are remembered per instance in modcheck.json, keyed by the two files' sha1, dropped once the warning is no longer found; loader problems are never remembered), codecheck.js (what compiled mods call or read of each other that isn't there: classes, methods, fields; only a warning; skips mixins, datagen, pairs a linked pack ships together), codecache.js (what codecheck read from each jar, kept per instance in cache/codejars so only new or changed jars are read again; 40+ mods run in a worker thread, codeworker.js, which shares 40+ unread jars out over up to 6 helper threads; raise its FORMAT whenever parseClass or summarise reads something else), siblings.js (a mod published as one project per loader, c2me-fabric / c2me-neoforge: used when a template or Send re-resolves for another loader, only when the original's owner owns it too (Modrinth: the accepted is_owner member from API v3, role text is free-form, or the same organization; CurseForge: the first author); other team members never count + same name without loader words + a version; never on name alone), modnames.js (names for mod IDs: installed title > log name > known library name; Fabric API's modules fold into fabric-api; used by the Crash Assistant and the check before Play), modknow.js (Junction's own notes on pairs of mods that don't say it themselves; every entry names its source), jarfile.js (read-only jar reader that accepts jars adm-zip refuses; use it for looking inside mods)
  auth/accounts.js   Microsoft device-code → Xbox → XSTS → Minecraft; offline accounts
  screenshots.js     the Screenshots page: list(), and locate(id, file name), the one gate to a real path (plain picture name, real path directly in that instance's screenshots folder, no links); thumbnails in cache/screenshots, made one at a time; Electron's part (shrink, clipboard, Explorer, shell.trashItem) comes in from main.js. Pictures are served as junction-icon://screenshots/<id>/<thumb|full>/<file>, so the CSP has no extra scheme
  skins.js, png.js   wardrobe + history (data/wardrobe), strict PNG skin checks, Mojang skin/cape/name-lookup calls (token only to api.minecraftservices.com); src/renderer/skins.js is the page, vendor/ holds the bundled skinview3d
  iconart.js, instanceicons.js   instance icon editor: 30 16x16 pixel symbols from the Pixel Icons set (rules: 1px #1b1420 outline around every shape, light from the top left, palette colours only, no soft shading), one letter per pixel from PALETTE (the set's exact colours, outline drawn in), the tile adds a soft drop shadow + 12 colours (renderIcon → icon.png, no Electron; bump ART_VERSION when drawings change and saved symbol icons are redrawn on start), saving symbol / picture / letter / pack picture, recents in data/icon-recents; src/renderer/iconeditor.js is the window (crops pictures on a canvas, core re-checks the PNG)
src/main/main.js     Electron main: IPC handlers (`handle('area:action', fn)`), tasks, protocol, windows
src/main/preload.js  the ONLY bridge: window.junction.call(channel, ...args) / on(event, cb)
src/renderer/        index.html, styles.css, and plain scripts sharing one global scope (no bundler; order is in index.html):
                     helpers (h(), icons, formatters) · dialogs (toast/modal/menu, new instance, export, blocked) · activity (tasks, launching)
                     accounts · groups (the Library's sections: New / Edit group, Move to group…, dragging cards between groups) · library · import · searchpages (searchPager: page-by-page search, shared by Browse and miniSearch; SEARCH_SORTS) · newtemplate ("New template…" steps inside the New instance window, miniSearch) · templates · instance (page, logs, settings tabs) · content (list, selection bar, send) · updates · browse (also openPictureViewer, the large view the gallery and Screenshots share) · screenshots · settings
                     app.js (state, navigation, startup; loads last and runs init())
test/                *.test.js + helpers.js (makeCtx with fake fetch, fabricJar/forgeJar builders) + fakedom.js (runs the real renderer scripts without a browser; see newtemplate.test.js)
tools/               ui-check.js (`node tools/ui-check.js <data folder>`: runs the real app on a copy, checks the account menus on every page, the Screenshots page at 90% and 125% with made-up pictures from fake-shots.js, prints window errors; window errors are also logged to <data>/logs/window-errors.log by src/core/errorlog.js); mock-network.js + seed-demo.js for offline UI work (mock-packs.js: made-up Fabric / Forge / NeoForge packs, search "combo"; test/combos.test.js uses them); make-icons.js draws the app icons as pixel art (build/icon.png, build/icon-dev.png with a DEV badge, and the 256 px window icons in src/renderer; edit the drawing there and run it again); real-install.js runs prepareInstance against the real services (node tools/real-install.js [case...] [--dir folder]); deploy-dev.js is `npm run deploy:dev`
```

Data flow for a feature: core function → `handle('x:y', …)` in main.js → `call('x:y', …)` in the matching src/renderer file. Long jobs go through `ctx.tasks.run(title, (t) => …, { kind, icon, heavy, createsInstance })` so they show in the Activity panel (`t.onCancel(fn)` registers cleanup for Cancel; `heavy` installs run one at a time).

## Shared data shapes

- **Project** (search hit / details): `{ source: 'modrinth'|'curseforge', id, slug, title, summary, icon, url, type: 'mod'|'modpack'|'resourcepack'|'shader', ... }`. Merged hits add `alsoOn: [{source, id, slug, url}]`.
- **Version**: `{ source, id, projectId, versionNumber, gameVersions, loaders, releaseType: 'release'|'beta'|'alpha', date, files: [{url, filename, sha1, sha512?, size, primary}], deps: [{source, projectId, versionId?, type}] }`. CurseForge file IDs are numbers, Modrinth IDs are strings, so compare with `String(a) === String(b)`.
- **content.json** (per instance): `files["mods/x.jar"] = { source ('modrinth'|'curseforge'|'local'|'pack' = shipped inside a modpack's overrides), projectId, versionId, title, versionName, icon, projectUrl, fileUrl, sha1, meta: {modId, name, version, loader, environment?}, sides?: {client, server} (Modrinth client_side/server_side), pinned?, fromPack?, packChanged?, packFile? }` (`fromPack` = the linked pack's own file, matched by hash; `packFile` = what Restore pack version puts back). `idx.packLabels.versionId` says which pack version the labels belong to. In a linked pack (`isLinkedPack(inst)`) fromPack files are locked: no updates, remove or pin, only turning off. A second linked pack (`inst.pack2`, `hasSecondPack(inst)`) has its own locked layer: `fromPack2`, `idx.packLabels2`, `pack-record-2.json`; a mod both ship (same project) is used in the newer copy (v0.2.10, `content/shared.js`), the main pack wins configs and other override files. A copy labelled yours that is byte for byte one of the packs' files counts as that pack's; one that is neither stays (state `changed`). When the mod check moves a shared mod to the other pack's copy, `inst.copyChoices[projectKey] = { layer, at }` keeps it on later updates (`info.prefer`, set by `versionInfo(pairs, { inst })`, only while that layer's copy is there). **Never read `fromPack`/`fromPack2` directly: use `layerOf(entry)` ('pack' | 'pack2' | 'mine'; core in instances.js, renderer in helpers.js). test/secondpack.test.js fails on a direct read.** `failed["mods/y.jar"] = { path, urls, hashes, size, error, source, layer, ... }` is the list of pack files that couldn't be downloaded (retry / repair read it). A swapped library keeps its layer with `packChanged` (or moves to the pack whose file it now is) and gets `libraryFix: { from, at }`. `listContent()` adds `clientOnly` (jar `environment` = client, or Modrinth server_side = unsupported).

- **Instance groups**: `inst.group` (instance.json) is only a name, so a group exists while an instance is in it; names ignore case. Change it through `instances.saveGroup / setGroup / removeGroup`. Folded ones are in the setting `libraryGroupsCollapsed` (lower-case names, '' = No group). The Library's search (`searchLibrary`, kept in `libraryQuery` across redraws) and order (`librarySort`) are in library.js.
- **Combining**: a second pack, and a template saved from a modpack, must match loader and Minecraft version (`fit.js`; reviews return `{ early: true, blocked }` before downloading). A hand-made template is looked up again per project, with a `note` in the review. On a two-pack instance, both packs' update checks only offer versions for its loader and MC (`fit.newestUpdate`; badges, Home and "Update both" follow); with one pack an update may move both. Home's cache drops what no longer fits (`PACK_UPDATE_RULE` re-checks caches from an older rule). `content:addFiles` returns `{ added, rejected: [{ file, why }] }`. Nothing may depend on a particular pack's names, ids or version style.

## Rules — don't break these

**Security**
- Paths from modpacks, zips or other launchers go through `util.safeJoin()`. Never `path.join` untrusted relative paths.
- Downloads are verified with sha1/sha512 whenever the API gives one.
- The CurseForge key is only sent to `api.curseforge.com` / `*.forgecdn.net` (see `http.headersFor`).
- Never log the Minecraft access token: `launch.js` redacts it, so keep it that way.
- Never commit `build-config.json`.
- UI: put API text in the DOM via the `h()` helper (textContent), never `innerHTML`. Project descriptions only render inside the sandboxed iframe (no scripts).
- New `on('event')` names in the renderer must also be added to `EVENTS` in preload.js, and renderer scripts share one global scope, so top-level names must be unique (test/renderer.test.js checks both).
- The renderer has no Node access; add new capabilities as IPC handlers.

**Respect the platforms**
- If a CurseForge file has `downloadUrl: null`, the author disabled third-party downloads. Use the blocked-download flow (open the page, watch the Downloads folder). Never build `edge.forgecdn.net` URLs to get around it.
- Modrinth needs a descriptive User-Agent (already set in http.js).
- Be gentle with the CDNs: `http.download` retries 429/5xx and timeouts with backoff (honours Retry-After) and holds at most 6 downloads per CDN host. Never show a response body to users: errors reach the UI as `describeError()` sentences.

**Other launchers' data is read-only**
- The importer copies instance folders, never moves or edits them.
- Modrinth App's `app.db` is read from a temp copy (plus its `-wal` file) with `node:sqlite`; sql.js is the fallback.

**UI gotchas**
- In `h()`, write conditional children as `cond ? el : null`. A shim in helpers.js drops null/false from `append`/`replaceChildren`. Keep the shim.
- `hidden` works on anything because styles.css forces `[hidden] { display: none !important; }`. Keep that rule: without it `.btn` and friends show "hidden" elements.
- CSS order matters: generic rules like `.list { overflow: hidden }` and `.item { grid-template-columns }` come later in styles.css than some specific ones. Use compound selectors (`.list.upd-list`, `.item.upd-row`) for overrides.
- Local instance pictures are served through the `junction-icon://<instance-id>/` protocol (allowed in the CSP).
- Play and Install inside `.card` are tinted until the card is hovered or focused. Use a filled button only for the page's one main action. Settings most people never need go in a folded Advanced part that opens by itself when something in it is set.

## Working cheaply

- Run `npm run test:quiet`, not `npm test` (the clone check before a release does use `npm test`).
- `grep` first, then read only the functions you need (Read with offset/limit); don't open whole files.
- Screenshots only for visual changes; text checks (`read_page`, CDP `innerText`) otherwise.
- Pipe long build output through `tail`.
- When unsure how Electron, electron-builder, Node.js or another library works, look it up with Context7 instead of guessing. Never use it for this repo's own code.
- Prefer small, targeted edits over rewriting whole files.

## Conventions

- The version in package.json goes up only for a GitHub release (patch: 0.1.7 → 0.1.8), never per change set or fix. While the current version has no GitHub release yet, keep it, even if commits with that number are already pushed. Every change set still adds or adjusts tests.
- Before saying something is or isn't committed (or which version a change is in), check with `git log` and `git status`. The maintainer commits on his own, so the session's memory is not a reliable source.
- Commit message format (the maintainer pastes this into GitHub Desktop):
  ```
  vX.Y.Z: <short description, under ~70 chars>

  Added
  - ...
  Fixed
  - ...
  Changed
  - ...
  ```
- When a change set is finished and the tests pass, run npm run deploy:dev so the maintainer can open the new build from the desktop shortcut. If it says Junction is running, ask him to close it, then run it again.
  - It builds `electron-builder --win --dir` once, replaces the contents of `JUNCTION_DEV_DIR` (default `DocumentsJunction-Launcher developer`) and refreshes the desktop shortcut. It never closes Junction and never starts a second build.
- README.md is for players/visitors. Don't put personal setup notes in it; developer setup goes in its "Building it yourself" section.
- Plain, friendly wording in the UI. Error messages say what to do next.

## Known gaps

- Forge for Minecraft < 1.13 isn't supported (legacy installers have no headless mode).
- If Microsoft sign-in fails with `APP_NOT_APPROVED` (403 from login_with_xbox), Mojang hasn't approved the Azure app ID yet. That's not a code bug.
- Never verified live yet: game launch, Forge/NeoForge installer runs, Microsoft sign-in, CurseForge modpack install. Expect a few real-world fixes there.

## Offline UI work / screenshots

```bash
node tools/seed-demo.js C:\tmp\junction-demo
set JUNCTION_DATA=C:\tmp\junction-demo
set JUNCTION_FETCH_MOCK=%CD%\tools\mock-network.js
npm start
```

Search "slow" under Modpacks in the mock network for a pack with big, slowly streaming files (`JUNCTION_SLOW_MBPS`, default 1.5): handy for the Activity panel. If another Junction is open, add `--user-data-dir=<temp folder>` to `npx electron .`.

Electron user-data folders for screenshot runs (`--user-data-dir`) always go in the system temp folder (`%TEMP%`, e.g. `%TEMP%\junction-ud-1280x800`), never inside the repo. `tmpud-*/` is in .gitignore as a safety net.

`JUNCTION_SCREENSHOT=<png>` (plus optional `JUNCTION_SCREENSHOT_JS="go('settings')"` and `JUNCTION_SCREENSHOT_WAIT=1500`) makes the app run the snippet, save a screenshot and quit. It's handy for checking UI changes.
