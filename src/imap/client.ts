import { ImapFlow } from "imapflow";
import { loadAccounts, publicAccountView, unbindAccount, type Account } from "../config/accounts.js";
import { loadDotEnv } from "../config/dotenv.js";
import { resolveMailProxyUrl } from "../config/proxy.js";
import { assertPublicMailHost, type SpecialFolderUse } from "../config/presets.js";
import { logError, logInfo, logWarn, scrubSecrets } from "../log.js";
import { collectAddresses, replyTargets } from "../mail/compose.js";
import { assertRegularPath, requireSpecialPath, specialPath, validateIds, validateMailboxPath } from "../mail/manage.js";
import { MAX_OUTBOUND_BYTES, MAX_OUTBOUND_FILES, validateOutboundAttachments, type OutboundAttachment } from "../mail/outbound-attachments.js";
import { selectThread, type ThreadCandidate } from "../mail/thread.js";
import { collectThreadCandidates } from "./thread.js";
import { parseUnsubscribeHeaders } from "../mail/unsubscribe.js";
import { attachmentNodes, textParts, type MimeNode } from "../mail/mime.js";
import {
  assertComposeBody,
  buildRfc822,
  forwardSubject,
  generateMessageId,
  quoteOriginal,
  replySubject,
} from "../mail/rfc822.js";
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
} from "../mail/types.js";
import { assertAttachmentAllowed, MAX_ATTACHMENT_BYTES } from "../sanitize/attachments.js";
import { DEFAULT_BODY_LIMIT, pickBody, truncateBody } from "../sanitize/html.js";
import { applyBodyGate, assertNotBlocked, blockedStub, redactSearchHit } from "../sanitize/present.js";
import { classifyEnvelope } from "../sanitize/sensitive.js";
import { messageId, wrapUntrustedEmail } from "../sanitize/untrusted.js";
import { SERVER_VERSION } from "../runtime.js";
import { sendSmtp } from "../smtp/client.js";
import { toImapSearch } from "./search.js";

const MAX_FOLDERS = 200;
const MAX_SEARCH_SCAN = 1000;
const IMAP_IDLE_MS = 45_000;

function scrubbedError(err: unknown, secrets: Array<string | undefined>): Error {
  const message = err instanceof Error ? err.message : String(err);
  return new Error(scrubSecrets(message, secrets));
}

function imapUsable(client: ImapFlow): boolean {
  return Boolean(client.usable);
}

function envelopeAddr(
  list: Array<{ address?: string; name?: string }> | undefined,
): string | undefined {
  if (!list?.length) return undefined;
  return list
    .map((a) => a.address)
    .filter(Boolean)
    .join(", ");
}

function domainOfAddress(address: string): string {
  const at = address.lastIndexOf("@");
  return at > 0 ? address.slice(at + 1) : "localhost";
}

export class ImapMailBackend implements MailBackend {
  private readonly slots = new Map<
    string,
    { client: ImapFlow; timer?: ReturnType<typeof setTimeout> }
  >();
  private readonly tails = new Map<string, Promise<unknown>>();

  constructor(private accounts: Account[]) {}

  listAccounts(): AccountInfo[] {
    return this.accounts.map(publicAccountView);
  }

  reloadAccounts(): void {
    loadDotEnv();
    const next = loadAccounts({ allowEmpty: true });
    const nextById = new Map(next.map((a) => [a.id, a]));
    for (const id of [...this.slots.keys()]) {
      const neu = nextById.get(id);
      const old = this.accounts.find((a) => a.id === id);
      if (!neu || !old || neu.address !== old.address || neu.host !== old.host || neu.authCode !== old.authCode) {
        void this.drop(id);
      }
    }
    this.accounts = next;
  }

  unbindAccount(accountId: string): { id: string; address: string; cleared: string[] } {
    const acct = this.account(accountId);
    const { cleared } = unbindAccount(acct);
    void this.drop(accountId);
    this.reloadAccounts();
    return { id: acct.id, address: acct.address, cleared };
  }

  private account(id: string): Account {
    const found = this.accounts.find((a) => a.id === id);
    if (!found) throw new Error(`unknown account ${id}`);
    return found;
  }

