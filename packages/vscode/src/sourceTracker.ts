import * as vscode from 'vscode';

import { joinProjectPath, toProjectPath } from '@wicker/core';

import { Deferred } from './debounce.js';
import { readInBatches, type KnownSources, type VsCodeFileSystem } from './fileSystem.js';
import { enginePathOf, sameDocumentUri } from './paths.js';

/** Hard per-file read ceiling for tracked sources, avoiding IPC/UTF-16 spikes on huge bundles. */
export const MAX_TRACKED_BYTES = 1_000_000;

/** Short coalescing window for bursty watcher events (e.g. git checkout or composer install). */
const WATCHER_BATCH_DELAY_MS = 25;

function boundedDocumentText(document: vscode.TextDocument): string | undefined {
  if (document.offsetAt(document.positionAt(MAX_TRACKED_BYTES + 2)) > MAX_TRACKED_BYTES) {
    return undefined;
  }
  return document.getText();
}

/**
 * What the source trackers share.
 *
 * Each keeps an index current from two feeds: the disk, through a watcher and
 * a rebuild, and the open buffers, which win over the disk and arrive at a
 * pause in typing rather than at each key. A disk read that started before an
 * edit, or before a later read of the same file, must not land on top of it,
 * so every read carries a request token and lands only while it is still the
 * latest. Which files count and what is indexed is each tracker's own.
 */
export abstract class SourceTracker implements vscode.Disposable {
  protected readonly rootUri: vscode.Uri;
  protected disposed = false;
  private readonly subscriptions: vscode.Disposable[];
  private readonly pending = new Map<string, object>();
  /** Watcher-triggered reloads, coalesced and drained serially in bounded batches. */
  private readonly queuedReloads = new Set<string>();
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private reloadInFlight = false;
  /** Open documents that received unsaved edits, so clean closes never hit disk. */
  private readonly dirty = new Set<string>();
  /** Buffer edits, applied when typing pauses or a reader asks. */
  private readonly deferred = new Deferred<vscode.TextDocument>(300);

