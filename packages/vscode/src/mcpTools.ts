import * as vscode from 'vscode';
import {
  anonymousComponentProps,
  classToProjectPaths,
  componentClassSource,
  controllerForReference,
  liveComponentSource,
  normalizeProjectPath,
  outletUseRanges,
  parseTemplateName,
  resolveOutletReference,
  resolveRelativeImport,
  scanComponentReferences,
  scanTwigTemplateReferences,
  stimulusHtmlName,
  stimulusMemberUseRanges,
  twigBlocks,
} from '@wicker/core';

import { describeTimings } from './consoleTimings.js';
import { collectDiagnosticsForDocument, isCheckableDocument } from './diagnostics.js';
import {
  controllerDependencies,
  frontendIndex,
  generatedAliasPath,
  readSourceText,
  resolveSpecifier,
  routeAction,
  routeConsumers,
  stimulusControllers,
  stimulusMemberName,
  stimulusSourceOf,
  templatesBinding,
} from './frontendProject.js';
import { describeImportMap } from './importDiagnostics.js';
import { templateEntrypoints } from './loadingChain.js';
import { PAGE_GRAPH_URI, PROJECT_DASHBOARD_URI, pageGraphAppHtml, projectDashboardAppHtml } from './mcpApps.js';
import type {
  McpCompletionHandler,
  McpPromptDefinition,
  McpResourceDefinition,
  McpResourceTemplateDefinition,
  McpServerConfig,
  McpToolDefinition,
} from './mcpServer.js';
import { basename, inIgnoredDirectory } from './paths.js';
import { LineIndex } from './ranges.js';
import { templateControllers, templateScripts } from './relatedScripts.js';
import { templateStyles } from './relatedStyles.js';
import { isEnabled, type ProjectSession, type SessionManager } from './session.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const MAX_CHECK_FILES = 50;

const SERVER_INSTRUCTIONS = [
  'Wicker provides live Symfony, Twig, Stimulus, Twig/Live Components, and AssetMapper intelligence directly from the active VS Code workspace (including unsaved editor buffers and Symfony console discovery).',
  'Prefer Wicker tools over grepping for routes, Twig template inheritance/variables/blocks, Stimulus bindings, AssetMapper imports, and component props.',
  'After editing Twig, PHP controller, or Stimulus files, call wicker_diagnostics (optionally passing project-relative file paths via "files") to verify there are no missing templates, unknown Twig callables/blocks, missing route parameters, broken AssetMapper imports, or mismatched Stimulus members.',
].join(' ');

/**
 * Builds the full MCP server configuration (tools, resources, dynamic resource
 * templates, prompts, argument completions, and MCP App HTML views) backed
 * directly by Wicker's live `SessionManager` and `DiagnosticCollection`.
 */