  private createClient(account: Account): ImapFlow {
    const proxy = resolveMailProxyUrl();
    const username = account.preset.provider === "icloud" && account.host.toLowerCase() === "imap.mail.me.com"
      ? account.address.split("@")[0] || account.address
      : account.address;
    const client = new ImapFlow({
      host: account.host,
      port: account.port,
      secure: true,
      auth: { user: username, pass: account.authCode },
      logger: false,
      disableAutoIdle: true,
      disableIMAP4rev2: account.preset.disableImap4rev2,
      clientInfo: account.sendImapId
        ? { name: "cn-mail-mcp", version: SERVER_VERSION, vendor: "cn-mail-mcp" }
        : undefined,
      tls: { minVersion: "TLSv1.2", rejectUnauthorized: true },
      ...(proxy ? { proxy } : {}),
    });
    client.on("error", (err) => {
      logError("imap.error", scrubbedError(err, [account.authCode]), {
        accountId: account.id,
        host: account.host,
      });
      void this.drop(account.id);
    });
    return client;
  }

  private async withConnection<T>(account: Account, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    const prev = this.tails.get(account.id) ?? Promise.resolve();
    let unlock: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    this.tails.set(
      account.id,
      prev.then(() => held).catch(() => undefined),
    );
    await prev.catch(() => undefined);
    try {
      const client = await this.acquire(account);
      return await fn(client);
    } catch (err) {
      await this.drop(account.id);
      throw scrubbedError(err, [account.authCode]);
    } finally {
      this.armIdle(account.id);
      unlock();
    }
  }

  private async acquire(account: Account): Promise<ImapFlow> {
    const existing = this.slots.get(account.id);
    if (existing?.timer) {
      clearTimeout(existing.timer);
      existing.timer = undefined;
    }
    if (existing && imapUsable(existing.client)) return existing.client;
    await this.drop(account.id);
    const proxy = resolveMailProxyUrl();
    await assertPublicMailHost(account.host, undefined, { viaProxy: Boolean(proxy) });
    const client = this.createClient(account);
    await client.connect();
    this.slots.set(account.id, { client });
    return client;
  }

  private armIdle(accountId: string): void {
    const slot = this.slots.get(accountId);
    if (!slot) return;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = setTimeout(() => {
      void this.drop(accountId);
    }, IMAP_IDLE_MS);
    slot.timer.unref?.();
  }

  private async drop(accountId: string): Promise<void> {
    const slot = this.slots.get(accountId);
    if (!slot) return;
    this.slots.delete(accountId);
    if (slot.timer) clearTimeout(slot.timer);
    try {
      await slot.client.logout();
    } catch (err) {
      logWarn("imap.logout_failed", { accountId });
      const code = this.accounts.find((a) => a.id === accountId)?.authCode;
      logError("imap.logout", scrubbedError(err, [code]), { accountId });
    }
  }

  private async withMailbox<T>(
    account: Account,
    folder: string,
    fn: (client: ImapFlow) => Promise<T>,
    readOnly = true,
  ): Promise<T> {
    validateMailboxPath(folder);
    return this.withConnection(account, async (client) => {
      const lock = await client.getMailboxLock(folder, { readOnly });
      try {
        return await fn(client);
      } finally {
        lock.release();
      }
    });
  }

  private async specialUsePath(client: ImapFlow, account: Account, use: SpecialFolderUse): Promise<string> {
    return requireSpecialPath(account.preset.provider, await client.list(), use);
  }

  async listFolders(accountId: string): Promise<FolderInfo[]> {
    const account = this.account(accountId);
    return this.withConnection(account, async (client) => {
      const boxes = await client.list();
      return boxes.slice(0, MAX_FOLDERS).map((b) => ({
        path: b.path,
        name: b.name,
        specialUse: b.specialUse || undefined,
      }));
    });
  }

  async search(query: SearchQuery): Promise<MessageMeta[]> {
    const account = this.account(query.accountId);
    const criteria = toImapSearch(query);
    return this.withMailbox(account, query.folder, async (client) => {
      const uids = await client.search(criteria, { uid: true });
      const list = Array.isArray(uids) ? uids : [];
      const sliced = list.slice(query.hasAttachment === undefined ? -query.limit : -MAX_SEARCH_SCAN);
      if (sliced.length === 0) return [];
      const out: MessageMeta[] = [];
      for await (const msg of client.fetch(
        sliced,
        { envelope: true, bodyStructure: true, uid: true },
        { uid: true },
      )) {
        const atts = attachmentNodes(msg.bodyStructure as MimeNode | undefined);
        if (query.hasAttachment !== undefined && (atts.length > 0) !== query.hasAttachment) continue;
        const env = msg.envelope;
        out.push(
          redactSearchHit(
            {
              uid: msg.uid,
              folder: query.folder,
              from: envelopeAddr(env?.from),
              to: envelopeAddr(env?.to),
              date: env?.date ? new Date(env.date).toISOString() : undefined,
              subject: env?.subject,
              hasAttachment: atts.length > 0,
            },
            query.accountId,
          ),
        );
      }
      return out.sort((a, b) => b.uid - a.uid).slice(0, query.limit);
    });
  }

