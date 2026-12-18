import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { cursorOption, registerTool } from '@/tools/registry.ts';
import type { ToolDeps } from '@/tools/registry.ts';

const statuses = ['pending', 'completed', 'snoozed'] as const;
const title = z.string().min(1).max(500).optional();
const timestamp = z.number().int().max(4_294_967_295);

interface TodoListResult {
  todos: unknown[];
  response_metadata?: { next_cursor?: string };
}

interface TodoWriteResult {
  todo: unknown;
}

export function registerTodoTools(server: McpServer, deps: ToolDeps): void {
  registerTool(server, deps, {
    name: 'list_todos',
    title: 'List personal Slack to-dos',
    description:
      'List the authenticated user’s Slack to-dos, including saved messages and files. Requires todos:read.',
    inputSchema: {
      status: z
        .enum([...statuses, 'all'])
        .optional()
        .describe('Filter by status. Defaults to pending; use all to include every status.'),
      sort_by: z
        .enum(['date_due', 'date_created'])
        .optional()
        .describe('Sort by due date (default) or creation date.'),
      sort_direction: z.enum(['asc', 'desc']).optional().describe('Defaults to ascending.'),
      limit: z.number().int().min(1).max(50).optional().describe('Page size. Defaults to 20.'),
      cursor: cursorOption.describe(
        'Use nextCursor with the same status, sort_by, and sort_direction.',
      ),
    },
    handler: async ({ status, sort_by, sort_direction, limit, cursor }, { slack }) => {
      const result = await slack.call<TodoListResult>('user-required', (client) =>
        client.apiCall('todos.list', { status, sort_by, sort_direction, limit, cursor }),
      );
      const nextCursor = result.response_metadata?.next_cursor;
      return { todos: result.todos, ...(nextCursor ? { nextCursor } : {}) };
    },
  });

  registerTool(server, deps, {
    name: 'create_todo',
    title: 'Create a personal Slack to-do',
    description:
      'Create a personal to-do from free text or save a Slack message as a to-do. Requires todos:write.',
    inputSchema: {
      title: title.describe(
        'Plain-text title for a manual to-do. Omit for a to-do from a message.',
      ),
      channel_id: z.string().min(1).optional().describe('Source channel ID. Use with message_ts.'),
      message_ts: z
        .string()
        .min(1)
        .optional()
        .describe('Source message timestamp. Use with channel_id.'),
      date_due: timestamp
        .min(2)
        .optional()
        .describe('Optional due date as a Unix timestamp in seconds.'),
    },
    handler: async ({ title, channel_id, message_ts, date_due }, { slack }) => {
      if ((channel_id === undefined) !== (message_ts === undefined)) {
        throw new Error('Provide channel_id and message_ts together.');
      }
      if (title === undefined && channel_id === undefined) {
        throw new Error('Provide a title for a manual to-do or identify the source message.');
      }

      const result = await slack.call<TodoWriteResult>('user-required-no-retry', (client) =>
        client.apiCall('todos.create', { title, channel_id, message_ts, date_due }),
      );
      return result.todo;
    },
  });

  registerTool(server, deps, {
    name: 'update_todo',
    title: 'Update a personal Slack to-do',
    description:
      'Complete, reopen, snooze, reschedule, or rename a personal to-do. Requires todos:write.',
    inputSchema: {
      todo_id: z.string().min(1).describe('Opaque to-do ID from list_todos or create_todo.'),
      status: z
        .enum(statuses)
        .optional()
        .describe('Use pending to reopen or wake a to-do, or snoozed with date_snoozed_until.'),
      title: title.describe('New title. Only manual to-dos can be renamed.'),
      date_due: timestamp
        .min(0)
        .optional()
        .describe('New due date as a Unix timestamp in seconds. Use 0 to clear it.'),
      date_snoozed_until: timestamp
        .min(0)
        .optional()
        .describe(
          'Wake time as a Unix timestamp in seconds. Also updates an existing snooze on its own.',
        ),
    },
    handler: async ({ todo_id, status, title, date_due, date_snoozed_until }, { slack }) => {
      if (
        status === undefined &&
        title === undefined &&
        date_due === undefined &&
        date_snoozed_until === undefined
      ) {
        throw new Error('Provide at least one field to update.');
      }
      if (status === 'snoozed' && date_snoozed_until === undefined) {
        throw new Error('Provide date_snoozed_until when setting status to snoozed.');
      }

      const result = await slack.call<TodoWriteResult>('user-required-no-retry', (client) =>
        client.apiCall('todos.update', { todo_id, status, title, date_due, date_snoozed_until }),
      );
      return result.todo;
    },
  });
}
