import * as vscode from 'vscode';

import {
  discoverSymfonyProject,
  extensionsFromPatterns,
  loaderPathsFromTwigConfig,
  parseTemplateName,
  parseTwigConfig,
  resolveLoaderPaths,
  DEBUG_TWIG_COMMAND,
  objectOf,
  parseJsonLoosely,
  TwigLoaderPaths,
  TwigTemplateIndex,
  TWIG_CONFIG_PATH,
  joinProjectPath,
  normalizeRootPath,
  toProjectPath,
  type IndexedTemplate,
  type LoaderPathEntry,
  type LoaderPathsResolution,
  type RenderSite,
  type SymfonyProject,
  type ConsoleResult,
  type ConsoleRunner,
  type TwigContextVariable,
} from '@wicker/core';

import { ProcessConsoleRunner } from './console.js';
import { discoverComponents, type ComponentDiscovery } from './componentDiscovery.js';
import { VsCodeFileSystem, type KnownSources } from './fileSystem.js';
import type { ConsoleMemory } from './consoleMemory.js';
import type { ConsoleTiming } from './consoleTimings.js';
import { dirname, enginePathOf, inIgnoredDirectory } from './paths.js';
import { RenderSiteTracker } from './renderSiteTracker.js';
import { TemplateContextTracker } from './templateContextTracker.js';
import { FrontendTracker } from './frontendTracker.js';
import { discoverAssets, type AssetDiscovery } from './assetDiscovery.js';
import { discoverFrontend, type FrontendDiscovery } from './frontendDiscovery.js';

const DEFAULT_EXTENSIONS = ['.twig'];

/** The conventional Symfony layout, offered when scaffolding a new template. */
const LAYOUT_TEMPLATE = 'base.html.twig';

/** Trees that are generated or installed rather than written. */
const GENERATED_DIRECTORIES = ['var', 'node_modules', '.git'];

/** Max single source-map file size cached on demand (matches core's sourceMaps cap). */
const MAX_SOURCE_MAP_BYTES = 1_000_000;
/** Max total source-map bytes held per session across on-demand reads. */
const MAX_SOURCE_MAPS_TOTAL_BYTES = 8 * 1024 * 1024;

/**
 * How many times a refresh may rebuild before handing back to the debounce.
 *
 * One rebuild answers the ordinary case. A second covers a change that landed
 * while the first was running, which is what an awaited reindex after a
 * settings change depends on. Beyond that the project is moving faster than it
 * can be indexed, and looping only burns the editor's one thread.
 */
const MAX_REFRESH_PASSES = 3;

/**
 * Whether Wicker's editor features are switched on, read once per turn of the
 * event loop.
 *
 * Ownership is decided once per controller, render site, binding and script
 * connection, and each answer asked this, so building a configuration snapshot
 * was the largest single cost in drawing the tree.
 *
 * Held for the current turn only. A synchronous pass over a project reads it
 * once; anything that has awaited since, which includes every caller that
 * could observe a setting the user has just changed, reads it again.
 */
let enabled: boolean | undefined;

export function isEnabled(): boolean {
  if (enabled === undefined) {
    enabled = vscode.workspace.getConfiguration('wicker').get<boolean>('enable', true);
    queueMicrotask(() => { enabled = undefined; });
  }
  return enabled;
}

/**
 * One detected Symfony project, its template index, and the watchers that keep
 * the index honest while files change underneath it.
 */
export class ProjectSession implements vscode.Disposable {
  readonly project: SymfonyProject;
  readonly fileSystem: VsCodeFileSystem;
  readonly renderSites: RenderSiteTracker;
  readonly templateContexts: TemplateContextTracker;
  readonly frontendSources: FrontendTracker;
  frontend: FrontendDiscovery;
  /** Mapped assets and the importmap, for asset() and bare imports. */
  assets: AssetDiscovery;
  /**
   * The workspace folder's own URI, kept so watchers and child URIs are built
   * from it rather than reconstructed from a path string. Rebuilding would
   * lose the scheme and authority of a remote workspace.
   */
  private readonly rootUri: vscode.Uri;

  private templateIndex: TwigTemplateIndex;
  /** Where the namespaces came from, so the UI can say so. */
  private loaderPathInfo: LoaderPathsResolution;
  private componentInfo: ComponentDiscovery;
  private readonly watchers: vscode.Disposable[] = [];
  private readonly changed = new vscode.EventEmitter<void>();
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private refreshInFlight: Promise<void> | undefined;
  private refreshRevision = 0;
  /** The widest thing any change since the last pass could have invalidated. */
  private pendingScope: RefreshScope = 'templates';
  /** The revision the last pass to finish cleanly had answered for. */
  private completedRevision = 0;
  /**
   * Configuration answers from the console, kept until configuration changes.
   *
   * Seeded from what memory holds, so the first pass of a session boots the
   * kernel only for what PHP can change; those are confirmed once it has.
   */
  private readonly consoleAnswers: Map<string, ConsoleResult>;
  private discoveryPending = false;
  /** Whether the console has answered once, so the tree is no longer provisional. */
  private consoleAnswered = false;
  /** How long the console took over each command, the last time it was asked. */
  private readonly timings = new Map<string, ConsoleTiming>();
  /** Files read from disk on demand, bounded by size and cleared on rebuild or dispose. */
  private readonly sourceMaps = new Map<string, string | undefined>();
  private readonly sourceMapReads = new Map<string, Promise<string | undefined>>();
  private sourceMapsBytes = 0;
  private sourceMapRevision = 0;
  private rebuildInFlight: Promise<void> | undefined;
  private pendingRebuild: { templates: TwigTemplateIndex; force: boolean } | undefined;
  private consoleRunner: ProcessConsoleRunner | undefined;
  private disposed = false;

