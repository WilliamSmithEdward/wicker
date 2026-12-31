import { scanTemplateReferences, type OffsetRange, type TemplateReference } from '../php/templateReferences.js';
import { phpTypeDeclarations, type PhpTypeDeclaration } from '../php/dependencies.js';
import { scanComponentDetails, type ComponentPropUsage, type ComponentSlotUsage, type ComponentUsage } from '../twig/componentReferences.js';
import { scanTwigTemplateReferences, type TwigTemplateReference } from '../twig/twigReferences.js';
import { contentFingerprint } from '../util/fingerprint.js';
import { normalizeProjectPath } from '../util/paths.js';
import { detachOptionalString, detachString } from '../util/strings.js';
import { javascriptTokens } from './javascript.js';
import { scanFrontend, scanPhpStimulusAttributes, stimulusHtmlName, type FrontendReference, type FrontendScan } from './references.js';
import { endpointActions, literalUrlPath, type EndpointAction, type ResponseField, type SymfonyRoute } from './routes.js';
import { stimulusSource, type StimulusController, type StimulusSource } from './stimulus.js';

export interface FrontendFile {
  readonly projectPath: string;
  /** Raw source text, or `''` when `sourceRetained` is false (non-LiveComponent PHP). */
  readonly source: string;
  readonly sourceRetained: boolean;
  /** Deterministic content fingerprint kept for PHP files whose text is discarded. */
  readonly sourceFingerprint?: string;
  readonly scan: FrontendScan;
  readonly actions: readonly EndpointAction[];
  readonly types: readonly PhpTypeDeclaration[];
  readonly renderReferences: readonly TemplateReference[];
  readonly templateReferences: readonly TwigTemplateReference[];
  readonly componentUsages: readonly ComponentUsage[];
  readonly componentSlots: readonly ComponentSlotUsage[];
  /** `fetch(this.xValue)` sites, parsed once here rather than per query. */
  readonly fetchValues: readonly { name: string; range: OffsetRange }[];
  readonly stimulus?: StimulusSource;
}
export interface EndpointUse { readonly projectPath: string; readonly range: OffsetRange; readonly via?: string }

/** A file that names a template, and the tag it named it with. */
export interface IncomingReference {
  readonly projectPath: string;
  readonly kind: TwigTemplateReference['kind'];
}
/** An exact call site naming a template (`extends`, `include`, `embed`, etc.). */
export interface IncomingUse {
  readonly projectPath: string;
  readonly kind: TwigTemplateReference['kind'];
  readonly range: OffsetRange;
}
/** An opening component invocation (`<twig:Name>`, `component('Name')`, `{% component 'Name' %}`). */
export interface ComponentUse {
  readonly projectPath: string;
  readonly range: OffsetRange;
  readonly props: readonly ComponentPropUsage[];
}
/** A slot override (`<twig:block name="...">` or `{% component %} {% block %}`) targeting a component. */
export interface ComponentSlotUse {
  readonly projectPath: string;
  readonly component: string;
  readonly name: string;
  readonly range: OffsetRange;
}
type IncomingMap = ReadonlyMap<string, readonly IncomingReference[]>;
type IncomingUsesMap = ReadonlyMap<string, readonly IncomingUse[]>;

/** Route lookups that depend only on the route list. */
interface RouteLookups {
  readonly routes: readonly SymfonyRoute[];
  readonly byName: ReadonlyMap<string, SymfonyRoute>;
  /** Literal paths only. A path several routes claim maps to null, which is
   * the ambiguity `routeForUrl` refuses to resolve. */
  readonly byPath: ReadonlyMap<string, SymfonyRoute | null>;
}

