// One map for changes and releases. A change selects individual files. A
// release expands those files to their configs and runs every browser there.
import { globSync } from "node:fs";
import { basename } from "node:path";
import journeys from "../playwright.journeys.config.ts";
import player from "../playwright.player.config.ts";
import layout from "../playwright.layout.config.ts";
import shownotes from "../playwright.config.ts";
import acceptance from "../playwright.acceptance.config.ts";

const configs = { journeys, player, layout, shownotes, acceptance };
const specs = globSync("e2e/**/*.spec.ts").sort();
const smoke = ["e2e/journeys.spec.ts", "e2e/protocol2.spec.ts"];
const served = "@journeys @player layout actor";
const sync = "@journeys @player actor";
const all = served + " shownotes";

// First match wins. @ names a whole Playwright config. An unknown input
// takes every config so a new shared file cannot silently lose coverage.
const inputs: [RegExp, string][] = [
  [/^(docs\/|.*\.md$|LICENSE$|\.gitignore$)/, ""],
  [/^playwright\.config\.ts$/, "shownotes"],
  [/^e2e\/acceptance\//, "actor"],
  [/^e2e\/support\/(phone|owner)\.ts$/, "protocol2 recovery"],
  [/^e2e\/support\/offer\.ts$/, "journeys selection recovery import replace refresh heads sessions export protocol2 @player"],
  [/^(e2e\/support\/player\.ts|test\/fixtures\/media\/)/, "@player export actor"],
  [/^e2e\/support\//, served],
  [/^(test\/fixtures\/shownotes\/|src\/shownotes\/)/, "shownotes"],
  [/^test\/tsconfig\.json$/, all],
  [/^test\//, ""],
  [/^src\/app\/exportJob\./, "export"],
  [/^src\/ui\/BackupRestore\./, "export import replace journeys layout"],
  [/^src\/(app\/import|ui\/Import|ui\/importText|ui\/ReplaceLibrary)/, "import replace journeys layout actor"],
  [/^src\/(app\/keys|ui\/[Rr]ecoveryKey)/, "recovery-key journeys layout"],
  [/^src\/journal\/(recovery|successor|synclog)\./, "recovery protocol2 sessions journeys actor"],
  [/^src\/journal\//, sync],
  [/^src\/app\/(heads|useView)\./, "heads sessions journeys selection refresh protocol2 actor"],
  [/^src\/(app\/(refresh|feedLogin)|ui\/(FeedErrorDialog|feedStatus|podcastDialogs))\./, "refresh journeys layout"],
  [/^src\/(queue\/|app\/queueOps\.|ui\/(SortDialog|bulk|selection)\.)/, "journeys selection heads player layout actor"],
  [/^src\/ui\/paged\./, "heads selection journeys layout"],
  [/^src\/player\/chapters\./, "player player-chapters"],
  [/^src\/player\/(Player\.tsx|player\.css)$/, "player player-chapters player-races layout export"],
  [/^src\/player\//, "@player export actor"],
  [/^src\/screens\/Settings\./, "journeys sessions recovery recovery-key protocol2 export import replace layout actor"],
  [/^src\/screens\/SignIn\./, "journeys sessions recovery-key protocol2 layout actor"],
  [/^src\/screens\/(AddPodcast|Podcast)\./, "journeys import refresh selection layout actor"],
  [/^src\/screens\/(Home|Lists|Subscriptions|Statistics)\./, "journeys selection heads refresh layout actor"],
  [/^src\/(screens\/Episode|ui\/(EpisodeList|episodeActions|ItemButton))\./, "journeys selection heads player player-chapters layout actor"],
  [/^src\/(generated\/icons|styles\.css|ui\/|app\/|api\/|main\.|index\.)|^scripts\/icons\./, served],

  // Server consumer groups follow NotTennaPod-Server's docs/TESTING.md.
  [/^server\/.*(_test\.go|\.md)$/, ""],
  [/^server\/(contract\/vectors\/|scripts\/|docs\/|Makefile$)/, ""],
  [/^server\/internal\/(media\/|api\/media\.go$)/, "@player"],
  [/^server\/internal\/(export\/|api\/export\.go$)/, "export"],
  [/^server\/internal\/((views|stats)\/|api\/(read|preview)\.go$)/, served],
  [/^server\/internal\/((protocol|ops|queue|projection)\/|api\/(sync|recovery|events|import|refresh)\.go$)/, sync],
  [/^server\/internal\/(feed|refresh)\//, "refresh journeys feed layout"],
  [/^server\/internal\/importer\//, "import journeys layout actor"],
  [/^server\/internal\/(keys|sealed)\//, "recovery-key journeys"],
  [/^server\/internal\/backupsched\//, "recovery recovery-key journeys layout"],
];

function affected(path: string): string {
  if (specs.includes(path)) return basename(path, ".spec.ts");
  const config = /^playwright\.(\w+)\.config\.ts$/.exec(path);
  if (config) return "@" + config[1];
  return inputs.find(([pattern]) => pattern.test(path))?.[1] ?? all;
}

export function serverBase(ref: string | undefined, release: boolean): string | undefined {
  if (release && !ref?.trim()) throw new Error("Set NTP_SERVER_SINCE to the shipped server ref or 'unchanged' for a release.");
  return ref === "unchanged" ? undefined : ref;
}

export function select(paths: string[], serverPaths: string[] = [], mode: "changed" | "release" | "full" = "changed"): string[][] {
  const release = mode === "release";
  const commands: string[][] = [];
  if (mode !== "changed" || paths.some((p) => /^(scripts\/strings\.mjs|src\/generated\/strings\.ts)$/.test(p))) commands.push(["strings", "--check"]);
  commands.push(["check"]);
  const files = [...paths, ...serverPaths.map((path) => "server/" + path)];
  const wanted = new Set(files.flatMap((p) => affected(p).split(" ")).filter(Boolean));
  for (const [name, config] of Object.entries(configs)) {
    const suite = specs.filter((path) => (config.testMatch as RegExp).test(path));
    const whole = wanted.delete("@" + name);
    const selected = suite.filter((path) => wanted.delete(basename(path, ".spec.ts")));
    if (mode === "full" || whole || selected.length) {
      const filter = release || whole || selected.length === suite.length ? [] : selected;
      commands.push([name, ...filter, ...(mode === "changed" && name !== "acceptance" ? ["--project=chromium"] : [])]);
    } else if (release && name === "journeys") {
      commands.push([name, ...smoke, "--project=chromium"]);
    }
  }
  if (wanted.size) throw new Error("No Playwright config covers " + [...wanted].join(", "));
  return commands;
}
