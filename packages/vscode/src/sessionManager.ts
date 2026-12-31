import * as vscode from 'vscode';

import {
  discoverSymfonyProject,
  joinProjectPath,
  type RenderSite,
  type SymfonyProject,
  type TwigContextVariable,
} from '@wicker/core';

import type { ConsoleMemory } from './consoleMemory.js';
import { VsCodeFileSystem } from './fileSystem.js';
import { enginePathOf } from './paths.js';
import { isEnabled, ProjectSession } from './session.js';

/**
 * Owns one session per workspace folder and routes documents to the right one.
 */
export class SessionManager implements vscode.Disposable {
  private readonly sessions = new Map<string, ProjectSession>();
  /** In-flight creations keyed by folder URI, preventing duplicate sessions or post-dispose leaks. */
  private readonly pending = new Map<string, Promise<ProjectSession | undefined>>();
  private readonly generations = new Map<string, number>();
  private readonly changed = new vscode.EventEmitter<void>();
  private readonly renderSitesChanged = new vscode.EventEmitter<void>();
  private layout = 0;
  private disposed = false;

  /**
   * What the set of open projects is on.
   *
   * Which session owns a file depends on which projects exist, so anything
   * caching an ownership decision has to notice a folder appearing or going
   * away. Nested projects make this real rather than theoretical.
   */
  get layoutVersion(): number { return this.layout; }

  readonly onDidChange = this.changed.event;
  readonly onDidChangeRenderSites = this.renderSitesChanged.event;

  constructor(private readonly memory: ConsoleMemory) {}

  /**
   * Detects and indexes every workspace folder, then asks every console.
   *
   * The two halves are separate because only the first is worth waiting for.
   * `publishAll` puts every project in the tree from its files, and `askAll`
   * fills in what only Symfony can say: a second folder used to wait for the
   * first folder's console, which on a remote machine is the whole wait. A
   * caller that goes on to read routes or components wants both.
   */
  async initialize(): Promise<void> {
    await this.publishAll();
    await this.askAll();
  }