  /** Fires after the index has been rebuilt. */
  readonly onDidChange = this.changed.event;

  private readonly memory: ConsoleMemory;

  private constructor(
    project: SymfonyProject,
    rootUri: vscode.Uri,
    fileSystem: VsCodeFileSystem,
    index: TwigTemplateIndex,
    loaderPaths: LoaderPathsResolution,
    components: ComponentDiscovery,
    frontend: FrontendDiscovery,
    assets: AssetDiscovery,
    memory: ConsoleMemory,
  ) {
    this.project = project;
    this.rootUri = rootUri;
    this.fileSystem = fileSystem;
    this.renderSites = new RenderSiteTracker(project.root, fileSystem);
    this.templateContexts = new TemplateContextTracker(project.root, fileSystem);
    this.templateIndex = index;
    this.loaderPathInfo = loaderPaths;
    this.componentInfo = components;
    this.frontend = frontend;
    this.assets = assets;
    this.frontendSources = new FrontendTracker(project.root, fileSystem);
    this.memory = memory;
    this.consoleAnswers = rememberedConfiguration(memory, project.root);
    this.installWatchers();
  }

  /** Where the namespace list came from, and why, for status reporting. */
  get loaderPaths(): LoaderPathsResolution {
    return this.loaderPathInfo;
  }

  get components(): ComponentDiscovery { return this.componentInfo; }

  /** True after this session has been torn down and must not start new work. */
  get isDisposed(): boolean { return this.disposed; }

  get scheme(): string { return this.rootUri.scheme; }

  get authority(): string { return this.rootUri.authority; }

  /** Bumped whenever on-demand source maps are cleared or invalidated on disk. */
  get sourceMapVersion(): number { return this.sourceMapRevision; }

  /**
   * Applies every buffer edit the trackers are still holding.
   *
   * A keystroke schedules its re-parse rather than running it, and a query
   * arriving before typing pauses has to see the text as it is now. Every
   * query resolves its session first, so this is where the deferred work is
   * done, and only when there is any.
   */
  settle(): void {
    this.frontendSources.flush();
    this.renderSites.flush();
    this.templateContexts.flush();
  }

  /** The console command as configured, so a failure can name what was run. */
  get consoleCommand(): string | undefined {
    return ProcessConsoleRunner.create(this.project.root, undefined, this.rootUri.scheme)?.describe();
  }

  /** How long each console command took the last time it ran, for the diagnostics report. */
  get consoleTimings(): readonly ConsoleTiming[] {
    return [...this.timings.values()];
  }

  /** Console data describes saved files; unsaved registration edits cannot disprove a name. */
  /**
   * Whether the console's last answers are current: it has answered once and
   * no rebuild is under way. A check that would report something as missing
   * waits for this, since what memory answered in the meantime can be stale.
   */
  get discoveryCurrent(): boolean {
    return !this.discoveryPending && !this.consolePending;
  }

  /**
   * Whether the tree is provisional: the console has been asked and has not
   * answered yet.
   *
   * Routes, components and bundle namespaces come only from the console, so
   * until its first answer they are missing rather than absent, and the tree
   * says it is waiting instead of warning about a console it has not heard
   * from. Later refreshes update in place; this is about the first answer.
   */
  get consolePending(): boolean {
    return !this.consoleAnswered && this.consoleCommand !== undefined;
  }

  get canCheckCallables(): boolean {
    return this.discoveryCurrent && !vscode.workspace.textDocuments.some((document) =>
      document.isDirty && this.affectsTwigEnvironment(document.uri));
  }

  /**
   * Detects a project at or above a workspace folder, and indexes its files.
   *
   * The console is not asked here; what it said last time stands in, and it
   * is asked by the first refresh, once the session is published: six kernel
   * boots on a container or a remote machine took longer than reading the
   * whole project, and the tree waited for them with nothing to show.
   */
  static async create(
    folder: vscode.WorkspaceFolder,
    memory: ConsoleMemory,
  ): Promise<ProjectSession | undefined> {
    const fileSystem = new VsCodeFileSystem(folder.uri);
    const project = await discoverSymfonyProject(fileSystem, enginePathOf(folder.uri));
    if (project === undefined) {
      return undefined;
    }
    const runner = ProcessConsoleRunner.create(project.root, undefined, folder.uri.scheme) === undefined
      ? undefined
      : consoleFromMemory(memory, project.root);
    const environment = await discoverEnvironment(fileSystem, project, memory, runner);
    const index = await indexTemplates(fileSystem, project, environment.loaderPaths);
    const session = new ProjectSession(
      project,
      folder.uri,
      fileSystem,
      index,
      environment.loaderPaths,
      environment.components,
      environment.frontend,
      environment.assets,
      memory,
    );
    try {
      await session.rebuildIndexes(index);
      return session;
    } catch (error) {
      session.dispose();
      throw error;
    }
  }