/** Everything derived from the files crossed with the routes and controllers. */
interface GraphLookups {
  readonly routes: readonly SymfonyRoute[];
  readonly controllers: readonly StimulusController[];
  readonly revision: number;
  readonly controllerNames: ReadonlyMap<string, readonly string[]>;
  /** Controller name, then value name, to the routes bound there. A binding
   * written without a controller is filed under the empty name. */
  readonly boundRoutes: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
  readonly consumers: ReadonlyMap<string, readonly EndpointUse[]>;
  /** Routes some file actually asks for, as opposed to merely links to. */
  readonly requested: ReadonlySet<string>;
  /** Who asks for each route: a fetch written out, or a Stimulus value a
   * controller fetches. The reason a route that renders HTML is still an
   * endpoint, and the reason a row can say so. */
  readonly requesters: ReadonlyMap<string, readonly EndpointUse[]>;
}

export class FrontendIndex {
  private readonly files = new Map<string, FrontendFile>();
  private readonly importMapReaders = new Set<string>();
  private sourceSize = 0;
  /** Bumped whenever the file set changes, so a memo can tell it is stale. */
  private revision = 0;
  /** Bumped only when a `.php` file changes, keeping PHP memos valid across Twig/JS edits. */
  private phpRevision = 0;
  /** Bumped only when a `.twig` file changes, keeping template graph memos valid across PHP/JS edits. */
  private twigRevision = 0;
  /** Bumped when a `.twig`, `.js`, or `.ts` file changes (everything that contributes frontend scan data). */
  private frontendRevision = 0;
  /** What the file set is on now. A caller holding a derived copy compares
   * this to know whether the copy still describes the index. */
  get version(): number { return this.revision; }
  get phpVersion(): number { return this.phpRevision; }
  get twigVersion(): number { return this.twigRevision; }
  get frontendVersion(): number { return this.frontendRevision; }
  private routeMemo?: RouteLookups;
  private graphMemo?: GraphLookups;
  private actionMemo?: { revision: number; byMethod: ReadonlyMap<string, readonly FileAction[]> };
  private incomingMemo?: { revision: number; byExtends: IncomingMap; byInclude: IncomingMap; usesByName: IncomingUsesMap };
  private componentMemo?: {
    revision: number;
    usesByComponent: ReadonlyMap<string, readonly ComponentUse[]>;
    slotsByComponent: ReadonlyMap<string, readonly ComponentSlotUse[]>;
  };
  private typeMemo?: { revision: number; byName: ReadonlyMap<string, readonly string[]> };

