// The account's import as the tab's job follows it (PROTOCOL §11.5): reading
// and sending the file, the server's import, the report, and the first
// refresh of the imported podcasts; an interrupted upload with its Cancel; a
// damaged or foreign-chunked one with Start again. Add podcast and Settings
// show the same job.
import { useEffect, useState } from "preact/hooks";
import type { RefObject } from "preact";
import { w } from "../i18n.ts";
import * as job from "../app/importJob.ts";
import { Confirm } from "./components.tsx";
import { noticeText, progressLine } from "./importText.ts";
import { ImportReport, type ImportStatus } from "./ImportReport.tsx";

/** useImportJob attaches to the tab's import job and follows it. */
export function useImportJob(): job.JobView {
  const [view, setView] = useState(job.snapshot());
  useEffect(() => {
    const off = job.subscribe(() => setView(job.snapshot()));
    job.attach();
    setView(job.snapshot());
    return off;
  }, []);
  return view;
}

/** importAccept is what each import's file chooser offers. */
export const importAccept = { opml: ".opml,.xml,text/xml,text/x-opml", android_db: ".db,application/octet-stream" } as const;

/**
 * ImportFileInput is an import's file chooser, hidden: its row opens it
 * (input.current.click()), and the file chosen starts the tab's import of that
 * kind, or continues its interrupted upload.
 */
export function ImportFileInput({ kind, input }: { kind: "opml" | "android_db"; input: RefObject<HTMLInputElement | null> }) {
  return (
    <input
      ref={input}
      type="file"
      accept={importAccept[kind]}
      hidden
      onChange={(e) => {
        const el = e.target as HTMLInputElement;
        const f = el.files?.[0];
        // Cleared, so the same file can be chosen again (to continue its upload).
        el.value = "";
        if (f) job.choose(f, kind);
      }}
    />
  );
}

/** ImportProgress shows the tab's import job; it renders nothing while there is none. */
export function ImportProgress({ view }: { view: job.JobView }) {
  const [confirm, setConfirm] = useState(false);
  const s = view.state;
  const line = progressLine(s);
  const im = "im" in s ? s.im : undefined;
  const report: ImportStatus | undefined = s.k === "published" || s.k === "failed" ? (s.im as ImportStatus) : undefined;
  const cancellable = s.k === "uploading" || s.k === "interrupted" || s.k === "mismatch";
  const restart = s.k === "mismatch" && job.canRestart();
  return (
    <>
      {(line || view.notice || view.waiting) && (
        <div class="import-progress" role="status">
          {view.notice && (
            <p class={view.notice.n === "error" || view.notice.n === "wrong_file" ? "error" : undefined} dir="auto">
              {noticeText(view.notice)}
            </p>
          )}
          {line && <p dir="auto">{line.text}</p>}
          {line?.bar && <progress value={line.max ? line.value : undefined} max={line.max || undefined} aria-label={line.text} />}
          {view.waiting && <p class="secondary">{w("import_waiting")}</p>}
        </div>
      )}
      {(cancellable || restart) && (
        <div class="import-actions">
          {restart && (
            <button type="button" class="filled-button" onClick={() => job.cancel(true)}>
              {w("import_start_again")}
            </button>
          )}
          {cancellable && (
            <button type="button" class="outlined-button" onClick={() => setConfirm(true)}>
              {w("import_cancel")}
            </button>
          )}
        </div>
      )}
      {report && <ImportReport status={report} />}
      {confirm && im && (
        <Confirm
          title={w("import_cancel")}
          message={w("import_cancel_message", im.file_name)}
          confirm={w("import_cancel")}
          dismiss={w("import_keep")}
          onCancel={() => setConfirm(false)}
          onConfirm={() => {
            setConfirm(false);
            job.cancel();
          }}
        />
      )}
    </>
  );
}
