import type { ImapFlow } from "imapflow";
import { THREAD_SCAN_PER_FOLDER, type ThreadCandidate } from "../mail/thread.js";

const HEADER_MAX = 16_384;
const query = {
  uid: true,
  envelope: true,
  internalDate: true,
  headers: ["Message-ID", "In-Reply-To", "References"],
};

function threadHeaders(raw?: Buffer): Map<string, string> {
  const headers = new Map<string, string>();
  if (!raw || raw.length > HEADER_MAX) return headers;
  let name: string | undefined;
  for (const line of raw.toString("utf8").split(/\r?\n/)) {
    if (!line) break;
    if (/^[\t ]/.test(line)) {
      if (name) headers.set(name, `${headers.get(name) ?? ""} ${line.trim()}`);
      continue;
    }
    const colon = line.indexOf(":");
    const key = colon > 0 ? line.slice(0, colon).toLowerCase() : "";
    name = ["message-id", "in-reply-to", "references"].includes(key) && !headers.has(key) ? key : undefined;
    if (name) headers.set(name, line.slice(colon + 1).trim());
  }
  return headers;
}

function dateValue(raw: string | Date | undefined): string | undefined {
  if (!raw) return undefined;
  const d = raw instanceof Date ? raw : new Date(raw);
  return Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
}

type ScanClient = Pick<ImapFlow, "mailbox" | "fetch" | "fetchOne">;
type Fetched = Awaited<ReturnType<ImapFlow["fetchOne"]>>;

function candidate(folder: string, msg: Exclude<Fetched, false | undefined>): ThreadCandidate {
  const env = msg.envelope;
  const headers = threadHeaders(msg.headers);
  return {
    uid: msg.uid,
    folder,
    date: dateValue(env?.date) ?? dateValue(msg.internalDate),
    subject: env?.subject,
    messageId: env?.messageId || headers.get("message-id"),
    inReplyTo: env?.inReplyTo || headers.get("in-reply-to"),
    references: headers.get("references"),
    participants: [...(env?.from ?? []), ...(env?.to ?? []), ...(env?.cc ?? [])].flatMap((entry) => entry.address ? [entry.address] : []),
  };
}

/** Caller must hold a read-only mailbox lock. Only metadata and selective PEEK headers are read. */
export async function collectThreadCandidates(client: ScanClient, folder: string, anchorUid?: number): Promise<ThreadCandidate[]> {
  const count = client.mailbox ? client.mailbox.exists : 0;
  const out: ThreadCandidate[] = [];
  if (count > 0) {
    // Sequence range avoids materializing an unbounded UID SEARCH response.
    const start = Math.max(1, count - THREAD_SCAN_PER_FOLDER + 1);
    for await (const row of client.fetch(`${start}:${count}`, query)) {
      if (out.length >= THREAD_SCAN_PER_FOLDER) break;
      out.push(candidate(folder, row));
    }
  }
  if (anchorUid !== undefined && !out.some((row) => row.uid === anchorUid)) {
    const row = await client.fetchOne(String(anchorUid), query, { uid: true });
    if (row) out.push(candidate(folder, row));
  }
  return out;
}
