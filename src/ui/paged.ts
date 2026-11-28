// Paging a list view (PROTOCOL §12): the rows held are one contiguous range
// [lo, hi) of one view, at one head. A newer head or a revalidation re-reads
// only the visible window: from the first page while the first visible row is
// near the top, else a window anchored on it (`anchor`, `before`). The new
// rows replace the old at once, and only if they hold the row on screen when
// they arrive (else the window where the screen now is is read); a spacer
// stands for the rows above the window, and the rows on screen stay where
// they were. Rows above load as they scroll into sight, with the documented
// read API only: the window's page before it (a token the server returned),
// else a window anchored on the first row held, and the first page for the
// top. Load more continues below. A list without anchors (the subscriptions)
// re-reads the rows it holds. While a selection is made the list holds still:
// an answer that arrives meanwhile waits until it ends, and actions on the
// selection walk the view it was made on.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { headAtLeast, type EpisodeRow, type Head, type ListPage } from "../api/views.ts";
import { ApiError } from "../api/http.ts";
import { useSync } from "../app/context.ts";
import { countersOf, retryable, useReader } from "../app/useView.ts";
import { Unreachable } from "../api/http.ts";
import { newer, sameLineage } from "../app/heads.ts";

export type PageQuery = {
  page_token?: string;
  limit?: number;
  anchor?: string;
  anchor_index?: number;
  before?: number;
};

/** A re-read at most this many rows; the first page and Load more read a page. */
export const windowRows = 200;
export const pageRows = 100;
/** Rows read ahead of the anchor of a window. */
export const beforeRows = 40;
/**
 * The most rows a list holds: paging on (Load more) lets go of the rows
 * furthest above, and rows read above join only while they fit (else a
 * window around them is read), so the rows held and drawn stay bounded
 * however far the list is scrolled.
 */
export const maxHeldRows = 2 * windowRows;

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/** Origin is where a walk of a whole view starts: its first page's token, or its first page and the token after it. */
type Origin<T> = { token: string } | { rows: T[]; next: string | null };

interface Held<T> {
  of: unknown;
  head: Head;
  view: ListPage<T>["view"];
  total: number;
  lo: number;
  rows: T[];
  next: string | null;
  origin: Origin<T>;
  /** prev is the server's token for the page before an anchored window, while lo is still that window's start. */
  prev: { token: string; at: number } | null;
  /** spacer is the height that stands for the rows above (lo rows of the row height measured when the window was made). */
  spacer: number;
  /** perRow is the height a row not held is reckoned at (measured when the window was made). */
  perRow: number;
  /** windowed: a window read around the screen; the rows below it are reckoned by a spacer too, so the list's whole extent stays reachable. */
  windowed: boolean;
  /** below is the height that stands for the rows below a window (0 when not windowed, or at the end). */
  below: number;
}

/** Win is a window read anew, before it is placed. */
type Win<T> = Omit<Held<T>, "spacer" | "perRow" | "below">;
/** Purpose is why a window is read: the arrival rule's choices that differ by it are listed above `stale`. */
type Purpose = "reread" | "above" | "below" | "edge";
type Arrival = "shown" | "stale" | "unacceptable" | "older" | "held" | "missed";
/**
 * Place is where a window goes when no row is on screen: `at`, the row to put
 * where the screen is (null: none, so a scroll under way goes on; absent: the
 * rows on screen, if any); `perRow`, the spacer's estimate of a row; `edge`,
 * the top or the end the screen then goes to.
 */
interface Place {
  perRow?: number;
  at?: { id: string; top: number } | null;
  edge?: "top" | "end";
}

/** Command is a Home or End: `n` tells it from a later one; `waiting` is set while it waits for a selection to end. */
interface Command {
  n: number;
  of: unknown;
  where: "top" | "end";
  again: boolean;
  waiting: null | { at: number; moved: boolean; off: () => void };
}

/** ListWindow is what EpisodeList needs to show a windowed list: the rows above it, and holding it still. */
export interface ListWindow {
  /** offset is the index of the first row held. */
  offset: number;
  loadPrevious: () => void;
  /** ref is the list element, whose rows carry data-id. */
  ref: (el: HTMLElement | null) => void;
  /** spacer is the element that stands for the rows above. */
  spacer: (el: HTMLElement | null) => void;
  /** spacerHeight is its height in pixels; it changes only when the rows held do (the rows on screen are then kept in place). */
  spacerHeight: number;
  /** below is the height that stands for the rows below a window (0: none; Load more continues the list). */
  below: number;
  /** spacerBelow is the element that stands for the rows below. */
  spacerBelow: (el: HTMLElement | null) => void;
  /** loadBelow reads the rows the screen shows in the spacer below: the next page near the window, else the window at the screen's index. */
  loadBelow: () => void;
  /**
   * toEdge goes to the top or the end of a windowed list (Home, End) with one
   * read of the rows there, then scrolls to them; false when the rows there
   * are held already (the browser's own Home or End does it).
   */
  toEdge: (where: "top" | "end") => boolean;
  /** hold keeps the list still (a selection is being made); releasing it shows what arrived meanwhile, or reads once if due. */
  hold: (on: boolean) => void;
  /** lost counts the views that expired while shown: a selection made on one ends. */
  lost: number;
}

