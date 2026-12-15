// The library export (PROTOCOL §11.7, §15.6): Settings' Database export and
// OPML export. First the barrier: every change this browser profile made
// before the press reaches the server and is acknowledged, so the file holds
// it. Then the server builds the file as a job, which this tab polls, and the
// browser downloads the finished file itself (an <a download> on its address),
// so the file never sits in the page's memory.
import { ApiError, currentAccount, currentGeneration, probe, request, Unreachable } from "../api/http.ts";
import { installation, type AckState } from "../journal/journal.ts";
import { t, w } from "../i18n.ts";
import { sleep } from "../util/clock.ts";
import { nextBackoff } from "../util/backoff.ts";
import type { Sync } from "./sync.ts";

export type ExportKind = "android_db" | "opml";

/** ExportStatus is an export job as the server answers it (PROTOCOL §11.7). */
export interface ExportStatus {
  export_id: string;
  kind: ExportKind;
  utc_offset_minutes: number;
  status: "building" | "ready" | "failed";
  reason?: string;
  message?: string;
  size?: number;
  file_name: string;
  created_at: number;
  expires_at?: number;
}

/** ExportFailed is an export that ended in Android's "Export error" dialog, with its message. */
export class ExportFailed extends Error {}

/**
 * quietMs is how long the barrier waits without progress (an acknowledged
 * slot, or a framed part stored) before it fails, besides the deadline of
 * this tab's push request in flight at that moment.
 */
export const quietMs = 120_000;

/** pollMs is how often a building export's status is read. */
export const pollMs = 1_000;

/** unansweredMs is how long the export's own requests may go unanswered (the server unreachable) before it fails. */
export const unansweredMs = 120_000;

export interface ExportDeps {
  sync: Sync;
  /** flush is the player's flush before a cut: this tab's playing session saved, every unexported save of the account journaled. */
  flush: () => Promise<unknown>;
  /** download has the browser save the file at url as name. */
  download: (url: string, name: string) => void;
  /** offset is the browser's UTC offset now, in minutes east of UTC. */
  offset?: () => number;
}

/** Identity is the account and sign-in the export began under: either changing ends it without a word. */
interface Identity {
  account: string | undefined;
  generation: number;
}

const identity = (): Identity => ({ account: currentAccount(), generation: currentGeneration() });

function ensure(signal: AbortSignal, id: Identity): void {
  if (signal.aborted) throw signal.reason;
  if (currentAccount() !== id.account || currentGeneration() !== id.generation) throw new DOMException("The account changed.", "AbortError");
}

/** aborted tells whether an export ended because its dialog closed or the account or sign-in changed: nothing is shown. */
export function aborted(e: unknown): boolean {
  return e instanceof DOMException && e.name === "AbortError";
}

export const browserOffset = () => -new Date().getTimezoneOffset();

/** fileURL is the address of an export's file. */
export const fileURL = (id: string) => `/v1/export/${encodeURIComponent(id)}/file`;

/** browserDownload has the browser download url as name, streaming it to disk. */
export function browserDownload(url: string, name: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.hidden = true;
  document.body.append(a);
  a.click();
  a.remove();
}

/**
 * runExport exports the account's library as kind: the barrier, then the
 * job, then the download. It resolves once the browser was given the file;
 * it rejects with ExportFailed for the Export error dialog, or with an
 * AbortError when the signal aborts or the account or sign-in changes.
 */
export async function runExport(kind: ExportKind, d: ExportDeps, signal: AbortSignal): Promise<ExportStatus> {
  const id = identity();
  await barrier(d, signal, id);
  let st = await start(kind, (d.offset ?? browserOffset)(), d, signal, id);
  const clock = d.sync.clock;
  while (st.status === "building") {
    await sleep(clock, pollMs, signal);
    st = await answered(d, signal, id, () => status(st.export_id, signal));
  }
  if (st.status === "failed") throw new ExportFailed(st.message ?? t("export_error_label"));
  await answered(d, signal, id, () => available(st, signal));
  ensure(signal, id);
  d.download(fileURL(st.export_id), st.file_name);
  return st;
}