  /**
   * Rebuilds the three file indexes, reading each file once.
   *
   * The frontend sources go first because they cover every file the other two
   * want and more, so both can take the text from there instead of reading it
   * again. Before this, a project's PHP was read once for its render sites and
   * once for the frontend index, and its templates once for their contexts and
   * once more for the same index.
   */
  async rebuildIndexes(templates: TwigTemplateIndex, force = false): Promise<void> {
    if (this.disposed) { return; }
    if (this.rebuildInFlight !== undefined) {
      this.pendingRebuild = { templates, force: force || (this.pendingRebuild?.force ?? false) };
      return this.rebuildInFlight;
    }
    this.rebuildInFlight = (async () => {
      let next: { templates: TwigTemplateIndex; force: boolean } | undefined = { templates, force };
      while (next !== undefined && !this.disposed) {
        const current = next;
        next = undefined;
        // A map read before this point described files as they were then.
        this.clearSourceMaps();
        const found = await this.frontendSources.refresh();
        if (this.disposed) { return; }
        const known: KnownSources = (path) => {
          const file = this.frontendSources.index.get(path);
          return file?.sourceRetained ? file.source : undefined;
        };
        const preScanned = (path: string) => {
          const file = this.frontendSources.index.get(path);
          return file?.sourceFingerprint === undefined
            ? undefined
            : { references: file.renderReferences, fingerprint: file.sourceFingerprint };
        };
        // The same search under the same exclusions has just run, and the PHP
        // template references were already scanned for FrontendIndex.
        await this.renderSites.refresh(known, found.filter((uri) => uri.path.endsWith('.php')), preScanned);
        if (this.disposed) { return; }
        await this.templateContexts.refresh(current.templates, current.force, known);
        if (this.pendingRebuild !== undefined) {
          next = this.pendingRebuild;
          this.pendingRebuild = undefined;
        }
      }
    })().finally(() => {
      this.rebuildInFlight = undefined;
    });
    return this.rebuildInFlight;
  }

  /**
   * A file's text, from the index when it is there and from disk when it is
   * not.
   *
   * Resolving a source map wants two files: the map itself, which is not
   * indexed, and the TypeScript it names, which is. Maps are the largest files
   * a project has and nothing is parsed out of them; they matter only when a
   * script row turns out to be compiled output, so reading every one of them
   * to open a project was paying the whole cost for a question usually never
   * asked.
   *
   * What comes off disk is kept, because the tree asks about the same map
   * repeatedly while it is drawn, and dropped whenever the project rebuilds.
   */
  async sourceOf(projectPath: string): Promise<string | undefined> {
    if (this.disposed) { return undefined; }
    const indexed = this.frontendSources.index.get(projectPath);
    if (indexed?.sourceRetained) { return indexed.source; }
    if (this.sourceMaps.has(projectPath)) {
      return this.sourceMaps.get(projectPath);
    }
    const existingRead = this.sourceMapReads.get(projectPath);
    if (existingRead !== undefined) {
      return existingRead;
    }
    const revision = this.sourceMapRevision;
    const read = this.fileSystem
      .readFile(joinProjectPath(this.project.root, projectPath), MAX_SOURCE_MAP_BYTES)
      .then((content) => {
        if (this.disposed) { return undefined; }
        if (this.sourceMapRevision === revision) {
          this.rememberSourceMap(projectPath, content);
        }
        return content;
      })
      .finally(() => {
        if (this.sourceMapReads.get(projectPath) === read) {
          this.sourceMapReads.delete(projectPath);
        }
      });
    this.sourceMapReads.set(projectPath, read);
    return read;
  }

  private rememberSourceMap(projectPath: string, content: string | undefined): void {
    const previous = this.sourceMaps.get(projectPath);
    if (previous !== undefined) {
      this.sourceMapsBytes -= previous.length;
      this.sourceMaps.delete(projectPath);
    }
    const added = content?.length ?? 0;
    while (this.sourceMaps.size > 0 && (this.sourceMapsBytes + added > MAX_SOURCE_MAPS_TOTAL_BYTES || this.sourceMaps.size >= 256)) {
      const oldest = this.sourceMaps.entries().next().value;
      if (oldest === undefined) { break; }
      this.sourceMaps.delete(oldest[0]);
      if (oldest[1] !== undefined) { this.sourceMapsBytes -= oldest[1].length; }
    }
    this.sourceMaps.set(projectPath, content);
    this.sourceMapsBytes += added;
  }

