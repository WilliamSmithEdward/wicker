import * as vscode from 'vscode';
import { ACTION_OPTIONS, COMMON_EVENTS, EVENT_TARGETS, KEY_FILTERS,
  cssImports, cssUrls, importSpecifiers, joinProjectPath, phpRouteCalls, resolveRelativeImport, responseAccessAt,
  stimulusCallbackOwners, stimulusGeneratedMembers, stimulusHtmlName, stimulusIdentifier,
  type FrontendReference, type OffsetRange, type ResponseField, type StimulusMember, type StimulusValue,
  type SymfonyRoute } from '@wicker/core';
import { basename, enginePathOf, inIgnoredDirectory } from './paths.js';
import { LineIndex, rangeOf } from './ranges.js';
import type { ProjectSession, SessionManager } from './session.js';
import { fetchValuesOf, frontendIndex, generatedAliasPath, readDocumentText, readSourceText, resolveSpecifier, routeAction, routeConsumers, scanOf, stimulusMemberName, stimulusSourceOf } from './frontendProject.js';
import { escapeMarkdown, fileLink, fileLinkList, hoverMarkdown, iconForLabel, inlineCode } from './hoverFormat.js';
import { OutletQueries } from './outletQueries.js';
import { StimulusControllerQueries } from './stimulusControllerQueries.js';
import type { FrontendTarget as Target, FrontendCandidate as Candidate, FrontendQuery as Query, StimulusDocSection } from './frontendQueries.js';

export class FrontendProvider implements vscode.CompletionItemProvider, vscode.DefinitionProvider, vscode.HoverProvider, vscode.ReferenceProvider {
  private readonly outlets: OutletQueries;
  private readonly stimulusControllers: StimulusControllerQueries;
  constructor(private readonly sessions: SessionManager) {
    this.outlets = new OutletQueries(sessions);
    this.stimulusControllers = new StimulusControllerQueries(sessions);
  }

