// Displayed lists at a newer head (PROTOCOL §12): a re-read costs one request
// of at most 200 rows whatever the depth scrolled, the rows on screen stay in
// place, rows above load again from the same view, a walk of the whole list
// that meets an expired view does nothing, views of a replaced query never
// fill the new one, a hidden tab waits, and the drawer's counters come from
// the screens' views.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import "./tsxHooks.ts";
import { ApiError } from "../src/api/http.ts";
import type { Counters, Head, ListPage } from "../src/api/views.ts";
import { deferred, head, L1, settle, testSync, type TestSync } from "./viewSync.ts";

const win = new Window({ width: 1024, height: 1500, url: "http://localhost/" });
Object.assign(globalThis, { window: win, document: win.document, HTMLElement: win.HTMLElement });
const { h, render } = await import("preact");
const { act } = await import("preact/test-utils");
const { usePaged, BulkExpired, maxHeldRows } = await import("../src/ui/paged.ts");
const { useView } = await import("../src/app/useView.ts");
const { SyncContext } = await import("../src/app/context.ts");
const { useListSelection, SelectActions, actionMode } = await import("../src/ui/selection.tsx");
const { reportFailuresTo } = await import("../src/ui/progress.ts");
const { addToQueue } = await import("../src/app/queueOps.ts");
const { compareKeys, parseKey } = await import("../src/queue/keys.ts");
test.after(() => win.happyDOM.close());
// A test that fails leaves its list on the page: it goes before the next test, which would measure it.
test.afterEach(async () => {
  for (const el of [...win.document.body.children]) {
    await act(async () => render(null, el as never));
    el.remove();
  }
});

interface Row {
  episode_id: string;
  title: string;
  [k: string]: unknown;
}

const gen = "g1:" + "a".repeat(64);
const podcast = "p1:" + "b".repeat(64);
/** rowOf is an episode as the lists send it (enough of one for the queue's commands). */
function rowOf(i: number): Row {
  const id = `e${i}`;
  return {
    episode_id: id, title: `Episode ${i}`, podcast_id: podcast, pub_date: i, has_media: true, in_queue: false, play_state: "unplayed", favorite: false,
    position: 0, duration_ms: 1000, podcast: { title: "Show", display_title: "Show", image_url: "", state: "subscribed", generation_id: gen },
    records: { identity: { value: { podcast_id: podcast, occurrence: { k: "rss-guid", v: id, guid: id, title: `Episode ${i}`, publication_time: i } }, provenance: [] } },
  };
}

const viewport = 1500;
/** heightOf is a row's height: rows differ, so a spacer's estimate is never exact. */
const heightOf = (id: string) => 40 + (Number(id.slice(1)) % 3) * 15;
let scrollY = 0;
Object.defineProperty(win, "scrollY", { configurable: true, get: () => scrollY });
/** scrolledBy counts the page's own scrolls (a scroll in progress, as Home's, would stop). */
let scrolledBy = 0;
(win as unknown as { scrollBy: (x: number, y: number) => void }).scrollBy = (_x, y) => {
  scrolledBy++;
  scrollY += y;
};

/** Geometry: the spacer, then the list's rows one under the other, scrolled by scrollY. */
const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 1024, width: 1024, x: 0, y: top, toJSON() {} });
win.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
  const spacer = win.document.querySelector(".list-spacer") as HTMLElement | null;
  const S = spacer ? parseFloat(spacer.style.height) || 0 : 0;
  if (this.classList.contains("list-spacer")) return rect(-scrollY, S) as never;
  if (this.classList.contains("list-spacer-below")) {
    // Under the rows (and Load more, which takes no room here).
    const ul = win.document.querySelector("ul") as unknown as HTMLElement;
    const rows = [...ul.children] as HTMLElement[];
    return rect(S + rows.reduce((n, li) => n + heightOf(li.dataset.id!), 0) - scrollY, parseFloat(this.style.height) || 0) as never;
  }
  if (this.tagName === "UL") {
    const all = [...this.children] as HTMLElement[];
    return rect(S - scrollY, all.reduce((n, li) => n + heightOf(li.dataset.id!), 0)) as never;
  }
  if (this.dataset.id !== undefined) {
    let top = S;
    for (const li of [...this.parentElement!.children] as HTMLElement[]) {
      if (li === this) break;
      top += heightOf(li.dataset.id!);
    }
    return rect(top - scrollY, heightOf(this.dataset.id)) as never;
  }
  return rect(0, 0) as never;
} as never;

/** topOf is a row's top on screen (undefined when not held). */
function topOf(id: string): number | undefined {
  const el = win.document.querySelector(`[data-id="${id}"]`) as HTMLElement | null;
  return el ? el.getBoundingClientRect().top : undefined;
}

/** near checks a row's place on screen to within a pixel (the page keeps places to a pixel, not below). */
function near(actual: number | undefined, expected: number, what = "the row's place"): void {
  assert.ok(actual !== undefined && Math.abs(actual - expected) < 1, `${what}: ${actual} instead of ${expected}`);
}

/** scrollTo puts a held row's top at `top` on screen. */
function scrollToRow(id: string, top: number) {
  scrollY += topOf(id)! - top;
  win.dispatchEvent(new win.Event("scroll"));
}

/** Tokens are opaque: the server keeps what each names, and refuses any it did not give (the client never makes one). */
const tokens = new Map<string, { view: string; offset: number }>();
let tokenSeq = 0;
const tokenOf = (view: string, offset: number) => {
  const t = `opaque-${++tokenSeq}-${Math.random().toString(36).slice(2)}`;
  tokens.set(t, { view, offset });
  return t;
};

/** ListServer is a list's server: views fixed at one head, tokens naming any offset, anchored windows (PROTOCOL §12). */
class ListServer {
  rows: Row[];
  seq = 1;
  /** epoch is the server's lineage epoch: a restore from a backup moves it on. */
  epoch = 1;
  views = new Map<string, { rows: Row[]; head: Head }>();
  expired = new Set<string>();
  requests: { kind: "first" | "anchored" | "token"; view: string; offset: number; limit: number; anchor?: string }[] = [];
  rowsSent = 0;
  counters: Counters = { queue: 1, inbox: 1 };
  #n = 0;
  constructor(n: number) {
    this.rows = Array.from({ length: n }, (_, i) => rowOf(i));
  }
  /** firstAt, when set, makes the next first request answer the window there (a window read before, seeded). */
  firstAt: number | null = null;
  /** holding holds each first request (not pages) in `waiting` until the test releases it. */
  holding = false;
  waiting: { resolve: (v: void) => void }[] = [];
  /** gate, while set, holds first requests (not pages) until it resolves. */
  gate: Promise<void> | null = null;
  /** remove is another device's change that takes a row off the list: a new head. */
  remove(id: string) {
    this.rows = this.rows.filter((r) => r.episode_id !== id);
    this.seq++;
  }
  /** removeFirst is another device's change that takes the first n rows off the list (a filter): a new head. */
  removeFirst(n: number) {
    this.rows = this.rows.slice(n);
    this.seq++;
  }
  /** bump is a change elsewhere: a new head, the same rows. */
  bump() {
    this.seq++;
  }
  /** change is a phone's change of one row: a new head. */
  change(i: number, title: string) {
    this.rows = this.rows.map((r, k) => (k === i ? { ...r, title } : r));
    this.seq++;
  }
  load = async (q: { page_token?: string; limit?: number; anchor?: string; anchor_index?: number; before?: number }): Promise<ListPage<Row>> => {
    const limit = q.limit ?? 100;
    let view: string;
    let offset: number;
    let anchored = false;
    if (q.page_token) {
      const named = tokens.get(q.page_token);
      if (!named) throw new ApiError(400, "invalid", "The page token is not valid.");
      ({ view, offset } = named);
      this.requests.push({ kind: "token", view, offset, limit });
      if (!this.views.has(view) || this.expired.has(view)) throw new ApiError(410, "view_expired", "This list changed; load it again.");
    } else {
      if (this.gate) await this.gate;
      if (this.holding) {
        const d = deferred<void>();
        this.waiting.push(d);
        await d.promise;
      }
      view = String(++this.#n).padStart(32, "0");
      this.views.set(view, { rows: this.rows, head: head(this.seq, L1, this.epoch) });
      offset = 0;
      if (q.anchor !== undefined || q.anchor_index !== undefined) {
        anchored = true;
        let at = q.anchor === undefined ? -1 : this.rows.findIndex((r) => r.episode_id === q.anchor);
        if (at < 0) at = Math.min(q.anchor_index ?? 0, this.rows.length);
        offset = Math.max(0, at - (q.before ?? 0));
      }
      if (!anchored && this.firstAt !== null) {
        // A list read again deep down before (the test seeds it): the first answer is that window.
        anchored = true;
        offset = Math.max(0, this.firstAt - 40);
        this.firstAt = null;
      }
      this.requests.push({ kind: anchored ? "anchored" : "first", view, offset, limit, anchor: q.anchor ?? (q.anchor_index !== undefined ? `#${q.anchor_index}` : undefined) });
    }
    const v = this.views.get(view)!;
    const items = v.rows.slice(offset, offset + limit);
    this.rowsSent += items.length;
    const page: ListPage<Row> = {
      head: v.head,
      view: { counters: this.counters },
      total: v.rows.length,
      items,
      next_page_token: offset + limit < v.rows.length ? tokenOf(view, offset + limit) : null,
    };
    if (anchored) Object.assign(page, { offset, prev_page_token: offset > 0 ? tokenOf(view, Math.max(0, offset - limit)) : null, start_page_token: tokenOf(view, 0) });
    return page;
  };
}

type Paged = ReturnType<typeof usePaged<Row>>;

/** mount shows a list (as EpisodeList lays it out: the spacer, then the rows) in a tab. */
async function mount(server: ListServer, sync: TestSync, deps: unknown[] = []) {
  const root = win.document.createElement("div");
  win.document.body.append(root);
  const box: { list: Paged } = {} as never;
  let currentDeps = deps;
  function Probe({ d }: { d: unknown[] }) {
    const list = usePaged<Row>((q) => server.load(q), d);
    box.list = list;
    const w = list.window;
    return h(
      "div",
      null,
      w.offset > 0 ? h("div", { class: "list-spacer", ref: w.spacer, style: { height: `${Math.round(w.spacerHeight)}px` } }) : null,
      h("ul", { ref: w.ref }, (list.items ?? []).map((r) => h("li", { key: r.episode_id, "data-id": r.episode_id }, r.title))),
      w.below > 0 ? h("div", { class: "list-spacer-below", ref: w.spacerBelow, style: { height: `${w.below}px` } }) : null,
    );
  }
  const draw = () => render(h(SyncContext.Provider, { value: sync as never }, h(Probe, { d: currentDeps })), root);
  await act(async () => draw());
  await act(() => settle());
  return {
    box,
    rerender: async (d: unknown[]) => {
      currentDeps = d;
      await act(async () => draw());
      await act(() => settle());
    },
    unmount: async () => {
      await act(async () => render(null, root));
      root.remove();
    },
  };
}

const rowsInDom = () => win.document.querySelectorAll("li[data-id]").length;

/** loadedTo is the index just past the last row held: how far the list was paged. */
const loadedTo = (list: Paged) => list.window.offset + (list.items?.length ?? 0);

/**
 * pageTo pages the list on to row n as a person does: scrolled to the end of
 * the rows held, so Load more comes into sight, again and again. The rows
 * furthest above are let go (maxHeldRows): the last 400 rows are held.
 */
async function pageTo(box: { list: Paged }, n: number): Promise<void> {
  while (loadedTo(box.list) < n) {
    const last = box.list.items!.at(-1)!.episode_id;
    scrollToRow(last, viewport - heightOf(last));
    await act(() => box.list.loadMore());
    await act(() => settle());
  }
  assert.equal(box.list.items!.length, maxHeldRows);
}

/** until lets the page work (reads, renders) until the condition holds. */
async function until(check: () => boolean, what = "the condition", ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await act(async () => {
      await settle(10);
      await new Promise((r) => setTimeout(r, 5));
    });
  }
  assert.fail(`${what} never held`);
}

