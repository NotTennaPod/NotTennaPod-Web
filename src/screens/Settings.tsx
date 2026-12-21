// Settings: the account (Android's Synchronization page for this server):
// who is logged in, Use the server's library and the Synchronization log
// (protocol 2), the account's devices with removal, Android's Backup &
// restore (the library's export and import), password change, diagnostics,
// the account's import, logging out (warning about changes not yet sent), and
// the administrators' account management (PROTOCOL §5 API) and service page
// (backups, with Back up now, and the recovery key).
import { useEffect, useRef, useState } from "preact/hooks";
import { plural, t, w, wp } from "../i18n.ts";
import { ApiError, get, post, protocolVersion, request } from "../api/http.ts";
import { liveDevices, reads, type Installation } from "../api/views.ts";
import { signOut } from "../app/boot.ts";
import { useSync } from "../app/context.ts";
import { useView, useValue } from "../app/useView.ts";
import { Icon } from "../ui/Icon.tsx";
import { Confirm, Loading, Menu, Toolbar } from "../ui/components.tsx";
import { ImportProgress, useImportJob } from "../ui/ImportProgress.tsx";
import { detach as detachImport } from "../app/importJob.ts";
import { recoveryProblems, recoveryState, type RecoveryProblem, type RecoveryState } from "../journal/recovery.ts";
import { bytes, formatAbbrev } from "../ui/format.ts";
import { leavePlayer } from "../player/instance.ts";
import { RecoveryKeyDialog } from "../ui/RecoveryKeyDialog.tsx";
import { BackupRestore } from "../ui/BackupRestore.tsx";
import { onSaved as onRecoveryKeySaved, recoveryKeySaved } from "../ui/recoveryKey.ts";
import type { LogEntry } from "../journal/db.ts";
import { clearLog, markSeen, readLog } from "../journal/synclog.ts";
import { unsentFacts } from "../journal/reconnect.ts";
import { summarize, type Summary } from "../journal/changes.ts";

function Devices({ devices, onChange }: { devices: Installation[]; onChange: () => void }) {
  const sync = useSync();
  const last = useValue(sync.fullySyncedAt);
  const pending = useValue(sync.pending);
  const paused = useValue(sync.paused);
  const refused = useValue(sync.refused);
  const large = useValue(sync.unsendable);
  const offline = useValue(sync.connection) === "unreachable";
  const late = useValue(sync.late);
  const [removing, setRemoving] = useState<Installation>();
  // Another device can catch up without advancing the account head.
  const reload = useRef(onChange);
  reload.current = onChange;
  // After the page was hidden or the computer slept, the stored time says nothing until the next minute's look.
  const looked = useRef(Date.now());
  const away = () => Date.now() - looked.current > 120000;
  const [woke, setWoke] = useState(false);
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => {
      if (!sync.visible.get()) return;
      setWoke(away());
      looked.current = Date.now();
      tick((n) => n + 1);
      reload.current();
    }, 60000);
    return () => clearInterval(timer);
  }, [sync]);

  function status(d: Installation) {
    const sent = d.sync_status;
    const local = d.current;
    if (!local && sent === undefined && !d.last_synced_at) {
      return <span class="secondary">{w("last_seen", formatAbbrev(d.last_seen_at))}</span>;
    }
    const time = local ? last ?? d.last_synced_at : sent?.sent_at ?? d.last_synced_at;
    const age = Date.now() - (time ?? 0);
    const blocked = local && (paused || refused || large);
    const recent = age >= 0 && age < (local ? 15 * 60 : 24 * 3600) * 1000;
    const green = recent && !blocked;
    const when = time ? new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";
    const detail = !time ? t("ntp_server_never_synced")
      : !local ? w("up_to_date", when)
      : t("ntp_server_last_synchronized", when);
    let reason = "";
    if (local) {
      if (paused) reason = t("ntp_server_status_paused_title");
      else if (refused) reason = t("ntp_server_attention_rejected_title");
      else if (large) reason = t("ntp_server_change_too_large");
      else if (offline) reason = w("server_unreachable");
      else if (late) reason = t("ntp_server_status_no_answer_sum");
      else if (pending) reason = plural("ntp_server_unsent_changes", pending);
      else if (!recent) reason = t("ntp_server_syncing");
    } else if (!green && sent && !sent.at_head) reason = w("newer_changes");
    else if (time && age >= 24 * 3600000) reason = w("stale_device");
    if (local && !green && !blocked && protocolVersion() >= 2 && (last === null || woke || away())) return <span class="secondary">{t("ntp_server_checking")}</span>;
    return (
      <>
        <span class="device-sync">
          <span class={green ? "synced" : "behind"}><Icon name={green ? "check" : "close"} size={20} /></span>
          {t(green ? "ntp_server_synced" : "ntp_server_not_synced")}
        </span>
        <span class="secondary">{[detail, reason].filter(Boolean).join(" · ")}</span>
      </>
    );
  }
  return (
    <section class="settings-group">
      <h2>{w("devices_label")}</h2>
      <ul class="device-list">
        {liveDevices(devices).map((d) => (
          <li key={d.install_id}>
            <span>
              <strong>{d.current ? `${d.name} (${w("this_browser")})` : d.name}</strong>
              {status(d)}
            </span>
            {!d.current && (
              <button class="text-button" onClick={() => setRemoving(d)}>
                {w("revoke_device")}
              </button>
            )}
          </li>
        ))}
      </ul>
      {liveDevices(devices).some((d) => !d.current) && <p class="secondary">{w("device_status_note")}</p>}
      {removing && (
        <Confirm
          title={w("revoke_device")}
          message={removing.name}
          onCancel={() => setRemoving(undefined)}
          onConfirm={async () => {
            await post(`/v1/installations/${encodeURIComponent(removing.install_id)}/revoke`);
            setRemoving(undefined);
            onChange();
          }}
        />
      )}
    </section>
  );
}