/** BulkExpired: a walk of the whole list met an expired view; nothing was done, and the list reloads. */
export class BulkExpired extends ApiError {}

/** rowsOf are the list element's rows. */
function rowsOf(el: HTMLElement | null): HTMLElement[] {
  if (!el) return [];
  return [...el.children].filter((c): c is HTMLElement => (c as HTMLElement).dataset?.id !== undefined);
}

/** firstVisible is the index (among the rows) of the first row whose bottom is below the top of the viewport. */
function firstVisible(rows: HTMLElement[]): number {
  let a = 0;
  let b = rows.length;
  while (a < b) {
    const m = (a + b) >> 1;
    if (rows[m]!.getBoundingClientRect().bottom > 0) b = m;
    else a = m + 1;
  }
  return a;
}

/** onScreen is the index of the first row on screen, or -1 when none is (the screen shows the spacer, or what is above the list). */
function onScreen(rows: HTMLElement[]): number {
  const k = firstVisible(rows);
  return k < rows.length && rows[k]!.getBoundingClientRect().top < window.innerHeight ? k : -1;
}

/** scrollSettled resolves once the page has not scrolled for `quiet` ms. */
function scrollSettled(signal: AbortSignal, quiet = 300): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer = setTimeout(done, quiet);
    const moved = () => {
      clearTimeout(timer);
      timer = setTimeout(done, quiet);
    };
    const stop = () => {
      clearTimeout(timer);
      window.removeEventListener("scroll", moved);
      reject(new DOMException("The read was stopped.", "AbortError"));
    };
    function done() {
      window.removeEventListener("scroll", moved);
      signal.removeEventListener("abort", stop);
      resolve();
    }
    window.addEventListener("scroll", moved, { passive: true });
    signal.addEventListener("abort", stop, { once: true });
  });
}

/** screenIds are the ids of the rows on screen now, top to bottom (measured, not remembered). */
function screenIds(el: HTMLElement | null): string[] {
  const rows = rowsOf(el);
  const out: string[] = [];
  for (let k = onScreen(rows); k >= 0 && k < rows.length && rows[k]!.getBoundingClientRect().top < window.innerHeight; k++) out.push(rows[k]!.dataset.id!);
  return out;
}

/**
 * usePaged loads a list view's pages at one head, re-reading its visible
 * window once per newer head. Pages belong to the view they continue: an
 * answer for a replaced view or query is dropped, and each token is asked once.
 */