export function createWickerMcpConfig(
  sessions: SessionManager,
  diagnostics: vscode.DiagnosticCollection,
  serverInfo: { readonly name: string; readonly title?: string; readonly version: string },
): McpServerConfig {
  const selectSessions = (projectFilter?: string): readonly ProjectSession[] => {
    if (!isEnabled()) { return []; }
    const all = sessions.all();
    const filtered = !projectFilter
      ? all
      : all.filter((session) =>
          session.project.root.toLowerCase().includes(projectFilter.toLowerCase())
          || basename(session.project.root).toLowerCase() === projectFilter.toLowerCase());
    // Honor Wicker's load-bearing freshness guarantee: settle any debounced
    // keystroke re-indexes before reading tracker state.
    for (const session of filtered) { session.settle(); }
    return filtered;
  };

  const resolveTemplateIn = (session: ProjectSession, query: string): { name: string; projectPath: string } | undefined => {
    const direct = session.lookup(query);
    if (direct) { return { name: direct.name, projectPath: direct.projectPath }; }
    const normalized = query.replaceAll('\\', '/');
    const byPath = session.index.templatesForProjectPath(normalized);
    if (byPath.length > 0) { return { name: byPath[0]!.name, projectPath: byPath[0]!.projectPath }; }
    return undefined;
  };

  const buildOverview = (): Record<string, unknown> => {
    const projects = selectSessions().map((session) => {
      const callables = session.loaderPaths.callables;
      return {
        root: session.project.root,
        evidence: session.project.evidence,
        consolePending: session.consolePending,
        loaderSource: session.loaderPaths.source,
        consoleError: session.loaderPaths.consoleError,
        templates: {
          files: session.index.fileCount,
          names: session.index.nameCount,
          truncated: session.index.truncated,
        },
        routes: {
          count: session.frontend.routes.length,
          status: session.frontend.routesStatus,
        },
        components: {
          count: session.components.components.length,
          liveCount: session.components.components.filter((c) => c.live).length,
          status: session.components.status,
        },
        stimulus: {
          count: stimulusControllers(sessions, session).length,
          status: session.frontend.stimulusStatus,
        },
        importMap: describeImportMap(sessions, session),
        twigCallables: callables === undefined
          ? undefined
          : { filters: callables.filters.entries.length, functions: callables.functions.entries.length },
        consoleTimings: describeTimings(session.consoleTimings),
      };
    });
    return { projectCount: projects.length, projects };
  };

  const inspectTemplateData = async (query: string, projectFilter?: string): Promise<Record<string, unknown>> => {
    for (const session of selectSessions(projectFilter)) {
      const resolved = resolveTemplateIn(session, query);
      if (!resolved) { continue; }
      const source = await readSourceText(session, resolved.projectPath);
      const fIndex = frontendIndex(sessions, session);
      const renderSites = session.renderSites.index.forTemplate(resolved.projectPath, session.index)
        .filter((site) => sessions.owns(session, site.projectPath))
        .map((site) => ({
          projectPath: site.projectPath,
          controller: site.className,
          method: site.methodName,
          kind: site.kind,
          contextKeys: site.contextKeys,
          contextIsDynamic: site.contextIsDynamic,
        }));
      const references = source === undefined ? [] : scanTwigTemplateReferences(source).map((ref) => ({
        kind: ref.kind,
        target: ref.templateName,
        resolvedPath: session.lookup(ref.templateName)?.projectPath,
      }));
      const blocks = source === undefined ? [] : twigBlocks(source).map((b) => b.name);
      const components = source === undefined ? [] : [...new Set(scanComponentReferences(source).map((c) => c.name))];
      const variables = session.templateContexts.index.variablesFor(
        resolved.projectPath, 0, session.index, session.renderSites.index, (p) => sessions.owns(session, p),
      ).map((v) => ({
        name: v.name,
        origins: v.origins.map((o) => ({ kind: o.kind, label: o.label, projectPath: o.projectPath })),
      }));
      return {
        project: basename(session.project.root),
        name: resolved.name,
        projectPath: resolved.projectPath,
        aliases: session.index.templatesForProjectPath(resolved.projectPath).map((t) => t.name),
        renderedBy: renderSites,
        references,
        extendedBy: fIndex.extendedBy(resolved.name).filter((p) => sessions.owns(session, p)),
        includedBy: fIndex.includedBy(resolved.name).filter((entry) => sessions.owns(session, entry.projectPath)),
        blocks,
        components,
        contextVariables: variables,
      };
    }
    return { error: `Template "${query}" was not found in any indexed Symfony project.` };
  };

  const inspectStimulusData = async (needle?: string, projectFilter?: string): Promise<Record<string, unknown>> => {
    if (!needle) {
      const list: unknown[] = [];
      for (const session of selectSessions(projectFilter)) {
        for (const ctrl of stimulusControllers(sessions, session)) {
          list.push({
            project: basename(session.project.root),
            name: ctrl.name,
            projectPath: ctrl.projectPath,
            mountedIn: templatesBinding(sessions, session, ctrl.name),
          });
        }
      }
      return { count: list.length, controllers: list };
    }

    for (const session of selectSessions(projectFilter)) {
      const ctrl = stimulusControllers(sessions, session).find((c) =>
        c.name === needle || c.projectPath === needle.replaceAll('\\', '/'));
      if (!ctrl) { continue; }
      const text = await readSourceText(session, ctrl.projectPath);
      const info = text === undefined ? undefined : stimulusSourceOf(session, ctrl.projectPath, text);
      const fIndex = frontendIndex(sessions, session);
      return {
        project: basename(session.project.root),
        name: ctrl.name,
        projectPath: ctrl.projectPath,
        superClass: info?.superClass,
        targets: info?.targets.map((t) => t.name) ?? [],
        values: info?.values.map((v) => ({
          name: v.name,
          type: v.type,
          default: v.defaultText,
          boundRoutes: fIndex.routesForValue(ctrl.projectPath, v.name, session.frontend.routes, session.frontend.controllers)
            .map((r) => ({ name: r.name, path: r.path })),
        })) ?? [],
        classes: info?.classes.map((c) => c.name) ?? [],
        outlets: info?.outlets.map((o) => o.name) ?? [],
        actions: info?.actions.map((a) => a.name) ?? [],
        lifecycleCallbacks: info?.lifecycleCallbacks.map((l) => l.name) ?? [],
        memberCallbacks: info?.memberCallbacks.map((m) => m.name) ?? [],
        dispatches: info?.dispatches.map((d) => ({
          name: d.name,
          composedEvent: d.defaultPrefix ? `${ctrl.name}:${d.name}` : undefined,
        })) ?? [],
        actionParams: [...new Set(info?.paramAccesses.map((p) => p.name) ?? [])],
        mountedIn: templatesBinding(sessions, session, ctrl.name),
      };
    }
    return { error: `Stimulus controller "${needle}" was not found.` };
  };

  const listRoutesData = (opts: {
    query?: string | undefined;
    method?: string | undefined;
    format?: string | undefined;
    limit?: number | undefined;
    project?: string | undefined;
  }): Record<string, unknown> => {
    const query = opts.query?.toLowerCase();
    const method = opts.method?.toUpperCase();
    const format = opts.format?.toLowerCase();
    const limit = clampLimit(opts.limit, 50, 200);
    const results: unknown[] = [];

    for (const session of selectSessions(opts.project)) {
      for (const route of session.frontend.routes) {
        if (query && !route.name.toLowerCase().includes(query)
          && !route.path.toLowerCase().includes(query)
          && !route.controller.toLowerCase().includes(query)) { continue; }
        if (method && !route.methods.toUpperCase().includes(method)) { continue; }
        if (format && route.format.toLowerCase() !== format) { continue; }

        const target = routeAction(sessions, session, route);
        const consumers = [...new Set(routeConsumers(sessions, session, route).map((u) => u.projectPath))];
        results.push({
          project: basename(session.project.root),
          name: route.name,
          path: route.path,
          methods: route.methods,
          format: route.format || undefined,
          controller: route.controller,
          controllerFile: target?.projectPath,
          parameters: route.parameters,
          renders: target?.action.templates ?? [],
          json: target?.action.json ?? false,
          jsonFields: target?.action.fields.map((f) => f.name) ?? [],
          consumers,
        });
        if (results.length >= limit) { break; }
      }
      if (results.length >= limit) { break; }
    }
    return { count: results.length, routes: results };
  };

  const inspectControllerData = (needle?: string, projectFilter?: string): Record<string, unknown> => {
    const lower = needle?.toLowerCase();
    const results: unknown[] = [];

    for (const session of selectSessions(projectFilter)) {
      const fIndex = frontendIndex(sessions, session);
      const byKey = new Map<string, { projectPath: string; className: string }>();
      for (const ctrl of session.renderSites.index.controllers()) {
        if (sessions.owns(session, ctrl.projectPath)) {
          byKey.set(`${ctrl.projectPath}\0${ctrl.className}`, { projectPath: ctrl.projectPath, className: ctrl.className });
        }
      }
      for (const route of session.frontend.routes) {
        const target = routeAction(sessions, session, route);
        if (target && sessions.owns(session, target.projectPath)) {
          byKey.set(`${target.projectPath}\0${target.action.className}`, {
            projectPath: target.projectPath,
            className: target.action.className,
          });
        }
      }

      for (const ctrl of byKey.values()) {
        const shortName = ctrl.className.split('\\').at(-1) ?? ctrl.className;
        if (lower && !ctrl.className.toLowerCase().includes(lower)
          && shortName.toLowerCase() !== lower
          && !ctrl.projectPath.toLowerCase().includes(lower)) { continue; }

        const routes = session.frontend.routes.filter((r) => {
          const target = routeAction(sessions, session, r);
          return target?.projectPath === ctrl.projectPath && target.action.className === ctrl.className;
        });
        const deps = lower
          ? controllerDependencies(sessions, session, ctrl).map((d) => ({
            type: d.declaration.name,
            projectPath: d.projectPath,
          }))
          : undefined;
        const fileActions = fIndex.get(ctrl.projectPath)?.actions
          .filter((a) => a.className === ctrl.className)
          .map((a) => ({
            method: a.methodName,
            json: a.json,
            templates: a.templates,
            jsonFields: a.fields.map((f) => f.name),
          })) ?? [];

        results.push({
          project: basename(session.project.root),
          className: ctrl.className,
          projectPath: ctrl.projectPath,
          routeCount: routes.length,
          ...(lower ? {
            dependencies: deps,
            actions: fileActions,
            routes: routes.map((r) => ({ name: r.name, methods: r.methods, path: r.path })),
          } : {}),
        });
      }
    }
    return { count: results.length, controllers: results };
  };

  const listComponentsData = async (opts: {
    query?: string | undefined;
    liveOnly?: boolean | undefined;
    project?: string | undefined;
  }): Promise<Record<string, unknown>> => {
    const query = opts.query?.toLowerCase();
    const liveOnly = opts.liveOnly === true;
    const results: unknown[] = [];

    for (const session of selectSessions(opts.project)) {
      for (const component of session.components.components) {
        if (liveOnly && !component.live) { continue; }
        if (query && !component.name.toLowerCase().includes(query)
          && !(component.className?.toLowerCase().includes(query) ?? false)
          && !component.template.toLowerCase().includes(query)) { continue; }

        const tpl = session.lookup(component.template);
        let props: string[] = [];
        let classPath: string | undefined;
        let liveActions: string[] | undefined;
        let liveWritableProps: string[] | undefined;

        if (!component.className && tpl) {
          const tplText = await readSourceText(session, tpl.projectPath);
          if (tplText !== undefined) { props = anonymousComponentProps(tplText).map((p) => p.name); }
        } else if (component.className && session.components.manifest) {
          for (const candidate of classToProjectPaths(session.components.manifest, component.className)) {
            const src = await readSourceText(session, candidate);
            if (src === undefined) { continue; }
            const decl = componentClassSource(src, component.className);
            if (decl) {
              classPath = candidate;
              props = decl.props.map((p) => p.name);
              if (component.live) {
                const live = liveComponentSource(src);
                if (live) {
                  liveActions = live.actions.map((a) => a.name);
                  liveWritableProps = live.props.filter((p) => p.writable).map((p) => p.name);
                }
              }
              break;
            }
          }
        }

        results.push({
          project: basename(session.project.root),
          name: component.name,
          live: component.live,
          template: component.template,
          templatePath: tpl?.projectPath,
          className: component.className,
          classPath,
          props,
          ...(liveActions === undefined ? {} : { liveActions }),
          ...(liveWritableProps === undefined ? {} : { liveWritableProps }),
        });
      }
    }
    return { count: results.length, components: results };
  };

  const openDiagnosticsData = (pathFilter?: string, sevFilter?: string): Record<string, unknown> => {
    if (!isEnabled()) { return { count: 0, mode: 'open-documents', diagnostics: [] }; }
    const pathNeedle = pathFilter?.replaceAll('\\', '/').toLowerCase();
    const sevNeedle = sevFilter?.toLowerCase();
    const items: unknown[] = [];

    diagnostics.forEach((uri, list) => {
      const normalized = uri.fsPath.replaceAll('\\', '/');
      if (pathNeedle && !normalized.toLowerCase().includes(pathNeedle)) { return; }
      for (const diag of list) {
        const sev = severityName(diag.severity);
        if (sevNeedle && sev !== sevNeedle) { continue; }
        items.push(formatDiagnostic(normalized, diag));
      }
    });
    return { count: items.length, mode: 'open-documents', diagnostics: items };
  };

  const tools: McpToolDefinition[] = [
    {
      name: 'wicker_project_overview',
      title: 'Symfony Project Overview',
      description: 'Overview of all detected Symfony projects in the VS Code workspace: roots, discovery status (console vs config), template/route/component/Stimulus/AssetMapper counts, and console timings.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          projectCount: { type: 'number' },
          projects: { type: 'array', items: { type: 'object' } },
        },
        required: ['projectCount', 'projects'],
      },
      annotations: { ...READ_ONLY, title: 'Symfony Project Overview' },
      _meta: {
        ui: { resourceUri: PROJECT_DASHBOARD_URI },
        'ui/resourceUri': PROJECT_DASHBOARD_URI,
      },
      handler: () => buildOverview(),
    },

    {
      name: 'wicker_list_routes',
      title: 'List Symfony Routes',
      description: 'Search Symfony routes from debug:router with path, HTTP methods, parameters (requirements & defaults), PHP controller action, rendered Twig templates, JSON response fields, and template/JS consumers.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional substring filter matching route name, path, or controller.' },
          method: { type: 'string', description: 'Optional HTTP method filter (e.g. GET, POST, DELETE).' },
          format: { type: 'string', description: 'Optional format filter (e.g. json).' },
          limit: { type: 'number', description: 'Maximum routes to return (default 50, max 200).' },
          project: { type: 'string', description: 'Optional project root or folder name filter.' },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          count: { type: 'number' },
          routes: { type: 'array', items: { type: 'object' } },
        },
        required: ['count', 'routes'],
      },
      annotations: { ...READ_ONLY, title: 'List Symfony Routes' },
      handler: (args) => listRoutesData({
        ...(str(args['query']) === undefined ? {} : { query: str(args['query']) }),
        ...(str(args['method']) === undefined ? {} : { method: str(args['method']) }),
        ...(str(args['format']) === undefined ? {} : { format: str(args['format']) }),
        ...(typeof args['limit'] === 'number' ? { limit: args['limit'] } : {}),
        ...(str(args['project']) === undefined ? {} : { project: str(args['project']) }),
      }),
    },

    {
      name: 'wicker_search_templates',
      title: 'Search Twig Templates',
      description: 'Search indexed Twig templates by logical name, namespace, or project path.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional substring filter matching template name or path.' },
          namespace: { type: 'string', description: 'Optional namespace filter (e.g. "@App" or "main").' },
          includeBundles: { type: 'boolean', description: 'Include @Bundle templates (default false unless namespace is specified).' },
          limit: { type: 'number', description: 'Maximum templates to return (default 50, max 200).' },
          project: { type: 'string', description: 'Optional project root or folder name filter.' },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          count: { type: 'number' },
          templates: { type: 'array', items: { type: 'object' } },
        },
        required: ['count', 'templates'],
      },
      annotations: { ...READ_ONLY, title: 'Search Twig Templates' },
      handler: (args) => {
        const query = str(args['query'])?.toLowerCase();
        const namespace = str(args['namespace']);
        const includeBundles = args['includeBundles'] === true || namespace !== undefined;
        const limit = clampLimit(args['limit'], 50, 200);
        const results: unknown[] = [];

        for (const session of selectSessions(str(args['project']))) {
          for (const name of session.index.allNames()) {
            const parsed = parseTemplateName(name);
            const ns = parsed.ok && parsed.value.namespace !== null ? `@${parsed.value.namespace}` : 'main';
            if (namespace && ns.toLowerCase() !== namespace.toLowerCase()) { continue; }
            if (!includeBundles && name.startsWith('@')) { continue; }
            const entry = session.lookup(name);
            if (!entry || !sessions.owns(session, entry.projectPath)) { continue; }
            if (query && !name.toLowerCase().includes(query) && !entry.projectPath.toLowerCase().includes(query)) { continue; }
            results.push({ project: basename(session.project.root), name, projectPath: entry.projectPath, namespace: ns });
            if (results.length >= limit) { break; }
          }
          if (results.length >= limit) { break; }
        }
        return { count: results.length, templates: results };
      },
    },

    {
      name: 'wicker_inspect_template',
      title: 'Inspect Twig Template',
      description: 'Inspect a Twig template by logical name (e.g. "home/index.html.twig" or "@App/card.html.twig") or project path: PHP render callers, extends/includes, extending/including templates, declared blocks, referenced components, and inferred context variables.',
      inputSchema: {
        type: 'object',
        properties: {
          template: { type: 'string', description: 'Logical Twig template name or project-relative path.' },
          project: { type: 'string', description: 'Optional project root or folder name filter.' },
        },
        required: ['template'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          projectPath: { type: 'string' },
          renderedBy: { type: 'array' },
          references: { type: 'array' },
          blocks: { type: 'array', items: { type: 'string' } },
          components: { type: 'array', items: { type: 'string' } },
          contextVariables: { type: 'array' },
          error: { type: 'string' },
        },
      },
      annotations: { ...READ_ONLY, title: 'Inspect Twig Template' },
      handler: async (args) => {
        const query = str(args['template']);
        if (!query) { throw new Error('Parameter "template" is required.'); }
        return inspectTemplateData(query, str(args['project']));
      },
    },

    {
      name: 'wicker_inspect_stimulus',
      title: 'Inspect Stimulus Controller',
      description: 'List all Stimulus controllers in the project, or inspect one controller in detail: static targets, values (types & defaults), classes, outlets, actions, lifecycle callbacks, dispatched events, action params, bound routes, and mounting templates.',
      inputSchema: {
        type: 'object',
        properties: {
          controller: { type: 'string', description: 'Optional Stimulus controller identifier (e.g. "search") or file path. Omit to list all controllers.' },
          project: { type: 'string', description: 'Optional project root or folder name filter.' },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          count: { type: 'number' },
          controllers: { type: 'array' },
          name: { type: 'string' },
          projectPath: { type: 'string' },
          targets: { type: 'array', items: { type: 'string' } },
          values: { type: 'array' },
          classes: { type: 'array', items: { type: 'string' } },
          outlets: { type: 'array', items: { type: 'string' } },
          actions: { type: 'array', items: { type: 'string' } },
          mountedIn: { type: 'array', items: { type: 'string' } },
          error: { type: 'string' },
        },
      },
      annotations: { ...READ_ONLY, title: 'Inspect Stimulus Controller' },
      handler: async (args) => inspectStimulusData(str(args['controller']), str(args['project'])),
    },

    {
      name: 'wicker_list_components',
      title: 'List Twig & Live Components',
      description: 'List registered Symfony UX Twig Components and Live Components from debug:twig-component, including template path, PHP class, declared props, and LiveComponent actions/writable props.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional substring filter matching component name, class, or template.' },
          liveOnly: { type: 'boolean', description: 'Return only Symfony UX Live Components.' },
          project: { type: 'string', description: 'Optional project root or folder name filter.' },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          count: { type: 'number' },
          components: { type: 'array', items: { type: 'object' } },
        },
        required: ['count', 'components'],
      },
      annotations: { ...READ_ONLY, title: 'List Twig & Live Components' },
      handler: async (args) => listComponentsData({
        ...(str(args['query']) === undefined ? {} : { query: str(args['query']) }),
        liveOnly: args['liveOnly'] === true,
        ...(str(args['project']) === undefined ? {} : { project: str(args['project']) }),
      }),
    },

    {
      name: 'wicker_page_dependencies',
      title: 'Trace Page Dependencies',
      description: 'Trace the full frontend loading graph of a Twig template across its layout inheritance and includes: importmap() entrypoints, scripts, CSS stylesheets, and bound Stimulus controllers with their wiring.',
      inputSchema: {
        type: 'object',
        properties: {
          template: { type: 'string', description: 'Logical Twig template name or project-relative path.' },
          project: { type: 'string', description: 'Optional project root or folder name filter.' },
        },
        required: ['template'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          template: { type: 'string' },
          projectPath: { type: 'string' },
          entrypoints: { type: 'array' },
          scripts: { type: 'array' },
          styles: { type: 'array' },
          stimulusControllers: { type: 'array' },
          error: { type: 'string' },
        },
      },
      annotations: { ...READ_ONLY, title: 'Trace Page Dependencies' },
      _meta: {
        ui: { resourceUri: PAGE_GRAPH_URI },
        'ui/resourceUri': PAGE_GRAPH_URI,
      },
      handler: async (args) => {
        const query = str(args['template']);
        if (!query) { throw new Error('Parameter "template" is required.'); }
        for (const session of selectSessions(str(args['project']))) {
          const resolved = resolveTemplateIn(session, query);
          if (!resolved) { continue; }
          const names = [resolved.name];
          const [scripts, styles] = await Promise.all([
            templateScripts(sessions, session, names),
            templateStyles(sessions, session, names),
          ]);
          const entrypoints = templateEntrypoints(sessions, session, names);
          const controllers = templateControllers(sessions, session, names).map((entry) => ({
            name: entry.name,
            projectPath: entry.projectPath,
            wiring: entry.wiring.map((w) => ({
              kind: w.kind,
              name: w.name,
              event: w.event,
              projectPath: w.projectPath,
            })),
          }));
          return {
            project: basename(session.project.root),
            template: resolved.name,
            projectPath: resolved.projectPath,
            entrypoints,
            scripts,
            styles,
            stimulusControllers: controllers,
          };
        }
        return { error: `Template "${query}" was not found.` };
      },
    },

    {
      name: 'wicker_inspect_controller',
      title: 'Inspect PHP Controller',
      description: 'List Symfony PHP controllers or inspect one by class name or project path: constructor/property dependencies, action methods, routes, rendered Twig templates, and JSON response fields.',
      inputSchema: {
        type: 'object',
        properties: {
          controller: { type: 'string', description: 'Optional controller class name (short or FQCN) or project path. Omit to list all controllers.' },
          project: { type: 'string', description: 'Optional project root or folder name filter.' },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          count: { type: 'number' },
          controllers: { type: 'array', items: { type: 'object' } },
        },
        required: ['count', 'controllers'],
      },
      annotations: { ...READ_ONLY, title: 'Inspect PHP Controller' },
      handler: (args) => inspectControllerData(str(args['controller']), str(args['project'])),
    },

    {
      name: 'wicker_twig_callables',
      title: 'Search Twig Filters & Functions',
      description: 'Search registered Twig filters and functions discovered from bin/console debug:twig (including custom app and bundle extensions).',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional substring filter matching filter or function name.' },
          kind: { type: 'string', enum: ['filter', 'function'], description: 'Optional filter by callable kind.' },
          limit: { type: 'number', description: 'Maximum results (default 100, max 300).' },
          project: { type: 'string', description: 'Optional project root or folder name filter.' },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          count: { type: 'number' },
          callables: { type: 'array', items: { type: 'object' } },
        },
        required: ['count', 'callables'],
      },
      annotations: { ...READ_ONLY, title: 'Search Twig Filters & Functions' },
      handler: (args) => {
        const query = str(args['query'])?.toLowerCase();
        const kind = str(args['kind']);
        const limit = clampLimit(args['limit'], 100, 300);
        const results: unknown[] = [];

        for (const session of selectSessions(str(args['project']))) {
          const catalog = session.loaderPaths.callables;
          if (!catalog) { continue; }
          const entries = [
            ...(kind === 'function' ? [] : catalog.filters.entries),
            ...(kind === 'filter' ? [] : catalog.functions.entries),
          ];
          for (const entry of entries) {
            if (query && !entry.name.toLowerCase().includes(query)) { continue; }
            results.push({
              project: basename(session.project.root),
              kind: entry.kind,
              name: entry.name,
              arguments: entry.reportedArguments,
            });
            if (results.length >= limit) { break; }
          }
          if (results.length >= limit) { break; }
        }
        return { count: results.length, callables: results };
      },
    },

    {
      name: 'wicker_search_assets',
      title: 'Search AssetMapper & Importmap',
      description: 'Search Symfony AssetMapper logical paths and importmap.php entries/entrypoints, or resolve a specific asset path, bare import specifier, # alias, or relative JS/CSS import.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional substring filter matching logical path, project path, or importmap specifier.' },
          specifier: { type: 'string', description: 'Optional exact specifier, logical path, or relative path to resolve.' },
          fromFile: { type: 'string', description: 'Optional project-relative importing JS/TS/CSS file when resolving a relative specifier.' },
          entrypointsOnly: { type: 'boolean', description: 'Return only importmap.php entrypoints.' },
          limit: { type: 'number', description: 'Maximum assets to return (default 50, max 200).' },
          project: { type: 'string', description: 'Optional project root or folder name filter.' },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          importMapEntries: { type: 'array' },
          assets: { type: 'array' },
          resolution: { type: 'object' },
        },
        required: ['importMapEntries', 'assets'],
      },
      annotations: { ...READ_ONLY, title: 'Search AssetMapper & Importmap' },
      handler: (args) => {
        const query = str(args['query'])?.toLowerCase();
        const specifier = str(args['specifier']);
        const fromFile = str(args['fromFile'])?.replaceAll('\\', '/');
        const entrypointsOnly = args['entrypointsOnly'] === true;
        const limit = clampLimit(args['limit'], 50, 200);
        const importMapEntries: unknown[] = [];
        const assets: unknown[] = [];
        let resolution: Record<string, unknown> | undefined;

        for (const session of selectSessions(str(args['project']))) {
          const project = basename(session.project.root);
          const { map, importMap } = session.assets;

          if (specifier !== undefined && resolution === undefined) {
            const cleaned = specifier.replace(/[?#].*$/, '');
            const byLogical = map.lookup(cleaned);
            const byImportMap = importMap.find((e) => e.specifier === specifier);
            const byGenerated = generatedAliasPath(sessions, session, specifier);
            const byRelative = fromFile ? resolveRelativeImport(fromFile, cleaned) : undefined;
            const relativeMapped = byRelative ? map.forProjectPath(byRelative) : undefined;
            const byCss = fromFile ? resolveSpecifier(sessions, session, fromFile, specifier) : undefined;

            if (byImportMap) {
              resolution = {
                project,
                specifier,
                resolved: true,
                kind: byImportMap.entrypoint ? 'importmap-entrypoint' : 'importmap-entry',
                projectPath: byImportMap.projectPath,
                version: byImportMap.version,
              };
            } else if (relativeMapped) {
              resolution = {
                project,
                specifier,
                resolved: true,
                kind: 'relative-asset',
                logicalPath: relativeMapped.logicalPath,
                projectPath: relativeMapped.projectPath,
              };
            } else if (byGenerated) {
              resolution = {
                project,
                specifier,
                resolved: true,
                kind: 'generated-alias',
                projectPath: byGenerated,
              };
            } else if (byLogical) {
              resolution = {
                project,
                specifier,
                resolved: true,
                kind: 'logical-asset',
                logicalPath: byLogical.logicalPath,
                projectPath: byLogical.projectPath,
              };
            } else if (byCss) {
              resolution = {
                project,
                specifier,
                resolved: true,
                kind: 'stylesheet-reference',
                projectPath: byCss.replace(/[?#].*$/, ''),
              };
            } else {
              resolution = {
                project,
                specifier,
                resolved: false,
                reason: byRelative !== undefined
                  ? `Relative path "${byRelative}" is not a mapped asset (check file extension and AssetMapper roots).`
                  : `"${specifier}" was not found in importmap.php or AssetMapper logical paths.`,
              };
            }
          }

          for (const entry of importMap) {
            if (entrypointsOnly && !entry.entrypoint) { continue; }
            if (query && !entry.specifier.toLowerCase().includes(query)
              && !(entry.projectPath?.toLowerCase().includes(query) ?? false)) { continue; }
            importMapEntries.push({
              project,
              specifier: entry.specifier,
              projectPath: entry.projectPath,
              version: entry.version,
              entrypoint: entry.entrypoint,
            });
          }

          if (!entrypointsOnly) {
            for (const logicalPath of map.logicalPaths()) {
              const asset = map.lookup(logicalPath);
              if (!asset || !sessions.owns(session, asset.projectPath)) { continue; }
              if (query && !logicalPath.toLowerCase().includes(query)
                && !asset.projectPath.toLowerCase().includes(query)) { continue; }
              assets.push({ project, logicalPath, projectPath: asset.projectPath });
              if (assets.length >= limit) { break; }
            }
          }
        }

        return {
          importMapEntries,
          assets,
          ...(resolution === undefined ? {} : { resolution }),
        };
      },
    },

    {
      name: 'wicker_find_references',
      title: 'Find Cross-File References',
      description: 'Impact analysis across PHP, Twig, and JS/TS before renaming or refactoring. Finds usages of a template, Symfony route, Stimulus controller (or a specific target/value/class/outlet/action), Twig block, or Twig component.',
      inputSchema: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['template', 'route', 'stimulus', 'block', 'component'],
            description: 'Symbol kind to find references for.',
          },
          name: {
            type: 'string',
            description: 'Template logical name/path, route name, Stimulus controller identifier, Twig block name, or Twig component name.',
          },
          member: {
            type: 'string',
            description: 'Optional Stimulus member name (target, value, class, outlet, or action) when kind is "stimulus".',
          },
          memberKind: {
            type: 'string',
            enum: ['target', 'value', 'class', 'outlet', 'action'],
            description: 'Optional Stimulus member kind when filtering kind="stimulus" with a member name.',
          },
          project: { type: 'string', description: 'Optional project root or folder name filter.' },
        },
        required: ['kind', 'name'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string' },
          name: { type: 'string' },
          count: { type: 'number' },
          references: { type: 'array', items: { type: 'object' } },
        },
        required: ['kind', 'name', 'count', 'references'],
      },
      annotations: { ...READ_ONLY, title: 'Find Cross-File References' },
      handler: async (args) => {
        const kind = str(args['kind']);
        const name = str(args['name']);
        const member = str(args['member']);
        const memberKind = str(args['memberKind']) as 'target' | 'value' | 'class' | 'outlet' | 'action' | undefined;
        if (!kind || !name) { throw new Error('Parameters "kind" and "name" are required.'); }

        const refs: unknown[] = [];
        for (const session of selectSessions(str(args['project']))) {
          const project = basename(session.project.root);
          const fIndex = frontendIndex(sessions, session);

          if (kind === 'template') {
            const resolved = resolveTemplateIn(session, name);
            if (!resolved) { continue; }
            for (const site of session.renderSites.index.forTemplate(resolved.projectPath, session.index)) {
              if (!sessions.owns(session, site.projectPath)) { continue; }
              refs.push({ project, role: 'php-render', projectPath: site.projectPath, controller: site.className, method: site.methodName, kind: site.kind });
            }
            for (const alias of session.index.namesForProjectPath(resolved.projectPath)) {
              for (const child of fIndex.extendedBy(alias)) {
                if (sessions.owns(session, child)) { refs.push({ project, role: 'twig-extends', projectPath: child }); }
              }
              for (const caller of fIndex.includedBy(alias)) {
                if (sessions.owns(session, caller.projectPath)) {
                  refs.push({ project, role: `twig-${caller.kind}`, projectPath: caller.projectPath });
                }
              }
            }
          } else if (kind === 'route') {
            for (const route of session.frontend.routes) {
              if (route.name !== name && route.canonical !== name) { continue; }
              const action = routeAction(sessions, session, route);
              if (action && sessions.owns(session, action.projectPath)) {
                refs.push({ project, role: 'php-action', projectPath: action.projectPath, controller: action.action.className, method: action.action.methodName });
              }
              for (const consumer of routeConsumers(sessions, session, route)) {
                if (!sessions.owns(session, consumer.projectPath)) { continue; }
                const file = fIndex.get(consumer.projectPath);
                const line = file ? lineAtOffset(file.source, consumer.range.start) : undefined;
                refs.push({ project, role: 'consumer', projectPath: consumer.projectPath, ...(line === undefined ? {} : { line }) });
              }
            }
          } else if (kind === 'block') {
            for (const file of fIndex.all()) {
              if (!file.projectPath.endsWith('.twig') || !sessions.owns(session, file.projectPath)) { continue; }
              const lineIndex = new LineIndex(file.source);
              for (const block of twigBlocks(file.source)) {
                if (block.name !== name) { continue; }
                refs.push({
                  project,
                  role: block.embed ? 'embed-block' : 'block',
                  projectPath: file.projectPath,
                  line: lineIndex.positionAt(block.nameRange.start).line + 1,
                  ...(block.embed ? { embed: block.embed } : {}),
                });
              }
            }
          } else if (kind === 'component') {
            for (const file of fIndex.all()) {
              if (!file.projectPath.endsWith('.twig') || !sessions.owns(session, file.projectPath)) { continue; }
              const usages = scanComponentReferences(file.source).filter((u) => u.name === name);
              if (usages.length === 0) { continue; }
              const lineIndex = new LineIndex(file.source);
              for (const usage of usages) {
                refs.push({
                  project,
                  role: 'component-usage',
                  projectPath: file.projectPath,
                  line: lineIndex.positionAt(usage.range.start).line + 1,
                });
              }
            }
          } else if (kind === 'stimulus') {
            const controllers = stimulusControllers(sessions, session);
            const ctrl = controllers.find((c) => c.name === name || c.projectPath === name.replaceAll('\\', '/'));
            if (!ctrl) { continue; }

            if (!member) {
              for (const file of fIndex.all()) {
                if (!sessions.owns(session, file.projectPath)) { continue; }
                const matching = file.scan.references.filter((r) =>
                  r.kind === 'controller' && controllerForReference(r, controllers)?.name === ctrl.name);
                if (matching.length === 0) { continue; }
                const lineIndex = new LineIndex(file.source);
                for (const ref of matching) {
                  refs.push({
                    project,
                    role: 'controller-mount',
                    projectPath: file.projectPath,
                    line: lineIndex.positionAt(ref.range.start).line + 1,
                  });
                }
              }
            } else {
              const targetKey = canonicalStimulusKey(member);
              for (const file of fIndex.all()) {
                if (!sessions.owns(session, file.projectPath)) { continue; }
                const lineIndex = new LineIndex(file.source);
                for (const ref of file.scan.references) {
                  if (ref.kind === 'outlet') {
                    if (memberKind && memberKind !== 'outlet') { continue; }
                    const resolved = resolveOutletReference(ref, controllers);
                    if (resolved?.controller === ctrl.name && canonicalStimulusKey(resolved.name) === targetKey) {
                      refs.push({
                        project,
                        role: 'outlet-binding',
                        projectPath: file.projectPath,
                        line: lineIndex.positionAt(resolved.range.start).line + 1,
                      });
                    }
                    continue;
                  }
                  if (!['target', 'value', 'class', 'action'].includes(ref.kind)) { continue; }
                  if (memberKind && ref.kind !== memberKind) { continue; }
                  if (controllerForReference(ref, controllers)?.name !== ctrl.name) { continue; }
                  const split = stimulusMemberName(ref, controllers);
                  if (canonicalStimulusKey(split.name) !== targetKey) { continue; }
                  refs.push({
                    project,
                    role: `${ref.kind}-binding`,
                    projectPath: file.projectPath,
                    line: lineIndex.positionAt(split.range.start).line + 1,
                  });
                }
              }
              // Also include in-controller uses (`this.*Target`, callbacks, etc.).
              const ctrlText = await readSourceText(session, ctrl.projectPath);
              if (ctrlText !== undefined) {
                const info = stimulusSourceOf(session, ctrl.projectPath, ctrlText);
                const lineIndex = new LineIndex(ctrlText);
                const kindsToCheck: readonly ('target' | 'value' | 'class')[] = memberKind === 'target' || memberKind === 'value' || memberKind === 'class'
                  ? [memberKind]
                  : memberKind === undefined ? ['target', 'value', 'class'] : [];
                for (const k of kindsToCheck) {
                  for (const range of stimulusMemberUseRanges(info, k, member)) {
                    refs.push({
                      project,
                      role: `${k}-controller-use`,
                      projectPath: ctrl.projectPath,
                      line: lineIndex.positionAt(range.start).line + 1,
                    });
                  }
                }
                if (memberKind === 'outlet' || memberKind === undefined) {
                  for (const range of outletUseRanges(info, member)) {
                    refs.push({
                      project,
                      role: 'outlet-controller-use',
                      projectPath: ctrl.projectPath,
                      line: lineIndex.positionAt(range.start).line + 1,
                    });
                  }
                }
              }
            }
          }
        }

        return { kind, name, ...(member ? { member } : {}), count: refs.length, references: refs };
      },
    },

    {
      name: 'wicker_diagnostics',
      title: 'Wicker Symfony & Twig Diagnostics',
      description: 'Return current live Wicker diagnostics across open documents, OR pass project-relative paths in "files" to verify unopened Twig, PHP, JS, or TS files on demand without opening editor tabs.',
      inputSchema: {
        type: 'object',
        properties: {
          files: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of project-relative paths (max 50) to analyze on demand, even when not open in VS Code tabs.',
          },
          path: { type: 'string', description: 'Optional substring filter matching file path (when checking open documents).' },
          severity: { type: 'string', enum: ['error', 'warning', 'information', 'hint'], description: 'Optional severity filter.' },
          project: { type: 'string', description: 'Optional project root or folder name filter (when using "files").' },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          count: { type: 'number' },
          mode: { type: 'string' },
          checkedFiles: { type: 'array', items: { type: 'string' } },
          skippedFiles: { type: 'array', items: { type: 'string' } },
          diagnostics: { type: 'array', items: { type: 'object' } },
        },
        required: ['count', 'mode', 'diagnostics'],
      },
      annotations: { ...READ_ONLY, title: 'Wicker Symfony & Twig Diagnostics' },
      handler: async (args) => {
        const sevFilter = str(args['severity'])?.toLowerCase();
        const rawFiles = Array.isArray(args['files'])
          ? args['files'].filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          : [];

        if (rawFiles.length === 0) {
          return openDiagnosticsData(str(args['path']), sevFilter);
        }

        const activeSessions = selectSessions(str(args['project']));
        const checkedFiles: string[] = [];
        const skippedFiles: string[] = [];
        const items: unknown[] = [];

        for (const raw of rawFiles.slice(0, MAX_CHECK_FILES)) {
          const normalized = normalizeProjectPath(raw);
          if (normalized === undefined || normalized.length === 0 || inIgnoredDirectory(normalized)) {
            skippedFiles.push(raw);
            continue;
          }
          let handled = false;
          for (const session of activeSessions) {
            if (!sessions.owns(session, normalized)) { continue; }
            const uri = session.uriOf(normalized);
            try {
              const doc = await vscode.workspace.openTextDocument(uri);
              if (!isCheckableDocument(doc)) { continue; }
              handled = true;
              checkedFiles.push(normalized);
              for (const diag of collectDiagnosticsForDocument(sessions, session, doc)) {
                const sev = severityName(diag.severity);
                if (sevFilter && sev !== sevFilter) { continue; }
                items.push(formatDiagnostic(normalized, diag));
              }
              break;
            } catch {
              // File might belong to another session or not exist.
            }
          }
          if (!handled) { skippedFiles.push(raw); }
        }

        return {
          count: items.length,
          mode: 'on-demand',
          checkedFiles,
          ...(skippedFiles.length > 0 ? { skippedFiles } : {}),
          diagnostics: items,
        };
      },
    },

    {
      name: 'wicker_reindex',
      title: 'Rebuild Wicker Index',
      description: 'Rebuild Wicker indexes and re-query Symfony console discovery (useful after generating new controllers, templates, routes, or Stimulus controllers via terminal commands).',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string' },
          projectCount: { type: 'number' },
        },
        required: ['status', 'projectCount'],
      },
      annotations: { title: 'Rebuild Wicker Index', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async () => {
        await vscode.commands.executeCommand('wicker.reindex');
        return { status: 'reindexed', projectCount: selectSessions().length };
      },
    },
  ];

  const resources: McpResourceDefinition[] = [
    {
      uri: 'wicker://projects',
      name: 'symfony-projects',
      title: 'Symfony Projects Overview',
      description: 'Live overview of all detected Symfony projects, discovery sources, counts, and console timings.',
      mimeType: 'application/json',
      handler: () => buildOverview(),
    },
    {
      uri: 'wicker://routes',
      name: 'symfony-routes',
      title: 'Symfony Routes',
      description: 'All discovered Symfony routes with paths, HTTP methods, controllers, rendered templates, and JSON fields.',
      mimeType: 'application/json',
      handler: () => listRoutesData({ limit: 200 }),
    },
    {
      uri: 'wicker://components',
      name: 'twig-components',
      title: 'Symfony UX Twig & Live Components',
      description: 'All registered Twig Components and Live Components with templates, PHP classes, props, and live actions.',
      mimeType: 'application/json',
      handler: () => listComponentsData({}),
    },
    {
      uri: 'wicker://stimulus',
      name: 'stimulus-controllers',
      title: 'Stimulus Controllers',
      description: 'All registered Stimulus controllers and the templates mounting them.',
      mimeType: 'application/json',
      handler: () => inspectStimulusData(),
    },
    {
      uri: 'wicker://diagnostics',
      name: 'wicker-diagnostics',
      title: 'Live Wicker Diagnostics',
      description: 'Current Wicker diagnostics across open Symfony, Twig, and Stimulus documents.',
      mimeType: 'application/json',
      handler: () => openDiagnosticsData(),
    },
    {
      uri: PROJECT_DASHBOARD_URI,
      name: 'project-dashboard-app',
      title: 'Wicker Project Dashboard UI',
      description: 'Interactive MCP App view for wicker_project_overview.',
      mimeType: 'text/html;profile=mcp-app',
      _meta: { ui: { prefersBorder: true } },
      handler: () => projectDashboardAppHtml(),
    },
    {
      uri: PAGE_GRAPH_URI,
      name: 'page-graph-app',
      title: 'Wicker Page Dependency Graph UI',
      description: 'Interactive MCP App view for wicker_page_dependencies.',
      mimeType: 'text/html;profile=mcp-app',
      _meta: { ui: { prefersBorder: true } },
      handler: () => pageGraphAppHtml(),
    },
  ];

  const resourceTemplates: McpResourceTemplateDefinition[] = [
    {
      uriTemplate: 'wicker://template/{name}',
      name: 'twig-template',
      title: 'Inspect Twig Template',
      description: 'Live inspection of a Twig template by logical name (e.g. wicker://template/task/index.html.twig).',
      mimeType: 'application/json',
      match: (uri) => matchPrefix(uri, 'wicker://template/', 'name'),
      handler: (params) => inspectTemplateData(params['name'] ?? ''),
    },
    {
      uriTemplate: 'wicker://stimulus/{controller}',
      name: 'stimulus-controller',
      title: 'Inspect Stimulus Controller',
      description: 'Live inspection of a Stimulus controller by identifier (e.g. wicker://stimulus/search).',
      mimeType: 'application/json',
      match: (uri) => matchPrefix(uri, 'wicker://stimulus/', 'controller'),
      handler: (params) => inspectStimulusData(params['controller']),
    },
    {
      uriTemplate: 'wicker://route/{name}',
      name: 'symfony-route',
      title: 'Inspect Symfony Route',
      description: 'Live inspection of a Symfony route by route name.',
      mimeType: 'application/json',
      match: (uri) => matchPrefix(uri, 'wicker://route/', 'name'),
      handler: (params) => listRoutesData({ query: params['name'] ?? '', limit: 10 }),
    },
    {
      uriTemplate: 'wicker://controller/{name}',
      name: 'php-controller',
      title: 'Inspect PHP Controller',
      description: 'Live inspection of a Symfony PHP controller class by short name or FQCN.',
      mimeType: 'application/json',
      match: (uri) => matchPrefix(uri, 'wicker://controller/', 'name'),
      handler: (params) => inspectControllerData(params['name']),
    },
  ];

  const prompts: McpPromptDefinition[] = [
    {
      name: 'trace-page',
      title: 'Trace Symfony Page End-to-End',
      description: 'Map a Twig page from its PHP controller and routes through layout inheritance, context variables, Stimulus controllers, and AssetMapper assets.',
      arguments: [{ name: 'template', description: 'Logical Twig template name or project path.', required: true }],
      handler: (args) => ({
        description: `End-to-end trace of ${args['template']}`,
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text: `Trace the Symfony page "${args['template']}" end-to-end using Wicker MCP tools:\n`
              + '1. Call wicker_inspect_template for the template to inspect PHP render callers, extends/includes, blocks, components, and context variables.\n'
              + '2. Call wicker_page_dependencies for the template to trace importmap entrypoints, scripts, stylesheets, and Stimulus controllers.\n'
              + '3. For each PHP controller that renders it, call wicker_inspect_controller to map its routes and dependencies.\n'
              + 'Summarize the full request-to-browser flow clearly with file paths.',
          },
        }],
      }),
    },
    {
      name: 'audit-stimulus-wiring',
      title: 'Audit Stimulus Wiring',
      description: 'Check Stimulus controller declarations against Twig templates for missing members, unused targets/classes/outlets, and broken AssetMapper imports.',
      arguments: [{ name: 'controller', description: 'Optional Stimulus controller identifier to focus on.', required: false }],
      handler: (args) => {
        const scope = args['controller'] ? `for Stimulus controller "${args['controller']}"` : 'across the workspace';
        return {
          description: `Stimulus wiring audit ${scope}`,
          messages: [{
            role: 'user',
            content: {
              type: 'text',
              text: `Audit Stimulus wiring ${scope} using Wicker MCP tools:\n`
                + (args['controller']
                  ? `1. Call wicker_inspect_stimulus with controller "${args['controller']}".\n`
                  : '1. Call wicker_inspect_stimulus to list all Stimulus controllers and mount sites.\n')
                + '2. Call wicker_diagnostics passing the controller file(s) and mounting template file(s) in "files".\n'
                + '3. Report any undeclared bindings, unused static targets/classes/outlets, broken imports, and concrete fixes.',
            },
          }],
        };
      },
    },
    {
      name: 'inspect-route',
      title: 'Inspect Symfony Route & Consumers',
      description: 'Inspect a Symfony route, its PHP action, parameters, rendered template or JSON contract, and every Twig/JS caller.',
      arguments: [{ name: 'route', description: 'Symfony route name (e.g. app_home).', required: true }],
      handler: (args) => ({
        description: `Route inspection for ${args['route']}`,
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text: `Inspect Symfony route "${args['route']}" using Wicker MCP tools:\n`
              + `1. Call wicker_list_routes with query "${args['route']}".\n`
              + `2. Call wicker_find_references with kind="route" and name="${args['route']}".\n`
              + '3. If the action renders a Twig template, call wicker_inspect_template on it. Summarize parameters, response shape, and all consumers.',
          },
        }],
      }),
    },
    {
      name: 'verify-changes',
      title: 'Verify Symfony/Twig Edits',
      description: 'Run Wicker static verification across recently edited files to catch missing templates, unknown Twig callables/blocks, missing route params, or broken Stimulus/AssetMapper wiring.',
      arguments: [{ name: 'files', description: 'Optional comma-separated project-relative file paths.', required: false }],
      handler: (args) => {
        const filesNote = args['files']
          ? `Pass these paths to wicker_diagnostics in "files": ${args['files']}.`
          : 'Call wicker_diagnostics with the project-relative paths you modified (or omit "files" to check open documents).';
        return {
          description: 'Verify edits with Wicker diagnostics',
          messages: [{
            role: 'user',
            content: {
              type: 'text',
              text: `Verify recent Symfony/Twig/Stimulus edits with Wicker:\n1. ${filesNote}\n2. Explain each diagnostic with its root cause and propose minimal fixes.`,
            },
          }],
        };
      },
    },
  ];

  const complete: McpCompletionHandler = (ref, argument) => {
    const prefix = argument.value.toLowerCase();
    const candidates = new Set<string>();
    const active = selectSessions();

    const wantTemplates = (ref.type === 'ref/resource' && ref.uri === 'wicker://template/{name}')
      || (ref.type === 'ref/prompt' && ref.name === 'trace-page' && argument.name === 'template');
    const wantStimulus = (ref.type === 'ref/resource' && ref.uri === 'wicker://stimulus/{controller}')
      || (ref.type === 'ref/prompt' && ref.name === 'audit-stimulus-wiring' && argument.name === 'controller');
    const wantRoutes = (ref.type === 'ref/resource' && ref.uri === 'wicker://route/{name}')
      || (ref.type === 'ref/prompt' && ref.name === 'inspect-route' && argument.name === 'route');
    const wantControllers = ref.type === 'ref/resource' && ref.uri === 'wicker://controller/{name}';

    for (const session of active) {
      if (wantTemplates) {
        for (const name of session.index.allNames()) {
          if (!name.startsWith('@') && name.toLowerCase().includes(prefix)) { candidates.add(name); }
        }
      } else if (wantStimulus) {
        for (const ctrl of stimulusControllers(sessions, session)) {
          if (ctrl.name.toLowerCase().includes(prefix)) { candidates.add(ctrl.name); }
        }
      } else if (wantRoutes) {
        for (const route of session.frontend.routes) {
          if (route.name.toLowerCase().includes(prefix)) { candidates.add(route.name); }
        }
      } else if (wantControllers) {
        for (const ctrl of session.renderSites.index.controllers()) {
          const short = ctrl.className.split('\\').at(-1) ?? ctrl.className;
          if (short.toLowerCase().includes(prefix) || ctrl.className.toLowerCase().includes(prefix)) {
            candidates.add(short);
          }
        }
      }
    }

    const sorted = [...candidates].sort();
    return { values: sorted.slice(0, 50), total: sorted.length, hasMore: sorted.length > 50 };
  };

  return {
    serverInfo,
    instructions: SERVER_INSTRUCTIONS,
    tools,
    resources,
    resourceTemplates,
    prompts,
    complete,
  };
}

