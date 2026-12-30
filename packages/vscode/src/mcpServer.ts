import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

const PROTOCOL_VERSION = '2025-03-26';
const MAX_BODY_BYTES = 1_000_000;

export interface McpToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: McpToolAnnotations;
  readonly handler: (args: Readonly<Record<string, unknown>>) => unknown;
}

interface JsonRpcRequest {
  readonly jsonrpc?: unknown;
  readonly id?: string | number | null;
  readonly method?: unknown;
  readonly params?: unknown;
}

/**
 * Minimal, zero-dependency MCP Streamable HTTP JSON-RPC 2.0 server bound to
 * loopback (`127.0.0.1`) and protected by a per-session random bearer token.
 */
export class McpHttpServer {
  private readonly token: string;
  private readonly sessionId: string;
  private readonly toolsByName: ReadonlyMap<string, McpToolDefinition>;
  private server: http.Server | undefined;
  private port: number | undefined;

  constructor(
    private readonly serverInfo: { readonly name: string; readonly version: string },
    private readonly tools: readonly McpToolDefinition[],
  ) {
    this.token = randomBytes(32).toString('hex');
    this.sessionId = randomBytes(16).toString('hex');
    this.toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
  }

  get bearerToken(): string { return this.token; }

  get url(): string | undefined {
    return this.port === undefined ? undefined : `http://127.0.0.1:${this.port}/mcp`;
  }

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
    if (server === undefined) { return; }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private authorized(req: http.IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) { return false; }
    const supplied = Buffer.from(header.slice('Bearer '.length), 'utf8');
    const expected = Buffer.from(this.token, 'utf8');
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.authorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE' });
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, DELETE' });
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
        res.writeHead(202, { 'Mcp-Session-Id': this.sessionId });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': this.sessionId });
      res.end(JSON.stringify(responses));
      return;
    }

    const response = await this.dispatch(payload as JsonRpcRequest);
    if (response === undefined) {
      res.writeHead(202, { 'Mcp-Session-Id': this.sessionId });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': this.sessionId });
    res.end(JSON.stringify(response));
  }

  private async dispatch(request: JsonRpcRequest): Promise<Record<string, unknown> | undefined> {
    if (!request || typeof request !== 'object' || typeof request.method !== 'string') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const isNotification = request.id === undefined;
    const id = request.id ?? null;

    if (request.method === 'notifications/initialized' || request.method === 'notifications/cancelled') {
      return undefined;
    }
    if (request.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: this.serverInfo,
        },
      };
    }
    if (request.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (request.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: this.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
          })),
        },
      };
    }
    if (request.method === 'tools/call') {
      const params = isPlainObject(request.params) ? request.params : {};
      const toolName = typeof params['name'] === 'string' ? params['name'] : '';
      const tool = this.toolsByName.get(toolName);
      if (!tool) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        };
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
