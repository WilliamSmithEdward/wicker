import { afterEach, describe, expect, it } from 'vitest';

import { McpHttpServer } from './mcpServer.js';

describe('McpHttpServer', () => {
  let server: McpHttpServer | undefined;

  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  it('enforces bearer authentication and speaks MCP JSON-RPC 2.0', async () => {
    server = new McpHttpServer(
      { name: 'wicker', version: '1.1.3' },
      [
        {
          name: 'echo',
          description: 'Echoes text.',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          annotations: { readOnlyHint: true },
          handler: (args) => ({ echoed: args['text'] }),
        },
        {
          name: 'boom',
          description: 'Throws.',
          inputSchema: { type: 'object', properties: {} },
          handler: () => { throw new Error('expected failure'); },
        },
      ],
    );

    const url = await server.start();
    const auth = { Authorization: `Bearer ${server.bearerToken}`, 'Content-Type': 'application/json' };

    // Unauthorized request is rejected with 401.
    const unauth = await fetch(url, { method: 'POST', body: '{}' });
    expect(unauth.status).toBe(401);

    const wrong = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer wrong' }, body: '{}' });
    expect(wrong.status).toBe(401);

    // GET returns 405, DELETE returns 204.
    const getRes = await fetch(url, { method: 'GET', headers: auth });
    expect(getRes.status).toBe(405);
    const delRes = await fetch(url, { method: 'DELETE', headers: auth });
    expect(delRes.status).toBe(204);

    // initialize
    const initRes = await fetch(url, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get('mcp-session-id')).toBeTruthy();
    const initBody = await initRes.json() as { result: { serverInfo: { name: string }; protocolVersion: string } };
    expect(initBody.result.serverInfo.name).toBe('wicker');
    expect(initBody.result.protocolVersion).toBe('2025-03-26');

    // notifications/initialized returns 202 with no body
    const notifRes = await fetch(url, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);

    // tools/list
    const listRes = await fetch(url, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const listBody = await listRes.json() as { result: { tools: { name: string }[] } };
    expect(listBody.result.tools.map((t) => t.name)).toEqual(['echo', 'boom']);

    // tools/call success
    const callRes = await fetch(url, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hello' } } }),
    });
    const callBody = await callRes.json() as { result: { content: { text: string }[]; isError: boolean } };
    expect(callBody.result.isError).toBe(false);
    expect(JSON.parse(callBody.result.content[0]!.text)).toEqual({ echoed: 'hello' });

    // tools/call handler error returns isError: true
    const errRes = await fetch(url, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'boom', arguments: {} } }),
    });
    const errBody = await errRes.json() as { result: { content: { text: string }[]; isError: boolean } };
    expect(errBody.result.isError).toBe(true);
    expect(errBody.result.content[0]!.text).toContain('expected failure');

    // Unknown tool returns JSON-RPC -32602
    const unkRes = await fetch(url, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope', arguments: {} } }),
    });
    const unkBody = await unkRes.json() as { error: { code: number } };
    expect(unkBody.error.code).toBe(-32602);

    // Malformed JSON returns 400 and -32700
    const badRes = await fetch(url, { method: 'POST', headers: auth, body: '{not-json' });
    expect(badRes.status).toBe(400);
    const badBody = await badRes.json() as { error: { code: number } };
    expect(badBody.error.code).toBe(-32700);
  });
});