  /**
   * Puts every workspace folder's project in the tree, from its files and what
   * the console said last time.
   *
   * Folders are probed for Symfony evidence first so non-Symfony workspaces
   * stay silent on `onStartupFinished` without flashing progress UI.
   */
  async publishAll(withProgress?: (work: () => Promise<void>) => Promise<void>): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) { return; }
    const detected: { folder: vscode.WorkspaceFolder; fileSystem: VsCodeFileSystem; project: SymfonyProject }[] = [];
    for (const folder of folders) {
      if (this.disposed) { return; }
      const fileSystem = new VsCodeFileSystem(folder.uri);
      const project = await discoverSymfonyProject(fileSystem, enginePathOf(folder.uri));
      if (project !== undefined) {
        detected.push({ folder, fileSystem, project });
      }
    }
    if (detected.length === 0 || this.disposed) { return; }
    const indexDetected = async (): Promise<void> => {
      for (const item of detected) {
        await this.publish(item.folder, { fileSystem: item.fileSystem, project: item.project });
      }
    };
    if (withProgress !== undefined) {
      await withProgress(indexDetected);
    } else {
      await indexDetected();
    }
  }

  /** Asks the console of every project that has not heard from it yet, one project at a time. */
  async askAll(): Promise<void> {
    for (const session of this.all()) {
      await this.ask(session);
    }
  }

  async addFolder(folder: vscode.WorkspaceFolder): Promise<void> {
    const session = await this.publish(folder);
    if (session !== undefined) { await this.ask(session); }
  }

  /** Detects a folder's project, indexes its files and puts it in the tree. */
  private async publish(
    folder: vscode.WorkspaceFolder,
    detected?: { readonly fileSystem: VsCodeFileSystem; readonly project: SymfonyProject },
  ): Promise<ProjectSession | undefined> {
    if (this.disposed) { return undefined; }
    const key = folder.uri.toString();
    if (this.sessions.has(key)) {
      return undefined;
    }
    const inFlight = this.pending.get(key);
    if (inFlight !== undefined) {
      return inFlight;
    }
    const generation = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, generation);
    const creation = (async (): Promise<ProjectSession | undefined> => {
      const session = await ProjectSession.create(folder, this.memory, detected);
      if (session === undefined) {
        return undefined;
      }
      // If the manager was disposed or the folder was removed/re-added while
      // indexing was in flight, tear down immediately so watchers never leak.
      if (this.disposed || this.generations.get(key) !== generation || this.sessions.has(key)) {
        session.dispose();
        return undefined;
      }
      session.onDidChange(() => { if (!this.disposed) { this.changed.fire(); } });
      session.renderSites.onDidChange(() => { if (!this.disposed) { this.renderSitesChanged.fire(); } });
      session.frontendSources.onDidChange(() => { if (!this.disposed) { this.renderSitesChanged.fire(); } });
      this.sessions.set(key, session);
      this.layout++;
      this.changed.fire();
      return session;
    })().finally(() => {
      if (this.pending.get(key) === creation) {
        this.pending.delete(key);
      }
    });
    this.pending.set(key, creation);
    return creation;
  }

  /**
   * Asks a published project's console what only Symfony can say.
   *
   * Whether the workspace is trusted and the console enabled is read here,
   * after the files, so a trust prompt answered while they were read is not
   * missed. The pass is the PHP-scoped one: the configuration answers memory
   * holds are kept for it and confirmed after, rather than asked for again
   * alongside everything else.
   */
  private async ask(session: ProjectSession): Promise<void> {
    if (this.disposed || session.isDisposed || !session.consolePending) { return; }
    await session.refresh('php');
  }

  removeFolder(folder: vscode.WorkspaceFolder): void {
    const key = folder.uri.toString();
    // Bump generation and drop pending so a quick remove + re-add starts fresh.
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    this.pending.delete(key);
    this.sessions.get(key)?.dispose();
    if (this.sessions.delete(key)) {
      this.layout++;
      if (!this.disposed) { this.changed.fire(); }
    }
  }

  /**
   * The session governing a document, if any.
   *
   * Every feature resolves its project through here, so returning nothing
   * while `wicker.enable` is off silences all of them at once: navigation,
   * hover, completion, colouring, quick fixes and diagnostics. That switch
   * exists for the case where another extension covers the same ground, and
   * an escape hatch is worth nothing unless it closes every exit.
   *
   * Indexing and the file watchers keep running, so turning it back on is
   * immediate rather than a rebuild.
   */
  sessionFor(document: Pick<vscode.TextDocument, 'uri'>): ProjectSession | undefined {
    if (!isEnabled()) {
      return undefined;
    }
    const best = this.deepestAt(enginePathOf(document.uri), document.uri.scheme, document.uri.authority);
    // Whoever asked is about to read the session, and typing may still be
    // waiting to be applied.
    best?.settle();
    return best;
  }

  /** The project holding a path; the deepest root wins, so a nested project beats the repository around it. */
  private deepestAt(path: string, scheme: string, authority: string): ProjectSession | undefined {
    const targetAuthority = authority.toLowerCase();
    let best: ProjectSession | undefined;
    for (const session of this.sessions.values()) {
      if (
        session.scheme === scheme &&
        session.authority.toLowerCase() === targetAuthority &&
        session.contains(path) &&
        (best === undefined || session.project.root.length > best.project.root.length)
      ) {
        best = session;
      }
    }
    return best;
  }

  /**
   * The session whose project root is exactly this URI, or nothing.
   *
   * A sidebar row carries the root of the project it was drawn for. Resolving
   * that root through `sessionFor` would also answer a parent project's
   * session for a nested project's root once the nested project is gone, and
   * a row from a project that no longer exists must open nothing.
   */
  sessionAtRoot(root: vscode.Uri): ProjectSession | undefined {
    const session = this.sessionFor({ uri: root });
    // The root is absolute already; uriOf would join it onto itself.
    return session !== undefined && session.fileSystem.toUri(session.project.root).toString() === root.toString()
      ? session : undefined;
  }

  /**
   * The same answer as `sessionFor`, without going through a URI.
   *
   * The caller already holds a path, and building a URI from it only for
   * `sessionFor` to turn it back into a path was most of the cost of a
   * question asked once per controller, render site and binding.
   */
  owns(session: ProjectSession, projectPath: string): boolean {
    return isEnabled() &&
      this.deepestAt(joinProjectPath(session.project.root, projectPath), session.scheme, session.authority) === session;
  }

  /** How many templates extend the one in this document. */
  extendingTemplateCount(document: Pick<vscode.TextDocument, 'uri'>): number {
    const session = this.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    if (session === undefined || path === undefined) { return 0; }
    const names = session.index.templatesForProjectPath(path).map((entry) => entry.name);
    const extending = new Set(names.flatMap((name) =>
      session.frontendSources.index.extendedBy(name).filter((source) => this.owns(session, source))));
    return extending.size;
  }

  /** Direct render sites owned by the same project as this template. */
  renderSitesFor(document: Pick<vscode.TextDocument, 'uri'>): readonly RenderSite[] {
    const session = this.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    if (session === undefined || path === undefined) {
      return [];
    }
    // A parent workspace can contain another open Symfony project. Its PHP
    // references belong to that deeper session, not to the parent's templates.
    return session.renderSites.index.forTemplate(path, session.index)
      .filter((site) => this.owns(session, site.projectPath));
  }

  all(): readonly ProjectSession[] {
    return [...this.sessions.values()];
  }

  contextVariablesFor(document: vscode.TextDocument, offset: number): readonly TwigContextVariable[] {
    const session = this.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    if (session === undefined || path === undefined) { return []; }
    session.templateContexts.update(document);
    return session.templateContexts.index.variablesFor(path, offset, session.index, session.renderSites.index,
      (source) => this.owns(session, source));
  }

  async refreshAll(): Promise<void> {
    await Promise.all(this.all().map(async (session) => {
      if (this.disposed || session.isDisposed) { return; }
      await session.refresh();
      if (this.disposed || session.isDisposed) { return; }
      await session.rebuildIndexes(session.index, true);
    }));
  }

  dispose(): void {
    this.disposed = true;
    this.pending.clear();
    for (const session of this.sessions.values()) {
      session.dispose();
    }
    this.sessions.clear();
    this.changed.dispose();
    this.renderSitesChanged.dispose();
  }
}