  /** Returns true when the indexed content changed; unchanged text is a no-op. */
  update(projectPath: string, source: string): boolean {
    const path = normalizeProjectPath(projectPath);
    if (path === undefined) {
      return false;
    }
    const isPhp = path.endsWith('.php');
    // Ordinary PHP files are fully summarized into actions, types, render
    // sites and Stimulus attributes during update, so discarding their raw text
    // keeps large Symfony/PrestaShop/Shopware codebases from exhausting the
    // retained text budget. LiveComponent classes keep their text for on-demand
    // prop/action reads.
    const retainSource = !isPhp || source.includes('AsLiveComponent') || source.includes('LiveProp') || source.includes('LiveAction');
    const fp = isPhp ? contentFingerprint(source) : undefined;
    const existing = this.files.get(path);
    if (existing !== undefined && (existing.sourceRetained ? existing.source === source : existing.sourceFingerprint === fp)) {
      return false;
    }
    const held = existing?.sourceRetained ? existing.source.length : 0;
    const retainedSource = retainSource ? source : '';
    // Bound what the index retains. The parsed structures come to several
    // times the text they came from, so the text is what is worth measuring,
    // and a project this large is past the point where holding all of it in
    // the editor's process is the right thing to do.
    if (retainedSource.length > 0 && this.sourceSize - held + retainedSource.length > MAX_RETAINED_BYTES) {
      return this.remove(path);
    }
    const isTwig = path.endsWith('.twig');
    const isScript = /\.[jt]s$/.test(path);
    const rawScan: FrontendScan = isTwig || isScript
      ? scanFrontend(source, isTwig)
      : { references: isPhp ? scanPhpStimulusAttributes(source) : [], requests: [], bindings: [], scripts: [], routeCalls: [] };
    const rawRenderReferences = isPhp ? scanTemplateReferences(source).references : [];
    const rawActions = isPhp ? endpointActions(source, rawRenderReferences) : [];
    const rawTypes = isPhp ? phpTypeDeclarations(source) : [];
    // Detach extracted strings when raw PHP source is discarded so V8
    // SlicedStrings cannot keep tens of megabytes of discarded PHP alive.
    const scan = retainSource ? rawScan : detachScan(rawScan);
    const renderReferences = retainSource ? rawRenderReferences : rawRenderReferences.map(detachTemplateReference);
    const actions = retainSource ? rawActions : rawActions.map(detachEndpointAction);
    const types = retainSource ? rawTypes : rawTypes.map(detachTypeDeclaration);
    const hadFrontend = existing !== undefined && hasFrontendData(existing.scan);
    const componentDetails = isTwig ? scanComponentDetails(source) : { usages: [], slots: [] };
    this.files.set(path, {
      projectPath: path,
      source: retainedSource,
      sourceRetained: retainSource,
      ...(fp === undefined ? {} : { sourceFingerprint: fp }),
      scan,
      actions,
      types,
      renderReferences,
      templateReferences: isTwig ? scanTwigTemplateReferences(source) : [],
      componentUsages: componentDetails.usages,
      componentSlots: componentDetails.slots,
      fetchValues: fetchValueReferences(source, scan.scripts),
      ...(isScript ? { stimulus: stimulusSource(source) } : {}),
    });
    if (isPhp && source.includes(IMPORTMAP_READER_SERVICE)) {
      this.importMapReaders.add(path);
    } else {
      this.importMapReaders.delete(path);
    }
    this.sourceSize += retainedSource.length - held;
    this.bumpRevision(path, hadFrontend || hasFrontendData(scan));
    return true;
  }

  /** Returns true when an indexed file was removed. */
  remove(projectPath: string): boolean {
    const path = normalizeProjectPath(projectPath);
    if (path === undefined) { return false; }
    const found = this.files.get(path);
    if (found === undefined) { return false; }
    this.sourceSize -= found.sourceRetained ? found.source.length : 0;
    this.files.delete(path);
    this.importMapReaders.delete(path);
    this.bumpRevision(path, hasFrontendData(found.scan));
    return true;
  }

  /** The first indexed PHP file mentioning the AssetMapper importmap reader service, if any. */
  importMapReaderPath(): string | undefined {
    for (const path of this.importMapReaders) { return path; }
    return undefined;
  }

  private bumpRevision(projectPath: string, touchedFrontend = false): void {
    this.revision++;
    if (projectPath.endsWith('.php')) {
      this.phpRevision++;
      if (touchedFrontend) { this.frontendRevision++; }
    } else if (projectPath.endsWith('.twig')) {
      this.twigRevision++;
      this.frontendRevision++;
    } else if (/\.[jt]s$/.test(projectPath)) {
      this.frontendRevision++;
    }
  }
  sourcePaths(): string[] { return [...this.files.keys()]; }
  all(): readonly FrontendFile[] { return [...this.files.values()]; }
  get(projectPath: string): FrontendFile | undefined {
    const path = normalizeProjectPath(projectPath);
    return path === undefined ? undefined : this.files.get(path);
  }
  filtered(owns: (path: string) => boolean): FrontendIndex {
    const result = new FrontendIndex();
    for (const [path, file] of this.files) {
      if (!owns(path)) { continue; }
      result.files.set(path, file);
      if (this.importMapReaders.has(path)) { result.importMapReaders.add(path); }
      result.sourceSize += file.sourceRetained ? file.source.length : 0;
    }
    // The copy is built by filling the map directly, so nothing has bumped its
    // revision and it would otherwise report version 0 for the life of the
    // project. A caller keying a cache on the version would then never see the
    // index change underneath it.
    result.revision = this.revision;
    result.phpRevision = this.phpRevision;
    result.twigRevision = this.twigRevision;
    result.frontendRevision = this.frontendRevision;
    return result;
  }

