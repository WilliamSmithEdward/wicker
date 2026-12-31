import * as vscode from 'vscode';

import {
  anonymousComponentProps,
  classToProjectPaths,
  componentClassSource,
  componentReferenceAt,
  joinProjectPath,
  type ComponentProp,
  type ComponentReference,
  type OffsetRange,
  type TwigComponent,
} from '@wicker/core';

import { frontendIndex, readDocumentText, readSourceText } from './frontendProject.js';
import { fileLink, hoverMarkdown, inlineCode } from './hoverFormat.js';
import { enginePathOf } from './paths.js';
import { rangeInSource, rangeOf } from './ranges.js';
import type { ProjectSession, SessionManager } from './session.js';
import {
  componentsForClass,
  componentsForTemplate,
  componentUsagesOf,
  deduplicateLocations,
  locationsForIndexedRanges,
} from './templateUsages.js';
import { counted } from './text.js';

interface Source { readonly uri: vscode.Uri; readonly text: string; readonly path: string }
interface PropSource extends Source { readonly props: readonly ComponentProp[]; readonly range: OffsetRange }

export class TwigComponentProvider
implements vscode.CompletionItemProvider, vscode.DefinitionProvider, vscode.HoverProvider, vscode.ReferenceProvider {
  constructor(private readonly sessions: SessionManager) {}

  async provideCompletionItems(document: vscode.TextDocument, position: vscode.Position, token?: vscode.CancellationToken): Promise<vscode.CompletionItem[] | undefined> {
    if (token?.isCancellationRequested) { return undefined; }
    const session = this.sessions.sessionFor(document);
    const text = session === undefined ? undefined : readDocumentText(document);
    if (!session || text === undefined) { return undefined; }
    const reference = componentReferenceAt(text, document.offsetAt(position));
    if (!reference) { return undefined; }
    const range = rangeOf(document, reference.range);
    if (reference.kind === 'name') {
      return session.components.components.map((component) => {
        const item = new vscode.CompletionItem(component.name, vscode.CompletionItemKind.Class);
        item.detail = 'Wicker · Twig component';
        item.documentation = documentation(component);
        item.range = range;
        return item;
      });
    }
    const component = session.components.components.find((entry) => entry.name === reference.name);
    if (!component) { return undefined; }
    const version = document.version;
    const source = await this.props(session, component, token);
    if (!source || token?.isCancellationRequested || !this.current(document, version, session, component)) { return undefined; }
    return source.props.filter((prop) => !reference.usedProps?.includes(prop.name)).map((prop) => {
      const item = new vscode.CompletionItem(prop.name, vscode.CompletionItemKind.Property);
      item.detail = prop.required ? 'Wicker · Component prop (required)' : 'Wicker · Component prop';
      item.documentation = propDocumentation(prop, source.path);
      item.range = range;
      item.sortText = `${prop.required ? '0' : '1'}${prop.name}`;
      if (reference.hasValue) {
        item.insertText = prop.name;
      } else if (reference.syntax === 'twig') {
        item.insertText = new vscode.SnippetString().appendText(prop.name).appendText(': ').appendTabstop();
      } else {
        item.insertText = new vscode.SnippetString().appendText(prop.name).appendText('="').appendTabstop().appendText('"');
      }
      return item;
    });
  }

  async provideDefinition(document: vscode.TextDocument, position: vscode.Position, token?: vscode.CancellationToken): Promise<vscode.LocationLink[] | undefined> {
    const found = await this.locate(document, position, token);
    if (found === undefined || token?.isCancellationRequested) { return undefined; }
    const { session, reference, component, version, source } = found;
    const links: vscode.LocationLink[] = [];
    if (reference.kind === 'prop') {
      const prop = source?.props.find((entry) => entry.name === reference.prop);
      if (source && prop) { links.push(location(document, reference, source, prop.range)); }
    } else {
      if (source && component.className) { links.push(location(document, reference, source, source.range)); }
      const template = session.lookup(component.template);
      if (template && this.sessions.owns(session, template.projectPath)) {
        const stat = await session.fileSystem.stat(joinProjectPath(session.project.root, template.projectPath));
        if (token?.isCancellationRequested) { return undefined; }
        if (stat?.type === 'file') {
          const zero = new vscode.Range(0, 0, 0, 0);
          links.push({ originSelectionRange: rangeOf(document, reference.range),
            targetUri: session.uriFor(template), targetRange: zero, targetSelectionRange: zero });
        }
      }
    }
    return this.current(document, version, session, component) ? links : undefined;
  }

  async provideHover(document: vscode.TextDocument, position: vscode.Position, token?: vscode.CancellationToken): Promise<vscode.Hover | undefined> {
    const declarationHover = this.declaredPropHover(document, position);
    if (declarationHover !== undefined) { return declarationHover; }
    if (document.languageId === 'php' || document.uri.path.endsWith('.php')) { return undefined; }

    const found = await this.locate(document, position, token);
    if (found === undefined || token?.isCancellationRequested) { return undefined; }
    const { session, reference, component, version, source } = found;
    const prop = source?.props.find((entry) => entry.name === reference.prop);
    if (!this.current(document, version, session, component) || (reference.kind === 'prop' && !prop)) { return undefined; }
    const content = prop && source ? propDocumentation(prop, source.path, session) : documentation(component, session);
    if (reference.kind === 'name' && source && source.props.length > 0) {
      content.appendMarkdown(`\n\n**Props found in source:** ${source.props.map((entry) => inlineCode(entry.name)).join(', ')}`);
    }
    return new vscode.Hover(content, rangeOf(document, reference.range));
  }

  async provideReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.ReferenceContext,
    token?: vscode.CancellationToken,
  ): Promise<vscode.Location[] | undefined> {
    if (token?.isCancellationRequested) { return undefined; }
    const session = this.sessions.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    const text = session === undefined ? undefined : readDocumentText(document);
    if (!session || path === undefined || text === undefined) { return undefined; }

    // 1. Declared prop inside a component PHP class or anonymous Twig `{% props %}`.
    const declared = this.declaredPropAt(session, path, text, document.offsetAt(position));
    if (declared !== undefined) {
      const locations: vscode.Location[] = [];
      if (context.includeDeclaration) {
        locations.push(new vscode.Location(document.uri, rangeOf(document, declared.prop.range)));
      }
      locations.push(...this.propUseLocations(session, declared.components, declared.prop.name));
      return deduplicateLocations(locations);
    }

    if (path.endsWith('.php')) { return undefined; }

    // 2. Call-site `<twig:Name>`, `component('Name')`, or `<twig:Name prop="...">`.
    const found = await this.locate(document, position, token);
    if (found === undefined || token?.isCancellationRequested || !this.current(document, found.version, found.session, found.component)) {
      return undefined;
    }
    const index = frontendIndex(this.sessions, session);
    if (found.reference.kind === 'name') {
      const uses = componentUsagesOf(this.sessions, session, found.component.name);
      return deduplicateLocations(locationsForIndexedRanges(session, index, uses));
    }
    if (found.reference.kind === 'prop' && found.reference.prop) {
      const locations: vscode.Location[] = [];
      if (context.includeDeclaration && found.source) {
        const prop = found.source.props.find((entry) => entry.name === found.reference.prop);
        if (prop) {
          locations.push(new vscode.Location(found.source.uri, rangeInSource(found.source.text, prop.range)));
        }
      }
      locations.push(...this.propUseLocations(session, [found.component], found.reference.prop));
      return deduplicateLocations(locations);
    }
    return undefined;
  }

  /** Hover summary when cursor sits on a declared prop in `{% props %}` or a component PHP class. */
  private declaredPropHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
    const session = this.sessions.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    const text = session === undefined ? undefined : readDocumentText(document);
    if (!session || path === undefined || text === undefined) { return undefined; }
    const declared = this.declaredPropAt(session, path, text, document.offsetAt(position));
    if (declared === undefined) { return undefined; }

    const uses = declared.components.flatMap((component) =>
      componentUsagesOf(this.sessions, session, component.name).flatMap((use) =>
        use.props.filter((entry) => entry.name === declared.prop.name)
          .map((entry) => ({ projectPath: use.projectPath, valuePreview: entry.valuePreview })),
      ),
    );
    const uniqueFiles = new Set(uses.map((u) => u.projectPath)).size;
    const sampleValues = [...new Set(uses.map((u) => u.valuePreview).filter((v): v is string => v !== undefined))].slice(0, 6);
    const names = declared.components.map((c) => inlineCode(`<twig:${c.name}>`)).join(', ');
    const kind = declared.prop.kind === 'props' ? 'Twig props declaration' : declared.prop.kind;

    const content = hoverMarkdown();
    const requirement = declared.prop.required ? ' · **required**' : '';
    content.appendMarkdown(`$(symbol-property) **Component prop** · ${inlineCode(declared.prop.name)} *(${kind})*${requirement}\n\n---\n\n`);
    content.appendMarkdown(`**Component:** ${names}\n\n`);
    if (declared.prop.defaultValue !== undefined) {
      content.appendMarkdown(`**Default:** ${inlineCode(declared.prop.defaultValue)}\n\n`);
    }
    if (uses.length > 0) {
      content.appendMarkdown(`Passed in ${counted(uses.length, 'usage')} across ${counted(uniqueFiles, 'template')}.`);
      if (sampleValues.length > 0) {
        content.appendMarkdown(`\n\n**Observed values:** ${sampleValues.map((value) => inlineCode(value)).join(', ')}`);
      }
    } else if (session.discoveryCurrent) {
      content.appendMarkdown('Not passed explicitly at any indexed component call site.');
    }
    return new vscode.Hover(content, rangeOf(document, declared.prop.range));
  }

  /** Matches a cursor inside `{% props foo %}` in a component template or a prop declaration in a component PHP class. */
  private declaredPropAt(
    session: ProjectSession,
    path: string,
    source: string,
    offset: number,
  ): { readonly components: readonly TwigComponent[]; readonly prop: ComponentProp } | undefined {
    if (path.endsWith('.twig')) {
      const components = componentsForTemplate(this.sessions, session, path);
      if (components.length === 0) { return undefined; }
      const prop = anonymousComponentProps(source).find((entry) => offset >= entry.range.start && offset <= entry.range.end);
      return prop === undefined ? undefined : { components, prop };
    }
    if (path.endsWith('.php')) {
      const components = componentsForClass(this.sessions, session, path);
      if (components.length === 0) { return undefined; }
      for (const component of components) {
        if (!component.className) { continue; }
        const parsed = componentClassSource(source, component.className);
        const prop = parsed?.props.find((entry) => offset >= entry.range.start && offset <= entry.range.end);
        if (prop !== undefined) {
          return { components, prop };
        }
      }
    }
    return undefined;
  }

  private propUseLocations(
    session: ProjectSession,
    components: readonly TwigComponent[],
    propName: string,
  ): vscode.Location[] {
    const index = frontendIndex(this.sessions, session);
    const entries: { readonly projectPath: string; readonly range: OffsetRange }[] = [];
    for (const component of components) {
      for (const use of componentUsagesOf(this.sessions, session, component.name)) {
        for (const prop of use.props) {
          if (prop.name === propName) {
            entries.push({ projectPath: use.projectPath, range: prop.range });
          }
        }
      }
    }
    return locationsForIndexedRanges(session, index, entries);
  }

  /**
   * The component named under the cursor and its declared props, with the
   * document version they were read at, so the answer can be dropped if the
   * text or the index moved on while the props were being read.
   */
  private async locate(document: vscode.TextDocument, position: vscode.Position, token?: vscode.CancellationToken): Promise<{
    session: ProjectSession; reference: ComponentReference; component: TwigComponent; version: number; source: PropSource | undefined;
  } | undefined> {
    if (token?.isCancellationRequested) { return undefined; }
    const session = this.sessions.sessionFor(document);
    const text = session === undefined ? undefined : readDocumentText(document);
    if (!session || text === undefined) { return undefined; }
    const reference = componentReferenceAt(text, document.offsetAt(position));
    const component = session.components.components.find((entry) => entry.name === reference?.name);
    if (!reference || !component) { return undefined; }
    const version = document.version;
    return { session, reference, component, version, source: await this.props(session, component, token) };
  }

  private current(document: vscode.TextDocument, version: number, session: ProjectSession, component: TwigComponent): boolean {
    return document.version === version && this.sessions.sessionFor(document) === session && session.components.components.includes(component);
  }

  private async source(session: ProjectSession, path: string): Promise<Source | undefined> {
    const uri = session.uriOf(path);
    if (this.sessions.sessionFor({ uri }) !== session) { return undefined; }
    const text = await readSourceText(session, path);
    return text === undefined ? undefined : { uri, text, path };
  }

  private async template(session: ProjectSession, component: TwigComponent): Promise<Source | undefined> {
    const template = session.lookup(component.template);
    return template ? this.source(session, template.projectPath) : undefined;
  }

  private async props(session: ProjectSession, component: TwigComponent, token?: vscode.CancellationToken): Promise<PropSource | undefined> {
    if (token?.isCancellationRequested) { return undefined; }
    if (!component.className) {
      const source = await this.template(session, component);
      return source ? { ...source, range: { start: 0, end: 0 }, props: anonymousComponentProps(source.text) } : undefined;
    }
    const manifest = session.components.manifest;
    if (!manifest) { return undefined; }
    for (const path of classToProjectPaths(manifest, component.className)) {
      if (token?.isCancellationRequested) { return undefined; }
      const source = await this.source(session, path);
      if (!source) { continue; }
      const declaration = componentClassSource(source.text, component.className);
      if (declaration) { return { ...source, ...declaration }; }
    }
    return undefined;
  }
}

