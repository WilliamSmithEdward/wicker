import * as vscode from 'vscode';
import { controllerForReference, fetchValueReferences, joinProjectPath, resolveRelativeImport, scanFrontend, stimulusSource, type FrontendIndex, type FrontendReference, type FrontendScan, type EndpointAction, type EndpointUse, type OffsetRange, type StimulusController, type StimulusSource, type SymfonyRoute, type PhpTypeDeclaration, type PhpDependency } from '@wicker/core';
import { isEnabled, type ProjectSession, type SessionManager } from './session.js';
import { sameDocumentUri } from './paths.js';

/** Maximum file size parsed synchronously for active-editor providers and diagnostics. */
export const MAX_ANALYZED_BYTES = 1_000_000;

/**
 * Returns a document's text if it fits within `maxBytes`, or undefined without
 * allocating a full UTF-16 string copy from VS Code's piece table.
 *
 * Probing `maxBytes + 2` avoids `\r\n` clamping at the exact boundary.
 */
export function readDocumentText(
  document: vscode.TextDocument,
  maxBytes = MAX_ANALYZED_BYTES,
): string | undefined {
  if (document.offsetAt(document.positionAt(maxBytes + 2)) > maxBytes) {
    return undefined;
  }
  return document.getText();
}

/**
 * Reads a project file's current text without loading a VS Code TextModel.
 *
 * Open buffers win (preserving unsaved edits), followed by the retained
 * frontend index, and finally a size-bounded read from the filesystem.
 * Avoiding `vscode.workspace.openTextDocument()` keeps hover, completion,
 * code-action, and reference queries from loading background documents into
 * VS Code's engine or triggering other language servers and close-event storms.
 */
export async function readSourceText(
  session: ProjectSession,
  projectPath: string,
  maxBytes = MAX_ANALYZED_BYTES,
): Promise<string | undefined> {
  const uri = session.uriOf(projectPath);
  const open = vscode.workspace.textDocuments.find((doc) => !doc.isClosed && sameDocumentUri(doc.uri, uri));
  if (open !== undefined) {
    return readDocumentText(open, maxBytes);
  }
  const indexed = session.frontendSources.index.get(projectPath);
  if (indexed?.sourceRetained) {
    return indexed.source.length <= maxBytes ? indexed.source : undefined;
  }
  return session.fileSystem.readFile(joinProjectPath(session.project.root, projectPath), maxBytes);
}

/**
 * What the tracker already parsed for exactly this text, or a fresh parse.
 *
 * Every tracked file is scanned as it is indexed, and a provider is nearly
 * always asked about a file in that state, so parsing it again per hover,
 * completion and definition was repeating work already done. A file the index
 * does not hold, or a document edited since it was indexed, still parses
 * directly: the source is compared, not assumed.
 */
export function scanOf(session: ProjectSession, path: string, source: string, twig: boolean): FrontendScan {
  const indexed = session.frontendSources.index.get(path);
  return indexed?.sourceRetained && indexed.source === source ? indexed.scan : scanFrontend(source, twig);
}

/** The `fetch(this.xValue)` sites for this text, reusing the indexed parse. */
export function fetchValuesOf(session: ProjectSession, path: string, source: string,
  scan: FrontendScan): readonly { name: string; range: OffsetRange }[] {
  const indexed = session.frontendSources.index.get(path);
  return indexed?.sourceRetained && indexed.source === source ? indexed.fetchValues : fetchValueReferences(source, scan.scripts);
}

/** The parsed Stimulus controller source for this text, reusing the indexed parse when current. */
export function stimulusSourceOf(session: ProjectSession, path: string, source: string): StimulusSource {
  const cached = session.frontendSources.index.get(path);
  return cached?.sourceRetained && cached.source === source && cached.stimulus ? cached.stimulus : stimulusSource(source);
}

export function isStylesheet(projectPath: string): boolean {
  return projectPath.toLowerCase().endsWith('.css');
}

/**
 * The file a specifier written in one file resolves to.
 *
 * A relative specifier names a file directly. A bare one is resolved by the
 * mechanism belonging to the file it was written in: `importmap.php` declares
 * the browser's bare module specifiers, while a stylesheet's bare reference is
 * a logical asset path, which is how a bundled font or icon set is written.
 *
 * Reaching for the other one invents a resolution the browser would not make.
 * Written out separately, the loading chain came to draw an edge for a bare
 * script import that the import diagnostics were reporting as unresolvable at
 * the same moment, and the stylesheet list could not follow a bare `@import`
 * at all.
 */
