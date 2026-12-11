import { assertAttachmentAllowed } from "../sanitize/attachments.js";
import { pickBody, truncateBody } from "../sanitize/html.js";
import { applyBodyGate, assertNotBlocked, redactSearchHit } from "../sanitize/present.js";
import { messageId, wrapUntrustedEmail } from "../sanitize/untrusted.js";
import { assertRegularPath, requireSpecialPath, validateIds, validateMailboxPath } from "./manage.js";
import { selectThread, THREAD_SCAN_PER_FOLDER, type ThreadCandidate } from "./thread.js";
import { validateOutboundAttachments, type OutboundAttachment } from "./outbound-attachments.js";
import { specialPath } from "./manage.js";
import { parseUnsubscribeHeaders } from "./unsubscribe.js";
import { collectAddresses, replyTargets } from "./compose.js";
import {
  assertComposeBody,
  forwardSubject,
  generateMessageId,
  quoteOriginal,
  replySubject,
} from "./rfc822.js";
import type {
  AccountInfo,
  AttachmentMeta,
  ComposeInput,
  FolderInfo,
  ForwardInput,
  MailBackend,
  MessageBody,
  MessageChanges,
  MessageMeta,
  OutboundResult,
  ReplyInput,
  SearchQuery,
  ThreadResult,
} from "./types.js";

export type FakeMessage = {
  uid: number;
  folder: string;
  from: string;
  to: string;
  cc?: string;
  date: string;
  subject: string;
  plain?: string;
  html?: string;
  rfcMessageId?: string;
  inReplyTo?: string;
  references?: string;
  replyTo?: string;
  seen?: boolean;
  flagged?: boolean;
  headers?: string;
  attachments?: Array<{ filename: string; contentType: string; bytes: Buffer; part: string }>;
};

export class FakeMailBackend implements MailBackend {
  readonly sent: OutboundResult[] = [];
  private nextUid = 1000;

  constructor(
    private accounts: AccountInfo[],
    private readonly folders: Record<string, FolderInfo[]>,
    private readonly messages: Record<string, FakeMessage[]>,
  ) {
    for (const id of Object.keys(this.folders)) {
      const list = this.folders[id] ?? [];
      if (!list.some((f) => f.specialUse === "\\Drafts")) {
        list.push({ path: "Drafts", name: "Drafts", specialUse: "\\Drafts" });
      }
      if (!list.some((f) => f.specialUse === "\\Sent")) {
        list.push({ path: "Sent Messages", name: "Sent Messages", specialUse: "\\Sent" });
      }
      if (!list.some((f) => f.specialUse === "\\Trash")) {
        list.push({ path: "Trash", name: "Trash", specialUse: "\\Trash" });
      }
      this.folders[id] = list;
      this.messages[id] ??= [];
    }
  }

  listAccounts(): AccountInfo[] {
    return this.accounts;
  }

  reloadAccounts(): void {}

  unbindAccount(accountId: string): { id: string; address: string; cleared: string[] } {
    const acct = this.accounts.find((a) => a.id === accountId);
    if (!acct) throw new Error(`unknown account ${accountId}`);
    this.accounts = this.accounts.filter((a) => a.id !== accountId);
    delete this.folders[accountId];
    delete this.messages[accountId];
    return { id: acct.id, address: acct.address, cleared: acct.unbind_env ?? [] };
  }

  async listFolders(accountId: string): Promise<FolderInfo[]> {
    const list = this.folders[accountId];
    if (!list) throw new Error(`unknown account ${accountId}`);
    return list;
  }