  /**
   * Controller actions by class and method.
   *
   * A route names its controller as `Class::method`, and every caller used to
   * find it by scanning every file's actions. There are as many such lookups
   * as there are routes, so the scan is done once and answered from a map.
   */
  actionsFor(className: string, methodName: string): readonly FileAction[] {
    if (this.actionMemo?.revision !== this.phpRevision) {
      const byMethod = new Map<string, FileAction[]>();
      for (const file of this.files.values()) {
        for (const action of file.actions) {
          const key = `${action.className.toLowerCase()}::${action.methodName.toLowerCase()}`;
          const found = byMethod.get(key);
          if (found) { found.push({ projectPath: file.projectPath, action }); }
          else { byMethod.set(key, [{ projectPath: file.projectPath, action }]); }
        }
      }
      this.actionMemo = { revision: this.phpRevision, byMethod };
    }
    return this.actionMemo.byMethod.get(`${className.toLowerCase()}::${methodName.toLowerCase()}`) ?? [];
  }

  /**
   * The templates that extend one, by the name they extend it under.
   *
   * The direction that is not in the file. A template says what it extends on
   * its first line, and that name already navigates; what a layout cannot say
   * is which pages are built on it, which is exactly what someone about to
   * change a block needs to know.
   *
   * Only `extends`, because that is what carries blocks. An include composes a
   * page without inheriting anything from it.
   */
  extendedBy(templateName: string): readonly string[] {
    return this.incoming().byExtends.get(templateName)?.map((entry) => entry.projectPath) ?? [];
  }

  /**
   * The templates that pull one in without inheriting from it.
   *
   * The same unstated direction as `extendedBy`, for the files that are never
   * extended: a partial, or a file of macros. Each carries the verb it was
   * referenced with, because "includes this" and "imports macros from this"
   * are answers to different questions and the reader can tell them apart
   * only by being told which one they are looking at.
   */
  includedBy(templateName: string): readonly IncomingReference[] {
    return this.incoming().byInclude.get(templateName) ?? [];
  }

  /** Every exact incoming Twig reference site (`extends`, `include`, `embed`, etc.) naming `templateName`. */
  incomingUses(templateName: string): readonly IncomingUse[] {
    return this.incoming().usesByName.get(templateName) ?? [];
  }

  /** Every opening `<twig:Name>`, `component('Name')`, or `{% component 'Name' %}` usage across indexed Twig files. */
  componentUsedBy(componentName: string): readonly ComponentUse[] {
    return this.componentGraph().usesByComponent.get(componentName) ?? [];
  }

  /** Every `<twig:block name="...">` or `{% component %} {% block %}` slot override targeting `componentName`. */
  componentSlotsFor(componentName: string, blockName?: string): readonly ComponentSlotUse[] {
    const all = this.componentGraph().slotsByComponent.get(componentName) ?? [];
    return blockName === undefined ? all : all.filter((slot) => slot.name === blockName);
  }

  /**
   * The files declaring a class, by its fully qualified name.
   *
   * Several callers hold a class name from somewhere outside PHP - a route's
   * controller, a component registration - and need the file it lives in.
   * Asking by scanning every file's declarations costs one full pass each
   * time, and the answer does not depend on which name was asked about.
   *
   * More than one path means the name is ambiguous, which callers refuse to
   * resolve rather than picking one.
   */
  classPaths(className: string): readonly string[] {
    if (this.typeMemo?.revision !== this.phpRevision) {
      const byName = new Map<string, string[]>();
      for (const file of this.files.values()) {
        for (const declaration of file.types) {
          const key = declaration.name.toLowerCase();
          const found = byName.get(key);
          if (found) { if (!found.includes(file.projectPath)) { found.push(file.projectPath); } }
          else { byName.set(key, [file.projectPath]); }
        }
      }
      this.typeMemo = { revision: this.phpRevision, byName };
    }
    return this.typeMemo.byName.get(className.toLowerCase()) ?? [];
  }

