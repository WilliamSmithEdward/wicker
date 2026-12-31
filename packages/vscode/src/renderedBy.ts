import * as vscode from 'vscode';

import { componentClassSource, type RenderSite } from '@wicker/core';

import { frontendIndex, readDocumentText } from './frontendProject.js';
import { enginePathOf } from './paths.js';
import { rangeOf } from './ranges.js';
import type { SessionManager } from './session.js';
import {
  componentClassPathOf,
  componentsForClass,
  componentsForTemplate,
  componentUsagesOf,
  deduplicateLocations,
  incomingContractSummary,
  locationsForIndexedRanges,
  locationsForRenderSites,
  openComponentClassFile,
  partialLensTitle,
  showPeekReferences,
  stimulusMountLocations,
  templateIncomingUses,
} from './templateUsages.js';
import { counted } from './text.js';

const OPEN_RENDER_SITE = 'wicker.openRenderSite';
const PEEK_INCOMING_TEMPLATES = 'wicker.peekIncomingTemplates';
const PEEK_COMPONENT_USAGES = 'wicker.peekComponentUsages';
const OPEN_COMPONENT_CLASS = 'wicker.openComponentClass';
const OPEN_COMPONENT_TEMPLATE = 'wicker.openComponentTemplate';

/**
 * Top-of-file anchors for Twig templates: PHP render sites, UX Twig/Live
 * component usage counts and class jumps, layout children, and incoming
 * partial/embed/macro references with native Peek References on click.
 */
