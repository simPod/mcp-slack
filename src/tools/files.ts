import { z } from 'zod';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { FilesUploadV2Arguments, WebClient } from '@slack/web-api';
import { registerTool, rawToolResult } from '@/tools/registry.ts';
import type { ToolDeps } from '@/tools/registry.ts';
import { formatResponse, shapeFile } from '@/format/index.ts';

type UploadResult = Awaited<ReturnType<WebClient['filesUploadV2']>>;

interface RawFileInfo {
  id?: string;
  name?: string;
  title?: string;
  mimetype?: string;
  size?: number;
  permalink?: string;
  url_private?: string;
  url_private_download?: string;
  is_external?: boolean;
  channels?: string[];
  groups?: string[];
  ims?: string[];
  shares?: {
    public?: Record<string, unknown>;
    private?: Record<string, unknown>;
  };
}

interface FileInfoResult {
  file?: RawFileInfo;
}

/** Bound all embedded content, including files that are not images. */
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

/**
 * Mimetypes renderable as an image content block. Other files are embedded
 * as text or binary resources without exposing Slack credentials.
 */
const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** Unknown/private-only sharing is not proof of access to an allowlisted channel. */
function assertFileAllowed(file: RawFileInfo, channelIds: readonly string[]): void {
  if (channelIds.length === 0) {
    return;
  }
  const sharedChannels = [
    ...(file.channels ?? []),
    ...(file.groups ?? []),
    ...(file.ims ?? []),
    ...Object.keys(file.shares?.public ?? {}),
    ...Object.keys(file.shares?.private ?? {}),
  ];
  if (!sharedChannels.some((id) => channelIds.includes(id))) {
    throw new Error('File is not shared in a configured SLACK_CHANNEL_IDS channel.');
  }
}

async function allowedUploadPath(filePath: string, root: string | undefined): Promise<string> {
  if (root === undefined) {
    throw new Error('Local file uploads are disabled. Set SLACK_MCP_UPLOAD_ROOT to enable them.');
  }
  const canonicalRoot = await realpath(root);
  const canonicalFile = await realpath(resolve(canonicalRoot, filePath));
  const fromRoot = relative(canonicalRoot, canonicalFile);
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error('file_path must be inside SLACK_MCP_UPLOAD_ROOT.');
  }
  return canonicalFile;
}