  async provideCompletionItems(document: vscode.TextDocument, position: vscode.Position, token?: vscode.CancellationToken): Promise<vscode.CompletionItem[] | undefined> {
    if (token?.isCancellationRequested) { return undefined; }
    const query = await this.query(document, position);
    if (token?.isCancellationRequested) { return undefined; }
    return query && [...new Map(query.candidates.map((candidate) => [candidate.name, candidate])).values()].map((candidate) => {
      const item = new vscode.CompletionItem(candidate.name, candidate.kind);
      item.range = rangeOf(document, query.range);
      item.detail = candidate.label;
      if (candidate.insertText !== undefined) { item.insertText = candidate.insertText; }
      if (candidate.documentation) { item.documentation = stimulusDocumentation(candidate.documentation, candidate.docSection ?? query.docSection); }
      return item;
    });
  }
  provideDefinition(document: vscode.TextDocument, position: vscode.Position, token?: vscode.CancellationToken): Promise<vscode.LocationLink[] | undefined> {
    return this.answer(document, position, token, async (session, query) => {
      // An empty path marks a candidate that exists only to be completed: an
      // event name or an action option is Stimulus vocabulary, not a project
      // symbol, so there is nowhere to go.
      const matches = [...query.candidates.filter((candidate) => candidate.name === query.name && candidate.projectPath !== ''),
        ...query.targets ?? []];
      const links: vscode.LocationLink[] = [];
      const lineCache = new Map<string, LineIndex | undefined>();
      for (const target of matches) {
        if (token?.isCancellationRequested) { return undefined; }
        const uri = session.uriOf(target.projectPath);
        if (!this.sessions.owns(session, target.projectPath) || inIgnoredDirectory(target.projectPath)) { continue; }
        // File-level links (assets, stylesheets, Stimulus controllers, templates)
        // need only a stat check, avoiding openTextDocument() on binary or huge assets.
        if (target.range.start === 0 && target.range.end === 0) {
          const stat = await session.fileSystem.stat(joinProjectPath(session.project.root, target.projectPath));
          if (stat?.type !== 'file') { continue; }
          const zero = new vscode.Range(0, 0, 0, 0);
          links.push({ originSelectionRange: rangeOf(document, query.range), targetUri: uri,
            targetRange: zero, targetSelectionRange: zero });
          continue;
        }
        let lineIndex: LineIndex | undefined;
        if (lineCache.has(target.projectPath)) {
          lineIndex = lineCache.get(target.projectPath);
        } else {
          const text = await readSourceText(session, target.projectPath);
          lineIndex = text === undefined ? undefined : new LineIndex(text);
          lineCache.set(target.projectPath, lineIndex);
        }
        if (lineIndex === undefined) { continue; }
        const targetRange = lineIndex.rangeOf(target.range);
        links.push({ originSelectionRange: rangeOf(document, query.range), targetUri: uri,
          targetRange, targetSelectionRange: targetRange });
      }
      return links;
    });
  }
  async provideHover(document: vscode.TextDocument, position: vscode.Position, token?: vscode.CancellationToken): Promise<vscode.Hover | undefined> {
    if (token?.isCancellationRequested) { return undefined; }
    const query = await this.query(document, position);
    if (!query || token?.isCancellationRequested) { return undefined; }
    const candidates = query.candidates.filter((candidate) => candidate.name === query.name);
    if (!candidates.length && !query.routes?.length && !query.documentation) { return undefined; }

    const session = this.sessions.sessionFor(document);
    const content = hoverMarkdown();

    if (query.routes?.length) {
      if (session === undefined) { return undefined; }
      const sections: string[] = [];
      for (const route of query.routes) {
        const lines: string[] = [
          `$(globe) **${escapeMarkdown(route.methods)}** ${inlineCode(route.path)}`,
          `${inlineCode(route.name)} · ${inlineCode(route.controller)}`,
        ];
        const action = routeAction(this.sessions, session, route)?.action;
        const details: string[] = [];
        if (route.parameters.length) {
          const params = route.parameters.map((parameter) =>
            inlineCode(`{${parameter.name}}`
              + (parameter.required ? '' : ` = ${parameter.default ?? ''}`)
              + (parameter.requirement === undefined ? '' : ` (${parameter.requirement})`)),
          ).join(', ');
          details.push(`**Parameters:** ${params}`);
        }
        if (action?.fields.length) {
          details.push(`**JSON fields:** ${action.fields.map((field) => inlineCode(field.name)).join(', ')}`);
        }
        if (action?.templates.length) {
          details.push(`**Renders:** ${action.templates.map((tpl) => inlineCode(tpl)).join(', ')}`);
        }
        if (details.length) {
          lines.push('---', details.join('\n\n'));
        }
        const consumers = [...new Set(routeConsumers(this.sessions, session, route).map((use) => use.projectPath))];
        if (consumers.length) {
          lines.push('---', `**Used in:**\n${fileLinkList(session, consumers)}\n\n*Use Find All References to open consumers.*`);
        }
        sections.push(lines.join('\n\n'));
      }
      content.appendMarkdown(sections.join('\n\n---\n\n'));
    } else if (candidates.length && !query.markdown) {
      const blocks = candidates.map((candidate) => {
        const icon = iconForLabel(candidate.label);
        const pathLine = candidate.projectPath
          ? (session ? fileLink(session, candidate.projectPath) : inlineCode(candidate.projectPath))
          : '';
        return pathLine
          ? `${icon} **${escapeMarkdown(candidate.label)}**\n\n${pathLine}`
          : `${icon} **${escapeMarkdown(candidate.label)}**`;
      });
      content.appendMarkdown(blocks.join('\n\n'));
    }

    const explanation = query.documentation ?? candidates.find((candidate) => candidate.documentation)?.documentation;
    const docSection = query.docSection ?? candidates.find((candidate) => candidate.docSection)?.docSection;
    if (explanation) {
      const formatted = stimulusDocumentation(explanation, docSection, query.markdown === true);
      if (content.value) {
        content.appendMarkdown(`\n\n---\n\n${formatted.value}`);
      } else {
        content.appendMarkdown(formatted.value);
      }
    }
    return new vscode.Hover(content, rangeOf(document, query.range));
  }
  provideReferences(document: vscode.TextDocument, position: vscode.Position, context: vscode.ReferenceContext, token?: vscode.CancellationToken): Promise<vscode.Location[] | undefined> {
    return this.answer(document, position, token, async (session, query) => {
      if (!query.routes?.length && !query.outlet && !query.references?.length) { return undefined; }
      const targets: Target[] = query.references ? [...query.references]
        : query.outlet ? this.outlets.references(session, query.outlet)
          : query.routes!.flatMap((route) => routeConsumers(this.sessions, session, route).map((use) => ({ ...use, label: '' })));
      if (context.includeDeclaration) { targets.push(...query.declarations ?? query.candidates.filter((candidate) => candidate.name === query.name)); }
      const locations = new Map<string, vscode.Location>();
      const lineCache = new Map<string, LineIndex | undefined>();
      for (const target of targets) {
        if (token?.isCancellationRequested) { return undefined; }
        if (!this.sessions.owns(session, target.projectPath) || inIgnoredDirectory(target.projectPath)) { continue; }
        let lineIndex: LineIndex | undefined;
        if (lineCache.has(target.projectPath)) {
          lineIndex = lineCache.get(target.projectPath);
        } else {
          const text = await readSourceText(session, target.projectPath);
          lineIndex = text === undefined ? undefined : new LineIndex(text);
          lineCache.set(target.projectPath, lineIndex);
        }
        if (lineIndex === undefined) { continue; }
        const uri = session.uriOf(target.projectPath);
        const location = new vscode.Location(uri, lineIndex.rangeOf(target.range));
        locations.set(`${uri.toString()}:${target.range.start}`, location);
      }
      return [...locations.values()];
    });
  }

  /**
   * An answer read against the document and project as they are now, and
   * dropped if either moved on while the files it names were being opened:
   * opening a file can reindex, and a stale answer would point into text that
   * is no longer there.
   */
  private async answer<T>(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken | undefined,
    read: (session: ProjectSession, query: Query) => Promise<T | undefined>): Promise<T | undefined> {
    if (token?.isCancellationRequested) { return undefined; }
    const session = this.sessions.sessionFor(document), version = document.version;
    if (!session) { return undefined; }
    const query = await this.query(document, position);
    if (!query || token?.isCancellationRequested) { return undefined; }
    const result = await read(session, query);
    return !token?.isCancellationRequested && this.sessions.sessionFor(document) === session && document.version === version ? result : undefined;
  }

