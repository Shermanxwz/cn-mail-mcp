import type { ImapFlow } from "imapflow";
import { describe, expect, it, vi } from "vitest";
import { collectThreadCandidates } from "./thread.js";

function row(uid: number) {
  return { uid, internalDate: "2026-07-02T13:00:00Z",
    envelope: { from: [{ address: "friend@example.com", name: "Untrusted" }], to: [{ address: "person@example.com" }], subject: "Trip" },
    headers: Buffer.from("Message-ID: <local@example.com>\r\nReferences: <root@example.com>\r\n\t <middle@example.com>\r\nX-Unrelated: do not return\r\n\r\n"),
  };
}

describe("read-only thread collection", () => {
  it("fetches only the bounded recent range and reads an older anchor by exact UID", async () => {
    const fetch = vi.fn(async function* () { yield row(30); });
    const fetchOne = vi.fn().mockResolvedValue(row(5));
    const client = { mailbox: { exists: 1000 }, fetch, fetchOne } as unknown as Pick<ImapFlow, "mailbox" | "fetch" | "fetchOne">;
    const out = await collectThreadCandidates(client, "INBOX", 5);
    const query = { uid: true, envelope: true, internalDate: true, headers: ["Message-ID", "In-Reply-To", "References"] };
    expect(fetch).toHaveBeenCalledWith("801:1000", query);
    expect(fetchOne).toHaveBeenCalledWith("5", query, { uid: true });
    expect(out.map((x) => x.uid)).toEqual([30, 5]);
    expect(out[1]).toMatchObject({ folder: "INBOX", date: "2026-07-02T13:00:00.000Z", messageId: "<local@example.com>", references: "<root@example.com> <middle@example.com>", participants: ["friend@example.com", "person@example.com"] });
    expect(JSON.stringify(out)).not.toMatch(/X-Unrelated|Untrusted|do not return/);
  });

  it("does not fetch a recent anchor twice or issue a query in an empty Sent folder", async () => {
    const fetch = vi.fn(async function* () { yield row(30); });
    const fetchOne = vi.fn();
    const recent = { mailbox: { exists: 30 }, fetch, fetchOne } as unknown as Pick<ImapFlow, "mailbox" | "fetch" | "fetchOne">;
    expect(await collectThreadCandidates(recent, "INBOX", 30)).toHaveLength(1);
    expect(fetchOne).not.toHaveBeenCalled();
    expect(await collectThreadCandidates({ mailbox: false, fetch: recent.fetch, fetchOne: recent.fetchOne }, "Sent")).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
