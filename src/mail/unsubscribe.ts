const MAX_HEADER_BYTES = 16_384;
const MAX_URL_LENGTH = 2_048;
const MAX_URLS = 10;

type UnsubscribeHeaders = { urls: string[]; oneClick: boolean };

/** Parse only the two List-Unsubscribe fields. Returned URLs are untrusted data, not actions. */
export function parseUnsubscribeHeaders(raw: Buffer | string): UnsubscribeHeaders {
  if ((typeof raw === "string" ? Buffer.byteLength(raw) : raw.length) > MAX_HEADER_BYTES) {
    return { urls: [], oneClick: false };
  }

  const fields = new Map<string, string[]>();
  let field: string | undefined;
  for (const line of raw.toString().split(/\r?\n/)) {
    if (!line) break; // Do not accept values from a message body.
    if (/^[ \t]/.test(line)) {
      const values = field ? fields.get(field) : undefined;
      if (values) {
        const last = values.length - 1;
        values[last] = `${values[last] ?? ""} ${line.trim()}`;
      }
      continue;
    }
    field = undefined;
    const match = /^(list-unsubscribe(?:-post)?):[ \t]*(.*)$/i.exec(line);
    if (!match?.[1]) continue;
    field = match[1].toLowerCase();
    const values = fields.get(field) ?? [];
    values.push(match[2] ?? "");
    fields.set(field, values);
  }

  const list = fields.get("list-unsubscribe");
  // Duplicate fields are ambiguous. Never combine independently supplied values.
  if (list?.length !== 1) return { urls: [], oneClick: false };

  const urls = new Set<string>();
  let cursor = skipComments(list[0] ?? "", 0);
  const value = list[0] ?? "";
  let httpsCount = 0;
  let httpCount = 0;
  while (value[cursor] === "<") {
    const end = value.indexOf(">", cursor + 1);
    if (end < 0) break;
    const uri = value.slice(cursor + 1, end).replace(/[ \t]/g, "");
    if (uri.includes("<")) break;
    if (/^https:\/\//i.test(uri)) httpsCount++;
    if (/^http:\/\//i.test(uri)) httpCount++;
    if (urls.size < MAX_URLS && isAllowedUri(uri)) urls.add(uri);
    cursor = skipComments(value, end + 1);
    if (value[cursor] !== ",") break;
    cursor = skipComments(value, cursor + 1);
  }

  const post = fields.get("list-unsubscribe-post");
  return {
    urls: [...urls],
    // This is a declared capability, not proof of DKIM verification or permission to POST.
    oneClick:
      post?.length === 1 &&
      /^List-Unsubscribe=One-Click$/i.test(post[0]?.trim() ?? "") &&
      httpsCount === 1 && httpCount === 0 &&
      [...urls].some((url) => /^https:\/\//i.test(url)),
  };
}

// RFC 2369 allows comments outside URI brackets, including nested comments.
function skipComments(value: string, start: number): number {
  let cursor = start;
  while (cursor < value.length) {
    if (value[cursor] === " " || value[cursor] === "\t") cursor++;
    else if (value[cursor] === "(") {
      let depth = 1;
      cursor++;
      while (cursor < value.length && depth > 0) {
        const char = value[cursor++];
        if (char === "\\") cursor++;
        else if (char === "(") depth++;
        else if (char === ")") depth--;
      }
      if (depth > 0) return value.length;
    } else break;
  }
  return cursor;
}

function isAllowedUri(value: string): boolean {
  if (
    !value ||
    value.length > MAX_URL_LENGTH ||
    /[\x00-\x20\x7f\\]/.test(value) ||
    /%0[ad]/i.test(value) ||
    !/^(?:https:\/\/|mailto:)/i.test(value)
  ) {
    return false;
  }
  try {
    const url = new URL(value);
    if (url.protocol === "https:") {
      return !!url.hostname && !url.username && !url.password;
    }
    return (
      url.protocol === "mailto:" &&
      /^[^@/?#,]+@[^@/?#,]+(?:,[^@/?#,]+@[^@/?#,]+)*$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}
