import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { readHttpConfig, startHttpServer } from './dist/http-server.js';

const token = 'synthetic-http-test-token-0123456789abcdef';
const authorization = `Bearer ${token}`;
const listMessage = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

function fixtureServer() {
  const server = new Server({ name: 'http-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    await new Promise(resolve => setTimeout(resolve, request.params.arguments?.delay ?? 0));
    return { content: [{ type: 'text', text: String(request.params.arguments?.value ?? '') }] };
  });
  return server;
}

async function running(t, env = {}, createServer = fixtureServer) {
  let created = 0;
  const logs = [];
  const app = await startHttpServer({
    env: { MCP_AUTH_TOKEN: token, ...env }, listenPort: 0,
    createServer: () => { created++; return createServer(); },
    log: (...args) => logs.push(args),
  });
  t.after(() => app.close());
  return { ...app, logs, created: () => created };
}

function send(port, { path = '/mcp', method = 'POST', headers = {}, body = JSON.stringify(listMessage), chunks } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = {
      Authorization: authorization,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    };
    if (!chunks && body !== undefined) outgoing['Content-Length'] ??= Buffer.byteLength(body);
    for (const [name, value] of Object.entries(outgoing)) if (value === undefined) delete outgoing[name];
    const req = request({ hostname: '127.0.0.1', port, path, method, headers: outgoing, agent: false }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (chunks) for (const chunk of chunks) req.write(chunk);
    req.end(chunks ? undefined : body);
  });
}

test('HTTP configuration rejects missing secrets, malformed ports and unsafe bind/host/origin values', async () => {
  const config = readHttpConfig({ MCP_AUTH_TOKEN: token });
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3000);
  for (const env of [
    {}, { MCP_AUTH_TOKEN: 'short' }, { MCP_AUTH_TOKEN: `${token}\n` },
    { PORT: '0' }, { PORT: '65536' }, { PORT: '3000oops' },
    { MCP_TRANSPORT: 'sse' }, { MCP_HTTP_HOST: 'example.com' }, { MCP_HTTP_HOST: '0.0.0.0' },
    { MCP_ALLOWED_HOSTS: '*' }, { MCP_ALLOWED_HOSTS: 'https://example.com/path' },
    { MCP_ALLOWED_HOSTS: 'localhost,' }, { MCP_ALLOWED_ORIGINS: 'null' },
    { MCP_ALLOWED_ORIGINS: 'https://example.com/path' }, { MCP_ALLOWED_ORIGINS: 'https://*.example.com' },
  ]) {
    const values = Object.keys(env).length ? { MCP_AUTH_TOKEN: token, ...env } : {};
    assert.throws(() => readHttpConfig(values), undefined, JSON.stringify(env));
  }
  await assert.rejects(startHttpServer({ createServer: () => assert.fail('Must validate before creating servers'), env: {}, listenPort: 0 }), /MCP_AUTH_TOKEN/);
  assert.equal(readHttpConfig({ MCP_AUTH_TOKEN: token, MCP_HTTP_HOST: '0.0.0.0', MCP_ALLOWED_HOSTS: 'airbnb-mcp,localhost' }).host, '0.0.0.0');
});