  /** Both directions and exact ranges in one walk, since every question reads every Twig file. */
  private incoming(): { byExtends: IncomingMap; byInclude: IncomingMap; usesByName: IncomingUsesMap } {
    if (this.incomingMemo?.revision !== this.twigRevision) {
      const byExtends = new Map<string, IncomingReference[]>();
      const byInclude = new Map<string, IncomingReference[]>();
      const usesByName = new Map<string, IncomingUse[]>();
      for (const file of this.files.values()) {
        for (const reference of file.templateReferences) {
          if (reference.isCandidateList) { continue; }
          const into = reference.kind === 'extends' ? byExtends : byInclude;
          const found = into.get(reference.templateName);
          if (found === undefined) {
            into.set(reference.templateName, [{ projectPath: file.projectPath, kind: reference.kind }]);
          } else if (!found.some((entry) => entry.projectPath === file.projectPath && entry.kind === reference.kind)) {
            found.push({ projectPath: file.projectPath, kind: reference.kind });
          }
          const uses = usesByName.get(reference.templateName);
          const useEntry: IncomingUse = { projectPath: file.projectPath, kind: reference.kind, range: reference.nameRange };
          if (uses === undefined) { usesByName.set(reference.templateName, [useEntry]); }
          else { uses.push(useEntry); }
        }
      }
      for (const map of [byExtends, byInclude]) {
        for (const entries of map.values()) {
          entries.sort((left, right) => left.projectPath.localeCompare(right.projectPath) ||
            left.kind.localeCompare(right.kind));
        }
      }
      for (const entries of usesByName.values()) {
        entries.sort((left, right) => left.projectPath.localeCompare(right.projectPath) ||
          left.range.start - right.range.start);
      }
      this.incomingMemo = { revision: this.twigRevision, byExtends, byInclude, usesByName };
    }
    return this.incomingMemo;
  }

  private componentGraph(): {
    usesByComponent: ReadonlyMap<string, readonly ComponentUse[]>;
    slotsByComponent: ReadonlyMap<string, readonly ComponentSlotUse[]>;
  } {
    if (this.componentMemo?.revision !== this.twigRevision) {
      const usesByComponent = new Map<string, ComponentUse[]>();
      const slotsByComponent = new Map<string, ComponentSlotUse[]>();
      for (const file of this.files.values()) {
        for (const usage of file.componentUsages) {
          if (usage.closing) { continue; }
          const entry: ComponentUse = {
            projectPath: file.projectPath,
            range: usage.range,
            props: usage.props ?? [],
          };
          const list = usesByComponent.get(usage.name);
          if (list === undefined) { usesByComponent.set(usage.name, [entry]); }
          else { list.push(entry); }
        }
        for (const slot of file.componentSlots) {
          const entry: ComponentSlotUse = {
            projectPath: file.projectPath,
            component: slot.component,
            name: slot.name,
            range: slot.range,
          };
          const list = slotsByComponent.get(slot.component);
          if (list === undefined) { slotsByComponent.set(slot.component, [entry]); }
          else { list.push(entry); }
        }
      }
      for (const list of usesByComponent.values()) {
        list.sort((a, b) => a.projectPath.localeCompare(b.projectPath) || a.range.start - b.range.start);
      }
      for (const list of slotsByComponent.values()) {
        list.sort((a, b) => a.projectPath.localeCompare(b.projectPath) || a.range.start - b.range.start);
      }
      this.componentMemo = { revision: this.twigRevision, usesByComponent, slotsByComponent };
    }
    return this.componentMemo;
  }

