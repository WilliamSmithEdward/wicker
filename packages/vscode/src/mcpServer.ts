import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Supported MCP protocol revisions in preference order.
 *
 * - `2026-07-28`: stateless core (`server/discover` + per-request `_meta`)
 * - `2025-11-25` / `2025-06-18`: structured tool outputs, resource templates,
 *   completions, annotations, titles, MCP Apps (`io.modelcontextprotocol/ui`)
 * - `2025-03-26`: Streamable HTTP baseline
 */
export const SUPPORTED_PROTOCOL_VERSIONS = [
  '2026-07-28',
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
] as const;

const DEFAULT_HANDSHAKE_VERSION = '2025-11-25';
const MAX_BODY_BYTES = 1_000_000;
const MAX_BATCH_SIZE = 50;
const MAX_SSE_CLIENTS = 16;
const MAX_SUBSCRIPTIONS = 100;
const MAX_SSE_BUFFER_BYTES = 65_536;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 32;
const LOG_LEVELS = new Set(['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency']);

export interface McpToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly annotations?: McpToolAnnotations;
  readonly _meta?: Readonly<Record<string, unknown>>;
  readonly handler: (args: Readonly<Record<string, unknown>>) => unknown;
}

export interface McpResourceDefinition {
  readonly uri: string;
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly mimeType?: string;
  readonly _meta?: Readonly<Record<string, unknown>>;
  readonly handler: () => unknown;
}

export interface McpResourceTemplateDefinition {
  readonly uriTemplate: string;
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly mimeType?: string;
  readonly parseUri: (uri: string) => Readonly<Record<string, string>> | undefined;
  readonly handler: (params: Readonly<Record<string, string>>, uri: string) => unknown;
}

export interface McpPromptArgument {
  readonly name: string;
  readonly description?: string;
  readonly required?: boolean;
}

export interface McpPromptMessage {
  readonly role: 'user' | 'assistant';
  readonly content: { readonly type: 'text'; readonly text: string };
}

export interface McpPromptResult {
  readonly description?: string;
  readonly messages: readonly McpPromptMessage[];
}

export interface McpPromptDefinition {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly arguments?: readonly McpPromptArgument[];
  readonly handler: (args: Readonly<Record<string, string>>) => McpPromptResult | Promise<McpPromptResult>;
}

export interface McpCompletionRef {
  readonly type: 'ref/prompt' | 'ref/resource';
  readonly name?: string;
  readonly uri?: string;
}

export interface McpCompletionResult {
  readonly values: readonly string[];
  readonly total?: number;
  readonly hasMore?: boolean;
}

export type McpCompletionHandler = (
  ref: McpCompletionRef,
  argument: { readonly name: string; readonly value: string },
) => McpCompletionResult | Promise<McpCompletionResult>;

export interface McpServerConfig {
  readonly serverInfo: { readonly name: string; readonly title?: string; readonly version: string };
  readonly instructions?: string;
  readonly tools: readonly McpToolDefinition[];
  readonly resources?: readonly McpResourceDefinition[];
  readonly resourceTemplates?: readonly McpResourceTemplateDefinition[];
  readonly prompts?: readonly McpPromptDefinition[];
  readonly complete?: McpCompletionHandler;
  /** Maximum concurrent in-flight POST RPC requests before returning 429 (default 32). */
  readonly maxConcurrentRequests?: number;
  /** Maximum POST request body bytes before returning 413 (default 1_000_000). */
  readonly maxBodyBytes?: number;
}

interface JsonRpcRequest {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
}

class BodyTooLargeError extends Error {
  constructor() { super('Request body too large'); }
}

/**
 * Zero-dependency MCP Streamable HTTP JSON-RPC 2.0 server bound strictly to
 * loopback (`127.0.0.1`), protected by a per-session random bearer token and
 * DNS-rebinding `Host` + `Origin` validation. Supports tools (with
 * `outputSchema` and `structuredContent`), static & dynamic resources, SSE
 * subscriptions, prompts, argument completions, MCP Apps UI resources, and
 * both stateful (`initialize`) and stateless (`server/discover`) clients.
 */