  async search(query: SearchQuery): Promise<MessageMeta[]> {
    const msgs = this.messages[query.accountId] ?? [];
    await this.requireFolder(query.accountId, query.folder);
    const hit = msgs.filter((m) => {
      if (m.folder !== query.folder) return false;
      if (query.from && !m.from.includes(query.from)) return false;
      if (query.to && !m.to.includes(query.to)) return false;
      if (query.subject && !m.subject.includes(query.subject)) return false;
      if (query.since && m.date < query.since) return false;
      if (query.before && m.date >= query.before) return false;
      if (query.unseen && m.seen) return false;
      if (query.flagged !== undefined && Boolean(m.flagged) !== query.flagged) return false;
      if (query.hasAttachment !== undefined && ((m.attachments?.length ?? 0) > 0) !== query.hasAttachment) return false;
      return true;
    });
    return hit.sort((a, b) => b.uid - a.uid).slice(0, query.limit).map((m) =>
      redactSearchHit(
        {
          uid: m.uid,
          folder: m.folder,
          from: m.from,
          to: m.to,
          date: m.date,
          subject: m.subject,
          hasAttachment: (m.attachments?.length ?? 0) > 0,
        },
        query.accountId,
      ),
    );
  }

  async getMessage(accountId: string, folder: string, uid: number): Promise<MessageBody> {
    const msg = (this.messages[accountId] ?? []).find((m) => m.folder === folder && m.uid === uid);
    if (!msg) throw new Error(`message ${uid} not found in ${folder}`);
    const picked = pickBody(msg.plain, msg.html);
    const { text, truncated } = truncateBody(picked);
    const attachments: AttachmentMeta[] = (msg.attachments ?? []).map((a) => ({
      filename: a.filename,
      contentType: a.contentType,
      size: a.bytes.length,
      part: a.part,
    }));
    const id = messageId(accountId, folder, uid);
    return applyBodyGate(
      {
        uid,
        folder,
        from: msg.from,
        to: msg.to,
        cc: msg.cc,
        date: msg.date,
        subject: msg.subject,
        body: text,
        truncated,
        wrapped: wrapUntrustedEmail(id, text),
        attachments,
        rfcMessageId: msg.rfcMessageId,
        replyTo: msg.replyTo,
        inReplyTo: msg.inReplyTo,
        references: msg.references ?? msg.rfcMessageId,
      },
      accountId,
    );
  }

  async getThread(accountId: string, folder: string, uid: number, includeSent: boolean, limit: number): Promise<ThreadResult> {
    const account = this.requireAccount(accountId);
    const original = await this.getMessage(accountId, folder, uid);
    if (original.blocked) return { messages: [original], folders: [folder] };
    const sent = includeSent ? specialPath(account.provider, await this.listFolders(accountId), "\\Sent") : undefined;
    const folders = sent && sent !== folder ? [folder, sent] : [folder];
    const rows = this.messages[accountId] ?? [];
    const scan = folders.flatMap((path) => rows.filter((m) => m.folder === path).sort((a, b) => b.uid - a.uid).slice(0, THREAD_SCAN_PER_FOLDER));
    const start = rows.find((m) => m.uid === uid && m.folder === folder);
    if (!start) throw new Error("anchor message not found");
    if (!scan.includes(start)) scan.push(start);
    function candidate(msg: FakeMessage): ThreadCandidate {
      return { uid: msg.uid, folder: msg.folder, date: msg.date, subject: msg.subject, messageId: msg.rfcMessageId,
        inReplyTo: msg.inReplyTo, references: msg.references, participants: [msg.from, msg.to, msg.cc].flatMap((value) => { try { return collectAddresses(value); } catch { return []; } }) };
    }
    const selected = selectThread(candidate(start), scan.map(candidate), limit);
    const messages = await Promise.all(selected.map((m) => this.getMessage(accountId, m.folder, m.uid)));
    return { messages, folders };
  }

  private async requireFolder(accountId: string, path: string): Promise<void> {
    validateMailboxPath(path);
    if (!(await this.listFolders(accountId)).some((f) => f.path === path)) throw new Error("folder does not exist");
  }

  async batchGetMessages(accountId: string, folder: string, uids: number[]): Promise<{ messages: MessageBody[]; missing: number[] }> {
    await this.requireFolder(accountId, folder);
    const messages: MessageBody[] = [];
    const missing: number[] = [];
    for (const uid of validateIds(uids)) {
      if ((this.messages[accountId] ?? []).some((m) => m.folder === folder && m.uid === uid)) messages.push(await this.getMessage(accountId, folder, uid));
      else missing.push(uid);
    }
    return { messages, missing };
  }

