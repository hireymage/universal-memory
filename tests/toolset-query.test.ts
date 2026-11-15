import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { Server } from 'node:http';
import { createHttpApp } from '../src/transports/http/server.js';
import { MINIMAL_TOOLS } from '../src/transports/mcp/toolsets.js';
import type { AppConfig } from '../src/config/schema.js';
import type { Services } from '../src/composition.js';

const TOKEN = 'test-token-toolset-query';
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  delete process.env.TEST_TOOLSET_TOKEN;
});

function services(toolset: AppConfig['toolset'] = 'full'): Services {
  process.env.TEST_TOOLSET_TOKEN = TOKEN;
  return {
    config: {
      name: 'toolset-test',
      vault_root: '/tmp',
      toolset,
      tool_discovery: 'eager',
      http: { bind: '127.0.0.1', bearer_token_env: 'TEST_TOOLSET_TOKEN', allowed_hosts: [], allowed_origins: [] },
    },
  } as unknown as Services;
}

function post(port: number, path: string, body: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port, path, method: 'POST',
      headers: {
        host: `127.0.0.1:${port}`,
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'content-length': Buffer.byteLength(payload),
      },
    }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function listen(s: Services): Promise<number> {
  const server = await new Promise<Server>(resolve => {
    const listening = createHttpApp(s).listen(0, '127.0.0.1', () => resolve(listening));
  });
  servers.push(server);
  return (server.address() as { port: number }).port;
}

const LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

function toolNames(text: string): string[] {
  const match = text.match(/"name":"([a-z_]+)"/g) ?? [];
  return [...new Set(match.map(m => m.slice(8, -1)))];
}

describe('MCP toolset selected per request with ?toolset=', () => {
  it('uses the configured catalog when no parameter is given', async () => {
    const port = await listen(services('full'));
    const names = toolNames((await post(port, '/mcp', LIST)).text);
    expect(names).toEqual(expect.arrayContaining(['apply_changeset', 'people', 'notes']));
  });

  it('lists only the minimal catalog for ?toolset=minimal, even when the server default is full', async () => {
    const port = await listen(services('full'));
    const names = toolNames((await post(port, '/mcp?toolset=minimal', LIST)).text);
    expect(names.sort()).toEqual([...MINIMAL_TOOLS].sort());
    expect(names).not.toContain('people');
  });

  it('keeps the full catalog for ?toolset=full on a minimal server', async () => {
    const port = await listen(services('minimal'));
    const names = toolNames((await post(port, '/mcp?toolset=full', LIST)).text);
    expect(names).toEqual(expect.arrayContaining(['apply_changeset', 'people', 'notes']));
  });

  it('rejects an unknown toolset with 400 instead of silently falling back', async () => {
    const port = await listen(services('full'));
    const response = await post(port, '/mcp?toolset=everything', LIST);
    expect(response.status).toBe(400);
    expect(response.text).toMatch(/toolset must be minimal, standard, or full/);
  });
});
