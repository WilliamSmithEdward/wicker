import * as http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { McpHttpServer, SUPPORTED_PROTOCOL_VERSIONS } from './mcpServer.js';

describe('McpHttpServer', () => {
  let server: McpHttpServer | undefined;

  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  it('supports latest VS Code MCP protocol: auth, Origin guard, discover, tools+structuredContent, resources+templates, SSE subscriptions, prompts, and completions', async () => {
    server = new McpHttpServer({
      serverInfo: { name: 'wicker', title: 'Wicker Symfony & Twig', version: '1.2.0' },
      instructions: 'Use Wicker tools for Symfony projects.',
      tools: [
        {
          name: 'echo',
          title: 'Echo Tool',
          description: 'Echoes text.',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          outputSchema: { type: 'object', properties: { echoed: { type: 'string' } }, required: ['echoed'] },
          annotations: { readOnlyHint: true },
          _meta: { ui: { resourceUri: 'ui://wicker/test.html' } },
          handler: (args) => ({ echoed: args['text'] }),
        },
        {
          name: 'boom',
          description: 'Throws.',
          inputSchema: { type: 'object', properties: {} },
          handler: () => { throw new Error('expected failure'); },
        },
      ],
      resources: [
        {
          uri: 'wicker://status',
          name: 'status',
          description: 'Status resource.',
          mimeType: 'application/json',
          handler: () => ({ ok: true }),
        },
        {
          uri: 'wicker://throws',
          name: 'throws',
          description: 'Throws.',
          mimeType: 'application/json',
          handler: () => { throw new Error('resource boom'); },
        },
        {
          uri: 'ui://wicker/test.html',
          name: 'test-app',
          description: 'Test MCP App.',
          mimeType: 'text/html;profile=mcp-app',
          handler: () => '<!doctype html><html><body>ok</body></html>',
        },
      ],
      resourceTemplates: [
        {
          uriTemplate: 'wicker://item/{id}',
          name: 'item',
          description: 'Dynamic item resource.',
          mimeType: 'application/json',
          parseUri: (uri) => uri.startsWith('wicker://item/') ? { id: uri.slice('wicker://item/'.length) } : undefined,
          handler: (params) => ({ id: params['id'] }),
        },
      ],
      prompts: [
        {
          name: 'inspect',
          title: 'Inspect Target',
          description: 'Inspects a target.',
          arguments: [{ name: 'target', required: true }],
          handler: (args) => ({
            description: `Inspect ${args['target']}`,
            messages: [{ role: 'user', content: { type: 'text', text: `Inspect ${args['target']}` } }],
          }),
        },
      ],
      complete: (_ref, argument) => ({
        values: ['home/index.html.twig', 'task/index.html.twig'].filter((v) => v.includes(argument.value)),
      }),
    });

    // Concurrent start() calls coalesce onto the same bound port (no leaked second server).
    const [url, url2] = await Promise.all([server.start(), server.start()]);
    expect(url2).toBe(url);
    const auth = { Authorization: `Bearer ${server.bearerToken}`, 'Content-Type': 'application/json' };
    const rpc = async (id: number, method: string, params: Record<string, unknown> = {}): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> => {
      const res = await fetch(url, { method: 'POST', headers: auth, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
      return { status: res.status, headers: res.headers, body: await res.json() as Record<string, unknown> };
    };

    // Unauthorized request is rejected with 401.
    expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer wrong' }, body: '{}' })).status).toBe(401);

    // DNS-rebinding protection rejects non-loopback Origin with 403, permits loopback Origin.
    const evil = await fetch(url, { method: 'POST', headers: { ...auth, Origin: 'https://evil.example' }, body: '{}' });
    expect(evil.status).toBe(403);
    const localOrigin = await fetch(url, { method: 'POST', headers: { ...auth, Origin: 'http://127.0.0.1:9999' }, body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }) });
    expect(localOrigin.status).toBe(200);

    // GET without Accept: text/event-stream returns 405; POST with Accept: text/plain returns 406.
    expect((await fetch(url, { method: 'GET', headers: auth })).status).toBe(405);
    expect((await fetch(url, { method: 'POST', headers: { ...auth, Accept: 'text/plain' }, body: '{}' })).status).toBe(406);
    // DELETE with wrong session ID returns 404; without session ID returns 204 echoing MCP-Protocol-Version.
    expect((await fetch(url, { method: 'DELETE', headers: { ...auth, 'Mcp-Session-Id': 'wrong-session' } })).status).toBe(404);
    const delRes = await fetch(url, { method: 'DELETE', headers: { ...auth, 'MCP-Protocol-Version': '2025-11-25' } });
    expect(delRes.status).toBe(204);
    expect(delRes.headers.get('mcp-protocol-version')).toBe('2025-11-25');
    // Unsupported MCP-Protocol-Version header returns 400.
    expect((await fetch(url, { method: 'POST', headers: { ...auth, 'MCP-Protocol-Version': '1999-01-01' }, body: '{}' })).status).toBe(400);
    // Non-JSON POST returns 415 Unsupported Media Type; application/json with charset is accepted.
    expect((await fetch(url, { method: 'POST', headers: { Authorization: auth.Authorization, 'Content-Type': 'text/plain' }, body: '{}' })).status).toBe(415);
    expect((await fetch(url, { method: 'POST', headers: { Authorization: auth.Authorization }, body: '{}' })).status).toBe(415);
    const charsetRes = await fetch(url, {
      method: 'POST',
      headers: { Authorization: auth.Authorization, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 900, method: 'ping' }),
    });
    expect(charsetRes.status).toBe(200);

    // Client JSON-RPC responses (result or error with no method) are acknowledged with 202 Accepted.
    const clientOkRes = await fetch(url, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 77, result: { roots: [] } }),
    });
    expect(clientOkRes.status).toBe(202);
    const clientErrRes = await fetch(url, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 78, error: { code: -32000, message: 'declined' } }),
    });
    expect(clientErrRes.status).toBe(202);
    // A payload with neither method nor result/error is still rejected as -32600 Invalid Request.
    const malformedRpc = await fetch(url, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 79 }),
    });
    expect(malformedRpc.status).toBe(200);
    expect(((await malformedRpc.json()) as { error: { code: number } }).error.code).toBe(-32600);

    // initialize negotiates requested protocol version & returns instructions + capabilities.
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-11-25' });
    expect(init.status).toBe(200);
    expect(init.headers.get('mcp-session-id')).toBeTruthy();
    expect(init.headers.get('mcp-protocol-version')).toBe('2025-11-25');
    const initResult = init.body['result'] as {
      protocolVersion: string;
      instructions: string;
      serverInfo: { name: string; title: string };
      capabilities: Record<string, unknown>;
    };
    expect(initResult.protocolVersion).toBe('2025-11-25');
    expect(initResult.instructions).toContain('Wicker');
    expect(initResult.serverInfo.title).toBe('Wicker Symfony & Twig');
    expect(initResult.capabilities).toHaveProperty('resources');
    expect(initResult.capabilities).toHaveProperty('prompts');
    expect(initResult.capabilities).toHaveProperty('completions');

    // Stateless MCP 2026-07-28 server/discover omits stateful session ID and uses 2026-07-28
    const disc = await rpc(2, 'server/discover', {});
    expect(disc.headers.get('mcp-protocol-version')).toBe('2026-07-28');
    expect(disc.headers.get('mcp-session-id')).toBeNull();
    const discResult = disc.body['result'] as { resultType: string; supportedVersions: string[] };
    expect(discResult.resultType).toBe('complete');
    expect(discResult.supportedVersions).toEqual([...SUPPORTED_PROTOCOL_VERSIONS]);

    // Notifications (including known methods without id) return 202 with no body
    const notifRes = await fetch(url, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);
    const pingNotif = await fetch(url, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'ping' }),
    });
    expect(pingNotif.status).toBe(202);

    // Empty JSON-RPC batch returns 400 and -32600
    const emptyBatch = await fetch(url, { method: 'POST', headers: auth, body: '[]' });
    expect(emptyBatch.status).toBe(400);
    expect(((await emptyBatch.json()) as { error: { code: number } }).error.code).toBe(-32600);

    // tools/list includes outputSchema and _meta.ui
    const list = await rpc(3, 'tools/list');
    const listedTools = (list.body['result'] as { tools: { name: string; outputSchema?: unknown; _meta?: { ui?: { resourceUri: string } } }[] }).tools;
    expect(listedTools.map((t) => t.name)).toEqual(['echo', 'boom']);
    expect(listedTools[0]!.outputSchema).toBeDefined();
    expect(listedTools[0]!._meta?.ui?.resourceUri).toBe('ui://wicker/test.html');

    // tools/call returns BOTH text content and structuredContent
    const call = await rpc(4, 'tools/call', { name: 'echo', arguments: { text: 'hello' } });
    const callResult = call.body['result'] as { content: { text: string }[]; structuredContent: { echoed: string }; isError: boolean };
    expect(callResult.isError).toBe(false);
    expect(callResult.structuredContent).toEqual({ echoed: 'hello' });
    expect(JSON.parse(callResult.content[0]!.text)).toEqual({ echoed: 'hello' });

    // tools/call handler error returns isError: true
    const err = await rpc(5, 'tools/call', { name: 'boom', arguments: {} });
    expect((err.body['result'] as { isError: boolean }).isError).toBe(true);

    // Unknown tool returns JSON-RPC -32602
    const unk = await rpc(6, 'tools/call', { name: 'nope', arguments: {} });
    expect((unk.body['error'] as { code: number }).code).toBe(-32602);

    // resources/list, resources/templates/list, resources/read (static + error + MCP App + dynamic template)
    const resList = await rpc(7, 'resources/list');
    expect((resList.body['result'] as { resources: { uri: string }[] }).resources.map((r) => r.uri)).toEqual([
      'wicker://status', 'wicker://throws', 'ui://wicker/test.html',
    ]);
    const throwingRes = await rpc(71, 'resources/read', { uri: 'wicker://throws' });
    expect((throwingRes.body['error'] as { code: number; message: string })).toMatchObject({ code: -32603, message: 'resource boom' });
    const tplList = await rpc(8, 'resources/templates/list');
    expect((tplList.body['result'] as { resourceTemplates: { uriTemplate: string }[] }).resourceTemplates.map((t) => t.uriTemplate)).toEqual(['wicker://item/{id}']);
    const appRead = await rpc(9, 'resources/read', { uri: 'ui://wicker/test.html' });
    expect((appRead.body['result'] as { contents: { mimeType: string; text: string }[] }).contents[0]).toMatchObject({
      mimeType: 'text/html;profile=mcp-app',
    });
    const dynRead = await rpc(10, 'resources/read', { uri: 'wicker://item/42' });
    expect(JSON.parse((dynRead.body['result'] as { contents: { text: string }[] }).contents[0]!.text)).toEqual({ id: '42' });
    const missingRead = await rpc(11, 'resources/read', { uri: 'wicker://missing' });
    expect((missingRead.body['error'] as { code: number }).code).toBe(-32002);

    // Streamable HTTP SSE notifications + resources/subscribe
    const sseAbort = new AbortController();
    const sseRes = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${server.bearerToken}`, Accept: 'text/event-stream' },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    expect(decoder.decode(firstChunk.value)).toContain('wicker mcp stream ready');

    await rpc(12, 'resources/subscribe', { uri: 'wicker://status' });
    server.notifyResourceUpdated('wicker://status');
    const updateChunk = await reader.read();
    expect(decoder.decode(updateChunk.value)).toContain('notifications/resources/updated');
    await rpc(13, 'resources/unsubscribe', { uri: 'wicker://status' });
    sseAbort.abort();

    // prompts/list & prompts/get
    const promptsList = await rpc(14, 'prompts/list');
    expect((promptsList.body['result'] as { prompts: { name: string }[] }).prompts.map((p) => p.name)).toEqual(['inspect']);
    const promptOk = await rpc(15, 'prompts/get', { name: 'inspect', arguments: { target: 'app_home' } });
    expect((promptOk.body['result'] as { messages: { content: { text: string } }[] }).messages[0]!.content.text).toBe('Inspect app_home');
    const promptMissing = await rpc(16, 'prompts/get', { name: 'inspect', arguments: {} });
    expect((promptMissing.body['error'] as { code: number }).code).toBe(-32602);

    // completion/complete
    const comp = await rpc(17, 'completion/complete', {
      ref: { type: 'ref/prompt', name: 'inspect' },
      argument: { name: 'target', value: 'task' },
    });
    expect((comp.body['result'] as { completion: { values: string[] } }).completion.values).toEqual(['task/index.html.twig']);

    // logging/setLevel
    expect((await rpc(18, 'logging/setLevel', { level: 'info' })).body['result']).toEqual({});
    expect(((await rpc(19, 'logging/setLevel', { level: 'bogus' })).body['error'] as { code: number }).code).toBe(-32602);

    // Malformed JSON returns 400 and -32700
    const badRes = await fetch(url, { method: 'POST', headers: auth, body: '{not-json' });
    expect(badRes.status).toBe(400);
    expect(((await badRes.json()) as { error: { code: number } }).error.code).toBe(-32700);
  });

  it('enforces 413 body limits, 429 concurrency caps, abort cleanup, and null-prototype prompt arguments', async () => {
    let releaseSlow: (() => void) | undefined;
    let slowStarted: (() => void) | undefined;
    const slowReady = new Promise<void>((resolve) => { slowStarted = resolve; });
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    let capturedPromptArgs: Readonly<Record<string, string>> | undefined;

    server = new McpHttpServer({
      serverInfo: { name: 'wicker', version: '1.2.0' },
      maxConcurrentRequests: 1,
      maxBodyBytes: 256,
      tools: [
        {
          name: 'slow',
          description: 'Blocks until released.',
          inputSchema: { type: 'object', properties: {} },
          handler: async () => {
            slowStarted?.();
            await slowGate;
            return { done: true };
          },
        },
      ],
      prompts: [
        {
          name: 'safe',
          description: 'Checks prompt arg isolation.',
          arguments: [{ name: 'target', required: true }],
          handler: (args) => {
            capturedPromptArgs = args;
            return { messages: [{ role: 'user', content: { type: 'text', text: args['target'] ?? '' } }] };
          },
        },
      ],
    });

    const url = await server.start();
    const auth = { Authorization: `Bearer ${server.bearerToken}`, 'Content-Type': 'application/json' };

    // prompts/get creates a null-prototype object and ignores unlisted/prototype keys.
    const promptRes = await fetch(url, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'prompts/get',
        params: { name: 'safe', arguments: { target: 'ok', extra: 'ignored', constructor: 'bad' } },
      }),
    });
    expect(promptRes.status).toBe(200);
    expect(capturedPromptArgs).toBeDefined();
    expect(Object.getPrototypeOf(capturedPromptArgs)).toBeNull();
    expect(capturedPromptArgs?.['target']).toBe('ok');
    expect(capturedPromptArgs?.['extra']).toBeUndefined();

    // 413 Payload Too Large with Connection: close on Content-Length overflow.
    const tooBig = await fetch(url, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: { pad: 'x'.repeat(300) } }),
    });
    expect(tooBig.status).toBe(413);
    expect(tooBig.headers.get('connection')?.toLowerCase()).toBe('close');

    // 413 Payload Too Large on chunked stream overflow (without Content-Length).
    const parsedUrl = new URL(url);
    const streamStatus = await new Promise<{ status: number | undefined; connection: string | undefined }>((resolve, reject) => {
      const req = http.request({
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: parsedUrl.pathname,
        method: 'POST',
        headers: { ...auth, 'Transfer-Encoding': 'chunked' },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection }));
      });
      req.on('error', reject);
      req.write('{"jsonrpc":"2.0","id":3,"method":"ping","params":{"pad":"');
      req.write('y'.repeat(300));
      req.end('"}}');
    });
    expect(streamStatus.status).toBe(413);
    expect(streamStatus.connection?.toLowerCase()).toBe('close');

    // 429 Too Many Requests when concurrency cap is saturated, and clean abort recovery.
    const abortSlow = new AbortController();
    const slowPromise = fetch(url, {
      method: 'POST',
      headers: auth,
      signal: abortSlow.signal,
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'slow', arguments: {} } }),
    }).catch((err: unknown) => err);
    await slowReady;

    const throttled = await fetch(url, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
    });
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get('retry-after')).toBe('1');

    // Abort the in-flight request mid-handler and release it; server must not throw or leak its slot.
    abortSlow.abort();
    releaseSlow?.();
    await slowPromise;

    // Concurrency slot is released cleanly after abort + completion.
    let recovered = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      const afterRes = await fetch(url, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ jsonrpc: '2.0', id: 6 + attempt, method: 'ping' }),
      });
      if (afterRes.status === 200) {
        recovered = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(recovered).toBe(true);
  });
});
