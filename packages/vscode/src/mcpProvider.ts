import * as vscode from 'vscode';

import { Deferred } from './debounce.js';
import { McpHttpServer } from './mcpServer.js';
import { createWickerMcpConfig } from './mcpTools.js';
import { isEnabled, type SessionManager } from './session.js';

/**
 * Minimal structural typing for VS Code's MCP server definition provider API
 * (introduced in VS Code 1.99+), keeping `@types/vscode` compatibility with
 * `^1.95.0` while gracefully no-oping on older VS Code builds.
 */
interface McpHttpServerDefinitionLike {
  readonly label: string;
  readonly uri: vscode.Uri;
  readonly headers?: Record<string, string>;
  readonly version?: string;
}

interface McpServerDefinitionProviderLike {
  readonly onDidChangeMcpServerDefinitions?: vscode.Event<void>;
  provideMcpServerDefinitions(token: vscode.CancellationToken): vscode.ProviderResult<McpHttpServerDefinitionLike[]>;
  resolveMcpServerDefinition?(
    server: McpHttpServerDefinitionLike,
    token: vscode.CancellationToken,
  ): vscode.ProviderResult<McpHttpServerDefinitionLike | undefined>;
}

type McpHttpServerDefinitionCtor = new (
  label: string,
  uri: vscode.Uri,
  headers?: Record<string, string>,
  version?: string,
) => McpHttpServerDefinitionLike;

interface VsCodeWithMcp {
  readonly McpHttpServerDefinition?: McpHttpServerDefinitionCtor;
  readonly lm?: {
    readonly registerMcpServerDefinitionProvider?: (
      id: string,
      provider: McpServerDefinitionProviderLike,
    ) => vscode.Disposable;
  };
}

function mcpEnabled(): boolean {
  return isEnabled() && vscode.workspace.getConfiguration('wicker').get<boolean>('mcp.enabled', true);
}

/**
 * Exposes Wicker's live Symfony/Twig/Stimulus intelligence to VS Code's native
 * MCP registry (`wicker.mcp`) over an authenticated loopback Streamable HTTP
 * server with SSE resource subscriptions, prompts, completions, and MCP Apps.
 */
export class WickerMcpProvider implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  private readonly notifyDeferred = new Deferred<undefined>(400);
  private readonly server: McpHttpServer;
  private readonly disposables: vscode.Disposable[] = [];
  private disposed = false;

  constructor(
    sessions: SessionManager,
    diagnostics: vscode.DiagnosticCollection,
    private readonly version: string,
  ) {
    this.server = new McpHttpServer(
      createWickerMcpConfig(sessions, diagnostics, {
        name: 'wicker',
        title: 'Wicker Symfony & Twig',
        version,
      }),
    );

    const api = vscode as unknown as VsCodeWithMcp;
    const register = api.lm?.registerMcpServerDefinitionProvider;
    const HttpDef = api.McpHttpServerDefinition;

    if (typeof register === 'function' && typeof HttpDef === 'function') {
      const registration = register('wicker.mcp', {
        onDidChangeMcpServerDefinitions: this.changed.event,
        provideMcpServerDefinitions: async () => {
          if (this.disposed || !mcpEnabled()) {
            await this.server.stop();
            return [];
          }
          let url: string;
          try {
            url = await this.server.start();
          } catch {
            return [];
          }
          if (this.disposed || !mcpEnabled()) {
            await this.server.stop();
            return [];
          }
          return [
            new HttpDef(
              'Wicker Symfony & Twig',
              vscode.Uri.parse(url),
              { Authorization: `Bearer ${this.server.bearerToken}` },
              this.version,
            ),
          ];
        },
        resolveMcpServerDefinition: async (definition) => {
          if (this.disposed || !mcpEnabled()) {
            await this.server.stop();
            return undefined;
          }
          let url: string;
          try {
            url = await this.server.start();
          } catch {
            return undefined;
          }
          if (this.disposed || !mcpEnabled()) {
            await this.server.stop();
            return undefined;
          }
          return new HttpDef(
            definition.label,
            vscode.Uri.parse(url),
            { Authorization: `Bearer ${this.server.bearerToken}` },
            this.version,
          );
        },
      });
      this.disposables.push(registration);
    }

    const pushUpdates = (): void => {
      if (this.disposed || this.server.subscribedUris.size === 0) { return; }
      this.notifyDeferred.schedule('resources', undefined, () => {
        if (this.disposed) { return; }
        for (const uri of this.server.subscribedUris) {
          this.server.notifyResourceUpdated(uri);
        }
      });
    };

    this.disposables.push(
      this.changed,
      this.notifyDeferred,
      sessions.onDidChange(() => {
        if (!this.disposed) {
          this.server.notifyResourcesListChanged();
          pushUpdates();
        }
      }),
      sessions.onDidChangeRenderSites(pushUpdates),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('wicker.enable') || event.affectsConfiguration('wicker.mcp.enabled')) {
          if (!mcpEnabled()) { void this.server.stop(); }
          if (!this.disposed) { this.changed.fire(); }
        }
      }),
    );
  }

  /** Starts the server (used by tests to verify live MCP tool calls). */
  async ensureRunning(): Promise<{ readonly url: string; readonly token: string }> {
    if (this.disposed) { throw new Error('Wicker MCP provider has been disposed.'); }
    const url = await this.server.start();
    if (this.disposed) {
      await this.server.stop();
      throw new Error('Wicker MCP provider has been disposed.');
    }
    return { url, token: this.server.bearerToken };
  }

  dispose(): void {
    this.disposed = true;
    void this.server.stop();
    for (const item of this.disposables) { item.dispose(); }
  }
}
