# NotTennaPod-Web

The browser client of NotTennaPod: Android AntennaPod's screens, wording and icons in a browser, synced through NotTennaPod-Server. It is not affiliated with AntennaPod.

**AntennaPod version.** The target is AntennaPod's latest tagged release. The current code is built around AntennaPod 3.12.1 and is updated as new releases come out; version numbers in the code, tests and test data record what each part was built and checked against.

The server serves the built app itself (one binary), so a browser opens the server's address and signs in.

The sync protocol is NotTennaPod-Server's `docs/PROTOCOL.md`; comments here cite its sections as `PROTOCOL §N`.

## Building

Node 24 or later (from https://nodejs.org/ or `brew install node`). Dependencies are pinned in `package-lock.json`. Clone NotTennaPod-Server next to this checkout (as `../NotTennaPod-Server`): the install step and the Playwright suites use it, and the unit tests read its contract vectors.

```sh
npm ci
npm run check                # type check, unit tests, build
npm run install-into-server  # copy dist/ into ../NotTennaPod-Server/internal/webui/dist
```

`NTP_SERVER=/path/to/NotTennaPod-Server npm run install-into-server` installs into another server checkout. Then rebuild the server (`make build` there) to embed the app. The installed files are ignored in the server checkout, so it stays clean.

Wording and icons are generated, never retyped:

- `npm run strings` converts NotTennaPod-iOS's `Localizable.strings` and `.stringsdict` (Android's English strings) into `src/generated/strings.ts`. It reads `../NotTennaPod-iOS/App/Resources/en.lproj/Localizable.strings` and the `.stringsdict` beside it; set `NTP_IOS_STRINGS` to use another `Localizable.strings` file, and `NTP_IOS_PLURALS` another `.stringsdict`.
- `node scripts/icons.mjs` converts Android AntennaPod's vector drawables into `src/generated/icons.ts`. It reads them with git from the NotTennaPod-Android checkout at `../NotTennaPod-Android`, which must have the tag `3.12.1`; set `NTP_ANDROID` to use another checkout.

The generated files are committed, so the NotTennaPod-iOS and NotTennaPod-Android checkouts are needed only to regenerate wording and icons or to check the wording against iOS. Wording Android has no string for, because it describes the browser or the server, is kept apart in `src/webStrings.ts`, written in Android's style.

## Testing

The suites:

- `npm run check`: type check, unit tests (`node --test`) and build. The unit tests include a power user's library: a list action over 100,000 episodes is journaled together and sent as facts the server accepts, and a displayed list re-read at a newer head costs one request of at most 200 rows, however far it was scrolled. They also check the server checkout's shared contract vectors (canonical JSON, content hashes, cursors): without `NTP_SERVER` and without `../NotTennaPod-Server` those tests are skipped and say so; with `NTP_SERVER` set, missing vectors fail.
- `npm run journeys`, `npm run player`, `npm run layout`: Playwright suites in Chromium, Firefox and WebKit against a real server, which they build from the server checkout (`NTP_SERVER`, default `../NotTennaPod-Server`). They also read the server checkout's fixtures and contract vectors. Install the Playwright browsers once with `npx playwright install` before running them. Each config has an overall time limit. Individual waits keep their own deadlines.
  - The journeys (`playwright.journeys.config.ts`: `journeys`, `selection`, `recovery`, `recovery-key`, `import`, `replace`, `refresh`, `heads`, `sessions`, `export`, `protocol2`): setup, sign-in, an Android backup import and the everyday actions, each checked on the server; multi select; recovery after a server restore (also beside three phones recovering at once, without a reload; of a change the restored server can only take as a late one once the history before it was compacted; and a browser removed after the backup staying out); a session renewal whose answer arrives after logging out and in again, catching up after an open event stream falls silent; Save recovery key; the library import with its progress, reloads and interruptions; Replace library with its confirmation, and a browser signed out by a Replace elsewhere; Refresh with its progress; lists that update in place on a podcast of 5,000 episodes; Settings' Backup & restore, whose Database export opens as AntennaPod's database with what the server's views show, with its OPML export, two tabs at once, its Export error and its layout; and protocol 2 (skipped by a server that offers only protocol 1): the browser's declared version and stamp, Use the server's library, a change merged by itself after 40 days without the server (the server's clock moved with `--dev-clock-offset`, so its daily job runs the account's first compaction), a change made in the browser while a phone was away merged with the phone's, the later change winning, and both browsers kept signed in when the server's database is put back to an older copy.
  - The player (`playwright.player.config.ts`: `player`, `player-races`, `player-start`, `player-chapters`, `player-close`, `player-close-visible`, `feed`): playback checked on the server through the read API, its races, starting an episode from a slow publisher, closing the playing tab (hidden first, or shown), the MediaSource feed of converted streams, and chapters from a Podcast Index chapters file with the position bar's chapter marks, hover previews and ten-second arrow jumps.
  - The layout (`playwright.layout.config.ts`): every screen at 360, 800 and 1280 px, left-to-right and right-to-left, with Replace library's confirmation, and keyboard-only use. Screenshots go to `.work/layout-shots` for checking by eye.