for (const loaded of [400, 900, 5000]) {
  test(`after ${loaded} rows are loaded, a newer head costs one request of at most 200 rows, and the rows on screen stay put`, async () => {
    scrollY = 0;
    const server = new ListServer(6000);
    const sync = await testSync();
    const { box, unmount } = await mount(server, sync);
    while (loadedTo(box.list) < loaded) await act(() => box.list.loadMore());
    assert.equal(loadedTo(box.list), loaded);
    // Read the list near its end: a row 37px below the top of the screen.
    const r = loaded - 50;
    scrollToRow(`e${r}`, 37);
    server.requests = [];
    server.rowsSent = 0;
    // A phone changes a row on screen.
    server.change(r + 3, "Changed on the phone");
    await act(async () => {
      await sync.learn(head(2));
      await settle();
    });
    assert.equal(server.requests.length, 1, "one request");
    const req = server.requests[0]!;
    assert.equal(req.kind, "anchored");
    assert.ok(req.limit <= 200);
    assert.equal(req.anchor, `e${r - 1}`, "anchored on the first row on screen");
    assert.ok(server.rowsSent <= 200);
    assert.ok(rowsInDom() <= 200, `${rowsInDom()} rows in the page`);
    near(topOf(`e${r}`), 37, "the rows on screen stay where they were");
    assert.equal(win.document.querySelector(`[data-id="e${r + 3}"]`)!.textContent, "Changed on the phone");
    const lo = box.list.window.offset;
    assert.equal(lo, r - 1 - 40);
    // Scrolling up into the rows above loads them from the same view: its head, by token.
    scrollY -= topOf(`e${lo}`)! + 300; // the spacer's last 300px on screen
    const shownTop = topOf(`e${lo}`)!;
    server.requests = [];
    await act(async () => {
      box.list.window.loadPrevious();
      await settle();
    });
    const above = Math.max(0, lo - 200); // the page before the window, by the token the server gave
    assert.deepEqual(server.requests.map((q) => [q.kind, q.view, q.offset, q.limit]), [["token", req.view, above, lo - above]]);
    assert.equal(box.list.window.offset, above);
    assert.equal(box.list.data!.head.seq, 2);
    near(topOf(`e${lo}`), shownTop, "the rows on screen stay where they were");
    assert.equal(win.document.querySelector(`[data-id="e${r + 3}"]`)!.textContent, "Changed on the phone");
    // The top of the list (Home): rows there, from the same view.
    scrollY = 0;
    server.requests = [];
    await act(async () => {
      box.list.window.loadPrevious();
      await settle();
    });
    await until(() => box.list.window.offset === 0, "the top loaded");
    assert.ok(server.requests.length > 0);
    assert.ok(server.requests.every((q) => q.limit <= 200), "each read at most 200 rows");
    assert.equal(box.list.window.offset, 0);
    near(topOf("e0"), 0);
    await unmount();
  });
}

