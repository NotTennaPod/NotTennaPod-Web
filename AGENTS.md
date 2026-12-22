# NotTennaPod-Web: agent instructions

## The goal

The NotTennaPod browser client. At a high level it follows AntennaPod's user experience (the same library concepts, lists, wording, icons and behaviour), adapted from mobile to the web: browser layouts, mouse and keyboard, no phone-only patterns. It syncs through NotTennaPod-Server, whose protocol is `docs/PROTOCOL.md` in the NotTennaPod-Server repository. It is online-only and has no standalone mode (PROTOCOL §1.1).

It is one of four NotTennaPod repositories, checked out side by side: NotTennaPod-Server, which embeds and serves the built app; NotTennaPod-iOS, the iOS app, whose `Localizable.strings` (Android's English strings) are the source of the generated wording; and NotTennaPod-Android, upstream AntennaPod plus test-only exporters for the Android reference results, whose vector drawables are the source of the generated icons.

The target is AntennaPod's latest tagged release. The code is currently built around AntennaPod 3.12.1; when a new release comes out, compare it with what the code was built around and update the app, its generated wording and icons, its tests and its test data. The [README](README.md) covers building, testing and the code layout.

## The pillars

These are of the utmost importance, in every change:
- The code is elegant and simple, with low technical debt: as simple as it can be while doing what it needs to do, and no simpler. Prefer the simple solution to the complex one. Build each rule once, in the code that owns it, and extend what exists instead of adding a second path. Refactor when a fix needs it.
- Fix the problems that matter, at their cause, and move on. Don't chase edge cases that don't matter, and don't build complex patchworks of code or patches on patches.
- Delicate things still require rigor. Anything that could lose or change a person's data, such as sync, backups, restores, migrations, imports and exports, gets careful design and tests that prove it. Rigor still means one clear design, never a patchwork of guards.
- Never spin in endless rounds of review and fixes on anything, delicate work included. Fix what matters, verify it once, and move on.

## Rules that matter

- Nothing the person did is lost: every action is committed to the pending-write journal in IndexedDB before the app calls it done, so a reload or a closed tab loses nothing and the next page load sends what is left.
- It works in Chromium, Firefox and WebKit.
- Accessibility: every control is reachable by keyboard and named for screen readers, at narrow and wide widths and in right-to-left languages.
- Wording and icons are generated from the sources (`npm run strings`, `scripts/icons.mjs`), never retyped.
- For every difference or failing check, ask whether a person would notice. If yes, fix it; if no, don't spend effort on it.

## How to build and test

Node 24 or later. The browser tests also need Go 1.26 or later (or `NTP_SERVER_BINARY`), `openssl`, and ffmpeg and ffprobe 6 or later ([README](README.md#testing)). Install dependencies with `npm ci` and browsers with `npx playwright install`. Use `NTP_SERVER` for the matching server checkout (default `../NotTennaPod-Server`).

```sh
npm run changed                                # the working tree: what the change reaches, in Chromium
NTP_SINCE=<ref> NTP_SERVER_SINCE=<ref> npm run changed   # include commits, here and in the server
NTP_SERVER_BINARY=<candidate> npm run release  # everything, on a server with this app embedded
```

**The two limits are hard: a change is checked in at most 5 minutes, and a release in at most 8 with three workers.** `scripts/check.ts` holds them, stops a run that passes its limit and names the slowest tests. There is no larger or slower check, on request or on a schedule. Never raise a limit, hide a test in another command, or skip one without saying so. When a run comes near its limit, make the slowest tests faster, merge them, run them beside others, or delete what matters least; never drop coverage of what a person did or their data.

**A test earns its place** only if it guards something a person would notice, nothing else catches the same break, it is at the fastest level that can catch it, and it is worth its seconds. A rule is a unit test on a manual clock; a browser test is for what needs a browser, a server or a file. Firefox and WebKit run only what differs between browsers: media playback, storage, keyboard and focus, and parsing a publisher's HTML.

Run the change check on the tree to be merged, and repeat it only after a conflict or overlapping edits. After a failure fix its cause, run the printed command for that spec and browser, then the change check. A pass alone does not clear an unexplained failure.

A test checks behaviour a person relies on (what they see and do, the journal, the protocol and the server's answers), never comments, formatting, source text, private names or internal call order. When a test fails because it checks the wrong thing, narrow it to its real obligation or remove it; never change the app to satisfy it.

## Before every push

Work happens on branches. Before pushing, make sure everything wanted is merged into `main`. Push only `main`: never another branch, `--all`, `--mirror` or tags.

Always run the privacy scan first, before every push without exception, however small. Scan everything that will be pushed (the tracked files, and the metadata of every commit being pushed) for personally identifiable information or anything else that shouldn't go to GitHub:

- personal names, usernames and email addresses; the commit author and committer must be the project identity;
- home directories and absolute local paths, machine and host names, IP addresses, device and Simulator identifiers, and Apple team IDs;
- keys, tokens, passwords, certificates and signing profiles; documented public keys, such as AntennaPod's Podcast Index pair, are the exception;
- time zones and locale: commit dates must be in UTC, and no local time-zone names, offsets or locale may appear in files, fixtures or logs;
- personal data: real podcast libraries, OPML, databases, listening history and screenshots;
- metadata hidden in binary files, such as EXIF or GPS in images and tags in audio;
- internal notes, mentions of AI tools or review process, logs, build outputs, caches and other artifacts.

Fix anything found before pushing.
