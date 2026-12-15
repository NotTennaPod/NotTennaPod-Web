// Settings' "Backup & restore" (Android's ImportExportPreferencesFragment,
// preferences_import_export.xml): Database with Database export and Database
// import, then OPML with OPML export and OPML import. An export shows "Please
// wait…" from the press, then "Export successful", or "Export error" with the
// reason (exportJob.ts); the browser saves the file, so there is no Share.
// The imports open the tab's import job, as Add podcast's rows do, and only an
// empty account takes one; an account with a library offers Replace library
// instead (PROTOCOL §17.16), which has no Android counterpart. The device's
// Automatic database export and the HTML exports are not offered: the server
// keeps its own daily backups.
import { useEffect, useId, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { t, w } from "../i18n.ts";
import { useSync } from "../app/context.ts";
import { aborted, browserDownload, ExportFailed, runExport, type ExportKind } from "../app/exportJob.ts";
import { busy as importBusy } from "../app/importMachine.ts";
import { choose } from "../app/importJob.ts";
import type { Installation } from "../api/views.ts";
import { playerOf } from "../player/instance.ts";
import { importAccept, ImportFileInput, useImportJob } from "./ImportProgress.tsx";
import { kindOf, ReplaceConfirm } from "./ReplaceLibrary.tsx";
import { failureText } from "./progress.ts";

/** PreferenceRow is one of Android's preferences: its title, and its summary below. */
function PreferenceRow({ title, summary, disabled, describedBy, onClick }: { title: string; summary: string; disabled?: boolean; describedBy?: string; onClick: () => void }) {
  const id = useId();
  return (
    <button
      type="button"
      class="preference-row"
      disabled={disabled}
      aria-labelledby={`${id}-title`}
      aria-describedby={[`${id}-summary`, describedBy].filter(Boolean).join(" ")}
      onClick={onClick}
    >
      <span id={`${id}-title`} class="preference-title">
        <bdi>{title}</bdi>
      </span>
      <span id={`${id}-summary`} class="preference-summary">
        <bdi>{summary}</bdi>
      </span>
    </button>
  );
}

function Category({ title, children }: { title: string; children: ComponentChildren }) {
  return (
    <>
      <h3 class="preference-category">{title}</h3>
      <div class="preference-rows">{children}</div>
    </>
  );
}

/** PleaseWait is Android's indeterminate progress dialog, shown while an export runs; Escape stops the export. */
function PleaseWait({ onCancel }: { onCancel: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} class="dialog please-wait" aria-label={t("please_wait")} aria-busy="true" onCancel={(e) => (e.preventDefault(), onCancel())}>
      <p role="status">
        <bdi>{t("please_wait")}</bdi>
      </p>
      <progress class="dialog-progress" aria-label={t("please_wait")} />
    </dialog>
  );
}

/** ExportError is Android's "Export error" dialog with the reason, and OK. */
function ExportError({ message, onClose }: { message: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  const close = () => {
    ref.current?.close();
    onClose();
  };
  return (
    <dialog ref={ref} class="dialog" role="alertdialog" aria-labelledby="export-error-title" aria-describedby="export-error-message" onCancel={(e) => (e.preventDefault(), close())}>
      <h2 id="export-error-title">{t("export_error_label")}</h2>
      <p id="export-error-message">
        <bdi>{message}</bdi>
      </p>
      <div class="dialog-buttons">
        <button type="button" class="text-button" autofocus onClick={close}>
          {t("ok")}
        </button>
      </div>
    </dialog>
  );
}

/**
 * BackupRestore is the section. `empty` is whether the account has no library
 * (undefined while unknown): only then are the imports offered; otherwise
 * they are disabled with the import's explanation, and Replace library is
 * offered, its confirmation listing `devices`.
 */
export function BackupRestore({ empty, devices }: { empty: boolean | undefined; devices: Installation[] }) {
  const sync = useSync();
  const importView = useImportJob();
  const opml = useRef<HTMLInputElement>(null);
  const database = useRef<HTMLInputElement>(null);
  const replacement = useRef<HTMLInputElement>(null);
  const [replacing, setReplacing] = useState<File>();
  const [running, setRunning] = useState<AbortController | null>(null);
  const [error, setError] = useState<string | null>(null);
  const explanation = useId();
  // Leaving Settings stops an export, as Android's screen does when it stops.
  useEffect(() => () => running?.abort(), [running]);
  const canImport = empty === true && !importBusy(importView.state);
  const exportAs = (kind: ExportKind) => {
    if (running) return;
    const abort = new AbortController();
    setError(null);
    setRunning(abort);
    runExport(kind, { sync, flush: () => playerOf(sync)?.beforeCut() ?? Promise.resolve([]), download: browserDownload }, abort.signal).then(
      () => {
        setRunning(null);
        sync.notify(t("export_success_title"));
      },
      (e: unknown) => {
        setRunning(null);
        if (!aborted(e)) setError(e instanceof ExportFailed ? e.message : failureText(e));
      },
    );
  };
  return (
    <section class="settings-group backup-restore">
      <h2>{t("import_export_pref")}</h2>
      <Category title={t("database")}>
        <PreferenceRow title={t("database_export_label")} summary={t("database_export_summary")} onClick={() => exportAs("android_db")} />
        <PreferenceRow
          title={t("database_import_label")}
          summary={t("database_import_summary")}
          disabled={!canImport}
          describedBy={empty === false ? explanation : undefined}
          onClick={() => database.current?.click()}
        />
        <ImportFileInput kind="android_db" input={database} />
        {empty === false && (
          <PreferenceRow title={w("replace_label")} summary={w("replace_summary")} disabled={importBusy(importView.state)} onClick={() => replacement.current?.click()} />
        )}
        <input
          ref={replacement}
          type="file"
          accept={`${importAccept.android_db},${importAccept.opml}`}
          hidden
          onChange={(e) => {
            const el = e.target as HTMLInputElement;
            const f = el.files?.[0];
            el.value = ""; // the same file can be chosen again
            if (f) setReplacing(f);
          }}
        />
      </Category>
      <Category title={t("opml")}>
        <PreferenceRow title={t("opml_export_label")} summary={t("opml_export_summary")} onClick={() => exportAs("opml")} />
        <PreferenceRow
          title={t("opml_import_label")}
          summary={t("opml_import_summary")}
          disabled={!canImport}
          describedBy={empty === false ? explanation : undefined}
          onClick={() => opml.current?.click()}
        />
        <ImportFileInput kind="opml" input={opml} />
      </Category>
      {empty === false && (
        <p id={explanation} class="secondary">
          <bdi>{w("import_explanation")}</bdi>
        </p>
      )}
      {running && (
        <PleaseWait
          onCancel={() => {
            running.abort();
            setRunning(null);
          }}
        />
      )}
      {error !== null && <ExportError message={error} onClose={() => setError(null)} />}
      {replacing && (
        <ReplaceConfirm
          fileName={replacing.name}
          username={sync.session.account.username}
          devices={devices}
          onCancel={() => setReplacing(undefined)}
          onConfirm={(confirm) => {
            const file = replacing;
            setReplacing(undefined);
            // A file that can't be read is the job's to report, as for any import.
            void kindOf(file).then((kind) => choose(file, kind, confirm), () => choose(file, "android_db", confirm));
          }}
        />
      )}
    </section>
  );
}
