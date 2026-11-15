# @avidian/mcp-slack

[![Release](https://github.com/avidianity/mcp-slack/actions/workflows/release.yml/badge.svg)](https://github.com/avidianity/mcp-slack/actions/workflows/release.yml)

A modern [Model Context Protocol](https://modelcontextprotocol.io) server for Slack, built on
Bun + TypeScript. It exposes Slack's Web API to any MCP-compatible AI agent and returns
results in [TOON](https://github.com/toon-format/toon) by default for large token savings —
with per-call JSON opt-out.

This is a rewrite of [`zencoderai/slack-mcp-server`](https://github.com/zencoderai/slack-mcp-server),
adding **dual-token auth** (bot _and_ user), the ability to **edit and delete your own
messages**, **message search**, a much wider API surface, and both **stdio** and
**Streamable HTTP** transports.

> Available on npm as [`@avidian/mcp-slack`](https://www.npmjs.com/package/@avidian/mcp-slack).

## Why TOON?

Slack responses are highly tabular (lists of channels, users, messages). TOON encodes uniform
arrays of objects as a compact header + rows, typically using **30–60% fewer tokens** than
JSON while staying lossless. Any tool call can override the format per request when the agent
prefers JSON.

## Features

- **Dual-token auth** — bot token (`xoxb-`) and/or user token (`xoxp-`), routed per tool.
- **Edit & delete your own messages** — `chat.update` / `chat.delete` via user token.
- **Message search** — `search.messages` (user token).
- **Channel & user search** — fuzzy `search_channels` / `search_users` that
  paginate server-side, so the agent finds a match in one call instead of walking every page.
- **TOON-first output** with per-call `format: "toon" | "json"`.
- **Agent-controlled paging** — `limit` is set per call; TOON gets a higher default.
- **Two transports** — stdio (default) and Streamable HTTP with Bearer auth.
- **Bounded requests** — finite deadlines and actionable `Retry-After` errors without
  automatically replaying writes whose outcome is unknown.

## Install

### Claude Code plugin

Install the plugin from this repository's marketplace:

```
/plugin install avidian-slack --marketplace avidianity/mcp-slack
```

Claude Code asks for your Slack tokens when you enable the plugin.
It stores them in your system's secure storage, not in `settings.json`.
Set the bot token, the user token, or both.
The team ID and the channel allowlist are optional.

### Standalone server

Run directly (no install):

```bash
bunx @avidian/mcp-slack      # or: npx @avidian/mcp-slack
```

Or add as a dependency:

```bash
bun add @avidian/mcp-slack
```

## Slack app setup

Create a Slack app and install it to your workspace. Grant scopes for the features you need:

**Bot token scopes** (`SLACK_BOT_TOKEN`)

```
channels:read  channels:history  groups:read  groups:history
im:history  mpim:history  chat:write  reactions:read  reactions:write
users:read  users.profile:read  pins:read  pins:write
bookmarks:read  bookmarks:write  files:read  files:write
```

**User token scopes** (`SLACK_USER_TOKEN`) — required for editing/deleting your own messages
and for message search and personal Slack to-dos.

```
chat:write  search:read
todos:read  todos:write
```

You need **at least one** of the two tokens. The user token unlocks the user-scoped tools.

### Token fallback

For tools that allow fallback, when Slack refuses the preferred token for a reason that
belongs to the token rather than the request — `missing_scope`, `not_in_channel`,
`channel_not_found`, a revoked or inactive token — the call is retried once with the other
configured token.
So a bot that was never granted `channels:history`, or was never invited to a private
channel, still reads it when a user token that can is configured.
Retrying is safe: Slack rejects these before the call does any work, so nothing can happen
twice.

Rate limits, bad arguments, and every other error are returned as-is, never retried against
the other token.
`search_messages` and the personal to-do tools require a user token and never fall back.
`upload_file` uses the bot token when configured, or the user token when it is the only one.
It does not switch tokens after a failed upload.

If fallback is attempted and both identities fail, the error names both and reports the
scopes Slack asked for:

```
Slack API error: missing_scope (needed: channels:history; provided: chat:write) Add the
missing scope to the Slack app and reinstall it, or configure a token that has it.
[bot token] Retried with the user token, which also failed: Slack API error: not_in_channel
```

## Configuration

| Variable                    | Required        | Description                                                             |
| --------------------------- | --------------- | ----------------------------------------------------------------------- |
| `SLACK_BOT_TOKEN`           | one of bot/user | Bot token, `xoxb-…`                                                     |
| `SLACK_USER_TOKEN`          | one of bot/user | User token, `xoxp-…` (edit/delete own, search)                          |
| `SLACK_TEAM_ID`             | no              | Workspace id, `T…`; scopes listings for org-level tokens                |
| `SLACK_CHANNEL_IDS`         | no              | Comma-separated channel-ID allowlist (enforced boundary)                |
| `AUTH_TOKEN`                | no              | Bearer token for HTTP transport (auto-generated if unset)               |
| `SLACK_MCP_DEFAULT_FORMAT`  | no              | `toon` (default) or `json`                                              |
| `SLACK_MCP_ALLOWED_HOSTS`   | no              | HTTP: extra `Host` values to accept (enables protection on `0.0.0.0`)   |
| `SLACK_MCP_ALLOWED_ORIGINS` | no              | HTTP: allowed `Origin` values for browser clients                       |
| `SLACK_MCP_UPLOAD_ROOT`     | no              | Enable local-path uploads only inside this directory; disabled if unset |

Transport options are passed as CLI flags: `--transport stdio\|http`, `--port <n>`, `--host <h>`.

When `SLACK_CHANNEL_IDS` is set it is a real access boundary, not just a list filter:
every channel-scoped tool call must target a channel ID in the list, or it is rejected
before reaching Slack. `list_channels`, `search_channels`, `search_messages`,
and `list_scheduled_messages` return only allowlisted channels. The allowlist matches on
channel **IDs**, so pass IDs (not names) to channel-scoped tools when it is set.
`get_file` requires evidence that the file is shared in an allowlisted channel; unknown
sharing and private-only files are rejected. Uploads must specify an allowlisted `channel_id`.
Restricted searches omit workspace-wide totals and page counts, which could reveal matches
outside the allowlist. Result pages may be empty after filtering.
The personal to-do tools are unavailable with an allowlist because Slack's to-do API
has no channel filter and updates accept opaque to-do IDs.

`SLACK_TEAM_ID` is optional and only relevant for org-level (Enterprise Grid) tokens, where
it scopes workspace-wide listings (`list_channels`, `get_users`) and message search to one team.

### HTTP transport security

The HTTP transport requires a Bearer token and enables DNS-rebinding protection automatically
when bound to a concrete host (loopback or a specific address). For a wildcard bind
(`--host 0.0.0.0`) no canonical host can be derived, so set `SLACK_MCP_ALLOWED_HOSTS` to the
public `host:port` value(s) to keep protection on — otherwise it is disabled with a warning
and only Bearer auth applies. Set `SLACK_MCP_ALLOWED_ORIGINS` for browser-based clients.

At most 128 concurrent sessions are kept; further `initialize` requests get a 503 until a
session is closed (`DELETE /mcp`), so an unclosed-session loop cannot exhaust memory.

Local `file_path` uploads are disabled by default. To enable them, set
`SLACK_MCP_UPLOAD_ROOT` to a dedicated upload directory. Relative paths resolve inside that
directory, and absolute paths and symlinks must resolve inside it too. Inline `content`
uploads do not require filesystem access. Keep the upload directory separate from secrets
and configuration; do not let untrusted processes modify its directory structure.

## Usage

### Claude Desktop / MCP client (stdio)

```json
{
  "mcpServers": {
    "slack": {
      "command": "bunx",
      "args": ["@avidian/mcp-slack"],
      "env": {
        "SLACK_BOT_TOKEN": "xoxb-…",
        "SLACK_USER_TOKEN": "xoxp-…",
        "SLACK_TEAM_ID": "T…"
      }
    }
  }
}
```

### Streamable HTTP

```bash
SLACK_BOT_TOKEN=xoxb-… SLACK_TEAM_ID=T… AUTH_TOKEN=secret \
  bunx @avidian/mcp-slack --transport http --port 3000
```

Then point your MCP client at `http://localhost:3000/mcp` with header
`Authorization: Bearer secret`.

### Programmatic (embed in your own app)

The package also works as an ESM library (with bundled TypeScript types; Bun
gets its own build via the `bun` export condition):

```ts
import { loadConfig, createServer, startHttp, startStdio } from '@avidian/mcp-slack';

const config = loadConfig({ SLACK_BOT_TOKEN: 'xoxb-…' }); // or loadConfig() for process.env
const server = createServer(config);

await startStdio(server); // or:
await startHttp(() => createServer(config), {
  host: '127.0.0.1',
  port: 3000,
  authToken: 'secret',
});
```

`SlackClient`, `SlackApiError`, `SlackAuthError`, and the `Config` /
`HttpOptions` types are exported too. Importing the library has no side
effects — only the CLI entry parses argv and starts a transport.

## Tools

Every tool accepts an optional `format` (`"toon"` | `"json"`). Paginated tools accept an
optional `limit` (agent-controlled; clamped only to Slack's per-method maximum).

**Finding things without pagination hell:**

- `search_channels` / `search_users` — fuzzy search (powered by
  [fuse.js](https://www.fusejs.io/)) that pages through the workspace server-side and returns
  ranked matches in one call. No need to walk `list_channels` / `get_users`.
- `get_channel_history` accepts an optional `user` (user ID). When set, the server pages
  history internally and returns only that sender's messages, so you don't fetch a page and
  filter it yourself. Combine with `oldest` / `latest` for a time range.
- `search_messages` accepts optional `channel` and `user`, folded into `in:` / `from:`
  search operators for you. Pass an ID (`C…` / `U…`) or a single-word name/handle — Slack's
  operators have no syntax for multi-word values, so values with spaces are rejected; resolve a
  display name to an ID with `search_users` first. **Requires the user token's
  `search:read` scope** — a `missing_scope` error means you need to add it in the Slack app
  config and reinstall.
- Fuzzy `query` values (`search_channels` / `search_users`) must be at least 2
  characters.

Sensible defaults keep results focused:

- `list_channels` / `search_channels` return only channels the token identity has
  joined. Pass `include_non_member: true` to include channels it has not joined. (A configured
  `SLACK_CHANNEL_IDS` allowlist is returned as-is — it is already an explicit set.)
- `get_users` / `search_users` exclude deactivated (deleted) users. Pass
  `include_deleted: true` to include them.
- `get_users`, `search_users`, and `get_user_profile` return full Slack user objects.
  Avatar URLs are under `profile.image_*` (for example, `profile.image_192`).
  Other profile fields, such as `profile.email`, are included when Slack returns them.

**Messaging (`chat.*`)**

Message reads preserve Block Kit blocks and attachments in both output formats.
Post, reply, edit, ephemeral, and scheduled-message tools reject text above 40,000 characters.
Their results retain Slack's returned text and warnings rather than reporting silent truncation
as an unchanged successful post. Edit/delete operations try the other configured identity only
after an explicit permission refusal, never after a timeout or uncertain request failure.

Slack API requests have a 30-second per-request timeout. Automatic SDK retries are disabled
for reads and writes; rate limits return a retry hint instead of holding the call open.
File downloads have a 30-second deadline per identity attempt and a streaming byte cap
(5 MiB by default). A caller may explicitly retry a safe read; reconcile uncertain writes
before sending them again.

| Tool                       | Slack method                     | Token      |
| -------------------------- | -------------------------------- | ---------- |
| `post_message`             | `chat.postMessage`               | bot        |
| `reply_to_thread`          | `chat.postMessage` (`thread_ts`) | bot        |
| `update_message`           | `chat.update`                    | user → bot |
| `delete_message`           | `chat.delete`                    | user → bot |
| `post_ephemeral`           | `chat.postEphemeral`             | bot        |
| `schedule_message`         | `chat.scheduleMessage`           | bot        |
| `list_scheduled_messages`  | `chat.scheduledMessages.list`    | bot        |
| `delete_scheduled_message` | `chat.deleteScheduledMessage`    | bot        |
| `get_permalink`            | `chat.getPermalink`              | bot        |

**Conversations**

| Tool                  | Slack method                                     |
| --------------------- | ------------------------------------------------ |
| `list_channels`       | `conversations.list`                             |
| `search_channels`     | `conversations.list` (server-side paged + fuzzy) |
| `get_channel_history` | `conversations.history` (optional `user` filter) |
| `get_thread_replies`  | `conversations.replies`                          |
| `get_channel_info`    | `conversations.info`                             |
| `get_channel_members` | `conversations.members`                          |
| `join_channel`        | `conversations.join`                             |
| `mark_read`           | `conversations.mark`                             |

Conversation tools prefer the bot token and fall back to the user token when the bot
cannot see the channel — see [Token fallback](#token-fallback).

History and thread messages carry a compact `files` column (`id:mimetype` per
attachment); pass an id to `get_file` to fetch the bytes. Supported images return viewable
image content. Other files return embedded text or binary resources, so clients do not
need Slack credentials to download a private URL. UTF-8 text files are returned as text;
other encodings remain byte-preserving binary resources.

`max_bytes` applies to every file type: 5 MiB by default, with a hard maximum of 20 MiB.
Files known to exceed the requested cap return metadata only. A download that exceeds
the cap while streaming fails rather than buffering the entire file.

For local clients that need the original file on disk, set `SLACK_MCP_DOWNLOAD_ROOT` to
an existing absolute directory in the stdio server's environment. Call `get_file` with
`save_to_disk: true`. It returns the file metadata and a `path` to the unmodified bytes in
a new private subdirectory. This option is disabled for the HTTP CLI. Delete local copies
when no longer needed. Only Slack-hosted files can be downloaded with Slack credentials.

**Reactions / Pins / Bookmarks**

| Tool                                                  | Slack method                  |
| ----------------------------------------------------- | ----------------------------- |
| `add_reaction` / `remove_reaction` / `get_reactions`  | `reactions.add\|remove\|get`  |
| `add_pin` / `remove_pin` / `list_pins`                | `pins.add\|remove\|list`      |
| `add_bookmark` / `remove_bookmark` / `list_bookmarks` | `bookmarks.add\|remove\|list` |

**Users / Search / Files**

| Tool               | Slack method                                   | Token    |
| ------------------ | ---------------------------------------------- | -------- |
| `get_users`        | `users.list`                                   | bot      |
| `search_users`     | `users.list` (server-side paged + fuzzy)       | bot      |
| `get_user_profile` | `users.info`                                   | bot      |
| `search_messages`  | `search.messages` (`channel` / `user` scoping) | **user** |
| `upload_file`      | `filesUploadV2`                                | bot      |
| `get_file`         | `files.info` + authenticated download          | bot      |

`upload_file` returns the file IDs from the Slack SDK's completion responses. The upload
can fail after Slack has received the file bytes. Correct the selected token's permissions
if Slack refuses the upload, and check its outcome before trying again.

**Personal Slack to-dos**

| Tool          | Slack method   | User token scope |
| ------------- | -------------- | ---------------- |
| `list_todos`  | `todos.list`   | `todos:read`     |
| `create_todo` | `todos.create` | `todos:write`    |
| `update_todo` | `todos.update` | `todos:write`    |

`list_todos` starts with pending items. Pass `status: "all"` to include completed and
snoozed items, and use `nextCursor` for the next page. Use Unix timestamps in seconds
for due dates and snooze times. Use `date_due: 0` to clear a due date.

## Development

```bash
bun install
bun run typecheck     # strict TypeScript
bun run lint          # typescript-eslint (strict, type-checked)
bun run format:check  # Prettier
bun test              # bun:test
```

## License

MIT
