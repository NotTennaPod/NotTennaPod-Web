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

The generated files are committed, so the NotTennaPod-iOS and NotTennaPod-Android checkouts are needed only to regenerate wording and icons. Wording Android has no string for, because it describes the browser or the server, is kept apart in `src/webStrings.ts`, written in Android's style.

## Testing

The suites:

- `npm run check`: type check, unit tests (`node --test`) and build. The unit tests include a power user's library: a list action over 100,000 episodes is journaled together and sent as facts the server accepts, and a displayed list re-read at a newer head costs one request of at most 200 rows, however far it was scrolled. They also check the server checkout's shared contract vectors (canonical JSON, content hashes, cursors): without `NTP_SERVER` and without `../NotTennaPod-Server` those tests are skipped and say so; with `NTP_SERVER` set, missing vectors fail.
- `npm run journeys`, `npm run player`, `npm run layout`: Playwright suites in Chromium, Firefox and WebKit against a real server, which they build from the server checkout (`NTP_SERVER`, default `../NotTennaPod-Server`). They also read the server checkout's fixtures and contract vectors. Install the Playwright browsers once with `npx playwright install` before running them. A test has no overall time limit; each wait has its own.
  - The journeys (`playwright.journeys.config.ts`: `journeys`, `selection`, `recovery`, `recovery-key`, `import`, `refresh`, `heads`, `sessions`): setup, sign-in, an Android backup import and the everyday actions, each checked on the server; multi select; recovery after a server restore; a session renewal whose answer arrives after logging out and in again; Save recovery key; the library import with its progress, reloads and interruptions; Refresh with its progress; and lists that update in place on a podcast of 5,000 episodes.
  - The player (`playwright.player.config.ts`: `player`, `player-races`, `player-start`, `player-chapters`, `player-close`, `player-close-visible`, `feed`): playback checked on the server through the read API, its races, starting an episode from a slow publisher, closing the playing tab (hidden first, or shown), the MediaSource feed of converted streams, and chapters from a Podcast Index chapters file with the position bar's chapter marks.
  - The layout (`playwright.layout.config.ts`): every screen at 360, 800 and 1280 px, left-to-right and right-to-left, and keyboard-only use. Screenshots go to `.work/layout-shots` for checking by eye.
