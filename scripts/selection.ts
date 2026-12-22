// Which browser specs a change runs, in Chromium. A release runs them all.
import { globSync } from "node:fs";
import { basename } from "node:path";

const specs = globSync("e2e/**/*.spec.ts").map((path) => path.replaceAll("\\", "/")).sort();

// Specs that go together: the player's, those a synced change can reach, and
// everything that runs against a server.
const player = "player player-races player-start player-chapters player-close feed";
const journeys = "journeys selection recovery recovery-key import replace refresh heads sessions export settings protocol2 keyboard";
const sync = `${journeys} ${player}`;
const served = `${sync} layout`;
const all = `${served} shownotes`;

// First match wins. An unknown input takes every spec, so a new shared file
// cannot silently lose coverage.
const inputs: [RegExp, string][] = [
  [/^(docs\/|.*\.md$|LICENSE$|\.gitignore$)/, ""],
  [/^e2e\/support\/(phone|owner)\.ts$/, "protocol2 recovery"],
  [/^e2e\/support\/offer\.ts$/, `journeys selection recovery import replace refresh heads sessions export protocol2 ${player}`],
  [/^(e2e\/support\/player\.ts|test\/fixtures\/media\/)/, `${player} export`],
  [/^e2e\/support\//, served],
  [/^(test\/fixtures\/shownotes\/|src\/shownotes\/)/, "shownotes"],
  [/^test\/tsconfig\.json$/, all],
  [/^test\//, ""],
  [/^src\/app\/exportJob\./, "export"],
  [/^src\/ui\/BackupRestore\./, "export import replace journeys layout"],
  [/^src\/(app\/import|ui\/Import|ui\/importText|ui\/ReplaceLibrary)/, "import replace journeys layout"],
  [/^src\/(app\/keys|ui\/[Rr]ecoveryKey)/, "recovery-key journeys layout"],
  [/^src\/journal\/(recovery|successor|synclog)\./, "recovery protocol2 sessions journeys"],
  [/^src\/journal\//, sync],
  [/^src\/app\/(heads|useView)\./, "heads sessions journeys selection refresh protocol2"],
  [/^src\/(app\/(refresh|feedLogin)|ui\/(FeedErrorDialog|feedStatus|podcastDialogs))\./, "refresh journeys layout"],
  [/^src\/(queue\/|app\/queueOps\.|ui\/(SortDialog|bulk|selection)\.)/, "journeys selection heads player layout"],
  [/^src\/ui\/paged\./, "heads selection journeys layout"],
  [/^src\/player\/chapters\./, "player player-chapters"],
  [/^src\/player\/(Player\.tsx|player\.css)$/, "player player-chapters player-races layout export"],
  [/^src\/player\//, `${player} export`],
  [/^src\/screens\/Settings\./, "journeys sessions recovery recovery-key protocol2 export import replace layout"],
  [/^src\/screens\/SignIn\./, "journeys sessions recovery-key protocol2 layout"],
  [/^src\/screens\/(AddPodcast|Podcast)\./, "journeys import refresh selection layout"],
  [/^src\/screens\/(Home|Lists|Subscriptions|Statistics)\./, "journeys selection heads refresh layout"],
  [/^src\/(screens\/Episode|ui\/(EpisodeList|episodeActions|ItemButton))\./, "journeys selection heads player player-chapters layout"],
  [/^src\/(generated\/icons|styles\.css|ui\/|app\/|api\/|main\.|index\.)|^scripts\/icons\./, served],

  // The server's files, by what the browser client sees of them.
  [/^server\/.*(_test\.go|\.md)$/, ""],
  [/^server\/(contract\/vectors\/|scripts\/|docs\/|Makefile$)/, ""],
  [/^server\/internal\/(media\/|api\/media\.go$)/, player],
  [/^server\/internal\/(export\/|api\/export\.go$)/, "export"],
  [/^server\/internal\/((views|stats)\/|api\/(read|preview)\.go$)/, served],
  [/^server\/internal\/((protocol|ops|queue|projection)\/|api\/(sync|recovery|events|import|refresh)\.go$)/, sync],
  [/^server\/internal\/(feed|refresh)\//, "refresh journeys feed layout"],
  [/^server\/internal\/importer\//, "import journeys layout"],
  [/^server\/internal\/(keys|sealed)\//, "recovery-key journeys"],
  [/^server\/internal\/backupsched\//, "recovery recovery-key journeys layout"],
];

/** select is what a change runs: its Chromium specs, and whether to check the wording against iOS. */
export function select(paths: string[], serverPaths: string[] = []): { specs: string[]; wording: boolean } {
  const names = new Set<string>();
  for (const path of [...paths, ...serverPaths.map((p) => "server/" + p)]) {
    const reached = specs.includes(path) ? basename(path, ".spec.ts") : (inputs.find(([pattern]) => pattern.test(path))?.[1] ?? all);
    for (const name of reached.split(" ")) if (name) names.add(name);
  }
  const chosen = specs.filter((path) => names.delete(basename(path, ".spec.ts")));
  if (names.size) throw new Error("No spec is named " + [...names].join(", "));
  return { specs: chosen, wording: paths.some((p) => /^(scripts\/strings\.mjs|src\/generated\/strings\.ts)$/.test(p)) };
}
