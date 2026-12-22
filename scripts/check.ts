// npm run changed and npm run release (README, "Testing"): types, unit tests,
// the wording and the browser tests, inside a time limit. A change runs the
// Chromium specs its paths reach; a release runs every spec, in every browser
// the spec is for.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { select } from "./selection.ts";

/** The hard limits (AGENTS.md), in seconds from start to end. */
const limits = { changed: 5 * 60, release: 8 * 60 };

const mode = process.argv[2] as keyof typeof limits;
const limit = limits[mode];
if (!limit) throw new Error("usage: check.ts changed|release");
const { NTP_SINCE, NTP_SERVER_SINCE, NTP_SERVER_BINARY } = process.env;
const began = Date.now();
const seconds = () => (Date.now() - began) / 1000;
const failed: string[] = [];

/** changes are the paths changed since a commit: committed, edited, deleted and new. */
function changes(cwd: string, since: string): string[] {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const base = git("rev-parse", "--verify", "--end-of-options", since + "^{commit}").trim();
  return (git("diff", "--name-only", "--no-renames", "-z", base, "--") + git("ls-files", "--others", "--exclude-standard", "-z")).split("\0").filter(Boolean);
}

/** run is one command, stopped when the limit is reached. */
function run(name: string, command: string, args: string[], env: Record<string, string> = {}): Promise<void> {
  const started = seconds();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", env: { ...process.env, ...env } });
    const timer = setTimeout(() => child.kill("SIGTERM"), Math.max(1, limit - started) * 1000);
    child.once("error", reject);
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0) failed.push(name);
      console.log(`${mode}: ${name} ${code === 0 ? "passed" : "FAILED"} in ${(seconds() - started).toFixed(0)} s`);
      resolve();
    });
  });
}

let specs: string[] | "all" = "all";
let wording = true;
if (mode === "release") {
  if (!NTP_SERVER_BINARY) throw new Error("Set NTP_SERVER_BINARY to the candidate server, with this web app embedded.");
} else {
  const server = NTP_SERVER_SINCE ? changes(process.env.NTP_SERVER ?? "../NotTennaPod-Server", NTP_SERVER_SINCE) : [];
  ({ specs, wording } = select(changes(".", NTP_SINCE ?? "HEAD"), server));
}

const times = ".work/browser-times.json";
rmSync(times, { force: true });
const node = process.execPath;
await Promise.all([
  ...(wording ? [run("wording", node, ["scripts/strings.mjs", "--check"])] : []),
  run("types", "npm", ["run", "--silent", "typecheck"]),
  run("unit tests", "npm", ["test", "--silent", "--", "--test-reporter=dot"]),
]);
if (specs === "all" || specs.length) {
  const args = ["playwright", "test", ...(specs === "all" ? [] : specs), ...(mode === "changed" ? ["--project=chromium"] : [])];
  await run("browser tests", "npx", args, mode === "release" ? { NTP_EMBEDDED: "1" } : {});
}

const slowest = existsSync(times) ? Object.entries(JSON.parse(readFileSync(times, "utf8")) as Record<string, number>).sort((a, b) => b[1] - a[1]).slice(0, 10) : [];
console.log("slowest: " + slowest.map(([name, s]) => `${s.toFixed(1)} s ${name}`).join("\n         "));
console.log(`${mode}: ${seconds().toFixed(0)} s of ${limit} s${failed.length ? "; failed: " + failed.join(", ") : ""}`);
if (seconds() > limit) {
  console.error(`FAILED: over its limit of ${limit} s. Make the slowest faster, merge them or delete them.`);
  process.exitCode = 1;
}
if (failed.length) process.exitCode = 1;