test('HTTP serves health and real SDK discovery/calls without creating sessions at startup', async t => {
  const app = await running(t);
  assert.equal(app.created(), 0);
  assert.equal(app.host, '127.0.0.1');
  const health = await send(app.port, { path: '/healthz', method: 'GET', headers: { Authorization: undefined }, body: undefined });
  assert.equal(health.status, 200);
  assert.deepEqual(health.json(), { status: 'ok' });
  assert.equal(app.created(), 0);
  const client = new Client({ name: 'http-fixture-client', version: '1.0.0' }, { capabilities: {} });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${app.port}/mcp`), {
    requestInit: { headers: { Authorization: authorization } },
  }));
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['echo']);
  const result = await client.callTool({ name: 'echo', arguments: { value: 'works' } });
  assert.equal(result.content[0].text, 'works');
  assert.ok(app.created() >= 3);
  assert.equal(JSON.stringify(app.logs).includes(token), false);
  await client.close();
  await app.close();
  await app.close();
  assert.equal(app.server.listening, false);
});

test('HTTP requires auth before tool work and matches only the intended endpoint and method', async t => {
  const app = await running(t);
  for (const Authorization of [undefined, 'Basic invalid', `Bearer ${'x'.repeat(token.length)}`]) {
    const reply = await send(app.port, { headers: { Authorization } });
    assert.equal(reply.status, 401);
    assert.match(reply.headers['www-authenticate'], /^Bearer /);
    assert.equal(reply.text.includes(token), false);
  }
  for (const path of ['/mcp-extra', '/mcp/path', '/mcp?unexpected=1', '/healthz/']) assert.equal((await send(app.port, { path })).status, 404);
  for (const method of ['GET', 'DELETE']) {
    const reply = await send(app.port, { method });
    assert.equal(reply.status, 405);
    assert.equal(reply.headers.allow, 'POST');
  }
  assert.equal((await send(app.port, { headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal(app.created(), 0);
});

test('HTTP rejects unexpected Host/Origin and preserves explicitly configured default ports', async t => {
  const app = await running(t);
  for (const headers of [{ Host: 'attacker.test' }, { Origin: 'https://attacker.test' }, { Origin: 'null' }]) {
    assert.equal((await send(app.port, { headers })).status, 403);
  }
  assert.equal(app.created(), 0);
  const restricted = await running(t, { MCP_ALLOWED_HOSTS: 'localhost:80' });
  assert.equal((await send(restricted.port, { headers: { Host: 'localhost:81' } })).status, 403);
  assert.equal((await send(restricted.port, { headers: { Host: 'localhost:80' } })).status, 200);
  assert.equal((await send(restricted.port, { headers: { Host: 'localhost' } })).status, 200);
});

test('HTTP CORS permits only configured origins, POST preflights and allowed headers', async t => {
  const origin = 'https://client.example';
  const app = await running(t, { MCP_ALLOWED_ORIGINS: origin });
  const preflight = { Origin: origin, Authorization: undefined, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'Authorization, Content-Type, MCP-Protocol-Version' };
  const ready = await send(app.port, { method: 'OPTIONS', headers: preflight, body: undefined });
  assert.equal(ready.status, 204);
  assert.equal(ready.headers['access-control-allow-origin'], origin);
  assert.equal(ready.headers['access-control-allow-methods'], 'POST');
  assert.equal(app.created(), 0);
  for (const headers of [
    { ...preflight, Origin: 'https://attacker.test' },
    { ...preflight, 'Access-Control-Request-Method': 'DELETE' },
    { ...preflight, 'Access-Control-Request-Headers': 'X-Unsafe-Header' },
  ]) assert.equal((await send(app.port, { method: 'OPTIONS', headers, body: undefined })).status, 403);
  const call = await send(app.port, { headers: { Origin: origin } });
  assert.equal(call.status, 200);
  assert.equal(call.headers['access-control-allow-origin'], origin);
  assert.equal(call.headers['access-control-allow-credentials'], undefined);
  const unauthorized = await send(app.port, { headers: { Origin: origin, Authorization: undefined } });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers['access-control-allow-origin'], origin);
});

test('HTTP rejects invalid or oversized JSON before creating an MCP server', async t => {
  const app = await running(t);
  assert.equal((await send(app.port, { body: '{invalid' })).status, 400);
  assert.equal((await send(app.port, { body: ' '.repeat(1024 * 1024 + 1) })).status, 413);
  assert.equal((await send(app.port, { chunks: [' '.repeat(512 * 1024), ' '.repeat(512 * 1024 + 1)] })).status, 413);
  assert.equal(app.created(), 0);
});

test('independent stateless HTTP calls can share JSON-RPC ids without mixing responses', async t => {
  const app = await running(t);
  const replies = await Promise.all(['first', 'second', 'third'].map((value, index) => send(app.port, {
    body: JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'echo', arguments: { value, delay: (2 - index) * 15 } } }),
  })));
  assert.deepEqual(replies.map(reply => reply.json().result.content[0].text), ['first', 'second', 'third']);
  assert.ok(replies.every(reply => reply.status === 200 && reply.json().id === 42 && !reply.headers['mcp-session-id']));
  assert.equal(app.created(), 3);
});

test('HTTP bounds an unfinished body and closes it without tool execution', { timeout: 15000 }, async t => {
  const app = await running(t);
  const started = Date.now();
  const reply = await new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: app.port, path: '/mcp', method: 'POST', headers: {
      Authorization: authorization, 'Content-Type': 'application/json', 'Content-Length': '100',
    }, agent: false }, res => {
      res.resume();
      res.on('end', () => { req.destroy(); resolve(res.statusCode); });
    });
    req.on('error', reject);
    req.write('{');
  });
  assert.equal(reply, 408);
  assert.ok(Date.now() - started < 13000);
  assert.equal(app.created(), 0);
});
