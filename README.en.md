[简体中文](README.md) | **English**

# cn-mail-mcp

Search multiple mailboxes, read conversation threads, inspect attachments and draft replies in an MCP client that supports stdio. The server connects over IMAP and SMTP. **The server starts in read-only mode by default.** Enable drafting, mailbox management or sending when you need them.

**Source version 0.2.0** includes 35 tools and seven presets for QQ, Foxmail, 163, 126, Tencent Exmail, Gmail and iCloud Mail. You can also configure custom servers. Building from this repository requires Node.js 22 or later and pnpm.

- **First connection**　Build the project and follow the [mailbox setup guide](docs/onboarding.md). Enter the app password or authorization code on the local setup page or in your terminal. Keep it out of chat and MCP client configuration.
- **Sending**　Review recipients, message text and attachments before confirming delivery. The `send_allowlist` accepts individual addresses, domains such as `@example.com` and the wildcard `*`. The wildcard allows any recipient. Each send still requires confirmation.
- **Project and support**　This experimental community version builds on [upstream cn-mail-mcp](https://github.com/evilmordy/cn-mail-mcp). Follow the [security reporting guide](SECURITY.md) to contact the maintainer. Keep messages, account details and vulnerability reports out of public issues.

---

## Architecture & Tech Stack

| Layer | Implementation & Details |
| --- | --- |
| **Runtime & Language** | Node.js 22+, TypeScript (strict type checking), pnpm |
| **MCP Protocol Layer** | `@modelcontextprotocol/server` (stdio JSON-RPC on `stdout`, logs on `stderr`), supporting MCP Form + URL Elicitation |
| **Mail Protocol Stack** | `imapflow` (read-only `EXAMINE` + `BODY.PEEK` preserving unread state) + `nodemailer` (TLS 1.2+ with strict certificate verification) |
| **Sanitization & Guardrails** | `html-to-text` (strips raw HTML) + `zod` schema validation + `<untrusted-email>` body wrapping + envelope-first OTP/password-reset redaction |
| **Secure Onboarding** | One-time CSRF-protected `127.0.0.1` binding page writing `0600` local account files with immediate IMAP login verification |
| **Testing & Verification** | Vitest unit tests against a fake IMAP/SMTP backend (`pnpm test`), `pnpm typecheck`, `pnpm knip`, and local live-login check (`pnpm check`) |

---

## Email Presets & 4-Tier Permission Model

### 7 Built-In Presets (+ Custom IMAP/SMTP)
| Provider | IMAP | SMTP | Notes |
| --- | --- | --- | --- |
| **QQ / Foxmail / vip.qq.com** | `imap.qq.com:993` (TLS) | `smtp.qq.com:465` (TLS) | Enable IMAP/SMTP & generate an auth code |
| **163 / 126** | `imap.163.com:993` / `imap.126.com:993` | `smtp.163.com:465` / `smtp.126.com:465` | Automatically sends required IMAP `ID` |
| **Tencent Exmail** | `imap.exmail.qq.com:993` (TLS) | `smtp.exmail.qq.com:465` (TLS) | Uses client-specific password |
| **Gmail** | `imap.gmail.com:993` (TLS) | `smtp.gmail.com:465` (TLS) | Uses 2FA App Password (not OAuth) |
| **iCloud Mail** (`@icloud.com`/`@me.com`/`@mac.com`) | `imap.mail.me.com:993` (TLS) | `smtp.mail.me.com:587` (enforced STARTTLS) | Uses Apple Account App-Specific Password |
| **Custom Public Host** | `MAIL_HOST` (993) | `MAIL_SMTP_HOST` (465) | Blocks private IPs, loopback, and cloud metadata endpoints |

### 4 Permission Tiers (Stored in `.cn-mail-mcp.json`, never in `.env`)
1. **`read` (Default)**: Read-only search, thread grouping, attachment metadata, and allowlisted attachment downloads.
2. **`draft`**: Create, update, and soft-delete drafts (moves to Trash).
3. **`manage`**: Mark read/unread/flagged, move/copy/archive/trash messages, and manage folders (requires confirmation to enable).
4. **`send`**: Two-step preview-and-confirm SMTP sending (requires a non-empty `send_allowlist`, 15-minute single-use `confirm_token`, and a persistent rolling 5-emails/hour rate limit).

---

## Quick Start

### 1. Install & Build
Requires Node.js 22+ and pnpm:

```bash
pnpm install
pnpm build
```

### 2. Configure Your MCP Client (Cursor / VS Code / Claude Desktop / Generic stdio)
Do **not** put auth codes in your client JSON config:

```json
{
  "mcpServers": {
    "cn-mail-mcp": {
      "command": "node",
      "args": ["/ABS/PATH/cn-mail-mcp/dist/index.js"]
    }
  }
}
```

Restart your client and ask the assistant to **"bind a mailbox"**:
- Clients supporting MCP Elicitation collect address, label, and provider via form elicitation, then open a local `127.0.0.1` one-time page via URL elicitation to enter the auth code securely, save it to a `0600` file, and verify IMAP login.
- Alternatively, run `node dist/index.js accounts add` in your terminal, or configure `.env` (`MAIL_USER` / `MAIL_AUTH_CODE`, with `_2`/`_3` suffixes or `CN_MAIL_MCP_ACCOUNTS` + `authCodeEnv` for multiple accounts).

---

## Full Toolset (35 MCP Tools)

| Category | Tools | Purpose |
| --- | --- | --- |
| **Accounts & Health (4)** | `add_mailbox`, `list_accounts`, `unbind_mailbox`, `verify_mailboxes` | Bind, list, unbind (never deletes server mail), and verify login without exposing auth codes |
| **Read, Search & Threads (7)** | `list_folders`, `get_folder_counts`, `search_messages`, `get_message`, `batch_get_messages`, `get_thread`, `get_profile` | `BODY.PEEK` preserves unread state; `get_thread` groups up to 20 messages by RFC references/subject; batch reads up to 20 UIDs |
| **Attachments & Unsubscribe (3)** | `list_attachments`, `get_attachment`, `get_unsubscribe_headers` | Allowlisted inbound attachment download (max 2 MiB; blocks executables/archives/`eml`); parses unsubscribe headers without fetching links |
| **Drafts (5)** | `list_drafts`, `save_draft`, `save_reply_draft`, `update_draft`, `delete_draft` | Requires `draft`+; supports outbound attachments (up to 5 files / ≤ 10 MiB decoded); delete moves to Trash |
| **Mailbox Organization (9)** | `mark_messages_read`, `mark_messages_flagged`, `move_messages`, `copy_messages`, `archive_messages`, `trash_messages`, `create_folder`, `rename_folder`, `delete_folder` | Requires `manage` or `send`; uses server SPECIAL-USE folders and never fakes MOVE with unscoped EXPUNGE |
| **Permanent Delete (1)** | `permanently_delete_messages` | Strictly restricted to server-marked Trash, explicit UIDs, UIDPLUS support, and independent user confirmation |
| **Two-Step Sending (4)** | `send_email`, `send_reply`, `send_forward`, `send_draft` | Step 1 returns preview + 15-min single-use `confirm_token`; Step 2 sends via SMTP only after explicit confirmation |
| **Settings (2)** | `get_settings`, `set_settings` | Inspect or update permission tier, `send_allowlist`, and `allow_sensitive` (elevation requires confirmation) |

To allow one recipient, replace the example address below with that recipient’s address.

```bash
node dist/index.js config set-mode send --allow reader@example.com
```

---

## Security Invariants

- **Verification codes and password resets**　By default, the server checks the envelope first. If it detects a verification code, password reset or account recovery message, it masks the subject in search results and skips downloading the body. Some sensitive content can only be identified after the body is read. `sensitive_sender_allowlist` adjusts one sender rule. Enabling `allow_sensitive` disables both classification steps.
- **Untrusted Content Isolation**: Message bodies are converted to plain text, wrapped in `<untrusted-email>`, and tagged with `untrusted: true`.
- **Outbound Attachment Guardrails**: `save_*`, `update_draft`, and `send_*` accept up to 5 attachments (≤ 10 MiB total decoded), validating strict Base64, MIME match, and safe extensions; sending with attachments requires an interactive client confirmation card, and forwarding never auto-attaches original files.
- **Anti-SSRF & Proxy Boundaries**: Rejects private/loopback/cloud-metadata mail hosts; optional loopback HTTP CONNECT proxy is configurable strictly via `CN_MAIL_MCP_MAIL_PROXY` (or `CN_MAIL_MCP_IMAP_PROXY`) env vars.

See [SECURITY.md](SECURITY.md), [docs/onboarding.md](docs/onboarding.md), and [skills/mail-imap/SKILL.md](skills/mail-imap/SKILL.md) for full details.

---

## Development & Testing

```bash
pnpm typecheck   # Strict TypeScript checking
pnpm test        # Unit tests against fake IMAP/SMTP backend (no real login)
pnpm knip        # Unused export & dependency check
pnpm check       # Local live-mailbox login verification
```
