import { globSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { select } from "../scripts/selection.ts";

test("a change runs its own specs once; one nothing classifies runs every spec", () => {
  assert.deepEqual(select(["src/app/exportJob.ts", "e2e/export.spec.ts", "docs/ARCHITECTURE.md"]), { specs: ["e2e/export.spec.ts"], wording: false });
  assert.deepEqual(select(["test/queue.test.ts"], ["internal/ops/ops_test.go"]).specs, []);
  assert.deepEqual(select(["src/new.ts"]).specs, globSync("e2e/**/*.spec.ts").sort());
  assert.equal(select(["src/generated/strings.ts"]).wording, true);
});