function Password() {
  const [message, setMessage] = useState<string>();
  return (
    <form
      class="settings-group"
      onSubmit={(e) => {
        e.preventDefault();
        const f = new FormData(e.target as HTMLFormElement);
        post("/v1/account/password", { current: String(f.get("current")), new: String(f.get("new")) }).then(
          () => {
            setMessage(w("password_changed"));
            (e.target as HTMLFormElement).reset();
          },
          (err: unknown) => setMessage(err instanceof ApiError ? err.message : String(err)),
        );
      }}
    >
      <h2>{w("change_password")}</h2>
      <label>
        {w("current_password")}
        <input name="current" type="password" autocomplete="current-password" required />
      </label>
      <label>
        {w("new_password")}
        <input name="new" type="password" autocomplete="new-password" minLength={8} required />
      </label>
      <button class="outlined-button">{w("change_password")}</button>
      {message && <p role="status">{message}</p>}
    </form>
  );
}

/**
 * Diagnostics lists the server's diagnostics (feed errors, refused changes)
 * and the changes this browser keeps because recovery after a restore could
 * not send them back (the Recovery banner's count): each by its kind, why,
 * and when it was made.
 */
function Diagnostics() {
  const sync = useSync();
  const running = useValue(sync.recovery);
  const [data, setData] = useState<Record<string, unknown>>();
  const [kept, setKept] = useState<RecoveryProblem[]>([]);
  useEffect(() => {
    get("/v1/diagnostics").then(setData, () => {});
  }, []);
  useEffect(() => {
    recoveryProblems(sync.session.db, sync.account).then(setKept, () => {});
  }, [sync, running]);
  if (!data && kept.length === 0) return null;
  const rejections = (data?.rejections as { type: string; reason: string; op_id: string }[]) ?? [];
  const refresh = (data?.refresh_errors as { title: string; status: { error: { label: string } } }[]) ?? [];
  return (
    <section class="settings-group diagnostics">
      <h2>{w("diagnostics_label")}</h2>
      {rejections.length === 0 && refresh.length === 0 && kept.length === 0 && <p class="secondary">—</p>}
      <ul>
        {refresh.map((r, i) => (
          <li key={`r${i}`}>
            {r.title}: {r.status.error.label}
          </li>
        ))}
        {rejections.map((r) => (
          <li key={r.op_id}>
            {r.type}: {r.reason}
          </li>
        ))}
        {kept.map((r) => (
          <li key={`k${r.op_id}`} class="recovery-problem">
            {r.type}: {r.reason} ({formatAbbrev(r.time)})
          </li>
        ))}
      </ul>
    </section>
  );
}