export class RenderedByProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;
  private readonly subscriptions: vscode.Disposable[];
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly sessions: SessionManager) {
    this.subscriptions = [
      sessions.onDidChange(() => this.refresh()),
      sessions.onDidChangeRenderSites(() => this.refresh()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('wicker.enable') || event.affectsConfiguration('wicker.codeLens')) {
          this.refresh();
        }
      }),
      vscode.commands.registerCommand(OPEN_RENDER_SITE,
        (template: vscode.Uri, site: RenderSite) => this.openRenderSite(template, site)),
      vscode.commands.registerCommand(PEEK_INCOMING_TEMPLATES,
        (template: vscode.Uri, mode: 'extends' | 'include') => this.peekIncomingTemplates(template, mode)),
      vscode.commands.registerCommand(PEEK_COMPONENT_USAGES,
        (sourceUri: vscode.Uri, componentName: string, line?: number) => this.peekComponentUsages(sourceUri, componentName, line)),
      vscode.commands.registerCommand(OPEN_COMPONENT_CLASS,
        (template: vscode.Uri, componentName: string) => this.openComponentClass(template, componentName)),
      vscode.commands.registerCommand(OPEN_COMPONENT_TEMPLATE,
        (classUri: vscode.Uri, componentName: string) => this.openComponentTemplate(classUri, componentName)),
    ];
  }

  private refresh(): void {
    if (this.disposed) { return; }
    if (this.refreshTimer === undefined) {
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = undefined;
        if (!this.disposed) { this.changed.fire(); }
      }, 50);
    }
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (!vscode.workspace.getConfiguration('wicker').get<boolean>('codeLens.enabled', true)) {
      return [];
    }
    return [
      ...this.renderedByLenses(document),
      ...this.componentTemplateLenses(document),
      ...this.extendedByLenses(document),
      ...this.includedByLenses(document),
    ];
  }

  /**
   * Companion lenses for component PHP classes (`Template: ...` and `<twig:Name> · Used in N templates`),
   * anchored directly above the `class` declaration.
   */
  providePhpComponentLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (!vscode.workspace.getConfiguration('wicker').get<boolean>('codeLens.enabled', true)) {
      return [];
    }
    const session = this.sessions.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    if (session === undefined || path === undefined) { return []; }
    const components = componentsForClass(this.sessions, session, path);
    if (components.length === 0) { return []; }
    const source = readDocumentText(document);
    if (source === undefined) { return []; }

    const lenses: vscode.CodeLens[] = [];
    for (const component of components) {
      const parsed = component.className === undefined ? undefined : componentClassSource(source, component.className);
      const line = parsed === undefined ? 0 : document.positionAt(parsed.range.start).line;
      const lineRange = new vscode.Range(line, 0, line, 0);

      const template = session.lookup(component.template);
      if (template !== undefined && this.sessions.owns(session, template.projectPath)) {
        lenses.push(new vscode.CodeLens(lineRange, {
          title: `Template: ${component.template}`,
          tooltip: `Open ${template.projectPath}`,
          command: OPEN_COMPONENT_TEMPLATE,
          arguments: [document.uri, component.name],
        }));
      }

      const uses = componentUsagesOf(this.sessions, session, component.name);
      const uniqueFiles = new Set(uses.map((u) => u.projectPath)).size;
      if (uses.length > 0) {
        lenses.push(new vscode.CodeLens(lineRange, {
          title: `<twig:${component.name}> · Used in ${counted(uniqueFiles, 'template')}`,
          tooltip: `${counted(uses.length, 'usage')} across ${counted(uniqueFiles, 'template')}. Click to peek all call sites.`,
          command: PEEK_COMPONENT_USAGES,
          arguments: [document.uri, component.name, line],
        }));
      } else if (session.discoveryCurrent) {
        lenses.push(new vscode.CodeLens(lineRange, {
          title: `<twig:${component.name}> · 0 usages`,
          tooltip: `Registered ${component.live ? 'Live' : 'Twig'} component. No indexed templates invoke <twig:${component.name}>.`,
          command: '',
        }));
      }
    }
    return lenses;
  }

  /** Opens native Peek References for ALL incoming usages of the active Twig, component PHP, or Stimulus controller file. */
  async findUsagesOfActiveEditor(): Promise<vscode.Location[] | undefined> {
    const editor = vscode.window.activeTextEditor;
    if (editor === undefined) { return undefined; }
    const document = editor.document;
    const session = this.sessions.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    if (session === undefined || path === undefined) { return undefined; }

    const index = frontendIndex(this.sessions, session);
    const locations: vscode.Location[] = [];

    if (path.endsWith('.php')) {
      for (const component of componentsForClass(this.sessions, session, path)) {
        locations.push(...locationsForIndexedRanges(session, index, componentUsagesOf(this.sessions, session, component.name)));
      }
    } else if (path.endsWith('.twig')) {
      locations.push(...await locationsForRenderSites(session, this.sessions.renderSitesFor(document)));
      for (const component of componentsForTemplate(this.sessions, session, path)) {
        locations.push(...locationsForIndexedRanges(session, index, componentUsagesOf(this.sessions, session, component.name)));
      }
      locations.push(...locationsForIndexedRanges(session, index, templateIncomingUses(this.sessions, session, path)));
    } else if (/\.[jt]s$/i.test(path)) {
      const controller = session.frontend.controllers.find((entry) =>
        entry.projectPath === path && this.sessions.owns(session, entry.projectPath));
      if (controller === undefined) { return undefined; }
      locations.push(...stimulusMountLocations(this.sessions, session, controller.name));
    } else {
      return undefined;
    }

    const unique = deduplicateLocations(locations);
    if (unique.length === 0) {
      void vscode.window.showInformationMessage(`No usages found for "${path}" in this project.`);
      return [];
    }
    await showPeekReferences(document.uri, editor.selection.active, unique);
    return unique;
  }

  private componentTemplateLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const session = this.sessions.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    if (session === undefined || path === undefined) { return []; }
    const components = componentsForTemplate(this.sessions, session, path);
    if (components.length === 0) { return []; }

    const zero = new vscode.Range(0, 0, 0, 0);
    const lenses: vscode.CodeLens[] = [];
    for (const component of components) {
      const uses = componentUsagesOf(this.sessions, session, component.name);
      const uniqueFiles = new Set(uses.map((u) => u.projectPath)).size;
      const kind = component.live ? 'Live component' : component.className ? 'Twig component' : 'Anonymous Twig component';
      if (uses.length > 0) {
        lenses.push(new vscode.CodeLens(zero, {
          title: `<twig:${component.name}> · Used in ${counted(uniqueFiles, 'template')}`,
          tooltip: `${kind}: ${counted(uses.length, 'usage')} across ${counted(uniqueFiles, 'template')}. Click to peek all call sites.`,
          command: PEEK_COMPONENT_USAGES,
          arguments: [document.uri, component.name, 0],
        }));
      } else if (session.discoveryCurrent) {
        lenses.push(new vscode.CodeLens(zero, {
          title: `<twig:${component.name}> · 0 usages`,
          tooltip: `${kind}. No indexed templates invoke <twig:${component.name}>.`,
          command: '',
        }));
      }
      const classPath = componentClassPathOf(this.sessions, session, component);
      if (classPath !== undefined && component.className !== undefined) {
        const shortName = component.className.split('\\').at(-1) ?? component.className;
        lenses.push(new vscode.CodeLens(zero, {
          title: `Class: ${shortName}`,
          tooltip: `Open ${component.className} (${classPath})`,
          command: OPEN_COMPONENT_CLASS,
          arguments: [document.uri, component.name],
        }));
      }
    }
    return lenses;
  }

  /**
   * How many templates extend this one.
   *
   * Clicking opens native Peek References directly at every child `{% extends %}`.
   */
  private extendedByLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const count = this.sessions.extendingTemplateCount(document);
    if (count === 0) { return []; }
    return [new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
      title: `Extended by ${counted(count, 'template')}`,
      tooltip: 'Templates that inherit the blocks this one declares. Click to peek all child templates.',
      command: PEEK_INCOMING_TEMPLATES,
      arguments: [document.uri, 'extends'],
    })];
  }

  /**
   * Grouped anchor for reusable partials, embeds, macros, and form themes,
   * with tooltip summarizing observed `with { ... }` caller context keys.
   */
  private includedByLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const session = this.sessions.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    if (session === undefined || path === undefined) { return []; }
    const uses = templateIncomingUses(this.sessions, session, path).filter((u) => u.kind !== 'extends');
    if (uses.length === 0) { return []; }
    return [new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
      title: partialLensTitle(uses),
      tooltip: incomingContractSummary(this.sessions, session, path, uses),
      command: PEEK_INCOMING_TEMPLATES,
      arguments: [document.uri, 'include'],
    })];
  }

  private renderedByLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    return this.sessions.renderSitesFor(document).map((site) => {
      const owner = site.className?.split('\\').at(-1) ?? site.projectPath;
      const label = site.methodName === undefined ? owner : `${owner}::${site.methodName}`;
      return new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
        title: `Rendered by ${label}`,
        tooltip: `Open ${site.projectPath} (${site.kind === 'template-attribute' ? '#[Template]' : site.kind === 'component-attribute' ? 'component attribute' : `${site.kind}()`})`,
        command: OPEN_RENDER_SITE,
        arguments: [document.uri, site],
      });
    });
  }

  private async peekIncomingTemplates(templateUri: vscode.Uri, mode: 'extends' | 'include'): Promise<void> {
    const session = this.sessions.sessionFor({ uri: templateUri });
    const path = session?.relativePathOf(enginePathOf(templateUri));
    if (session === undefined || path === undefined) { return; }
    const uses = templateIncomingUses(this.sessions, session, path)
      .filter((u) => mode === 'extends' ? u.kind === 'extends' : u.kind !== 'extends');
    if (uses.length === 0) {
      this.refresh();
      return;
    }
    const locations = deduplicateLocations(locationsForIndexedRanges(session, frontendIndex(this.sessions, session), uses));
    await showPeekReferences(templateUri, new vscode.Position(0, 0), locations);
  }

  private async peekComponentUsages(sourceUri: vscode.Uri, componentName: string, line = 0): Promise<void> {
    const session = this.sessions.sessionFor({ uri: sourceUri });
    if (session === undefined) { return; }
    const uses = componentUsagesOf(this.sessions, session, componentName);
    if (uses.length === 0) {
      this.refresh();
      return;
    }
    const locations = deduplicateLocations(locationsForIndexedRanges(session, frontendIndex(this.sessions, session), uses));
    await showPeekReferences(sourceUri, new vscode.Position(line, 0), locations);
  }

  private async openComponentClass(templateUri: vscode.Uri, componentName: string): Promise<void> {
    const session = this.sessions.sessionFor({ uri: templateUri });
    const component = session?.components.components.find((entry) => entry.name === componentName);
    if (session === undefined || component === undefined) { return; }
    await openComponentClassFile(this.sessions, session, component);
  }

  private async openComponentTemplate(classUri: vscode.Uri, componentName: string): Promise<void> {
    const session = this.sessions.sessionFor({ uri: classUri });
    const component = session?.components.components.find((entry) => entry.name === componentName);
    const template = component === undefined ? undefined : session?.lookup(component.template);
    if (session === undefined || template === undefined || !this.sessions.owns(session, template.projectPath)) { return; }
    try {
      const document = await vscode.workspace.openTextDocument(session.uriFor(template));
      await vscode.window.showTextDocument(document, { preview: true });
    } catch {
      this.refresh();
    }
  }

  private async openRenderSite(templateUri: vscode.Uri, requested: RenderSite): Promise<void> {
    let template: vscode.TextDocument;
    try {
      template = await vscode.workspace.openTextDocument(templateUri);
    } catch {
      this.refresh();
      return;
    }
    const session = this.sessions.sessionFor(template);
    if (session === undefined) {
      return;
    }
    const currentSite = (): RenderSite | undefined =>
      this.sessions.renderSitesFor(template).find((site) =>
        site.projectPath === requested.projectPath &&
        site.templateName === requested.templateName &&
        site.nameRange.start === requested.nameRange.start,
      );
    if (currentSite() === undefined) {
      this.refresh();
      return;
    }
    const uri = session.uriOf(requested.projectPath);
    let source: vscode.TextDocument;
    try {
      source = await vscode.workspace.openTextDocument(uri);
    } catch {
      this.refresh();
      return;
    }
    // Opening the source may have refreshed its offsets. A stale lens must
    // refresh instead of navigating to unrelated text at its former offset.
    const site = currentSite();
    if (site === undefined || this.sessions.sessionFor(template) !== session) {
      this.refresh();
      return;
    }
    await vscode.window.showTextDocument(source, { selection: rangeOf(source, site.nameRange) });
  }

  dispose(): void {
    this.disposed = true;
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    this.changed.dispose();
  }
}

/** Exposes `RenderedByProvider.providePhpComponentLenses` cleanly to VS Code's PHP CodeLens slot. */
export class ComponentClassCodeLensProvider implements vscode.CodeLensProvider {
  readonly onDidChangeCodeLenses: vscode.Event<void>;

  constructor(private readonly owner: RenderedByProvider) {
    this.onDidChangeCodeLenses = owner.onDidChangeCodeLenses;
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    return this.owner.providePhpComponentLenses(document);
  }
}

