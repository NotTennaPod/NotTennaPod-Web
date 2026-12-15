// Replace library's confirmation (PROTOCOL §17.16): what is deleted, what is
// kept, that every phone and browser is signed out, each of them with its last
// synchronization, and the username typed to confirm, as account deletion asks.
// Confirmed, the file goes to the tab's import job as a replace.
import { useEffect, useId, useRef, useState } from "preact/hooks";
import { t, w } from "../i18n.ts";
import { liveDevices, type Installation } from "../api/views.ts";
import { formatAbbrev } from "./format.ts";

/** kindOf tells an AntennaPod database backup (an SQLite file) from a podcast list by the file's first bytes. */
export async function kindOf(file: Blob): Promise<"android_db" | "opml"> {
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  return String.fromCharCode(...head) === "SQLite format 3\0" ? "android_db" : "opml";
}

/** lastSynchronized is a device's last synchronization, as the confirmation lists it. */
export function lastSynchronized(d: Pick<Installation, "last_synced_at">): string {
  return d.last_synced_at ? t("ntp_server_last_synchronized", formatAbbrev(d.last_synced_at)) : w("replace_never_synchronized");
}

export function ReplaceConfirm({ fileName, username, devices, onConfirm, onCancel }: {
  fileName: string;
  username: string;
  /** devices are the account's installations: the live ones (neither removed nor superseded by a successor) are listed, each signed out by the replace. */
  devices: Installation[];
  onConfirm: (confirm: string) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [typed, setTyped] = useState("");
  const id = useId();
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} class="dialog replace-library" aria-labelledby={`${id}-title`} aria-describedby={`${id}-message`} onCancel={(e) => (e.preventDefault(), onCancel())}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (typed === username) onConfirm(typed);
        }}
      >
        <h2 id={`${id}-title`}>{w("replace_title")}</h2>
        <p id={`${id}-message`} dir="auto">
          <bdi>{w("replace_message", fileName)}</bdi>
        </p>
        <p dir="auto">{w("replace_deleted")}</p>
        <p dir="auto">{w("replace_kept")}</p>
        <p dir="auto">{w("replace_devices")}</p>
        <ul class="device-list">
          {liveDevices(devices).map((d) => (
            <li key={d.install_id}>
              <span>
                <strong dir="auto">{d.current ? `${d.name} (${w("this_browser")})` : d.name}</strong>
                <br />
                <span class="secondary" dir="auto">{lastSynchronized(d)}</span>
              </span>
            </li>
          ))}
        </ul>
        <label dir="auto">
          {w("replace_type_username")}
          <input name="confirm" autocomplete="off" required value={typed} onInput={(e) => setTyped((e.target as HTMLInputElement).value)} />
        </label>
        <div class="dialog-buttons">
          <button type="button" class="text-button" onClick={onCancel}>
            {t("cancel_label")}
          </button>
          <button class="text-button danger" disabled={typed !== username}>
            {w("replace_confirm")}
          </button>
        </div>
      </form>
    </dialog>
  );
}