interface AdminAccount {
  account_id: string;
  username: string;
  is_admin: boolean;
  state: string;
}

type AccountForm = { kind: "rename" | "password" | "delete"; account: AdminAccount };

/** AccountDialog asks for an administrator's change to one account and stays open until the server answers. */
function AccountDialog({ form, onClose, onDone }: { form: AccountForm; onClose: () => void; onDone: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  useEffect(() => ref.current?.showModal(), []);
  const a = form.account;
  const base = `/v1/admin/accounts/${encodeURIComponent(a.account_id)}`;
  const title = form.kind === "rename" ? t("rename_feed_label") : form.kind === "password" ? w("reset_password") : w("delete_account");
  const submit = async (f: FormData) => {
    const value = String(f.get("value"));
    if (form.kind === "rename") await request("PATCH", base, { username: value });
    else if (form.kind === "password") await post(`${base}/password`, { password: value });
    else await post(`${base}/delete`, { confirm_username: value });
  };
  return (
    <dialog ref={ref} class="dialog" aria-labelledby="account-title" aria-busy={busy} onCancel={(e) => (e.preventDefault(), !busy && onClose())}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setFailed(undefined);
          submit(new FormData(e.target as HTMLFormElement)).then(
            () => onDone(),
            (err: unknown) => {
              setBusy(false);
              setFailed(err instanceof ApiError ? err.message : String(err));
            },
          );
        }}
      >
        <h2 id="account-title">{title}</h2>
        {form.kind === "delete" && <p>{w("delete_account_message", a.username)}</p>}
        <label>
          {form.kind === "rename" ? w("rename_account") : form.kind === "password" ? w("new_password") : t("username_label")}
          {form.kind === "password" ? (
            <input name="value" type="password" autocomplete="new-password" minLength={8} required />
          ) : (
            <input name="value" autocomplete="off" required defaultValue={form.kind === "rename" ? a.username : ""} />
          )}
        </label>
        {busy && <progress class="dialog-progress" aria-label={t("please_wait")} />}
        {failed && (
          <p class="dialog-error" role="alert" dir="auto">
            {failed}
          </p>
        )}
        <div class="dialog-buttons">
          <button type="button" class="text-button" onClick={onClose} disabled={busy}>
            {t("cancel_label")}
          </button>
          <button class={`text-button${form.kind === "delete" ? " danger" : ""}`} disabled={busy}>
            {form.kind === "delete" ? t("delete_label") : t("confirm_label")}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function Accounts() {
  const [accounts, setAccounts] = useState<AdminAccount[]>();
  const [form, setForm] = useState<AccountForm>();
  const [message, setMessage] = useState<string>();
  const reload = () => get<{ accounts: AdminAccount[] | null }>("/v1/admin/accounts").then((r) => setAccounts(r.accounts ?? []), () => {});
  useEffect(() => void reload(), []);
  if (!accounts) return null;
  const patch = (a: AdminAccount, change: Record<string, unknown>) => async () => {
    await request("PATCH", `/v1/admin/accounts/${encodeURIComponent(a.account_id)}`, change);
    await reload();
  };
  return (
    <section class="settings-group">
      <h2>{w("accounts_label")}</h2>
      <ul class="device-list">
        {accounts.map((a) => (
          <li key={a.account_id}>
            <span>
              <strong dir="auto">{a.username}</strong>
              {a.is_admin && <span class="secondary"> · {w("administrator")}</span>}
              {a.state !== "active" && <span class="secondary"> · {w("disable_account")}</span>}
            </span>
            <Menu
              label={t("overflow_more")}
              items={[
                { label: a.state === "active" ? w("disable_account") : w("enable_account"), run: patch(a, { state: a.state === "active" ? "disabled" : "active" }) },
                { label: a.is_admin ? w("remove_administrator") : w("make_administrator"), run: patch(a, { is_admin: !a.is_admin }) },
                { label: t("rename_feed_label"), run: () => setForm({ kind: "rename", account: a }) },
                { label: w("reset_password"), run: () => setForm({ kind: "password", account: a }) },
                { label: w("delete_account"), run: () => setForm({ kind: "delete", account: a }) },
              ]}
            />
          </li>
        ))}
      </ul>
      {form && (
        <AccountDialog
          form={form}
          onClose={() => setForm(undefined)}
          onDone={() => {
            setForm(undefined);
            void reload();
          }}
        />
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const el = e.target as HTMLFormElement;
          const f = new FormData(el);
          setMessage(undefined);
          post("/v1/admin/accounts", { username: String(f.get("username")), password: String(f.get("password")), is_admin: f.get("is_admin") === "on" }).then(
            () => {
              el.reset();
              void reload();
            },
            (err: unknown) => setMessage(err instanceof ApiError ? err.message : String(err)),
          );
        }}
      >
        <label>
          {t("username_label")}
          <input name="username" required />
        </label>
        <label>
          {t("password_label")}
          <input name="password" type="password" autocomplete="new-password" minLength={8} required />
        </label>
        <label class="check-row">
          <input name="is_admin" type="checkbox" />
          {w("administrator")}
        </label>
        <button class="outlined-button">{w("add_account")}</button>
        {message && <p role="alert">{message}</p>}
      </form>
    </section>
  );
}

/** Use is how many copies of a kind the server keeps, and their bytes. */
interface Use {
  count: number;
  bytes: number;
}

interface ServiceReport {
  version: string;
  uptime_seconds: number;
  data_dir: string;
  database_bytes: number;
  schema_version: number;
  keys_exported_at: number;
  listen: { address: string; https: boolean; certificate_expires_at?: number };
  backups: {
    dir: string;
    next_due: number;
    last_success: number;
    last_file: string;
    last_bytes: number;
    kept: number;
    used_bytes: number;
    failures: number;
    last_error: string;
    write_check: string;
  } | null;
  refresh?: { due_now: number; running: number; last_wake: number };
  /** The copies never deleted automatically. */
  manual_backups: Use;
  pre_restore: Use;
  warnings: string[];
}


function since(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return d > 0 ? `${d} d ${h} h` : h > 0 ? `${h} h ${m} min` : `${m} min`;
}

function when(ms: number): string {
  return ms > 0 ? new Date(ms).toLocaleString() : w("server_never");
}

/**
 * BackupNow takes an on-demand backup (PROTOCOL §11.2): the button is disabled
 * while it runs, then it says what was made, or the server's reason (too
 * little free space, a backup already running).
 */
function BackupNow({ onDone }: { onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string }>();
  const run = () => {
    setBusy(true);
    setResult(undefined);
    post<{ file: string; size: number }>("/v1/admin/backup")
      .then(
        (r) => {
          setResult({ ok: true, text: w("server_backed_up", r.file, bytes(r.size)) });
          onDone();
        },
        (err: unknown) => {
          if (err instanceof DOMException && err.name === "AbortError") return; // signed out meanwhile
          setResult({ ok: false, text: err instanceof ApiError ? err.message : w("recovery_key_unreachable") });
        },
      )
      .finally(() => setBusy(false));
  };
  return (
    <div class="server-backup-now">
      <button class="outlined-button" disabled={busy} aria-busy={busy} onClick={run}>
        {w("server_backup_now")}
      </button>
      {busy && <progress class="dialog-progress" aria-label={t("please_wait")} />}
      {result &&
        (result.ok ? (
          <p role="status" dir="auto">
            {result.text}
          </p>
        ) : (
          <p class="dialog-error" role="alert" dir="auto">
            {result.text}
          </p>
        ))}
    </div>
  );
}

/** ServerSection is the service page (PROTOCOL §14): how the server is doing, and how to run it. */
function ServerSection() {
  const sync = useSync();
  const [r, setR] = useState<ServiceReport>();
  const [saving, setSaving] = useState(false);
  const reload = () => get<ServiceReport>("/v1/admin/service").then(setR, () => {});
  useEffect(() => {
    void reload();
    return onRecoveryKeySaved(() => void reload());
  }, []);
  if (!r) return null;
  const b = r.backups;
  const warnings = r.warnings.filter((x) => x !== "keys_not_exported");
  return (
    <section class="settings-group server-section">
      <h2>{w("server_label")}</h2>
      <p dir="auto">{w("server_version", r.version, since(r.uptime_seconds))}</p>
      <p dir="auto">{w("server_data", r.data_dir, bytes(r.database_bytes), String(r.schema_version))}</p>
      <p dir="auto">{w(r.listen.https ? "server_listen_https" : "server_listen_http", r.listen.address)}</p>
      {r.listen.certificate_expires_at && <p dir="auto">{w("server_certificate", when(r.listen.certificate_expires_at))}</p>}
      {!b ? (
        <p>{w("server_backups_off")}</p>
      ) : (
        <>
          <p dir="auto">{w("server_backups", b.dir, String(b.kept), bytes(b.used_bytes))}</p>
          <p dir="auto">{b.last_success ? w("server_backup_last", when(b.last_success), bytes(b.last_bytes)) : w("server_backup_none")}</p>
          <p dir="auto">{w("server_backup_next", when(b.next_due))}</p>
          {b.last_error && (
            <p class="dialog-error" role="alert" dir="auto">
              {w("server_backup_failed", b.last_error)}
            </p>
          )}
          {b.write_check && b.write_check !== "ok" && (
            <p class="dialog-error" role="alert" dir="auto">
              {w("server_backup_unwritable", b.write_check)}
            </p>
          )}
        </>
      )}
      {!!r.manual_backups.count && <p dir="auto">{w("server_manual_backups", String(r.manual_backups.count), bytes(r.manual_backups.bytes))}</p>}
      {!!r.pre_restore.count && <p dir="auto">{w("server_pre_restore", String(r.pre_restore.count), bytes(r.pre_restore.bytes))}</p>}
      <BackupNow onDone={() => void reload()} />
      {r.keys_exported_at ? (
        <div class="server-keys">
          <p dir="auto">{w("server_keys_exported", when(r.keys_exported_at))}</p>
          <button class="outlined-button" onClick={() => setSaving(true)}>
            {w("server_keys_save_again")}
          </button>
        </div>
      ) : (
        <div class="server-keys">
          <p class="dialog-error" role="alert" dir="auto">
            {w("server_keys_not_exported")}
          </p>
          <button class="outlined-button" onClick={() => setSaving(true)}>
            {w("server_keys_save")}
          </button>
        </div>
      )}
      {saving && (
        <RecoveryKeyDialog
          onClose={() => {
            setSaving(false);
            void reload(); // a confirmation given up on may still have reached the server
          }}
          onSaved={() => {
            setSaving(false);
            recoveryKeySaved(sync);
          }}
        />
      )}
      {r.refresh && <p>{w("server_refresh", String(r.refresh.due_now), when(r.refresh.last_wake))}</p>}
      {warnings.length > 0 && (
        <>
          <h3>{w("server_warnings")}</h3>
          <ul>
            {warnings.map((x, i) => (
              <li key={i} class="dialog-error" dir="auto">
                {x}
              </li>
            ))}
          </ul>
        </>
      )}
      <details>
        <summary>{w("server_instructions")}</summary>
        <p dir="auto">{w("server_howto_update")}</p>
        <p dir="auto">{w("server_howto_backups")}</p>
        <p dir="auto">{w("server_howto_tailscale")}</p>
        <p dir="auto">{w("server_howto_restore")}</p>
      </details>
    </section>
  );
}

/** ImportSection shows the account's import, its progress and its report (the tab's import job), also after a reload. */
function ImportSection() {
  const view = useImportJob();
  if (view.state.k === "idle" && !view.notice) return null;
  return (
    <section class="settings-group">
      <h2>{w("import_label")}</h2>
      <ImportProgress view={view} />
    </section>
  );
}

/**
 * UseServerLibrary is Use the server's library (PROTOCOL §17.9): a deliberate
 * action that discards this browser's unsent changes and shows the server's
 * library. Its confirmation lists them, grouped and counted, and after a
 * restore, apart, the changes that can't be recovered either way. Shown
 * disabled, with "Nothing waiting to be sent", while nothing is.
 */
function UseServerLibrary() {
  const sync = useSync();
  const pending = useValue(sync.pending);
  const changed = useValue(sync.log);
  const [waiting, setWaiting] = useState(0);
  useEffect(() => {
    unsentFacts(sync.session.db, sync.account).then((f) => setWaiting(f.length), () => {});
  }, [sync, pending, changed]);
  const [asking, setAsking] = useState<{ summary: Summary; kept: RecoveryProblem[] }>();
  const open = async () => {
    const [facts, kept] = await Promise.all([unsentFacts(sync.session.db, sync.account), recoveryProblems(sync.session.db, sync.account)]);
    setWaiting(facts.length);
    if (facts.length) setAsking({ summary: summarize(facts), kept });
  };
  return (
    <>
      <button class="outlined-button" disabled={waiting === 0} onClick={() => void open()}>
        {t("ntp_server_use_library_title")}
      </button>
      {waiting === 0 && <p class="secondary">{w("use_server_library_nothing")}</p>}
      {asking && (
        <Confirm
          title={w("discard_title", wp("changes", asking.summary.count))}
          message={w("discard_message")}
          confirm={w("discard_confirm")}
          onCancel={() => setAsking(undefined)}
          onConfirm={async () => {
            await sync.useServerLibrary();
            setAsking(undefined);
          }}
        >
          <ul class="change-groups">
            {asking.summary.lines.map((l) => (
              <li key={l} dir="auto">{l}</li>
            ))}
          </ul>
          {asking.kept.length > 0 && (
            <>
              <p>{w("discard_cant_recover")}</p>
              <ul class="change-groups">
                {asking.kept.map((k) => (
                  <li key={k.op_id} dir="auto">{k.text}</li>
                ))}
              </ul>
            </>
          )}
        </Confirm>
      )}
    </>
  );
}

/**
 * SyncLog is the Synchronization log (PROTOCOL §17.9, §17.14): reconnections,
 * late merges, a restore's outcome with what couldn't be recovered, and what
 * Use the server's library discarded, newest first. Showing it is seeing it:
 * the status line's note goes.
 */
function SyncLog() {
  const sync = useSync();
  const changed = useValue(sync.log);
  const [lines, setLines] = useState<LogEntry[]>();
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    readLog(sync.session.db, sync.account).then(setLines, () => {});
    markSeen(sync.session.db, sync.account).then((n) => n > 0 && sync.logChanged(), () => {});
  }, [sync, changed]);
  useEffect(() => {
    if (lines && location.hash === "#sync-log") ref.current?.scrollIntoView();
  }, [lines !== undefined]);
  if (!lines || (lines.length === 0 && protocolVersion() < 2)) return null;
  const kind: Record<LogEntry["kind"], string> = {
    reconnect: w("log_kind_reconnect"),
    late: w("log_kind_late"),
    restore: w("log_kind_restore"),
    lost: w("log_kind_lost"),
    discard: w("log_kind_discard"),
    aside: w("log_kind_aside"),
  };
  return (
    <section class="settings-group sync-log" id="sync-log" ref={ref}>
      <h2>{t("ntp_server_log_title")}</h2>
      {lines.length === 0 ? (
        <p class="secondary">{t("ntp_server_log_empty_head")}</p>
      ) : (
        <>
          <ul>
            {lines.map((l) => (
              <li key={l.id}>
                <span class="secondary">
                  {kind[l.kind]} · {formatAbbrev(l.time)}
                </span>
                <br />
                <span dir="auto">{l.text}</span>
                {l.items && l.items.length > 0 && (
                  <ul>
                    {l.items.map((item, i) => (
                      <li key={i} dir="auto">{item}</li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
          <button class="text-button" onClick={() => void clearLog(sync.session.db, sync.account).then(() => sync.logChanged())}>
            {w("log_clear")}
          </button>
        </>
      )}
    </section>
  );
}

/**
 * Recovery says what this browser still holds for recovery after a
 * restore: changes not sent yet, and changes the server would not take.
 */
function Recovery() {
  const sync = useSync();
  const running = useValue(sync.recovery);
  const [state, setState] = useState<RecoveryState>();
  useEffect(() => {
    recoveryState(sync.session.db, sync.account).then(setState, () => {});
  }, [sync, running]);
  if (!state || (state.pending === 0 && state.problems === 0)) return null;
  return (
    <>
      {state.pending > 0 && (
        <p class="banner" role="status">
          {w("recovery_pending", state.pending)}
        </p>
      )}
      {state.problems > 0 && (
        <p class="banner" role="status">
          {w("recovery_problems", state.problems)}
        </p>
      )}
    </>
  );
}

export function Settings() {
  const sync = useSync();
  const view = useView((signal) => reads.summary(signal), []);
  const [confirmOut, setConfirmOut] = useState(false);
  const [outBusy, setOutBusy] = useState(false);
  const [outFailed, setOutFailed] = useState<string>();
  const account = sync.session.account;
  const out = async (confirmed: boolean) => {
    setConfirmOut(false);
    setOutBusy(true);
    setOutFailed(undefined);
    try {
      // Read at the press. Settings may have just opened or another tab may have made a change.
      if (!confirmed && (await unsentFacts(sync.session.db, sync.account)).length > 0) {
        setOutBusy(false);
        setConfirmOut(true);
        return;
      }
      // Save under this account and stop the import before signing out. Its chunks stay on the server.
      await leavePlayer(sync);
      await sync.pushed(3000);
      detachImport();
      await signOut();
      location.assign("/");
    } catch (err) {
      setOutBusy(false);
      setOutFailed(err instanceof ApiError ? `${w("sign_out_failed")} ${err.message}` : w("sign_out_failed"));
    }
  };
  return (
    <section>
      <Toolbar title={t("settings_label")} />
      <section class="settings-group">
        <h2>{w("account_label")}</h2>
        <p>{w("signed_in_as", account.username, location.host)}</p>
        <button class="outlined-button" disabled={outBusy} onClick={() => void out(false)}>
          {t("synchronization_logout")}
        </button>
        {outFailed && (
          <p class="dialog-error" role="alert" dir="auto">
            {outFailed}
          </p>
        )}
        {protocolVersion() >= 2 && <UseServerLibrary />}
      </section>
      <Recovery />
      <SyncLog />
      {!view.data ? <Loading /> : <Devices devices={view.data.installations} onChange={view.reload} />}
      {/* An account without a commit has no library (PROTOCOL §11.5): only it takes an import. */}
      <BackupRestore empty={view.data ? view.data.head.seq === 0 : undefined} devices={view.data?.installations ?? []} />
      <ImportSection />
      <Password />
      <Diagnostics />
      {account.is_admin && <Accounts />}
      {account.is_admin && <ServerSection />}
      {confirmOut && (
        <Confirm
          title={t("synchronization_logout")}
          message={w("sign_out_pending")}
          confirm={w("sign_out_anyway")}
          onCancel={() => setConfirmOut(false)}
          onConfirm={() => out(true)}
        />
      )}
    </section>
  );
}
