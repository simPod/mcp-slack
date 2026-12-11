import { test } from 'bun:test';
import { strict as assert } from 'node:assert';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode } from '@slack/web-api';
import { loadConfig } from '@/config.ts';
import { SlackClient } from '@/slack/client.ts';
import { createServer } from '@/server.ts';

const request = {
  name: 'upload_file',
  arguments: { filename: 'note.txt', content: 'Note', channel_id: 'C1', format: 'json' },
};

async function connect() {
  const config = loadConfig({
    SLACK_BOT_TOKEN: 'test-bot',
    SLACK_USER_TOKEN: 'test-user',
  });
  const slack = new SlackClient(config);
  const client = new Client({ name: 'file-upload-test', version: '1' });
  const server = createServer(config, slack);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    bot: slack.clientFor('bot-preferred'),
    user: slack.clientFor('user-required'),
  };
}

test('uploads return the file IDs nested in SDK completion responses', async () => {
  const { client, bot, user } = await connect();
  bot.filesUploadV2 = () =>
    Promise.resolve({
      ok: true,
      files: [{ ok: true, files: [{ id: 'FUPLOADED', title: 'Note' }] }],
    });
  user.filesUploadV2 = () => Promise.resolve({ ok: true, files: [] });
  try {
    const uploaded = await client.callTool(request);
    assert.notEqual(uploaded.isError, true);
    assert(Array.isArray(uploaded.content));
    const text: unknown = uploaded.content[0];
    assert(
      typeof text === 'object' && text !== null && 'text' in text && typeof text.text === 'string',
    );
    const parsed: unknown = JSON.parse(text.text);
    assert.deepEqual(parsed, { ok: true, files: [{ id: 'FUPLOADED', title: 'Note' }] });
  } finally {
    await client.close();
  }
});

test('uploads do not restart with another identity after a Slack refusal', async () => {
  const { client, bot, user } = await connect();
  const attempts: string[] = [];
  bot.filesUploadV2 = () => {
    attempts.push('bot');
    return Promise.reject({ code: ErrorCode.PlatformError, data: { error: 'not_in_channel' } });
  };
  user.filesUploadV2 = () => {
    attempts.push('user');
    return Promise.resolve({ ok: true, files: [] });
  };
  try {
    const failed = await client.callTool(request);
    assert.deepEqual(attempts, ['bot']);
    assert.equal(failed.isError, true);
  } finally {
    await client.close();
  }
});
