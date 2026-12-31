import {
  resolveOutletReference,
  scanComponentDetails,
  scanTwigMacros,
  scanTwigTemplateReferences,
  stimulusHtmlName,
  twigBlocks,
  type StimulusController,
  type StimulusSource,
} from '@wicker/core';
import * as vscode from 'vscode';

import {
  frontendIndex,
  generatedAliasPath,
  readDocumentText,
  readSourceText,
  scanOf,
  stimulusControllers,
  stimulusMemberName,
  stimulusSourceOf,
} from './frontendProject.js';
import { enginePathOf } from './paths.js';
import { rangeOf } from './ranges.js';
import { templateReferencesIn } from './references.js';
import type { ProjectSession, SessionManager } from './session.js';

/**
 * Custom semantic token types Wicker contributes for resolved Symfony, Twig,
 * Stimulus, Component, Route, and AssetMapper links inside Twig templates.
 *
 * Each type declares a standard `superType` and fallback TextMate scope in
 * `package.json`, so every theme colours them distinctly out of the box while
 * remaining individually customizable via `editor.semanticTokenColorCustomizations`.
 *
 * Unresolved names are deliberately left in the plain string/attribute colour:
 * colouring an unresolved name would claim an understanding Wicker does not have.
 */
const TOKEN_TYPES = [
  'wickerTemplate',
  'wickerStimulusController',
  'wickerStimulusMember',
  'wickerRoute',
  'wickerComponent',
  'wickerAsset',
  'wickerMacro',
] as const;

type WickerTokenType = typeof TOKEN_TYPES[number];

export const SEMANTIC_TOKENS_LEGEND = new vscode.SemanticTokensLegend([...TOKEN_TYPES]);

interface TokenSpan {
  readonly range: vscode.Range;
  readonly type: WickerTokenType;
}

/**
 * Colours resolved Twig template names, Stimulus controllers & declared
 * members, Symfony routes, Twig/Live Components, and mapped AssetMapper assets
 * inside Twig templates.
 */
export class TemplateSemanticTokensProvider implements vscode.DocumentSemanticTokensProvider {
  private readonly changed = new vscode.EventEmitter<void>();
  private disposed = false;

  /** Fired when the index changes, so resolved names recolour without an edit. */
  readonly onDidChangeSemanticTokens = this.changed.event;

  constructor(private readonly sessions: SessionManager) {}

  /** Recomputes tokens for every open editor. */
  refresh(): void {
    if (this.disposed) { return; }
    this.changed.fire();
  }

  dispose(): void {
    this.disposed = true;
    this.changed.dispose();
  }

  async provideDocumentSemanticTokens(
    document: vscode.TextDocument,
    token?: vscode.CancellationToken,
  ): Promise<vscode.SemanticTokens | undefined> {
    if (token?.isCancellationRequested) { return undefined; }
    const session = this.sessions.sessionFor(document);
    if (session === undefined) {
      return undefined;
    }
    const version = document.version;

    const spans: TokenSpan[] = [];
    for (const range of resolvedNameRanges(document, session)) {
      spans.push({ range, type: 'wickerTemplate' });
    }
    await collectFrontendTokens(this.sessions, session, document, spans, token);
    if (token?.isCancellationRequested || document.version !== version || this.sessions.sessionFor(document) !== session) {
      return undefined;
    }

    spans.sort((a, b) => a.range.start.compareTo(b.range.start) || a.range.end.compareTo(b.range.end));

    const builder = new vscode.SemanticTokensBuilder(SEMANTIC_TOKENS_LEGEND);
    let lastEnd: vscode.Position | undefined;
    for (const span of spans) {
      if (span.range.start.line !== span.range.end.line || span.range.isEmpty) { continue; }
      if (lastEnd !== undefined && span.range.start.isBefore(lastEnd)) { continue; }
      builder.push(span.range, span.type);
      lastEnd = span.range.end;
    }
    return builder.build();
  }
}

