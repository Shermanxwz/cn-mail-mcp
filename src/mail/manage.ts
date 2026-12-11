import { specialFolderFallbacks, type SpecialFolderUse } from "../config/presets.js";
import type { FolderInfo } from "./types.js";

export const MAX_BATCH = 20;
const SPECIAL: SpecialFolderUse[] = ["\\Inbox", "\\Sent", "\\Drafts", "\\Archive", "\\Junk", "\\Trash"];

export function validateIds(uids: number[]): number[] {
  if (uids.length < 1 || uids.length > MAX_BATCH || uids.some((u) => !Number.isInteger(u) || u < 1 || u > 0xffffffff)) {
    throw new Error("provide 1–20 valid IMAP UIDs");
  }
  return [...new Set(uids)];
}

export function validateMailboxPath(path: string): void {
  if (!path.trim() || path.length > 512 || /[\u0000-\u001F\u007F]/u.test(path)) throw new Error("invalid IMAP folder path");
}

export function specialPath(provider: string, folders: FolderInfo[], use: SpecialFolderUse): string | undefined {
  if (use === "\\Inbox") return folders.find((f) => f.path.toUpperCase() === "INBOX")?.path;
  const uses = use === "\\Archive" && provider === "gmail" ? [use, "\\All"] : [use];
  const marked = folders.filter((f) => uses.includes(f.specialUse ?? ""));
  if (marked.length > 1) throw new Error("more than one folder has the requested special-use flag");
  if (marked.length === 1) return marked[0]?.path;
  for (const name of specialFolderFallbacks(provider, use)) {
    const f = folders.find((b) => !b.specialUse && b.path.toLowerCase() === name.toLowerCase());
    if (f) return f.path;
  }
  return undefined;
}

export function requireSpecialPath(provider: string, folders: FolderInfo[], use: SpecialFolderUse): string {
  const result = specialPath(provider, folders, use);
  if (!result) throw new Error(`no ${use} folder on this mailbox; no changes made`);
  return result;
}

export function assertRegularPath(provider: string, folders: FolderInfo[], path: string): void {
  validateMailboxPath(path);
  const folder = folders.find((f) => f.path === path);
  if (!folder) throw new Error("folder does not exist");
  if (folder.specialUse || SPECIAL.some((use) => specialPath(provider, folders, use) === path)) {
    throw new Error("special-use folders cannot be renamed or deleted");
  }
}