  private forgetSourceMap(projectPath: string): boolean {
    if (!this.sourceMaps.has(projectPath)) { return false; }
    const existing = this.sourceMaps.get(projectPath);
    this.sourceMaps.delete(projectPath);
    if (existing !== undefined) { this.sourceMapsBytes -= existing.length; }
    this.sourceMapRevision++;
    return true;
  }

  private clearSourceMaps(): void {
    this.sourceMaps.clear();
    this.sourceMapsBytes = 0;
    this.sourceMapRevision++;
  }

  get index(): TwigTemplateIndex {
    return this.templateIndex;
  }

  /** True when a path lies inside this project. */
  contains(absolutePath: string): boolean {
    const normalized = normalizeRootPath(absolutePath);
    return (
      normalized === this.project.root || toProjectPath(this.project.root, normalized) !== undefined
    );
  }

  /** The project-relative form of a path, or undefined when it is outside. */
  relativePathOf(absolutePath: string): string | undefined {
    return toProjectPath(this.project.root, absolutePath);
  }

  lookup(templateName: string): IndexedTemplate | undefined {
    return this.templateIndex.lookup(templateName);
  }

  /** The editor URI for an indexed template. */
  uriFor(template: IndexedTemplate): vscode.Uri {
    return this.uriOf(template.projectPath);
  }

  /** The editor's URI for a project-relative path, built from this project's
   * own root so a remote workspace keeps its scheme and authority. */
  uriOf(projectPath: string): vscode.Uri {
    return this.fileSystem.toUri(joinProjectPath(this.project.root, projectPath));
  }

  /**
   * Where a template of this name would live, if it existed.
   *
   * The first loader directory registered for the namespace, which is the one
   * Twig would find first, so creating the file there makes the name resolve.
   * Undefined when the namespace is unknown: guessing a location for an
   * unregistered namespace would create a file Twig could never load.
   */
  suggestedPathFor(
    templateName: string,
  ): { projectPath: string; uri: vscode.Uri } | undefined {
    const parsed = parseTemplateName(templateName);
    if (!parsed.ok) {
      return undefined;
    }
    const [candidate] = this.loaderPathInfo.paths.resolveCandidates(parsed.value);
    if (candidate === undefined) {
      return undefined;
    }
    return {
      projectPath: candidate,
      uri: this.fileSystem.toUri(joinProjectPath(this.project.root, candidate)),
    };
  }

  /** The template most likely to be a layout, used when scaffolding a new file. */
  layoutTemplateName(): string | undefined {
    return this.templateIndex.lookup(LAYOUT_TEMPLATE) ? LAYOUT_TEMPLATE : undefined;
  }

  /** Coalesce requests, but repeat when a change arrived during an older build. */
  async refresh(scope: RefreshScope = 'environment'): Promise<void> {
    if (this.disposed) { return; }
    this.refreshRevision++;
    this.widenRefresh(scope);
    this.discoveryPending = true;
    this.changed.fire();
    if (this.refreshInFlight !== undefined) {
      return this.refreshInFlight;
    }
    this.refreshInFlight = (async () => {
      /*
       * A finished build is always published, even when something changed
       * while it ran. It used to be discarded and rebuilt from nothing, so on
       * a project where a build takes seconds the next change almost always
       * arrived first and the index stayed empty for as long as anyone kept
       * working.
       *
       * Rebuilding immediately is still right for the ordinary case: a caller
       * that changed a setting and awaits an index reflecting it. The passes
       * are bounded so a project changing continuously cannot hold the loop,
       * and past the bound the debounce decides when things have settled.
       */
      try {
        for (let pass = 0; pass < MAX_REFRESH_PASSES; pass++) {
          if (this.disposed) { return; }
          const revision = this.refreshRevision;
          // Taken at the start of the pass: a change arriving while this pass
          // runs widens the next one rather than being lost.
          const currentScope = this.pendingScope;
          this.pendingScope = 'templates';
          if (currentScope === 'environment') { this.consoleAnswers.clear(); }
          const environment: Environment = currentScope === 'templates'
            ? { loaderPaths: this.loaderPathInfo, components: this.componentInfo, frontend: this.frontend, assets: this.assets }
            : await discoverEnvironment(this.fileSystem, this.project, this.memory, this.rememberingRunner());
          if (this.disposed) { return; }
          if (currentScope !== 'templates') { this.consoleAnswered = true; }
          const index = await indexTemplates(this.fileSystem, this.project, environment.loaderPaths);
          if (this.disposed) { return; }
          this.templateIndex = index;
          this.loaderPathInfo = environment.loaderPaths;
          this.componentInfo = environment.components;
          this.frontend = environment.frontend;
          this.assets = environment.assets;
          await this.templateContexts.refresh(index);
          if (this.disposed) { return; }
          if (revision === this.refreshRevision) {
            this.completedRevision = revision;
            this.discoveryPending = false;
            this.changed.fire();
            // Published; now what memory answered for is checked against the
            // console, after the answers a person is waiting for rather than
            // alongside them. A difference means the configuration moved while
            // the editor was closed, and everything read through it is read
            // again.
            if (currentScope !== 'templates' && await this.confirmRememberedConfiguration()) {
              this.refreshRevision++;
              this.widenRefresh('php');
            }
            if (this.disposed || revision === this.refreshRevision) { return; }
            this.discoveryPending = true;
          }
          this.changed.fire();
        }
        this.scheduleRefresh(this.pendingScope);
      } catch {
        // Degrade cleanly instead of leaving discoveryPending stuck true.
      }
    })().finally(() => {
      this.refreshInFlight = undefined;
      if (!this.disposed && this.refreshTimer === undefined && this.discoveryPending) {
        this.discoveryPending = false;
        this.changed.fire();
      }
    });
    return this.refreshInFlight;
  }

