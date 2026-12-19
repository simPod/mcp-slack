import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { UsersInfoResponse, UsersListResponse } from '@slack/web-api';
import { registerTool, cursorOption, limitOption } from '@/tools/registry.ts';
import type { ToolDeps } from '@/tools/registry.ts';
import { resolveLimit } from '@/format/index.ts';
import { collectPages } from '@/tools/paginate.ts';
import { fuzzyRank } from '@/tools/fuzzy.ts';

const USERS_MAX = 1000;
const SEARCH_RESULT_MAX = 100;

export function registerUserTools(server: McpServer, deps: ToolDeps): void {
  registerTool(server, deps, {
    name: 'get_users',
    title: 'List users',
    description:
      'List workspace users with all fields Slack returns, including profile avatar URLs. Deactivated users are ' +
      'excluded unless `include_deleted` is set.',
    inputSchema: {
      include_deleted: z
        .boolean()
        .optional()
        .describe('Include deactivated users. Defaults to false.'),
      limit: limitOption,
      cursor: cursorOption,
    },
    handler: async (args, ctx) => {
      const res = await ctx.slack.call<UsersListResponse>('bot-preferred', (c) =>
        c.users.list({
          limit: resolveLimit(args.limit, ctx.format, USERS_MAX),
          ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
          ...(ctx.slack.teamId !== undefined ? { team_id: ctx.slack.teamId } : {}),
        }),
      );
      let users = res.members ?? [];
      if (!(args.include_deleted ?? false)) {
        users = users.filter((u) => u.deleted !== true);
      }
      return {
        users,
        nextCursor: res.response_metadata?.next_cursor,
      };
    },
  });

  registerTool(server, deps, {
    name: 'search_users',
    title: 'Search users',
    description:
      'Find users by fuzzy-matching a query against username, real name, display name, and ' +
      'email. The server paginates users.list internally, so a single call replaces walking ' +
      'every page of get_users. Full Slack user objects are ranked best-match first; `truncated` is true ' +
      'if the scan cap was hit before the directory was exhausted.',
    inputSchema: {
      query: z
        .string()
        .min(2)
        .describe(
          'Text to fuzzy-match against username, real name, display name, and email (min 2 chars).',
        ),
      include_deleted: z
        .boolean()
        .optional()
        .describe('Include deactivated users. Defaults to false.'),
      limit: limitOption,
    },
    handler: async (args, ctx) => {
      const collected = await collectPages(async (cursor) => {
        const res = await ctx.slack.call<UsersListResponse>('bot-preferred', (c) =>
          c.users.list({
            limit: USERS_MAX,
            ...(cursor !== undefined ? { cursor } : {}),
            ...(ctx.slack.teamId !== undefined ? { team_id: ctx.slack.teamId } : {}),
          }),
        );
        return { items: res.members ?? [], nextCursor: res.response_metadata?.next_cursor };
      });

      let users = collected.items;
      if (!(args.include_deleted ?? false)) {
        users = users.filter((u) => u.deleted !== true);
      }
      const ranked = fuzzyRank(args.query, users, [
        { name: 'name', weight: 2 },
        {
          name: 'real_name',
          weight: 2,
          getFn: (user) => user.real_name ?? user.profile?.real_name,
        },
        { name: 'profile.display_name', weight: 1 },
        { name: 'profile.email', weight: 1 },
      ]);
      const limit = resolveLimit(args.limit, ctx.format, SEARCH_RESULT_MAX);
      return {
        users: ranked.slice(0, limit),
        truncated: collected.truncated,
        scanned: users.length,
      };
    },
  });

  registerTool(server, deps, {
    name: 'get_user_profile',
    title: 'Get user profile',
    description: 'Get the full Slack user object for a single user, including profile avatar URLs.',
    inputSchema: {
      user: z.string().describe('User ID (e.g. U0123456789).'),
    },
    handler: async (args, ctx) => {
      const res = await ctx.slack.call<UsersInfoResponse>('bot-preferred', (c) =>
        c.users.info({ user: args.user }),
      );
      if (res.user === undefined) {
        throw new Error('Slack users.info did not return a user object.');
      }
      return res.user;
    },
  });
}