export function usePaged<T>(
  load: (q: PageQuery, signal: AbortSignal) => Promise<ListPage<T>>,
  deps: unknown[],
  opts: { idOf?: (x: T) => string; anchored?: boolean } = {},
) {
  const sync = useSync();
  const idOf = opts.idOf ?? ((x: T) => (x as unknown as EpisodeRow).episode_id);
  const anchored = opts.anchored ?? true;
  // A new query starts over: nothing of the old one shows.
  const key = useRef<{ deps: unknown[] }>({ deps });
  if (deps.length !== key.current.deps.length || deps.some((d, i) => !Object.is(d, key.current.deps[i]))) key.current = { deps };
  const of = key.current;
  const [state, setState] = useState<{ held: Held<T> | undefined; error: string | undefined; refreshing: boolean; of: unknown }>({
    held: undefined,
    error: undefined,
    refreshing: false,
    of: undefined,
  });
  const [lost, setLost] = useState(0);
  const mine = state.of === of ? state : { held: undefined, error: undefined, refreshing: false, of };
  const current = mine.held;
  const live = useRef<Held<T> | undefined>(current);
  live.current = current;
  const list = useRef<HTMLElement | null>(null);
  const spacer = useRef<HTMLElement | null>(null);
  const spacerBelow = useRef<HTMLElement | null>(null);
  const rowHeight = useRef(72);
  const holding = useRef(false);
  /** pending is a newer window that arrived while the list was held: shown when the hold ends. */
  const pending = useRef<Held<T> | null>(null);
  /** selOrigin is the view a selection was made on: actions on it walk that view. */
  const selOrigin = useRef<Origin<T> | null>(null);
  /** keep: the rows to keep in place on screen after the next swap, with their viewport tops. */
  const keep = useRef<{ id: string; top: number }[] | null>(null);
  const asking = useRef(new Set<string>());
  const prevBusy = useRef(false);
  const prevAgain = useRef(false);

  /** extent: the list's height (spacers included) before a swap, kept after it by the spacer below. */
  const extent = useRef<number | null>(null);
  /** blockHeight is the list's height on the page, from the top of the spacer above to the bottom of the one below. */
  const blockHeight = () => {
    const top = (spacer.current?.isConnected ? spacer.current : list.current)?.getBoundingClientRect().top;
    const bottom = (spacerBelow.current?.isConnected ? spacerBelow.current : list.current)?.getBoundingClientRect().bottom;
    return top === undefined || bottom === undefined ? null : bottom - top;
  };
  const remember = () => {
    const rows = rowsOf(list.current);
    const k = onScreen(rows);
    keep.current = k < 0 ? null : rows.slice(k, k + 5).map((r) => ({ id: r.dataset.id!, top: r.getBoundingClientRect().top }));
  };
  /**
   * misses tells whether an answer misses the screen: rows are on screen
   * now, none of them is in it (keeping them in place takes the first it
   * finds), and they are not the rows on screen when it was asked for
   * (`before`; null: not known, counted as moved). Rows on screen that are
   * all gone from the answer, the screen unmoved, were removed from the
   * list: nothing is kept by refusing it. None on screen: nothing to keep.
   */
  const misses = (rows: T[], before: readonly string[] | null) => {
    const now = screenIds(list.current);
    if (!now.length) return false;
    const ids = new Set(rows.map(idOf));
    if (now.some((id) => ids.has(id))) return false;
    return before === null || now.length !== before.length || now.some((id, i) => id !== before[i]);
  };
  /** measure is the rows' height, measured on the rows shown. */
  const measure = () => {
    const rows = rowsOf(list.current);
    const height = rows.length && list.current ? list.current.getBoundingClientRect().height / rows.length : 0;
    if (height > 0) rowHeight.current = height;
    return rowHeight.current;
  };
  /**
   * swap shows other rows, keeping the rows on screen where they are
   * (`perRow`: the spacer's estimate of a row, else the rows measured;
   * `place`: the row to put where the screen is instead, or null for none).
   */
  const swap = (h: Omit<Held<T>, "spacer" | "perRow" | "below">, perRow?: number, place?: { id: string; top: number } | null) => {
    remember();
    if (place !== undefined) keep.current = place ? [place] : null;
    const row = perRow ?? measure();
    const old = live.current;
    // The list's whole height stays as it was when the rows change (same list, same length): a scroll under way is not cut short.
    extent.current = old && old.windowed && h.windowed && old.total === h.total ? blockHeight() : null;
    const n = { ...h, spacer: Math.round(h.lo * row), perRow: row, below: h.windowed && h.next ? Math.round(Math.max(0, h.total - h.lo - h.rows.length) * row) : 0 };
    live.current = n;
    setState({ held: n, error: undefined, refreshing: false, of: h.of });
  };
  /** show shows a window read anew (a view at its head), put as `place` says: the tab learns the head and its counters. */
  const show = (n: Win<T>, place?: Place) => {
    if (place?.edge) edge.current = place.edge;
    swap(n, place?.perRow, place?.at);
    reader.current?.saw(n.head);
    sync.applied(n.head, countersOf({ view: n.view }));
  };
  /** later keeps a newer window for when the hold ends. */
  const later = (n: Win<T>) => {
    if (!pending.current || headAtLeast(n.head, pending.current.head)) pending.current = { ...n, spacer: 0, perRow: rowHeight.current, below: 0 };
  };
  const sameHead = (a: Head, b: Head) => sameLineage(a, b) && a.seq === b.seq;

  /**
   * The arrival rule, once for every read that brings a window (PROTOCOL
   * §12: an answer is shown only at or after the head shown, and of the
   * lineage the tab follows). What differs by why the window was read:
   *
   * - a re-read (a newer head, a revalidation; the hold's release brings
   *   what waited as one) is stale only for another query, since it places
   *   its rows by what is on screen when it arrives and its head must be
   *   shown; it waits while a selection holds the list; one that misses the
   *   screen is read again where the screen is;
   * - rows above and below are stale once another window is shown (where
   *   they go was reckoned on it); one that misses the screen is dropped,
   *   as the person left that spacer (it asks again when it is on screen);
   * - Home and End belong to the command they carry out (`command`): stale
   *   once a later Home or End supersedes it, not when another window is
   *   shown (they go to the edge, wherever the list was); one that comes
   *   back older or of a lineage left is read once more; they are not tried
   *   against the screen, as the person asked to go there.
   */
  const stale = (purpose: Purpose, h: Held<T> | undefined, n: Win<T>, cmd?: number) =>
    n.of !== key.current || (purpose === "edge" ? command.current?.n !== cmd : purpose !== "reread" && live.current !== h);
  /** arrive checks the answer's lineage (the one wait), then decides at once. */
  const arrive = async (purpose: Purpose, h: Held<T> | undefined, n: Win<T>, before: readonly string[] | null, blank: () => Place, signal = new AbortController().signal, cmd?: number): Promise<Arrival> => {
    if (stale(purpose, h, n, cmd)) return "stale";
    if (!(await sync.accepts(n.head)) || signal.aborted) return "unacceptable";
    return decide(purpose, h, n, before, blank, cmd);
  };
  /**
   * decide shows an answer, or says why not, in one step: nothing else is
   * shown between the head it compares with and the swap, so an older answer
   * never replaces a newer one shown while it waited to be accepted. Rows on
   * screen stay where they are; `blank` places the window when none is.
   */
  const decide = (purpose: Purpose, h: Held<T> | undefined, n: Win<T>, before: readonly string[] | null, blank: () => Place, cmd?: number): Arrival => {
    if (stale(purpose, h, n, cmd)) return "stale";
    const shown = live.current;
    if (!headAtLeast(n.head, shown?.head)) return "older";
    if (holding.current && (purpose === "reread" || !shown || !sameHead(n.head, shown.head))) {
      // A window waits for the selection to end; Home or End waits as the command.
      if (purpose === "edge") wait(command.current!);
      else later(n);
      return "held";
    }
    if (purpose !== "edge" && h && misses(n.rows, before)) return "missed";
    if (purpose === "edge") command.current = null;
    show(n, purpose !== "edge" && screenIds(list.current).length ? undefined : blank());
    return "shown";
  };

  /** windowOf is a window from a first request's answer (and the pages that followed it). */
  const windowOf = (page: ListPage<T>, items: T[], next: string | null, limit: number, windowed = anchored): Omit<Held<T>, "spacer" | "perRow" | "below"> => {
    const lo = page.offset ?? 0;
    return {
      windowed,
      of,
      head: page.head,
      view: page.view,
      total: page.total,
      lo,
      rows: items,
      next,
      origin: page.start_page_token ? { token: page.start_page_token } : { rows: page.items, next: page.next_page_token },
      prev: page.prev_page_token ? { token: page.prev_page_token, at: Math.max(0, lo - limit) } : null,
    };
  };

  /** plan is a re-read's request: the first page near the top, else a window around the first visible row. */
  const plan = (h: Held<T> | undefined): PageQuery => {
    if (!h) return { limit: pageRows };
    const hi = h.lo + h.rows.length;
    if (!anchored) return { limit: clamp(hi, pageRows, 500) };
    const rows = rowsOf(list.current);
    const k = rows.length ? Math.min(firstVisible(rows), rows.length - 1) : 0;
    const i = h.lo + k;
    const row = h.rows[k];
    if (i > pageRows && row) return { anchor: idOf(row), anchor_index: i, before: beforeRows, limit: windowRows };
    // Near the top: the first rows, with rows enough below the screen that nothing pages by itself.
    return { limit: clamp(Math.max(hi, i + 60), pageRows, windowRows) };
  };

  const reader = useReader(
    async (signal) => {
      const first = live.current?.of === of ? live.current : undefined;
      if (first) setState((s) => (s.of === of ? { ...s, refreshing: true } : s));
      try {
        // The screen may move while a window is read: a window that misses
        // the screen is never shown, and is read again where the screen now
        // is; after two such reads, once scrolling has settled.
        for (let attempt = 0; ; attempt++) {
          if (attempt >= 2) await scrollSettled(signal);
          const h = live.current?.of === of ? live.current : undefined;
          const q = plan(h);
          const before = screenIds(list.current);
          const page = await load(q, signal);
          const items = [...page.items];
          let next = page.next_page_token;
          // A list without anchors keeps the rows it holds: their pages follow, at the same head.
          const want = h && !anchored ? h.lo + h.rows.length : 0;
          while (next && items.length < want) {
            const more = await load({ page_token: next, limit: clamp(want - items.length, 1, 500) }, signal);
            items.push(...more.items);
            next = more.next_page_token;
          }
          const r = await arrive("reread", h, windowOf(page, items, next, q.limit ?? pageRows, anchored && !!h), before, () => ({}), signal);
          if (r === "missed") continue;
          return r === "shown" || r === "held" ? page.head : null;
        }
      } catch (e) {
        if (!signal.aborted) setState((s) => (s.of === of ? { ...s, refreshing: false } : s));
        throw e;
      }
    },
    (e) => {
      if (e instanceof Unreachable) sync.connection.set("unreachable");
      else if (!(e instanceof DOMException && e.name === "AbortError")) {
        const message = e instanceof ApiError ? e.message : String(e);
        setState((s) => (s.of === of ? { ...s, error: message, refreshing: false } : { held: undefined, error: message, refreshing: false, of }));
      }
      return retryable(e);
    },
    [of],
    { held: () => holding.current },
  );

  // After a swap: the rows kept stay where they were on screen. The spacer is
  // an estimate: what the rows above measured corrects it, rather than the
  // page's scroll position (which would stop a scroll under way, as Home's in
  // Safari); only what the spacer cannot take scrolls.
  useLayoutEffect(() => {
    const rows = rowsOf(list.current);
    const k = keep.current;
    keep.current = null;
    for (const { id, top } of k ?? []) {
      const el = rows.find((r) => r.dataset.id === id);
      if (!el) continue;
      let delta = el.getBoundingClientRect().top - top;
      const h = live.current;
      if (delta && h && h.spacer > 0 && spacer.current?.isConnected) {
        const height = Math.max(0, Math.round(h.spacer - delta));
        delta -= h.spacer - height;
        h.spacer = height; // the window's estimate, corrected (the next render shows the same)
        spacer.current.style.height = `${height}px`;
      }
      if (Math.abs(delta) >= 1) window.scrollBy(0, delta);
      break;
    }
    const to = edge.current;
    edge.current = null;
    if (to) {
      // Home or End: the rows there are shown; the screen goes to them at once.
      extent.current = null;
      window.scrollTo(0, to === "top" ? 0 : document.documentElement.scrollHeight);
    }
    // The spacer below takes up what the new rows changed in the list's height.
    const was = extent.current;
    extent.current = null;
    const h = live.current;
    if (was !== null && h && h.below > 0 && spacerBelow.current?.isConnected && list.current) {
      const top = (h.spacer > 0 && spacer.current?.isConnected ? spacer.current : list.current).getBoundingClientRect().top;
      const height = Math.round(was - (list.current.getBoundingClientRect().bottom - top));
      if (height > 0) {
        h.below = height;
        spacerBelow.current.style.height = `${height}px`;
      }
    }
    fill();
  }, [current]);

  /** expired: the view shown expired; a selection made on it ends, and it is read again around what is on screen. */
  const expired = (h: Held<T>) => {
    if (live.current !== h) return;
    holding.current = false;
    stopRenewal();
    pending.current = null;
    dropCommand();
    selOrigin.current = null;
    setLost((n) => n + 1);
    reader.current?.revalidate();
  };

  /**
   * readOf reads for the window `h` shows (a page of its view, or a new
   * window for it): a view_expired ends a selection made on the view shown
   * and reads it again around the screen (`expired`; an obsolete view's
   * changes nothing), and answers null.
   */
  const readOf = async (h: Held<T>, q: PageQuery): Promise<ListPage<T> | null> => {
    try {
      return await load(q, new AbortController().signal);
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "view_expired")) throw e;
      expired(h);
      return null;
    }
  };

  const loadMore = async () => {
    const h = live.current;
    const token = h?.next;
    if (!h || !token || asking.current.has(token)) return;
    asking.current.add(token);
    try {
      // A page that fails otherwise is asked for again when Load more is.
      const page = await readOf(h, { page_token: token, limit: pageRows }).catch(() => null);
      if (!page || live.current !== h) return; // the view was replaced meanwhile: its pages are obsolete
      let n = { ...h, rows: [...h.rows, ...page.items], next: page.next_page_token, below: page.next_page_token ? Math.max(0, Math.round(h.below - page.items.length * h.perRow)) : 0 };
      const drop = n.rows.length - maxHeldRows;
      if (drop > 0) {
        // The rows furthest above go; the spacer takes their height (as drawn), and the rows on screen stay in place.
        const shown = rowsOf(list.current);
        const height = shown.length > drop ? shown[drop]!.getBoundingClientRect().top - shown[0]!.getBoundingClientRect().top : drop * h.perRow;
        remember();
        n = { ...n, lo: h.lo + drop, rows: n.rows.slice(drop), spacer: Math.round(h.spacer + height), prev: null };
      }
      live.current = n;
      setState((s) => (s.held === h ? { ...s, held: n } : s));
    } finally {
      asking.current.delete(token);
    }
  };

  /**
   * ofSelection reads rows [from, from + limit) of the view a selection holds, as
   * Select all reads it: walking it from its start by the tokens it gave, so
   * rows let go of above (Load more) come back at the selection's head. The
   * window it makes continues by the token after its last row. null: the
   * view expired, or the window, the selection or the query changed meanwhile.
   */
  const ofSelection = async (h: Held<T>, from: number, limit: number): Promise<Win<T> | null> => {
    const origin = selOrigin.current ?? h.origin;
    const rows: T[] = [];
    let at = 0; // the index the token reads from
    let token: string | null;
    if ("rows" in origin) {
      rows.push(...origin.rows.slice(from));
      at = origin.rows.length;
      token = origin.next;
    } else token = origin.token;
    const end = Math.max(from + limit, at);
    while (token && at < end) {
      // The window, the selection or the query changed: the rest of the walk is not needed.
      if (live.current !== h || !holding.current || of !== key.current) return null;
      // Pages end where the rows wanted start, and where they end: the token after them is the window's.
      const page = await readOf(h, { page_token: token, limit: Math.min(500, (at < from ? from : end) - at) });
      if (!page) return null;
      if (at >= from) rows.push(...page.items);
      at += page.items.length;
      token = page.next_page_token;
      if (!page.items.length) break;
    }
    return { ...h, lo: from, rows, next: token, prev: null };
  };

  /**
   * previousOnce reads rows above the window. Near it: the server's page
   * before the window (same view), else a window anchored on the first row
   * held with rows before it. Far above it (a jump): one window where the
   * screen is, the first page near the top, else the window at the screen's
   * index (`anchor_index` without an anchor, PROTOCOL §12), shown at the
   * place the spacer gave it. While a selection holds the list, those rows
   * are read from the selection's view.
   */
  const previousOnce = async (): Promise<void> => {
    const h = live.current;
    if (!h || h.lo === 0 || !h.rows.length) return;
    const sp = spacer.current?.getBoundingClientRect();
    // The index the top of the screen is at, by the spacer's rows.
    const at = sp && h.spacer > 0 ? clamp(Math.floor((-sp.top / h.spacer) * h.lo), 0, h.lo) : h.lo;
    const far = h.lo - at > windowRows;
    const top = far && at <= windowRows; // the screen is at the top: the first page
    if (!far && h.prev && h.prev.at < h.lo && h.lo - h.prev.at + h.rows.length <= maxHeldRows) {
      // The same view, by the token the server gave: the rows on screen stay.
      const limit = h.lo - h.prev.at;
      const page = await readOf(h, { page_token: h.prev.token, limit });
      if (!page || live.current !== h) return;
      swap({ ...h, lo: h.prev.at, rows: [...page.items.slice(0, limit), ...h.rows], prev: null });
      return;
    }
    let q: PageQuery;
    if (top) q = { limit: windowRows };
    else if (far) q = { anchor_index: at, before: beforeRows, limit: windowRows };
    else {
      const before = Math.min(h.lo, pageRows);
      q = { anchor: idOf(h.rows[0]!), anchor_index: h.lo, before, limit: before + Math.min(h.rows.length, pageRows) };
    }
    const before = screenIds(list.current);
    const n = await readWindow("above", h, q);
    if (!n) return;
    await arrive("above", h, n, before, () => {
      // Heading for the top (Home): the first rows, with no correction that would stop a scroll under way.
      if (top) return { at: null };
      if (!far || !sp) return {};
      // A jump lands where the screen is: the row at the screen's index takes the place the spacer gave it.
      const perRow = h.spacer / h.lo;
      const row = n.rows[at - n.lo];
      const now = spacer.current?.getBoundingClientRect() ?? sp;
      return { perRow, ...(row ? { at: { id: idOf(row), top: now.top + at * perRow } } : {}) };
    });
  };

  /**
   * readWindow reads the window `q` names, for a navigation from the window
   * `h`: the server's window at its head, in one read. While a selection
   * holds the list, that is the selection's view as long as no newer head is
   * known (the server keeps one view per head and query); rows above at a
   * newer head (known, or found in the answer) are read from the selection's
   * view instead (`ofSelection`), while rows below and Home and End wait for
   * the selection to end (`decide`). null: the view expired.
   */
  const readWindow = async (purpose: "above" | "below" | "edge", h: Held<T>, q: PageQuery): Promise<Win<T> | null> => {
    const read = async () => {
      const page = await readOf(h, q);
      return page && windowOf(page, page.items, page.next_page_token, q.limit ?? pageRows, purpose === "above" ? anchored : true);
    };
    if (purpose !== "above" || !holding.current) return read();
    const known = sync.known.get();
    if (!known || !newer(known, h.head)) {
      const n = await read();
      if (!n || !holding.current || sameHead(n.head, h.head)) return n;
    }
    return ofSelection(h, Math.max(0, (q.anchor_index ?? 0) - (q.before ?? 0)), q.limit ?? windowRows);
  };

  /**
   * belowOnce reads the rows the screen shows in the spacer below a window:
   * near the window, the next page of its view; far below it (a jump, End),
   * the window at the screen's index in one read, put where the spacer had it.
   */
  const belowOnce = async (): Promise<void> => {
    const h = live.current;
    if (!h || !h.windowed || !h.next) return;
    const hi = h.lo + h.rows.length;
    const sp = spacerBelow.current?.getBoundingClientRect();
    if (!sp || sp.height <= 0 || sp.bottom <= 0 || sp.top >= window.innerHeight) return;
    // The index the top of the screen is at, by the spacer's rows.
    const at = clamp(hi + Math.floor(Math.max(0, -sp.top) / h.perRow), hi, h.total - 1);
    if (at - hi <= windowRows) {
      await loadMore();
      return;
    }
    // Near the end (End), the window reaches it: nothing is left to page in.
    const q: PageQuery = { anchor_index: at, before: clamp(at - (h.total - windowRows), beforeRows, windowRows), limit: windowRows };
    const before = screenIds(list.current);
    const n = await readWindow("below", h, q);
    if (!n) return;
    await arrive("below", h, n, before, () => {
      // The row at the screen's index takes the place the spacer below gave it.
      const row = n.rows[at - n.lo];
      const now = spacerBelow.current?.getBoundingClientRect() ?? sp;
      return { perRow: h.perRow, at: row ? { id: idOf(row), top: now.top + (at - hi) * h.perRow } : null };
    });
  };

  const belowBusy = useRef(false);
  const belowAgain = useRef(false);
  /** loadBelow reads rows below, one read at a time; a call meanwhile looks at the screen again once it is done. */
  const loadBelow = async () => {
    if (belowBusy.current) {
      belowAgain.current = true;
      return;
    }
    belowBusy.current = true;
    try {
      await belowOnce();
    } finally {
      belowBusy.current = false;
      if (belowAgain.current) {
        belowAgain.current = false;
        if (typeof requestAnimationFrame === "undefined") void loadBelow();
        else requestAnimationFrame(() => void loadBelow());
      }
    }
  };

  /** edge: after the next swap, scroll to the top or the end (Home, End). */
  const edge = useRef<"top" | "end" | null>(null);
  /**
   * command is the Home or End being carried out: a later one supersedes it.
   * At a newer head while a selection holds the list it waits (`wait`): when
   * the selection ends it is carried out, unless the screen moved meanwhile.
   */
  const command = useRef<Command | null>(null);
  const commands = useRef(0);
  /**
   * wait keeps a command for the selection's end, with where the page was
   * scrolled then; any scroll meanwhile marks it moved. Rows on screen cannot
   * say so: on a spacer there are none, whether or not the person scrolled.
   */
  const wait = (c: Command) => {
    if (c.waiting) return;
    const w = { at: window.scrollY, moved: false, off: () => window.removeEventListener("scroll", moved) };
    const moved = () => void (w.moved = true);
    window.addEventListener("scroll", moved, { passive: true });
    c.waiting = w;
  };
  /** dropCommand lets go of the command, and of its watch on the scroll. */
  const dropCommand = () => {
    command.current?.waiting?.off();
    command.current = null;
  };
  const toEdge = (where: "top" | "end"): boolean => {
    const h = live.current;
    if (!h) return false;
    // A later Home or End supersedes one under way, also one the browser carries out itself.
    dropCommand();
    if (!h.windowed || (where === "top" ? h.lo === 0 : !h.next)) return false;
    const c: Command = { n: ++commands.current, of, where, again: false, waiting: null };
    command.current = c;
    void carryOut(c);
    return true;
  };
  /** carryOut reads the rows at the command's edge and goes there; an answer older than the rows shown meanwhile (a refresh) is read once more. */
  const carryOut = async (c: Command): Promise<void> => {
    const h = live.current;
    if (command.current !== c) return;
    // A command of a list since replaced (another query) never moves this one: it is let go of.
    if (c.of !== key.current || !h) {
      dropCommand();
      return;
    }
    if (c.where === "top" ? h.lo === 0 : !h.next) {
      // The rows there are held by now: the screen goes to them.
      command.current = null;
      window.scrollTo(0, c.where === "top" ? 0 : document.documentElement.scrollHeight);
      return;
    }
    const q: PageQuery = c.where === "top" ? { limit: windowRows } : { anchor_index: h.total - 1, before: windowRows - 1, limit: windowRows };
    const n = await readWindow("edge", h, q);
    if (!n) return;
    const r = await arrive("edge", h, n, null, () => ({ at: null, edge: c.where }), undefined, c.n);
    if ((r === "older" || r === "unacceptable") && command.current === c && !c.again) {
      c.again = true;
      await carryOut(c);
    }
  };

  /**
   * loadPrevious reads rows above, one read at a time: a call while one is
   * under way (scrolling on) looks at the screen again once it is done.
   */
  const loadPrevious = async () => {
    if (prevBusy.current) {
      prevAgain.current = true;
      return;
    }
    prevBusy.current = true;
    try {
      await previousOnce();
    } finally {
      prevBusy.current = false;
      // Rows read are looked at again once shown (after the swap); a call
      // that came meanwhile, once the screen has settled.
      if (prevAgain.current) {
        prevAgain.current = false;
        if (typeof requestAnimationFrame === "undefined") fill();
        else requestAnimationFrame(fill);
      }
    }
  };

  /** fill loads the rows a spacer on screen stands for, above or below (one dropped as stale asks again here). */
  const fill = () => {
    const onScreen = (r: DOMRect | undefined) => !!r && r.bottom > 0 && r.top < window.innerHeight && r.height > 0;
    if (onScreen(spacer.current?.getBoundingClientRect())) void loadPrevious();
    if (onScreen(spacerBelow.current?.getBoundingClientRect())) void loadBelow();
  };

  /**
   * all reads every row of the view shown (while a selection is made, of the
   * view it was made on), in list order, for actions on the whole list; an
   * expired view aborts it (nothing is done).
   */
  const all = async (): Promise<T[]> => {
    const h = live.current;
    if (!h) return [];
    const origin = (holding.current && selOrigin.current) || h.origin;
    const out = "rows" in origin ? [...origin.rows] : [];
    let token: string | null = "rows" in origin ? origin.next : origin.token;
    try {
      while (token) {
        const page = await load({ page_token: token, limit: 500 }, new AbortController().signal);
        out.push(...page.items);
        token = page.next_page_token;
      }
    } catch (e) {
      if (e instanceof ApiError && e.code === "view_expired") {
        expired(h);
        throw new BulkExpired(e.status, e.code, e.message);
      }
      throw e;
    }
    return out;
  };

  /**
   * renew keeps the view a selection is made on readable while the selection
   * lasts: the server leases a view from its last read (PROTOCOL §12), so it
   * is read (one row, the answer unused) about once a minute.
   */
  const renewal = useRef<ReturnType<typeof setInterval> | null>(null);
  const stopRenewal = () => {
    if (renewal.current !== null) clearInterval(renewal.current);
    renewal.current = null;
  };
  const renew = () => {
    const origin = selOrigin.current;
    const token = origin ? ("token" in origin ? origin.token : origin.next) : null;
    if (token) void load({ page_token: token, limit: 1 }, new AbortController().signal).catch(() => {});
  };
  useLayoutEffect(
    () => () => {
      stopRenewal();
      dropCommand();
    },
    [],
  );

  const hold = (on: boolean) => {
    if (holding.current === on) return;
    holding.current = on;
    stopRenewal();
    if (on) {
      selOrigin.current = live.current?.origin ?? null;
      renewal.current = setInterval(renew, 60_000);
      return;
    }
    selOrigin.current = null;
    const p = pending.current;
    pending.current = null;
    // A Home or End that waited is carried out unless the screen moved since
    // (a scroll, or a scroll position whose event has not run yet), checked
    // now, before anything waits.
    const c = command.current?.waiting ? command.current : null;
    if (c) {
      const w = c.waiting!;
      w.off();
      c.waiting = null;
      if (w.moved || Math.abs(window.scrollY - w.at) >= 1 || c.of !== key.current) dropCommand();
    }
    // What arrived meanwhile comes as a re-read: shown if it still holds the
    // rows on screen (the screen it was asked for is not known: any move
    // counts), else the window where the screen is is read. The view looks
    // for a read due only after it, as a read begun before it is shown would
    // be planned on the window it replaces.
    void (async () => {
      try {
        if (p && (await arrive("reread", live.current, p, null, () => ({}))) === "missed") reader.current?.revalidate();
        if (c && command.current === c) await carryOut(c);
      } finally {
        reader.current?.visible();
      }
    })();
  };

  const win: ListWindow = {
    offset: current?.lo ?? 0,
    loadPrevious: () => void loadPrevious(),
    ref: (el) => (list.current = el),
    spacer: (el) => {
      spacer.current = el;
    },
    spacerHeight: current?.spacer ?? 0,
    below: current?.below ?? 0,
    spacerBelow: (el) => {
      spacerBelow.current = el;
    },
    loadBelow: () => void loadBelow(),
    toEdge,
    hold,
    lost,
  };
  return {
    data: current ? { head: current.head, view: current.view, total: current.total, items: current.rows, next_page_token: current.next } : undefined,
    error: mine.error,
    loading: !current && !mine.error,
    refreshing: mine.refreshing,
    reload: () => reader.current?.revalidate(),
    items: current?.rows,
    total: current?.total ?? 0,
    hasMore: !!current?.next,
    hasBefore: (current?.lo ?? 0) > 0,
    loadMore,
    all,
    window: win,
  };
}
