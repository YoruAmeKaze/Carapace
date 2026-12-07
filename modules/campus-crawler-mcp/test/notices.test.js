import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fetchNotices, parseDetail, parseNotices } from '../src/notices.js';

const home = `<div class="title"><h3 class="wl">通知公告</h3></div><ul class="h2li">
<li><a href="/info/1.htm"><h3>First</h3><div class="date"><span>3</span><p>2026-11</p></div></a></li>
<li><a href="https://evil.example/a"><h3>Bad</h3></a></li>
<li><a href="/info/2.htm"><h3>Second</h3><div class="date"><span>31</span><p>2026-02</p></div></a></li></ul>`;

test('parses notices, validates dates and rejects other domains', () => {
  const notices = parseNotices(home);
  assert.equal(notices.length, 2);
  assert.equal(notices[0].publishedAt, '2026-11-03');
  assert.equal(notices[1].publishedAt, null);
  assert.throws(() => parseNotices('<html></html>'), /LAYOUT_CHANGED/);
});

test('detail removes non-content and detects unknown layout', () => {
  assert.equal(parseDetail('<article>Hello<script>bad</script></article>'), 'Hello');
  assert.throws(() => parseDetail('<div>unknown</div>'), /LAYOUT_CHANGED/);
});

test('fetch preserves partial result and limits requests', async () => {
  const calls = [];
  const mockFetch = async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect, 'error');
    if (url.endsWith('/')) return new Response(home);
    if (url.endsWith('/1.htm')) return new Response('<article>Body</article>');
    throw new Error('offline');
  };
  const result = await fetchNotices({ limit: 2, includeContent: true }, mockFetch);
  assert.equal(result.notices[0].content, 'Body');
  assert.equal(result.notices[1].contentStatus, 'unavailable');
  assert.equal(calls.length, 3);
  await assert.rejects(fetchNotices({ limit: 11 }, mockFetch), /INVALID_ARGUMENT/);
  await assert.rejects(fetchNotices({}, async () => new Response('x'.repeat(2_000_001))), /TOO_LARGE/);
});

test('stdio MCP exposes validated read-only tool', async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/server.js'], cwd: process.cwd(), stderr: 'pipe' });
  const client = new Client({ name: 'test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const result = await client.listTools();
    assert.equal(result.tools[0].name, 'campus_notices_fetch');
    assert.equal(result.tools[0].annotations.readOnlyHint, true);
    const invalid = await client.callTool({ name: 'campus_notices_fetch', arguments: { limit: 11 } });
    assert.equal(invalid.isError, true);
  } finally { await client.close(); }
});
