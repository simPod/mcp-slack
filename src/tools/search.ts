import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { cursorOption, limitOption, registerTool } from '@/tools/registry.ts';
import type { ToolDeps } from '@/tools/registry.ts';
import { resolveLimit } from '@/format/index.ts';

const SEARCH_MAX = 20;
const CHANNEL_TYPES = ['public_channel', 'private_channel', 'im', 'mpim'] as const;

const CHANNEL_ID = /^[CGD][A-Z0-9]{6,}$/;
const USER_ID = /^[UW][A-Z0-9]{6,}$/;

/**
 * A `channel` / `user` scoping value. Slack's `in:` / `from:` operators take a
 * single token. Resolve multi-word names to IDs before adding a filter.
 */
const scopeToken = (field: string) =>
  z
    .string()
    .refine(
      (v) => !/\s/.test(v.trim()),
      `${field} cannot contain spaces: Slack search operators take no quoted or multi-word ` +
        `values. Pass an ID (e.g. U0123456789 / C0123456789) or a single-word handle, or ` +
        `resolve the name first with search_users / search_channels.`,
    );

function buildQuery(query: string, channel: string | undefined, user: string | undefined): string {
  const parts = [query.trim()];
  if (channel !== undefined && channel.trim() !== '') {
    const c = channel.trim();
    parts.push(`in:${CHANNEL_ID.test(c) ? `<#${c}>` : `#${c.replace(/^#/, '')}`}`);
  }
  if (user !== undefined && user.trim() !== '') {
    const u = user.trim();
    parts.push(`from:${USER_ID.test(u) ? `<@${u}>` : `@${u.replace(/^@/, '')}`}`);
  }
  return parts.join(' ').trim();
}

interface SearchResult {
  results?: {
    messages?: {
      message_ts?: string;
      author_user_id?: string;
      content?: string;
      permalink?: string;
      channel_id?: string;
      channel_name?: string;
    }[];
  };
  response_metadata?: { next_cursor?: string; warnings?: string[] };
  warning?: string;
  page_limit_reached?: boolean;
}

export function registerSearchTools(server: McpServer, deps: ToolDeps): void {
  registerTool(server, deps, {
    name: 'search_messages',
    title: 'Search messages',
    description:
      'Search Slack messages with the configured user token. Each requested channel type ' +
      'requires its matching search:read scope.',
    inputSchema: {
      query: z
        .string()
        .describe('Search query (supports Slack operators such as from:, in:, before:, after:).'),
      channel: scopeToken('channel')
        .optional()
        .describe('Restrict to this channel (ID or single-word name); added as an `in:` operator.'),
      user: scopeToken('user')
        .optional()
        .describe(
          'Restrict to messages from this user (ID or single-word handle); added as a `from:` operator.',
        ),
      sort: z.enum(['score', 'timestamp']).optional().describe('Sort by relevance or time.'),
      sort_dir: z.enum(['asc', 'desc']).optional().describe('Sort direction.'),
      channel_types: z
        .array(z.enum(CHANNEL_TYPES))
        .nonempty()
        .optional()
        .describe(
          'Channel types to search. Defaults to public, private, direct, and group direct messages.',
        ),
      limit: limitOption,
      cursor: cursorOption,
    },
    handler: async (args, ctx) => {
      const query = buildQuery(args.query, args.channel, args.user);
      const res = await ctx.slack.call<SearchResult>('user-required', (c) =>
        c.apiCall('assistant.search.context', {
          query,
          channel_types: (args.channel_types ?? CHANNEL_TYPES).join(','),
          content_types: 'messages',
          include_bots: true,
          disable_semantic_search: true,
          limit: resolveLimit(args.limit, ctx.format, SEARCH_MAX),
          ...(args.sort !== undefined ? { sort: args.sort } : {}),
          ...(args.sort_dir !== undefined ? { sort_dir: args.sort_dir } : {}),
          ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        }),
      );
      if (
        res.warning === 'content_type_search_failed' ||
        res.response_metadata?.warnings?.includes('content_type_search_failed')
      ) {
        throw new Error('Slack could not search messages. No complete results were returned.');
      }
      // Search is workspace-wide, so honor the channel allowlist as a boundary
      // by dropping matches from channels outside it.
      const allow = ctx.slack.channelIds;
      let matches = res.results?.messages ?? [];
      if (allow.length > 0) {
        const allowSet = new Set(allow);
        matches = matches.filter((m) => m.channel_id !== undefined && allowSet.has(m.channel_id));
      }
      const nextCursor = res.response_metadata?.next_cursor;
      return {
        matches: matches.map((m) => ({
          ts: m.message_ts,
          user: m.author_user_id,
          channel_id: m.channel_id,
          channel_name: m.channel_name,
          text: m.content,
          permalink: m.permalink,
        })),
        nextCursor: nextCursor === '' ? undefined : nextCursor,
        ...(res.page_limit_reached ? { pageLimitReached: true } : {}),
      };
    },
  });
}
