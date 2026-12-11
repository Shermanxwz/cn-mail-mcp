import { describe, expect, it } from "vitest";
import { parseUnsubscribeHeaders } from "./unsubscribe.js";

describe("parseUnsubscribeHeaders", () => {
  it("unfolds headers case-insensitively and preserves the provider's preferred order", () => {
    expect(
      parseUnsubscribeHeaders(
        Buffer.from(
          "LIST-Unsubscribe: <https://newsletter.example/u?id=1>,\r\n" +
            "\t<mailto:leave@newsletter.example?subject=unsubscribe>\r\n" +
            "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
        ),
      ),
    ).toEqual({
      urls: ["https://newsletter.example/u?id=1", "mailto:leave@newsletter.example?subject=unsubscribe"],
      oneClick: true,
    });
  });

  it("ignores nested comments and whitespace inside URI brackets", () => {
    expect(
      parseUnsubscribeHeaders(
        "List-Unsubscribe: (comment (nested)) <https://example.com/u?\r\n\tref=abc> (comment), " +
          "<mailto:list@example.com> trailing prose",
      ),
    ).toEqual({ urls: ["https://example.com/u?ref=abc", "mailto:list@example.com"], oneClick: false });
  });

  it("ignores unrelated headers and stops at the body", () => {
    expect(
      parseUnsubscribeHeaders(
        "Subject: <https://example.com/private>\r\n\r\n" +
          "List-Unsubscribe: <https://example.com/body>\r\n",
      ),
    ).toEqual({ urls: [], oneClick: false });
  });

  it("rejects unsafe schemes, credentials and encoded CR/LF, and deduplicates", () => {
    expect(
      parseUnsubscribeHeaders(
        "List-Unsubscribe: <http://example.com/u>, <javascript:alert(1)>, " +
          "<https://user:pass@example.com/u>, <mailto:list@example.com?subject=a%0D%0ABcc:x>, " +
          "<https://example.com/u>, <https://example.com/u>\n",
      ),
    ).toEqual({ urls: ["https://example.com/u"], oneClick: false });
  });

  it("does not report one-click for mailto-only headers or ambiguous POST fields", () => {
    const post = "List-Unsubscribe-Post: List-Unsubscribe=One-Click\n";
    expect(parseUnsubscribeHeaders("List-Unsubscribe: <mailto:list@example.com>\n" + post))
      .toEqual({ urls: ["mailto:list@example.com"], oneClick: false });
    expect(parseUnsubscribeHeaders("List-Unsubscribe: <https://example.com/u>\n" + post + post))
      .toEqual({ urls: ["https://example.com/u"], oneClick: false });
  });

  it("does not report one-click with multiple HTTPS candidates", () => {
    expect(parseUnsubscribeHeaders(
      "List-Unsubscribe: <https://example.com/u>, <https://example.com/v>\n" +
        "List-Unsubscribe-Post: List-Unsubscribe=One-Click\n",
    ).oneClick).toBe(false);
  });

  it("fails closed on duplicate List-Unsubscribe or oversized input", () => {
    const list = "List-Unsubscribe: <https://example.com/u>\n";
    expect(parseUnsubscribeHeaders(list + list)).toEqual({ urls: [], oneClick: false });
    expect(parseUnsubscribeHeaders(list + "x".repeat(16_384))).toEqual({ urls: [], oneClick: false });
  });

  it("caps URI count and URI length", () => {
    const links = Array.from({ length: 12 }, (_, i) => `<https://example.com/${i}>`);
    expect(parseUnsubscribeHeaders(`List-Unsubscribe: ${links.join(", ")}`).urls).toHaveLength(10);
    expect(parseUnsubscribeHeaders(`List-Unsubscribe: <https://example.com/${"x".repeat(2048)}>`).urls)
      .toEqual([]);
  });
});
