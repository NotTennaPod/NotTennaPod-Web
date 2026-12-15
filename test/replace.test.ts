// Replace library in the browser (PROTOCOL §17.16): the confirmation lists
// what is deleted and kept, that everyone is signed out, and each device with
// its last synchronization, and replaces only once the exact username is
// typed; the file's kind is told by its bytes; the progress names the backup
// and the replacement; and a replace a restore undid says so, not "failed".
import { test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import "./tsxHooks.ts";
import type { Installation } from "../src/api/views.ts";

const win = new Window({ width: 1024, height: 800, url: "http://localhost/" });
Object.assign(globalThis, { window: win, document: win.document, HTMLElement: win.HTMLElement, HTMLDialogElement: win.HTMLDialogElement });
const { h, render } = await import("preact");
const { act } = await import("preact/test-utils");
const { ReplaceConfirm, kindOf } = await import("../src/ui/ReplaceLibrary.tsx");
const { ImportReport } = await import("../src/ui/ImportReport.tsx");
const { progressLine } = await import("../src/ui/importText.ts");
const { parseProgress } = await import("../src/app/importMachine.ts");
const { formatAbbrev } = await import("../src/ui/format.ts");

const device = (name: string, over: Partial<Installation>): Installation => ({
  install_id: name, name, platform: "ios", app_version: "1", capabilities: [], created_at: 1, last_seen_at: 1, revoked: false, superseded: false, current: false, ...over,
});

test("the confirmation says what goes and what stays, lists each device with its last synchronization, and replaces only with the exact username", async () => {
  const synced = Date.UTC(2026, 9, 18, 12);
  const devices = [
    device("iPad", { last_synced_at: synced }),
    device("Firefox on Linux", { platform: "web", current: true, last_synced_at: null }),
    device("Old iPhone", { last_synced_at: undefined }),
    device("Removed phone", { revoked: true, last_synced_at: synced }),
    // A device's earlier identity, superseded by its successor (after a restore, or a copied profile's): no device a person has.
    device("iPad", { install_id: "earlier iPad", superseded: true, last_synced_at: Date.UTC(2026, 0, 2) }),
  ];
  const confirmed: string[] = [];
  let cancelled = 0;
  const root = document.createElement("div");
  document.body.append(root);
  await act(async () =>
    render(h(ReplaceConfirm, { fileName: "AntennaPodBackup.db", username: "owner", devices, onConfirm: (c: string) => confirmed.push(c), onCancel: () => cancelled++ }), root),
  );
  const dialog = root.querySelector("dialog")!;
  const text = dialog.textContent!;
  for (const line of [
    "Replace the library on the server with AntennaPodBackup.db?",
    "Deleted: every podcast, episode state, the queue, favorites, history and statistics on the server.",
    "Kept: your username and password.",
    "Phones and browsers, this one included, will be signed out; when they sign in again they switch to the new library.",
  ]) {
    assert.ok(text.includes(line), line);
  }
  const rows = [...dialog.querySelectorAll(".device-list li")].map((li) => li.textContent);
  assert.deepEqual(rows, [
    `iPadLast synchronized ${formatAbbrev(synced)}`,
    "Firefox on Linux (This browser)Never synchronized",
    "Old iPhoneNever synchronized",
  ]);
  const input = dialog.querySelector("input")!;
  const replace = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Replace library")!;
  assert.equal(replace.disabled, true);
  for (const typed of ["Owner", "owner ", "own"]) {
    await act(async () => {
      input.value = typed;
      input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    });
    assert.equal(replace.disabled, true, typed);
  }
  await act(async () => {
    input.value = "owner";
    input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
  });
  assert.equal(replace.disabled, false);
  await act(async () => replace.click());
  assert.deepEqual(confirmed, ["owner"]);
  const cancel = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!;
  await act(async () => cancel.click());
  assert.equal(cancelled, 1);
  render(null, root);
});

test("an AntennaPod database backup is told from a podcast list by its first bytes, whatever its name", async () => {
  const sqlite = new Blob([Buffer.from("SQLite format 3\0rest of the database")]);
  assert.equal(await kindOf(sqlite), "android_db");
  assert.equal(await kindOf(new Blob(['<?xml version="1.0"?><opml version="2.0"></opml>'])), "opml");
  assert.equal(await kindOf(new Blob([])), "opml");
});

test("an interrupted replace is continued from Replace library in Settings, where its confirmation is", () => {
  const im = { import_id: "i1", kind: "android_db", fingerprint: "f", size: 1, file_name: "b.db", status: "uploading" as const };
  assert.equal(progressLine({ k: "interrupted", im: { ...im, replace: true } })?.text,
    "The upload of b.db to replace the library was interrupted. To continue it, choose the same file with Replace library… in Settings, Backup & restore.");
  assert.equal(progressLine({ k: "interrupted", im })?.text, "The upload of b.db was interrupted. Choose the same file to continue it.");
});

test("a replace's progress is read and named: backing up the library, then replacing it", () => {
  const row = { import_id: "i1", kind: "android_db", fingerprint: "f", size: 1, file_name: "b.db", status: "processing", replace: true };
  for (const [phase, text] of [["backing_up", "Backing up the library on the server…"], ["publishing", "Replacing the library…"]] as const) {
    const p = parseProgress({ ...row, processing: { phase, done: 0, total: 0 } });
    assert.ok(p, phase);
    assert.equal(progressLine({ k: "processing", im: p, phase: p.processing ?? null })?.text, text);
  }
});

test("a replace's report: replaced, not replaced with nothing changed, and undone by restoring the backup taken before it", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const said = async (status: Record<string, unknown>) => {
    await act(async () => render(h(ImportReport, { status: { import_id: "i1", kind: "android_db", ...status } as never }), root));
    return root.querySelector(".import-report p")!.textContent;
  };
  assert.equal(await said({ status: "published", replace: true }), "The AntennaPod backup replaced the library.");
  assert.equal(await said({ status: "failed", replace: true, reason: "insufficient_space: 10 MB free" }), "The AntennaPod backup did not replace the library: insufficient_space: 10 MB free. Nothing was changed.");
  assert.equal(await said({ status: "failed", replace: true, reason: "interrupted_by_restore" }), "The AntennaPod backup replaced the library; that was undone by restoring the backup taken before it.");
  // A plain import keeps its words.
  assert.equal(await said({ status: "failed", reason: "interrupted_by_restore" }), "The AntennaPod backup could not be imported: interrupted_by_restore");
  render(null, root);
});
