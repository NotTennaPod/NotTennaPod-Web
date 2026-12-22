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

Two commands, and nothing larger. Each has a hard limit, measured from start to end ([AGENTS](AGENTS.md)):

| When | Command | Runs | Limit |
| --- | --- | --- | --- |
| A change | `npm run changed` | Types, unit tests, and the browser specs the change reaches, in Chromium | 5 minutes |
| A release | `NTP_SERVER_BINARY=<candidate> npm run release` | Everything: also the wording check, every spec in Chromium, and the specs about what differs between browsers in Firefox and WebKit too | 8 minutes with `JOBS=3` |

[scripts/check.ts](scripts/check.ts) holds the limits and runs both. A run past its limit is stopped and fails. Every run names its ten slowest tests: when one grows, make it faster, merge it or delete it. `JOBS` sets the browser workers (by default Playwright's own choice).

- A change is the working tree against HEAD, new files included. `NTP_SINCE=<web-ref>` includes the commits since a base, and `NTP_SERVER_SINCE=<server-ref>` what changed in the server checkout. [scripts/selection.ts](scripts/selection.ts) maps web and server paths to specs; a file it does not know runs every spec.
- A release tests the app embedded in the candidate server (`npm run install-into-server`, then the server's build), and checks that it is this build. Compare changed screens by eye in `.work/layout-shots`.
- `npm run check` is the types, the unit tests and the build alone, in seconds. `npx playwright test e2e/<name>.spec.ts --project=<browser>` runs one spec.

After a failure, fix the cause, run the printed command for that spec and browser (with the same server binary), then the change check. Passing alone does not explain a failure beside other work.

### What the tests need

- The server checkout (`NTP_SERVER`, default `../NotTennaPod-Server`) for its fixtures and contract vectors. The browser tests build its server with Go 1.26 or later, unless `NTP_SERVER_BINARY` gives one. Without a checkout the vector tests are skipped and say so; with `NTP_SERVER` set, missing vectors fail.
- The browsers, once: `npx playwright install`.
- `openssl` (1.1.1 or later) for the HTTPS publisher's certificate, and ffmpeg and ffprobe 6 or later, with the `aac` and `libopus` encoders.
- The wording check compares `src/generated/strings.ts` with the iOS sources (`NTP_IOS_STRINGS` and `NTP_IOS_PLURALS`, by default the sibling checkout's); it runs at a release and when the wording changes.

Each spec starts its own server, publisher and profiles, so specs run beside each other. Stores go on the shared RAM volume of the server checkout's `scripts/test-tmp.sh` when there is one.

### What is tested where

- **Unit tests** (`test/`, on Node with a fake IndexedDB, media element and server): the journal, the pusher, recovery and protocol 2, the player's rules and its races, list windows, imports, exports and the queue. Most rules are proved here, on a manual clock.
- **Browser tests** (`e2e/`): what needs a real browser, server or file.
  - In all three browsers: `player`, `player-close`, `player-races`, `player-start` and `feed` (playback, checked on the server, and closing the playing tab), `journeys` (setup, sign-in, an import, the everyday actions and a reload), `keyboard` (Tab, the arrows, Enter, Escape and focus) and `shownotes` (a hostile publisher's HTML under the server's Content Security Policy).
  - In Chromium: `recovery`, `recovery-key`, `protocol2`, `sessions` and `replace` (nothing lost across a restore, an absence, a renewal and a replaced library), `import` and `export` (Android's database and OPML), `heads`, `selection`, `refresh`, `settings`, `player-chapters` and `layout` (every screen at 360, 800 and 1280 px, left-to-right and right-to-left).

Test data: `test/vectors/` holds unchanged copies of the server's `queue_*.json` and `absence.json`, checked against the checkout byte for byte; the show notes and media fixtures are written for these tests. When the server's vectors change, copy them, run `npm run check`, and run the server and iOS checks its `docs/TESTING.md` lists. A web change that ships also moves the server's `WEB_COMMIT` and iOS's `TestSupport/Server/web-version.txt`.

## Layout

- `src/api`: requests to the server's API and its read views.
- `src/journal`: the durable pending-write journal in IndexedDB, the pusher, recovery after a server restore, and protocol 2's reconnection, Use the server's library and Synchronization log (the browser speaks protocol 2 only once the server offers it).
- `src/app`: the tab's sync loop, re-reading displayed views once per newer head, actions, Refresh progress, the library import job and the library export (its barrier, job and download).
- `src/ui`, `src/screens`: the shell, the shared components (paged lists, multi select, dialogs) and the screens.
- [`src/player`](docs/ARCHITECTURE.md) handles sessions, saves and the fenced lease in IndexedDB, and the `<audio>` element with the server's relay and converted streams.
- `src/queue`: queue keys and the keep-sorted order, as the server computes them.
- `src/shownotes`: show notes, sanitized and cleaned as Android cleans them.
- `src/generated`: the generated wording and icons.
- `test`: unit tests (`node --test`); `e2e`: Playwright suites against a real server.

## Licence

GNU GPL v3 or later, like AntennaPod. Icons are AntennaPod's.