async function collectFrontendTokens(
  sessions: SessionManager,
  session: ProjectSession,
  document: vscode.TextDocument,
  out: TokenSpan[],
  token?: vscode.CancellationToken,
): Promise<void> {
  const projectPath = session.relativePathOf(enginePathOf(document.uri));
  if (projectPath === undefined || !projectPath.endsWith('.twig')) { return; }
  const source = readDocumentText(document);
  if (source === undefined) { return; }

  const scan = scanOf(session, projectPath, source, true);
  const controllers = stimulusControllers(sessions, session);
  const controllerMap = new Map<string, StimulusController>(controllers.map((c) => [c.name, c]));
  const fIndex = frontendIndex(sessions, session);
  const infoCache = new Map<string, StimulusSource | undefined>();

  const loadInfo = async (ctrl: StimulusController): Promise<StimulusSource | undefined> => {
    if (infoCache.has(ctrl.projectPath)) { return infoCache.get(ctrl.projectPath); }
    const indexed = fIndex.get(ctrl.projectPath);
    if (indexed?.stimulus) {
      infoCache.set(ctrl.projectPath, indexed.stimulus);
      return indexed.stimulus;
    }
    // UX bundle controllers under vendor/ or evicted files are not retained in
    // FrontendIndex; read them on demand via readSourceText just like hovers.
    const text = await readSourceText(session, ctrl.projectPath);
    const parsed = text === undefined ? undefined : stimulusSourceOf(session, ctrl.projectPath, text);
    infoCache.set(ctrl.projectPath, parsed);
    return parsed;
  };

  const memberDeclared = async (
    controllerName: string,
    kind: 'action' | 'target' | 'value' | 'class' | 'outlet',
    memberName: string,
    html: boolean,
  ): Promise<boolean> => {
    const ctrl = controllerMap.get(controllerName);
    if (!ctrl) { return false; }
    const info = await loadInfo(ctrl);
    if (!info) { return false; }
    const list = kind === 'action' ? info.actions
      : kind === 'target' ? info.targets
        : kind === 'value' ? info.values
          : kind === 'class' ? info.classes : info.outlets;
    if (html) {
      return list.some((m) => (kind === 'value' || kind === 'class' ? stimulusHtmlName(m.name) : m.name) === memberName);
    }
    if (list.some((m) => m.name === memberName)) { return true; }
    if (kind === 'value' || kind === 'class') {
      const target = stimulusHtmlName(memberName).replaceAll('_', '-');
      return list.some((m) => stimulusHtmlName(m.name).replaceAll('_', '-') === target);
    }
    return false;
  };

  for (const ref of scan.references) {
    if (token?.isCancellationRequested) { return; }

    if (ref.kind === 'controller') {
      if (controllerMap.has(ref.name)) {
        out.push({ range: rangeOf(document, ref.range), type: 'wickerStimulusController' });
      }
      continue;
    }

    if (ref.kind === 'actionParam') {
      if (source.slice(ref.range.start, ref.range.end) === ref.name) {
        const owner = longestPrefixController(controllers, ref.name);
        if (owner !== undefined) {
          out.push({
            range: rangeOf(document, { start: ref.range.start, end: ref.range.start + owner.name.length }),
            type: 'wickerStimulusController',
          });
        }
      }
      continue;
    }

    if (ref.kind === 'outlet') {
      const resolved = resolveOutletReference(ref, controllers);
      if (!resolved?.controller) { continue; }
      if (!ref.controller && controllerMap.has(resolved.controller)) {
        out.push({
          range: rangeOf(document, { start: ref.range.start, end: ref.range.start + resolved.controller.length }),
          type: 'wickerStimulusController',
        });
      }
      if (await memberDeclared(resolved.controller, 'outlet', resolved.name, false)) {
        out.push({ range: rangeOf(document, resolved.range), type: 'wickerStimulusMember' });
      }
      continue;
    }

    if (ref.kind === 'action' || ref.kind === 'target' || ref.kind === 'value' || ref.kind === 'class') {
      const split = stimulusMemberName(ref, controllers);
      if (split.controllerName === undefined) { continue; }
      if (split.html && controllerMap.has(split.controllerName)) {
        out.push({
          range: rangeOf(document, { start: ref.range.start, end: ref.range.start + split.controllerName.length }),
          type: 'wickerStimulusController',
        });
      }
      if (split.name.length > 0 && await memberDeclared(split.controllerName, ref.kind, split.name, split.html)) {
        out.push({ range: rangeOf(document, split.range), type: 'wickerStimulusMember' });
      }
      continue;
    }

    if (ref.kind === 'route') {
      if (session.frontend.routes.some((r) => r.name === ref.name || r.canonical === ref.name)) {
        out.push({ range: rangeOf(document, ref.range), type: 'wickerRoute' });
      }
      continue;
    }

    if (ref.kind === 'asset') {
      const clean = ref.name.replace(/[?#].*$/, '');
      if (session.assets.map.lookup(clean) !== undefined) {
        out.push({ range: rangeOf(document, ref.range), type: 'wickerAsset' });
      }
      continue;
    }

    if (ref.kind === 'entrypoint') {
      const resolved = session.assets.importMap.some((e) => e.entrypoint && e.specifier === ref.name)
        || generatedAliasPath(sessions, session, ref.name) !== undefined;
      if (resolved) {
        out.push({ range: rangeOf(document, ref.range), type: 'wickerAsset' });
      }
    }
  }

  if (session.components.components.length > 0) {
    const byName = new Map(session.components.components.map((c) => [c.name, c]));
    const { usages, slots } = scanComponentDetails(source);
    for (const usage of usages) {
      if (byName.has(usage.name)) {
        out.push({ range: rangeOf(document, usage.range), type: 'wickerComponent' });
      }
    }
    if (slots.length > 0) {
      const blocksCache = new Map<string, ReadonlySet<string>>();
      const blocksForComponent = (componentName: string): ReadonlySet<string> => {
        const cached = blocksCache.get(componentName);
        if (cached !== undefined) { return cached; }
        const names = new Set<string>();
        const component = byName.get(componentName);
        if (component !== undefined) {
          const visited = new Set<string>();
          let next: string | undefined = component.template;
          while (next !== undefined && visited.size < 10) {
            const tpl = session.lookup(next);
            if (tpl === undefined || visited.has(tpl.projectPath) || !sessions.owns(session, tpl.projectPath)) { break; }
            visited.add(tpl.projectPath);
            const file = fIndex.get(tpl.projectPath);
            if (file === undefined || !file.sourceRetained) { break; }
            for (const block of twigBlocks(file.source)) {
              if (block.embed === undefined && block.component === undefined) { names.add(block.name); }
            }
            const parent = scanTwigTemplateReferences(file.source).find((r) => r.kind === 'extends' && !r.isCandidateList);
            next = parent?.templateName;
          }
        }
        blocksCache.set(componentName, names);
        return names;
      };
      for (const slot of slots) {
        if (blocksForComponent(slot.component).has(slot.name)) {
          out.push({ range: rangeOf(document, slot.range), type: 'wickerComponent' });
        }
      }
    }
  }

  // Resolved Twig macro imports and calls (external templates and _self).
  const macroScan = scanTwigMacros(source);
  if (macroScan.directImports.length > 0 || macroScan.calls.length > 0) {
    const macroNamesCache = new Map<string, ReadonlySet<string>>();
    const selfMacros = new Set(macroScan.declarations.map((decl) => decl.name));
    const macrosFor = (self: boolean, templateName: string | undefined): ReadonlySet<string> => {
      if (self) { return selfMacros; }
      if (templateName === undefined) { return new Set(); }
      const cached = macroNamesCache.get(templateName);
      if (cached !== undefined) { return cached; }
      const tpl = session.lookup(templateName);
      const file = tpl === undefined ? undefined : fIndex.get(tpl.projectPath);
      const names = file === undefined ? new Set<string>() : new Set(scanTwigMacros(file.source).declarations.map((d) => d.name));
      macroNamesCache.set(templateName, names);
      return names;
    };

    for (const imp of macroScan.directImports) {
      if (macrosFor(imp.self, imp.template).has(imp.importedName)) {
        out.push({ range: rangeOf(document, imp.importedNameRange), type: 'wickerMacro' });
        if (imp.localNameRange.start !== imp.importedNameRange.start) {
          out.push({ range: rangeOf(document, imp.localNameRange), type: 'wickerMacro' });
        }
      }
    }
    for (const call of macroScan.calls) {
      if (call.kind === 'qualified' && call.namespaceImport !== undefined) {
        if (macrosFor(call.namespaceImport.self, call.namespaceImport.template).has(call.name)) {
          out.push({ range: rangeOf(document, call.nameRange), type: 'wickerMacro' });
        }
      } else if (call.kind === 'direct' && call.directImport !== undefined) {
        if (macrosFor(call.directImport.self, call.directImport.template).has(call.directImport.importedName)) {
          out.push({ range: rangeOf(document, call.nameRange), type: 'wickerMacro' });
        }
      }
    }
  }
}

function longestPrefixController(controllers: readonly StimulusController[], name: string): StimulusController | undefined {
  let best: StimulusController | undefined;
  for (const controller of controllers) {
    if (name.startsWith(`${controller.name}-`) && (best === undefined || controller.name.length > best.name.length)) {
      best = controller;
    }
  }
  return best;
}

/**
 * Colours the template names in PHP that resolve, as the provider above does
 * in Twig.
 *
 * Decorations rather than semantic tokens, for the reason the Stimulus member
 * colouring gives: VS Code selects a single semantic tokens provider per
 * document, and a provider for PHP took that slot from the PHP extension's
 * own colouring of every class, property and parameter in every PHP file of a
 * Symfony project. Decorations layer over it instead.
 */
export class TemplateNameDecorator implements vscode.Disposable {
  private readonly decoration = vscode.window.createTextEditorDecorationType({
    color: new vscode.ThemeColor('wicker.templateName'),
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });

  /** What each visible editor's document was last painted with, by URI. The integration suite reads it. */
  private readonly painted = new Map<string, readonly vscode.Range[]>();
  private disposed = false;

  constructor(private readonly sessions: SessionManager) {}

  /** Repaints the given editors, every visible one by default. */
  refresh(editors: readonly vscode.TextEditor[] = vscode.window.visibleTextEditors): void {
    if (this.disposed) { return; }
    for (const editor of editors) {
      const ranges = this.rangesFor(editor.document);
      editor.setDecorations(this.decoration, ranges);
      const key = editor.document.uri.toString();
      if (ranges.length === 0) {
        this.painted.delete(key);
      } else {
        this.painted.set(key, ranges);
      }
    }
  }

  /** The ranges a document's editor was last painted with. */
  paintedIn(uri: vscode.Uri): readonly vscode.Range[] {
    return this.painted.get(uri.toString()) ?? [];
  }

  /** Drops what a closed document was painted with. */
  forget(uri: vscode.Uri): void {
    this.painted.delete(uri.toString());
  }

  dispose(): void {
    this.disposed = true;
    this.decoration.dispose();
    this.painted.clear();
  }

  /**
   * Nothing outside a PHP file in a project Wicker owns. Going through
   * `sessionFor` means `wicker.enable` turns this off with everything else.
   */
  private rangesFor(document: vscode.TextDocument): vscode.Range[] {
    if (document.languageId !== 'php') {
      return [];
    }
    const session = this.sessions.sessionFor(document);
    return session === undefined ? [] : resolvedNameRanges(document, session);
  }
}

/**
 * Ranges of the template names in a document that resolve to a file, in the
 * order the builder requires.
 */
function resolvedNameRanges(
  document: vscode.TextDocument,
  session: { lookup(name: string): unknown },
): vscode.Range[] {
  const ranges: vscode.Range[] = [];

  for (const reference of templateReferencesIn(document)) {
    // One of several names Twig tries in turn. Colouring the whole list would
    // claim each one resolves, when at most one of them is the file used.
    if (reference.isCandidateList) {
      continue;
    }
    if (session.lookup(reference.templateName) === undefined) {
      continue;
    }
    // A semantic token cannot span lines. A template name inside a single
    // quoted string never does, but a malformed one could, and a token the
    // editor rejects would drop every token after it.
    if (reference.nameRange.start.line !== reference.nameRange.end.line) {
      continue;
    }
    ranges.push(reference.nameRange);
  }

  // The builder requires ascending order, and the scanner's order follows the
  // shape of the source rather than the position in it.
  return ranges.sort((a, b) => a.start.compareTo(b.start));
}