test("near the top, a newer head re-reads the first rows held (100 to 200) from the first page", async () => {
  scrollY = 0;
  const server = new ListServer(1000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  for (let i = 0; i < 3; i++) await act(() => box.list.loadMore());
  scrollToRow("e60", 10);
  server.requests = [];
  server.change(61, "Changed");
  await act(async () => {
    await sync.learn(head(2));
    await settle();
  });
  assert.deepEqual(server.requests.map((q) => [q.kind, q.limit]), [["first", 200]]);
  near(topOf("e60"), 10);
  assert.equal(rowsInDom(), 200);
  await unmount();
});

test("an expired view met by Load more is read again around the screen, keeping its place", async () => {
  scrollY = 0;
  const server = new ListServer(3000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  for (let i = 0; i < 4; i++) await act(() => box.list.loadMore());
  scrollToRow("e420", 25);
  server.expired.add(server.requests[0]!.view);
  server.requests = [];
  await act(async () => {
    await box.list.loadMore();
    await settle();
  });
  assert.deepEqual(server.requests.map((q) => q.kind), ["token", "anchored"]);
  assert.equal(server.requests[1]!.anchor, "e419");
  near(topOf("e420"), 25);
  assert.ok(rowsInDom() <= 200);
  await unmount();
});

test("a walk of the whole list that meets an expired view does nothing, says the server's message, and the list reloads though a selection holds it", async () => {
  scrollY = 0;
  const server = new ListServer(1200);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  box.list.window.hold(true); // a selection is being made: Select all, then an action
  server.expired.add(server.requests[0]!.view);
  server.requests = [];
  const journaled: unknown[] = [];
  let failure: unknown;
  await act(async () => {
    try {
      journaled.push(await box.list.all());
    } catch (e) {
      failure = e;
    }
    await settle();
  });
  assert.ok(failure instanceof BulkExpired);
  assert.equal((failure as Error).message, "This list changed; load it again.");
  assert.deepEqual(journaled, [], "nothing to act on");
  assert.deepEqual(server.requests.map((q) => q.kind), ["token", "first"], "no restart of the walk; the list reloads");
  await unmount();
});

test("a walk of a window from its start reads the whole view at its head", async () => {
  scrollY = 0;
  const server = new ListServer(700);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  for (let i = 0; i < 4; i++) await act(() => box.list.loadMore());
  scrollToRow("e400", 0);
  await act(async () => {
    await sync.learn(head(2));
    await settle();
  });
  assert.ok(box.list.window.offset > 0);
  server.change(5, "after the window");
  const all = await box.list.all();
  assert.equal(all.length, 700);
  assert.equal(all[5]!.title, "Episode 5", "the window's head, not a newer one");
  await unmount();
});

test("the answer for a replaced query never fills the new query", async () => {
  scrollY = 0;
  const server = new ListServer(50);
  const sync = await testSync();
  const gate = deferred<void>();
  const slow = server.load;
  let first = true;
  server.load = async (q) => {
    if (first) {
      first = false;
      await gate.promise;
      return { ...(await slow(q)), items: [{ episode_id: "old", title: "Old query" }] };
    }
    return slow(q);
  };
  const m = await mount(server, sync, ["a"]);
  await m.rerender(["b"]);
  assert.equal(m.box.list.items?.[0]?.title, "Episode 0");
  gate.resolve();
  await act(() => settle());
  assert.equal(m.box.list.items?.[0]?.title, "Episode 0");
  assert.equal(win.document.querySelector('[data-id="old"]'), null);
  await m.unmount();
});

test("while a selection holds the list it does not re-read; released, it reads once", async () => {
  scrollY = 0;
  const server = new ListServer(50);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  box.list.window.hold(true);
  server.requests = [];
  for (let i = 2; i < 6; i++) {
    server.change(1, `v${i}`);
    await act(() => sync.learn(head(i)));
  }
  await act(() => settle());
  assert.equal(server.requests.length, 0);
  await act(async () => {
    box.list.window.hold(false);
    await settle();
  });
  assert.equal(server.requests.length, 1);
  assert.equal(win.document.querySelector('[data-id="e1"]')!.textContent, "v5");
  await unmount();
});

// ---- several views of one tab

function Views({ server, out }: { server: ListServer; out: { reads: number } }) {
  const one = useView(async () => {
    out.reads++;
    return { head: head(server.seq), counters: server.counters };
  }, []);
  usePaged<Row>((q) => server.load(q), []);
  return h("p", null, String(one.data?.head.seq));
}

async function views(sync: TestSync, server: ListServer, out: { reads: number }) {
  const root = win.document.createElement("div");
  win.document.body.append(root);
  await act(async () => render(h(SyncContext.Provider, { value: sync as never }, h(Views, { server, out })), root));
  await act(() => settle());
  return async () => {
    await act(async () => render(null, root));
    root.remove();
  };
}

test("a push's response and its event for the same head make one read per view; an equal head none; a revalidation one", async () => {
  const server = new ListServer(10);
  const sync = await testSync();
  const out = { reads: 0 };
  const done = await views(sync, server, out);
  const reads = () => out.reads + server.requests.length;
  assert.equal(reads(), 2);
  sync.heard(JSON.stringify({ log_id: head(1).log_id, epoch: 1, seq: 1 })); // the stream's first event: the head shown
  await act(() => settle());
  assert.equal(reads(), 2);
  server.change(1, "x");
  await act(async () => {
    await sync.learn(head(2)); // the push's response
    sync.heard(JSON.stringify({ log_id: head(2).log_id, epoch: 1, seq: 2 })); // its event
    await settle();
  });
  assert.equal(reads(), 4);
  await act(async () => {
    sync.revalidate.set(sync.revalidate.get() + 1); // focus
    await settle();
  });
  assert.equal(reads(), 6);
  await done();
});

test("a hidden tab's views read nothing for ten heads, then once each when it shows", async () => {
  const server = new ListServer(10);
  const sync = await testSync();
  const out = { reads: 0 };
  const done = await views(sync, server, out);
  const reads = () => out.reads + server.requests.length;
  sync.visible.set(false);
  for (let i = 2; i <= 11; i++) {
    server.change(1, `v${i}`);
    await act(() => sync.learn(head(i)));
  }
  await act(() => settle());
  assert.equal(reads(), 2);
  await act(async () => {
    sync.visible.set(true);
    await settle();
  });
  assert.equal(reads(), 4);
  await done();
});

test("a view applied moves the drawer's counters and the head shown", async () => {
  const server = new ListServer(10);
  const sync = await testSync();
  const out = { reads: 0 };
  server.counters = { queue: 4, inbox: 2 };
  const done = await views(sync, server, out);
  assert.deepEqual(sync.counters.get()?.counters, { queue: 4, inbox: 2 });
  assert.deepEqual(sync.shownHeads.map((x) => x.seq), [1, 1]);
  await done();
});

test("a delayed answer of the lineage the server left (a restore announced) is never shown: no head shown, no counters", async () => {
  const sync = await testSync({ log_id: L1, epoch: 1 });
  await sync.learn(head(1, L1, 2));
  let shown: unknown = "unset";
  function One() {
    const v = useView(async () => ({ head: head(5), counters: { queue: 9, inbox: 9 } }), []);
    shown = v.data;
    return null;
  }
  const root = win.document.createElement("div");
  win.document.body.append(root);
  await act(async () => render(h(SyncContext.Provider, { value: sync as never }, h(One, null)), root));
  await act(() => settle());
  assert.equal(shown, undefined);
  assert.deepEqual(sync.shownHeads, []);
  assert.equal(sync.counters.get(), null);
  await act(async () => render(null, root));
  root.remove();
});

test("a view's answer for another account (switched mid-read) is never shown", async () => {
  const a = await testSync();
  const b = await testSync();
  const gate = deferred<{ head: Head; counters: Counters }>();
  let shown: unknown;
  function One() {
    const v = useView(() => gate.promise, []);
    shown = v.data;
    return null;
  }
  const root = win.document.createElement("div");
  win.document.body.append(root);
  await act(async () => render(h(SyncContext.Provider, { value: a as never }, h(One, null)), root));
  await act(async () => render(h(SyncContext.Provider, { value: b as never }, h(One, null)), root));
  gate.resolve({ head: head(3), counters: { queue: 9, inbox: 9 } });
  await act(() => settle());
  // b's own read used the same (resolved) promise: it is b's; a applied nothing.
  assert.equal(a.shownHeads.length, 0);
  assert.equal(a.counters.get(), null);
  assert.ok(shown);
  await act(async () => render(null, root));
  root.remove();
});

// ---- the drawer

test("the drawer's counters follow the screens' views without a request; its podcasts re-read once per head while displayed", async () => {
  const { useDrawer } = await import("../src/ui/drawer.ts");
  let narrow = true;
  const listeners = new Set<() => void>();
  (globalThis as Record<string, unknown>).matchMedia = () => ({
    get matches() {
      return narrow;
    },
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  });
  let subscriptions = 0;
  let seq = 1;
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (String(url).startsWith("/v1/read/subscriptions")) subscriptions++;
    return new Response(JSON.stringify({ head: head(seq), view: { counters: { queue: 0, inbox: 0 } }, total: 0, items: [], next_page_token: null }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  try {
    const sync = await testSync();
    let drawer!: ReturnType<typeof useDrawer>;
    function Drawer({ open }: { open: boolean }) {
      drawer = useDrawer(open);
      return null;
    }
    const root = win.document.createElement("div");
    win.document.body.append(root);
    const draw = (open: boolean) => act(async () => render(h(SyncContext.Provider, { value: sync as never }, h(Drawer, { open })), root));
    await draw(false);
    await act(() => settle(40));
    assert.equal(subscriptions, 1, "its first read");
    // A screen's view at a newer head: the badges move, no subscriptions request (closed, narrow).
    seq = 2;
    await act(async () => {
      sync.applied(head(2), { queue: 7, inbox: 3 });
      await settle(40);
    });
    assert.deepEqual(drawer.counters, { queue: 7, inbox: 3 });
    assert.equal(subscriptions, 1);
    // Opened: read once for the head it missed.
    await draw(true);
    await act(() => settle(40));
    assert.equal(subscriptions, 2);
    // Wide (always displayed): once per newer head, none for an equal one.
    narrow = false;
    seq = 3;
    await act(async () => {
      await sync.learn(head(3));
      await settle(40);
    });
    assert.equal(subscriptions, 3);
    await act(async () => {
      await sync.learn(head(3));
      await settle(40);
    });
    assert.equal(subscriptions, 3);
    await act(async () => render(null, root));
    root.remove();
  } finally {
    globalThis.fetch = original;
  }
});

// ---- a selection on a window of the list (Android's SelectableAdapter), and reads in flight


interface Picker {
  list: Paged;
  selection: ReturnType<typeof useListSelection<Row>>;
  targets?: Row[];
}

/** pick mounts a list as EpisodeList wires its selection, with one action that records the rows it is given. */
async function pick(server: ListServer, sync: TestSync) {
  const root = win.document.createElement("div");
  win.document.body.append(root);
  const box: Picker = {} as never;
  function Probe() {
    const list = usePaged<Row>((q) => server.load(q), []);
    const w = list.window;
    const selection = useListSelection<Row>(list.items, list.total, w);
    box.list = list;
    box.selection = selection;
    return h(
      "div",
      null,
      w.offset > 0 ? h("div", { class: "list-spacer", ref: w.spacer, style: { height: `${Math.round(w.spacerHeight)}px` } }) : null,
      h("ul", { ref: w.ref }, (list.items ?? []).map((r) => h("li", { key: r.episode_id, "data-id": r.episode_id }, r.title))),
      selection.active
        ? h(SelectActions<Row>, { sync: sync as never, selection, all: list.all, actions: [{ icon: "check", label: "Capture", run: (rows: Row[]) => void (box.targets = rows) }] })
        : null,
    );
  }
  await act(async () => render(h(SyncContext.Provider, { value: sync as never }, h(Probe, null)), root));
  await act(() => settle());
  const capture = async () => {
    box.targets = undefined;
    const button = [...root.querySelectorAll("button")].find((b) => b.textContent?.includes("Capture"))!;
    await act(async () => {
      (button as unknown as HTMLButtonElement).click();
      await settle();
    });
    await until(() => !box.selection.active || box.targets !== undefined, "the action");
    await act(() => settle());
  };
  return {
    box,
    capture,
    unmount: async () => {
      await act(async () => render(null, root));
      root.remove();
    },
  };
}

/** windowAt360 loads 600 rows of a 1,000-row list, then reads it again around row 400: the window holds [360, 560). */
async function windowAt360(server: ListServer, sync: TestSync) {
  scrollY = 0;
  const p = await pick(server, sync);
  while (loadedTo(p.box.list) < 600) await act(() => p.box.list.loadMore());
  scrollToRow("e400", 0);
  server.bump();
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  await until(() => p.box.list.window.offset === 360, "the window at 360");
  assert.equal(p.box.list.items!.length, 200);
  return p;
}

const ids = (rows: Row[] | undefined) => (rows ?? []).map((r) => r.episode_id);
const range = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => `e${a + i}`);

test("on a window [360, 560), Select all below takes row 400 to the end, and nothing above it", async () => {
  const server = new ListServer(1000);
  const sync = await testSync();
  const p = await windowAt360(server, sync);
  await act(async () => p.box.selection.start("e400"));
  await act(async () => actionMode.get()!.below());
  assert.equal(actionMode.get()!.count, 600);
  await p.capture();
  assert.deepEqual(ids(p.box.targets), range(400, 1000));
  await p.unmount();
});

test("on a window [360, 560), Select all above takes the first row to row 400, the rows not loaded included", async () => {
  const server = new ListServer(1000);
  const sync = await testSync();
  const p = await windowAt360(server, sync);
  await act(async () => p.box.selection.start("e400"));
  await act(async () => actionMode.get()!.above());
  assert.equal(actionMode.get()!.count, 401);
  await p.capture();
  assert.deepEqual(ids(p.box.targets), range(0, 401));
  await p.unmount();
});

test("on a window [360, 560), Select all takes every row in list order, but those deselected; Add to queue keeps that order", async () => {
  const server = new ListServer(1000);
  const sync = await testSync();
  const p = await windowAt360(server, sync);
  await act(async () => p.box.selection.start("e400"));
  await act(async () => actionMode.get()!.toggleAll());
  assert.equal(actionMode.get()!.count, 1000);
  assert.equal(actionMode.get()!.allSelected, true);
  await act(async () => p.box.selection.click("e365", false));
  await act(async () => p.box.selection.click("e500", false));
  assert.equal(actionMode.get()!.count, 998);
  await p.capture();
  const want = range(0, 1000).filter((id) => id !== "e365" && id !== "e500");
  assert.deepEqual(ids(p.box.targets), want, "list order, not the window first");
  // Add to queue with Keep sorted off: the queue's order is the list's (EpisodeMultiSelectActionHandler → addQueueItem).
  const body = addToQueue(p.box.targets as never, [], { enqueue_location: "back", keep_sorted: false, sort_order: "date_new_old" } as never)!;
  const members = (body.payload as { members: { episode: { episode_id: string }; key: string }[] }).members;
  const queued = [...members].sort((a, b) => compareKeys(parseKey(a.key)!, parseKey(b.key)!)).map((m) => m.episode.episode_id);
  assert.deepEqual(queued, want);
  await p.unmount();
});

test("a selection whose view expires while its rows are read saves nothing, says why, and ends", async () => {
  const server = new ListServer(1000);
  const sync = await testSync();
  const p = await windowAt360(server, sync);
  const said: string[] = [];
  reportFailuresTo((text) => said.push(text));
  await act(async () => p.box.selection.start("e400"));
  await act(async () => actionMode.get()!.below());
  server.expired.add(server.requests.at(-1)!.view);
  await p.capture();
  assert.equal(p.box.targets, undefined, "the action never ran");
  assert.deepEqual(said, ["This list changed; load it again."]);
  await until(() => !p.box.selection.active, "the selection ended");
  reportFailuresTo(() => {});
  await p.unmount();
});

test("a re-read in flight when a selection starts waits until it ends: the selected row stays, and the action uses the selection's view", async () => {
  scrollY = 0;
  const server = new ListServer(600);
  const sync = await testSync();
  const p = await pick(server, sync);
  while (loadedTo(p.box.list) < 500) await act(() => p.box.list.loadMore());
  scrollToRow("e400", 0);
  const gate = deferred<void>();
  server.gate = gate.promise;
  server.requests = [];
  // Another device takes row 400 off the list; this tab re-reads around it.
  server.remove("e400");
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  assert.deepEqual(server.requests, [], "the read waits at the server");
  await act(async () => p.box.selection.start("e400"));
  server.gate = null;
  gate.resolve();
  await act(() => settle(40));
  assert.equal(server.requests.length, 1, "the read was not aborted");
  assert.equal(p.box.list.data!.head.seq, 1, "the list holds still");
  assert.ok(win.document.querySelector('[data-id="e400"]'), "the selected row is still there");
  assert.ok(p.box.selection.isSelected("e400"));
  await act(async () => actionMode.get()!.toggleAll());
  await p.capture();
  assert.equal(p.box.targets!.length, 600, "the selection's view (row 400 included)");
  assert.equal(p.box.targets![400]!.episode_id, "e400");
  // The selection over, what arrived meanwhile shows.
  await until(() => p.box.list.data!.head.seq === 2, "the newer window");
  assert.equal(win.document.querySelector('[data-id="e400"]'), null);
  await p.unmount();
});

for (const [where, to] of [["down", "e965"], ["up", "e620"]] as const) {
  test(`scrolled ${where} while a re-read is in flight, the row on screen stays where it is and the window stays bounded`, async () => {
      scrollY = 0;
    const server = new ListServer(2000);
    const sync = await testSync();
    const { box, unmount } = await mount(server, sync);
    await pageTo(box, 1000);
    scrollToRow("e800", 0);
    const gate = deferred<void>();
    server.gate = gate.promise;
    server.requests = [];
    server.bump();
    await act(async () => {
      await sync.learn(head(server.seq));
      await settle();
    });
    // The read was planned around row 800; the person scrolls on meanwhile, to rows held outside that window.
    scrollToRow(to, 25);
    server.gate = null;
    gate.resolve();
    await until(() => box.list.data!.head.seq === 2, "the newer window");
    await act(() => settle(40));
    near(topOf(to), 25, "the row on screen stays where it is");
    assert.ok(rowsInDom() <= 200, `${rowsInDom()} rows`);
    assert.ok(server.requests.every((q) => q.kind === "anchored" && q.limit <= 200), JSON.stringify(server.requests.map((q) => [q.kind, q.offset, q.limit])));
    assert.equal(server.requests.at(-1)!.anchor, `e${Number(to.slice(1)) - 1}`, "the window where the screen is");
    await unmount();
  });
}

test("rows above load page after page to the top with tokens the server gave (opaque to the client), and the top is the first page", async () => {
  scrollY = 0;
  const server = new ListServer(2000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 900);
  scrollToRow("e800", 0);
  server.bump();
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  await until(() => box.list.window.offset === 760, "the window at 760");
  server.requests = [];
  // Scrolling up, the spacer's end comes into sight again and again: the page
  // before the window by its view's token while it fits beside the rows held,
  // else a window around the first row held.
  for (let step = 0; step < 20 && box.list.window.offset > 0; step++) {
    const before = box.list.window.offset;
    const first = `e${before}`;
    scrollY += topOf(first)! - 200; // the spacer's last 200px on screen, above the first row
    const at = topOf(first)!;
    assert.equal(at, 200);
    await act(async () => {
      box.list.window.loadPrevious();
      await settle();
    });
    await until(() => box.list.window.offset < before, `rows above ${before}`);
    near(topOf(first), at, "the rows on screen stay where they were");
    assert.ok(win.document.querySelector(`[data-id="e${before - 1}"]`), "the row just above is there");
    assert.ok(rowsInDom() <= maxHeldRows, `${rowsInDom()} rows`);
  }
  assert.equal(box.list.window.offset, 0);
  assert.ok(server.requests.some((q) => q.kind === "token"), "pages before the window come by the tokens the server gave");
  assert.ok(server.requests.every((q) => q.limit <= 200), "at most 200 rows a read");
  assert.ok(server.requests.length <= 10, `${server.requests.length} reads`);
  await unmount();

  // Home from the window at 760: the first page.
  scrollY = 0;
  const m = await mount(server, sync);
  await pageTo(m.box, 900);
  scrollToRow("e800", 0);
  server.bump();
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  await until(() => m.box.list.window.offset === 760, "the window at 760");
  server.requests = [];
  scrollY = 0;
  await act(async () => {
    m.box.list.window.loadPrevious();
    await settle();
  });
  await until(() => m.box.list.window.offset === 0, "the top");
  assert.deepEqual(server.requests.map((q) => [q.kind, q.limit]), [["first", 200]]);
  near(topOf("e0"), 0);
  await m.unmount();
});

test("a row on screen removed on another device: one read, and the next row stays where it was", async () => {
  scrollY = 0;
  const server = new ListServer(1000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 1000);
  scrollToRow("e800", 0);
  const at = topOf("e801");
  assert.equal(at, heightOf("e800"));
  server.requests = [];
  server.rowsSent = 0;
  server.remove("e800");
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  await until(() => box.list.data!.head.seq === 2, "the newer window");
  await act(() => settle(40));
  assert.equal(server.requests.length, 1, JSON.stringify(server.requests.map((q) => [q.kind, q.offset, q.anchor])));
  assert.equal(server.rowsSent, 200);
  near(topOf("e801"), at);
  assert.equal(win.document.querySelector('[data-id="e800"]'), null);
  await unmount();
});

test("a read in flight while the person scrolls to a row another device removed: the answer, which has the rows after it, is shown in one read, and they stay put", async () => {
  scrollY = 0;
  const server = new ListServer(2000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 1000);
  scrollToRow("e800", 0);
  const gate = deferred<void>();
  server.gate = gate.promise;
  server.requests = [];
  server.remove("e900");
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  // The read was planned around row 800; meanwhile the person scrolls to row 900, which the answer no longer has.
  scrollToRow("e900", 0);
  const at = topOf("e901")!;
  server.gate = null;
  gate.resolve();
  await until(() => box.list.data!.head.seq === 2, "the newer window");
  await act(() => settle(40));
  assert.equal(server.requests.length, 1, JSON.stringify(server.requests.map((q) => [q.kind, q.offset, q.anchor])));
  near(topOf("e901"), at, "the next row stays where it was");
  assert.equal(win.document.querySelector('[data-id="e900"]'), null);
  await unmount();
});

test("scrolling on through five answers of a re-read: no answer without the row on screen is shown, and the reads stay bounded", async () => {
  scrollY = 0;
  const server = new ListServer(2000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 1000);
  scrollToRow("e800", 0);
  server.requests = [];
  server.holding = true;
  server.bump();
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  // Before each answer arrives, the person has scrolled on among the rows held
  // (600 to 1,000), out of the window that answer was read for, back and forth.
  for (const to of ["e620", "e965", "e620", "e965", "e620"]) {
    await until(() => server.waiting.length > 0, "a read");
    scrollToRow(to, 25);
    server.waiting.shift()!.resolve();
    await act(() => settle(40));
    near(topOf(to), 25, `${to} stays where it is`);
    assert.equal(box.list.data!.head.seq, 1, "no answer that misses the screen is shown");
  }
  server.holding = false;
  for (const w of server.waiting.splice(0)) w.resolve();
  await until(() => box.list.data!.head.seq === 2, "the window where the screen is");
  near(topOf("e620"), 25);
  assert.ok(rowsInDom() <= 200, `${rowsInDom()} rows`);
  assert.ok(server.requests.length <= 6, `${server.requests.length} reads`);
  assert.equal(server.requests.at(-1)!.anchor, "e619");
  await unmount();
});

test("a jump far into the rows above a deep window reads the window where the screen is, in one read", async () => {
  const server = new ListServer(50_000);
  server.firstAt = 45_000;
  const sync = await testSync();
  // The list was read again around row 45,000 before: the screen shows that window.
  scrollY = 44_960 * 72;
  const { box, unmount } = await mount(server, sync);
  assert.equal(box.list.window.offset, 44_960);
  assert.ok(topOf("e44960")! >= 0 && topOf("e44960")! < viewport, "the window's rows on screen");
  // The scrollbar dragged to about row 20,000.
  const perRow = box.list.window.spacerHeight / box.list.window.offset;
  server.requests = [];
  scrollY = Math.round(20_000 * perRow + 30);
  win.dispatchEvent(new win.Event("scroll"));
  await act(async () => {
    box.list.window.loadPrevious();
    await settle();
  });
  await until(() => box.list.window.offset < 44_960, "the window where the screen is");
  await act(() => settle(40));
  assert.ok(server.requests.length <= 2, `${server.requests.length} reads`);
  assert.equal(server.requests[0]!.anchor, "#20000", "one read at the screen's index");
  assert.equal(box.list.window.offset, 19_960);
  const first = [...win.document.querySelectorAll("li[data-id]")].find((li) => (li as unknown as HTMLElement).getBoundingClientRect().bottom > 0) as unknown as HTMLElement;
  assert.ok(["e20000", "e20001"].includes(first.dataset.id!), `the rows at that index are on screen (${first.dataset.id})`);
  assert.ok(first.getBoundingClientRect().top > -100 && first.getBoundingClientRect().top <= 0);
  await unmount();
});

test("rows kept in place correct the spacer, not the page's scroll (a scroll under way goes on)", async () => {
  scrollY = 0;
  const server = new ListServer(1000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 900);
  scrollToRow("e800", 30);
  server.bump();
  scrolledBy = 0;
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  await until(() => box.list.window.offset === 759, "the window around the screen");
  near(topOf("e800"), 30);
  // Rows above load as the screen moves up through them, and each keeps the rows on screen.
  scrollY += topOf("e759")! - 100;
  const at = topOf("e759")!;
  await act(async () => {
    box.list.window.loadPrevious();
    await settle();
  });
  await until(() => box.list.window.offset < 759, "rows above");
  near(topOf("e759"), at);
  assert.equal(scrolledBy, 0, "the page was not scrolled");
  await unmount();
});

// ---- the screen measured at the swap, the rows below a window, a return during a jump, the top

test("a scroll already on screen when the answer is accepted (no event yet) keeps its row: the window is read where the screen is", async () => {
  scrollY = 0;
  const server = new ListServer(2000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 1000);
  scrollToRow("e650", 0);
  // The answer's acceptance waits (queued IndexedDB work), after the server has answered.
  const accepts = sync.accepts.bind(sync);
  let gate: Promise<void> | null = null;
  let release!: () => void;
  let waited = false;
  (sync as unknown as { accepts: typeof accepts }).accepts = async (h) => {
    if (gate) {
      waited = true;
      await gate;
    }
    return accepts(h);
  };
  gate = new Promise((r) => (release = r));
  server.requests = [];
  server.bump();
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  await until(() => waited, "the answer waiting for acceptance");
  // The screen moves on to row 965 meanwhile; its scroll event has not run yet.
  scrollY += topOf("e965")! - 413;
  gate = null;
  release();
  await until(() => box.list.data!.head.seq === 2, "the newer window", 10_000);
  await act(() => settle(40));
  near(topOf("e965"), 413, "row 965 stays where it is");
  assert.ok(rowsInDom() <= 200, `${rowsInDom()} rows`);
  assert.equal(server.requests.length, 2, JSON.stringify(server.requests.map((q) => [q.kind, q.offset, q.anchor])));
  await unmount();
});

test("after a re-read in the middle, the rows below stay reachable: a jump into them reads the window there in one read, and the end of the list too", async () => {
  scrollY = 0;
  const server = new ListServer(50_000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 1000);
  scrollToRow("e800", 0);
  server.bump();
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  await until(() => box.list.window.offset === 760, "the window around row 800");
  const below = win.document.querySelector(".list-spacer-below") as unknown as HTMLElement;
  assert.ok(below, "a spacer stands for the rows below");
  const hi = box.list.window.offset + box.list.items!.length;
  const perRow = box.list.window.below / (50_000 - hi);
  // The scrollbar dragged down to about row 30,000.
  server.requests = [];
  scrollY += below.getBoundingClientRect().top + Math.round((30_000 - hi) * perRow) + 10;
  win.dispatchEvent(new win.Event("scroll"));
  await act(async () => {
    box.list.window.loadBelow();
    await settle();
  });
  await until(() => box.list.window.offset > 1000, "the window where the screen is");
  await act(() => settle(40));
  assert.ok(server.requests.length <= 2, `${server.requests.length} reads`);
  assert.equal(server.requests[0]!.anchor, "#30000", "one read at the screen's index");
  assert.equal(box.list.window.offset, 29_960);
  const firstOn = () => ([...win.document.querySelectorAll("li[data-id]")] as unknown as HTMLElement[]).find((li) => li.getBoundingClientRect().bottom > 0)!;
  assert.ok(["e30000", "e30001"].includes(firstOn().dataset.id!), `the rows at that index are on screen (${firstOn().dataset.id})`);
  // The end of the list (End): one read for its last rows.
  server.requests = [];
  const rest = win.document.querySelector(".list-spacer-below") as unknown as HTMLElement;
  scrollY += rest.getBoundingClientRect().bottom - viewport;
  win.dispatchEvent(new win.Event("scroll"));
  await act(async () => {
    box.list.window.loadBelow();
    await settle();
  });
  await until(() => !!win.document.querySelector('[data-id="e49999"]'), "the last row");
  assert.ok(server.requests.length <= 2, `${server.requests.length} reads`);
  assert.equal(box.list.window.below, 0, "nothing below the last row");
  await unmount();
});

test("a jump's newer answer while the person has come back to a row still held keeps that row where it is", async () => {
  scrollY = 0;
  const server = new ListServer(5000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 1000);
  scrollToRow("e950", 0);
  server.bump();
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  await until(() => box.list.window.offset === 910, "the window around row 950");
  // A jump up to about row 650, held at the server.
  server.holding = true;
  server.requests = [];
  const perRow = box.list.window.spacerHeight / box.list.window.offset;
  scrollY = Math.round(650 * perRow) + 5;
  win.dispatchEvent(new win.Event("scroll"));
  await act(async () => {
    box.list.window.loadPrevious();
    await settle();
  });
  await until(() => server.waiting.length > 0, "the jump's read");
  // The person comes back to row 950; meanwhile another device takes the first 200 rows off the list.
  scrollToRow("e950", 413);
  server.removeFirst(200);
  server.holding = false;
  server.waiting.shift()!.resolve();
  await until(() => box.list.data!.head.seq === 3, "the jump's answer");
  await act(() => settle(40));
  near(topOf("e950"), 413, "row 950 stays where it is");
  await unmount();
});

test("the top (Home) is the first page with no scroll of the page's own, so a scroll under way goes on", async () => {
  scrollY = 0;
  const server = new ListServer(2000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 900);
  scrollToRow("e800", 0);
  server.bump();
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  await until(() => box.list.window.offset === 760, "the window at 760");
  // Home under way: the screen passes about row 100 of the spacer.
  const perRow = box.list.window.spacerHeight / box.list.window.offset;
  scrollY = Math.round(100 * perRow);
  scrolledBy = 0;
  await act(async () => {
    box.list.window.loadPrevious();
    await settle();
  });
  await until(() => box.list.window.offset === 0, "the first page");
  assert.equal(scrolledBy, 0, "the page was not scrolled");
  await unmount();
});

test("Home and End on a windowed list: one read of the rows there, and the screen goes to them", async () => {
  scrollY = 0;
  const server = new ListServer(5000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 1000);
  scrollToRow("e800", 0);
  server.bump();
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  await until(() => box.list.window.offset === 760, "the window around row 800");
  const scrollTo = win.scrollTo;
  const went: number[] = [];
  // The page's bottom: the spacer above, the rows, the spacer below.
  const bottom = () => {
    const below = win.document.querySelector(".list-spacer-below") as unknown as HTMLElement | null;
    const ul = win.document.querySelector("ul") as unknown as HTMLElement;
    return (below ?? ul).getBoundingClientRect().bottom + scrollY;
  };
  (win as unknown as { scrollTo: (x: number, y: number) => void }).scrollTo = (_x, y) => {
    went.push(y);
    scrollY = Math.max(0, Math.min(y, bottom() - viewport));
  };
  Object.defineProperty(win.document.documentElement, "scrollHeight", { configurable: true, get: bottom });
  try {
    server.requests = [];
    let handled = false;
    await act(async () => {
      handled = box.list.window.toEdge("end");
      await settle();
    });
    assert.equal(handled, true);
    await until(() => !!win.document.querySelector('[data-id="e4999"]'), "the last row");
    assert.deepEqual(server.requests.map((q) => [q.kind, q.offset, q.limit, q.anchor]), [["anchored", 4800, 200, "#4999"]]);
    assert.equal(box.list.window.below, 0);
    assert.equal(went.length, 1, "the screen went to the end");
    server.requests = [];
    await act(async () => {
      box.list.window.toEdge("top");
      await settle();
    });
    await until(() => box.list.window.offset === 0, "the first rows");
    assert.deepEqual(server.requests.map((q) => [q.kind, q.limit]), [["first", 200]]);
    assert.equal(went.at(-1), 0, "the screen went to the top");
    assert.equal(box.list.window.toEdge("top"), false, "at the top, the browser's Home does it");
  } finally {
    (win as unknown as { scrollTo: typeof scrollTo }).scrollTo = scrollTo;
    delete (win.document.documentElement as unknown as Record<string, unknown>).scrollHeight;
  }
  await unmount();
});

test("while a selection holds a view, it is read once a minute so the server keeps it; never when nothing is held", async () => {
  scrollY = 0;
  const server = new ListServer(1000);
  const sync = await testSync();
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  (globalThis as Record<string, unknown>).setInterval = (fn: () => void, ms: number) => {
    const t = { fn, ms, cleared: false };
    timers.push(t);
    return t;
  };
  (globalThis as Record<string, unknown>).clearInterval = (t: { cleared: boolean } | undefined) => {
    if (t && typeof t === "object" && "cleared" in t) t.cleared = true;
  };
  try {
    const { box, unmount } = await mount(server, sync);
    await act(() => box.list.loadMore());
    assert.equal(timers.length, 0, "nothing held: no renewal");
    const view = server.requests[0]!.view;
    box.list.window.hold(true);
    assert.deepEqual(timers.map((t) => t.ms), [60_000]);
    server.requests = [];
    for (let minute = 1; minute <= 3; minute++) {
      await act(async () => {
        timers[0]!.fn();
        await settle();
      });
      assert.equal(server.requests.length, minute, "one read a minute");
    }
    assert.ok(server.requests.every((q) => q.kind === "token" && q.view === view && q.limit === 1), "the held view, one row");
    const rows = win.document.querySelectorAll("li[data-id]").length;
    assert.equal(rows, 200, "nothing changes on screen");
    box.list.window.hold(false);
    assert.equal(timers[0]!.cleared, true, "stopped when the selection ends");
    await unmount();
  } finally {
    (globalThis as Record<string, unknown>).setInterval = realSet;
    (globalThis as Record<string, unknown>).clearInterval = realClear;
  }
});

test("paging on through 100 pages holds at most 400 rows and draws as many, keeps the row on screen in place, and costs one page a step", async () => {
  scrollY = 0;
  const server = new ListServer(12_000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  const held: number[] = [];
  for (let step = 0; step < 100; step++) {
    // The person scrolls to the end of what is held; Load more comes into sight.
    const last = box.list.items!.at(-1)!.episode_id;
    scrollToRow(last, viewport - heightOf(last));
    const shown = box.list.items!.at(-3)!.episode_id;
    const top = topOf(shown)!;
    server.requests = [];
    server.rowsSent = 0;
    await act(() => box.list.loadMore());
    await act(() => settle());
    assert.equal(server.requests.length, 1, `step ${step}: one read`);
    assert.equal(server.rowsSent, 100, `step ${step}: one page`);
    near(topOf(shown), top, `step ${step}: the row on screen stays where it was`);
    assert.ok(box.list.items!.length <= maxHeldRows, `step ${step}: ${box.list.items!.length} rows held`);
    assert.equal(rowsInDom(), box.list.items!.length, `step ${step}: only the rows held are drawn`);
    // The rows held are one contiguous range of the list: a row's index is the window's offset plus its place.
    box.list.items!.forEach((r, k) => assert.equal(r.episode_id, `e${box.list.window.offset + k}`));
    held.push(box.list.items!.length);
  }
  assert.equal(loadedTo(box.list), 10_100);
  assert.deepEqual(held.slice(10), new Array(90).fill(maxHeldRows), "the same rows held at every step once full");
  // Back up into the rows let go: one bounded read around the first row held, which stays where it is.
  const first = `e${box.list.window.offset}`;
  scrollToRow(first, 300);
  server.requests = [];
  await act(async () => {
    box.list.window.loadPrevious();
    await settle();
  });
  assert.equal(server.requests.length, 1);
  assert.ok(server.requests[0]!.limit <= 200, `a read of ${server.requests[0]!.limit} rows`);
  near(topOf(first), 300, "the row on screen stays where it was");
  assert.ok(box.list.window.offset < 9_700, "the rows above are held again");
  assert.ok(rowsInDom() <= maxHeldRows, `${rowsInDom()} rows drawn`);
  await unmount();
});

test("rows Load more let go of above a held selection come back from the selection's view, though a newer head arrived", async () => {
  scrollY = 0;
  const server = new ListServer(1000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  const view = server.requests[0]!.view;
  while (loadedTo(box.list) < 500) {
    // The person scrolls to the end of what is held; Load more comes into sight.
    const last = box.list.items!.at(-1)!.episode_id;
    scrollToRow(last, viewport - heightOf(last));
    await act(() => box.list.loadMore());
    await act(() => settle());
  }
  assert.equal(box.list.window.offset, 100, "Load more let go of the first 100 rows");
  // A selection holds the list; meanwhile a phone changes a row above, and the head moves on.
  box.list.window.hold(true);
  try {
  server.change(10, "Changed on the phone");
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  // Scrolling back up: the spacer's end comes into sight above the first row held.
  scrollY += topOf("e100")! - 200;
  server.requests = [];
  await act(async () => {
    box.list.window.loadPrevious();
    await settle();
  });
  await until(() => box.list.window.offset < 100, "the rows above come back");
  assert.ok(win.document.querySelector('[data-id="e99"]'), "the row just above is there");
  near(topOf("e100"), 200, "the rows on screen stay where they were");
  assert.ok(server.requests.length > 0 && server.requests.every((q) => q.kind === "token" && q.view === view), "read from the selection's view");
  assert.equal(win.document.querySelector('[data-id="e10"]')!.textContent, "Episode 10", "the selection's rows, not the newer head's");
  assert.equal(box.list.data!.head.seq, 1);
  } finally {
    box.list.window.hold(false); // its renewal timer stops
  }
  await unmount();
});

// ---- the arrival rule, path by path: each read path (a re-read, rows above,
// rows below, Home and End, a selection's end) in each situation (stale,
// older or of a lineage left, held for a selection, missing the screen,
// expired), as the person sees it

type Query = Parameters<ListServer["load"]>[0];

/** delay makes the answers to requests matching `which` at once (the server's head then) and delivers each when released. */
function delay(server: ListServer, which: (q: Query) => boolean) {
  const held: (() => void)[] = [];
  const orig = server.load;
  server.load = async (q) => {
    const answer = orig(q);
    if (!which(q)) return answer;
    const d = deferred<void>();
    held.push(() => d.resolve());
    await d.promise;
    return answer;
  };
  return {
    held,
    /** release delivers the oldest held answer and lets the page take it. */
    release: async () => {
      held.shift()!();
      await act(() => settle(40));
    },
    restore: () => void (server.load = orig),
  };
}

/** expireNext makes the next request matching `which` answer view_expired, as an expired view's does. */
function expireNext(server: ListServer, which: (q: Query) => boolean): () => void {
  const orig = server.load;
  let done = false;
  server.load = async (q) => {
    if (!done && which(q)) {
      done = true;
      server.requests.push({ kind: q.page_token ? "token" : "anchored", view: "expired", offset: -1, limit: q.limit ?? 100 });
      throw new ApiError(410, "view_expired", "This list changed; load it again.");
    }
    return orig(q);
  };
  return () => void (server.load = orig);
}

const isReread = (q: Query) => q.anchor !== undefined && q.before === 40;
const isNearAbove = (q: Query) => q.anchor !== undefined && q.before === 100;
const isJump = (n: number) => (q: Query) => q.anchor === undefined && q.anchor_index !== undefined && q.anchor_index !== n - 1;
const isEnd = (n: number) => (q: Query) => q.anchor_index === n - 1;
const isTop = (q: Query) => !q.page_token && q.anchor === undefined && q.anchor_index === undefined && q.limit === 200;
const titleOf = (id: string) => win.document.querySelector(`[data-id="${id}"]`)?.textContent ?? null;
const held = (id: string) => !!win.document.querySelector(`[data-id="${id}"]`);
/** onScreenIds are the rows on screen now (none when the screen shows a spacer). */
const onScreenIds = () =>
  ([...win.document.querySelectorAll("li[data-id]")] as unknown as HTMLElement[])
    .filter((li) => li.getBoundingClientRect().bottom > 0 && li.getBoundingClientRect().top < viewport)
    .map((li) => li.dataset.id!);

/** newHead is another device's change: a new head, announced to the tab, which re-reads what it shows. */
async function newHead(server: ListServer, sync: TestSync): Promise<void> {
  server.bump();
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
}

/** restoreAnnounced is the server restored from a backup: its lineage moves to epoch 2, and the tab hears so. */
async function restoreAnnounced(sync: TestSync): Promise<void> {
  await act(async () => {
    await sync.learn(head(1, L1, 2));
    await settle();
  });
}

/** windowed shows rows around row 800 of an n-row list, read again at head 2: the window [760, 960), spacers above and below. */
async function windowed(n: number, opts: { sync?: TestSync; deps?: unknown[] } = {}) {
  scrollY = 0;
  const server = new ListServer(n);
  const sync = opts.sync ?? (await testSync());
  const m = await mount(server, sync, opts.deps);
  await pageTo(m.box, 1000);
  scrollToRow("e800", 0);
  await newHead(server, sync);
  await until(() => m.box.list.window.offset === 760, "the window around row 800");
  return { server, sync, ...m };
}

/** dragBelow drags the scrollbar into the spacer below the window, to about row `to` (blank there until it is read). */
function dragBelow(box: { list: Paged }, total: number, to: number): void {
  const below = win.document.querySelector(".list-spacer-below") as unknown as HTMLElement;
  const hi = box.list.window.offset + box.list.items!.length;
  const perRow = box.list.window.below / (total - hi);
  scrollY += below.getBoundingClientRect().top + Math.round((to - hi) * perRow) + 10;
  win.dispatchEvent(new win.Event("scroll"));
}

/** dragAbove drags the scrollbar into the spacer above the window, to about row `to`. */
function dragAbove(box: { list: Paged }, to: number): void {
  const perRow = box.list.window.spacerHeight / box.list.window.offset;
  scrollY = Math.round(to * perRow + 30);
  win.dispatchEvent(new win.Event("scroll"));
}

/** atTopOfWindow puts the first row held 200px down the screen: the spacer's end above it, on screen. */
function atTopOfWindow(box: { list: Paged }): void {
  scrollY += topOf(`e${box.list.window.offset}`)! - 200;
}

/** edges makes the page's scrollTo move the screen (to the top, or the bottom of the list), recording where it went. */
function edges() {
  const scrollTo = win.scrollTo;
  const went: number[] = [];
  const bottom = () => {
    const below = win.document.querySelector(".list-spacer-below") as unknown as HTMLElement | null;
    const ul = win.document.querySelector("ul") as unknown as HTMLElement;
    return (below ?? ul).getBoundingClientRect().bottom + scrollY;
  };
  (win as unknown as { scrollTo: (x: number, y: number) => void }).scrollTo = (_x, y) => {
    went.push(y);
    scrollY = Math.max(0, Math.min(y, bottom() - viewport));
  };
  Object.defineProperty(win.document.documentElement, "scrollHeight", { configurable: true, get: bottom });
  return {
    went,
    restore: () => {
      (win as unknown as { scrollTo: typeof scrollTo }).scrollTo = scrollTo;
      delete (win.document.documentElement as unknown as Record<string, unknown>).scrollHeight;
    },
  };
}

/** holdAccepts makes the tab's acceptance of heads matching `which` wait (queued IndexedDB work) until released. */
function holdAccepts(sync: TestSync, which: (h: { seq: number }) => boolean) {
  const accepts = sync.accepts.bind(sync);
  const waiting: { seq: number; go: () => void }[] = [];
  (sync as unknown as { accepts: typeof accepts }).accepts = async (h) => {
    if (which(h)) {
      const d = deferred<void>();
      waiting.push({ seq: h.seq, go: () => d.resolve() });
      await d.promise;
    }
    return accepts(h);
  };
  return {
    waiting,
    /** release lets the acceptance of head `seq` go on. */
    release: async (seq: number) => {
      const k = waiting.findIndex((w) => w.seq === seq);
      assert.ok(k >= 0, `an acceptance of head ${seq} waits`);
      waiting.splice(k, 1)[0]!.go();
      await act(() => settle(40));
    },
    restore: () => void ((sync as unknown as { accepts: typeof accepts }).accepts = accepts),
  };
}

// The re-read.

test("arrival, re-read: an answer older than the rows above shown meanwhile is refused, so a phone's change stays on screen", async () => {
  scrollY = 0;
  const server = new ListServer(2000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 1000);
  atTopOfWindow(box);
  const d = delay(server, isReread);
  server.change(610, "changed at head 2");
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  assert.equal(d.held.length, 1, "the re-read's answer (head 2) waits");
  server.change(620, "changed at head 3");
  await act(async () => {
    await sync.learn(head(server.seq));
    box.list.window.loadPrevious();
    await settle();
  });
  await until(() => box.list.data!.head.seq === 3, "rows above at head 3");
  assert.equal(titleOf("e620"), "changed at head 3");
  const n = server.requests.length;
  await d.release();
  assert.equal(box.list.data!.head.seq, 3, "the older answer is not shown over the newer");
  assert.equal(titleOf("e620"), "changed at head 3", "the change made at head 3 stays on screen");
  assert.equal(server.requests.length, n, "and nothing reads again");
  d.restore();
  await unmount();
});

test("arrival, re-read: an answer of the lineage the server left (a restore announced meanwhile) is never shown", async () => {
  const { server, sync, box, unmount } = await windowed(2000);
  const d = delay(server, isReread);
  await newHead(server, sync);
  assert.equal(d.held.length, 1);
  await restoreAnnounced(sync);
  sync.shownHeads.length = 0;
  await d.release();
  await act(() => settle(40));
  assert.equal(box.list.data!.head.seq, 2, "the epoch-1 answer is not shown");
  assert.deepEqual(sync.shownHeads, [], "nor recorded as shown");
  d.restore();
  await unmount();
});

test("arrival, re-read: every row on screen removed on another device, the screen unmoved: the answer is shown in one read", async () => {
  scrollY = 0;
  const server = new ListServer(2000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 1000);
  scrollToRow("e800", 0);
  const gone = new Set(onScreenIds());
  assert.ok(gone.size > 10);
  server.rows = server.rows.filter((r) => !gone.has(r.episode_id));
  server.seq++;
  server.requests = [];
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle(40);
  });
  await until(() => box.list.data!.head.seq === 2 || server.requests.length > 3, "the answer shown, or read again");
  assert.equal(server.requests.length, 1, "one read: nothing on screen is kept by refusing it");
  assert.equal(box.list.data!.head.seq, 2);
  assert.ok([...gone].every((id) => !held(id)), "the rows removed are gone");
  await unmount();
});

/** mountFlat shows a list without anchors (as the subscriptions are): a re-read reads again the rows it holds. */
async function mountFlat(server: ListServer, sync: TestSync) {
  const root = win.document.createElement("div");
  win.document.body.append(root);
  const box: { list: Paged } = {} as never;
  function Probe() {
    const list = usePaged<Row>((q) => server.load(q), [], { anchored: false });
    box.list = list;
    return h("ul", { ref: list.window.ref }, (list.items ?? []).map((r) => h("li", { key: r.episode_id, "data-id": r.episode_id }, r.title)));
  }
  await act(async () => render(h(SyncContext.Provider, { value: sync as never }, h(Probe, null)), root));
  await act(() => settle());
  return {
    box,
    unmount: async () => {
      await act(async () => render(null, root));
      root.remove();
    },
  };
}

test("arrival, re-read: a list without anchors whose re-read meets an expired page keeps the rows it shows", async () => {
  scrollY = 0;
  const server = new ListServer(1000);
  const sync = await testSync();
  const { box, unmount } = await mountFlat(server, sync);
  for (let i = 0; i < 6; i++) await act(() => box.list.loadMore());
  assert.equal(loadedTo(box.list), 700, "paged to row 700: a re-read reads rows 0 to 700, in more than one request");
  const restore = expireNext(server, (q) => !!q.page_token);
  server.change(305, "changed");
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle(40);
  });
  assert.ok(server.requests.some((q) => q.view === "expired"), "the re-read met the expired page");
  assert.equal(loadedTo(box.list), 700, "the rows shown stay");
  assert.equal(box.list.items!.length, 400);
  assert.equal(box.list.data!.head.seq, 1);
  assert.equal(titleOf("e305"), "Episode 305");
  restore();
  await unmount();
});

// Load more and the page before: the view shown, continued.

test("arrival, Load more: while a selection holds the list, the rows of its view join below", async () => {
  const { server, box, unmount } = await windowed(2000);
  box.list.window.hold(true);
  const view = server.requests.at(-1)!.view;
  server.requests = [];
  await act(() => box.list.loadMore());
  assert.deepEqual(server.requests.map((q) => [q.kind, q.view]), [["token", view]]);
  assert.equal(loadedTo(box.list), 1060, "the next page joined");
  box.list.window.hold(false);
  await unmount();
});

test("arrival, the page before: an expired view is read again around the screen, and a selection on it ends", async () => {
  const { server, box, unmount } = await windowed(2000);
  atTopOfWindow(box);
  box.list.window.hold(true);
  server.expired.add(server.requests.at(-1)!.view);
  server.requests = [];
  await act(async () => {
    box.list.window.loadPrevious();
    await settle(40);
  });
  assert.deepEqual(server.requests.map((q) => q.kind), ["token", "anchored"], "the page before, expired; then the window around the screen");
  assert.equal(box.list.window.lost, 1, "a selection on the view ends");
  await unmount();
});

// Rows above.

test("arrival, rows above: an answer planned on a window a re-read replaced meanwhile is dropped; the re-read's rows stay", async () => {
  scrollY = 0;
  const server = new ListServer(2000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 1000);
  atTopOfWindow(box);
  server.bump(); // a change elsewhere: the rows above and the re-read both answer at head 2
  const d = delay(server, isNearAbove);
  await act(async () => {
    box.list.window.loadPrevious();
    await settle();
  });
  assert.equal(d.held.length, 1, "the rows above are being read");
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  await until(() => box.list.data!.head.seq === 2, "the re-read shown");
  const shown = box.list.window.offset;
  await d.release();
  assert.equal(box.list.window.offset, shown, "the rows above, read for the old window, are not shown");
  assert.equal(box.list.data!.head.seq, 2);
  near(topOf("e600"), 200, "the row on screen stays");
  d.restore();
  await unmount();
});

test("arrival, rows above: an answer of the lineage the server left is never shown", async () => {
  scrollY = 0;
  const server = new ListServer(2000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 1000);
  atTopOfWindow(box);
  const d = delay(server, isNearAbove);
  await act(async () => {
    box.list.window.loadPrevious();
    await settle();
  });
  await restoreAnnounced(sync);
  await d.release();
  assert.equal(box.list.window.offset, 600, "not shown");
  d.restore();
  await unmount();
});

/** deepWindow shows a list read again around row 45,000 of 50,000 before: the screen shows that window. */
async function deepWindow() {
  const server = new ListServer(50_000);
  server.firstAt = 45_000;
  const sync = await testSync();
  scrollY = 44_960 * 72;
  const m = await mount(server, sync);
  assert.equal(m.box.list.window.offset, 44_960);
  return { server, sync, view: server.requests[0]!.view, ...m };
}

for (const newer of [true, false]) {
  test(`arrival, rows above: a jump far up while a selection holds the list${newer ? " and the head has moved walks the selection's view from its start" : ", nothing changed, is one read of the server's window, the selection's view"}`, async () => {
    const { server, sync, view, box, unmount } = await deepWindow();
    box.list.window.hold(true);
    if (newer) await newHead(server, sync);
    server.requests = [];
    server.rowsSent = 0;
    dragAbove(box, 20_000);
    await act(async () => {
      box.list.window.loadPrevious();
      await settle();
    });
    await until(() => box.list.window.offset < 44_960, "the window where the screen is", 20_000);
    assert.equal(box.list.window.offset, 19_960);
    assert.equal(box.list.data!.head.seq, 1, "the selection's view");
    if (newer) {
      assert.ok(server.requests.every((q) => q.kind === "token" && q.view === view), "by its tokens");
      assert.equal(server.requests.length, 41, "41 reads");
      assert.equal(server.rowsSent, 20_160);
    } else assert.deepEqual(server.requests.map((q) => [q.kind, q.anchor, q.limit]), [["anchored", "#20000", 200]], "one bounded read");
    box.list.window.hold(false);
    await unmount();
  });
}

for (const change of ["the selection ends", "the query is replaced", "the window is replaced"] as const) {
  test(`arrival, rows above: a walk of the selection's view stops between pages when ${change} meanwhile`, async () => {
    const { server, sync, box, rerender, unmount } = await deepWindow();
    box.list.window.hold(true);
    await newHead(server, sync);
    const d = delay(server, (q) => !!q.page_token && q.limit === 500);
    dragAbove(box, 20_000);
    await act(async () => {
      box.list.window.loadPrevious();
      await settle();
    });
    await until(() => d.held.length === 1, "the walk's first page");
    if (change === "the selection ends") box.list.window.hold(false);
    else if (change === "the query is replaced") await rerender(["other"]);
    else {
      // The person goes back down to the rows held, and pages on below them.
      const last = box.list.items!.at(-1)!.episode_id;
      scrollToRow(last, viewport - heightOf(last));
      await act(() => box.list.loadMore());
    }
    d.restore();
    const pages = () => server.requests.filter((q) => q.kind === "token" && q.limit === 500).length;
    const before = pages();
    await d.release();
    await act(() => settle(40));
    assert.equal(pages(), before, "the page in flight finishes; no page is read after it");
    if (change === "the window is replaced") assert.equal(box.list.window.offset, 44_960, "and its rows are not shown");
    box.list.window.hold(false);
    await unmount();
  });
}

test("arrival, rows above: a jump while a selection holds the list and the tab has not yet heard of a newer head reads the server's window, finds it newer, and walks the selection's view instead", async () => {
  const { server, view, box, unmount } = await deepWindow();
  box.list.window.hold(true);
  server.bump(); // another device's change the tab has not heard of yet
  server.requests = [];
  dragAbove(box, 20_000);
  await act(async () => {
    box.list.window.loadPrevious();
    await settle();
  });
  await until(() => box.list.window.offset < 44_960, "the window where the screen is", 20_000);
  assert.deepEqual(server.requests.slice(0, 1).map((q) => [q.kind, q.anchor]), [["anchored", "#20000"]], "one read of the server's window first");
  assert.ok(server.requests.slice(1).every((q) => q.kind === "token" && q.view === view), "then the selection's view, by its tokens");
  assert.equal(server.requests.length, 42, "one read more than the walk alone");
  assert.equal(box.list.data!.head.seq, 1, "the newer rows are never shown during the selection");
  box.list.window.hold(false);
  await unmount();
});

test("arrival, rows above: an answer at a newer head read before a selection started waits until it ends", async () => {
  scrollY = 0;
  const server = new ListServer(2000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 1000);
  atTopOfWindow(box);
  server.bump(); // a change the tab has not heard of yet: the rows above are read at head 2
  const d = delay(server, isNearAbove);
  await act(async () => {
    box.list.window.loadPrevious();
    await settle();
  });
  box.list.window.hold(true);
  await d.release();
  assert.equal(box.list.window.offset, 600, "waits");
  assert.equal(box.list.data!.head.seq, 1);
  await act(async () => {
    box.list.window.hold(false);
    await settle(40);
  });
  assert.equal(box.list.data!.head.seq, 2, "shown when the selection ends");
  d.restore();
  await unmount();
});

test("arrival, rows above: an answer that misses the screen (the person scrolled down meanwhile) is dropped, and nothing is read again", async () => {
  scrollY = 0;
  const server = new ListServer(2000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 1000);
  atTopOfWindow(box);
  const d = delay(server, isNearAbove);
  await act(async () => {
    box.list.window.loadPrevious();
    await settle();
  });
  scrollToRow("e900", 25);
  const n = server.requests.length;
  await d.release();
  assert.equal(box.list.window.offset, 600, "not shown");
  near(topOf("e900"), 25);
  assert.equal(server.requests.length, n, "nothing read again");
  d.restore();
  await unmount();
});

test("arrival, rows above: an answer without the rows on screen, removed on another device, is shown: the screen did not move, and nothing is kept by refusing it", async () => {
  scrollY = 0;
  const server = new ListServer(2000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 1000);
  atTopOfWindow(box);
  const gone = new Set(onScreenIds());
  server.rows = server.rows.filter((r) => !gone.has(r.episode_id));
  server.seq++;
  server.requests = [];
  await act(async () => {
    box.list.window.loadPrevious();
    await settle(40);
  });
  assert.equal(server.requests.length, 1, "one read of the rows above");
  assert.equal(box.list.window.offset, 500, "shown");
  assert.equal(box.list.data!.head.seq, 2);
  assert.ok([...gone].every((id) => !held(id)), "the rows removed are gone");
  await unmount();
});

test("arrival, rows above: the selection's view expiring during the walk ends the selection, and the list is read again", async () => {
  const { server, sync, view, box, unmount } = await deepWindow();
  box.list.window.hold(true);
  await newHead(server, sync);
  let pages = 0;
  const orig = server.load;
  server.load = async (q) => {
    if (q.page_token && ++pages === 3) server.expired.add(view);
    return orig(q);
  };
  dragAbove(box, 20_000);
  await act(async () => {
    box.list.window.loadPrevious();
    await settle(40);
  });
  await until(() => box.list.window.lost === 1, "the selection's view expired");
  assert.equal(pages, 3, "the walk stopped at the expired page");
  await until(() => box.list.data!.head.seq === 2, "the list read again");
  server.load = orig;
  await unmount();
});

// Rows below.

test("arrival, rows below: a jump whose read a re-read overtakes is dropped, and the spacer on screen asks again: the rows there show without another scroll", async () => {
  const { server, sync, box, unmount } = await windowed(50_000);
  server.bump(); // a change elsewhere: the jump and the re-read both answer at head 3
  const d = delay(server, isJump(50_000));
  dragBelow(box, 50_000, 30_000);
  await act(async () => {
    box.list.window.loadBelow();
    await settle();
  });
  assert.equal(d.held.length, 1, "the jump's read waits");
  d.restore(); // later reads answer at once
  server.requests = [];
  await act(async () => {
    await sync.learn(head(server.seq));
    await settle();
  });
  await until(() => box.list.data!.head.seq === 3, "the re-read shown");
  await d.release();
  await until(() => onScreenIds().length > 0, "rows on screen");
  assert.ok(box.list.window.offset > 29_000, `the window where the screen is (${box.list.window.offset})`);
  assert.equal(server.requests.filter((q) => q.anchor?.startsWith("#")).length, 1, "one more jump read, at the screen's index");
  await unmount();
});

test("arrival, rows below: a jump's answer of the lineage the server left is never shown", async () => {
  const { server, sync, box, unmount } = await windowed(50_000);
  const d = delay(server, isJump(50_000));
  dragBelow(box, 50_000, 30_000);
  await act(async () => {
    box.list.window.loadBelow();
    await settle();
  });
  await restoreAnnounced(sync);
  await d.release();
  assert.equal(box.list.window.offset, 760, "not shown");
  d.restore();
  await unmount();
});

for (const newer of [false, true]) {
  test(`arrival, rows below: a jump while a selection holds the list${newer ? " and the head has moved stays blank until the selection ends" : ", nothing changed, is one read, shown"}`, async () => {
    const { server, sync, box, unmount } = await windowed(50_000);
    box.list.window.hold(true);
    if (newer) await newHead(server, sync);
    server.requests = [];
    dragBelow(box, 50_000, 30_000);
    await act(async () => {
      box.list.window.loadBelow();
      await settle(40);
    });
    assert.deepEqual(server.requests.map((q) => [q.kind, q.anchor]), [["anchored", "#30000"]], "one read at the screen's index");
    if (newer) {
      assert.equal(box.list.window.offset, 760, "it waits for the selection to end");
      assert.deepEqual(onScreenIds(), [], "blank rows on screen");
      await act(async () => {
        box.list.window.hold(false);
        await settle(40);
      });
    }
    assert.equal(box.list.window.offset, 29_960, newer ? "shown once the selection ends" : "shown during the selection");
    assert.ok(onScreenIds().length > 0);
    box.list.window.hold(false);
    await unmount();
  });
}

test("arrival, rows below: a jump at a newer head read before a selection started waits until it ends", async () => {
  const { server, box, unmount } = await windowed(50_000);
  server.bump();
  const d = delay(server, isJump(50_000));
  dragBelow(box, 50_000, 30_000);
  await act(async () => {
    box.list.window.loadBelow();
    await settle();
  });
  box.list.window.hold(true);
  await d.release();
  assert.equal(box.list.window.offset, 760, "waits");
  await act(async () => {
    box.list.window.hold(false);
    await settle(40);
  });
  assert.equal(box.list.window.offset, 29_960, "shown when the selection ends");
  d.restore();
  await unmount();
});

test("arrival, rows below: a jump's answer that misses the rows held the person came back to is dropped, and the place is kept", async () => {
  const { server, box, unmount } = await windowed(50_000);
  const d = delay(server, isJump(50_000));
  dragBelow(box, 50_000, 30_000);
  await act(async () => {
    box.list.window.loadBelow();
    await settle();
  });
  scrollToRow("e900", 25);
  await d.release();
  assert.equal(box.list.window.offset, 760, "not shown");
  near(topOf("e900"), 25);
  d.restore();
  await unmount();
});

test("arrival, rows below: a jump's read answered view_expired ends a selection, and the list is read again", async () => {
  const { server, box, unmount } = await windowed(50_000);
  box.list.window.hold(true);
  const restore = expireNext(server, isJump(50_000));
  dragBelow(box, 50_000, 30_000);
  await act(async () => {
    box.list.window.loadBelow();
    await settle(40);
  });
  assert.equal(box.list.window.lost, 1, "the selection ends");
  restore();
  await unmount();
});

// Home and End.

for (const [keys, first] of [[["end", "top"], "end"], [["end", "top"], "top"], [["top", "end"], "top"], [["top", "end"], "end"]] as const) {
  test(`arrival, Home and End: ${keys[0] === "end" ? "End then Home" : "Home then End"}, ${first === "end" ? "End's" : "Home's"} answer first`, async () => {
    const { server, box, unmount } = await windowed(5000);
    const e = edges();
    const end = delay(server, isEnd(5000));
    const top = delay(server, isTop);
    try {
      await act(async () => {
        box.list.window.toEdge(keys[0]);
        box.list.window.toEdge(keys[1]);
        await settle();
      });
      assert.equal(end.held.length + top.held.length, 2, "both read");
      for (const d of first === "end" ? [end, top] : [top, end]) await d.release();
      const at = held("e0") ? "top" : held("e4999") ? "end" : "neither";
      // The key pressed last wins, whichever answer comes first: the earlier key's is superseded.
      assert.equal(at, keys[1], `the list ends at ${keys[1]}`);
      assert.equal(e.went.length, 1, "the screen went there once");
    } finally {
      e.restore();
      end.restore();
      top.restore();
    }
    await unmount();
  });
}

/** pressNative presses Home or End as the list's page does: when the list declines it, the browser's own key scrolls there. */
async function pressNative(box: { list: Paged }, where: "top" | "end"): Promise<boolean> {
  let handled = true;
  await act(async () => {
    handled = box.list.window.toEdge(where);
    if (!handled) win.scrollTo(0, where === "top" ? 0 : win.document.documentElement.scrollHeight);
    await settle();
  });
  return handled;
}

test("arrival, Home and End: End pending, then Home at the top (its rows held: the browser's own Home): the list stays at the top", async () => {
  scrollY = 0;
  const server = new ListServer(5000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await newHead(server, sync); // read again: the first rows, a window with a spacer below
  await until(() => box.list.data!.head.seq === 2 && box.list.window.below > 0, "a window at the top");
  const e = edges();
  const end = delay(server, isEnd(5000));
  try {
    await act(async () => {
      box.list.window.toEdge("end");
      await settle();
    });
    assert.equal(end.held.length, 1, "End's read waits");
    assert.equal(await pressNative(box, "top"), false, "the rows at the top are held: the browser's own Home");
    await end.release();
    assert.ok(held("e0"), "the list stays at the top: Home was pressed last");
    assert.ok(!held("e4999"));
    assert.deepEqual(e.went.filter((y) => y > 0), [], "the screen never went to the end");
  } finally {
    e.restore();
    end.restore();
  }
  await unmount();
});

test("arrival, Home and End: Home pending, then End at the end (its rows held: the browser's own End): the list stays at the end", async () => {
  const { server, box, unmount } = await windowed(5000);
  const e = edges();
  try {
    await act(async () => {
      box.list.window.toEdge("end");
      await settle(40);
    });
    await until(() => held("e4999"), "the end");
    const top = delay(server, isTop);
    try {
      await act(async () => {
        box.list.window.toEdge("top");
        await settle();
      });
      assert.equal(top.held.length, 1, "Home's read waits");
      const went = e.went.length;
      assert.equal(await pressNative(box, "end"), false, "the rows at the end are held: the browser's own End");
      await top.release();
      assert.ok(held("e4999"), "the list stays at the end: End was pressed last");
      assert.ok(!held("e0"));
      assert.ok(e.went.slice(went).every((y) => y > 0), "the screen never went to the top");
    } finally {
      top.restore();
    }
  } finally {
    e.restore();
  }
  await unmount();
});

test("arrival, Home and End: End's answer for a list whose query was replaced meanwhile is not shown on the new list", async () => {
  const { server, box, rerender, unmount } = await windowed(5000, { deps: ["a"] });
  const e = edges();
  const d = delay(server, isEnd(5000));
  try {
    await act(async () => {
      box.list.window.toEdge("end");
      await settle();
    });
    await rerender(["b"]);
    await until(() => held("e0"), "the new list's first rows");
    assert.equal(box.list.data!.head.seq, 2, "at the same head as End's answer");
    await d.release();
    assert.ok(held("e0"), "the new list's rows stay");
    assert.ok(!held("e4999"));
    assert.deepEqual(e.went, []);
  } finally {
    e.restore();
    d.restore();
  }
  await unmount();
});

test("arrival, Home and End: End whose read a re-read overtakes reads the end once more, and goes there", async () => {
  const { server, sync, box, unmount } = await windowed(5000);
  const e = edges();
  const d = delay(server, isEnd(5000));
  try {
    await act(async () => {
      box.list.window.toEdge("end");
      await settle();
    });
    d.restore(); // later reads answer at once
    await newHead(server, sync);
    await until(() => box.list.data!.head.seq === 3, "the re-read shown");
    await d.release();
    assert.ok(held("e4999"), "the end is shown");
    assert.equal(box.list.data!.head.seq, 3, "at the newer head");
    assert.equal(e.went.length, 1, "the screen went to the end");
    assert.equal(server.requests.filter((q) => q.anchor === "#4999").length, 2, "End's read, and one more");
  } finally {
    e.restore();
    d.restore();
  }
  await unmount();
});

test("arrival, Home and End: End whose acceptance waits while a re-read shows a newer head reads the end once more, and goes there", async () => {
  const { server, sync, box, unmount } = await windowed(5000);
  const e = edges();
  const a = holdAccepts(sync, (x) => x.seq === 2);
  try {
    await act(async () => {
      box.list.window.toEdge("end");
      await settle();
    });
    await until(() => a.waiting.length === 1, "End's answer waits for acceptance");
    await newHead(server, sync);
    await until(() => box.list.data!.head.seq === 3, "the re-read shown");
    await a.release(2);
    await until(() => held("e4999"), "the end, read again");
    assert.equal(box.list.data!.head.seq, 3, "at the newer head");
    assert.equal(e.went.length, 1);
  } finally {
    a.restore();
    e.restore();
  }
  await unmount();
});

test("arrival, Home and End: End's answer of the lineage the server left is never shown", async () => {
  const { server, sync, box, unmount } = await windowed(5000);
  const e = edges();
  const d = delay(server, isEnd(5000));
  try {
    await act(async () => {
      box.list.window.toEdge("end");
      await settle();
    });
    await restoreAnnounced(sync);
    await d.release();
    assert.ok(!held("e4999"));
    assert.deepEqual(e.went, []);
  } finally {
    e.restore();
    d.restore();
  }
  await unmount();
});

test("arrival, Home and End: End while a selection holds the list, nothing changed, is one read, shown", async () => {
  const { server, box, unmount } = await windowed(50_000);
  const e = edges();
  try {
    box.list.window.hold(true);
    server.requests = [];
    await act(async () => {
      box.list.window.toEdge("end");
      await settle(40);
    });
    assert.deepEqual(server.requests.map((q) => [q.kind, q.limit]), [["anchored", 200]], "one bounded read");
    assert.ok(held("e49999"), "the end is shown during the selection");
    assert.equal(e.went.length, 1);
    box.list.window.hold(false);
  } finally {
    e.restore();
  }
  await unmount();
});

/** endHeld is End pressed while a selection holds a view older than the head (another device changed something). */
async function endHeld(n: number) {
  const w = await windowed(n);
  const e = edges();
  w.box.list.window.hold(true);
  await newHead(w.server, w.sync);
  return { ...w, e };
}

const releaseHold = async (box: { list: Paged }) =>
  act(async () => {
    box.list.window.hold(false);
    await settle(40);
  });

for (const scrolled of [false, true]) {
  test(`arrival, Home and End: End while a selection holds a view older than the head waits, and when it ends ${scrolled ? "is dropped, as the person scrolled meanwhile" : "goes to the end"}`, async () => {
    const { server, box, e, unmount } = await endHeld(5000);
    try {
      server.requests = [];
      let handled = false;
      await act(async () => {
        handled = box.list.window.toEdge("end");
        await settle(40);
      });
      assert.equal(handled, true, "the key is taken");
      assert.deepEqual(server.requests.map((q) => [q.kind, q.anchor]), [["anchored", "#4999"]], "one read of the end, at the newer head");
      assert.ok(!held("e4999"), "not shown during the selection");
      if (scrolled) scrollToRow("e900", 25);
      await releaseHold(box);
      await until(() => box.list.data!.head.seq === 3, "the newer head after the selection");
      if (scrolled) {
        assert.ok(!held("e4999"), "nor after it");
        assert.deepEqual(e.went, [], "the screen never went to the end");
      } else {
        await until(() => held("e4999"), "the end, after the selection");
        assert.equal(e.went.length, 1, "the screen went to the end");
        assert.equal(server.requests.filter((q) => q.anchor === "#4999").length, 2, "one read during the selection, one after it");
      }
    } finally {
      e.restore();
    }
    await unmount();
  });
}

for (const after of ["stays", "scrolls on", "moves without a scroll event yet"] as const) {
  test(`arrival, Home and End: End on a blank spacer while a selection holds a view older than the head, and the person ${after}`, async () => {
    const { box, e, unmount } = await endHeld(50_000);
    try {
      dragBelow(box, 50_000, 30_000);
      await act(async () => {
        box.list.window.loadBelow();
        await settle(40);
      });
      assert.deepEqual(onScreenIds(), [], "blank: the rows there wait for the selection");
      await act(async () => {
        box.list.window.toEdge("end");
        await settle(40);
      });
      if (after === "scrolls on") {
        scrollY += 500_000;
        win.dispatchEvent(new win.Event("scroll"));
      } else if (after === "moves without a scroll event yet") scrollY += 500_000;
      assert.deepEqual(onScreenIds(), []);
      await releaseHold(box);
      await act(() => settle(40));
      if (after === "stays") {
        await until(() => onScreenIds().includes("e49999"), "the end on screen");
        assert.equal(e.went.length, 1, "End is carried out");
      } else {
        assert.deepEqual(e.went, [], "End is dropped: the person moved on");
        assert.ok(!onScreenIds().includes("e49999"));
      }
    } finally {
      e.restore();
    }
    await unmount();
  });
}

test("arrival, Home and End: End during a selection whose read answers after the selection ends goes to the end once, in one read", async () => {
  const { server, box, unmount } = await windowed(5000);
  const e = edges();
  const d = delay(server, isEnd(5000));
  try {
    box.list.window.hold(true);
    server.requests = [];
    await act(async () => {
      box.list.window.toEdge("end");
      await settle();
    });
    await releaseHold(box);
    await d.release();
    assert.ok(held("e4999"), "the end is shown");
    assert.equal(e.went.length, 1, "the screen went there once");
    assert.equal(server.requests.filter((q) => q.anchor === "#4999").length, 1, "one read");
  } finally {
    e.restore();
    d.restore();
  }
  await unmount();
});

test("arrival, Home and End: End begun before a selection starts and answered at a newer head during it is carried out when it ends", async () => {
  const { server, sync, box, unmount } = await windowed(5000);
  const e = edges();
  const gate = deferred<void>();
  try {
    server.gate = gate.promise; // End's view is made only when released: at the newer head
    await act(async () => {
      box.list.window.toEdge("end");
      await settle();
    });
    box.list.window.hold(true);
    await newHead(server, sync);
    server.gate = null;
    gate.resolve();
    await act(() => settle(40));
    assert.ok(!held("e4999"), "waits during the selection");
    await releaseHold(box);
    await until(() => held("e4999"), "the end, after the selection");
    assert.equal(e.went.length, 1, "the screen went to the end");
  } finally {
    e.restore();
  }
  await unmount();
});

test("arrival, Home and End: End's answer is shown and the screen goes to the end though the person scrolled while it was read", async () => {
  const { server, box, unmount } = await windowed(5000);
  const e = edges();
  const d = delay(server, isEnd(5000));
  try {
    await act(async () => {
      box.list.window.toEdge("end");
      await settle();
    });
    scrollToRow("e900", 25);
    await d.release();
    assert.ok(held("e4999"), "End's rows are shown");
    assert.ok(!held("e900"));
    assert.equal(e.went.length, 1, "the screen went to the end");
  } finally {
    e.restore();
    d.restore();
  }
  await unmount();
});

test("arrival, Home and End: End's read answered view_expired ends a selection", async () => {
  const { server, box, unmount } = await windowed(5000);
  const e = edges();
  const restore = expireNext(server, isEnd(5000));
  try {
    box.list.window.hold(true);
    await act(async () => {
      box.list.window.toEdge("end");
      await settle(40);
    });
    assert.equal(box.list.window.lost, 1, "the selection ends");
    assert.deepEqual(e.went, []);
  } finally {
    restore();
    e.restore();
  }
  await unmount();
});

// A selection's end: what waited for it.

/** heldReread starts a selection while a re-read for a newer head is under way, at the row `at`: its answer waits. */
async function heldReread(w: { server: ListServer; sync: TestSync; box: { list: Paged } }, at = "e800") {
  scrollToRow(at, 0);
  const shown = w.box.list.data!.head.seq;
  const gate = deferred<void>();
  w.server.gate = gate.promise;
  await newHead(w.server, w.sync);
  w.box.list.window.hold(true);
  w.server.gate = null;
  gate.resolve();
  await act(() => settle(40));
  assert.equal(w.box.list.data!.head.seq, shown, "the answer waits");
}

test("arrival, a selection's end: an answer that waited for the query replaced meanwhile is never shown on the new list", async () => {
  const w = await windowed(2000, { deps: ["a"] });
  w.server.change(801, "the old list's answer");
  w.server.seq--; // the same head: heldReread's newer head is the one this change makes
  await heldReread(w);
  w.server.change(801, "the new list's row");
  await w.rerender(["b"]);
  await releaseHold(w.box);
  await act(() => settle(40));
  assert.notEqual(titleOf("e801"), "the old list's answer", "the old list's waiting answer is never shown on the new one");
  await w.unmount();
});

test("arrival, a selection's end: an answer that waited is refused when the server announced a restore meanwhile, and the list reads again", async () => {
  const w = await windowed(2000);
  await heldReread(w);
  await restoreAnnounced(w.sync);
  assert.equal(await w.sync.accepts(head(3)), false, "an epoch-1 answer is no longer acceptable");
  w.sync.shownHeads.length = 0;
  const n = w.server.requests.length;
  await releaseHold(w.box);
  assert.equal(w.box.list.data!.head.seq, 2, "not shown at the selection's end");
  assert.deepEqual(w.sync.shownHeads, [], "nor recorded as the head shown");
  assert.equal(w.sync.known.get()!.epoch, 2, "the newest head known stays the restored server's");
  assert.ok(w.server.requests.length > n, "so the list is read again");
  await w.unmount();
});

/** StoredSync is a tab's Sync as the page has it, its push loop and successor's network left out: what it stores is the production code's. */
async function storedSync() {
  const { Sync } = await import("../src/app/sync.ts");
  const { openDB } = await import("../src/journal/db.ts");
  const { installation, updateInstallation } = await import("../src/journal/journal.ts");
  class StoredSync extends Sync {
    successors = 0;
    override schedule(): void {}
    override async successor(): Promise<boolean> {
      this.successors++;
      return true;
    }
  }
  const name = `stored-${Math.random().toString(36).slice(2)}`;
  const account = `account-${name}`;
  const make = async (db: IDBDatabase) =>
    new StoredSync({
      db,
      account: { account_id: account, namespace: "n", username: "u", is_admin: false },
      author: { author_id: `author-${name}`, account_id: account, next_seq: 1, last_op_id: null, created_at: 0 },
      installation: await installation(db, account),
    } as never);
  const db = await openDB(indexedDB, name);
  await installation(db, account);
  await updateInstallation(db, account, (r) => {
    r.registered = true;
    r.lineage = { log_id: L1, epoch: 1 };
  });
  const sync = await make(db);
  return { sync, again: () => make(db), stored: () => installation(db, account) };
}

test("arrival, a selection's end: with the tab's own Sync, a waiting answer of the lineage a restore left stores nothing; the restored server's view then plans the successor", async () => {
  scrollY = 0;
  const server = new ListServer(600);
  const s = await storedSync();
  const sync = s.sync as unknown as TestSync;
  const { box, unmount } = await mount(server, sync);
  await act(() => settle(40));
  const first = await s.stored();
  assert.equal(first.cursor, head(1).cursor, "the first view shown is stored");
  await heldReread({ server, sync, box }, "e10");
  await restoreAnnounced(sync);
  // The restored server: its lineage is epoch 2, and the list read again there is held until the rejection is seen.
  server.epoch = 2;
  server.seq = 1;
  const d = delay(server, (q) => !q.page_token);
  await releaseHold(box);
  await until(() => d.held.length === 1, "the list read again");
  const r = await s.stored();
  assert.equal(r.cursor, first.cursor, "the lineage left's head is not stored as the cursor");
  assert.deepEqual(r.lineage, { log_id: L1, epoch: 1 });
  assert.equal(r.retired_lineages, undefined);
  assert.equal(r.successor, undefined);
  assert.equal(r.recovery, undefined);
  assert.equal(sync.known.get()!.epoch, 2, "the newest head known stays the restored server's");
  await d.release();
  await until(() => box.list.data!.head.epoch === 2, "the restored server's view shown");
  await act(() => settle(40));
  const after = await s.stored();
  assert.equal(after.cursor, head(1, L1, 2).cursor, "its head is stored");
  assert.deepEqual(after.lineage, { log_id: L1, epoch: 2 });
  assert.deepEqual(after.retired_lineages, [{ log_id: L1, epoch: 1 }], "the lineage left is retired");
  assert.deepEqual(after.successor?.head, { cursor: head(1, L1, 2).cursor, log_id: L1, epoch: 2 }, "a successor is planned at it");
  assert.equal(after.recovery?.finished, false, "with the recovery of what was acknowledged");
  assert.equal(s.sync.successors, 1);
  // Another load of the tab, on the same profile, at the plan's boundary.
  const again = await s.again();
  assert.equal(await again.accepts(head(2)), false, "the lineage left stays refused");
  const reread = await s.stored();
  assert.equal(reread.successor?.install_id, after.successor?.install_id, "the same plan");
  assert.equal(reread.recovery?.recovery_id, after.recovery?.recovery_id);
  d.restore();
  await unmount();
});

test("arrival, a selection's end: an answer that waited and misses the rows on screen is not shown; the list is read where the screen is", async () => {
  const w = await windowed(2000);
  await heldReread(w, "e900");
  scrollToRow("e770", 0); // among the rows held, outside the waiting answer
  w.server.requests = [];
  await releaseHold(w.box);
  await until(() => w.box.list.data!.head.seq === 3, "the window where the screen is");
  assert.deepEqual(w.server.requests.map((q) => [q.kind, q.anchor]), [["anchored", "e770"]], "read where the screen is");
  near(topOf("e770"), 0);
  await w.unmount();
});

test("arrival, a selection's end: an answer that waited is shown when no row is on screen", async () => {
  const w = await windowed(50_000);
  await heldReread(w, "e900");
  dragBelow(w.box, 50_000, 30_000);
  w.server.requests = [];
  await releaseHold(w.box);
  assert.equal(w.box.list.data!.head.seq, 3, "shown");
  assert.equal(w.box.list.window.offset, 860, "the waiting answer itself");
  await w.unmount();
});

test("arrival, a selection's end: a view that expires while an answer waits ends the selection, and the list is read again", async () => {
  const w = await windowed(2000);
  await heldReread(w);
  w.server.expired.add(w.server.requests.find((q) => q.kind === "anchored" && q.offset === 760)!.view);
  await act(() => w.box.list.loadMore());
  await act(() => settle(40));
  assert.equal(w.box.list.window.lost, 1, "the selection ends");
  await until(() => w.box.list.data!.head.seq === 3, "the list read again");
  await w.unmount();
});

// Schedules only the one arrival rule has: an acceptance that waits while another answer is shown.

test("arrival, re-read: an older answer whose acceptance waits while rows above at a newer head are accepted and shown is refused", async () => {
  scrollY = 0;
  const server = new ListServer(2000);
  const sync = await testSync();
  const { box, unmount } = await mount(server, sync);
  await pageTo(box, 1000);
  atTopOfWindow(box);
  const a = holdAccepts(sync, (x) => x.seq === 2 || x.seq === 3);
  const d = delay(server, isReread);
  try {
    server.change(610, "changed at head 2");
    await act(async () => {
      await sync.learn(head(server.seq));
      await settle();
    });
    server.change(620, "changed at head 3");
    await act(async () => {
      box.list.window.loadPrevious();
      await settle();
    });
    await until(() => a.waiting.some((w) => w.seq === 3), "the rows above (head 3) wait for acceptance first");
    d.held.shift()!();
    await until(() => a.waiting.some((w) => w.seq === 2), "then the re-read (head 2)");
    await a.release(3);
    assert.equal(box.list.data!.head.seq, 3, "the rows above shown");
    await a.release(2);
    assert.equal(box.list.data!.head.seq, 3, "the older re-read is refused at the moment it would be shown");
    assert.equal(titleOf("e620"), "changed at head 3");
  } finally {
    a.restore();
    d.restore();
  }
  await unmount();
});

test("arrival, a selection's end: an answer that waited, whose acceptance waits while a re-read shows a newer head, is refused", async () => {
  const w = await windowed(2000);
  await heldReread(w);
  const a = holdAccepts(w.sync, (x) => x.seq === 3);
  try {
    await act(async () => {
      w.box.list.window.hold(false);
      await settle();
    });
    await until(() => a.waiting.length === 1, "the waiting answer (head 3) waits for acceptance");
    await newHead(w.server, w.sync);
    await until(() => w.box.list.data!.head.seq === 4, "a re-read at head 4 shown meanwhile");
    await a.release(3);
    assert.equal(w.box.list.data!.head.seq, 4, "the older answer that waited is not shown over it");
  } finally {
    a.restore();
  }
  await w.unmount();
});

test("arrival, a selection's end: an answer and a Home that waited for list A, the answer accepted only after list B is shown at the same head, neither replace B nor move it", async () => {
  const w = await windowed(2000, { deps: ["a"] });
  await heldReread(w);
  const e = edges();
  // Home during the selection: answered at the newer head, it waits as the command.
  await act(async () => {
    w.box.list.window.toEdge("top");
    await settle(40);
  });
  assert.ok(!held("e0"), "Home waits");
  let first = true;
  const a = holdAccepts(w.sync, (x) => x.seq === 3 && first && !(first = false));
  try {
    await act(async () => {
      w.box.list.window.hold(false);
      await settle();
    });
    await until(() => a.waiting.length === 1, "A's answer waits for acceptance");
    await w.rerender(["b"]);
    await until(() => held("e0"), "list B's first rows");
    assert.equal(w.box.list.data!.head.seq, 3, "at the same head as A's answer");
    scrollToRow("e50", 0);
    const at = scrollY;
    const went = e.went.length;
    await a.release(3);
    assert.ok(held("e0"), "B's rows stay");
    assert.ok(!held("e800"), "A's window is not shown");
    assert.equal(scrollY, at, "and A's Home does not move B");
    assert.deepEqual(e.went.slice(went), []);
  } finally {
    a.restore();
    e.restore();
  }
  await w.unmount();
});

test("arrival, a selection's end: a selection made again while the answer that waited is being accepted keeps it waiting", async () => {
  const w = await windowed(2000);
  await heldReread(w);
  const a = holdAccepts(w.sync, (x) => x.seq === 3);
  try {
    await act(async () => {
      w.box.list.window.hold(false);
      await settle();
    });
    await until(() => a.waiting.length === 1, "the answer waits for acceptance");
    w.box.list.window.hold(true);
    await a.release(3);
    assert.equal(w.box.list.data!.head.seq, 2, "the new selection holds the list still");
    a.restore();
    await releaseHold(w.box);
    assert.equal(w.box.list.data!.head.seq, 3, "shown when it ends");
  } finally {
    a.restore();
  }
  await w.unmount();
});
