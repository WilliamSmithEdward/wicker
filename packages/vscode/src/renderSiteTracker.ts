import * as vscode from 'vscode';

import { RenderSiteIndex, type TemplateReference } from '@wicker/core';

import { readInBatches, type KnownSources, type VsCodeFileSystem } from './fileSystem.js';
import { inIgnoredDirectory, IGNORED_GLOB } from './paths.js';
import { SourceTracker, MAX_TRACKED_BYTES } from './sourceTracker.js';

export interface PreScannedRenderSites {
  readonly references: readonly TemplateReference[];
  readonly fingerprint: string;
}

/** Maintains disk records with open PHP buffers taking precedence, even before saving. */
export class RenderSiteTracker extends SourceTracker {
  readonly index = new RenderSiteIndex();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;

  constructor(root: string, fileSystem: VsCodeFileSystem) { super(root, fileSystem, '**/*.php'); }

  /**
   * Reads every PHP file, or every file in `found` when the caller has already
   * searched. The frontend tracker enumerates and scans the same PHP files
   * moments earlier, so reusing its pre-scanned template references and
   * content fingerprint avoids a second workspace search, a second full PHP
   * lex pass, and retaining raw PHP source strings in memory.
   */
  async refresh(
    known?: KnownSources,
    found?: readonly vscode.Uri[],
    preScanned?: (path: string) => PreScannedRenderSites | undefined,
  ): Promise<void> {
    // Include old paths so a rebuild also removes deleted sources, and open
    // buffers so an unsaved file is never replaced by its older disk contents.
    const paths = new Set(this.index.sourcePaths());
    const searched = found ?? await vscode.workspace.findFiles(new vscode.RelativePattern(this.rootUri, '**/*.php'), IGNORED_GLOB, 20000);
    for (const uri of [...searched, ...vscode.workspace.textDocuments.filter((document) => !document.isClosed).map((document) => document.uri)]) {
      const path = this.pathOf(uri);
      if (path !== undefined) { paths.add(path); }
    }
    await readInBatches([...paths], (path) => this.loadShared(path, known, preScanned), () => this.disposed);
  }

  private async loadShared(
    path: string,
    known?: KnownSources,
    preScanned?: (path: string) => PreScannedRenderSites | undefined,
  ): Promise<void> {
    if (this.disposed) { return; }
    const scanned = preScanned?.(path);
    if (scanned !== undefined) {
      this.clearPending(path);
      if (this.index.update(path, '', scanned.references, scanned.fingerprint)) {
        this.changed.fire();
      }
      return;
    }
    await this.load(path, known);
  }

  protected pathOf(uri: vscode.Uri): string | undefined {
    const path = this.inRoot(uri);
    return path?.endsWith('.php') && !inIgnoredDirectory(path) ? path : undefined;
  }

  protected set(path: string, source: string): void {
    if (source.length > MAX_TRACKED_BYTES) {
      this.remove(path);
      return;
    }
    if (this.index.update(path, source)) { this.changed.fire(); }
  }

  protected remove(path: string): void {
    if (this.index.remove(path)) { this.changed.fire(); }
  }

  override dispose(): void {
    super.dispose();
    this.changed.dispose();
  }
}