- `npx playwright test shownotes`: show notes in the three browsers, every fixture rendered under the server's Content Security Policy by a small Node server; it needs no server checkout.
- `npm run acceptance`: the web actor's own test, in Chromium, against a real server.
- The wording check: `node scripts/strings.mjs --check` fails when `src/generated/strings.ts` is not what `npm run strings` makes from the iOS sources, or when either iOS file is missing (`NTP_IOS_STRINGS` and `NTP_IOS_PLURALS`, by default the sibling checkout's).
- The suites that run a server (the journeys, player and layout suites and the web actor's test) build it with Go 1.26 or later (`go` on `PATH`), unless `NTP_SERVER_BINARY` gives a built server. The player suite and the web actor's test make their HTTPS publisher's certificate with `openssl`, whose `req` must take `-addext` (OpenSSL 1.1.1 or later). The player suite also needs ffmpeg and ffprobe on `PATH`: ffmpeg makes its ALAC, Vorbis and Opus episodes, and the server converts with both (ffmpeg 6 or later, with the `aac` and `libopus` encoders). NotTennaPod-Server's README (Development, and Browser media) says more about both.
- The player suite runs the browsers serially so cold media conversion has its own execution slot. Run it separately from heavy builds and race checks, which compete with its deadlines for playback to start and its scenarios of several tabs at once.
- To run the suites on a release candidate instead, give its binary: `NTP_SERVER_BINARY=/path/to/nottennapod-server npm run journeys`. It is checked and run as it is, never rebuilt; the app is still served from this checkout's `dist/`, so check out the candidate's web commit.
- Test data: `test/vectors/queue_*.json` are unchanged copies of NotTennaPod-Server's `contract/vectors/queue_*.json`, so the queue tests run without a server checkout; with one, `npm run check` checks that they are its vectors, byte for byte and all of them (as the shared vectors above: skipped without one, failing with `NTP_SERVER` set and its vectors missing); the shownotes and media fixtures in `test/fixtures/` are written for these tests.

### Which tests run

A change runs the tests relevant to it: `npm run check` and the Playwright suites the table below selects for what it changes, each in Chromium, Firefox and WebKit. Three wider runs are made only when someone asks for them; nothing runs on a schedule.

| Run | Command | What it runs | Time |
| --- | --- | --- | --- |
| SHORT | `npm run short` | The fundamentals, the checks most likely to fail when something is wrong: the wording check; `npm run check` (types, every unit test, among them the pending-write journal, the player's durable saves, the 100,000-episode actions and the contract vectors, and the build); every screen at three widths, in both directions and by keyboard (`npm run layout`); the everyday journeys, each action checked on the server (`e2e/journeys.spec.ts`); and a playing tab closed, after being hidden or while shown, leaves its position on the server (`e2e/player-close.spec.ts`, `e2e/player-close-visible.spec.ts`) | at most 10 minutes; measured 6 minutes (the wording check and `npm run check` under 1, the layout 1.9, the journeys 1.0, closing the tab 2.9; a shared Mac at load 2) |
| MEDIUM | `npm run full` | The whole suite fits well within MEDIUM's two hours, so MEDIUM is FULL | |
| FULL | `npm run full` | Every suite in every browser: the wording check, `npm run check`, `npm run journeys`, `npm run player`, `npm run layout`, the show notes (`npx playwright test`) and `npm run acceptance`, with `NTP_FULL=1` set, so the cases kept for FULL run too: `e2e/heads.spec.ts`' twin with every list answer 300 ms late (per change, `test/listWindow.test.ts` forces the answers that come after a selection ends). Before a release it runs on the release candidate (`NTP_SERVER_BINARY`), and the layout screenshots are checked by eye beside NotTennaPod-iOS's acceptance A | about 25 to 35 minutes |

Each run stops at the first suite that fails. They use the server checkout (`NTP_SERVER`, by default `../NotTennaPod-Server`) and the iOS wording (`NTP_IOS_STRINGS`, `NTP_IOS_PLURALS`, by default the sibling checkout's).

A whole config runs with `npm run <config>`; one spec runs in its config's three browsers with `npx playwright test -c playwright.<config>.config.ts e2e/<name>.spec.ts`. A spec path or filter that matches no test fails ("No tests found"). One invocation takes at most 45 minutes of wall time (measured on a shared Mac: the player config 12 to 18 minutes, the journeys 4 to 11, the layout 2 to 3, the show notes 2, the actor's test 1, `npm run check` under 1); a change's whole verification aims at 2 hours (a `src/ui` change took 27 minutes). A server change selects web suites too: NotTennaPod-Server's `docs/TESTING.md` names them, run here with `NTP_SERVER` pointing at that checkout.

| Change in | Runs, besides `npm run check` |
| --- | --- |
| Any `src/` file except `src/styles.css` (`src/journal`, `src/app`, `src/queue`, `src/api`, `src/player`, `src/ui`, `src/screens`, `src/util`, `src/shownotes`, `src/generated`, `src/i18n.ts`, `src/webStrings.ts`, `src/main.tsx`) | the player, journeys and layout configs and `npm run acceptance`: every `src/` area reaches the player and every screen through its imports, the page-hide, IndexedDB and media behaviour is only observed in these suites, and the actor drives the app by its paths and wording (`e2e/acceptance/ui.ts`) and plays, seeks and pauses through it (`e2e/acceptance/actor.spec.ts`). Also `npx playwright test shownotes` for `src/shownotes`, and the wording check for `src/generated/strings.ts`. A narrower selection needs a finer, file-level map first |
| `src/styles.css` | the layout and journeys configs, the player config (the player bar shares the page) and `npm run acceptance` (the actor operates what the page shows) |
| `scripts/strings.mjs`, or NotTennaPod-iOS's `Localizable.strings` or `.stringsdict` | the wording check, then as `src/generated` |
| `scripts/icons.mjs` | as `src/generated` |
| `e2e/<name>.spec.ts` | that spec in its config, with `NTP_FULL=1` when the change touches a case kept for FULL |
| `e2e/support/*` | every spec that imports it (`rg -l 'support/<name>' e2e`), in its config; for `server.ts` that is every spec but `shownotes` |
| `e2e/acceptance/` | `npm run acceptance` |
| `playwright.<config>.config.ts` | that config |
| `test/` | `npm run check` only; the fakes (`test/fakeServer.ts`, `test/viewSync.ts`, `test/fakeMediaSource.ts`) mirror the server and are checked by the real-server suites of the area they fake |
| `test/vectors/`, or the server's `contract/vectors/` | every vector suite on all three sides (NotTennaPod-Server's `docs/TESTING.md`, "Vector and contract changes"): the server's vector checks in that checkout, the iOS vector host suites after copying the vectors there, and here `npm run check` with `NTP_SERVER` set to that server checkout (which also compares the copies) |
| `package.json`, `package-lock.json`, `tsconfig.json`, `test/tsconfig.json`, `scripts/build.mjs`, `scripts/install-into-server.mjs` | FULL: every suite builds or runs through them |
| Documentation only | nothing |

A change crossing several rows runs the union. A web change reaches NotTennaPod-iOS only through its pinned web commit (`TestSupport/Server/web-version.txt`) and the server's image only through `WEB_COMMIT`; their suites run when those pins move.

## The web actor

`e2e/acceptance/actor.ts` drives the web client for the integration acceptance (NotTennaPod-Server's `docs/PROTOCOL.md` §16): it speaks JSON lines on stdin and stdout, and works the real app in Chromium, one browser profile per installation. Its interface is [docs/ACTOR-PROTOCOL.md](docs/ACTOR-PROTOCOL.md). `npm run acceptance` runs its own test against a real server.

## Layout

- `src/api`: requests to the server's API and its read views.
- `src/journal`: the durable pending-write journal in IndexedDB, the pusher, and recovery after a server restore.
- `src/app`: the tab's sync loop, re-reading displayed views once per newer head, actions, Refresh progress and the library import job.
- `src/ui`, `src/screens`: the shell, the shared components (paged lists, multi select, dialogs) and the screens.
- `src/player`: the player: sessions, saves and the fenced lease in IndexedDB, and the `<audio>` element with the server's relay and converted streams.
- `src/queue`: queue keys and the keep-sorted order, as the server computes them.
- `src/shownotes`: show notes, sanitized and cleaned as Android cleans them.
- `src/generated`: the generated wording and icons.
- `test`: unit tests (`node --test`); `e2e`: Playwright suites against a real server; `e2e/acceptance`: the web actor.

## Licence

GNU GPL v3 or later, like AntennaPod. Icons are AntennaPod's.
