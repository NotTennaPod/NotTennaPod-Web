// Run one suite at a time. Each browser config builds into the same dist/.
import { execFileSync, spawnSync } from "node:child_process";
import { select, serverBase } from "./selection.ts";

const { NTP_SINCE, NTP_SERVER_SINCE, NTP_SERVER_BINARY } = process.env;
const mode = process.argv[2] ?? "full";
const release = mode === "release";

function diff(cwd, since) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const base = git("rev-parse", "--verify", "--end-of-options", since + "^{commit}").trim();
  // Releases compare commits. During development include the index, edits
  // and new files. Keep both paths of a rename, even across areas.
  const paths = git("diff", "--name-only", "--no-renames", "-z", base, ...(release ? ["HEAD"] : []), "--");
  const added = release ? "" : git("ls-files", "--others", "--exclude-standard", "-z");
  return (paths + added).split("\0").filter(Boolean);
}

function plan() {
  if (mode === "full") return select([], [], mode);
  if (release && (!NTP_SINCE || !NTP_SERVER_BINARY)) throw new Error("Set NTP_SINCE and NTP_SERVER_BINARY for a release.");
  const serverRef = serverBase(NTP_SERVER_SINCE, release);
  const paths = diff(".", NTP_SINCE ?? "HEAD");
  const server = serverRef ? diff(process.env.NTP_SERVER ?? "../NotTennaPod-Server", serverRef) : [];
  return select(paths, server, mode);
}

const failed = [];
for (const [suite, ...filter] of plan()) {
  const args = [process.env.npm_execpath, "run", suite];
  if (suite !== "check" && suite !== "strings") filter.push("--reporter=list,./scripts/rerun.ts");
  if (filter.length) args.push("--", ...filter);
  const result = spawnSync(process.execPath, args, {
    stdio: "inherit",
    env: release ? { ...process.env, NTP_EMBEDDED: "1" } : process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) failed.push(suite);
}
if (failed.length) {
  console.error(`Failed suites: ${failed.join(", ")}`);
  process.exitCode = 1;
}
