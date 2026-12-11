import { test } from 'bun:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '@/config.ts';
import { SlackClient } from '@/slack/client.ts';
import { createServer } from '@/server.ts';

async function connect(
  mimetype: string,
  bytes: Uint8Array,
  size = bytes.byteLength,
  downloadRoot?: string,
) {
  const config = loadConfig({
    SLACK_BOT_TOKEN: 'test-bot',
    SLACK_CHANNEL_IDS: 'CALLOWED',
  });
  const slack = new SlackClient(config);
  const api = slack.clientFor('bot-preferred');
  api.files.info = () =>
    Promise.resolve({
      ok: true,
      file: {
        id: 'F1',
        name: '../../sample.pdf',
        mimetype,
        size,
        channels: ['CALLOWED'],
        url_private: 'https://files.slack.com/file',
      },
    });
  let downloads = 0;
  let downloadLimit: number | undefined;
  slack.fetchFileBytes = (_policy, _url, maxBytes) => {
    downloads++;
    downloadLimit = maxBytes;
    return Promise.resolve({ bytes, contentType: mimetype });
  };
  const client = new Client({ name: 'file-content-test', version: '1' });
  const server = createServer(config, slack, downloadRoot);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, slack, downloads: () => downloads, downloadLimit: () => downloadLimit };
}

test('local downloads return a path to the exact original bytes without embedding the file', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'mcp-slack-test-'));
  const bytes = new Uint8Array([37, 80, 68, 70, 0, 255]);
  const ctx = await connect('application/pdf', bytes, bytes.byteLength, root);
  try {
    const request = {
      name: 'get_file',
      arguments: { file_id: 'F1', save_to_disk: true, format: 'json' },
    };
    const result = await ctx.client.callTool(request);
    assert.notEqual(result.isError, true);
    assert(Array.isArray(result.content));
    assert.equal(result.content.length, 1);
    const text: unknown = result.content[0];
    assert(
      typeof text === 'object' && text !== null && 'text' in text && typeof text.text === 'string',
    );
    const saved: unknown = JSON.parse(text.text);
    assert(
      typeof saved === 'object' &&
        saved !== null &&
        'path' in saved &&
        typeof saved.path === 'string',
    );
    assert.equal(dirname(dirname(saved.path)), root);
    assert.deepEqual(new Uint8Array(await readFile(saved.path)), bytes);
    assert.equal((await stat(saved.path)).mode & 0o777, 0o600);
    assert.equal((await stat(dirname(saved.path))).mode & 0o777, 0o700);
  } finally {
    await ctx.client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('local downloads leave no file when Slack returns fewer bytes than promised', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-slack-test-'));
  const ctx = await connect('image/jpeg', new Uint8Array([1, 2]), 5, root);
  try {
    const result = await ctx.client.callTool({
      name: 'get_file',
      arguments: { file_id: 'F1', save_to_disk: true },
    });
    assert.equal(result.isError, true);
    assert.deepEqual(await readdir(root), []);
  } finally {
    await ctx.client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('files hosted outside Slack are not downloaded with Slack credentials', async () => {
  const ctx = await connect('application/pdf', new Uint8Array([1]));
  ctx.slack.clientFor('bot-preferred').files.info = () =>
    Promise.resolve({
      ok: true,
      file: {
        id: 'F1',
        mimetype: 'application/pdf',
        channels: ['CALLOWED'],
        url_private: 'https://example.com/file.pdf',
      },
    });
  try {
    const result = await ctx.client.callTool({ name: 'get_file', arguments: { file_id: 'F1' } });
    assert.notEqual(result.isError, true);
    assert.equal(ctx.downloads(), 0);
    assert.match(JSON.stringify(result.content), /not hosted on the Slack file server/);
  } finally {
    await ctx.client.close();
  }
});

test('non-image downloads return file contents, not just an authenticated URL', async () => {
  for (const example of [
    {
      mime: 'text/plain',
      bytes: new TextEncoder().encode('Requirement: preserve this text.'),
      text: true,
    },
    { mime: 'application/pdf', bytes: new Uint8Array([37, 80, 68, 70, 0, 255]), text: false },
    { mime: 'text/plain', bytes: new Uint8Array([255, 254, 65, 0]), text: false },
  ]) {
    const ctx = await connect(example.mime, example.bytes);
    try {
      const result = await ctx.client.callTool({
        name: 'get_file',
        arguments: { file_id: 'F1', max_bytes: 123 },
      });
      assert.notEqual(result.isError, true);
      assert(Array.isArray(result.content));
      const block: unknown = result.content[1];
      assert(typeof block === 'object' && block !== null && 'type' in block);
      assert.equal(block.type, 'resource');
      assert('resource' in block && typeof block.resource === 'object' && block.resource !== null);
      const resource = block.resource;
      assert('mimeType' in resource);
      assert.equal(resource.mimeType, example.mime);
      assert('uri' in resource);
      assert.equal(resource.uri, 'slack://files/F1');
      if (example.text) {
        assert('text' in resource);
        assert.equal(resource.text, 'Requirement: preserve this text.');
      } else {
        assert('blob' in resource && typeof resource.blob === 'string');
        assert.deepEqual(new Uint8Array(Buffer.from(resource.blob, 'base64')), example.bytes);
      }
      assert.equal(ctx.downloads(), 1);
      assert.equal(ctx.downloadLimit(), 123);
    } finally {
      await ctx.client.close();
    }
  }
});

test('oversized non-image files return metadata without downloading', async () => {
  const ctx = await connect('application/pdf', new Uint8Array([1]), 10);
  try {
    const result = await ctx.client.callTool({
      name: 'get_file',
      arguments: { file_id: 'F1', max_bytes: 5 },
    });
    assert.notEqual(result.isError, true);
    assert.equal(ctx.downloads(), 0);
    assert(!JSON.stringify(result).includes('"type":"resource"'));
    assert(JSON.stringify(result).includes('metadata only'));
  } finally {
    await ctx.client.close();
  }
});