  private async query(document: vscode.TextDocument, position: vscode.Position): Promise<Query | undefined> {
    const session = this.sessions.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    if (!session || !path) { return undefined; }
    const source = readDocumentText(document);
    if (source === undefined) { return undefined; }
    const version = document.version, offset = document.offsetAt(position);
    const twig = path.endsWith('.twig');
    const scan = scanOf(session, path, source, twig);
    const refs = scan.references.filter((ref) => offset >= ref.range.start && offset <= ref.range.end ||
      ref.selector && offset >= ref.selector.range.start && offset <= ref.selector.range.end);
    const ref = refs.at(-1);
    // Between the braces of a route call, at a key that is not there yet:
    // nothing since the last comma has reached its colon.
    const call = ref === undefined && twig ? scan.routeCalls.find((entry) => entry.arguments !== undefined &&
      offset >= entry.arguments.start && offset <= entry.arguments.end &&
      !(source.slice(entry.arguments.start, offset).split(',').at(-1) ?? '').includes(':')) : undefined;
    let query: Query | undefined;
    if (path.endsWith('.php')) {
      query = this.phpRouteQuery(session, source, offset) ?? this.actionQuery(session, path, offset);
    } else if (ref?.kind === 'route') {
      const routes = session.frontend.routes.filter((route) => route.name === ref.name);
      query = this.routeQuery(session, session.frontend.routes, ref.name, ref.range);
      query.routes = routes;
    } else if (ref?.kind === 'routeParameter' && ref.route !== undefined) {
      const route = ref.route;
      const passing = scan.routeCalls.find((entry) => entry.name === route && entry.arguments !== undefined &&
        ref.range.start >= entry.arguments.start && ref.range.end <= entry.arguments.end);
      query = this.routeParameterQuery(session, route, ref.name, ref.range, passing?.keys ?? []);
    } else if (call?.arguments !== undefined) {
      const start = offset - (/\w*$/.exec(source.slice(call.arguments.start, offset))?.[0].length ?? 0);
      query = this.routeParameterQuery(session, call.name, source.slice(start, offset), { start, end: offset }, call.keys ?? []);
    } else if (ref?.kind === 'actionParam') {
      query = this.actionParamQuery(session, ref);
    } else if (ref && ['event', 'keyFilter', 'eventTarget', 'actionOption'].includes(ref.kind)) {
      query = descriptorQuery(ref);
      if (ref.kind === 'event') { query.candidates.push(...this.dispatchedEvents(session)); }
    } else if (ref?.kind === 'asset' || ref?.kind === 'entrypoint') {
      query = this.assetQuery(session, ref);
    } else if (ref?.kind === 'url') {
      const route = frontendIndex(this.sessions, session).resolve(ref, session.frontend.routes);
      if (route) { query = this.routeQuery(session, [route], ref.name, ref.range, true); }
    } else if (ref && twig) {
      if (ref.kind === 'outlet') {
        query = await this.outlets.twig(session, ref, offset);
        if (query && !ref.controller && offset < query.range.start) {
          const name = query.outlet!.controller;
          query = await this.stimulusQuery(session, { kind: 'controller', name, range: { start: ref.range.start, end: ref.range.start + name.length } }, offset);
        }
      } else { query = await this.stimulusQuery(session, ref, offset); }
    } else {
      const value = fetchValuesOf(session, path, source, scan).find((entry) => offset >= entry.range.start && offset <= entry.range.end);
      if (value) {
        const routes = frontendIndex(this.sessions, session).routesForValue(path, value.name, session.frontend.routes, session.frontend.controllers);
        if (routes.length) { query = this.routeQuery(session, routes, source.slice(value.range.start, value.range.end), value.range, true); }
      }
      const access = responseAccessAt(source, offset, twig);
      if (access) {
        const index = frontendIndex(this.sessions, session);
        const routes = access.endpoint.kind === 'stimulus-value'
          ? index.routesForValue(path, access.endpoint.name, session.frontend.routes, session.frontend.controllers)
          : [index.resolve(access.endpoint, session.frontend.routes)].filter((route): route is SymfonyRoute => !!route);
        const actions = routes.map((route) => routeAction(this.sessions, session, route));
        const sets = actions.map((action) => {
          let fields: readonly ResponseField[] = action?.action.fields ?? [];
          for (const part of access.path) { fields = fields.find((field) => field.name === part)?.fields ?? []; }
          return fields;
        });
        const candidates = (sets[0] ?? []).filter((field) => /^[a-zA-Z_$][\w$]*$/.test(field.name) && sets.every((set) => set.some((entry) => entry.name === field.name)))
          .flatMap((field) => actions.flatMap((action, i): Candidate[] => action ? [{ name: field.name,
            projectPath: action.projectPath, range: sets[i]!.find((entry) => entry.name === field.name)!.range,
            label: `JSON response · ${routes[i]!.name}`, kind: vscode.CompletionItemKind.Field }] : []));
        query = { name: access.name, range: access.range, candidates };
      }
      if (!query && /\.[jt]s$/.test(path)) { query = this.importQuery(session, path, source, offset); }
      if (!query && /\.[jt]s$/.test(path)) { query = await this.outlets.javascript(session, path, source, offset); }
      if (!query && path.endsWith('.css')) { query = this.stylesheetQuery(session, path, source, offset); }
      if (!query && /\.[jt]s$/.test(path) && stimulusIdentifier(path) !== undefined) { query = this.callbackQuery(session, path, source, offset); }
      if (!query && /\.[jt]s$/.test(path)) { query = this.stimulusControllers.query(session, path, source, offset); }
      if (/\.[jt]s$/.test(path)) { query = this.withGeneratedMembers(session, path, source, offset, query); }
    }
    return this.sessions.sessionFor(document) === session && document.version === version ? query : undefined;
  }