function matchPrefix(uri: string, prefix: string, key: string): Readonly<Record<string, string>> | undefined {
  if (!uri.startsWith(prefix) || uri.length <= prefix.length) { return undefined; }
  const raw = uri.slice(prefix.length);
  try {
    return { [key]: decodeURIComponent(raw) };
  } catch {
    return { [key]: raw };
  }
}

function formatDiagnostic(file: string, diag: vscode.Diagnostic): Record<string, unknown> {
  return {
    file,
    line: diag.range.start.line + 1,
    column: diag.range.start.character + 1,
    severity: severityName(diag.severity),
    code: typeof diag.code === 'object' ? String(diag.code.value) : diag.code,
    message: diag.message,
  };
}

function lineAtOffset(source: string, offset: number): number {
  return new LineIndex(source).positionAt(offset).line + 1;
}

function canonicalStimulusKey(name: string): string {
  return stimulusHtmlName(name).replaceAll('_', '-').toLowerCase();
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function clampLimit(value: unknown, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) { return fallback; }
  return Math.max(1, Math.min(max, Math.floor(value)));
}

function severityName(severity: vscode.DiagnosticSeverity): string {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error: return 'error';
    case vscode.DiagnosticSeverity.Warning: return 'warning';
    case vscode.DiagnosticSeverity.Information: return 'information';
    default: return 'hint';
  }
}