async function saveOriginal(root: string, name: string | undefined, bytes: Uint8Array) {
  const extension = extname(name ?? '');
  const filename = /^[.][a-z0-9]{1,10}$/i.test(extension) ? `original${extension}` : 'original';
  const directory = await mkdtemp(join(root, 'slack-'));
  const path = join(directory, filename);
  try {
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
    return path;
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export function registerFileTools(server: McpServer, deps: ToolDeps, downloadRoot?: string): void {
  registerTool(server, deps, {
    name: 'upload_file',
    title: 'Upload a file',
    description:
      'Upload a file to Slack via the modern upload flow (filesUploadV2). Provide inline ' +
      '`content` or a local `file_path`.',
    inputSchema: {
      filename: z.string().describe('File name including extension.'),
      content: z
        .string()
        .optional()
        .describe('Inline file content (mutually exclusive with file_path).'),
      file_path: z.string().optional().describe('Local path to a file to upload.'),
      channel_id: z.string().optional().describe('Channel to share the file into.'),
      title: z.string().optional().describe('Title shown in Slack.'),
      initial_comment: z.string().optional().describe('Message posted alongside the file.'),
      thread_ts: z.string().optional().describe('Share into this thread.'),
    },
    handler: async (args, ctx) => {
      if (args.content === undefined && args.file_path === undefined) {
        throw new Error('Provide either `content` or `file_path`.');
      }
      if (args.content !== undefined && args.file_path !== undefined) {
        throw new Error('Provide only one of `content` or `file_path`, not both.');
      }
      if (ctx.slack.channelIds.length > 0 && args.channel_id === undefined) {
        throw new Error('channel_id is required when SLACK_CHANNEL_IDS is configured.');
      }
      const filePath =
        args.file_path === undefined
          ? undefined
          : await allowedUploadPath(args.file_path, ctx.config.uploadRoot);
      const uploadArgs = {
        filename: args.filename,
        ...(args.content !== undefined ? { content: args.content } : {}),
        ...(filePath !== undefined ? { file: filePath } : {}),
        ...(args.channel_id !== undefined ? { channel_id: args.channel_id } : {}),
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.initial_comment !== undefined ? { initial_comment: args.initial_comment } : {}),
        ...(args.thread_ts !== undefined ? { thread_ts: args.thread_ts } : {}),
      } as FilesUploadV2Arguments;
      const res = await ctx.slack.call<UploadResult>(
        'bot-preferred',
        (c) => c.filesUploadV2(uploadArgs),
        // Slack may refuse the final step after the SDK has uploaded the bytes.
        { allowIdentityFallback: false },
      );
      const files = res.files.flatMap((completion) => completion.files ?? []);
      return { ok: true, files: files.map(shapeFile) };
    },
  });

  registerTool(server, deps, {
    name: 'get_file',
    title: 'Fetch a file',
    description:
      "Fetch a Slack file by ID (as listed in a message's `files`). Downloads supported images " +
      'as viewable image content and other files as embedded text or binary resources. Files ' +
      'above `max_bytes` return metadata only. With `save_to_disk`, writes the original bytes ' +
      'to the configured local download directory and returns its path. Requires `files:read`.',
    inputSchema: {
      file_id: z.string().describe("File ID (e.g. F0123456789), from a message's `files` field."),
      save_to_disk: z
        .boolean()
        .optional()
        .describe('Save the original file locally instead of embedding it. Requires local setup.'),
      max_bytes: z
        .number()
        .int()
        .positive()
        .max(MAX_DOWNLOAD_BYTES)
        .optional()
        .describe(
          `Max bytes to download; larger files return metadata only. Default ${DEFAULT_MAX_BYTES}, maximum ${MAX_DOWNLOAD_BYTES}.`,
        ),
    },
    handler: async (args, ctx) => {
      const localRoot = args.save_to_disk ? downloadRoot : undefined;
      if (args.save_to_disk && localRoot === undefined) {
        throw new Error('Local downloads require stdio and SLACK_MCP_DOWNLOAD_ROOT.');
      }

      const info = await ctx.slack.call<FileInfoResult>('bot-preferred', (c) =>
        c.files.info({ file: args.file_id }),
      );
      const file = info.file;
      if (file === undefined) {
        throw new Error(`File ${args.file_id} not found.`);
      }
      assertFileAllowed(file, ctx.slack.channelIds);
      const shaped = shapeFile(file);
      const mimetype = file.mimetype ?? '';
      const url = file.url_private_download ?? file.url_private;
      const maxBytes = args.max_bytes ?? DEFAULT_MAX_BYTES;

      const metadata = (note: string): unknown => ({ file: shaped, download_url: url, note });

      if (url === undefined) {
        return metadata('No download URL available for this file.');
      }
      if (file.size !== undefined && file.size > maxBytes) {
        return metadata(
          `File size (${file.size}B) exceeds max_bytes (${maxBytes}); metadata only.`,
        );
      }

      const source = URL.canParse(url) ? new URL(url) : undefined;
      if (
        file.is_external ||
        source?.origin !== 'https://files.slack.com' ||
        source.username ||
        source.password
      ) {
        return metadata('File is not hosted on the Slack file server.');
      }

      const { bytes, contentType } = await ctx.slack.fetchFileBytes('bot-preferred', url, maxBytes);
      if (bytes.byteLength > maxBytes) {
        return metadata(
          `File size (${bytes.byteLength}B) exceeds max_bytes (${maxBytes}); metadata only.`,
        );
      }

      if (localRoot !== undefined) {
        if (file.size !== undefined && bytes.byteLength !== file.size) {
          throw new Error('Download size does not match the Slack file size.');
        }
        if (contentType?.startsWith('text/html') && mimetype !== 'text/html') {
          throw new Error('Slack returned an HTML page instead of the original file.');
        }
        return { file: shaped, path: await saveOriginal(localRoot, file.name, bytes) };
      }

      const base64 = Buffer.from(bytes).toString('base64');
      const summary = { type: 'text' as const, text: formatResponse({ file: shaped }, ctx.format) };
      if (!INLINE_IMAGE_TYPES.has(mimetype)) {
        const resource = {
          uri: `slack://files/${encodeURIComponent(file.id ?? args.file_id)}`,
          mimeType: mimetype || 'application/octet-stream',
        };
        const isText =
          mimetype.startsWith('text/') ||
          mimetype === 'application/json' ||
          mimetype === 'application/xml';
        if (isText) {
          try {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            return rawToolResult([summary, { type: 'resource', resource: { ...resource, text } }]);
          } catch {
            // Preserve non-UTF-8 files byte-for-byte as a binary resource.
          }
        }
        return rawToolResult([
          summary,
          { type: 'resource', resource: { ...resource, blob: base64 } },
        ]);
      }
      return rawToolResult([summary, { type: 'image', data: base64, mimeType: mimetype }]);
    },
  });
}