function location(document: vscode.TextDocument, reference: ComponentReference, source: Source, range: OffsetRange): vscode.LocationLink {
  const target = rangeInSource(source.text, range);
  return { originSelectionRange: rangeOf(document, reference.range), targetUri: source.uri,
    targetRange: target, targetSelectionRange: target };
}

function documentation(component: TwigComponent, session?: ProjectSession): vscode.MarkdownString {
  const content = hoverMarkdown();
  const badge = component.live ? ' · *Live Component*' : '';
  content.appendMarkdown(`$(symbol-class) **Twig component** · ${inlineCode(component.name)}${badge}\n\n---\n\n`);
  content.appendMarkdown(component.className ? `**Class:** ${inlineCode(component.className)}\n\n` : '*Anonymous component*\n\n');
  const templateEntry = session?.lookup(component.template);
  const templateLink = session && templateEntry
    ? fileLink(session, templateEntry.projectPath, component.template)
    : inlineCode(component.template);
  content.appendMarkdown(`**Template:** ${templateLink}\n\n*Registered by Symfony. Use Go to Definition to open its source.*`);
  return content;
}

function propDocumentation(prop: ComponentProp, path: string, session?: ProjectSession): vscode.MarkdownString {
  const content = hoverMarkdown();
  const kind = prop.kind === 'props' ? 'Twig props declaration' : prop.kind;
  const requirement = prop.required ? ' · **required**' : '';
  content.appendMarkdown(`$(symbol-property) **Component prop** · ${inlineCode(prop.name)} *(${kind})*${requirement}\n\n---\n\n`);
  if (prop.defaultValue !== undefined) {
    content.appendMarkdown(`**Default:** ${inlineCode(prop.defaultValue)}\n\n`);
  }
  content.appendMarkdown(session ? fileLink(session, path) : inlineCode(path));
  return content;
}

