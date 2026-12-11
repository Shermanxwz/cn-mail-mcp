import type { attachmentSummary } from "../mail/outbound-attachments.js";
import { randomBytes } from "node:crypto";

const TTL_MS = 15 * 60 * 1000;
const MAX_PENDING = 8;

export type SendPreview = { to: string[]; cc: string[]; subject: string; body: string; attachments: ReturnType<typeof attachmentSummary> };

export type SendScope = { kind: string; accountId: string; address: string };
type Entry<T> = { expiresAt: number; scope: SendScope; preview: SendPreview; run: () => Promise<T> };

const bag = new Map<string, Entry<unknown>>();

function prune(now = Date.now()): void {
  for (const [k, v] of bag) {
    if (v.expiresAt <= now) bag.delete(k);
  }
}

export function createPendingSend<T>(scope: SendScope, preview: SendPreview, run: () => Promise<T>): string {
  prune();
  if (bag.size >= MAX_PENDING) {
    throw new Error("too many pending sends; confirm one or wait for expiry");
  }
  const token = randomBytes(16).toString("hex");
  bag.set(token, { expiresAt: Date.now() + TTL_MS, scope, preview, run: run as () => Promise<unknown> });
  return token;
}

export function getPendingSend(token: string, kind: string, accountId?: string): { scope: SendScope; preview: SendPreview } {
  prune();
  const entry = bag.get(token);
  if (!entry || entry.scope.kind !== kind || (accountId !== undefined && accountId !== entry.scope.accountId)) {
    throw new Error("confirm_token invalid, expired, already used, or belongs to a different operation or account");
  }
  return { scope: entry.scope, preview: entry.preview };
}

export function takePendingSend<T>(token: string, kind: string, accountId?: string): Entry<T> {
  getPendingSend(token, kind, accountId);
  const entry = bag.get(token) as Entry<T>;
  bag.delete(token);
  return entry;
}

export function resetPendingSendsForTest(): void {
  bag.clear();
}