  async folderCounts(accountId: string, folder: string): Promise<{ total: number; unread: number }> {
    await this.requireFolder(accountId, folder);
    const messages = (this.messages[accountId] ?? []).filter((m) => m.folder === folder);
    return { total: messages.length, unread: messages.filter((m) => !m.seen).length };
  }

  private async selected(accountId: string, folder: string, uids: number[]): Promise<FakeMessage[]> {
    await this.requireFolder(accountId, folder);
    const ids = validateIds(uids);
    return ids.map((uid) => {
      const m = (this.messages[accountId] ?? []).find((m) => m.folder === folder && m.uid === uid);
      if (!m) throw new Error("one or more UIDs no longer exist in the source folder");
      return m;
    });
  }

  async setFlag(accountId: string, folder: string, uids: number[], flag: "\\Seen" | "\\Flagged", value: boolean): Promise<MessageChanges> {
    const messages = await this.selected(accountId, folder, uids);
    for (const m of messages) {
      if (flag === "\\Seen") m.seen = value;
      else m.flagged = value;
    }
    return { folder, uids: messages.map((m) => m.uid) };
  }

  async transfer(accountId: string, folder: string, uids: number[], action: "copy" | "move" | "archive" | "trash", destination?: string): Promise<MessageChanges> {
    const acct = this.requireAccount(accountId);
    const boxes = await this.listFolders(accountId);
    const target = action === "trash" ? requireSpecialPath(acct.provider, boxes, "\\Trash")
      : action === "archive" ? requireSpecialPath(acct.provider, boxes, "\\Archive") : destination;
    if (!target || target === folder) throw new Error("source and destination must differ");
    await this.requireFolder(accountId, target);
    const messages = await this.selected(accountId, folder, uids);
    const map: Record<number, number> = {};
    for (const m of messages) {
      const newUid = this.allocateUid(accountId);
      map[m.uid] = newUid;
      if (action === "copy") (this.messages[accountId] ??= []).push({ ...m, folder: target, uid: newUid });
      else { m.folder = target; m.uid = newUid; }
    }
    return { folder, uids: uids.filter((u, i) => uids.indexOf(u) === i), destination: target, destinationUids: map };
  }

  async permanentDelete(accountId: string, folder: string, uids: number[]): Promise<MessageChanges> {
    const folders = await this.listFolders(accountId);
    if (!folders.some((f) => f.path === folder && f.specialUse === "\\Trash")) throw new Error("permanent deletion requires the server-marked Trash folder");
    const messages = await this.selected(accountId, folder, uids);
    this.messages[accountId] = (this.messages[accountId] ?? []).filter((m) => !messages.includes(m));
    return { folder, uids: messages.map((m) => m.uid) };
  }