export function resolveSpecifier(sessions: SessionManager, session: ProjectSession, from: string, specifier: string): string | undefined {
  return resolveRelativeImport(from, specifier) ?? (isStylesheet(from)
    ? session.assets.map.lookup(specifier)?.projectPath
    : session.assets.importMap.find((entry) => entry.specifier === specifier)?.projectPath
      ?? generatedAliasPath(sessions, session, specifier));
}

/**
 * The file in which the project names the service that reads `importmap.php`,
 * if it does anywhere.
 *
 * The file is the whole import map only while Symfony's own reader reads it.
 * A project that replaces or decorates the reader can generate entries it
 * never writes down, and then what the file lacks says nothing about what the
 * browser is given. Configuration is one place a service is replaced, found
 * when the assets are discovered; the other is PHP, tracked incrementally as
 * each PHP file is indexed.
 */
export function importMapReaderSource(sessions: SessionManager, session: ProjectSession): string | undefined {
  return session.assets.importMapReader ?? frontendIndex(sessions, session).importMapReaderPath();
}

/**
 * The file a `#` alias names in a project that generates its import map.
 *
 * Such a project gives every file it authors an alias, written to no file, so
 * one script imports another as `#app/analytics/modal.js` and the chain from
 * an entrypoint to everything it loads runs through names that cannot be read
 * anywhere. What generates them is the project's own PHP and cannot be run,
 * but the shape is the one an alias has to have: a prefix, then the asset's
 * logical path. So an alias whose remainder is a mapped asset's logical path
 * is taken to name that asset.
 *
 * Only a `#` specifier, which no package can be called, and only where the
 * project names the reader. Anywhere else a specifier in no `importmap.php`
 * entry is one the browser cannot resolve, and following it would draw an
 * edge the import diagnostics are reporting as broken.
 */
export function generatedAliasPath(sessions: SessionManager, session: ProjectSession, specifier: string): string | undefined {
  const slash = specifier.indexOf('/');
  if (!specifier.startsWith('#') || slash === -1 || importMapReaderSource(sessions, session) === undefined) { return undefined; }
  return session.assets.map.lookup(specifier.slice(slash + 1))?.projectPath;
}

/**
 * The scoped copy of the index, kept until something can change it.
 *
 * Deciding ownership means building a URI and resolving the session for every
 * file, and callers ask for this several times to answer one hover, so
 * rebuilding it per call was pure repetition. The three things that can change
 * the answer are the files themselves, which workspace folders exist, and
 * whether the extension is switched on at all.
 */
const scoped = new WeakMap<ProjectSession, { version: number; layout: number; enabled: boolean; index: FrontendIndex }>();

/** Queries are scoped as well as documents: parent projects must never borrow
 * registrations or consumer bindings from a nested workspace's sources. */
export function frontendIndex(sessions: SessionManager, session: ProjectSession): FrontendIndex {
  const source = session.frontendSources.index;
  const enabled = isEnabled();
  // In a single-project workspace every file in this session's index belongs
  // to it, so returning the index directly avoids copying thousands of entries
  // and wiping its internal per-language memos on every edit.
  if (enabled) {
    const all = sessions.all();
    if (all.length === 1 && all[0] === session) { return source; }
  }
  const found = scoped.get(session);
  if (found !== undefined && found.version === source.version &&
    found.layout === sessions.layoutVersion && found.enabled === enabled) {
    return found.index;
  }
  const index = source.filtered((path) => sessions.owns(session, path));
  scoped.set(session, { version: source.version, layout: sessions.layoutVersion, enabled, index });
  return index;
}

/**
 * Which templates bind each Stimulus controller, built once per index.
 *
 * The reverse of the walk that lists a page's scripts, and the direction
 * neither file states: a controller is named in the markup, never the other
 * way round, so a controller file alone cannot say where it is mounted.
 *
 * Keyed by controller name rather than path, because that is the only name the
 * markup uses, and derived in one pass because asking per controller would
 * read every template once per controller.
 */
const bindings = new WeakMap<FrontendIndex,
  { version: number; controllers: readonly StimulusController[]; byController: ReadonlyMap<string, readonly string[]> }>();

