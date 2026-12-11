import { assertAttachmentAllowed } from "../sanitize/attachments.js";

export const MAX_OUTBOUND_FILES = 5;
export const MAX_OUTBOUND_BYTES = 10 * 1024 * 1024;
export const MAX_OUTBOUND_BASE64_LENGTH = 4 * Math.ceil(MAX_OUTBOUND_BYTES / 3);

export type OutboundAttachment = { filename: string; contentType: string; bytes: Buffer };
export type OutboundAttachmentInput = { filename: string; content_base64: string; content_type?: string };

const TYPES: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  txt: "text/plain",
  csv: "text/csv",
  md: "text/markdown",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ics: "text/calendar",
};

function filenameAndType(filename: string, contentType?: string): { filename: string; contentType: string } {
  if (typeof filename !== "string" || filename.length > 180) {
    throw new Error("invalid attachment filename");
  }
  const name = filename.normalize("NFC");
  const checked = name.normalize("NFKC");
  // Do not accept paths, Windows ADS names, invisible control characters,
  // ambiguous suffixes, lone surrogates, or Windows device names.
  if (
    !checked || Buffer.byteLength(name, "utf8") > 180 ||
    checked.startsWith(".") || checked.endsWith(".") || checked.trim() !== checked ||
    /[<>:"/\\|?*\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(checked) ||
    /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(checked)
  ) {
    throw new Error("invalid attachment filename");
  }
  // Reuse the download extension rules, not its independent 2-MiB cap.
  assertAttachmentAllowed(name, 0);
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  const inferred = TYPES[ext] ?? "application/octet-stream";
  if (contentType === undefined) return { filename: name, contentType: inferred };
  if (typeof contentType !== "string" || !/^[a-z0-9][a-z0-9!#$&^_.+-]{0,79}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,79}$/i.test(contentType)) {
    throw new Error("invalid attachment MIME type");
  }
  const type = contentType.toLowerCase();
  if (type !== inferred && type !== "application/octet-stream") {
    throw new Error("attachment MIME type does not match its allowed filename extension");
  }
  return { filename: name, contentType: type };
}

function assertCount(n: number): void {
  if (n > MAX_OUTBOUND_FILES) {
    throw new Error(`at most ${MAX_OUTBOUND_FILES} attachments are allowed`);
  }
}

function assertTotal(n: number): void {
  if (n > MAX_OUTBOUND_BYTES) {
    throw new Error("decoded attachments exceed the 10 MiB total limit");
  }
}

function strictDecode(value: string, remaining: number): Buffer {
  if (typeof value !== "string" || value.length % 4 !== 0 ||
      value.length > 4 * Math.ceil(remaining / 3)) {
    throw new Error("invalid attachment base64 or decoded attachments exceed the 10 MiB total limit");
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const body = padding ? value.slice(0, -padding) : value;
  if (/[^A-Za-z0-9+/]/.test(body)) throw new Error("invalid attachment base64");
  const byteCount = value.length / 4 * 3 - padding;
  if (byteCount > remaining) throw new Error("decoded attachments exceed the 10 MiB total limit");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== byteCount || bytes.toString("base64") !== value) {
    throw new Error("invalid attachment base64 (expected canonical encoding)");
  }
  return bytes;
}

export function decodeAttachments(input?: OutboundAttachmentInput[]): OutboundAttachment[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new Error("attachments must be an array");
  assertCount(input.length);
  let size = 0;
  return input.map((a) => {
    if (!a || typeof a !== "object") throw new Error("invalid attachment");
    const checked = filenameAndType(a.filename, a.content_type);
    const bytes = strictDecode(a.content_base64, MAX_OUTBOUND_BYTES - size);
    size += bytes.length;
    return { ...checked, bytes };
  });
}

/** Validate already-decoded attachments at the MIME and SMTP boundaries. */
export function checkOutboundAttachments(input?: readonly OutboundAttachment[]): OutboundAttachment[] {
  if (input === undefined) return [];
  assertCount(input.length);
  let size = 0;
  return input.map((a) => {
    const checked = filenameAndType(a.filename, a.contentType);
    if (!Buffer.isBuffer(a.bytes)) throw new Error("attachment content must be a Buffer");
    size += a.bytes.length;
    assertTotal(size);
    return { ...checked, bytes: a.bytes };
  });
}

export function validateOutboundAttachments(attachments: readonly OutboundAttachment[]): void {
  checkOutboundAttachments(attachments);
}

export function attachmentSummary(attachments?: readonly OutboundAttachment[]): { filename: string; size: number; content_type: string }[] {
  return attachments?.map((a) => ({ filename: a.filename, size: a.bytes.length, content_type: a.contentType })) ?? [];
}
