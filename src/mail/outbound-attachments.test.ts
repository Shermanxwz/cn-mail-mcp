import { describe, expect, it } from "vitest";
import {
  attachmentSummary,
  decodeAttachments,
  MAX_OUTBOUND_BYTES,
  MAX_OUTBOUND_FILES,
  validateOutboundAttachments,
} from "./outbound-attachments.js";

function input(filename: string, content_base64 = "aGk=", content_type?: string) {
  return { filename, content_base64, content_type };
}

describe("outbound attachment validation", () => {
  it("decodes canonical bytes, supports Chinese names, and exposes only preview metadata", () => {
    const result = decodeAttachments([input("发票.pdf")]);
    expect(result).toEqual([{ filename: "发票.pdf", contentType: "application/pdf", bytes: Buffer.from("hi") }]);
    expect(attachmentSummary(result)).toEqual([{ filename: "发票.pdf", size: 2, content_type: "application/pdf" }]);
    expect(decodeAttachments(undefined)).toEqual([]);
  });

  it("rejects alternate spellings, malformed padding, whitespace and data URLs", () => {
    for (const encoded of ["aGk", "aGl=", "aGk==", "aGk\n", "aGk_", "aG=k", "data:text/plain;base64,aGk="]) {
      expect(() => decodeAttachments([input("ok.txt", encoded)])).toThrow(/base64/);
    }
  });

  it("rejects filenames that can insert headers, paths or hidden extensions", () => {
    for (const name of [
      "/etc/report.txt", "../report.txt", "C:\\report.txt", "a／b.txt", "a\\b.txt", "C:report.txt",
      "report.txt\r\nBcc: user@example.com", "report.txt\u0000", "report\u202etxt.pdf",
      "report.txt.", "report.txt ", "CON.txt", ".secret.txt",
    ]) {
      expect(() => decodeAttachments([input(name)])).toThrow(/filename/);
    }
  });

  it("blocks dangerous types from the shared attachment policy and disallows spoofed MIME headers", () => {
    for (const name of ["run.EXE", "setup.js", "dropper.ps1", "config.zip", "renamed.txt.exe", "doc.docm"]) {
      expect(() => decodeAttachments([input(name)])).toThrow(/type/);
    }
    for (const type of ["text/html", "application/x-msdownload", "image/png; x=y", "text/plain\r\nBcc: x@y.test"]) {
      expect(() => decodeAttachments([input("x.txt", "aGk=", type)])).toThrow(/MIME/);
    }
  });

  it("allows exactly 10 MiB decoded across files, rejects the next byte, and caps array length", () => {
    const large = Buffer.alloc(MAX_OUTBOUND_BYTES - 1).toString("base64");
    const result = decodeAttachments([input("big.pdf", large), input("small.txt", "AA==")]);
    expect(result.map((a) => a.bytes.length)).toEqual([MAX_OUTBOUND_BYTES - 1, 1]);
    expect(() => decodeAttachments([input("big.pdf", large), input("small.txt", "AAA=")])).toThrow(/10 MiB/);
    expect(() => decodeAttachments(Array.from({ length: MAX_OUTBOUND_FILES + 1 }, () => input("x.txt")))).toThrow(/at most 5/);
  });

  it("also validates previously decoded attachments before any write", () => {
    expect(() => validateOutboundAttachments([{ filename: "ok.txt", contentType: "text/plain", bytes: Buffer.alloc(MAX_OUTBOUND_BYTES + 1) }])).toThrow(/10 MiB/);
    expect(() => validateOutboundAttachments([{ filename: "evil.bat", contentType: "text/plain", bytes: Buffer.from("x") }])).toThrow(/blocked/);
  });
});