  /**
   * Every file that reaches a route, keyed by route name.
   *
   * Built in one pass over the index and reused for every route, because the
   * per-file work does not depend on which route is being asked about. Asking
   * per route meant walking the whole index once per route, and the Stimulus
   * half walked it again inside that, which put the cost at routes times files
   * squared.
   */
  consumers(route: SymfonyRoute, routes: readonly SymfonyRoute[], controllers: readonly StimulusController[]): readonly EndpointUse[] {
    return this.graph(routes, controllers).consumers.get(route.name) ?? [];
  }

  /** Whether any indexed file issues a request for this route, rather than
   * linking to it. Answered from the same single pass as the consumers. */
  isRequested(route: SymfonyRoute, routes: readonly SymfonyRoute[], controllers: readonly StimulusController[]): boolean {
    return this.graph(routes, controllers).requested.has(route.name);
  }

  /** The files that ask for this route: a fetch written out, or a Stimulus
   * value a controller fetches (`via` says which). */
  requesters(route: SymfonyRoute, routes: readonly SymfonyRoute[], controllers: readonly StimulusController[]): readonly EndpointUse[] {
    return this.graph(routes, controllers).requesters.get(route.name) ?? [];
  }
  resolve(ref: FrontendReference, routes: readonly SymfonyRoute[]): SymfonyRoute | undefined {
    return resolveWith(this.routeLookups(routes), ref);
  }
  routesForValue(projectPath: string, property: string, routes: readonly SymfonyRoute[], controllers: readonly StimulusController[]): readonly SymfonyRoute[] {
    const graph = this.graph(routes, controllers);
    const byName = this.routeLookups(routes).byName;
    const result = new Map<string, SymfonyRoute>();
    const dashed = stimulusHtmlName(property).replaceAll('_', '-');
    for (const name of graph.controllerNames.get(projectPath) ?? []) {
      const bound = [
        graph.boundRoutes.get(name)?.get(property),
        graph.boundRoutes.get(name)?.get(dashed),
        graph.boundRoutes.get('')?.get(`${name}-${dashed}`),
      ];
      for (const routeName of bound.flatMap((names) => [...names ?? []])) {
        const found = byName.get(routeName);
        if (found) { result.set(found.name, found); }
      }
    }
    return [...result.values()];
  }

  private routeLookups(routes: readonly SymfonyRoute[]): RouteLookups {
    if (this.routeMemo?.routes === routes) { return this.routeMemo; }
    const byName = new Map<string, SymfonyRoute>();
    const byPath = new Map<string, SymfonyRoute | null>();
    for (const route of routes) {
      // First wins, matching the find() this replaces.
      if (!byName.has(route.name)) { byName.set(route.name, route); }
      if (/[{}]/.test(route.path)) { continue; }
      byPath.set(route.path, byPath.has(route.path) ? null : route);
    }
    this.routeMemo = { routes, byName, byPath };
    return this.routeMemo;
  }