  protected constructor(protected readonly root: string, protected readonly fileSystem: VsCodeFileSystem, pattern: string) {
    this.rootUri = fileSystem.toUri(root);
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.rootUri, pattern));
    const drainReloads = async (): Promise<void> => {
      if (this.reloadInFlight) { return; }
      this.reloadInFlight = true;
      try {
        while (!this.disposed && this.queuedReloads.size > 0) {
          const batch = [...this.queuedReloads];
          this.queuedReloads.clear();
          await readInBatches(batch, (item) => this.load(item), () => this.disposed);
        }
      } catch {
        // Individual reads degrade gracefully; never leave an unhandled rejection.
      } finally {
        this.reloadInFlight = false;
      }
    };
    const enqueueReload = (uri: vscode.Uri): void => {
      const path = this.pathOf(uri);
      if (path === undefined || !this.watches(path) || this.disposed) { return; }
      this.queuedReloads.add(path);
      if (this.reloadTimer === undefined && !this.reloadInFlight) {
        this.reloadTimer = setTimeout(() => {
          this.reloadTimer = undefined;
          void drainReloads();
        }, WATCHER_BATCH_DELAY_MS);
      }
    };
    this.subscriptions = [watcher, watcher.onDidCreate(enqueueReload), watcher.onDidChange(enqueueReload),
      watcher.onDidDelete((uri) => {
        const path = this.pathOf(uri);
        if (path !== undefined) {
          this.queuedReloads.delete(path);
          this.dirty.delete(uri.toString());
          this.drop(path);
        }
      }),
      vscode.workspace.onDidOpenTextDocument((document) => {
        if (this.pathOf(document.uri) !== undefined && document.isDirty) {
          this.dirty.add(document.uri.toString());
        }
        this.update(document);
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.contentChanges.length === 0 || this.pathOf(event.document.uri) === undefined) { return; }
        const key = event.document.uri.toString();
        this.dirty.add(key);
        this.deferred.schedule(key, event.document, (document) => this.update(document));
      }),
      vscode.workspace.onDidSaveTextDocument((document) => {
        const key = document.uri.toString();
        this.dirty.delete(key);
        if (this.pathOf(document.uri) !== undefined) {
          this.deferred.cancel(key);
          this.update(document);
        }
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        const key = document.uri.toString();
        this.deferred.cancel(key);
        if (this.dirty.delete(key)) {
          enqueueReload(document.uri);
        }
      }),
    ];
  }

  /** The project path of a file this tracker reads, or nothing for any other file. */
  protected abstract pathOf(uri: vscode.Uri): string | undefined;
  /** Whether a change on disk is read; a tracker fed a list of files says no to the rest. */
  protected watches(_path: string): boolean { return true; }
  protected abstract set(path: string, source: string): void;
  protected abstract remove(path: string): void;

  /** An open buffer's text, ahead of whatever the disk holds. */
  update(document: vscode.TextDocument): void {
    const path = this.pathOf(document.uri);
    if (path === undefined || document.isClosed || this.disposed) { return; }
    // Invalidate any disk read that started before this edit.
    this.pending.delete(path);
    const text = boundedDocumentText(document);
    if (text === undefined) {
      this.remove(path);
      return;
    }
    this.set(path, text);
  }

  /** Applies every buffer edit still waiting, so a reader sees current text. */
  flush(): void { this.deferred.flush(); }

  dispose(): void {
    this.disposed = true;
    if (this.reloadTimer !== undefined) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = undefined;
    }
    this.queuedReloads.clear();
    this.dirty.clear();
    this.pending.clear();
    this.deferred.dispose();
    for (const subscription of this.subscriptions) { subscription.dispose(); }
  }

  /** Whether a URI is on this root's scheme and authority; a path alone says nothing about the machine. */
  protected sameHost(uri: vscode.Uri): boolean {
    return uri.scheme === this.rootUri.scheme && uri.authority === this.rootUri.authority;
  }

  /** The project path of a file under the root, or nothing for a file elsewhere or on another host. */
  protected inRoot(uri: vscode.Uri): string | undefined {
    return this.sameHost(uri) ? toProjectPath(this.root, enginePathOf(uri)) : undefined;
  }

  /** Invalidates any in-flight disk read for a path after a fresher source lands. */
  protected clearPending(path: string): void {
    this.pending.delete(path);
  }

  /** Forgets a file, and any read of it still in flight. */
  protected drop(path: string): void {
    this.pending.delete(path);
    this.remove(path);
  }

  /** The file from the disk, unless a buffer holds it or a rebuild has read it already. */
  protected async load(path: string, known?: KnownSources): Promise<void> {
    if (this.disposed) { return; }
    const shared = known?.(path);
    if (shared !== undefined) {
      // Already read this rebuild, with the same precedence an open buffer
      // would get, so reading it again returns the same text.
      this.pending.delete(path);
      this.set(path, shared);
      return;
    }
    const request = {};
    this.pending.set(path, request);
    const absolute = joinProjectPath(this.root, path);
    const disk = await this.fileSystem.readFile(absolute, MAX_TRACKED_BYTES);
    if (this.disposed || this.pending.get(path) !== request) { return; }
    this.pending.delete(path);
    const uri = this.fileSystem.toUri(absolute);
    const open = vscode.workspace.textDocuments.find((document) => !document.isClosed && sameDocumentUri(document.uri, uri));
    // VS Code can retain an open document after its file is deleted. It must
    // not resurrect a removed source during a disk refresh.
    if (disk === undefined) {
      this.remove(path);
    } else if (open !== undefined) {
      const openText = boundedDocumentText(open);
      if (openText === undefined) { this.remove(path); } else { this.set(path, openText); }
    } else {
      this.set(path, disk);
    }
  }
}
