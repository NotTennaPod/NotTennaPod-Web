// The server's owner, outside the browsers a journey drives: a web session of
// its own for the administrator's service page and actions, so a browser held
// away from the server (its requests aborted) is never the one asking.
import { expect } from "@playwright/test";
import type { RunningServer } from "./server.ts";

export interface Owner {
  get: <T>(path: string) => Promise<T>;
  post: <T>(path: string, body: unknown) => Promise<T>;
}

/** owner signs the administrator in, by the server's clock now (a session from before a moved clock may have expired). */
export async function owner(server: RunningServer, username: string, password: string): Promise<Owner> {
  const r = await fetch(server.base + "/v1/auth/web", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: server.base },
    body: JSON.stringify({ username, password }),
  });
  expect(r.status, "the owner signs in").toBe(200);
  const cookie = r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const call = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const res = await fetch(server.base + path, { ...init, headers: { ...init.headers, Cookie: cookie, Origin: server.base, "Content-Type": "application/json" } });
    expect(res.status, path).toBeLessThan(300);
    return (await res.json()) as T;
  };
  return { get: (path) => call(path), post: (path, body) => call(path, { method: "POST", body: JSON.stringify(body) }) };
}

/**
 * compacted waits until the server's daily job has compacted the account
 * (PROTOCOL §17.4, §17.17): the service page says "History kept: 30 days."
 * for it. A server whose clock was moved past its daily time runs that job
 * within seconds of its start.
 */
export async function compacted(by: Owner, account: string): Promise<void> {
  type Service = { compaction?: { accounts?: { account_id: string; line?: string }[] } };
  await expect
    .poll(async () => (await by.get<Service>("/v1/admin/service")).compaction?.accounts?.find((a) => a.account_id === account)?.line ?? "", {
      message: "the daily job compacts the account",
      timeout: 180_000,
    })
    .toMatch(/^History kept: 30 days\./);
}