  async createFolder(accountId: string, path: string): Promise<{ path: string }> {
    validateMailboxPath(path);
    const boxes = await this.listFolders(accountId);
    if (boxes.some((f) => f.path === path) || path.toUpperCase() === "INBOX") throw new Error("folder already exists");
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      if (!boxes.some((f) => f.path === parent)) boxes.push({ path: parent, name: parts[i - 1] ?? parent });
    }
    return { path };
  }

  async renameFolder(accountId: string, path: string, destination: string): Promise<{ path: string; destination: string }> {
    validateMailboxPath(destination);
    const boxes = await this.listFolders(accountId);
    assertRegularPath(this.requireAccount(accountId).provider, boxes, path);
    if (boxes.some((f) => f.path === destination) || destination.toUpperCase() === "INBOX") throw new Error("destination already exists");
    for (const f of boxes) if (f.path === path || f.path.startsWith(path + "/")) {
      f.path = destination + f.path.slice(path.length);
      f.name = f.path.split("/").at(-1) ?? f.path;
    }
    for (const m of this.messages[accountId] ?? []) if (m.folder === path || m.folder.startsWith(path + "/")) m.folder = destination + m.folder.slice(path.length);
    return { path, destination };
  }

  async deleteFolder(accountId: string, path: string): Promise<{ path: string }> {
    const boxes = await this.listFolders(accountId);
    assertRegularPath(this.requireAccount(accountId).provider, boxes, path);
    if (boxes.some((f) => f.path.startsWith(path + "/")) || (await this.folderCounts(accountId, path)).total !== 0) throw new Error("only an empty folder without subfolders can be deleted");
    this.folders[accountId] = boxes.filter((f) => f.path !== path);
    return { path };
  }

  async listDrafts(accountId: string, limit: number): Promise<{ folder: string; messages: MessageMeta[] }> {
    const folder = requireSpecialPath(this.requireAccount(accountId).provider, await this.listFolders(accountId), "\\Drafts");
    return { folder, messages: await this.search({ accountId, folder, limit }) };
  }

  async updateDraft(input: ComposeInput, uid: number): Promise<OutboundResult> {
    const folder = (await this.listDrafts(input.accountId, 1)).folder;
    const [draft] = await this.selected(input.accountId, folder, [uid]);
    assertNotBlocked(await this.getMessage(input.accountId, folder, uid), "update");
    requireSpecialPath(this.requireAccount(input.accountId).provider, await this.listFolders(input.accountId), "\\Trash");
    const next = await this.saveDraft({ ...input, attachments: input.attachments ?? draft?.attachments, inReplyTo: draft?.inReplyTo, references: draft?.references });
    await this.transfer(input.accountId, folder, [uid], "trash");
    return next;
  }

  async deleteDraft(accountId: string, uid: number): Promise<MessageChanges> {
    const folder = (await this.listDrafts(accountId, 1)).folder;
    return this.transfer(accountId, folder, [uid], "trash");
  }

  async unsubscribeHeaders(accountId: string, folder: string, uid: number): Promise<{ urls: string[]; oneClick: boolean }> {
    assertNotBlocked(await this.getMessage(accountId, folder, uid), "read unsubscribe headers on");
    const [msg] = await this.selected(accountId, folder, [uid]);
    return parseUnsubscribeHeaders(msg?.headers ?? "");
  }

  async listAttachments(accountId: string, folder: string, uid: number): Promise<AttachmentMeta[]> {
    const msg = await this.getMessage(accountId, folder, uid);
    if (msg.blocked) throw new Error(`refusing to list attachments on a ${msg.blockedClass} message`);
    return msg.attachments;
  }

  async getAttachment(
    accountId: string,
    folder: string,
    uid: number,
    part: string,
  ): Promise<{ filename: string; contentType: string; bytes: Buffer }> {
    const gated = await this.getMessage(accountId, folder, uid);
    if (gated.blocked) throw new Error(`refusing to download attachments on a ${gated.blockedClass} message`);
    const msg = (this.messages[accountId] ?? []).find((m) => m.folder === folder && m.uid === uid);
    const att = msg?.attachments?.find((a) => a.part === part);
    if (!att) throw new Error(`attachment part ${part} not found`);
    assertAttachmentAllowed(att.filename, att.bytes.length);
    return { filename: att.filename, contentType: att.contentType, bytes: att.bytes };
  }

  async check(): Promise<{ id: string; ok: boolean; error?: string }[]> {
    return this.accounts.map((a) => ({ id: a.id, ok: true }));
  }

  async saveDraft(input: ComposeInput): Promise<OutboundResult> {
    return this.putDraft(input.accountId, input.to, input.cc ?? [], input.subject, input.body, input.attachments, input.inReplyTo, input.references);
  }

  async saveReplyDraft(input: ReplyInput): Promise<OutboundResult> {
    const acct = this.requireAccount(input.accountId);
    const orig = await this.getMessage(input.accountId, input.folder, input.uid);
    assertNotBlocked(orig, "reply");
    const targets = replyTargets({
      self: acct.address,
      from: orig.from,
      replyTo: orig.replyTo,
      to: orig.to,
      cc: orig.cc,
      replyAll: input.replyAll === true,
    });
    const body = `${input.body.trim()}\n\n${quoteOriginal(orig.from, orig.date, orig.body)}`;
    return this.putDraft(input.accountId, targets.to, targets.cc, replySubject(orig.subject), body, input.attachments, orig.rfcMessageId, orig.references);
  }

  async sendEmail(input: ComposeInput): Promise<OutboundResult> {
    return this.recordSend(input.accountId, input.to, input.cc ?? [], input.subject, input.body, input.attachments);
  }

  async sendReply(input: ReplyInput): Promise<OutboundResult> {
    const acct = this.requireAccount(input.accountId);
    const orig = await this.getMessage(input.accountId, input.folder, input.uid);
    assertNotBlocked(orig, "reply");
    const targets = replyTargets({
      self: acct.address,
      from: orig.from,
      replyTo: orig.replyTo,
      to: orig.to,
      cc: orig.cc,
      replyAll: input.replyAll === true,
    });
    const body = `${input.body.trim()}\n\n${quoteOriginal(orig.from, orig.date, orig.body)}`;
    return this.recordSend(input.accountId, targets.to, targets.cc, replySubject(orig.subject), body, input.attachments);
  }

  async sendForward(input: ForwardInput): Promise<OutboundResult> {
    const orig = await this.getMessage(input.accountId, input.folder, input.uid);
    assertNotBlocked(orig, "forward");
    const quoted = quoteOriginal(orig.from, orig.date, orig.body);
    const body = input.comment?.trim() ? `${input.comment.trim()}\n\n${quoted}` : quoted;
    return this.recordSend(
      input.accountId,
      input.to,
      input.cc ?? [],
      forwardSubject(orig.subject),
      body,
      input.attachments,
    );
  }

  async readDraftForSend(accountId: string, uid: number): Promise<ComposeInput> {
    const { folder } = await this.listDrafts(accountId, 1);
    const orig = await this.getMessage(accountId, folder, uid);
    assertNotBlocked(orig, "send");
    if (orig.truncated) throw new Error("draft body was truncated; edit or send it in your mail client");
    const to = collectAddresses(orig.to);
    const cc = collectAddresses(orig.cc);
    if (!to.length) throw new Error("draft has no To header");
    const [draft] = await this.selected(accountId, folder, [uid]);
    const attachments = draft?.attachments?.map(({ filename, contentType, bytes }) => ({ filename, contentType, bytes: Buffer.from(bytes) })) ?? [];
    validateOutboundAttachments(attachments);
    return { accountId, to, cc, subject: orig.subject || "(no subject)", body: orig.body, attachments,
      inReplyTo: orig.inReplyTo, references: orig.references };
  }

  private requireAccount(id: string): AccountInfo {
    const acct = this.accounts.find((a) => a.id === id);
    if (!acct) throw new Error(`unknown account ${id}`);
    return acct;
  }

  private allocateUid(accountId: string): number {
    while ((this.messages[accountId] ?? []).some((m) => m.uid === this.nextUid)) this.nextUid++;
    return this.nextUid++;
  }

  private putDraft(
    accountId: string,
    to: string[],
    cc: string[],
    subject: string,
    body: string,
    attachments?: OutboundAttachment[],
    inReplyTo?: string,
    references?: string,
  ): OutboundResult {
    this.requireAccount(accountId);
    assertComposeBody(body);
    if (attachments) validateOutboundAttachments(attachments);
    const folder = requireSpecialPath(this.requireAccount(accountId).provider, this.folders[accountId] ?? [], "\\Drafts");
    const uid = this.allocateUid(accountId);
    const mid = generateMessageId("qq.com");
    (this.messages[accountId] ??= []).push({
      uid,
      folder,
      from: this.requireAccount(accountId).address,
      to: to.join(", "),
      cc: cc.join(", "),
      date: new Date().toISOString(),
      subject,
      plain: body,
      rfcMessageId: mid,
      inReplyTo,
      references,
      attachments: attachments?.map((a, idx) => ({ ...a, bytes: Buffer.from(a.bytes), part: String(idx + 2) })),
    });
    return { folder, uid, messageId: mid, to, cc, subject };
  }

  private recordSend(
    accountId: string,
    to: string[],
    cc: string[],
    subject: string,
    body: string,
    attachments?: OutboundAttachment[],
  ): OutboundResult {
    this.requireAccount(accountId);
    assertComposeBody(body);
    if (attachments) validateOutboundAttachments(attachments);
    const result: OutboundResult = {
      messageId: generateMessageId("qq.com"),
      to,
      cc,
      subject,
      sentCopied: true,
    };
    this.sent.push(result);
    return result;
  }
}