  private graph(routes: readonly SymfonyRoute[], controllers: readonly StimulusController[]): GraphLookups {
    const memo = this.graphMemo;
    if (memo?.routes === routes && memo.controllers === controllers && memo.revision === this.frontendRevision) {
      return memo;
    }
    const lookups = this.routeLookups(routes);

    const controllerNames = new Map<string, string[]>();
    for (const controller of controllers) {
      const found = controllerNames.get(controller.projectPath);
      if (found) { found.push(controller.name); }
      else { controllerNames.set(controller.projectPath, [controller.name]); }
    }

    // A binding written on an element carries its controller; one written
    // without it is keyed by value alone, under an empty controller.
    const boundRoutes = new Map<string, Map<string, Set<string>>>();
    for (const file of this.files.values()) {
      for (const binding of file.scan.bindings) {
        const route = resolveWith(lookups, binding.endpoint);
        if (!route) { continue; }
        let byValue = boundRoutes.get(binding.controller);
        if (!byValue) { byValue = new Map(); boundRoutes.set(binding.controller, byValue); }
        for (const key of new Set([binding.value, stimulusHtmlName(binding.value).replaceAll('_', '-')])) {
          const found = byValue.get(key);
          if (found) { found.add(route.name); }
          else { byValue.set(key, new Set([route.name])); }
        }
      }
    }

    // Published before the consumer pass fills it, because that pass calls
    // routesForValue, which asks for this same graph. Everything it reads,
    // controllerNames and boundRoutes, is complete by now; only the consumer
    // map is still being written, and nothing in the pass reads it.
    const requested = new Set<string>();
    const requesters = new Map<string, EndpointUse[]>();
    const push = (into: Map<string, EndpointUse[]>, name: string, use: EndpointUse): void => {
      const found = into.get(name);
      if (found) { found.push(use); }
      else { into.set(name, [use]); }
    };
    for (const file of this.files.values()) {
      for (const request of file.scan.requests) {
        const route = resolveWith(lookups, request);
        if (route) {
          requested.add(route.name);
          push(requesters, route.name, { projectPath: file.projectPath, range: request.range });
        }
      }
    }

    const graph: GraphLookups = { routes, controllers, revision: this.frontendRevision, controllerNames, boundRoutes,
      consumers: new Map(), requested, requesters };
    this.graphMemo = graph;

    const consumers = graph.consumers as Map<string, EndpointUse[]>;
    for (const file of this.files.values()) {
      for (const ref of file.scan.references) {
        const route = resolveWith(lookups, ref);
        if (route) { push(consumers, route.name, { projectPath: file.projectPath, range: ref.range }); }
      }
      for (const value of file.fetchValues) {
        for (const route of this.routesForValue(file.projectPath, value.name, routes, controllers)) {
          const use: EndpointUse = { projectPath: file.projectPath, range: value.range, via: 'Stimulus value' };
          push(consumers, route.name, use);
          push(requesters, route.name, use);
        }
      }
    }
    return graph;
  }
}

/**
 * Source text the index will hold, in total.
 *
 * Matches the bound the template context index keeps, so the two cannot
 * disagree about how much of a project belongs in memory.
 */
const MAX_RETAINED_BYTES = 32 * 1024 * 1024;
const IMPORTMAP_READER_SERVICE = 'asset_mapper.importmap.config_reader';

export interface FileAction { readonly projectPath: string; readonly action: EndpointAction }

function resolveWith(lookups: RouteLookups, ref: FrontendReference): SymfonyRoute | undefined {
  if (ref.kind === 'route') { return lookups.byName.get(ref.name); }
  if (ref.kind !== 'url') { return undefined; }
  const path = literalUrlPath(ref.name);
  return path === undefined ? undefined : lookups.byPath.get(path) ?? undefined;
}

function hasFrontendData(scan: FrontendScan): boolean {
  return scan.references.length > 0 || scan.requests.length > 0 || scan.bindings.length > 0;
}