- `npm run shownotes`: show notes in the three browsers, every fixture rendered under the server's Content Security Policy by a small Node server; it needs no server checkout.
- `npm run acceptance`: the web actor's own test, in Chromium, against a real server.
- The wording check: `node scripts/strings.mjs --check` fails when `src/generated/strings.ts` is not what `npm run strings` makes from the iOS sources, or when either iOS file is missing (`NTP_IOS_STRINGS` and `NTP_IOS_PLURALS`, by default the sibling checkout's).
- The suites that run a server (the journeys, player and layout suites and the web actor's test) build it with Go 1.26 or later (`go` on `PATH`), unless `NTP_SERVER_BINARY` gives a built server. The player suite and the web actor's test make their HTTPS publisher's certificate with `openssl`, whose `req` must take `-addext` (OpenSSL 1.1.1 or later). The player suite also needs ffmpeg and ffprobe on `PATH`: ffmpeg makes its ALAC, Vorbis and Opus episodes, and the server converts with both (ffmpeg 6 or later, with the `aac` and `libopus` encoders). NotTennaPod-Server's README (Development, and Browser media) says more about both.
- Playwright runs independent specs and browsers in parallel. Each server has its own loopback port and data folder. The server checkout's `scripts/test-tmp.sh` holds a shared RAM-backed temporary folder until the last run finishes, when available. Without it, the suites use the usual temporary folder.
- Setting `NTP_SERVER_BINARY` uses that executable without rebuilding it. Development runs serve this checkout’s `dist/`. The release command uses the app embedded in the binary and checks that its index names this build’s hashed script and stylesheet.
- Test data: `test/vectors/queue_*.json` and `test/vectors/absence.json` are unchanged copies of NotTennaPod-Server's `contract/vectors/queue_*.json` and `contract/vectors/absence.json`, so the queue and absence tests run without a server checkout; with one, `npm run check` checks that they are its vectors, byte for byte and all of them (as the shared vectors above: skipped without one, failing with `NTP_SERVER` set and its vectors missing); the shownotes and media fixtures in `test/fixtures/` are written for these tests.

### Which tests run

Run these commands at the web checkout’s root. [The selection map](scripts/selection.ts) matches web and server paths to Playwright specs. A change combines those specs once. A release runs the whole config of each affected spec. Unclassified code takes every config.

| When | Command | What runs |
| --- | --- | --- |
| Change | `npm run changed` | `npm run check` plus the affected specs in Chromium. Includes staged, unstaged and new files since HEAD. Set `NTP_SINCE=<web-ref>` to include commits since that ref. Changes to the English strings or their generator also check the wording. |
| Merge | No separate run | After a conflict or overlapping changes, run the affected selection on the merged tree. Include consumers of changed APIs, vectors, wording or pins. |
| Release | `NTP_SINCE=<shipped-web-ref> NTP_SERVER_SINCE=<shipped-server-ref> NTP_SERVER_BINARY=<binary> npm run release` | Compare commits through HEAD. Check wording, types, unit tests and build. Always run the signed-in journeys and protocol 2 in Chromium against the embedded app. Run changed configs in Chromium, Firefox and WebKit, including that smoke just once. The actor uses Chromium only. |
| On request | `npm run full` | Wording, check and all configs in every supported browser. The old `NTP_FULL=1` switch adds no cases. |

Use the matching server checkout (`NTP_SERVER`) for fixtures and vectors. For releases, always set `NTP_SERVER_SINCE` to the shipped server ref or explicitly set `NTP_SERVER_SINCE=unchanged` if the server is unchanged. For a change, set it when the server changed. The same selection works for changes and releases. For example, a media API change selects player, a sync change selects journeys, player and the actor, and a read API change adds layout. For releases use the candidate checkout and its matching iOS wording. Compare affected layout screenshots by eye.

After a failure, fix the cause and run the printed command for that spec and browser. Keep the same server, binary and any seed. For example, `NTP_EMBEDDED=1 npm run journeys -- e2e/export.spec.ts --project=webkit` repeats a release failure with the candidate binary still set. The whole file includes any serial cases skipped after the failure. Also run the change check for the fix. A pass in isolation alone does not explain the failure. Other passing specs stand.

For shared vectors, copy the server’s changed files, run `npm run check` with `NTP_SERVER` set, and run the server and iOS vector checks listed in NotTennaPod-Server’s `docs/TESTING.md`. Regenerate wording and icons when their sources change. A web pin change also needs the consuming iOS candidate (`TestSupport/Server/web-version.txt`) or server image (`WEB_COMMIT`) checked.

## The web actor

`e2e/acceptance/actor.ts` drives the web client for the integration acceptance (NotTennaPod-Server's `docs/PROTOCOL.md` §16): it speaks JSON lines on stdin and stdout, and works the real app in Chromium, one browser profile per installation. Its interface is [docs/ACTOR-PROTOCOL.md](docs/ACTOR-PROTOCOL.md). `npm run acceptance` runs its own test against a real server.

## Layout

- `src/api`: requests to the server's API and its read views.
- `src/journal`: the durable pending-write journal in IndexedDB, the pusher, recovery after a server restore, and protocol 2's reconnection, Use the server's library and Synchronization log (the browser speaks protocol 2 only once the server offers it).
- `src/app`: the tab's sync loop, re-reading displayed views once per newer head, actions, Refresh progress, the library import job and the library export (its barrier, job and download).
- `src/ui`, `src/screens`: the shell, the shared components (paged lists, multi select, dialogs) and the screens.
- [`src/player`](docs/ARCHITECTURE.md) handles sessions, saves and the fenced lease in IndexedDB, and the `<audio>` element with the server's relay and converted streams.
- `src/queue`: queue keys and the keep-sorted order, as the server computes them.
- `src/shownotes`: show notes, sanitized and cleaned as Android cleans them.
- `src/generated`: the generated wording and icons.
- `test`: unit tests (`node --test`); `e2e`: Playwright suites against a real server; `e2e/acceptance`: the web actor.

## Licence

GNU GPL v3 or later, like AntennaPod. Icons are AntennaPod's.