  /**
   * Rebuilds shortly after the last of a burst of changes.
   *
   * A branch switch or a composer install touches many files at once; without
   * this the index would be rebuilt once per file.
   */
  private scheduleRefresh(scope: RefreshScope = 'environment'): void {
    if (this.disposed) { return; }
    this.refreshRevision++;
    this.widenRefresh(scope);
    if (!this.discoveryPending) {
      this.discoveryPending = true;
      this.changed.fire();
    }
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (this.disposed) { return; }
      // A pass that started after this was scheduled has already answered
      // for it; running another would only repeat the answer.
      if (this.completedRevision < this.refreshRevision) {
        void this.refresh(this.pendingScope).catch(() => undefined);
      }
    }, 350);
  }

  /** Two changes waiting together are answered by the wider of the two. */
  private widenRefresh(scope: RefreshScope): void {
    if (SCOPE_WIDTH[scope] > SCOPE_WIDTH[this.pendingScope]) { this.pendingScope = scope; }
  }

  /** Shared runner per session, recreated only when settings change and disposed on teardown. */
  private activeRunner(): ProcessConsoleRunner | undefined {
    if (this.disposed) { return undefined; }
    const fresh = ProcessConsoleRunner.create(this.project.root, undefined, this.rootUri.scheme);
    if (fresh === undefined) {
      this.consoleRunner?.dispose();
      this.consoleRunner = undefined;
      return undefined;
    }
    if (this.consoleRunner !== undefined && this.consoleRunner.configurationKey() === fresh.configurationKey()) {
      return this.consoleRunner;
    }
    this.consoleRunner?.dispose();
    this.consoleRunner = fresh;
    return fresh;
  }

  /** The console, answering configuration questions from the last time it was asked. */
  private rememberingRunner(): ConsoleRunner | undefined {
    const inner = this.activeRunner();
    return inner === undefined ? undefined
      : new RememberingRunner({ run: (args) => this.timed(inner, args) }, this.consoleAnswers, this.memory, this.project.root);
  }

  /** Runs a command and keeps how long it took, so a slow open can be read off rather than described. */
  private async timed(runner: ConsoleRunner, command: readonly string[]): Promise<ConsoleResult> {
    const started = performance.now();
    const result = await runner.run(command);
    this.timings.set(JSON.stringify(command), { command, ms: performance.now() - started, ok: result.ok });
    return result;
  }

  /**
   * Asks the console for the configuration answers that came from memory.
   *
   * True when any differed: the configuration changed while the editor was
   * closed, and a pass has to follow. Nothing is asked while the console is
   * not answering at all, so a console that is down does not add a minute of
   * waiting to a pass that has already said so; an answer it does not confirm
   * stays remembered and is asked for again after the next pass.
   */
  private async confirmRememberedConfiguration(): Promise<boolean> {
    const unconfirmed = CONFIGURATION_COMMANDS.filter((command) =>
      this.consoleAnswers.get(JSON.stringify(command))?.remembered === true);
    const inner = this.activeRunner();
    if (unconfirmed.length === 0 || inner === undefined || this.loaderPathInfo.source !== 'console') { return false; }
    const answers = await Promise.all(unconfirmed.map(async (command) => ({ command, now: await this.timed(inner, command) })));
    if (this.disposed) { return false; }
    let changed = false;
    for (const { command, now } of answers) {
      if (!now.ok) { continue; }
      const key = JSON.stringify(command);
      if (now.stdout !== this.consoleAnswers.get(key)?.stdout) { changed = true; }
      this.consoleAnswers.set(key, now);
      await this.memory.remember(this.project.root, command, now.stdout);
    }
    return changed;
  }

  /**
   * How much a changed file can have invalidated, or nothing when it is not
   * one the environment is read from.
   *
   * PHP can register an extension, a route or a component and a script can be
   * a Stimulus controller, so those ask the console again for what PHP can
   * change. Configuration, dependencies and the environment files can move
   * anything, including where the console's own answers come from.
   */
  private scopeOfChange(uri: vscode.Uri): RefreshScope | undefined {
    if (!this.affectsTwigEnvironment(uri)) { return undefined; }
    const path = this.relativePathOf(enginePathOf(uri));
    return path !== undefined && path.endsWith('.php') ? 'php' : 'environment';
  }

  private affectsTwigEnvironment(uri: vscode.Uri): boolean {
    if (uri.scheme !== this.rootUri.scheme || uri.authority !== this.rootUri.authority) { return false; }
    const path = this.relativePathOf(enginePathOf(uri));
    return path !== undefined && !inIgnoredDirectory(path) &&
      (path.endsWith('.php') || /^config\/.*\.(?:ya?ml|xml)$/.test(path) ||
        ['composer.json', 'composer.lock', 'symfony.lock', '.env', '.env.local', '.env.dev', '.env.dev.local'].includes(path));
  }

  /**
   * The project-relative path of a watched file, unless its churn means
   * nothing.
   *
   * `var` is the loud one: Symfony rewrites its cache while the application
   * runs. `node_modules` and `.git` move in bulk during an install or a branch
   * switch. `vendor` is deliberately not here, because bundle templates and
   * packaged Stimulus controllers live there and are indexed.
   */
  /**
   * Whether a template file is one the component registry would list.
   *
   * An anonymous component is registered by nothing but its template, found
   * in the components directory of a loader path. The directory is settable,
   * so the ones the console has already reported components in are believed
   * alongside the default.
   */
  private isComponentTemplate(projectPath: string): boolean {
    const directories = new Set(['components']);
    for (const component of this.componentInfo.components) {
      const folder = dirname(component.template.replace(/^@!?[^/]+\//, ''));
      if (folder !== '') { directories.add(folder); }
    }
    for (const entry of this.loaderPathInfo.paths.all()) {
      for (const directory of entry.directories) {
        if (!projectPath.startsWith(`${directory}/`)) { continue; }
        const folder = dirname(projectPath.slice(directory.length + 1));
        if ([...directories].some((known) => folder === known || folder.startsWith(`${known}/`))) { return true; }
      }
    }
    return false;
  }

  private watchedPath(uri: vscode.Uri): string | undefined {
    if (uri.scheme !== this.rootUri.scheme || uri.authority !== this.rootUri.authority) { return undefined; }
    const path = this.relativePathOf(enginePathOf(uri));
    return path !== undefined && !path.split('/').some((part) => GENERATED_DIRECTORIES.includes(part))
      ? path : undefined;
  }

  private installWatchers(): void {
    const watch = (pattern: string, onAny: (uri: vscode.Uri) => void): void => {
      // Ignore change events so VS Code does not stream edit IPC traffic for
      // templates/scripts when only creation and deletion affect discovery.
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(this.rootUri, pattern),
        false,
        true,
        false,
      );
      this.watchers.push(watcher, watcher.onDidCreate(onAny), watcher.onDidDelete(onAny));
    };

    // Template files: creation and deletion change what resolves. Edits do not,
    // so onDidChange is deliberately not wired here. The URI is examined rather
    // than discarded, so a generated tree cannot queue a rebuild per file.
    const refreshForFile = (scopeOf: (path: string) => RefreshScope) => (uri: vscode.Uri): void => {
      const path = this.watchedPath(uri);
      if (path !== undefined) { this.scheduleRefresh(scopeOf(path)); }
    };
    // A new template changes nothing the console reports, with one exception:
    // an anonymous Twig component is a template, and debug:twig-component
    // lists it. A new script can be a Stimulus controller, which discovery
    // finds by walking the configured directories, so that one always asks.
    watch('**/*.twig', refreshForFile((path) => this.isComponentTemplate(path) ? 'environment' : 'templates'));
    watch('**/*.{js,ts}', refreshForFile(() => 'php'));
    // Maps are not indexed, but one that changes still has to invalidate what
    // was read from it. Watching is not reading: nothing here opens a file, it
    // only forgets one, so a deleted map stops pointing a row at a TypeScript
    // source that no longer describes it.
    const mapWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.rootUri, '**/*.map'));
    const forgetMap = (uri: vscode.Uri): void => {
      const path = this.relativePathOf(enginePathOf(uri));
      if (path !== undefined && this.forgetSourceMap(path)) { this.changed.fire(); }
    };
    this.watchers.push(mapWatcher, mapWatcher.onDidCreate(forgetMap),
      mapWatcher.onDidChange(forgetMap), mapWatcher.onDidDelete(forgetMap));

    const stimulusWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.rootUri, '**/controllers.json'));
    const refreshStimulus = (uri: vscode.Uri): void => {
      const path = this.relativePathOf(enginePathOf(uri));
      if (path !== undefined && !inIgnoredDirectory(path)) { this.scheduleRefresh(); }
    };
    this.watchers.push(stimulusWatcher, stimulusWatcher.onDidCreate(refreshStimulus),
      stimulusWatcher.onDidChange(refreshStimulus), stimulusWatcher.onDidDelete(refreshStimulus));

    // Twig extensions can live in any application PHP directory. Configuration
    // and dependency changes can register or remove them as well.
    const configWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(this.rootUri, '**/{*.php,*.yaml,*.yml,*.xml,composer.json,composer.lock,symfony.lock,.env,.env.*}'),
    );
    const refreshEnvironment = (uri: vscode.Uri): void => {
      const scope = this.scopeOfChange(uri);
      if (scope !== undefined) { this.scheduleRefresh(scope); }
    };
    this.watchers.push(
      configWatcher,
      configWatcher.onDidCreate(refreshEnvironment),
      configWatcher.onDidDelete(refreshEnvironment),
      configWatcher.onDidChange(refreshEnvironment),
    );
    const dirty = new Set(vscode.workspace.textDocuments.filter((document) =>
      document.isDirty && this.affectsTwigEnvironment(document.uri)).map((document) => document.uri.toString()));
    const dirtyStateChanged = (document: vscode.TextDocument): void => {
      if (!this.affectsTwigEnvironment(document.uri)) { return; }
      const key = document.uri.toString();
      const wasDirty = dirty.has(key);
      if (document.isDirty && !document.isClosed) { dirty.add(key); }
      else { dirty.delete(key); }
      // Suspend warnings once on the first edit, not by rescanning every open
      // template on each PHP keystroke.
      if (wasDirty !== dirty.has(key)) { this.changed.fire(); }
    };
    this.watchers.push(
      vscode.workspace.onDidOpenTextDocument(dirtyStateChanged),
      vscode.workspace.onDidChangeTextDocument((event) => dirtyStateChanged(event.document)),
      vscode.workspace.onDidSaveTextDocument((document) => refreshEnvironment(document.uri)),
      vscode.workspace.onDidCloseTextDocument((document) => {
        // Only refresh when closing a document that actually discarded unsaved
        // edits; closing an unmodified preview or GC'd document changed nothing.
        if (dirty.delete(document.uri.toString())) {
          this.changed.fire();
          refreshEnvironment(document.uri);
        }
      }),
    );
  }

  dispose(): void {
    this.disposed = true;
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    this.consoleRunner?.dispose();
    this.consoleRunner = undefined;
    this.pendingRebuild = undefined;
    this.sourceMapReads.clear();
    this.clearSourceMaps();
    this.consoleAnswers.clear();
    for (const watcher of this.watchers) {
      watcher.dispose();
    }
    this.renderSites.dispose();
    this.templateContexts.dispose();
    this.frontendSources.dispose();
    this.changed.dispose();
  }
}