  async getMessage(accountId: string, folder: string, uid: number): Promise<MessageBody> {
    const account = this.account(accountId);
    return this.withMailbox(account, folder, async (client) => {
      const result = await this.readMessage(client, accountId, folder, uid);
      if (!result) throw new Error(`message ${uid} not found in ${folder}`);
      return result;
    });
  }

  private async readMessage(client: ImapFlow, accountId: string, folder: string, uid: number): Promise<MessageBody | undefined> {
    const envMsg = await client.fetchOne(String(uid), { envelope: true, uid: true }, { uid: true });
    if (!envMsg) return undefined;
    const env = envMsg.envelope;
    const from = envelopeAddr(env?.from);
    const date = env?.date ? new Date(env.date).toISOString() : undefined;
    const envCls = classifyEnvelope(from, env?.subject);
    if (envCls) {
      logInfo("mail.blocked", { accountId, uid, class: envCls, stage: "envelope" });
      return blockedStub(uid, folder, from, date, envCls);
    }

    const msg = await client.fetchOne(
      String(uid),
      { envelope: true, bodyStructure: true, uid: true },
      { uid: true },
    );
    if (!msg) throw new Error(`message ${uid} not found in ${folder}`);
    const structure = msg.bodyStructure as MimeNode | undefined;
    const parts = textParts(structure);
    let plain: string | undefined;
    let html: string | undefined;
    let downloadClipped = false;
    if (parts.plain) {
      const downloaded = await client.download(String(uid), parts.plain.part, {
        uid: true,
        maxBytes: DEFAULT_BODY_LIMIT + 1,
      });
      const bytes = await streamToBuffer(downloaded.content, DEFAULT_BODY_LIMIT + 1);
      downloadClipped ||= bytes.length > DEFAULT_BODY_LIMIT;
      plain = bytes.subarray(0, DEFAULT_BODY_LIMIT).toString("utf8");
    }
    if (parts.html) {
      const downloaded = await client.download(String(uid), parts.html.part, {
        uid: true,
        maxBytes: DEFAULT_BODY_LIMIT + 1,
      });
      const bytes = await streamToBuffer(downloaded.content, DEFAULT_BODY_LIMIT + 1);
      downloadClipped ||= bytes.length > DEFAULT_BODY_LIMIT;
      html = bytes.subarray(0, DEFAULT_BODY_LIMIT).toString("utf8");
    }
    const picked = pickBody(plain, html);
    const { text, truncated } = truncateBody(picked);
    const attachments = attachmentNodes(structure).map((a) => ({
      filename: a.filename,
      contentType: a.contentType,
      size: a.size,
      part: a.part,
    }));
    const id = messageId(accountId, folder, uid);
    const fullEnv = msg.envelope;
    const rfcMessageId = fullEnv?.messageId || undefined;
    const inReplyTo = fullEnv?.inReplyTo || undefined;
    return applyBodyGate(
      {
        uid,
        folder,
        from,
        to: envelopeAddr(fullEnv?.to),
        cc: envelopeAddr(fullEnv?.cc),
        date,
        subject: fullEnv?.subject,
        body: text,
        truncated: truncated || downloadClipped,
        wrapped: wrapUntrustedEmail(id, text),
        attachments,
        rfcMessageId,
        replyTo: envelopeAddr(fullEnv?.replyTo),
        inReplyTo,
        references: [inReplyTo, rfcMessageId].filter(Boolean).join(" ") || undefined,
      },
      accountId,
    );
  }

