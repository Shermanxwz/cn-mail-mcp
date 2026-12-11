import type { OutboundAttachment } from "./outbound-attachments.js";
import type { SensitiveClass } from "../sanitize/sensitive.js";

export type AccountInfo = {
  id: string;
  address: string;
  provider: string;
  host: string;
  imapPort?: number;
  smtpHost?: string;
  smtpPort?: number;
  unbind_env?: string[];
};

export type FolderInfo = {
  path: string;
  name: string;
  specialUse?: string;
};

export type MessageMeta = {
  uid: number;
  folder: string;
  from?: string;
  to?: string;
  date?: string;
  subject?: string;
  snippet?: string;
  hasAttachment: boolean;
  blocked?: boolean;
  blockedClass?: SensitiveClass;
};

export type AttachmentMeta = {
  filename: string;
  contentType: string;
  size: number;
  part: string;
};

export type MessageBody = {
  uid: number;
  folder: string;
  from?: string;
  to?: string;
  cc?: string;
  date?: string;
  subject?: string;
  body: string;
  truncated: boolean;
  wrapped: string;
  attachments: AttachmentMeta[];
  rfcMessageId?: string;
  replyTo?: string;
  inReplyTo?: string;
  references?: string;
  blocked?: boolean;
  blockedClass?: SensitiveClass;
};

export type SearchQuery = {
  accountId: string;
  folder: string;
  from?: string;
  to?: string;
  subject?: string;
  since?: string;
  before?: string;
  unseen?: boolean;
  flagged?: boolean;
  hasAttachment?: boolean;
  limit: number;
};

export type ComposeInput = {
  accountId: string;
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  attachments?: OutboundAttachment[];
  inReplyTo?: string;
  references?: string;
};

export type ReplyInput = {
  accountId: string;
  folder: string;
  uid: number;
  body: string;
  replyAll?: boolean;
  attachments?: OutboundAttachment[];
};

export type ForwardInput = {
  accountId: string;
  folder: string;
  uid: number;
  to: string[];
  cc?: string[];
  comment?: string;
  attachments?: OutboundAttachment[];
};

export type OutboundResult = {
  folder?: string;
  uid?: number;
  messageId: string;
  to: string[];
  cc: string[];
  subject: string;
  sentCopied?: boolean;
};

export type ThreadResult = {
  messages: MessageBody[];
  folders: string[];
};

export type MessageChanges = {
  folder: string;
  uids: number[];
  destination?: string;
  destinationUids?: Record<number, number>;
};

export type MailBackend = {
  listAccounts(): AccountInfo[];
  /** Re-read env / `.env` so a newly bound mailbox appears without killing the MCP process. */
  reloadAccounts(): void;
  /** Drop a bound mailbox from this process (and `.env` when applicable). Does not delete server mail. */
  unbindAccount(accountId: string): { id: string; address: string; cleared: string[] };
  listFolders(accountId: string): Promise<FolderInfo[]>;
  search(query: SearchQuery): Promise<MessageMeta[]>;
  getMessage(accountId: string, folder: string, uid: number): Promise<MessageBody>;
  getThread(accountId: string, folder: string, uid: number, includeSent: boolean, limit: number): Promise<ThreadResult>;
  batchGetMessages(accountId: string, folder: string, uids: number[]): Promise<{ messages: MessageBody[]; missing: number[] }>;
  folderCounts(accountId: string, folder: string): Promise<{ total: number; unread: number }>;
  setFlag(accountId: string, folder: string, uids: number[], flag: "\\Seen" | "\\Flagged", value: boolean): Promise<MessageChanges>;
  transfer(accountId: string, folder: string, uids: number[], action: "copy" | "move" | "archive" | "trash", destination?: string): Promise<MessageChanges>;
  permanentDelete(accountId: string, folder: string, uids: number[]): Promise<MessageChanges>;
  createFolder(accountId: string, path: string): Promise<{ path: string }>;
  renameFolder(accountId: string, path: string, destination: string): Promise<{ path: string; destination: string }>;
  deleteFolder(accountId: string, path: string): Promise<{ path: string }>;
  listDrafts(accountId: string, limit: number): Promise<{ folder: string; messages: MessageMeta[] }>;
  updateDraft(input: ComposeInput, uid: number): Promise<OutboundResult>;
  deleteDraft(accountId: string, uid: number): Promise<MessageChanges>;
  unsubscribeHeaders(accountId: string, folder: string, uid: number): Promise<{ urls: string[]; oneClick: boolean }>;
  listAttachments(accountId: string, folder: string, uid: number): Promise<AttachmentMeta[]>;
  getAttachment(
    accountId: string,
    folder: string,
    uid: number,
    part: string,
  ): Promise<{ filename: string; contentType: string; bytes: Buffer }>;
  check(): Promise<{ id: string; ok: boolean; error?: string }[]>;
  saveDraft(input: ComposeInput): Promise<OutboundResult>;
  saveReplyDraft(input: ReplyInput): Promise<OutboundResult>;
  sendEmail(input: ComposeInput): Promise<OutboundResult>;
  sendReply(input: ReplyInput): Promise<OutboundResult>;
  sendForward(input: ForwardInput): Promise<OutboundResult>;
  readDraftForSend(accountId: string, uid: number): Promise<ComposeInput>;
};