/** Everything the Symfony console has to be asked for. */
interface Environment {
  readonly loaderPaths: LoaderPathsResolution;
  readonly components: ComponentDiscovery;
  readonly frontend: FrontendDiscovery;
  readonly assets: AssetDiscovery;
}

/**
 * What a change can invalidate, narrowest first.
 *
 * A template created or deleted changes which names resolve and nothing the
 * console knows. A PHP or script change can add a route, a component, a Twig
 * extension or a Stimulus controller, so those three are asked again, but it
 * cannot move where the framework keeps its assets, where Stimulus looks for
 * controllers or where the project directory is: those come from
 * configuration, and their answers are kept until configuration changes.
 * Asking everything on every save cost six kernel boots per keystroke-and-save
 * in a controller, which on a container is most of a minute of waiting for
 * answers that could not have changed.
 */
type RefreshScope = 'templates' | 'php' | 'environment';
const SCOPE_WIDTH: Record<RefreshScope, number> = { templates: 0, php: 1, environment: 2 };

/**
 * Console commands whose answers only configuration can change.
 *
 * Held by the session across PHP-scoped refreshes and dropped on an
 * environment one. Matched on the exact argument list, so a command asked in
 * any other form is asked afresh.
 */
const CONFIGURATION_COMMANDS: readonly (readonly string[])[] = [
  ['debug:config', 'stimulus', '--format=json', '--no-ansi', '--no-interaction'],
  ['debug:config', 'framework', 'asset_mapper', '--format=json', '--no-ansi', '--no-interaction'],
  ['debug:container', '--parameter=kernel.project_dir', '--format=json', '--no-ansi', '--no-interaction'],
];
const CONFIGURATION_KEYS = new Set(CONFIGURATION_COMMANDS.map((command) => JSON.stringify(command)));

