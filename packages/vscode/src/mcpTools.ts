import * as vscode from 'vscode';
import {
  anonymousComponentProps,
  classToProjectPaths,
  componentClassSource,
  liveComponentSource,
  parseTemplateName,
  scanTwigTemplateReferences,
  twigBlocks,
} from '@wicker/core';

import { describeTimings } from './consoleTimings.js';
import {
  controllerDependencies,
  frontendIndex,
  readSourceText,
  routeAction,
  routeConsumers,
  stimulusControllers,
  stimulusSourceOf,
  templatesBinding,
} from './frontendProject.js';
import { describeImportMap } from './importDiagnostics.js';
import { templateEntrypoints } from './loadingChain.js';
import type { McpToolDefinition } from './mcpServer.js';
import { basename } from './paths.js';
import { templateControllers, templateScripts } from './relatedScripts.js';
import { templateStyles } from './relatedStyles.js';
import type { ProjectSession, SessionManager } from './session.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/**
 * Builds Wicker's suite of MCP tools backed directly by the live `SessionManager`.
 * Every tool respects `wicker.enable` and returns project-grounded evidence.
 */
export function createWickerMcpTools(
  sessions: SessionManager,
  diagnostics: vscode.DiagnosticCollection,
): readonly McpToolDefinition[] {
  const selectSessions = (projectFilter?: string): readonly ProjectSession[] => {
    const all = sessions.all();
    if (!projectFilter) { return all; }
    const needle = projectFilter.toLowerCase();
    return all.filter((session) =>
      session.project.root.toLowerCase().includes(needle)
      || basename(session.project.root).toLowerCase() === needle,
    );
  };

  const resolveTemplateIn = (session: ProjectSession, query: string): { name: string; projectPath: string } | undefined => {
    const direct = session.lookup(query);
    if (direct) { return { name: direct.name, projectPath: direct.projectPath }; }
    const byPath = session.index.templatesForProjectPath(query.replaceAll('\\', '/'));
    if (byPath.length > 0) { return { name: byPath[0]!.name, projectPath: byPath[0]!.projectPath }; }
    return undefined;
  };

  return [
    {
      name: 'wicker_project_overview',
      description: 'Overview of all detected Symfony projects in the VS Code workspace: roots, discovery status (console vs config), template/route/component/Stimulus/AssetMapper counts, and console timings.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: READ_ONLY,
      handler: () => {
        const projects = sessions.all().map((session) => {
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
      },
    },

    {
      name: 'wicker_list_routes',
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
      annotations: READ_ONLY,
      handler: (args) => {
        const query = str(args['query'])?.toLowerCase();
        const method = str(args['method'])?.toUpperCase();
        const format = str(args['format'])?.toLowerCase();
        const limit = clampLimit(args['limit'], 50, 200);
        const results: unknown[] = [];

        for (const session of selectSessions(str(args['project']))) {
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
      },
    },

    {
      name: 'wicker_search_templates',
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
      annotations: READ_ONLY,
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
      description: 'Inspect a Twig template by logical name (e.g. "home/index.html.twig" or "@App/card.html.twig") or project path: PHP render callers, extends/includes, extending/including templates, declared blocks, and inferred context variables.',
      inputSchema: {
        type: 'object',
        properties: {
          template: { type: 'string', description: 'Logical Twig template name or project-relative path.' },
          project: { type: 'string', description: 'Optional project root or folder name filter.' },
        },
        required: ['template'],
        additionalProperties: false,
      },
      annotations: READ_ONLY,
      handler: async (args) => {
        const query = str(args['template']);
        if (!query) { throw new Error('Parameter "template" is required.'); }
        for (const session of selectSessions(str(args['project']))) {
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
            contextVariables: variables,
          };
        }
        return { error: `Template "${query}" was not found in any indexed Symfony project.` };
      },
    },

    {
      name: 'wicker_inspect_stimulus',
      description: 'List all Stimulus controllers in the project, or inspect one controller in detail: static targets, values (types & defaults), classes, outlets, actions, lifecycle callbacks, dispatched events, action params, bound routes, and mounting templates.',
      inputSchema: {
        type: 'object',
        properties: {
          controller: { type: 'string', description: 'Optional Stimulus controller identifier (e.g. "search") or file path. Omit to list all controllers.' },
          project: { type: 'string', description: 'Optional project root or folder name filter.' },
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY,
      handler: async (args) => {
        const needle = str(args['controller']);
        if (!needle) {
          const list: unknown[] = [];
          for (const session of selectSessions(str(args['project']))) {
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

        for (const session of selectSessions(str(args['project']))) {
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
      },
    },

    {
      name: 'wicker_list_components',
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
      annotations: READ_ONLY,
      handler: async (args) => {
        const query = str(args['query'])?.toLowerCase();
        const liveOnly = args['liveOnly'] === true;
        const results: unknown[] = [];

        for (const session of selectSessions(str(args['project']))) {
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
      },
    },

    {
      name: 'wicker_page_dependencies',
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
      annotations: READ_ONLY,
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
      description: 'List Symfony PHP controllers or inspect one by class name or project path: constructor/property dependencies, action methods, routes, rendered Twig templates, and JSON response fields.',
      inputSchema: {
        type: 'object',
        properties: {
          controller: { type: 'string', description: 'Optional controller class name (short or FQCN) or project path. Omit to list all controllers.' },
          project: { type: 'string', description: 'Optional project root or folder name filter.' },
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY,
      handler: (args) => {
        const needle = str(args['controller'])?.toLowerCase();
        const results: unknown[] = [];

        for (const session of selectSessions(str(args['project']))) {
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
            if (needle && !ctrl.className.toLowerCase().includes(needle)
              && shortName.toLowerCase() !== needle
              && !ctrl.projectPath.toLowerCase().includes(needle)) { continue; }

            const routes = session.frontend.routes.filter((r) => {
              const target = routeAction(sessions, session, r);
              return target?.projectPath === ctrl.projectPath && target.action.className === ctrl.className;
            });
            const deps = needle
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
              ...(needle ? {
                dependencies: deps,
                actions: fileActions,
                routes: routes.map((r) => ({ name: r.name, methods: r.methods, path: r.path })),
              } : {}),
            });
          }
        }
        return { count: results.length, controllers: results };
      },
    },

    {
      name: 'wicker_twig_callables',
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
      annotations: READ_ONLY,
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
      name: 'wicker_diagnostics',
      description: 'Return current live Wicker diagnostics across open documents (missing templates, unknown Twig filters/functions/blocks, missing route parameters, broken AssetMapper imports, unknown/unused Stimulus members, and Live Component issues).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional substring filter matching file path.' },
          severity: { type: 'string', enum: ['error', 'warning', 'information', 'hint'], description: 'Optional severity filter.' },
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY,
      handler: (args) => {
        const pathFilter = str(args['path'])?.replaceAll('\\', '/').toLowerCase();
        const sevFilter = str(args['severity'])?.toLowerCase();
        const items: unknown[] = [];

        diagnostics.forEach((uri, list) => {
          const normalized = uri.fsPath.replaceAll('\\', '/');
          if (pathFilter && !normalized.toLowerCase().includes(pathFilter)) { return; }
          for (const diag of list) {
            const sev = severityName(diag.severity);
            if (sevFilter && sev !== sevFilter) { continue; }
            items.push({
              file: normalized,
              line: diag.range.start.line + 1,
              column: diag.range.start.character + 1,
              severity: sev,
              code: typeof diag.code === 'object' ? String(diag.code.value) : diag.code,
              message: diag.message,
            });
          }
        });
        return { count: items.length, diagnostics: items };
      },
    },

    {
      name: 'wicker_reindex',
      description: 'Rebuild Wicker indexes and re-query Symfony console discovery (useful after generating new controllers, templates, routes, or Stimulus controllers via terminal commands).',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async () => {
        await vscode.commands.executeCommand('wicker.reindex');
        return { status: 'reindexed', projectCount: sessions.all().length };
      },
    },
  ];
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