  async getThread(accountId: string, folder: string, uid: number, includeSent: boolean, limit: number): Promise<ThreadResult> {
    const account = this.account(accountId);
    const original = await this.getMessage(accountId, folder, uid);
    if (original.blocked) return { messages: [original], folders: [folder] };
    const folders = [folder];
    if (includeSent) {
      const sent = await this.withConnection(account, async (client) =>
        specialPath(account.preset.provider, await client.list(), "\\Sent"),
      );
      if (sent && sent !== folder) folders.push(sent);
    }
    const candidates: ThreadCandidate[] = [];
    for (const path of folders) {
      candidates.push(...await this.withMailbox(account, path, (client) =>
        collectThreadCandidates(client, path, path === folder ? uid : undefined),
      ));
    }
    const anchor = candidates.find((m) => m.uid === uid && m.folder === folder);
    if (!anchor) throw new Error("anchor message no longer exists in the folder");
    const selected = selectThread(anchor, candidates, limit);
    const byFolder = new Map<string, Map<number, MessageBody>>();
    for (const path of folders) {
      const ids = selected.filter((m) => m.folder === path && !(m.folder === folder && m.uid === uid)).map((m) => m.uid);
      if (!ids.length) continue;
      const map = new Map<number, MessageBody>();
      // Reuse one read-only lock per folder, even when thread limit exceeds batch-tool limit.
      await this.withMailbox(account, path, async (client) => {
        for (const id of ids) {
          const msg = await this.readMessage(client, accountId, path, id);
          if (msg) map.set(msg.uid, msg);
        }
      });
      byFolder.set(path, map);
    }
    const messages = selected.flatMap((m) => {
      const row = m.folder === folder && m.uid === uid ? original : byFolder.get(m.folder)?.get(m.uid);
      return row ? [row] : [];
    });
    return { messages, folders };
  }

  async batchGetMessages(accountId: string, folder: string, uids: number[]): Promise<{ messages: MessageBody[]; missing: number[] }> {
    return this.withMailbox(this.account(accountId), folder, async (client) => {
      const messages: MessageBody[] = [];
      const missing: number[] = [];
      for (const uid of validateIds(uids)) {
        const msg = await this.readMessage(client, accountId, folder, uid);
        if (msg) messages.push(msg);
        else missing.push(uid);
      }
      return { messages, missing };
    });
  }

  async folderCounts(accountId: string, folder: string): Promise<{ total: number; unread: number }> {
    validateMailboxPath(folder);
    return this.withConnection(this.account(accountId), async (client) => {
      const status = await client.status(folder, { messages: true, unseen: true });
      if (status.messages === undefined || status.unseen === undefined) throw new Error("folder counts not returned");
      return { total: status.messages, unread: status.unseen };
    });
  }

  private async requireUids(client: ImapFlow, uids: number[]): Promise<number[]> {
    const ids = validateIds(uids);
    const found = await client.search({ uid: ids.join(",") }, { uid: true });
    if (!Array.isArray(found) || ids.some((uid) => !found.includes(uid))) {
      throw new Error("one or more UIDs no longer exist in the source folder");
    }
    return ids;
  }

  async setFlag(accountId: string, folder: string, uids: number[], flag: "\\Seen" | "\\Flagged", value: boolean): Promise<MessageChanges> {
    return this.withMailbox(this.account(accountId), folder, async (client) => {
      const ids = await this.requireUids(client, uids);
      const ok = value ? await client.messageFlagsAdd(ids, [flag], { uid: true }) : await client.messageFlagsRemove(ids, [flag], { uid: true });
      if (!ok) throw new Error("server did not acknowledge the flag change");
      return { folder, uids: ids };
    }, false);
  }

  async transfer(accountId: string, folder: string, uids: number[], action: "copy" | "move" | "archive" | "trash", destination?: string): Promise<MessageChanges> {
    const account = this.account(accountId);
    return this.withMailbox(account, folder, async (client) => {
      const boxes = await client.list();
      const target = action === "trash" ? requireSpecialPath(account.preset.provider, boxes, "\\Trash")
        : action === "archive" ? requireSpecialPath(account.preset.provider, boxes, "\\Archive") : destination;
      if (!target) throw new Error("provide a destination folder");
      validateMailboxPath(target);
      if (folder === target || (folder.toUpperCase() === "INBOX" && target.toUpperCase() === "INBOX")) throw new Error("source and destination must differ");
      if (!boxes.some((box) => box.path === target && !box.flags.has("\\Noselect"))) throw new Error("destination folder is not selectable");
      const ids = await this.requireUids(client, uids);
      if (account.preset.provider === "gmail" && target === specialPath("gmail", boxes, "\\Archive")) {
        if (action !== "archive" || folder.toUpperCase() !== "INBOX" || !client.capabilities.has("X-GM-EXT-1")) {
          throw new Error("Gmail archive is supported from INBOX only via archive_messages");
        }
        if (!await client.messageFlagsRemove(ids, ["\\Inbox"], { uid: true, useLabels: true })) throw new Error("server did not acknowledge archiving");
        return { folder, uids: ids, destination: target };
      }
      return this.transferOnClient(client, folder, ids, target, action === "copy");
    }, action === "copy");
  }