export class McpHttpServer {
  private readonly token: string;
  private readonly sessionId: string;
  private readonly toolsByName: ReadonlyMap<string, McpToolDefinition>;
  private readonly resourcesByUri: ReadonlyMap<string, McpResourceDefinition>;
  private readonly resourceTemplates: readonly McpResourceTemplateDefinition[];
  private readonly promptsByName: ReadonlyMap<string, McpPromptDefinition>;
  private readonly resources: readonly McpResourceDefinition[];
  private readonly prompts: readonly McpPromptDefinition[];
  private readonly sseClients = new Set<http.ServerResponse>();
  private readonly subscriptions = new Set<string>();
  private readonly maxConcurrentRequests: number;
  private readonly maxBodyBytes: number;
  private inFlightRequests = 0;
  private lifecycleGeneration = 0;
  private starting: Promise<string> | undefined;
  private server: http.Server | undefined;
  private port: number | undefined;

  constructor(private readonly config: McpServerConfig) {
    this.token = randomBytes(32).toString('hex');
    this.sessionId = randomBytes(16).toString('hex');
    this.resources = config.resources ?? [];
    this.resourceTemplates = config.resourceTemplates ?? [];
    this.prompts = config.prompts ?? [];
    this.maxConcurrentRequests = Math.max(1, config.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS);
    this.maxBodyBytes = Math.max(64, config.maxBodyBytes ?? MAX_BODY_BYTES);
    this.toolsByName = new Map(config.tools.map((tool) => [tool.name, tool]));
    this.resourcesByUri = new Map(this.resources.map((res) => [res.uri, res]));
    this.promptsByName = new Map(this.prompts.map((prompt) => [prompt.name, prompt]));
  }

  get bearerToken(): string { return this.token; }

  get url(): string | undefined {
    return this.port === undefined ? undefined : `http://127.0.0.1:${this.port}/mcp`;
  }

  get subscribedUris(): ReadonlySet<string> { return this.subscriptions; }

