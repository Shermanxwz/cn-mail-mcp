import { describe, expect, it } from "vitest";
import { assertPublicMailHost, isBlockedIp, isPrivateOrMetadataHost, presetFor, resolvePreset, specialFolderFallbacks } from "./presets.js";

describe("resolvePreset", () => {
  it("maps QQ and Foxmail to imap.qq.com:993", () => {
    expect(resolvePreset("a@qq.com").host).toBe("imap.qq.com");
    expect(resolvePreset("a@foxmail.com").host).toBe("imap.qq.com");
    expect(resolvePreset("a@qq.com").sendImapId).toBe(true);
    expect(resolvePreset("a@qq.com").smtpHost).toBe("smtp.qq.com");
  });

  it("maps 163/126 and Tencent exmail", () => {
    expect(resolvePreset("a@163.com")).toMatchObject({ host: "imap.163.com", sendImapId: true });
    expect(resolvePreset("a@126.com").host).toBe("imap.126.com");
    expect(resolvePreset("user@corp.exmail.qq.com").host).toBe("imap.exmail.qq.com");
  });

  it("maps Gmail and iCloud to their TLS IMAP and authenticated SMTP endpoints", () => {
    expect(resolvePreset("a@GMAIL.COM")).toMatchObject({
      provider: "gmail", host: "imap.gmail.com", port: 993, secure: true, smtpHost: "smtp.gmail.com", smtpPort: 465,
    });
    expect(resolvePreset("a@icloud.com")).toMatchObject({
      provider: "icloud", host: "imap.mail.me.com", port: 993, secure: true, smtpHost: "smtp.mail.me.com", smtpPort: 587,
    });
    expect(resolvePreset("a@googlemail.com").provider).toBe("gmail");
    expect(resolvePreset("a@me.com").provider).toBe("icloud");
    expect(resolvePreset("a@mac.com").provider).toBe("icloud");
    expect(presetFor("a@example.com", "gmail").host).toBe("imap.gmail.com");
    expect(presetFor("a@example.com", "icloud").host).toBe("imap.mail.me.com");
  });

  it("rejects unknown domains without an explicit host", () => {
    expect(() => resolvePreset("a@outlook.com")).toThrow(/no IMAP preset/);
    expect(() => resolvePreset("a@constructor")).toThrow(/no IMAP preset/);
  });
});

describe("specialFolderFallbacks", () => {
  it("prefers provider-specific folder paths and keeps conventional Inbox", () => {
    expect(specialFolderFallbacks("gmail", "\\Sent")[0]).toBe("[Gmail]/Sent Mail");
    expect(specialFolderFallbacks("gmail", "\\Archive")).toContain("[Google Mail]/All Mail");
    expect(specialFolderFallbacks("icloud", "\\Trash")[0]).toBe("Deleted Messages");
    expect(specialFolderFallbacks("163", "\\Drafts")).toContain("草稿箱");
    expect(specialFolderFallbacks("qq", "\\Inbox")).toEqual(["INBOX"]);
    expect(specialFolderFallbacks("custom", "\\Junk")).toContain("Spam");
  });
});

describe("isPrivateOrMetadataHost", () => {
  it("blocks loopback, RFC1918, and cloud metadata", () => {
    expect(isPrivateOrMetadataHost("127.0.0.1")).toBe(true);
    expect(isPrivateOrMetadataHost("10.0.0.5")).toBe(true);
    expect(isPrivateOrMetadataHost("192.168.1.1")).toBe(true);
    expect(isPrivateOrMetadataHost("169.254.169.254")).toBe(true);
    expect(isPrivateOrMetadataHost("imap.qq.com")).toBe(false);
  });

  it("blocks IPv6 loopback, link-local, ULA, and mapped IPv4", () => {
    expect(isBlockedIp("::1")).toBe(true);
    expect(isBlockedIp("fe80::1")).toBe(true);
    expect(isBlockedIp("fd12:3456:789a::1")).toBe(true);
    expect(isBlockedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrMetadataHost("[::1]")).toBe(true);
    expect(isBlockedIp("8.8.8.8")).toBe(false);
  });
});

describe("assertPublicMailHost", () => {
  it("rejects names that resolve to a private address", async () => {
    await expect(
      assertPublicMailHost("evil.example", async () => [{ address: "127.0.0.1" }]),
    ).rejects.toThrow(/private or metadata/);
  });

  it("allows names that resolve only to public addresses", async () => {
    await expect(
      assertPublicMailHost("imap.qq.com", async () => [{ address: "8.8.8.8" }]),
    ).resolves.toBeUndefined();
  });

  it("rejects private host literals even when viaProxy", async () => {
    await expect(assertPublicMailHost("127.0.0.1", async () => [], { viaProxy: true })).rejects.toThrow(
      /not allowed/,
    );
  });

  it("skips DNS privacy check when viaProxy", async () => {
    await expect(
      assertPublicMailHost(
        "imap.qq.com",
        async () => {
          throw new Error("lookup should not run");
        },
        { viaProxy: true },
      ),
    ).resolves.toBeUndefined();
  });
});