export function templatesBinding(sessions: SessionManager, session: ProjectSession, name: string): readonly string[] {
  // Keyed on the index plus its Twig revision so PHP or JS edits do not
  // rebuild template bindings, and checked against the controller list by
  // identity because rediscovery replaces it wholesale.
  const index = frontendIndex(sessions, session);
  const found = bindings.get(index);
  if (found !== undefined && found.version === index.twigVersion && found.controllers === session.frontend.controllers) {
    return found.byController.get(name) ?? [];
  }
  const byController = new Map<string, string[]>();
  for (const file of index.all()) {
    if (!file.projectPath.endsWith('.twig')) { continue; }
    for (const ref of file.scan.references) {
      const controller = controllerForReference(ref, session.frontend.controllers);
      if (controller === undefined) { continue; }
      const paths = byController.get(controller.name);
      if (paths === undefined) { byController.set(controller.name, [file.projectPath]); }
      else if (!paths.includes(file.projectPath)) { paths.push(file.projectPath); }
    }
  }
  for (const paths of byController.values()) { paths.sort((left, right) => left.localeCompare(right)); }
  bindings.set(index, { version: index.twigVersion, controllers: session.frontend.controllers, byController });
  return byController.get(name) ?? [];
}

/**
 * The controller and member a binding names.
 *
 * A value or class attribute names its controller only as a prefix of its own
 * name, `data-user-card-url-value`, so the member is what is left after the
 * prefix and is written in HTML's dashed form. Everything else carries its
 * controller separately and its member verbatim.
 */
export function stimulusMemberName(reference: FrontendReference, controllers: readonly StimulusController[]):
{ controllerName: string | undefined; name: string; range: OffsetRange; html: boolean } {
  const plain = { controllerName: reference.controller, name: reference.name, range: reference.range, html: false };
  if (reference.kind !== 'value' && reference.kind !== 'class' || reference.controller !== undefined) { return plain; }
  const host = controllers.filter((controller) => reference.name.startsWith(`${controller.name}-`))
    .sort((left, right) => right.name.length - left.name.length)[0];
  return host === undefined ? plain : { controllerName: host.name, name: reference.name.slice(host.name.length + 1),
    range: { start: reference.range.start + host.name.length + 1, end: reference.range.end }, html: true };
}

/** The controllers this session owns, in the order their names read. */
export function stimulusControllers(sessions: SessionManager, session: ProjectSession): readonly StimulusController[] {
  return session.frontend.controllers.filter((controller) => sessions.owns(session, controller.projectPath))
    .slice().sort((left, right) => left.name.localeCompare(right.name));
}

export function routeAction(sessions: SessionManager, session: ProjectSession, route: SymfonyRoute):
  { projectPath: string; action: EndpointAction } | undefined {
  return actionIn(frontendIndex(sessions, session), route);
}

/** The same answer for a caller that already holds the scoped index, so a loop
 * over routes resolves it once rather than once per route. */
function actionIn(index: FrontendIndex, route: SymfonyRoute):
  { projectPath: string; action: EndpointAction } | undefined {
  const [className, methodName = '__invoke'] = route.controller.split('::');
  if (className === undefined) { return undefined; }
  // Ambiguity stays unresolved: two classes of the same name cannot be told
  // apart from the route alone.
  const matches = index.actionsFor(className, methodName);
  return matches.length === 1 ? matches[0] : undefined;
}

export function routeConsumers(sessions: SessionManager, session: ProjectSession, route: SymfonyRoute): readonly EndpointUse[] {
  return frontendIndex(sessions, session).consumers(route, session.frontend.routes, session.frontend.controllers);
}

/** The files that fetch a route, which is what makes a route that renders
 * HTML an endpoint all the same. */
export function routeRequesters(sessions: SessionManager, session: ProjectSession, route: SymfonyRoute): readonly EndpointUse[] {
  return frontendIndex(sessions, session).requesters(route, session.frontend.routes, session.frontend.controllers);
}

/**
 * The routes that are endpoints rather than pages.
 *
 * JSON, by format or by what the action returns. A route JavaScript fetches
 * is not an endpoint on that account: a fragment rendered from a template is
 * a template route that happens to be loaded by script, and listing it here
 * put a leaf icon under a section that promised JSON. The one exception is a
 * fetched route whose action renders nothing, which has no other home.
 */
interface RouteClassificationCache {
  readonly phpVersion: number;
  readonly frontendVersion: number;
  readonly routes: readonly SymfonyRoute[];
  readonly controllers: readonly StimulusController[];
  api?: readonly SymfonyRoute[];
  templates?: readonly SymfonyRoute[];
}
const routeClassification = new WeakMap<FrontendIndex, RouteClassificationCache>();

