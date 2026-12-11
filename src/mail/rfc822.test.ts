import { describe, expect, it } from "vitest";
import { buildRfc822, forwardSubject, replySubject } from "./rfc822.js";

describe("rfc822", () => {
  it("locks From and adds reply threading headers", () => {
    const raw = buildRfc822({
      from: "me@qq.com",
      to: ["boss@example.com"],
      subject: "Re: Q4",
      body: "ok",
      messageId: "<id@qq.com>",
      inReplyTo: "<orig@example.com>",
      references: "<orig@example.com>",
    });
    expect(raw).toMatch(/^From: me@qq.com/m);
    expect(raw).toContain("In-Reply-To: <orig@example.com>");
    expect(raw).not.toMatch(/^Bcc:/m);
  });

  it("does not duplicate Re:", () => {
    expect(replySubject("Re: Hello")).toBe("Re: Hello");
    expect(replySubject("Hello")).toBe("Re: Hello");
    expect(forwardSubject("Hi")).toBe("Fwd: Hi");
  });

  it("rejects CR/LF in header fields", () => {
    expect(() =>
      buildRfc822({
        from: "me@qq.com",
        to: ["boss@example.com\r\nBcc: evil@evil.com"],
        subject: "hi",
        body: "ok",
        messageId: "<id@qq.com>",
      }),
    ).toThrow(/To contains CR\/LF/);
  });
});

describe("multipart attachment MIME", () => {
  const message = {
    from: "me@qq.com", to: ["boss@example.com"], subject: "Q4 report",
    body: "您好\r\n第二行\n.done", messageId: "<id@qq.com>",
  };
  const splitPart = (part: string) => {
    const i = part.indexOf("\r\n\r\n");
    return { headers: part.slice(0, i), encoded: part.slice(i + 4).replace(/\r\n$/, "") };
  };

  it("preserves plain text and binary content with 76-column base64 and matching boundary", () => {
    const binary = Buffer.from(Array.from({ length: 240 }, (_, n) => n));
    const raw = buildRfc822({
      ...message, attachments: [{ filename: "report.pdf", contentType: "application/pdf", bytes: binary }],
    });
    const boundary = raw.match(/multipart\/mixed; boundary="([^"]+)"/)?.[1];
    expect(boundary).toBeTruthy();
    const [, text, attachment, end] = raw.split(`--${boundary}`);
    expect(end).toBe("--\r\n");
    const textPart = splitPart(text!);
    const attachPart = splitPart(attachment!);
    expect(textPart.headers).toContain("Content-Type: text/plain; charset=utf-8");
    expect(Buffer.from(textPart.encoded, "base64").toString("utf8")).toBe("您好\r\n第二行\r\n.done");
    expect(attachPart.headers).toContain('filename="report.pdf"');
    expect(attachPart.encoded.split("\r\n").map((line) => line.length)).toEqual([76, 76, 76, 76, 16]);
    expect(Buffer.from(attachPart.encoded, "base64")).toEqual(binary);
  });

  it("uses RFC 2231 continued values and a safe ASCII fallback for Unicode names", () => {
    const filename = `${"发票清单第十二季度".repeat(3)}.pdf`;
    const raw = buildRfc822({
      ...message, attachments: [{ filename, contentType: "application/pdf", bytes: Buffer.from("pdf") }],
    });
    expect(raw).toContain('filename="attachment.pdf"');
    expect(raw).toContain("filename*0*=UTF-8''");
    const fragments = [...raw.matchAll(/filename\*\d+\*=(?:UTF-8'')?([^;\r\n]+)/g)].map((m) => m[1]);
    expect(decodeURIComponent(fragments.join(""))).toBe(filename);
    expect(raw.split("\r\n").filter((line) => /^ filename/.test(line)).every((line) => line.length <= 76)).toBe(true);
  });

  it("keeps a message without attachments single-part", () => {
    const raw = buildRfc822({ ...message, attachments: [] });
    expect(raw).not.toContain("multipart/mixed");
    expect(raw).toContain("Content-Type: text/plain; charset=utf-8");
    expect(raw.endsWith("您好\r\n第二行\r\n.done")).toBe(true);
  });
});
