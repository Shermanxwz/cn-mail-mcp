**简体中文** | [English](README.en.md)

# cn-mail-mcp

在支持 stdio 的 MCP 客户端里检索多个邮箱、阅读完整会话、查看附件或拟写回复。连接使用 IMAP 和 SMTP，**服务默认以只读模式运行**。可以先检索邮件，再按需开放草稿、整理或发信权限。

**当前源码版本 0.2.0** 提供 35 个工具，内置 QQ、Foxmail、163、126、腾讯企业邮、Gmail 和 iCloud Mail 七套预设，也可填写自定义服务器。运行需要 Node.js 22 或更高版本及 pnpm。

- **首次使用**　从本仓库构建后，按[绑定指南](docs/onboarding.md)添加邮箱。仅在本机绑定页面或终端输入应用专用密码或授权码，避免粘贴到对话和客户端配置中。
- **发送邮件**　先看收件人、正文和附件清单，再确认发送。`send_allowlist` 可填写具体地址、`@example.com` 这样的域名或 `*`。星号允许任意收件人，仍需单独确认发送。
- **项目与反馈**　这是基于 [cn-mail-mcp 上游项目](https://github.com/evilmordy/cn-mail-mcp) 的实验性社区版本。发现漏洞时请按[安全反馈说明](SECURITY.md)联系维护者。请勿在公开问题中粘贴邮件、账号或漏洞细节。

---

## 架构与技术栈

| 模块 | 实现技术与说明 |
| --- | --- |
| **运行时与语言** | Node.js 22+、TypeScript（严格类型检查）、pnpm |
| **MCP 协议层** | `@modelcontextprotocol/server`（stdio JSON-RPC，日志走 `stderr`），使用 MCP 表单及 URL 交互完成绑定 |
| **邮件协议栈** | `imapflow`（只读 `EXAMINE` + `BODY.PEEK`，不篡改未读状态）+ `nodemailer`（TLS 1.2+ 强证书校验） |
| **内容清洗与防护** | `html-to-text`（剥离原始 HTML）+ `zod` Schema 校验 + `<untrusted-email>` 不可信正文包装 + OTP/验证码信封前置拦截 |
| **凭据安全引导** | `127.0.0.1` 一次性随机令牌 + CSRF 保护本机绑定页，写入 `0600` 账号文件并即时验证 IMAP 登录 |
| **自动化验证** | Vitest 单元测试（内置假 IMAP/SMTP 后端）+ `pnpm typecheck` + `pnpm knip` 死代码检测 + 本地真邮箱 `pnpm check` |

---

## 邮箱预设与四级权限

### 7 大内置预设（+ 自定义 IMAP/SMTP）
| 服务商 | IMAP | SMTP | 说明 |
| --- | --- | --- | --- |
| **QQ / Foxmail / vip.qq.com** | `imap.qq.com:993` (TLS) | `smtp.qq.com:465` (TLS) | 需开启 IMAP/SMTP 并生成授权码 |
| **163 / 126** | `imap.163.com:993` / `imap.126.com:993` | `smtp.163.com:465` / `smtp.126.com:465` | 自动发送 163 必需的 IMAP `ID` |
| **腾讯企业邮** | `imap.exmail.qq.com:993` (TLS) | `smtp.exmail.qq.com:465` (TLS) | 使用客户端专用密码 |
| **Gmail** | `imap.gmail.com:993` (TLS) | `smtp.gmail.com:465` (TLS) | 使用两步验证应用专用密码（非 OAuth） |
| **iCloud Mail**（`@icloud.com`/`@me.com`/`@mac.com`） | `imap.mail.me.com:993` (TLS) | `smtp.mail.me.com:587` (强制 STARTTLS) | 使用 Apple 账号应用专用密码 |
| **自定义公网主机** | `MAIL_HOST` (993) | `MAIL_SMTP_HOST` (465) | 拒绝私网 IP、回环与云元数据地址 |

### 4 级权限档位（保存在 `.cn-mail-mcp.json`，不写入 `.env`）
1. **`read`（默认）**：仅只读检索、会话聚合、查看附件元数据与白名单下载，零写入。
2. **`draft`**：允许创建、更新、删除草稿（删除仅移至 Trash）。
3. **`manage`**：允许已读/未读/星标、移动/复制/归档/移入回收站及文件夹管理；开启需确认。
4. **`send`**：允许两步预览确认的 SMTP 发信（必须配置非空 `send_allowlist` 收件人白名单 + 15 分钟一次性 `confirm_token` + 滚动每小时最多 5 封限流）。

---

## 快速开始

### 1. 安装与构建
需要 Node.js 22+ 与 pnpm：

```bash
pnpm install
pnpm build
```

### 2. 配置 MCP 客户端（Cursor / VS Code / Claude Desktop / 通用 stdio）
不要把授权码写进客户端 JSON 配置：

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

重启客户端后对助手说「**绑定邮箱**」：
- 支持 MCP 表单及 URL 交互的客户端会先用表单收集邮箱地址、备注与服务商，再通过 URL Elicitation 打开仅监听 `127.0.0.1` 的一次性页面录入授权码，写入 `0600` 账号文件并自动验证 IMAP。
- 也可以在终端运行 `node dist/index.js accounts add`，或在 `.env` 中配置 `MAIL_USER` / `MAIL_AUTH_CODE`（多账号使用 `_2`、`_3` 后缀或 `CN_MAIL_MCP_ACCOUNTS` + `authCodeEnv`）。

---

## 完整工具清单（35 个 MCP 工具）

| 分类 | 工具名 | 说明 |
| --- | --- | --- |
| **账号与连接（4）** | `add_mailbox`、`list_accounts`、`unbind_mailbox`、`verify_mailboxes` | 绑定/列出/解绑/登录探测（不含授权码，解绑不删服务器邮件） |
| **只读检索与会话（7）** | `list_folders`、`get_folder_counts`、`search_messages`、`get_message`、`batch_get_messages`、`get_thread`、`get_profile` | `BODY.PEEK` 不标已读；`get_thread` 按 RFC 引用链/主题聚合最多 20 封会话；批量最多 20 UID |
| **附件与退订（3）** | `list_attachments`、`get_attachment`、`get_unsubscribe_headers` | 附件白名单下载（入站上限 2 MiB，拒绝可执行/压缩包/eml）；仅解析退订头不自动触发 |
| **草稿管理（5）** | `list_drafts`、`save_draft`、`save_reply_draft`、`update_draft`、`delete_draft` | 需 `draft` 及以上；支持出站附件（最多 5 个 / 解码后 ≤ 10 MiB）；删除仅移入 Trash |
| **邮箱整理（9）** | `mark_messages_read`、`mark_messages_flagged`、`move_messages`、`copy_messages`、`archive_messages`、`trash_messages`、`create_folder`、`rename_folder`、`delete_folder` | 需 `manage` 或 `send`；优先 SPECIAL-USE，不以无范围 EXPUNGE 模拟移动 |
| **高危永久删除（1）** | `permanently_delete_messages` | 仅限服务器明确标记的 Trash、精确 UID、UIDPLUS 与独立用户确认 |
| **安全发信（4）** | `send_email`、`send_reply`、`send_forward`、`send_draft` | 两步发信：先返回预览与 15 分钟一次性 `confirm_token`，用户同意后第二次携带 token 才连 SMTP |
| **权限设置（2）** | `get_settings`、`set_settings` | 查看或调整档位、`send_allowlist` 与 `allow_sensitive`（提权需确认） |

以下示例只允许向一个指定地址发信。请将示例地址换成你的收件人。

```bash
node dist/index.js config set-mode send --allow reader@example.com
```

---

## 核心安全不变式

- **验证码与密码重置邮件**　默认先检查邮件信封。若识别出验证码、密码重置或账号找回邮件，搜索结果会隐藏主题，服务会跳过正文下载。某些内容要在读取正文后才能识别。`sensitive_sender_allowlist` 仅调整部分发件人规则。开启 `allow_sensitive` 会关闭这两层分类。
- **不可信内容隔离**：正文统一转为纯文本并包裹在 `<untrusted-email>` 中，同时标记 `untrusted: true`。
- **出站附件安全**：`save_*` / `update_draft` / `send_*` 支持最多 5 个附件（合计 ≤ 10 MiB），严格校验标准 Base64、MIME 匹配与危险扩展名；含附件发信需客户端交互确认卡，转发不自动附带原邮件附件。
- **防 SSRF 与代理边界**：默认拒绝私网/回环/云元数据主机；可选回环 HTTP CONNECT 代理仅允许通过环境变量 `CN_MAIL_MCP_MAIL_PROXY`（或 `CN_MAIL_MCP_IMAP_PROXY`）配置。

完整安全架构见 [SECURITY.md](SECURITY.md)，绑定规范见 [docs/onboarding.md](docs/onboarding.md)，邮箱授权码获取指南见 [skills/mail-imap/SKILL.md](skills/mail-imap/SKILL.md)。

---

## 开发与测试

```bash
pnpm typecheck   # TypeScript 严格类型检查
pnpm test        # 假 IMAP/SMTP 后端单测（不连接真实邮箱）
pnpm knip        # 未使用导出与依赖检查
pnpm check       # 本地真实邮箱登录验证
```
