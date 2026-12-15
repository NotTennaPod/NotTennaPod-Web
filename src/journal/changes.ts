// What changes are, in words (PROTOCOL §17.9, §17.14): Use the server's
// library's confirmation lists the unsent changes grouped and counted, at most
// five names per group, and the Synchronization log names each change that
// couldn't be recovered. Computed locally from the facts themselves: the
// browser keeps no library, so a change is named by what its fact carries.
import { t, w, wp } from "../i18n.ts";
import { durationLong, formatAbbrev } from "../ui/format.ts";
import type { Fact } from "./db.ts";

/** maxNames is the most names a group lists; the rest are counted. */
export const maxNames = 5;

const episodeIds = (f: Fact) => f.targets.filter((x) => x.entity === "episode").map((x) => x.id);

/** describe names one change, for the log: what it did and when ("Mark as played (12 Mar 2026)"). */
export function describe(f: Fact): string {
  const what: Record<string, string> = {
    "episode.mark_played": t("mark_as_played_label"),
    "episode.mark_unplayed": t("mark_as_unplayed_label"),
    "favorite.set": f.payload.on === false ? t("remove_from_favorite_label") : t("add_to_favorite_label"),
    "queue.add": t("add_to_queue_label"),
    "queue.remove": t("remove_from_queue_label"),
    "inbox.dismiss": t("remove_inbox_label"),
    "inbox.dismiss_all": t("remove_inbox_label"),
    "podcast.subscribe": t("subscribe_label"),
    "podcast.unsubscribe": t("remove_feed_label"),
    "history.clear": t("clear_history_label"),
    "statistics.reset": t("statistics_reset_data"),
  };
  const label = what[f.type] ?? f.type;
  const url = f.type === "podcast.subscribe" && typeof f.payload.url === "string" ? ` — ${f.payload.url}` : "";
  const n = episodeIds(f).length;
  const count = n > 1 ? ` — ${wp("episodes", n)}` : "";
  return `${label}${url}${count} (${formatAbbrev(f.client_time)})`;
}

function names(list: string[]): string {
  const shown = list.slice(0, maxNames).join(", ");
  return list.length > maxNames ? `${shown}, ${w("changes_more", list.length - maxNames)}` : shown;
}

/** Summary is the unsent changes in words: one line per group, and what they touch. */
export interface Summary {
  count: number;
  lines: string[];
  episodes: number;
  podcasts: number;
}

/**
 * summarize groups changes as the confirmation lists them: subscriptions (by
 * feed address where the change carries it), favorites, queue, played and
 * positions, the Inbox, listening time, history and statistics. `episodes`
 * and `podcasts` count what they touch: what may differ once they are gone.
 */
export function summarize(facts: Fact[]): Summary {
  const subscribed: string[] = [];
  let unsubscribed = 0, archived = 0, restored = 0, podcastSettings = 0;
  let favAdded = 0, favRemoved = 0;
  let queueAdded = 0, queueRemoved = 0, reordered = false;
  const played = new Set<string>();
  let dismissed = 0;
  let historyCleared = false, statisticsReset = false, historyRemoved = 0;
  const other = new Set<string>();
  const episodes = new Set<string>();
  const podcasts = new Set<string>();
  // Listening time: per session, how far its unsent checkpoints moved its contribution.
  const sessions = new Map<string, { from: number; to: number }>();
  for (const f of facts) {
    for (const x of f.targets) {
      if (x.entity === "episode") episodes.add(x.id);
      if (x.entity === "podcast") podcasts.add(x.id);
    }
    const n = episodeIds(f).length;
    switch (f.type) {
      case "podcast.subscribe":
        subscribed.push(typeof f.payload.url === "string" ? f.payload.url : t("subscribe_label"));
        if (typeof f.payload.url === "string") podcasts.add(f.payload.url);
        break;
      case "podcast.unsubscribe": unsubscribed++; break;
      case "podcast.archive": archived++; break;
      case "podcast.restore": restored++; break;
      case "podcast.set_policy":
      case "podcast.set_credentials": podcastSettings++; break;
      case "favorite.set": if (f.payload.on === false) favRemoved++; else favAdded++; break;
      case "queue.add":
      case "queue.restore": queueAdded += n; break;
      case "queue.remove":
      case "queue.clear": queueRemoved += n; break;
      case "queue.move":
      case "queue.reorder": reordered = true; break;
      case "episode.mark_played":
      case "episode.mark_unplayed":
      case "episode.reset_position":
      case "episode.restore_state": for (const id of episodeIds(f)) played.add(id); break;
      case "inbox.dismiss":
      case "inbox.dismiss_all": dismissed += n; break;
      case "history.clear": historyCleared = true; break;
      case "history.remove": historyRemoved++; break;
      case "history.restore": break;
      case "statistics.reset": statisticsReset = true; break;
      case "session.start":
      case "session.checkpoint":
      case "session.end":
      case "session.finalize": {
        for (const id of episodeIds(f)) played.add(id);
        const id = String(f.payload.session_id ?? "");
        const c = typeof f.payload.contribution === "number" ? f.payload.contribution : f.type === "session.start" ? 0 : undefined;
        if (c === undefined) break;
        const s = sessions.get(id);
        if (!s) sessions.set(id, { from: c, to: c });
        else s.to = Math.max(s.to, c);
        break;
      }
      case "account.set_queue_policy": reordered = true; break;
      default: other.add(f.type);
    }
  }
  const lines: string[] = [];
  const subs = [
    ...subscribed.slice(0, maxNames).map((u) => w("changes_subscribed", u)),
    ...(subscribed.length > maxNames ? [w("changes_more", subscribed.length - maxNames)] : []),
    ...(unsubscribed ? [w("changes_unsubscribed", wp("podcasts", unsubscribed))] : []),
    ...(archived ? [w("changes_archived", wp("podcasts", archived))] : []),
    ...(restored ? [w("changes_restored", wp("podcasts", restored))] : []),
    ...(podcastSettings ? [w("changes_podcast_settings", podcastSettings)] : []),
  ];
  if (subs.length) lines.push(w("changes_subscriptions", subs.join("; ")));
  if (favAdded || favRemoved) lines.push(w("changes_favorites", favAdded, favRemoved));
  const queue = [
    ...(queueAdded ? [w("changes_queue_added", queueAdded)] : []),
    ...(queueRemoved ? [w("changes_queue_removed", queueRemoved)] : []),
    ...(reordered ? [w("changes_queue_reordered")] : []),
  ];
  if (queue.length) lines.push(w("changes_queue", queue.join(", ")));
  if (played.size) lines.push(w("changes_played", wp("episodes", played.size)));
  if (dismissed) lines.push(w("changes_inbox", w("changes_queue_removed", dismissed)));
  const listened = [...sessions.values()].reduce((ms, s) => ms + (s.to - s.from), 0);
  if (listened >= 60_000) lines.push(w("changes_listening", durationLong(listened)));
  const history = [
    ...(historyCleared ? [w("changes_history_cleared")] : []),
    ...(historyRemoved ? [w("changes_history_removed", wp("episodes", historyRemoved))] : []),
    ...(statisticsReset ? [w("changes_statistics_reset")] : []),
  ];
  if (history.length) lines.push(w("changes_history", history.join(", ")));
  if (other.size) lines.push(w("changes_other", names([...other])));
  return { count: facts.length, lines, episodes: episodes.size, podcasts: podcasts.size };
}