/**
 * A runner that answers the configuration commands from what it was told, and
 * tells memory what the console answers.
 */
class RememberingRunner implements ConsoleRunner {
  constructor(private readonly inner: ConsoleRunner, private readonly answers: Map<string, ConsoleResult>,
    private readonly memory: ConsoleMemory, private readonly root: string) {}

  async run(args: readonly string[]): Promise<ConsoleResult> {
    const key = JSON.stringify(args);
    const kept = CONFIGURATION_KEYS.has(key) ? this.answers.get(key) : undefined;
    if (kept !== undefined) { return kept; }
    const result = await this.inner.run(args);
    // Only a good answer is kept: a container that was down is asked again.
    if (result.ok) {
      if (CONFIGURATION_KEYS.has(key)) { this.answers.set(key, result); }
      await this.memory.remember(this.root, args, result.stdout);
    }
    return result;
  }
}

/** Why the console has not answered yet, on an answer given in its place. */
const CONSOLE_PENDING = 'waiting for the Symfony console';

/**
 * The console before it has been asked: what it said last time, marked as
 * remembered, and not answered yet where memory holds nothing.
 *
 * This is what lets a project be indexed and drawn complete before its
 * console has booted. The remembered namespaces stand in as they do for a
 * console that was tried and failed. Routes and components stand in only
 * until the console answers: their absence breaks nothing, while a stale list
 * would say a route added since does not exist, so a console that then fails
 * leaves them unavailable rather than remembered.
 */
