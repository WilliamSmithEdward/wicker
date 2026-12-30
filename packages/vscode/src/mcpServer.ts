import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Supported MCP protocol revisions in preference order.
 *
 * - `2026-07-28`: stateless core (`server/discover` + per-request `_meta`)
 * - `2025-11-25` / `2025-06-18`: structured tool outputs, resource templates,
 *   completions, annotations, icons/titles, MCP Apps (`io.modelcontextprotocol/ui`)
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
  readonly match: (uri: string) => Readonly<Record<string, string>> | undefined;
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
}

interface JsonRpcRequest {
  readonly jsonrpc?: unknown;
  readonly id?: string | number | null;
  readonly method?: unknown;
  readonly params?: unknown;
}

/**
 * Zero-dependency MCP Streamable HTTP JSON-RPC 2.0 server bound strictly to
 * loopback (`127.0.0.1`), protected by a per-session random bearer token and
 * DNS-rebinding Origin validation. Supports tools (with `outputSchema` and
 * `structuredContent`), static & dynamic resources, SSE subscriptions,
 * prompts, argument completions, MCP Apps UI resources, and both stateful
 * (`initialize`) and stateless (`server/discover`) clients.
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
  private negotiatedVersion: string = DEFAULT_HANDSHAKE_VERSION;
  private server: http.Server | undefined;
  private port: number | undefined;

  constructor(private readonly config: McpServerConfig) {
    this.token = randomBytes(32).toString('hex');
    this.sessionId = randomBytes(16).toString('hex');
    this.resources = config.resources ?? [];
    this.resourceTemplates = config.resourceTemplates ?? [];
    this.prompts = config.prompts ?? [];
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
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address() as AddressInfo | null;
    if (!addr || typeof addr.port !== 'number') {
      server.close();
      throw new Error('Failed to bind Wicker MCP server to loopback.');
    }
    this.server = server;
    this.port = addr.port;
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    for (const client of this.sseClients) {
      client.end();
    }
    this.sseClients.clear();
    this.subscriptions.clear();
    if (server === undefined) { return; }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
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

  private broadcast(notification: Record<string, unknown>): void {
    if (this.sseClients.size === 0) { return; }
    const frame = `event: message\ndata: ${JSON.stringify(notification)}\n\n`;
    for (const client of [...this.sseClients]) {
      if (client.writableEnded || client.destroyed) {
        this.sseClients.delete(client);
        continue;
      }
      client.write(frame);
    }
  }

  private authorized(req: http.IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) { return false; }
    const supplied = Buffer.from(header.slice('Bearer '.length), 'utf8');
    const expected = Buffer.from(this.token, 'utf8');
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }

  private originAllowed(req: http.IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (typeof origin !== 'string' || origin.length === 0) { return true; }
    return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(origin)
      || /^vscode-(?:webview|file):\/\//i.test(origin);
  }

  private responseHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'Mcp-Session-Id': this.sessionId,
      'MCP-Protocol-Version': this.negotiatedVersion,
      ...extra,
    };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.originAllowed(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden origin' }));
      return;
    }
    if (!this.authorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    if (req.method === 'DELETE') {
      this.subscriptions.clear();
      res.writeHead(204);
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
      res.writeHead(200, this.responseHeaders({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      }));
      res.write(': wicker mcp stream ready\n\n');
      this.sseClients.add(res);
      req.on('close', () => {
        this.sseClients.delete(res);
      });
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'GET, POST, DELETE' });
      res.end();
      return;
    }

    let raw: string;
    try {
      raw = await readBody(req, MAX_BODY_BYTES);
    } catch {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request body too large' } }));
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }

    if (Array.isArray(payload)) {
      const responses: unknown[] = [];
      for (const item of payload) {
        const result = await this.dispatch(item as JsonRpcRequest);
        if (result !== undefined) { responses.push(result); }
      }
      if (responses.length === 0) {
        res.writeHead(202, this.responseHeaders());
        res.end();
        return;
      }
      res.writeHead(200, this.responseHeaders({ 'Content-Type': 'application/json' }));
      res.end(JSON.stringify(responses));
      return;
    }

    const response = await this.dispatch(payload as JsonRpcRequest);
    if (response === undefined) {
      res.writeHead(202, this.responseHeaders());
      res.end();
      return;
    }
    res.writeHead(200, this.responseHeaders({ 'Content-Type': 'application/json' }));
    res.end(JSON.stringify(response));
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

  private async dispatch(request: JsonRpcRequest): Promise<Record<string, unknown> | undefined> {
    if (!request || typeof request !== 'object' || typeof request.method !== 'string') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const isNotification = request.id === undefined;
    const id = request.id ?? null;
    const params = isPlainObject(request.params) ? request.params : {};

    if (request.method === 'notifications/initialized' || request.method === 'notifications/cancelled') {
      return undefined;
    }

    if (request.method === 'initialize') {
      const requested = typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : undefined;
      this.negotiatedVersion = requested && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested : DEFAULT_HANDSHAKE_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: this.negotiatedVersion,
          capabilities: this.capabilities(),
          serverInfo: this.config.serverInfo,
          ...(this.config.instructions === undefined ? {} : { instructions: this.config.instructions }),
        },
      };
    }

    // Stateless MCP 2026-07-28 server discovery.
    if (request.method === 'server/discover') {
      return {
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
      };
    }

    if (request.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (request.method === 'logging/setLevel') {
      const level = typeof params['level'] === 'string' ? params['level'] : '';
      if (!LOG_LEVELS.has(level)) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Invalid log level: ${level}` } };
      }
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (request.method === 'tools/list') {
      return {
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
      };
    }

    if (request.method === 'tools/call') {
      const toolName = typeof params['name'] === 'string' ? params['name'] : '';
      const tool = this.toolsByName.get(toolName);
      if (!tool) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${toolName}` } };
      }
      const args = isPlainObject(params['arguments']) ? params['arguments'] : {};
      try {
        const value = await tool.handler(args);
        const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text }],
            ...(isPlainObject(value) ? { structuredContent: value } : {}),
            isError: false,
          },
        };
      } catch (error: unknown) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
            isError: true,
          },
        };
      }
    }

    if (request.method === 'resources/list') {
      return {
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
      };
    }

    if (request.method === 'resources/templates/list') {
      return {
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
      };
    }

    if (request.method === 'resources/read') {
      const uri = typeof params['uri'] === 'string' ? params['uri'] : '';
      const direct = this.resourcesByUri.get(uri);
      if (direct) {
        const value = await direct.handler();
        const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [{ uri, ...(direct.mimeType ? { mimeType: direct.mimeType } : {}), text }],
          },
        };
      }
      for (const tpl of this.resourceTemplates) {
        const matched = tpl.match(uri);
        if (matched !== undefined) {
          const value = await tpl.handler(matched, uri);
          const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [{ uri, ...(tpl.mimeType ? { mimeType: tpl.mimeType } : {}), text }],
            },
          };
        }
      }
      return { jsonrpc: '2.0', id, error: { code: -32002, message: `Resource not found: ${uri}` } };
    }

    if (request.method === 'resources/subscribe') {
      const uri = typeof params['uri'] === 'string' ? params['uri'] : '';
      if (!uri) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Parameter "uri" is required.' } };
      }
      this.subscriptions.add(uri);
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (request.method === 'resources/unsubscribe') {
      const uri = typeof params['uri'] === 'string' ? params['uri'] : '';
      this.subscriptions.delete(uri);
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (request.method === 'prompts/list') {
      return {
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
      };
    }

    if (request.method === 'prompts/get') {
      const name = typeof params['name'] === 'string' ? params['name'] : '';
      const prompt = this.promptsByName.get(name);
      if (!prompt) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown prompt: ${name}` } };
      }
      const rawArgs = isPlainObject(params['arguments']) ? params['arguments'] : {};
      const stringArgs: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawArgs)) {
        if (typeof v === 'string') { stringArgs[k] = v; }
      }
      for (const arg of prompt.arguments ?? []) {
        if (arg.required && (!stringArgs[arg.name] || stringArgs[arg.name]!.trim().length === 0)) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: `Missing required prompt argument: ${arg.name}` } };
        }
      }
      const result = await prompt.handler(stringArgs);
      return { jsonrpc: '2.0', id, result };
    }

    if (request.method === 'completion/complete') {
      const ref = isPlainObject(params['ref']) ? params['ref'] : undefined;
      const arg = isPlainObject(params['argument']) ? params['argument'] : undefined;
      const refType = ref?.['type'];
      const argName = typeof arg?.['name'] === 'string' ? arg['name'] : undefined;
      const argValue = typeof arg?.['value'] === 'string' ? arg['value'] : '';
      if (!this.config.complete || (refType !== 'ref/prompt' && refType !== 'ref/resource') || !argName) {
        return { jsonrpc: '2.0', id, result: { completion: { values: [], total: 0, hasMore: false } } };
      }
      const completionRef: McpCompletionRef = {
        type: refType,
        ...(typeof ref?.['name'] === 'string' ? { name: ref['name'] } : {}),
        ...(typeof ref?.['uri'] === 'string' ? { uri: ref['uri'] } : {}),
      };
      const result = await this.config.complete(completionRef, { name: argName, value: argValue });
      return {
        jsonrpc: '2.0',
        id,
        result: {
          completion: {
            values: result.values.slice(0, 100),
            total: result.total ?? result.values.length,
            hasMore: result.hasMore ?? result.values.length > 100,
          },
        },
      };
    }

    if (isNotification) { return undefined; }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${request.method}` },
    };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
