// Serial journeys share setup and state. Replay their spec in the failing
// project, including any cases skipped after the failure.
import { relative } from "node:path";
import type { Reporter, TestCase } from "@playwright/test/reporter";

export default class Rerun implements Reporter {
  commands = new Set<string>();

  onTestEnd(test: TestCase) {
    if (test.outcome() !== "unexpected") return;
    const spec = relative(process.cwd(), test.location.file);
    const prefix = process.env.NTP_EMBEDDED === "1" ? "NTP_EMBEDDED=1 " : "";
    this.commands.add(`${prefix}npm run ${process.env.npm_lifecycle_event} -- ${spec} --project=${test.parent.project()!.name}`);
  }

  onEnd() {
    for (const command of this.commands) console.error(`After fixing the failure, rerun ${command}`);
  }
}