  /**
   * An action parameter, which declares nothing anywhere.
   *
   * Stimulus collects `data-<controller>-<name>-param` onto `event.params`, so
   * the name is invented in the template and read in the handler with nothing
   * connecting the two. There is no declaration to navigate to and none to
   * complete from, so the only honest thing to offer is what it becomes.
   */
  private actionParamQuery(session: ProjectSession, ref: FrontendReference): Query | undefined {
    const controllers = session.frontend.controllers
      .filter((entry) => this.sessions.owns(session, entry.projectPath));
    const controller = controllers.filter((entry) => ref.name.startsWith(`${entry.name}-`))
      .sort((a, b) => b.name.length - a.name.length)[0];
    if (!controller) { return undefined; }

    const parameter = ref.name.slice(controller.name.length + 1)
      .replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());
    return { name: ref.name, range: ref.range, candidates: [], docSection: 'actions',
      documentation: `A handler in ${controller.name} reads this as event.params.${parameter}. `
        + 'Action parameters are declared nowhere, so the name here and the name in the handler must simply agree.' };
  }

  /**
   * What a stylesheet points at, through `@import` or `url()`.
   *
   * AssetMapper rewrites both to hashed URLs when it serves the sheet, so a
   * path that resolves to nothing becomes a missing image or font with no
   * error anywhere. Both are resolved relative to the stylesheet.
   */
  private stylesheetQuery(session: ProjectSession, path: string, source: string, offset: number): Query | undefined {
    const found = [...cssImports(source), ...cssUrls(source)]
      .find((entry) => offset >= entry.range.start && offset <= entry.range.end);
    if (!found) { return undefined; }

    const target = resolveSpecifier(this.sessions, session, path, found.specifier);
    if (target === undefined) { return { name: found.specifier, range: found.range, candidates: [] }; }

    return { name: found.specifier, range: found.range, candidates: [{
      name: found.specifier, projectPath: target.replace(/[?#].*$/, ''), range: { start: 0, end: 0 },
      label: `Stylesheet reference · ${target}`, kind: vscode.CompletionItemKind.File,
    }] };
  }

  /**
   * A callback method, and the declaration that makes Stimulus call it.
   *
   * Nothing in the project calls `urlValueChanged()`. Stimulus finds it by
   * name because `url` is a declared value, so the two are connected by a
   * spelling convention and by nothing else. Rename the declaration without
   * the callback and the method is simply never called again, silently.
   */
  private callbackQuery(session: ProjectSession, path: string, source: string, offset: number): Query | undefined {
    const owner = stimulusCallbackOwners(stimulusSourceOf(session, path, source)).find((entry) =>
      offset >= entry.callback.range.start && offset <= entry.callback.range.end);
    if (!owner) { return undefined; }

    const article = owner.reason === 'changed' ? 'changes' : owner.reason;
    const docSection: StimulusDocSection = owner.kind === 'value' ? 'values' : 'targets';
    return {
      name: owner.callback.name, range: owner.callback.range, docSection,
      references: this.stimulusControllers.memberReferences(session, path, source, owner.kind, owner.declaration.name),
      declarations: [{ projectPath: path, range: owner.declaration.range, label: `Stimulus ${owner.kind} · ${owner.declaration.name}` }],
      candidates: [{
        name: owner.callback.name, projectPath: path, range: owner.declaration.range,
        label: `Stimulus ${owner.kind} callback · ${owner.declaration.name}`,
        kind: vscode.CompletionItemKind.Method,
        docSection,
        documentation: `Stimulus calls this when the ${owner.kind} "${owner.declaration.name}" ${article}. `
          + 'It is connected by name only: renaming the declaration without renaming this method stops it running.',
      }],
    };
  }

  /**
   * The properties Stimulus generates, offered where `this.` is being read.
   *
   * `statusUrlValue`, `hasBusyClass` and `outputTarget` are declared nowhere:
   * Stimulus creates them at runtime from `static values`, `classes` and
   * `targets`. To every other tool they are unknown properties, so a typo in
   * one is silent until the page runs.
   *
   * Added to an existing query rather than replacing it, because the outlet
   * query answers the same position with better explanations for its own
   * members and would otherwise be the only kind offered in a controller that
   * declares both.
   */
  private withGeneratedMembers(session: ProjectSession, path: string, source: string,
    offset: number, query: Query | undefined): Query | undefined {
    const owned = session.frontend.controllers.some((controller) => controller.projectPath === path &&
      this.sessions.owns(session, controller.projectPath));
    if (!owned) { return query; }

    const info = stimulusSourceOf(session, path, source);
    const access = info.accesses.find((entry) => entry.receiver === undefined &&
      offset >= entry.range.start && offset <= entry.range.end);
    if (!access) { return query; }

    const generated = stimulusGeneratedMembers(info);
    const candidates: Candidate[] = generated.map((member) => ({
      name: member.name, projectPath: path, range: member.declaration.range,
      label: `Stimulus ${member.kind} · ${member.declaration.name}`,
      kind: vscode.CompletionItemKind.Property,
      docSection: memberDocSection(member.kind),
      // The declaration is in this same file, so the useful sentence is what
      // the property is rather than where it lives.
      documentation: [
        `Generated by Stimulus from the ${member.kind} "${member.declaration.name}".`,
        ...(member.kind === 'class'
          ? [`"${member.declaration.name}" is a logical Stimulus CSS class slot, not a literal CSS class name. Check this.has${capitalize(member.declaration.name)}Class before reading this.${member.declaration.name}Class when optional.`]
          : typeNote(member.declaration)),
      ].join('\n\n'),
    }));
    if (!candidates.length) { return query; }

    const matched = generated.find((member) => member.name === access.name);
    const memberRefs = matched && matched.kind !== 'outlet'
      ? {
          references: this.stimulusControllers.memberReferences(session, path, source, matched.kind, matched.declaration.name),
          declarations: [{ projectPath: path, range: matched.declaration.range, label: `Stimulus ${matched.kind} · ${matched.declaration.name}` }],
        }
      : {};

    if (query === undefined) {
      return { name: access.name, range: access.range, candidates, ...memberRefs };
    }
    query.candidates.push(...candidates.filter((candidate) =>
      !query.candidates.some((existing) => existing.name === candidate.name)));
    if (query.references === undefined && memberRefs.references !== undefined) {
      query.references = memberRefs.references;
      query.declarations = memberRefs.declarations;
    }
    return query;
  }

  /**
   * Events the project's own controllers emit.
   *
   * `this.dispatch('added')` in `cart_controller.js` emits `cart:added`, and a
   * listener binds that composed name in a data-action. Nothing in either file
   * mentions the other, so this is the only place the two meet.
   *
   * Read from the index, which already holds a parsed source per file, so a
   * keystroke costs a lookup rather than re-reading every controller.
   */
  private dispatchedEvents(session: ProjectSession): Candidate[] {
    const index = frontendIndex(this.sessions, session);
    // The registered identifier, not one derived from the path: a controller's
    // name depends on which configured directory it sits under, and its
    // project path does not carry that.
    return session.frontend.controllers
      .filter((controller) => this.sessions.owns(session, controller.projectPath))
      .flatMap((controller) => {
        const file = index.get(controller.projectPath);
        if (!file?.stimulus) { return []; }
        // Only the calls whose event name is composable. A dispatch overriding
        // the prefix names an event this cannot work out.
        return file.stimulus.dispatches.filter((entry) => entry.defaultPrefix).map((entry) => ({
          name: `${controller.name}:${entry.name}`, projectPath: controller.projectPath, range: entry.range,
          label: `Dispatched by ${controller.name}`, kind: vscode.CompletionItemKind.Event,
        }));
      });
  }

  /**
   * Where an import specifier points.
   *
   * Nothing bundles these: the browser resolves them against the importmap the
   * page ships. A relative specifier resolves against the importing file, and
   * anything else has to be a key of `importmap.php`, which is also the only
   * way to alias a path and avoid climbing out through `../../..`.
   */
  private importQuery(session: ProjectSession, path: string, source: string, offset: number): Query | undefined {
    const found = importSpecifiers(source).find((entry) => offset >= entry.range.start && offset <= entry.range.end);
    if (!found) { return undefined; }

    const candidates: Candidate[] = session.assets.importMap
      .flatMap((entry) => entry.projectPath === undefined ? [] : [{
        name: entry.specifier, projectPath: entry.projectPath, range: { start: 0, end: 0 },
        label: `Importmap${entry.entrypoint ? ' entrypoint' : ''} · ${entry.projectPath}`,
        kind: vscode.CompletionItemKind.Module,
      }]);

    // A relative specifier names a file directly, so it is navigable without
    // appearing in the importmap at all.
    const relative = resolveRelativeImport(path, found.specifier);
    if (relative !== undefined) {
      candidates.push({ name: found.specifier, projectPath: relative, range: { start: 0, end: 0 },
        label: `Relative import · ${relative}`, kind: vscode.CompletionItemKind.File });
    }

    // An alias the project generates is in no file, so it is reached by what
    // it names rather than by an entry, and said to be.
    const generated = candidates.some((entry) => entry.name === found.specifier)
      ? undefined : generatedAliasPath(this.sessions, session, found.specifier);
    if (generated !== undefined) {
      candidates.push({ name: found.specifier, projectPath: generated, range: { start: 0, end: 0 },
        label: `Generated importmap alias · ${generated}`, kind: vscode.CompletionItemKind.Module,
        documentation: 'This project replaces the service that reads importmap.php, so its import map holds entries the file does not. '
          + 'The alias is followed to the mapped asset whose logical path it names.' });
    }

    return { name: found.specifier, range: found.range, candidates };
  }

  /**
   * Logical asset names, or the entrypoints the importmap declares.
   *
   * Two different vocabularies. `asset()` takes a logical path, which is a
   * file's position within a configured root. `importmap()` takes a key of
   * `importmap.php` that was declared an entrypoint. Offering one where the
   * other belongs would suggest names that resolve to nothing.
   */
  private assetQuery(session: ProjectSession, ref: FrontendReference): Query {
    const { map, importMap } = session.assets;
    if (ref.kind === 'entrypoint') {
      const declared: Candidate[] = importMap
        .filter((entry) => entry.entrypoint && entry.projectPath !== undefined)
        .map((entry) => ({ name: entry.specifier, projectPath: entry.projectPath!,
          range: { start: 0, end: 0 }, label: 'Importmap entrypoint',
          kind: vscode.CompletionItemKind.Module }));
      // A generated alias is in no file to be offered from, but the one
      // written here can still be followed to the asset it names.
      const generated = declared.some((entry) => entry.name === ref.name)
        ? undefined : generatedAliasPath(this.sessions, session, ref.name);
      return { name: ref.name, range: ref.range, candidates: generated === undefined ? declared : [...declared, {
        name: ref.name, projectPath: generated, range: { start: 0, end: 0 },
        label: `Generated importmap entrypoint · ${generated}`, kind: vscode.CompletionItemKind.Module }] };
    }
    return { name: ref.name, range: ref.range, candidates: map.logicalPaths().flatMap((logicalPath) => {
      const asset = map.lookup(logicalPath);
      // Opening the file is the useful destination; a logical path names no
      // position inside it.
      return asset ? [{ name: logicalPath, projectPath: asset.projectPath, range: { start: 0, end: 0 },
        label: `Mapped asset · ${asset.projectPath}`, kind: vscode.CompletionItemKind.File }] : [];
    }) };
  }

  /** The route a PHP action answers, when the cursor is inside the action. */
  private actionQuery(session: ProjectSession, path: string, offset: number): Query | undefined {
    const routes = session.frontend.routes.filter((route) => {
      const found = routeAction(this.sessions, session, route);
      return found?.projectPath === path && offset >= found.action.range.start && offset <= found.action.range.end;
    });
    return routes.length ? this.routeQuery(session, routes, routes[0]!.name, { start: offset, end: offset }) : undefined;
  }

  /**
   * A route named in PHP, or a parameter passed to it.
   *
   * `redirectToRoute()` and `generateUrl()` take the two arguments a
   * template's `path()` takes, so they get the same answers: the name
   * completes, navigates and explains itself, and the array's keys complete
   * from the route's placeholders.
   */
  private phpRouteQuery(session: ProjectSession, source: string, offset: number): Query | undefined {
    for (const call of phpRouteCalls(source)) {
      if (offset >= call.nameRange.start && offset <= call.nameRange.end) {
        const query = this.routeQuery(session, session.frontend.routes, call.name, call.nameRange);
        query.routes = session.frontend.routes.filter((route) => route.name === call.name || route.canonical === call.name);
        return query;
      }
      const key = call.parameters.find((parameter) => offset >= parameter.range.start && offset <= parameter.range.end);
      if (key) { return this.routeParameterQuery(session, call.name, key.name, key.range, call.keys ?? []); }
      if (call.arguments !== undefined && offset >= call.arguments.start && offset <= call.arguments.end) {
        // A key position: nothing since the last comma has reached its arrow.
        const since = source.slice(call.arguments.start, offset).split(',').at(-1) ?? '';
        if (since.includes('=>')) { return undefined; }
        const typed = /['"]?(\w*)$/.exec(since)?.[1] ?? '';
        return this.routeParameterQuery(session, call.name, typed, { start: offset - typed.length, end: offset }, call.keys ?? []);
      }
    }
    return undefined;
  }

  /**
   * The placeholders a route call can fill, and what each one is.
   *
   * A key the route does not declare is not wrong, since Symfony appends it
   * as a query string, so it is explained rather than refused. Navigation
   * goes to the action, which is where the value ends up.
   */
  private routeParameterQuery(session: ProjectSession, routeName: string, name: string, range: OffsetRange,
    present: readonly string[]): Query {
    const routes = session.frontend.routes.filter((route) => route.name === routeName || route.canonical === routeName);
    const candidates = routes.flatMap((route): Candidate[] => {
      const action = routeAction(this.sessions, session, route);
      return route.parameters.filter((parameter) => parameter.name === name || !present.includes(parameter.name))
        .map((parameter) => ({
          name: parameter.name, projectPath: action?.projectPath ?? '', range: action?.action.range ?? { start: 0, end: 0 },
          label: `Route parameter · ${parameter.required ? 'required' : `optional, default ${parameter.default ?? ''}`}`,
          kind: vscode.CompletionItemKind.Property,
          documentation: `Fills {${parameter.name}} in ${route.path}`
            + (parameter.requirement === undefined ? '.' : `, which must match ${parameter.requirement}.`),
        }));
    });
    const stray = name.length > 0 && routes.length > 0 && !candidates.some((candidate) => candidate.name === name);
    return { name, range, candidates,
      ...(stray ? { documentation: `"${name}" is no placeholder of ${routeName}, so it is appended to the URL as a query string.` } : {}) };
  }

  private routeQuery(session: ProjectSession, routes: readonly SymfonyRoute[], name: string, range: OffsetRange, useLabel = false): Query {
    return { name, range, routes, targets: routes.filter((route) => useLabel || route.name === name).flatMap((route) => {
      const action = routeAction(this.sessions, session, route);
      return (action?.action.templates ?? []).flatMap((name): Target[] => {
        const template = session.lookup(name);
        return template && this.sessions.owns(session, template.projectPath)
          ? [{ projectPath: template.projectPath, range: { start: 0, end: 0 }, label: `Renders ${name}` }] : [];
      });
    }), candidates: routes.flatMap((route): Candidate[] => {
      const action = routeAction(this.sessions, session, route);
      return action ? [{ name: useLabel ? name : route.name, projectPath: action.projectPath, range: action.action.range,
        label: `${route.methods} ${route.path}`, kind: vscode.CompletionItemKind.Reference }] : [];
    }) };
  }
  private async stimulusQuery(session: ProjectSession, ref: FrontendReference, offset: number): Promise<Query> {
    const controllers = session.frontend.controllers.filter((controller) => this.sessions.owns(session, controller.projectPath));
    if (ref.kind === 'controller') {
      const query: Query = { name: ref.name, range: ref.range, docSection: 'controllers', candidates: controllers.map((controller) => ({ ...controller,
        range: { start: 0, end: 0 }, label: `Stimulus controller · ${controller.projectPath}`, kind: vscode.CompletionItemKind.Class })) };
      // An unregistered name looks exactly like a registered one in the markup,
      // and Stimulus says nothing either way.
      const reason = controllers.some((entry) => entry.name === ref.name)
        ? undefined : unresolvedReason('controller', undefined, undefined, ref.name);
      return ref.name.length > 0 && reason ? { ...query, documentation: reason } : query;
    }
    const split = stimulusMemberName(ref, controllers);
    const { controllerName, name, range, html } = split;
    // The controller's own half of the attribute answers as the controller.
    if (html && controllerName !== undefined && offset <= ref.range.start + controllerName.length) {
      return this.stimulusQuery(session, { kind: 'controller', name: controllerName,
        range: { start: ref.range.start, end: ref.range.start + controllerName.length } }, offset);
    }
    const controller = controllers.find((entry) => entry.name === controllerName);
    const candidates: Candidate[] = [];
    if (controller) {
      const text = await readSourceText(session, controller.projectPath);
      if (text !== undefined) {
        const info = stimulusSourceOf(session, controller.projectPath, text);
        const members = ref.kind === 'action' ? info.actions : ref.kind === 'target' ? info.targets
          : ref.kind === 'class' ? info.classes : info.values;
        candidates.push(...members.map((member) => ({ name: html ? stimulusHtmlName(member.name) : member.name,
          projectPath: controller.projectPath, range: member.range, label: `Stimulus ${ref.kind} · ${controller.name}`,
          kind: ref.kind === 'action' ? vscode.CompletionItemKind.Method : vscode.CompletionItemKind.Property,
          ...explain(ref, controller.name, controller.projectPath, member) })));
      }
    }
    // A binding that resolves explains itself through the member it found.
    // One that does not would otherwise say nothing at all, which is the case
    // a reader most needs explained. Symfony's StimulusBundle normalizes both
    // camelCase and snake_case value/class keys to HTML kebab-case, so match
    // them through the same dashed form when an exact name is absent.
    const matched = candidates.find((candidate) => candidate.name === name)
      ?? ((ref.kind === 'value' || ref.kind === 'class') && !html
        ? candidates.find((candidate) =>
          stimulusHtmlName(candidate.name).replaceAll('_', '-') === stimulusHtmlName(name).replaceAll('_', '-'))
        : undefined);
    const queryName = matched?.name ?? name;
    const unresolved = name.length > 0 && matched === undefined
      ? unresolvedReason(ref.kind, controllerName, controller?.projectPath, name)
      : undefined;
    const docSection = ref.kind === 'action' ? 'actions'
      : ref.kind === 'target' ? 'targets'
        : ref.kind === 'class' ? 'css-classes'
          : ref.kind === 'value' ? 'values' : undefined;
    return { name: queryName, range, candidates, ...(docSection ? { docSection } : {}), ...(unresolved ? { documentation: unresolved } : {}) };
  }
}

const STIMULUS_DOC_LINKS: Readonly<Record<StimulusDocSection, readonly [string, string]>> = {
  controllers: ['Stimulus controllers reference', 'https://stimulus.hotwired.dev/reference/controllers'],
  actions: ['Stimulus actions reference', 'https://stimulus.hotwired.dev/reference/actions'],
  targets: ['Stimulus targets reference', 'https://stimulus.hotwired.dev/reference/targets'],
  values: ['Stimulus values reference', 'https://stimulus.hotwired.dev/reference/values'],
  'css-classes': ['Stimulus CSS classes reference', 'https://stimulus.hotwired.dev/reference/css-classes'],
  outlets: ['Stimulus outlet reference', 'https://stimulus.hotwired.dev/reference/outlets'],
  'lifecycle-callbacks': ['Stimulus lifecycle reference', 'https://stimulus.hotwired.dev/reference/lifecycle-callbacks'],
};

function memberDocSection(kind: 'target' | 'value' | 'class' | 'outlet'): StimulusDocSection {
  return kind === 'target' ? 'targets' : kind === 'value' ? 'values' : kind === 'class' ? 'css-classes' : 'outlets';
}

function stimulusDocumentation(text: string, section?: StimulusDocSection, preformattedMarkdown = false): vscode.MarkdownString {
  const content = hoverMarkdown();
  if (preformattedMarkdown) {
    content.appendMarkdown(text);
  } else {
    content.appendText(text);
    // appendText escapes source names safely, but turns spaces into nonbreaking
    // spaces. Let explanatory paragraphs wrap in a narrow hover or suggest panel.
    content.value = content.value.replaceAll('&nbsp;', ' ');
  }
  const link = section ? STIMULUS_DOC_LINKS[section] : undefined;
  if (link) { content.appendMarkdown(`\n\n$(book) [${link[0]}](${link[1]})`); }
  return content;
}

/**
 * Completion for the half of an action descriptor that names no project symbol.
 *
 * These are Stimulus's own vocabularies and cannot be discovered from a
 * project, so they are listed. An empty project path marks them as
 * completion-only: there is nowhere for navigation to go.
 *
 * Events are offered but never warned about. Any DOM event is legal, and so is
 * any name a controller dispatches, so an unrecognised one is not a mistake.
 */
function descriptorQuery(ref: FrontendReference): Query {
  const [names, label] = ref.kind === 'event' ? [COMMON_EVENTS, 'DOM event']
    : ref.kind === 'keyFilter' ? [KEY_FILTERS, 'Stimulus key filter']
      : ref.kind === 'eventTarget' ? [EVENT_TARGETS, 'Global listener target']
        : [ACTION_OPTIONS, 'Stimulus action option'];
  return { name: ref.name, range: ref.range, candidates: names.map((name) => ({
    name, projectPath: '', range: { start: 0, end: 0 }, label,
    kind: vscode.CompletionItemKind.EnumMember })) };
}

/**
 * What a binding does, in this project's own names.
 *
 * A template says `click->cart#add` and a controller declares `add()`. Each
 * half is meaningless alone, and the reader is usually looking at the half
 * that does not contain the answer. These sentences name the other half and
 * the file it lives in, so the connection can be read without opening
 * anything.
 *
 * A value also carries its type and default, because the type decides what
 * `this.xValue` actually is and the default is what it holds when the template
 * binds nothing.
 */
function explain(ref: FrontendReference, controller: string, projectPath: string,
  member: StimulusMember): { documentation?: string } {
  const file = basename(projectPath);
  const sentences: string[] = [];

  if (ref.kind === 'action') {
    sentences.push(ref.event !== undefined
      ? `A ${ref.event} on this element calls ${member.name}() in ${file}.`
      : ref.defaultEvent === undefined
        ? `This element's default event calls ${member.name}() in ${file}.`
        // Naming it saves looking the default up: it is the one part of the
        // binding the descriptor deliberately leaves out.
        : `This element's default event, ${ref.defaultEvent}, calls ${member.name}() in ${file}.`);
  } else if (ref.kind === 'target') {
    sentences.push(`${controller} reads this element as this.${member.name}Target in ${file}.`);
  } else if (ref.kind === 'value') {
    sentences.push(`Sets this.${member.name}Value, read by ${file}.`);
  } else if (ref.kind === 'class') {
    const stem = capitalize(member.name);
    sentences.push(
      `"${member.name}" is a logical Stimulus CSS class slot, not a literal CSS class name. `
      + `${file} applies the CSS class(es) supplied here through this.${member.name}Class / this.${member.name}Classes `
      + `(check this.has${stem}Class when optional).`,
    );
  }

  sentences.push(...typeNote(member));
  return sentences.length ? { documentation: sentences.join('\n\n') } : {};
}

function capitalize(name: string): string {
  return name.length === 0 ? '' : `${name[0]!.toUpperCase()}${name.slice(1)}`;
}

/**
 * A value's declared type and default, as a sentence or nothing.
 *
 * The type decides what `this.xValue` actually is, since Stimulus converts the
 * attribute with it, and the default is what the property holds when the
 * template binds nothing.
 */
function typeNote(member: StimulusMember): string[] {
  const { type, defaultText } = member as StimulusValue;
  if (type === undefined && defaultText === undefined) { return []; }
  const parts = [type === undefined ? 'Untyped' : `Type ${type}`];
  if (defaultText !== undefined) { parts.push(`default ${defaultText}`); }
  return [`${parts.join(', ')}.`];
}

/**
 * Why a binding connects to nothing.
 *
 * Stimulus reports none of this. An unknown controller, an unknown method and
 * an unknown target all fail the same way: nothing is attached, nothing is
 * logged, and the element simply does not respond. Saying which of the three
 * it is turns a silent page into a fixable one.
 */
export function unresolvedReason(kind: FrontendReference['kind'], controller: string | undefined,
  projectPath: string | undefined, name: string): string | undefined {
  if (controller === undefined) {
    return kind === 'controller'
      ? `No controller named "${name}" is registered in this project, so Stimulus connects nothing to this element.`
      : undefined;
  }
  if (projectPath === undefined) {
    return `"${controller}" is registered but its source could not be read, so its members cannot be checked.`;
  }

  const file = basename(projectPath);
  if (kind === 'action') {
    return `${file} declares no ${name}() method, so Stimulus attaches no listener and this element does nothing.`;
  }
  if (kind === 'target') {
    return `${file} does not declare "${name}" in static targets, so the controller cannot reach this element.`;
  }
  if (kind === 'value') {
    return `${file} does not declare "${name}" in static values, so this attribute is ignored.`;
  }
  if (kind === 'class') {
    return `${file} does not declare "${name}" in static classes, so these class names are never applied.`;
  }
  return undefined;
}