function routeCache(index: FrontendIndex, routes: readonly SymfonyRoute[], controllers: readonly StimulusController[]): RouteClassificationCache {
  const existing = routeClassification.get(index);
  if (
    existing !== undefined &&
    existing.phpVersion === index.phpVersion &&
    existing.frontendVersion === index.frontendVersion &&
    existing.routes === routes &&
    existing.controllers === controllers
  ) {
    return existing;
  }
  const fresh: RouteClassificationCache = { phpVersion: index.phpVersion, frontendVersion: index.frontendVersion, routes, controllers };
  routeClassification.set(index, fresh);
  return fresh;
}

export function apiRoutes(sessions: SessionManager, session: ProjectSession): readonly SymfonyRoute[] {
  const index = frontendIndex(sessions, session);
  const { routes, controllers } = session.frontend;
  const cached = routeCache(index, routes, controllers);
  if (cached.api === undefined) {
    cached.api = routes.filter((route) => {
      const action = actionIn(index, route)?.action;
      if (route.format === 'json' || action?.json) { return true; }
      if (action?.templates.length) { return false; }
      return index.isRequested(route, routes, controllers) ||
        index.consumers(route, routes, controllers).some((use) => use.via);
    }).sort(compareRoutePaths);
  }
  return cached.api;
}

export function templateRoutes(sessions: SessionManager, session: ProjectSession): readonly SymfonyRoute[] {
  const index = frontendIndex(sessions, session);
  const { routes, controllers } = session.frontend;
  const cached = routeCache(index, routes, controllers);
  if (cached.templates === undefined) {
    cached.templates = routes.filter((route) => {
      const action = actionIn(index, route)?.action;
      return action && action.templates.length > 0 && !action.json && route.format !== 'json';
    }).sort(compareRoutePaths);
  }
  return cached.templates;
}

export function compareRoutePaths(left: SymfonyRoute, right: SymfonyRoute): number {
  return left.path.localeCompare(right.path);
}

/**
 * The file an asset() or importmap() reference loads, or nothing when it names none.
 *
 * An entrypoint is an importmap entry, and in a project that generates its
 * import map it can be one of the generated aliases: giving every authored
 * file an entry is what lets a page name its own script as an entrypoint.
 */
export function referencedAssetPath(sessions: SessionManager, session: ProjectSession,
  ref: { readonly kind: string; readonly name: string }): string | undefined {
  if (ref.kind === 'asset') { return session.assets.map.lookup(ref.name)?.projectPath; }
  if (ref.kind === 'entrypoint') {
    return session.assets.importMap.find((entry) => entry.specifier === ref.name)?.projectPath
      ?? generatedAliasPath(sessions, session, ref.name);
  }
  return undefined;
}

export interface ControllerDependency {
  readonly projectPath: string;
  readonly declaration: PhpTypeDeclaration;
  readonly uses: readonly PhpDependency[];
}

/** Both ends must belong to this session. Interfaces link to the declaration,
 * not a guessed autowired implementation; duplicate declarations stay unresolved. */
export function controllerDependencies(sessions: SessionManager, session: ProjectSession,
  controller: { projectPath: string; className: string }): readonly ControllerDependency[] {
  const index = frontendIndex(sessions, session);
  const declarations = index.get(controller.projectPath)?.types.filter((type) => type.name === controller.className) ?? [];
  if (declarations.length !== 1) { return []; }
  const uses = declarations[0]!.dependencies.filter((dep) => dep.typeName.toLowerCase() !== controller.className.toLowerCase());
  const names = [...new Set(uses.map((use) => use.typeName.toLowerCase()))];
  return names.flatMap((key) => {
    // More than one declaration leaves the name ambiguous, and none means the
    // type is outside this project.
    const paths = index.classPaths(key);
    const declaration = paths.length === 1
      ? index.get(paths[0]!)?.types.find((type) => type.name.toLowerCase() === key) : undefined;
    return declaration === undefined ? [] : [{ projectPath: paths[0]!, declaration,
      uses: uses.filter((use) => use.typeName.toLowerCase() === key) }];
  })
    .sort((a, b) => a.declaration.name.split('\\').at(-1)!.localeCompare(b.declaration.name.split('\\').at(-1)!) ||
      a.declaration.name.localeCompare(b.declaration.name));
}
