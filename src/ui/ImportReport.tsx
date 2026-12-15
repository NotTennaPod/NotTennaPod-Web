// The server's import report (PROTOCOL §11.5): what was imported, and every podcast or
// episode skipped, merged or left unmatched, with its reason; then what stays on the
// device the backup came from (its podcast settings and episodes kept from automatic download).
import { w } from "../i18n.ts";
import { web, type WebKey } from "../webStrings.ts";
import { notCarriedText, type NotCarried } from "./importText.ts";

interface Entry {
  kind?: string;
  reason?: string;
  podcast?: string;
  title: string;
}

export interface ImportResult {
  imported: { podcasts: number; episodes: number; queue: number; favorites: number; history: number; inbox: number };
  skipped: Entry[] | null;
  ambiguous: Entry[] | null;
  merged: Entry[] | null;
  not_carried?: NotCarried; // an OPML import's report has none, nor an Android result recorded before it was reported
}

export interface ImportStatus {
  import_id: string;
  kind: string;
  file_name?: string;
  status: string;
  reason?: string;
  result?: ImportResult;
  replace?: boolean;
}

function reason(r: string): string {
  const key = `import_reason_${r}`;
  return key in web ? w(key as WebKey) : r.replace(/_/g, " ");
}

function NotCarriedSection({ nc }: { nc: NotCarried | undefined }) {
  const text = notCarriedText(nc);
  if (!text) return null;
  return (
    <>
      {text.podcasts.length > 0 && (
        <details class="import-entries">
          <summary>
            {w("import_not_carried_settings")} ({text.podcasts.length})
          </summary>
          <p class="secondary">{w("import_not_carried_settings_note")}</p>
          <ul>
            {text.podcasts.map((p, i) => (
              <li key={i} dir="auto">
                <bdi>{p.title}</bdi>
                {p.address && (
                  <>
                    {" "}(<bdi>{p.address}</bdi>)
                  </>
                )}
                : {p.settings}
              </li>
            ))}
          </ul>
        </details>
      )}
      {text.episodes && <p>{text.episodes}</p>}
    </>
  );
}

function Entries({ title, entries }: { title: WebKey; entries: Entry[] | null | undefined }) {
  if (!entries?.length) return null;
  return (
    <details class="import-entries">
      <summary>
        {w(title)} ({entries.length})
      </summary>
      <ul>
        {entries.map((e, i) => (
          <li key={i} dir="auto">
            {e.podcast ? `${e.podcast}: ` : ""}
            {e.title}
            {e.reason ? ` (${reason(e.reason)})` : ""}
          </li>
        ))}
      </ul>
    </details>
  );
}

/**
 * statusText says how the import ended. A replace that a restore of the backup
 * taken before it undid (PROTOCOL §17.16: the restore fails it as
 * interrupted_by_restore) is said to be undone, not to have failed.
 */
function statusText(status: ImportStatus, what: string): string {
  switch (status.status) {
    case "published":
      return status.replace ? w("replace_status_published", what) : w("import_status_published", what);
    case "failed":
      if (!status.replace) return w("import_status_failed", what, status.reason ?? "");
      return status.reason === "interrupted_by_restore" ? w("replace_status_undone", what) : w("replace_status_failed", what, status.reason ?? "");
    default:
      return w("import_status_running", what);
  }
}

export function ImportReport({ status }: { status: ImportStatus }) {
  const what = status.kind === "opml" ? w("import_kind_opml") : w("import_kind_android_db");
  const r = status.result;
  return (
    <div class="import-report" role="status">
      <p>{statusText(status, what)}</p>
      {r && (
        <>
          <p>
            {w(
              "import_imported",
              String(r.imported.podcasts),
              String(r.imported.episodes),
              String(r.imported.queue),
              String(r.imported.favorites),
              String(r.imported.history),
              String(r.imported.inbox),
            )}
          </p>
          <Entries title="import_skipped" entries={r.skipped} />
          <Entries title="import_merged" entries={r.merged} />
          <Entries title="import_ambiguous" entries={r.ambiguous} />
          <NotCarriedSection nc={r.not_carried} />
        </>
      )}
    </div>
  );
}
