import { describe, expect, it, vi } from "vitest";
import { resolvePreset } from "../config/presets.js";
import type { Account } from "../config/accounts.js";
import { ImapMailBackend } from "./client.js";

const preset = resolvePreset("me@gmail.com");
const account = { id: "mail", address: "me@gmail.com", host: preset.host, preset } as Account;
const box = (path: string, specialUse?: string) => ({ path, name: path, flags: new Set(), specialUse });
function backend() {
  const client = {
    capabilities: new Map([["UIDPLUS", true], ["MOVE", true], ["X-GM-EXT-1", true]]),
    list: vi.fn(async () => [box("INBOX", "\\Inbox"), box("[Gmail]/Trash", "\\Trash"), box("[Gmail]/All Mail", "\\All"), box("Trash"), box("Projects")]),
    getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
    search: vi.fn().mockResolvedValue([9]),
    messageDelete: vi.fn().mockResolvedValue(true),
    messageMove: vi.fn().mockResolvedValue({ uidMap: new Map([[9, 30]]) }),
    messageCopy: vi.fn().mockResolvedValue({ uidMap: new Map([[9, 30]]) }),
    messageFlagsRemove: vi.fn().mockResolvedValue(true),
    fetchOne: vi.fn(),
    status: vi.fn().mockResolvedValue({ messages: 3, unseen: 2 }),
  };
  const mail = new ImapMailBackend([account]);
  Object.defineProperty(mail, "withConnection", { value: async (_: Account, run: (c: typeof client) => Promise<unknown>) => run(client) });
  return { mail, client };
}

describe("IMAP write safety", () => {
  it("requires server-classified Trash and UIDPLUS for exact UIDs", async () => {
    const { mail, client } = backend();
    await expect(mail.permanentDelete("mail", "Trash", [9])).rejects.toThrow(/server-marked Trash/);
    client.capabilities.delete("UIDPLUS");
    await expect(mail.permanentDelete("mail", "[Gmail]/Trash", [9])).rejects.toThrow(/scoped UID EXPUNGE/);
    expect(client.messageDelete).not.toHaveBeenCalled();
    client.capabilities.set("UIDPLUS", true);
    client.search.mockResolvedValueOnce([9]).mockResolvedValueOnce([]);
    await expect(mail.permanentDelete("mail", "[Gmail]/Trash", [9, 9])).resolves.toEqual({ folder: "[Gmail]/Trash", uids: [9] });
    expect(client.messageDelete).toHaveBeenCalledWith([9], { uid: true });
  });

  it("copies from a read-only source, refuses unsafe MOVE fallback and uses Gmail labels for archive", async () => {
    const { mail, client } = backend();
    await expect(mail.transfer("mail", "INBOX", [9], "copy", "Projects")).resolves.toMatchObject({ destinationUids: { 9: 30 } });
    expect(client.getMailboxLock).toHaveBeenCalledWith("INBOX", { readOnly: true });
    expect(client.messageCopy).toHaveBeenCalledWith([9], "Projects", { uid: true });
    client.capabilities.delete("MOVE");
    await expect(mail.transfer("mail", "INBOX", [9], "trash")).rejects.toThrow(/native UID MOVE/);
    expect(client.messageMove).not.toHaveBeenCalled();
    await expect(mail.transfer("mail", "INBOX", [9], "archive")).resolves.toMatchObject({ destination: "[Gmail]/All Mail" });
    expect(client.messageFlagsRemove).toHaveBeenCalledWith([9], ["\\Inbox"], { uid: true, useLabels: true });
  });

  it("uses one read-only lock for a batch and does not fetch sensitive bodies", async () => {
    const { mail, client } = backend();
    client.fetchOne.mockResolvedValueOnce({ envelope: { subject: "Login code: 123456" } }).mockResolvedValueOnce(false);
    const result = await mail.batchGetMessages("mail", "INBOX", [9, 19, 9]);
    expect(result.missing).toEqual([19]);
    expect(result.messages).toMatchObject([{ uid: 9, blocked: true, body: "" }]);
    expect(client.getMailboxLock).toHaveBeenCalledTimes(1);
    expect(client.getMailboxLock).toHaveBeenCalledWith("INBOX", { readOnly: true });
    expect(client.fetchOne).toHaveBeenCalledTimes(2);
    expect(client.fetchOne).toHaveBeenCalledWith("9", { envelope: true, uid: true }, { uid: true });
    await expect(mail.folderCounts("mail", "INBOX")).resolves.toEqual({ total: 3, unread: 2 });
  });
});
