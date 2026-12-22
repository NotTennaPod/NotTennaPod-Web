// After a browser run: how to repeat each failed spec, and what every test
// took (.work/browser-times.json, for check.ts to name the slowest). A spec's
// tests may share setup and state, so a failure is repeated as its whole spec.
import { mkdirSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import type { Reporter, TestCase, TestResult } from "@playwright/test/reporter";

export default class Outcome implements Reporter {
  commands = new Set<string>();
  times: Record<string, number> = {};

  onTestEnd(test: TestCase, result: TestResult) {
    const spec = relative(process.cwd(), test.location.file);
    const browser = test.parent.project()!.name;
    this.times[`${spec} [${browser}] ${test.title}`] = result.duration / 1000;
    if (test.outcome() !== "unexpected") return;
    const embedded = process.env.NTP_EMBEDDED === "1" ? "NTP_EMBEDDED=1 " : "";
    this.commands.add(`${embedded}npx playwright test ${spec} --project=${browser}`);
  }

  onEnd() {
    mkdirSync(".work", { recursive: true });
    writeFileSync(".work/browser-times.json", JSON.stringify(this.times));
    for (const command of this.commands) console.error(`After fixing the failure, rerun ${command}`);
  }
}