  private async transferOnClient(client: ImapFlow, folder: string, ids: number[], target: string, copy: boolean): Promise<MessageChanges> {
    if (!copy && !client.capabilities.has("MOVE")) throw new Error("server does not support native UID MOVE; no changes made");
    const result = copy ? await client.messageCopy(ids, target, { uid: true }) : await client.messageMove(ids, target, { uid: true });
    if (!result) throw new Error("server did not acknowledge the transfer; check both folders before retrying");
    return { folder, uids: ids, destination: target, ...(result.uidMap ? { destinationUids: Object.fromEntries(result.uidMap) } : {}) };
  }

  async permanentDelete(accountId: string, folder: string, uids: number[]): Promise<MessageChanges> {
    const account = this.account(accountId);
    return this.withMailbox(account, folder, async (client) => {
      const boxes = await client.list();
      // No name guessing for irreversible operations: require explicit SPECIAL-USE classification.
      if (!boxes.some((box) => box.path === folder && box.specialUse === "\\Trash")) throw new Error("permanent deletion requires the server-marked Trash folder");
      // ImapFlow otherwise falls back to a mailbox-wide EXPUNGE. Never allow that.
      if (!client.capabilities.has("UIDPLUS")) throw new Error("server does not support scoped UID EXPUNGE; no changes made");
      const ids = await this.requireUids(client, uids);
      if (!await client.messageDelete(ids, { uid: true })) throw new Error("delete not confirmed; inspect Trash before retrying");
      const remaining = await client.search({ uid: ids.join(",") }, { uid: true });
      if (!Array.isArray(remaining) || remaining.length !== 0) throw new Error("some requested UIDs may remain; inspect Trash before retrying");
      return { folder, uids: ids };
    }, false);
  }

  async createFolder(accountId: string, path: string): Promise<{ path: string }> {
    validateMailboxPath(path);
    return this.withConnection(this.account(accountId), async (client) => {
      const result = await client.mailboxCreate(path);
      if (!result.created) throw new Error("server did not create the folder");
      return { path: result.path };
    });
  }

  async renameFolder(accountId: string, path: string, destination: string): Promise<{ path: string; destination: string }> {
    validateMailboxPath(destination);
    const account = this.account(accountId);
    return this.withConnection(account, async (client) => {
      const boxes = await client.list();
      assertRegularPath(account.preset.provider, boxes, path);
      if (boxes.some((b) => b.path === destination) || destination.toUpperCase() === "INBOX") throw new Error("destination already exists");
      await client.mailboxRename(path, destination);
      const changed = await client.list();
      if (!changed.some((b) => b.path === destination) || changed.some((b) => b.path === path)) throw new Error("folder rename not verified");
      return { path, destination };
    });
  }

  async deleteFolder(accountId: string, path: string): Promise<{ path: string }> {
    const account = this.account(accountId);
    return this.withConnection(account, async (client) => {
      const boxes = await client.list();
      assertRegularPath(account.preset.provider, boxes, path);
      const box = boxes.find((f) => f.path === path)!;
      if (box.delimiter && boxes.some((b) => b.path.startsWith(path + box.delimiter))) throw new Error("folder has subfolders");
      const status = await client.status(path, { messages: true });
      if (status.messages !== 0) throw new Error("only a verified empty folder can be deleted");
      await client.mailboxDelete(path);
      if ((await client.list()).some((b) => b.path === path)) throw new Error("folder deletion not verified");
      return { path };
    });
  }

  async listDrafts(accountId: string, limit: number): Promise<{ folder: string; messages: MessageMeta[] }> {
    const account = this.account(accountId);
    const folder = await this.withConnection(account, (c) => this.specialUsePath(c, account, "\\Drafts"));
    return { folder, messages: await this.search({ accountId, folder, limit }) };
  }