function consoleFromMemory(memory: ConsoleMemory, root: string): ConsoleRunner {
  return {
    run: (args) => {
      const stdout = memory.recall(root, args);
      return Promise.resolve(stdout === undefined
        ? { ok: false, stdout: '', error: CONSOLE_PENDING }
        : { ok: true, stdout, error: CONSOLE_PENDING, remembered: true });
    },
  };
}

/**
 * The configuration answers memory holds, as the runner would have kept them.
 *
 * Seeding a session with them means its first pass boots the kernel only for
 * what PHP can change, which on a small machine is the difference between
 * three boots competing for it and six. Each is marked remembered and
 * confirmed against the console once the pass has been published.
 */
function rememberedConfiguration(memory: ConsoleMemory, root: string): Map<string, ConsoleResult> {
  const answers = new Map<string, ConsoleResult>();
  for (const command of CONFIGURATION_COMMANDS) {
    const stdout = memory.recall(root, command);
    if (stdout !== undefined) {
      answers.set(JSON.stringify(command), { ok: true, stdout, error: undefined, remembered: true });
    }
  }
  return answers;
}

/**
 * The namespaces the console reported last time, for when it fails now.
 *
 * Read back through the parser that reads the console, so a stored answer is
 * trusted no further than a fresh one; nothing when there is no answer or it
 * no longer reads.
 */
function rememberedLoaderPaths(memory: ConsoleMemory, root: string): readonly LoaderPathEntry[] | undefined {
  const stdout = memory.recall(root, DEBUG_TWIG_COMMAND);
  const payload = stdout === undefined ? undefined : objectOf(parseJsonLoosely(stdout));
  if (payload?.['loader_paths'] === undefined) { return undefined; }
  const entries = TwigLoaderPaths.fromDebugTwigJson(payload).all();
  return entries.length === 0 ? undefined : entries;
}

async function discoverEnvironment(
  fileSystem: VsCodeFileSystem,
  project: SymfonyProject,
  memory: ConsoleMemory,
  runner: ConsoleRunner | undefined,
): Promise<Environment> {
  const raw = await fileSystem.readFile(joinProjectPath(project.root, TWIG_CONFIG_PATH));
  const config = parseTwigConfig(raw ?? '');

  // twig.yaml only declares the namespaces an application registers for
  // itself. Bundle namespaces such as @Twig exist nowhere in configuration, so
  // the console is asked first, an earlier console answer is the fallback, and
  // the configuration is the last resort.
  const [loaderPaths, components, frontend, assets] = await Promise.all([resolveLoaderPaths(
    runner,
    loaderPathsFromTwigConfig(config),
    rememberedLoaderPaths(memory, project.root),
  ), discoverComponents(fileSystem, project.root, runner), discoverFrontend(fileSystem, project.root, runner),
  discoverAssets(fileSystem, project.root, runner)]);
  return { loaderPaths, components, frontend, assets };
}

/** The template names that resolve, given where the namespaces point. */
async function indexTemplates(
  fileSystem: VsCodeFileSystem,
  project: SymfonyProject,
  loaderPaths: LoaderPathsResolution,
): Promise<TwigTemplateIndex> {
  const raw = await fileSystem.readFile(joinProjectPath(project.root, TWIG_CONFIG_PATH));
  const config = parseTwigConfig(raw ?? '');
  const settings = vscode.workspace.getConfiguration('wicker');
  const configured = settings.get<string[]>('templates.extensions', []);
  const extensions =
    configured.length > 0
      ? configured
      : extensionsFromPatterns(config.fileNamePatterns, DEFAULT_EXTENSIONS);

  return TwigTemplateIndex.build(fileSystem, project.root, loaderPaths.paths, {
    extensions,
    maxFiles: settings.get<number>('index.maxFiles', 20000),
  });
}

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

  /** Puts every workspace folder's project in the tree, from its files and what the console said last time. */
  async publishAll(): Promise<void> {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      await this.publish(folder);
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
  private async publish(folder: vscode.WorkspaceFolder): Promise<ProjectSession | undefined> {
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
      const session = await ProjectSession.create(folder, this.memory);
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
   * Whether a project-relative path belongs to this session.
   *
   * Decided in one place, because a parent project borrowing a nested
   * project's controllers or templates produces answers that look like data
   * rather than like a bug.
   */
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

  /** Direct render sites owned by the same project as this template. */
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