/**
 * start asks for the export. Another export of the account building
 * (`409 export_busy`) is waited for, by its status, never downloaded, and the
 * export is asked for again: the barrier still holds, since acknowledgements
 * are permanent.
 */
async function start(kind: ExportKind, offset: number, d: ExportDeps, signal: AbortSignal, id: Identity): Promise<ExportStatus> {
  const clock = d.sync.clock;
  for (;;) {
    try {
      return await answered(d, signal, id, async () => (await request<{ export: ExportStatus }>("POST", "/v1/export", { kind, utc_offset_minutes: offset }, signal)).export);
    } catch (e) {
      if (e instanceof ApiError && e.code === "export_busy") {
        const other = e.body.export as ExportStatus | undefined;
        if (other?.export_id) await waitFor(other.export_id, (e.retryAfter ?? 2) * 1000, d, signal, id);
        else await sleep(clock, (e.retryAfter ?? 2) * 1000, signal);
        continue;
      }
      throw e;
    }
  }
}

/** waitFor waits until another export of the account is no longer building (or gone). */
async function waitFor(exportId: string, every: number, d: ExportDeps, signal: AbortSignal, id: Identity): Promise<void> {
  for (;;) {
    await sleep(d.sync.clock, every, signal);
    try {
      if ((await answered(d, signal, id, () => status(exportId, signal))).status !== "building") return;
    } catch (e) {
      if (e instanceof ExportFailed && e.cause === 404) return;
      throw e;
    }
  }
}

async function status(exportId: string, signal: AbortSignal): Promise<ExportStatus> {
  return (await request<{ export: ExportStatus }>("GET", `/v1/export/${encodeURIComponent(exportId)}`, undefined, signal)).export;
}

/**
 * available checks that the ready file can still be had (one byte of it),
 * so an expired or replaced file shows the Export error instead of the
 * browser saving the server's refusal as the file.
 */
function available(st: ExportStatus, signal: AbortSignal): Promise<void> {
  return probe(fileURL(st.export_id), signal);
}

/**
 * answered runs one of the export's requests until the server answers it:
 * an unreachable server is asked again (2, 4 … s), and after unansweredMs
 * without an answer the export fails; a busy server (building as many
 * exports as it can) is asked again after its retry_after. Another refusal
 * is the Export error, with the server's message; `export_busy` is the
 * caller's.
 */
async function answered<T>(d: ExportDeps, signal: AbortSignal, id: Identity, ask: () => Promise<T>): Promise<T> {
  const clock = d.sync.clock;
  const since = clock.now();
  let wait = 0;
  for (;;) {
    ensure(signal, id);
    try {
      const v = await ask();
      ensure(signal, id);
      return v;
    } catch (e) {
      ensure(signal, id);
      if (e instanceof Unreachable) {
        if (clock.now() - since >= unansweredMs) throw new ExportFailed(t("ntp_server_error_unreachable"));
        wait = nextBackoff(wait);
        await sleep(clock, Math.min(wait, Math.max(0, since + unansweredMs - clock.now())), signal);
        continue;
      }
      if (e instanceof ApiError && (e.code === "server_busy" || e.code === "rate_limited")) {
        await sleep(clock, (e.retryAfter ?? 5) * 1000, signal);
        continue;
      }
      if (e instanceof ApiError && e.code !== "export_busy") throw new ExportFailed(e.message, { cause: e.status });
      throw e;
    }
  }
}