  async updateDraft(input: ComposeInput, uid: number): Promise<OutboundResult> {
    const account = this.account(input.accountId);
    assertComposeBody(input.body);
    const folder = await this.withConnection(account, (c) => this.specialUsePath(c, account, "\\Drafts"));
    return this.withMailbox(account, folder, async (client) => {
      const old = await client.fetchOne(String(uid), { flags: true }, { uid: true });
      if (!old || !old.flags?.has("\\Draft")) throw new Error("original draft not found");
      const trash = await this.specialUsePath(client, account, "\\Trash");
      if (trash === folder || !client.capabilities.has("MOVE") || !client.capabilities.has("UIDPLUS")) {
        throw new Error("updating requires native UID MOVE and an identifiable new draft");
      }
      const mid = generateMessageId(domainOfAddress(account.address));
      const draft = await this.readMessage(client, account.id, folder, uid);
      if (!draft) throw new Error("original draft no longer exists");
      assertNotBlocked(draft, "update");
      const attachments = input.attachments ?? await this.readDraftAttachments(client, uid, draft.attachments);
      const raw = buildRfc822({ ...input, attachments, from: account.address, messageId: mid,
        inReplyTo: draft.inReplyTo, references: draft.references });
      const result = await client.append(folder, raw, ["\\Draft"]);
      if (!result || !result.uid || result.uid === uid) throw new Error("new draft UID not confirmed; original kept, check Drafts before retrying");
      try {
        await this.transferOnClient(client, folder, [uid], trash, false);
      } catch {
        throw new Error(`new draft UID ${result.uid} was saved; original could not be confirmed moved to Trash. Check Drafts and Trash before retrying.`);
      }
      return { folder, uid: result.uid, messageId: mid, to: input.to, cc: input.cc ?? [], subject: input.subject };
    }, false);
  }

  async deleteDraft(accountId: string, uid: number): Promise<MessageChanges> {
    const account = this.account(accountId);
    const folder = await this.withConnection(account, (c) => this.specialUsePath(c, account, "\\Drafts"));
    return this.withMailbox(account, folder, async (client) => {
      const trash = await this.specialUsePath(client, account, "\\Trash");
      if (trash === folder) throw new Error("Trash and Drafts must be different folders");
      const old = await client.fetchOne(String(uid), { flags: true }, { uid: true });
      if (!old || !old.flags?.has("\\Draft")) throw new Error("original draft not found");
      return this.transferOnClient(client, folder, [uid], trash, false);
    }, false);
  }

  async unsubscribeHeaders(accountId: string, folder: string, uid: number): Promise<{ urls: string[]; oneClick: boolean }> {
    return this.withMailbox(this.account(accountId), folder, async (client) => {
      const msg = await this.readMessage(client, accountId, folder, uid);
      if (!msg) throw new Error("message not found");
      assertNotBlocked(msg, "read unsubscribe headers on");
      const raw = await client.fetchOne(String(uid), { headers: ["List-Unsubscribe", "List-Unsubscribe-Post"] }, { uid: true });
      return parseUnsubscribeHeaders(raw ? raw.headers ?? "" : "");
    });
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
    if (gated.blocked) {
      throw new Error(`refusing to download attachments on a ${gated.blockedClass} message`);
    }
    const account = this.account(accountId);
    return this.withMailbox(account, folder, async (client) => {
      const msg = await client.fetchOne(String(uid), { bodyStructure: true, uid: true }, { uid: true });
      if (!msg) throw new Error(`message ${uid} not found`);
      const atts = attachmentNodes(msg.bodyStructure as MimeNode | undefined);
      const meta = atts.find((a) => a.part === part);
      if (!meta) throw new Error(`attachment part ${part} not found`);
      assertAttachmentAllowed(meta.filename, meta.size);
      const downloaded = await client.download(String(uid), part, {
        uid: true,
        maxBytes: MAX_ATTACHMENT_BYTES + 1,
      });
      const bytes = await streamToBuffer(downloaded.content, MAX_ATTACHMENT_BYTES);
      assertAttachmentAllowed(meta.filename, bytes.length);
      return {
        filename: downloaded.meta.filename || meta.filename,
        contentType: downloaded.meta.contentType || meta.contentType,
        bytes,
      };
    });
  }

