import { describe, expect, it } from "vitest";
import { selectThread, type ThreadCandidate } from "./thread.js";

const people = ["me@example.com", "friend@example.com"];

function row(uid: number, fields: Partial<ThreadCandidate> = {}): ThreadCandidate {
  return { uid, folder: "INBOX", subject: "Trip plans", date: `2026-06-${String(uid).padStart(2, "0")}T12:00:00Z`,
    messageId: `<m${uid}@example.com>`, participants: people, ...fields };
}

describe("thread matching", () => {
  it("includes ancestors and transitive replies in chronological order across folders", () => {
    const first = row(3);
    const anchor = row(5, { inReplyTo: "<m3@EXAMPLE.COM>" });
    const sent = row(6, { folder: "Sent Messages", references: "<m3@example.com> <m5@example.com>" });
    const next = row(7, { inReplyTo: "<m6@example.com>" });
    expect(selectThread(anchor, [next, anchor, sent, first], 20)).toEqual([first, anchor, sent, next]);
  });

  it("matches siblings via a shared missing ancestor and deduplicates a Sent copy", () => {
    const anchor = row(6, { inReplyTo: "<missing@example.com>" });
    const sibling = row(3, { references: "<missing@example.com>" });
    const duplicate = { ...sibling, folder: "Sent", uid: 60 };
    expect(selectThread(anchor, [duplicate, sibling], 20)).toEqual([sibling, anchor]);
  });

  it("rejects copied links from a different correspondent and keeps the anchor at a tight limit", () => {
    const anchor = row(5);
    const mistaken = row(7, { inReplyTo: "<m5@example.com>", participants: ["me@example.com", "other@example.com"] });
    const linked = row(8, { inReplyTo: "<m5@example.com>" });
    const oldest = row(3, { inReplyTo: "<m5@example.com>" });
    expect(selectThread(anchor, [mistaken, oldest, linked], 2)).toEqual([anchor, linked]);
  });

  it("falls back only for nearby, normalized reply subjects and an exact participant set", () => {
    const anchor = row(5, { subject: " Trip plans " });
    const reply = row(8, { subject: "回复： Re: Trip  plans", participants: [...people].reverse() });
    const differentFrom = row(6, { subject: "RE: Trip plans", participants: ["me@example.com", "other@example.com"] });
    const old = row(7, { subject: "Re: Trip plans", date: "2026-01-01T12:00:00Z" });
    const noPrefix = row(9);
    const knownOtherThread = row(10, { subject: "Re: Trip plans", inReplyTo: "<unknown@example.com>" });
    expect(selectThread(anchor, [old, noPrefix, reply, differentFrom, knownOtherThread], 20)).toEqual([anchor, reply]);
  });

  it("does not append unrelated subject matches to a linked conversation", () => {
    const anchor = row(5);
    const linked = row(7, { inReplyTo: "<m5@example.com>" });
    const other = row(8, { subject: "Re: Trip plans" });
    expect(selectThread(anchor, [other, linked], 20)).toEqual([anchor, linked]);
  });
});