  async start(): Promise<string> {
    if (this.server !== undefined && this.port !== undefined) {
      return `http://127.0.0.1:${this.port}/mcp`;
    }
    if (this.starting !== undefined) {
      return this.starting;
    }
    const generation = this.lifecycleGeneration;
    const launch = (async (): Promise<string> => {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res).catch(() => {
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal server error' } }));
          } else if (!res.destroyed) {
            res.destroy();
          }
        });
      });
      server.headersTimeout = 10_000;
      server.requestTimeout = 30_000;
      server.keepAliveTimeout = 5_000;
      server.maxConnections = 64;

      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });

      const addr = server.address() as AddressInfo | null;
      if (generation !== this.lifecycleGeneration || !addr || typeof addr.port !== 'number') {
        await closeServerForcefully(server);
        if (generation !== this.lifecycleGeneration) {
          throw new Error('Wicker MCP server was stopped while starting.');
        }
        throw new Error('Failed to bind Wicker MCP server to loopback.');
      }

      this.server = server;
      this.port = addr.port;
      return `http://127.0.0.1:${this.port}/mcp`;
    })();

    this.starting = launch;
    try {
      return await launch;
    } finally {
      if (this.starting === launch) {
        this.starting = undefined;
      }
    }
  }

  async stop(): Promise<void> {
    this.lifecycleGeneration++;
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    this.closeAllSseClients();
    this.subscriptions.clear();
    if (server !== undefined) {
      await closeServerForcefully(server);
    }
  }

  /** Pushes `notifications/resources/updated` to SSE clients if `uri` is subscribed. */
  notifyResourceUpdated(uri: string): void {
    if (!this.subscriptions.has(uri)) { return; }
    this.broadcast({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri } });
  }

  /** Pushes `notifications/resources/list_changed` to all connected SSE clients. */
  notifyResourcesListChanged(): void {
    this.broadcast({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' });
  }

  private closeAllSseClients(): void {
    for (const client of this.sseClients) {
      try {
        client.end();
        client.destroy();
      } catch {
        // Ignore sockets already torn down.
      }
    }
    this.sseClients.clear();
  }

  private broadcast(notification: Record<string, unknown>): void {
    if (this.sseClients.size === 0) { return; }
    const frame = `event: message\ndata: ${JSON.stringify(notification)}\n\n`;
    for (const client of [...this.sseClients]) {
      if (client.writableEnded || client.destroyed || client.writableLength > MAX_SSE_BUFFER_BYTES) {
        this.sseClients.delete(client);
        if (!client.destroyed) { client.destroy(); }
        continue;
      }
      try {
        client.write(frame);
      } catch {
        this.sseClients.delete(client);
        if (!client.destroyed) { client.destroy(); }
      }
    }
  }

  private authorized(req: http.IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) { return false; }
    const supplied = Buffer.from(header.slice('Bearer '.length), 'utf8');
    const expected = Buffer.from(this.token, 'utf8');
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }

  private hostAllowed(req: http.IncomingMessage): boolean {
    const host = req.headers.host;
    if (typeof host !== 'string' || host.length === 0) {
      return req.httpVersionMajor < 1 || (req.httpVersionMajor === 1 && req.httpVersionMinor < 1);
    }
    const match = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i.exec(host);
    if (!match) { return false; }
    if (match[2] !== undefined && this.port !== undefined && Number(match[2]) !== this.port) {
      return false;
    }
    return true;
  }

  private originAllowed(req: http.IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (typeof origin !== 'string' || origin.length === 0) { return true; }
    return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(origin)
      || /^vscode-(?:webview|file):\/\//i.test(origin);
  }

  private responseHeaders(
    protocolVersion: string,
    stateless: boolean,
    extra: Record<string, string> = {},
  ): Record<string, string> {
    return {
      ...(stateless ? {} : { 'Mcp-Session-Id': this.sessionId }),
      'MCP-Protocol-Version': protocolVersion,
      ...extra,
    };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.hostAllowed(req) || !this.originAllowed(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden host or origin' }));
      return;
    }
    if (!this.authorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const headerVersion = typeof req.headers['mcp-protocol-version'] === 'string'
      ? req.headers['mcp-protocol-version'].trim() : undefined;
    if (headerVersion !== undefined && headerVersion.length > 0
      && !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(headerVersion)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: `Unsupported MCP-Protocol-Version: ${headerVersion}` },
      }));
      return;
    }

    if (req.method === 'DELETE') {
      const suppliedSession = req.headers['mcp-session-id'];
      if (typeof suppliedSession === 'string' && suppliedSession.length > 0 && suppliedSession !== this.sessionId) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unknown MCP session' }));
        return;
      }
      this.subscriptions.clear();
      this.closeAllSseClients();
      res.writeHead(204, { 'MCP-Protocol-Version': headerVersion || DEFAULT_HANDSHAKE_VERSION });
      res.end();
      return;
    }

    if (req.method === 'GET') {
      const accept = typeof req.headers.accept === 'string' ? req.headers.accept : '';
      if (!accept.includes('text/event-stream')) {
        res.writeHead(405, { Allow: 'GET, POST, DELETE' });
        res.end();
        return;
      }
      if (this.sseClients.size >= MAX_SSE_CLIENTS) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Too many SSE connections' }));
        return;
      }
      res.setTimeout(0);
      res.writeHead(200, this.responseHeaders(headerVersion || DEFAULT_HANDSHAKE_VERSION, false, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      }));
      res.write(': wicker mcp stream ready\n\n');
      this.sseClients.add(res);
      const cleanup = (): void => { this.sseClients.delete(res); };
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'GET, POST, DELETE' });
      res.end();
      return;
    }

    const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
    const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (mediaType !== 'application/json') {
      res.writeHead(415, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Unsupported Media Type: expected application/json' },
      }));
      return;
    }

    const accept = typeof req.headers.accept === 'string' ? req.headers.accept.toLowerCase() : '';
    if (accept.length > 0
      && !accept.includes('application/json')
      && !accept.includes('text/event-stream')
      && !accept.includes('*/*')) {
      res.writeHead(406, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Acceptable' }));
      return;
    }

    if (this.inFlightRequests >= this.maxConcurrentRequests) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Too many concurrent requests' },
      }));
      return;
    }

    let aborted = false;
    const onReqClose = (): void => {
      if (!req.complete) { aborted = true; }
    };
    const onResClose = (): void => {
      if (!res.writableEnded) { aborted = true; }
    };
    req.on('close', onReqClose);
    res.on('close', onResClose);
    this.inFlightRequests++;

    try {
      let raw: string;
      try {
        raw = await readBody(req, this.maxBodyBytes);
      } catch (error: unknown) {
        if (aborted || res.headersSent || res.destroyed || res.writableEnded) { return; }
        if (error instanceof BodyTooLargeError) {
          res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request body too large' } }));
          return;
        }
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request aborted' } }));
        return;
      }

      if (aborted || res.headersSent || res.destroyed || res.writableEnded) { return; }

      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
        return;
      }

      const baseVersion = headerVersion || DEFAULT_HANDSHAKE_VERSION;

      if (Array.isArray(payload)) {
        if (payload.length === 0 || payload.length > MAX_BATCH_SIZE) {
          res.writeHead(400, this.responseHeaders(baseVersion, false, { 'Content-Type': 'application/json' }));
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: payload.length === 0 ? 'Empty JSON-RPC batch' : `Batch size exceeds limit (${MAX_BATCH_SIZE})` },
          }));
          return;
        }
        const responses: unknown[] = [];
        let effectiveVersion = baseVersion;
        let allStateless = true;
        for (const item of payload) {
          if (aborted || res.destroyed || res.writableEnded) { return; }
          const outcome = await this.dispatch(item, baseVersion);
          if (outcome.version) { effectiveVersion = outcome.version; }
          if (!outcome.stateless) { allStateless = false; }
          if (outcome.response !== undefined) { responses.push(outcome.response); }
        }
        if (aborted || res.headersSent || res.destroyed || res.writableEnded) { return; }
        if (responses.length === 0) {
          res.writeHead(202, this.responseHeaders(effectiveVersion, allStateless));
          res.end();
          return;
        }
        res.writeHead(200, this.responseHeaders(effectiveVersion, allStateless, { 'Content-Type': 'application/json' }));
        res.end(JSON.stringify(responses));
        return;
      }

      const outcome = await this.dispatch(payload, baseVersion);
      if (aborted || res.headersSent || res.destroyed || res.writableEnded) { return; }
      const effectiveVersion = outcome.version ?? baseVersion;
      const stateless = outcome.stateless === true;
      if (outcome.response === undefined) {
        res.writeHead(202, this.responseHeaders(effectiveVersion, stateless));
        res.end();
        return;
      }
      res.writeHead(200, this.responseHeaders(effectiveVersion, stateless, { 'Content-Type': 'application/json' }));
      res.end(JSON.stringify(outcome.response));
    } finally {
      req.off('close', onReqClose);
      res.off('close', onResClose);
      this.inFlightRequests--;
    }
  }

  private capabilities(): Record<string, unknown> {
    const hasResources = this.resources.length > 0 || this.resourceTemplates.length > 0;
    return {
      tools: { listChanged: false },
      ...(hasResources ? { resources: { subscribe: true, listChanged: true } } : {}),
      ...(this.prompts.length > 0 ? { prompts: { listChanged: false } } : {}),
      ...(this.config.complete ? { completions: {} } : {}),
      logging: {},
      extensions: { 'io.modelcontextprotocol/ui': {} },
    };
  }

  private async dispatch(
    rawRequest: unknown,
    requestVersion: string,
  ): Promise<{ readonly response?: Record<string, unknown>; readonly version?: string; readonly stateless?: boolean }> {
    if (!isPlainObject(rawRequest)) {
      return { response: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } } };
    }
    const request = rawRequest as JsonRpcRequest;
    if (request.jsonrpc !== '2.0') {
      return { response: { jsonrpc: '2.0', id: validIdOrNull(request.id), error: { code: -32600, message: 'Invalid Request' } } };
    }
    // Streamable HTTP: client JSON-RPC responses (no `method`, valid `id`,
    // and exclusively `result` or `error`) are acknowledged with 202 Accepted.
    const hasResult = Object.hasOwn(rawRequest, 'result');
    const hasError = Object.hasOwn(rawRequest, 'error');
    if (request.method === undefined && request.id !== undefined && isValidId(request.id) && (hasResult !== hasError)) {
      return { stateless: false };
    }
    if (typeof request.method !== 'string') {
      return { response: { jsonrpc: '2.0', id: validIdOrNull(request.id), error: { code: -32600, message: 'Invalid Request' } } };
    }
    if (request.id !== undefined && !isValidId(request.id)) {
      return { response: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request id' } } };
    }
    if (request.params !== undefined && !isPlainObject(request.params)) {
      return { response: { jsonrpc: '2.0', id: validIdOrNull(request.id), error: { code: -32602, message: 'Params must be an object' } } };
    }

    const isNotification = request.id === undefined;
    const id = request.id ?? null;
    const params = request.params ?? {};
    const meta = isPlainObject(params['_meta']) ? params['_meta'] : undefined;
    const metaVersion = typeof meta?.['io.modelcontextprotocol/protocolVersion'] === 'string'
      ? meta['io.modelcontextprotocol/protocolVersion'] : undefined;
    const statelessMeta = metaVersion === '2026-07-28';

    if (request.method === 'notifications/initialized' || request.method === 'notifications/cancelled') {
      return { stateless: statelessMeta };
    }

    const reply = (
      payload: Record<string, unknown>,
      version?: string,
      stateless = statelessMeta,
    ): { readonly response?: Record<string, unknown>; readonly version?: string; readonly stateless?: boolean } => ({
      ...(isNotification ? {} : { response: payload }),
      ...(version === undefined ? {} : { version }),
      stateless,
    });

    if (request.method === 'initialize') {
      const requested = typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : undefined;
      const negotiated = requested && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested : DEFAULT_HANDSHAKE_VERSION;
      return reply({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: this.capabilities(),
          serverInfo: this.config.serverInfo,
          ...(this.config.instructions === undefined ? {} : { instructions: this.config.instructions }),
        },
      }, negotiated, false);
    }

    // Stateless MCP 2026-07-28 server discovery.
    if (request.method === 'server/discover') {
      return reply({
        jsonrpc: '2.0',
        id,
        result: {
          resultType: 'complete',
          supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
          capabilities: this.capabilities(),
          _meta: {
            'io.modelcontextprotocol/serverInfo': this.config.serverInfo,
          },
          ...(this.config.instructions === undefined ? {} : { instructions: this.config.instructions }),
          ttlMs: 30_000,
          cacheScope: 'private',
        },
      }, '2026-07-28', true);
    }

    if (request.method === 'ping') {
      return reply({ jsonrpc: '2.0', id, result: {} }, metaVersion ?? requestVersion);
    }

    if (request.method === 'logging/setLevel') {
      const level = typeof params['level'] === 'string' ? params['level'] : '';
      if (!LOG_LEVELS.has(level)) {
        return reply({ jsonrpc: '2.0', id, error: { code: -32602, message: `Invalid log level: ${level}` } });
      }
      return reply({ jsonrpc: '2.0', id, result: {} });
    }

    if (request.method === 'tools/list') {
      return reply({
        jsonrpc: '2.0',
        id,
        result: {
          tools: this.config.tools.map((tool) => ({
            name: tool.name,
            ...(tool.title === undefined ? {} : { title: tool.title }),
            description: tool.description,
            inputSchema: tool.inputSchema,
            ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
            ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
            ...(tool._meta === undefined ? {} : { _meta: tool._meta }),
          })),
        },
      });
    }

    if (request.method === 'tools/call') {
      const toolName = typeof params['name'] === 'string' ? params['name'] : '';
      const tool = this.toolsByName.get(toolName);
      if (!tool) {
        return reply({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${toolName}` } });
      }
      const args = isPlainObject(params['arguments']) ? params['arguments'] : {};
      try {
        const value = await tool.handler(args);
        const text = serializePayload(value);
        return reply({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text }],
            ...(isPlainObject(value) ? { structuredContent: value } : {}),
            isError: false,
          },
        });
      } catch (error: unknown) {
        return reply({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
            isError: true,
          },
        });
      }
    }

    if (request.method === 'resources/list') {
      return reply({
        jsonrpc: '2.0',
        id,
        result: {
          resources: this.resources.map((res) => ({
            uri: res.uri,
            name: res.name,
            ...(res.title === undefined ? {} : { title: res.title }),
            description: res.description,
            ...(res.mimeType === undefined ? {} : { mimeType: res.mimeType }),
            ...(res._meta === undefined ? {} : { _meta: res._meta }),
          })),
        },
      });
    }

    if (request.method === 'resources/templates/list') {
      return reply({
        jsonrpc: '2.0',
        id,
        result: {
          resourceTemplates: this.resourceTemplates.map((tpl) => ({
            uriTemplate: tpl.uriTemplate,
            name: tpl.name,
            ...(tpl.title === undefined ? {} : { title: tpl.title }),
            description: tpl.description,
            ...(tpl.mimeType === undefined ? {} : { mimeType: tpl.mimeType }),
          })),
        },
      });
    }

    if (request.method === 'resources/read') {
      const uri = typeof params['uri'] === 'string' ? params['uri'] : '';
      try {
        const direct = this.resourcesByUri.get(uri);
        if (direct) {
          const value = await direct.handler();
          return reply({
            jsonrpc: '2.0',
            id,
            result: {
              contents: [{ uri, ...(direct.mimeType ? { mimeType: direct.mimeType } : {}), text: serializePayload(value) }],
            },
          });
        }
        for (const tpl of this.resourceTemplates) {
          const matched = tpl.parseUri(uri);
          if (matched !== undefined) {
            const value = await tpl.handler(matched, uri);
            return reply({
              jsonrpc: '2.0',
              id,
              result: {
                contents: [{ uri, ...(tpl.mimeType ? { mimeType: tpl.mimeType } : {}), text: serializePayload(value) }],
              },
            });
          }
        }
      } catch (error: unknown) {
        return reply({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        });
      }
      return reply({ jsonrpc: '2.0', id, error: { code: -32002, message: `Resource not found: ${uri}` } });
    }

    if (request.method === 'resources/subscribe') {
      const uri = typeof params['uri'] === 'string' ? params['uri'] : '';
      if (!uri) {
        return reply({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Parameter "uri" is required.' } });
      }
      if (!this.subscriptions.has(uri) && this.subscriptions.size >= MAX_SUBSCRIPTIONS) {
        return reply({ jsonrpc: '2.0', id, error: { code: -32602, message: `Subscription limit (${MAX_SUBSCRIPTIONS}) reached.` } });
      }
      this.subscriptions.add(uri);
      return reply({ jsonrpc: '2.0', id, result: {} });
    }

    if (request.method === 'resources/unsubscribe') {
      const uri = typeof params['uri'] === 'string' ? params['uri'] : '';
      this.subscriptions.delete(uri);
      return reply({ jsonrpc: '2.0', id, result: {} });
    }

    if (request.method === 'prompts/list') {
      return reply({
        jsonrpc: '2.0',
        id,
        result: {
          prompts: this.prompts.map((prompt) => ({
            name: prompt.name,
            ...(prompt.title === undefined ? {} : { title: prompt.title }),
            description: prompt.description,
            ...(prompt.arguments === undefined ? {} : { arguments: prompt.arguments }),
          })),
        },
      });
    }

    if (request.method === 'prompts/get') {
      const name = typeof params['name'] === 'string' ? params['name'] : '';
      const prompt = this.promptsByName.get(name);
      if (!prompt) {
        return reply({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown prompt: ${name}` } });
      }
      const rawArgs = isPlainObject(params['arguments']) ? params['arguments'] : {};
      const stringArgs = Object.create(null) as Record<string, string>;
      for (const arg of prompt.arguments ?? []) {
        if (arg.name === '__proto__' || arg.name === 'constructor' || arg.name === 'prototype') {
          continue;
        }
        const val = Object.hasOwn(rawArgs, arg.name) ? rawArgs[arg.name] : undefined;
        const text = typeof val === 'string' ? val : undefined;
        if (arg.required && (!text || text.trim().length === 0)) {
          return reply({ jsonrpc: '2.0', id, error: { code: -32602, message: `Missing required prompt argument: ${arg.name}` } });
        }
        if (text !== undefined) {
          Object.defineProperty(stringArgs, arg.name, {
            value: text,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
      try {
        const result = await prompt.handler(stringArgs);
        return reply({ jsonrpc: '2.0', id, result });
      } catch (error: unknown) {
        return reply({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        });
      }
    }

    if (request.method === 'completion/complete') {
      const ref = isPlainObject(params['ref']) ? params['ref'] : undefined;
      const arg = isPlainObject(params['argument']) ? params['argument'] : undefined;
      const refType = ref?.['type'];
      const argName = typeof arg?.['name'] === 'string' ? arg['name'] : undefined;
      const argValue = typeof arg?.['value'] === 'string' ? arg['value'] : '';
      if (!this.config.complete || (refType !== 'ref/prompt' && refType !== 'ref/resource') || !argName) {
        return reply({ jsonrpc: '2.0', id, result: { completion: { values: [], total: 0, hasMore: false } } });
      }
      const completionRef: McpCompletionRef = {
        type: refType,
        ...(typeof ref?.['name'] === 'string' ? { name: ref['name'] } : {}),
        ...(typeof ref?.['uri'] === 'string' ? { uri: ref['uri'] } : {}),
      };
      try {
        const result = await this.config.complete(completionRef, { name: argName, value: argValue });
        return reply({
          jsonrpc: '2.0',
          id,
          result: {
            completion: {
              values: result.values.slice(0, 100),
              total: result.total ?? result.values.length,
              hasMore: result.hasMore === true || result.values.length > 100,
            },
          },
        });
      } catch (error: unknown) {
        return reply({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        });
      }
    }

    return reply({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${request.method}` },
    });
  }
}

function serializePayload(value: unknown): string {
  if (typeof value === 'string') { return value; }
  return JSON.stringify(value, null, 2) ?? 'null';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidId(value: unknown): value is string | number | null {
  return value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function validIdOrNull(value: unknown): string | number | null {
  return isValidId(value) ? value : null;
}

async function closeServerForcefully(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
  });
}

function readBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  const rawLength = req.headers['content-length'];
  const contentLength = typeof rawLength === 'string' && rawLength.trim().length > 0 ? Number(rawLength) : NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    req.pause();
    return Promise.reject(new BodyTooLargeError());
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (err?: Error, body?: string): void => {
      if (settled) { return; }
      settled = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
      if (err) { reject(err); } else { resolve(body ?? ''); }
    };

    const onData = (chunk: Buffer): void => {
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        finish(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => finish(undefined, Buffer.concat(chunks).toString('utf8'));
    const onError = (err: Error): void => finish(err);
    const onClose = (): void => {
      if (!req.complete) { finish(new Error('Request aborted')); }
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}
