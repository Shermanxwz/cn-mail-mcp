/** Metadata used internally for grouping; never return raw reference headers to the MCP caller. */
export type ThreadCandidate = {
  folder: string;
  uid: number;
  date?: string;
  subject?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string;
  participants?: string[];
};

export const THREAD_SCAN_PER_FOLDER = 200;
export const THREAD_LIMIT = 50;
const FALLBACK_WINDOW = 30 * 24 * 60 * 60 * 1000;
const MAX_HEADER = 16_384;

function messageIds(raw?: string): string[] {
  if (!raw) return [];
  const input = raw.slice(0, MAX_HEADER);
  const ids: string[] = [];
  const pattern = /<([^<>\s@]+)@([^<>\s@]+)>/g;
  // Domains are case-insensitive; preserve the left side to avoid conflating distinct IDs.
  for (const match of input.matchAll(pattern)) {
    if (match[1] && match[2]) ids.push(`${match[1]}@${match[2].toLowerCase()}`);
    if (ids.length >= 32) break;
  }
  return ids;
}

function messageKey(m: ThreadCandidate): string {
  return JSON.stringify([m.folder, m.uid]);
}

function normalizedSubject(subject?: string): { base: string; conversation: boolean } {
  const initial = (subject ?? "").slice(0, 512).normalize("NFKC").trim().toLowerCase();
  const base = initial.replace(/^(?:(?:re|fwd?|aw|sv|回复|答复|转发)\s*:\s*)+/i, "").replace(/\s+/g, " ").trim();
  return { base, conversation: base !== initial.replace(/\s+/g, " ") };
}

function participants(candidate: ThreadCandidate): Set<string> {
  return new Set((candidate.participants ?? []).slice(0, 100)
    .map((addr) => addr.trim().toLowerCase())
    .filter((addr) => addr.length <= 254 && /^[^\s<>@]+@[^\s<>@]+$/.test(addr)));
}

function timestamp(candidate: ThreadCandidate): number {
  const time = candidate.date === undefined ? NaN : Date.parse(candidate.date);
  return Number.isFinite(time) ? time : Infinity;
}

function chronological(a: ThreadCandidate, b: ThreadCandidate): number {
  return (timestamp(a) - timestamp(b)) || a.folder.localeCompare(b.folder) || a.uid - b.uid;
}

function recentFirst(a: ThreadCandidate, b: ThreadCandidate): number {
  const x = timestamp(a);
  const y = timestamp(b);
  if (x === Infinity && y !== Infinity) return 1;
  if (y === Infinity && x !== Infinity) return -1;
  return chronological(b, a);
}

type Indexed = {
  candidate: ThreadCandidate;
  own?: string;
  refs: Set<string>;
  people: Set<string>;
};
function index(candidate: ThreadCandidate): Indexed {
  const own = messageIds(candidate.messageId)[0];
  return {
    candidate, own,
    refs: new Set([...messageIds(candidate.inReplyTo), ...messageIds(candidate.references)].filter((id) => id !== own)),
    people: participants(candidate),
  };
}

function intersects(left: Set<string>, right: Set<string>, min = 1): boolean {
  let count = 0;
  for (const item of left) if (right.has(item) && ++count >= min) return true;
  return false;
}

function linked(a: Indexed, b: Indexed): boolean {
  const strong = Boolean((a.own && b.refs.has(a.own)) || (b.own && a.refs.has(b.own)));
  const sharedParent = intersects(a.refs, b.refs);
  if (!strong && !sharedParent) return false;

  // A single self-address in everyone’s To or From is not corroboration when both
  // complete envelopes describe different correspondents. Allow distribution-list /
  // missing metadata cases where there is only one participant per side.
  if (a.people.size >= 2 && b.people.size >= 2) return intersects(a.people, b.people, 2);
  if (a.people.size && b.people.size) return strong && intersects(a.people, b.people);
  return strong;
}

function fallback(anchor: Indexed, other: Indexed): boolean {
  if (other.refs.size > 0) return false; // an explicit, unrelated thread wins over the subject
  const a = normalizedSubject(anchor.candidate.subject);
  const b = normalizedSubject(other.candidate.subject);
  if (!a.base || a.base !== b.base || (!a.conversation && !b.conversation)) return false;
  if (anchor.people.size < 2 || anchor.people.size !== other.people.size) return false;
  if (!Array.from(anchor.people).every((addr) => other.people.has(addr))) return false;
  const age = Math.abs(timestamp(anchor.candidate) - timestamp(other.candidate));
  return Number.isFinite(age) && age <= FALLBACK_WINDOW;
}

export function selectThread(anchor: ThreadCandidate, candidates: ThreadCandidate[], limit: number): ThreadCandidate[] {
  const anchorKey = messageKey(anchor);
  const base = index(anchor);
  const seenKeys = new Set([anchorKey]);
  // Prefer the selected folder’s copy over its Sent copy. Preserve the exact anchor.
  const deduped = new Map<string, Indexed>(base.own ? [[base.own, base]] : []);
  const unique: Indexed[] = [];
  for (const candidate of candidates) {
    const key = messageKey(candidate);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const next = index(candidate);
    if (!next.own) {
      unique.push(next);
      continue;
    }
    const prev = deduped.get(next.own);
    if (!prev || (prev !== base && prev.candidate.folder !== anchor.folder && candidate.folder === anchor.folder)) deduped.set(next.own, next);
  }
  unique.push(...Array.from(deduped.values()).filter((x) => x !== base));

  const queue = [base];
  const visited = new Set([base]);
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i]!;
    for (const candidate of unique) {
      if (visited.has(candidate) || !linked(current, candidate)) continue;
      visited.add(candidate);
      queue.push(candidate);
    }
  }
  // Subject matches may add context only when no reliable reference chain was found.
  if (queue.length === 1) queue.push(...unique.filter((candidate) => fallback(base, candidate)));
  const cap = Number.isFinite(limit) ? Math.max(1, Math.min(THREAD_LIMIT, Math.floor(limit))) : 20;
  return [anchor, ...queue.slice(1).map((x) => x.candidate).sort(recentFirst).slice(0, cap - 1)]
    .sort(chronological);
}