/**
 * barrier returns once every slot this browser profile's journal held when
 * it was called is acknowledged by the server (PROTOCOL §15.6), whichever of
 * the profile's tabs pushed it, and before that sends nothing of the export:
 *
 *  1. the player's flush: this tab's playing session saved, and every
 *     unexported save of the account journaled;
 *  2. the capture: the installation and its highest slot (`mark`), read once;
 *     what is journaled later never extends the wait;
 *  3. a push at once (asked again if a push run in flight then put it off);
 *  4. the wait for the contiguous acknowledged prefix to reach `mark`, read
 *     from the durable journal (Sync.acknowledgedThrough).
 *
 * It fails at once, with the reason, on a state that keeps the prefix from
 * reaching `mark` (5): the installation replaced (a successor) or paused, an
 * entry up to `mark` waiting for a dependency, or a push run of this tab
 * begun after the capture that found a change no request can carry or was
 * refused as invalid. And it fails after quietMs without progress (6): the
 * prefix advancing or a framed part newly stored, whatever the connection
 * says; a push request of this tab in flight at that moment may still run to
 * its deadline, and nothing later extends it.
 */
export async function barrier(d: ExportDeps, signal: AbortSignal, id: Identity = identity()): Promise<void> {
  const { sync } = d;
  const clock = sync.clock;
  ensure(signal, id);
  await d.flush();
  ensure(signal, id);
  const inst = await installation(sync.session.db, sync.account);
  const installId = inst.install_id;
  const mark = inst.next_install_seq - 1;
  const run = sync.pushRuns;
  ensure(signal, id);
  if (inst.acked_install_seq >= mark) return;
  sync.schedule(0);

  let quietFrom = clock.now();
  let acked = inst.acked_install_seq;
  let parts: number | null = null;
  /** grace: the deadline of the push request in flight when the quiet time ran out, frozen then. */
  let grace: number | null = null;
  let timer: unknown;
  let reread = () => {};
  const arm = () => {
    clock.clearTimeout(timer);
    timer = clock.setTimeout(() => reread(), Math.max(0, (grace ?? quietFrom + quietMs) - clock.now()));
  };
  const read = (s: AckState) => {
    ensure(signal, id);
    const blocked = blocker(s, installId, run, sync);
    if (blocked) throw new ExportFailed(blocked);
    const now = clock.now();
    const a = s.inst.acked_install_seq;
    if (a > acked || (parts !== null && a === acked && s.parts > parts)) {
      quietFrom = now;
      grace = null;
    }
    acked = a;
    parts = s.parts;
    const due = quietFrom + quietMs;
    if (now >= due) {
      if (grace === null) {
        const at = sync.attempt.get();
        grace = at && at.started < due && at.deadline > now ? at.deadline : due;
      }
      if (now >= grace) {
        const ended = sync.pushEnded.get();
        throw new ExportFailed(ended && ended.run > run && ended.stop === "busy" ? t("ntp_server_error_busy") : t("ntp_server_error_unreachable"));
      }
    }
    arm();
  };
  await sync.acknowledgedThrough(installId, mark, signal, {
    read,
    wakeups: (r) => {
      reread = r;
      // A push run in flight at the capture that ends with a later retry (a refusal, no answer) has
      // replaced the push asked for at once: it is asked for again, unless the server set the time.
      let asked = false;
      const again = () => {
        const ended = sync.pushEnded.get();
        if (asked || !ended || ended.run > run || sync.pushRuns > run || ended.stop === "busy") return;
        asked = true;
        sync.schedule(0);
      };
      const offs = [sync.pushEnded.subscribe(again), sync.pushEnded.subscribe(r), sync.attempt.subscribe(r)];
      arm();
      return () => {
        for (const off of offs) off();
        clock.clearTimeout(timer);
      };
    },
  });
}

/** blocker is the reason the acknowledged prefix cannot reach the mark by itself, read when it has not yet; null when there is none. */
function blocker(s: AckState, installId: string, run: number, sync: Sync): string | null {
  const inst = s.inst;
  if (inst.install_id !== installId || inst.successor) return t("ntp_server_status_restoring_sum");
  if (inst.paused === "version_unsupported") return w("pushes_paused_version");
  if (inst.paused === "lineage_unknown") return w("lineage_unknown");
  if (s.waiting) return w("waiting_for_restore");
  const ended = sync.pushEnded.get();
  if (ended && ended.run > run) {
    if (ended.stop === "too_large") return w("changes_too_large");
    if (ended.stop === "refused") return w("push_refused", ended.message ?? "");
  }
  return null;
}
