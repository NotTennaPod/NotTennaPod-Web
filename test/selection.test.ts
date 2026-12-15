import { test } from "node:test";
import assert from "node:assert/strict";
import { select, serverBase } from "../scripts/selection.ts";

test("a change combines affected specs once, in Chromium, with the actor on its own project", () => {
  assert.deepEqual(select(["src/app/exportJob.ts", "e2e/export.spec.ts", "e2e/acceptance/ui.ts", "test/exportJob.test.ts"]), [
    ["check"],
    ["journeys", "e2e/export.spec.ts", "--project=chromium"],
    ["acceptance"],
  ]);
  assert.deepEqual(select(["test/queue.test.ts"]), [["check"]]);
});

test("a release always checks signed-in Chromium and protocol 2, widening only affected configs", () => {
  const smoke = ["journeys", "e2e/journeys.spec.ts", "e2e/protocol2.spec.ts", "--project=chromium"];
  assert.deepEqual(select([], [], "release"), [["strings", "--check"], ["check"], smoke]);
  assert.deepEqual(select(["src/app/exportJob.ts"], [], "release"), [["strings", "--check"], ["check"], ["journeys"]]);
  assert.deepEqual(select(["test/fixtures/shownotes/a.html"], ["internal/api/media.go"], "release"), [
    ["strings", "--check"], ["check"], smoke, ["player"], ["shownotes"],
  ]);
  assert.deepEqual(select([], ["internal/protocol/snapshot.go"], "release").slice(2), [["journeys"], ["player"], ["acceptance"]]);
  assert.deepEqual(select([], ["internal/api/read.go"], "release").slice(2), [["journeys"], ["player"], ["layout"], ["acceptance"]]);
});

test("shared fixtures, generated wording and new unclassified code keep their consumers", () => {
  const fixture = select(["e2e/support/player.ts"]);
  assert.ok(fixture[1]?.includes("e2e/export.spec.ts"));
  assert.deepEqual(fixture.slice(2), [["player", "--project=chromium"], ["acceptance"]]);
  assert.deepEqual(select(["src/generated/strings.ts"])[0], ["strings", "--check"]);
  assert.deepEqual(select(["src/new.ts"]).slice(1), [
    ["journeys", "--project=chromium"], ["player", "--project=chromium"],
    ["layout", "--project=chromium"], ["shownotes", "--project=chromium"], ["acceptance"],
  ]);
});

test("the on-request run keeps every suite and browser", () => {
  assert.deepEqual(select([], [], "full"), [
    ["strings", "--check"], ["check"], ["journeys"], ["player"], ["layout"], ["shownotes"], ["acceptance"],
  ]);
});

test("a release must account for the server even when the web diff is empty", () => {
  for (const missing of [undefined, "", "  "]) {
    assert.throws(() => serverBase(missing, true), /NTP_SERVER_SINCE/);
  }
  assert.equal(serverBase("unchanged", true), undefined);
  assert.equal(serverBase("v1.2", true), "v1.2");
  assert.equal(serverBase(undefined, false), undefined);
});