  async verifyAccount(account: Account): Promise<{ ok: boolean; error?: string }> {
    try {
      const proxy = resolveMailProxyUrl();
      await assertPublicMailHost(account.host, undefined, { viaProxy: Boolean(proxy) });
      if (account.smtpHost) {
        await assertPublicMailHost(account.smtpHost, undefined, { viaProxy: Boolean(proxy) });
      }
      const client = this.createClient(account);
      try {
        await client.connect();
      } finally {
        try {
          await client.logout();
        } catch {
          /* ignore */
        }
      }
      return { ok: true };
    } catch (err) {
      const message = scrubSecrets(err instanceof Error ? err.message : String(err), [account.authCode]);
      logError("imap.check_failed", new Error(message), { accountId: account.id });
      return { ok: false, error: message };
    }
  }

  async check(): Promise<{ id: string; ok: boolean; error?: string }[]> {
    const results: { id: string; ok: boolean; error?: string }[] = [];
    for (const account of this.accounts) {
      const one = await this.verifyAccount(account);
      results.push({ id: account.id, ok: one.ok, error: one.error });
    }
    return results;
  }

  async saveDraft(input: ComposeInput): Promise<OutboundResult> {
    const account = this.account(input.accountId);
    assertComposeBody(input.body);
    const messageIdHdr = generateMessageId(domainOfAddress(account.address));
    const raw = buildRfc822({
      from: account.address,
      to: input.to,
      cc: input.cc,
      subject: input.subject,
      body: input.body,
      attachments: input.attachments,
      messageId: messageIdHdr,
    });
    const { uid, path } = await this.appendRaw(account, "\\Drafts", raw, ["\\Draft"]);
    logInfo("mail.draft_saved", { accountId: account.id, uid });
    return {
      folder: path,
      uid,
      messageId: messageIdHdr,
      to: input.to,
      cc: input.cc ?? [],
      subject: input.subject,
    };
  }

  async saveReplyDraft(input: ReplyInput): Promise<OutboundResult> {
    const orig = await this.getMessage(input.accountId, input.folder, input.uid);
    assertNotBlocked(orig, "reply");
    const account = this.account(input.accountId);
    const targets = replyTargets({
      self: account.address,
      from: orig.from,
      replyTo: orig.replyTo,
      to: orig.to,
      cc: orig.cc,
      replyAll: input.replyAll === true,
    });
    const body = `${input.body.trim()}\n\n${quoteOriginal(orig.from, orig.date, orig.body)}`;
    assertComposeBody(body);
    const subject = replySubject(orig.subject);
    const messageIdHdr = generateMessageId(domainOfAddress(account.address));
    const raw = buildRfc822({
      from: account.address,
      to: targets.to,
      cc: targets.cc,
      subject,
      body,
      attachments: input.attachments,
      messageId: messageIdHdr,
      inReplyTo: orig.rfcMessageId,
      references: orig.references || orig.rfcMessageId,
    });
    const { uid, path } = await this.appendRaw(account, "\\Drafts", raw, ["\\Draft"]);
    logInfo("mail.draft_saved", { accountId: account.id, uid, replyToUid: input.uid });
    return { folder: path, uid, messageId: messageIdHdr, to: targets.to, cc: targets.cc, subject };
  }

  async sendEmail(input: ComposeInput): Promise<OutboundResult> {
    return this.deliver(input.accountId, {
      to: input.to,
      cc: input.cc ?? [],
      subject: input.subject,
      body: input.body,
      attachments: input.attachments,
      inReplyTo: input.inReplyTo,
      references: input.references,
    });
  }

  async sendReply(input: ReplyInput): Promise<OutboundResult> {
    const orig = await this.getMessage(input.accountId, input.folder, input.uid);
    assertNotBlocked(orig, "reply");
    const account = this.account(input.accountId);
    const targets = replyTargets({
      self: account.address,
      from: orig.from,
      replyTo: orig.replyTo,
      to: orig.to,
      cc: orig.cc,
      replyAll: input.replyAll === true,
    });
    const body = `${input.body.trim()}\n\n${quoteOriginal(orig.from, orig.date, orig.body)}`;
    return this.deliver(input.accountId, {
      to: targets.to,
      cc: targets.cc,
      subject: replySubject(orig.subject),
      body,
      attachments: input.attachments,
      inReplyTo: orig.rfcMessageId,
      references: orig.references || orig.rfcMessageId,
    });
  }

  async sendForward(input: ForwardInput): Promise<OutboundResult> {
    const orig = await this.getMessage(input.accountId, input.folder, input.uid);
    assertNotBlocked(orig, "forward");
    const quoted = quoteOriginal(orig.from, orig.date, orig.body);
    const body = input.comment?.trim() ? `${input.comment.trim()}\n\n${quoted}` : quoted;
    return this.deliver(input.accountId, {
      to: input.to,
      cc: input.cc ?? [],
      subject: forwardSubject(orig.subject),
      body,
      attachments: input.attachments,
    });
  }

