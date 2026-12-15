// A phone over the API, beside the browser a journey drives: it signs in with
// its own installation, author and device token and syncs by protocol 2 as
// NotTennaPod for iOS does (PROTOCOL §5.3, §6, §17). It keeps every change it
// pushed with the server's receipt, its evidence for a recovery after a
// restore. It makes only the requests a test asks for.
import { expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import type { RunningServer } from "./server.ts";

export interface Receipt {
  content_hash: string;
  epoch: number;
  seq: number;
  index: number;
  outcome: string;
}

export interface Operation {
  install_seq: number;
  fact: Record<string, unknown>;
}

const device = (name: string) => ({ name, platform: "ios", app_version: "1.0", capabilities: ["favorites"] });

export class Phone {
  /** cursor is the head the phone has pulled to, or the one it was given. */
  cursor = "";
  /** stamp is the sync stamp its last pull to the head brought (PROTOCOL §17.8). */
  stamp: unknown = undefined;
  /** kept are its accepted changes with their receipts. */
  readonly kept: { fact: Record<string, unknown>; receipt: Receipt }[] = [];
  private seq = 0;
  private readonly author = randomUUID();

  private readonly server: RunningServer;
  private token: string;
  private install: string;
  private readonly nonce: string;
  private readonly name: string;

  private constructor(server: RunningServer, token: string, install: string, nonce: string, name: string) {
    this.server = server;
    this.token = token;
    this.install = install;
    this.nonce = nonce;
    this.name = name;
  }

  static async signIn(server: RunningServer, username: string, password: string, name: string): Promise<Phone> {
    const install = randomUUID();
    const nonce = randomUUID();
    const r = await fetch(server.base + "/v1/auth/device", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, install_id: install, instance_nonce: nonce, device: device(name) }),
    });
    expect(r.status, "the phone signs in").toBe(200);
    return new Phone(server, ((await r.json()) as { token: string }).token, install, nonce, name);
  }

  /** call sends a request as this phone, in protocol 2, and answers its status and body. */
  async call<T = Record<string, unknown>>(path: string, body: unknown): Promise<{ status: number; json: T }> {
    const r = await fetch(this.server.base + path, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json", "NotTennaPod-Protocol": "2" },
      body: JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as T };
  }

  /** attach opens the phone's first attachment (PROTOCOL §6.7) and takes its head as the cursor; it fetches no page of it. */
  async attach(): Promise<void> {
    await expect
      .poll(async () => {
        const r = await this.call<{ head?: string }>("/v1/snapshot", { mode: "attach", install_id: this.install, acked_install_seq: 0, limit: 1 });
        if (r.status === 200 && r.json.head) this.cursor = r.json.head;
        return r.status;
      }, { message: "the attachment opens (a busy server answers 503 until its view is ready)", timeout: 60_000 })
      .toBe(200);
  }

  /** pull pulls from its cursor to the head, keeping the head and the stamp its last page brings. */
  async pull(): Promise<void> {
    const body: Record<string, unknown> = { cursor: this.cursor, install_id: this.install, acked_install_seq: this.seq };
    for (;;) {
      const page = await this.call<{ head: string; has_more: boolean; next?: unknown; sync_stamp?: unknown }>("/v1/pull", body);
      expect(page.status, "the phone's pull").toBe(200);
      if (page.json.sync_stamp) this.stamp = page.json.sync_stamp;
      if (!page.json.has_more) {
        this.cursor = page.json.head;
        return;
      }
      body.page = page.json.next;
    }
  }

  /** change makes a change on the phone at `time` by its clock, in its next slot, to push later. */
  change(type: string, targets: unknown[], payload: Record<string, unknown>, time = Date.now()): Operation {
    this.seq++;
    return {
      install_seq: this.seq,
      fact: { op_id: randomUUID(), author_id: this.author, author_seq: this.seq, dependencies: [], type, type_version: 1, client_time: time, targets, payload },
    };
  }

  /** push sends the operations from its cursor, presenting its stamp, with `stale` consent when given; accepted changes are kept with their receipts. */
  async push(operations: Operation[], stale?: { decision: "merge" | "discard"; through_install_seq: number }) {
    const acked = Math.min(...operations.map((o) => o.install_seq)) - 1;
    const res = await this.call<{ error?: string; reason?: string; head?: string; results?: { status: string; receipt?: Receipt }[] }>("/v1/push", {
      cursor: this.cursor, install_id: this.install, acked_install_seq: acked, operations,
      ...(this.stamp ? { sync_stamp: this.stamp } : {}), ...(stale ? { stale } : {}),
    });
    res.json.results?.forEach((r, i) => r.status === "accepted" && r.receipt && this.kept.push({ fact: operations[i]!.fact, receipt: r.receipt }));
    if (res.json.head) this.cursor = res.json.head;
    return res;
  }

  /** favorite adds an episode (an EpisodeRef, PROTOCOL §7.2) to favorites and expects it accepted. */
  async favorite(episode: { episode_id: string; generation_id: string } & Record<string, unknown>): Promise<void> {
    const op = this.change("favorite.set", [{ entity: "episode", id: episode.episode_id, generation: episode.generation_id }], { episode, on: true });
    expect((await this.push([op])).json.results?.[0]?.status).toBe("accepted");
  }

  /**
   * recover is the phone's recovery after a restore (PROTOCOL §6.11, §17.14):
   * it meets the restored lineage, takes a successor installation with its
   * nonce, opens a recovery with its cursor and no snapshot, asks the preview
   * and the inventory what the server lacks, uploads that with its receipts,
   * the last upload final, and finishes. It answers each kept change's upload
   * status.
   */
  async recover(): Promise<string[]> {
    expect((await this.call<{ error?: string }>("/v1/pull", { cursor: this.cursor, install_id: this.install, acked_install_seq: this.seq })).json.error).toBe("lineage_mismatch");
    const successor = randomUUID();
    const handoff = await this.call<{ token: string }>("/v1/installations/successor", { install_id: successor, instance_nonce: this.nonce, device: device(this.name) });
    expect(handoff.status, "the successor").toBe(200);
    this.token = handoff.json.token;
    this.install = successor;
    const recovery = randomUUID();
    expect((await this.call("/v1/snapshot", { mode: "recovery", recovery_id: recovery, install_id: successor, acked_install_seq: 0, cursor: this.cursor, limit: 1 })).status).toBe(200);
    const entries = this.kept.map(({ fact, receipt }) => ({ kind: "fact", op_id: fact.op_id, content_hash: receipt.content_hash, position: [receipt.epoch, receipt.seq, receipt.index] }));
    const preview = await this.call<{ results: { archive: string; before_floor: boolean }[] }>("/v1/sync/recovery/inventory", { preview: true, recovery_id: recovery, entries });
    expect(preview.json.results.map((r) => [r.archive, r.before_floor])).toEqual(entries.map(() => ["unknown", false]));
    const inventory = await this.call<{ results: { status: string }[] }>("/v1/sync/recovery/inventory", { recovery_id: recovery, entries });
    expect(inventory.json.results.map((r) => r.status)).toEqual(entries.map(() => "need"));
    const upload = await this.call<{ results: { status: string }[] }>("/v1/sync/recovery/upload", { recovery_id: recovery, entries: this.kept, final: true });
    expect(upload.status, "the upload").toBe(200);
    expect((await this.call("/v1/sync/recovery/finish", { recovery_id: recovery, complete: true })).status, "the finish").toBe(200);
    return upload.json.results.map((r) => r.status);
  }
}
