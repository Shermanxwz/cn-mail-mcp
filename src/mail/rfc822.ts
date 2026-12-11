import { checkOutboundAttachments, type OutboundAttachment } from "./outbound-attachments.js";

const MAX_COMPOSE_BODY = 64 * 1024;
export const MAX_RECIPIENTS = 10;

export type Rfc822Input = {
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  messageId: string;
  inReplyTo?: string;
  references?: string;
  attachments?: OutboundAttachment[];
};

export function generateMessageId(domain: string): string {
  const rand = crypto.randomUUID();
  return `<cn-mail-mcp.${rand}@${domain}>`;
}

export function replySubject(original?: string): string {
  const s = (original ?? "").trim() || "(no subject)";
  return /^re\s*:/i.test(s) ? s : `Re: ${s}`;
}

export function forwardSubject(original?: string): string {
  const s = (original ?? "").trim() || "(no subject)";
  return /^(fwd|fw)\s*:/i.test(s) ? s : `Fwd: ${s}`;
}

export function quoteOriginal(from: string | undefined, date: string | undefined, body: string): string {
  const header = `On ${date ?? "an unknown date"}, ${from ?? "someone"} wrote:`;
  const quoted = body
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
  return `${header}\n${quoted}`;
}

export function assertComposeBody(body: string): void {
  if (body.length > MAX_COMPOSE_BODY) {
    throw new Error(`message body exceeds ${MAX_COMPOSE_BODY} bytes`);
  }
}

function encodeHeader(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function assertHeaderAtom(value: string, field: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`${field} contains CR/LF`);
  }
}

function base64Lines(data: Buffer): string {
  const encoded = data.toString("base64");
  const lines: string[] = [];
  for (let offset = 0; offset < encoded.length; offset += 76) {
    lines.push(encoded.slice(offset, offset + 76));
  }
  return lines.join("\r\n");
}

function filenameParams(name: string): string[] {
  // Keep a short ASCII fallback for older clients. Encode the exact Unicode
  // filename using RFC 2231, with continuations aligned to percent-encoded bytes.
  if (/^[a-z0-9._ -]{1,45}$/i.test(name)) return [`filename="${name}"`];
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  const tokens = encodeURIComponent(name).replace(/['()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  ).match(/%[0-9a-f]{2}|./gi) ?? [];
  const segments: string[] = [];
  let current = "";
  for (const token of tokens) {
    if (current.length + token.length > 48) {
      segments.push(current);
      current = "";
    }
    current += token;
  }
  if (current) segments.push(current);
  const fallback = `filename="attachment.${extension}"`;
  return segments.length === 1
    ? [fallback, `filename*=UTF-8''${segments[0]}`]
    : [fallback, ...segments.map((segment, i) => `filename*${i}*=${i === 0 ? "UTF-8''" : ""}${segment}`)];
}

export function buildRfc822(input: Rfc822Input): string {
  assertComposeBody(input.body);
  assertHeaderAtom(input.from, "From");
  for (const addr of input.to) assertHeaderAtom(addr, "To");
  for (const addr of input.cc ?? []) assertHeaderAtom(addr, "Cc");
  assertHeaderAtom(input.subject, "Subject");
  assertHeaderAtom(input.messageId, "Message-ID");
  if (input.inReplyTo) assertHeaderAtom(input.inReplyTo, "In-Reply-To");
  if (input.references) assertHeaderAtom(input.references, "References");
  const attachments = checkOutboundAttachments(input.attachments);
  const headers = [
    `From: ${input.from}`,
    `To: ${input.to.join(", ")}`,
    ...(input.cc && input.cc.length > 0 ? [`Cc: ${input.cc.join(", ")}`] : []),
    `Subject: ${encodeHeader(input.subject)}`,
    `Message-ID: ${input.messageId}`,
    `Date: ${new Date().toUTCString()}`,
    `MIME-Version: 1.0`,
    ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
    ...(input.references ? [`References: ${input.references}`] : []),
  ];
  const text = input.body.replace(/\r\n|\r|\n/g, "\r\n");
  const textType = "Content-Type: text/plain; charset=utf-8";
  if (attachments.length === 0) {
    return [...headers, textType, "Content-Transfer-Encoding: 8bit", "", text].join("\r\n");
  }

  // '-' cannot occur in a base64 part, so the delimiter cannot collide with
  // an encoded body or attachment even before considering the random suffix.
  const boundary = `cn-mail-mcp-${crypto.randomUUID()}`;
  const delimiter = `--${boundary}`;
  const parts = [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    delimiter,
    textType,
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(Buffer.from(text, "utf8")),
  ];
  for (const attachment of attachments) {
    parts.push(
      delimiter,
      `Content-Type: ${attachment.contentType}`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment;\r\n ${filenameParams(attachment.filename).join(";\r\n ")}`,
      "",
      base64Lines(attachment.bytes),
    );
  }
  return [...parts, `${delimiter}--`, ""].join("\r\n");
}