  async readDraftForSend(accountId: string, uid: number): Promise<ComposeInput> {
    const account = this.account(accountId);
    const folder = await this.withConnection(account, (c) => this.specialUsePath(c, account, "\\Drafts"));
    return this.withMailbox(account, folder, async (client) => {
      const existing = await client.fetchOne(String(uid), { flags: true }, { uid: true });
      if (!existing || !existing.flags?.has("\\Draft")) throw new Error("draft not found");
      const draft = await this.readMessage(client, accountId, folder, uid);
      if (!draft) throw new Error("draft not found");
      assertNotBlocked(draft, "send");
      if (draft.truncated) throw new Error("draft body was truncated; edit or send it in your mail client");
      const to = collectAddresses(draft.to);
      const cc = collectAddresses(draft.cc);
      if (!to.length) throw new Error("draft has no To header");
      const attachments = await this.readDraftAttachments(client, uid, draft.attachments);
      return { accountId, to, cc, subject: draft.subject || "(no subject)", body: draft.body,
        inReplyTo: draft.inReplyTo, references: draft.references, attachments };
    });
  }

  private async readDraftAttachments(client: ImapFlow, uid: number, parts: AttachmentMeta[]): Promise<OutboundAttachment[]> {
    if (parts.length > MAX_OUTBOUND_FILES) throw new Error("draft has too many attachments");
    const attachments: OutboundAttachment[] = [];
    let remaining = MAX_OUTBOUND_BYTES;
    for (const part of parts) {
      validateOutboundAttachments([{ filename: part.filename, contentType: part.contentType, bytes: Buffer.alloc(0) }]);
      const downloaded = await client.download(String(uid), part.part, { uid: true, maxBytes: remaining + 1 });
      const bytes = await streamToBuffer(downloaded.content, remaining);
      remaining -= bytes.length;
      attachments.push({ filename: part.filename, contentType: part.contentType, bytes });
    }
    validateOutboundAttachments(attachments);
    return attachments;
  }

  private async deliver(
    accountId: string,
    payload: {
      to: string[];
      cc: string[];
      subject: string;
      body: string;
      inReplyTo?: string;
      references?: string;
      attachments?: OutboundAttachment[];
    },
  ): Promise<OutboundResult> {
    const account = this.account(accountId);
    assertComposeBody(payload.body);
    const messageIdHdr = generateMessageId(domainOfAddress(account.address));
    await sendSmtp(account, {
      from: account.address,
      to: payload.to,
      cc: payload.cc,
      subject: payload.subject,
      text: payload.body,
      messageId: messageIdHdr,
      inReplyTo: payload.inReplyTo,
      references: payload.references,
      attachments: payload.attachments,
    });
    logInfo("mail.sent", {
      accountId: account.id,
      messageId: messageIdHdr,
    });
    let sentCopied = false;
    try {
      const raw = buildRfc822({
        from: account.address,
        to: payload.to,
        cc: payload.cc,
        subject: payload.subject,
        body: payload.body,
        messageId: messageIdHdr,
        inReplyTo: payload.inReplyTo,
        references: payload.references,
        attachments: payload.attachments,
      });
      await this.appendRaw(account, "\\Sent", raw, ["\\Seen"]);
      sentCopied = true;
    } catch (err) {
      logWarn("mail.sent_copy_failed", { accountId: account.id });
      logError("mail.sent_copy", scrubbedError(err, [account.authCode]), { accountId: account.id });
    }
    return {
      messageId: messageIdHdr,
      to: payload.to,
      cc: payload.cc,
      subject: payload.subject,
      sentCopied,
    };
  }

  private async appendRaw(
    account: Account,
    use: "\\Drafts" | "\\Sent",
    raw: string,
    flags: string[],
  ): Promise<{ path: string; uid?: number }> {
    return this.withConnection(account, async (client) => {
      const path = await this.specialUsePath(client, account, use);
      const res = await client.append(path, raw, flags);
      if (!res) throw new Error("server did not acknowledge appending the message");
      return { path, uid: res.uid };
    });
  }
}

async function streamToBuffer(stream: NodeJS.ReadableStream, maxBytes?: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (maxBytes !== undefined && size > maxBytes) {
      throw new Error(`download exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}