const FETCH_VALUE_CALL = /\bfetch\s*\(\s*this\.\w+Value\b/;

export function fetchValueReferences(source: string, scripts: readonly OffsetRange[]): readonly { name: string; range: OffsetRange }[] {
  if (scripts.length === 0 || !source.includes('fetch')) { return []; }
  return scripts.flatMap((script) => {
    const hit = source.indexOf('fetch', script.start);
    if (hit === -1 || hit >= script.end) { return []; }
    if (!FETCH_VALUE_CALL.test(source.slice(hit, script.end))) { return []; }
    const tokens = javascriptTokens(source, script.start, script.end);
    return tokens.flatMap((token, i) => token.text === 'fetch' && tokens[i + 1]?.text === '(' &&
      (!['.', '?.'].includes(tokens[i - 1]?.text ?? '') || ['window', 'globalThis'].includes(tokens[i - 2]?.text ?? '')) &&
      tokens[i + 2]?.text === 'this' && tokens[i + 3]?.text === '.' && tokens[i + 4]?.text.endsWith('Value') &&
      [')', ','].includes(tokens[i + 5]?.text ?? '')
      ? [{ name: tokens[i + 4]!.text.slice(0, -5), range: { start: tokens[i + 4]!.start, end: tokens[i + 4]!.end } }] : []);
  });
}

function detachReference(reference: FrontendReference): FrontendReference {
  const controller = detachOptionalString(reference.controller);
  const route = detachOptionalString(reference.route);
  const event = detachOptionalString(reference.event);
  const defaultEvent = detachOptionalString(reference.defaultEvent);
  return {
    kind: reference.kind,
    name: detachString(reference.name),
    range: { start: reference.range.start, end: reference.range.end },
    ...(controller === undefined ? {} : { controller }),
    ...(route === undefined ? {} : { route }),
    ...(reference.selector === undefined
      ? {}
      : {
          selector: {
            name: detachString(reference.selector.name),
            range: { start: reference.selector.range.start, end: reference.selector.range.end },
          },
        }),
    ...(event === undefined ? {} : { event }),
    ...(defaultEvent === undefined ? {} : { defaultEvent }),
  };
}

function detachScan(scan: FrontendScan): FrontendScan {
  return {
    references: scan.references.map(detachReference),
    requests: scan.requests.map(detachReference),
    bindings: scan.bindings.map((binding) => ({
      controller: detachString(binding.controller),
      value: detachString(binding.value),
      endpoint: detachReference(binding.endpoint),
    })),
    scripts: scan.scripts.map((range) => ({ start: range.start, end: range.end })),
    routeCalls: scan.routeCalls.map((call) => ({
      name: detachString(call.name),
      nameRange: { start: call.nameRange.start, end: call.nameRange.end },
      ...(call.arguments === undefined ? {} : { arguments: { start: call.arguments.start, end: call.arguments.end } }),
      ...(call.keys === undefined ? {} : { keys: call.keys.map(detachString) }),
      ...(call.firstArgEnd === undefined ? {} : { firstArgEnd: call.firstArgEnd }),
      ...(call.firstArgNamed ? { firstArgNamed: true } : {}),
    })),
  };
}

function detachTemplateReference(reference: TemplateReference): TemplateReference {
  const receiver = detachOptionalString(reference.receiver);
  const className = detachOptionalString(reference.className);
  const methodName = detachOptionalString(reference.methodName);
  const blockName = detachOptionalString(reference.blockName);
  return {
    kind: reference.kind,
    templateName: detachString(reference.templateName),
    range: { start: reference.range.start, end: reference.range.end },
    nameRange: { start: reference.nameRange.start, end: reference.nameRange.end },
    contextKeys: reference.contextKeys.map(detachString),
    contextIsDynamic: reference.contextIsDynamic,
    receiver,
    className,
    methodName,
    ...(blockName === undefined ? {} : { blockName }),
  };
}

function detachResponseField(field: ResponseField): ResponseField {
  return {
    name: detachString(field.name),
    range: { start: field.range.start, end: field.range.end },
    fields: field.fields.map(detachResponseField),
  };
}

function detachEndpointAction(action: EndpointAction): EndpointAction {
  return {
    className: detachString(action.className),
    methodName: detachString(action.methodName),
    range: { start: action.range.start, end: action.range.end },
    bodyRange: { start: action.bodyRange.start, end: action.bodyRange.end },
    json: action.json,
    fields: action.fields.map(detachResponseField),
    templates: action.templates.map(detachString),
  };
}

function detachTypeDeclaration(declaration: PhpTypeDeclaration): PhpTypeDeclaration {
  return {
    name: detachString(declaration.name),
    kind: declaration.kind,
    range: { start: declaration.range.start, end: declaration.range.end },
    dependencies: declaration.dependencies.map((dependency) => {
      const methodName = detachOptionalString(dependency.methodName);
      return {
        typeName: detachString(dependency.typeName),
        variable: detachString(dependency.variable),
        ...(methodName === undefined ? {} : { methodName }),
      };
    }),
  };
}
