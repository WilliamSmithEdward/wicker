import * as vscode from 'vscode';

import {
  scanTwigMacros,
  twigMacroContextAt,
  twigVariableContextAt,
  type OffsetRange,
  type TwigMacroDeclaration,
} from '@wicker/core';

import { frontendIndex, readDocumentText } from './frontendProject.js';
import { fileLink, hoverMarkdown, inlineCode } from './hoverFormat.js';
import { enginePathOf } from './paths.js';
import { LineIndex, rangeInSource, rangeOf } from './ranges.js';
import type { ProjectSession, SessionManager } from './session.js';
import { deduplicateLocations } from './templateUsages.js';
import { counted } from './text.js';

interface MacroTarget {
  readonly projectPath: string;
  readonly templateName: string;
  readonly uri: vscode.Uri;
  readonly source: string;
}

/**
 * Twig macro intelligence across templates and `_self`:
 * completion on `alias.|` and `{% from '...' import | %}`, parameter-signature
 * hover, Go to Definition, and `Shift+F12` Find All References.
 */
export class TwigMacroProvider
implements vscode.CompletionItemProvider, vscode.DefinitionProvider, vscode.HoverProvider, vscode.ReferenceProvider {
  constructor(private readonly sessions: SessionManager) {}

  provideCompletionItems(document: vscode.TextDocument, position: vscode.Position): vscode.CompletionItem[] | undefined {
    const resolved = this.contextAt(document, position);
    if (resolved === undefined) { return undefined; }
    const { session, path, source, offset } = resolved;
    const context = twigMacroContextAt(source, offset);

    if (context?.kind === 'qualified-call') {
      const target = this.resolveTarget(session, path, document, source, context.import.self, context.import.template);
      if (target === undefined) { return undefined; }
      const replaceRange = rangeOf(document, context.nameRange);
      return scanTwigMacros(target.source).declarations.map((macro) =>
        macroCompletionItem(macro, target.templateName, replaceRange, context.hasCallParens));
    }

    if (context?.kind === 'from-complete' || (context?.kind === 'from-name' && !context.onLocalAlias)) {
      const info = context.kind === 'from-complete' ? context.clause : context.binding;
      const target = this.resolveTarget(session, path, document, source, info.self, info.template);
      if (target === undefined) { return undefined; }
      const replaceRange = rangeOf(
        document,
        context.kind === 'from-complete' ? context.range : context.binding.importedNameRange,
      );
      return scanTwigMacros(target.source).declarations.map((macro) => {
        const item = new vscode.CompletionItem(macro.name, vscode.CompletionItemKind.Function);
        item.detail = `Wicker · Twig macro ${macro.signature}`;
        item.documentation = `Defined in ${target.templateName}.`;
        item.range = replaceRange;
        return item;
      });
    }

    // Also offer directly imported macros (`{% from '...' import badge %}`) at
    // root expression positions with their parameter signatures and call snippets.
    const scanned = scanTwigMacros(source);
    if (scanned.directImports.length === 0) { return undefined; }
    const varCtx = twigVariableContextAt(source, offset, true);
    if (varCtx === undefined) { return undefined; }
    const replaceRange = rangeOf(document, varCtx.range);
    const items: vscode.CompletionItem[] = [];
    const seen = new Set<string>();
    for (const binding of scanned.directImports) {
      if (seen.has(binding.localName)) { continue; }
      seen.add(binding.localName);
      const target = this.resolveTarget(session, path, document, source, binding.self, binding.template);
      const macro = target === undefined
        ? undefined
        : scanTwigMacros(target.source).declarations.find((decl) => decl.name === binding.importedName);
      if (macro === undefined || target === undefined) { continue; }
      const item = new vscode.CompletionItem(binding.localName, vscode.CompletionItemKind.Function);
      item.detail = `Wicker · Twig macro ${macro.signature}`;
      item.documentation = binding.localName === binding.importedName
        ? `Imported from ${target.templateName}.`
        : `Imported as ${binding.localName} from ${target.templateName} (${binding.importedName}).`;
      item.range = replaceRange;
      item.sortText = `0${binding.localName}`;
      item.insertText = macro.params.length > 0
        ? new vscode.SnippetString().appendText(binding.localName).appendText('(').appendTabstop().appendText(')')
        : `${binding.localName}()`;
      items.push(item);
    }
    return items.length > 0 ? items : undefined;
  }

  provideDefinition(document: vscode.TextDocument, position: vscode.Position): vscode.LocationLink[] | undefined {
    const resolved = this.contextAt(document, position);
    if (resolved === undefined) { return undefined; }
    const { session, path, source, offset } = resolved;
    const context = twigMacroContextAt(source, offset);
    if (context === undefined) { return undefined; }

    if (context.kind === 'import-alias') {
      if (context.import.self || context.import.template === undefined) { return undefined; }
      const template = session.lookup(context.import.template);
      if (template === undefined) { return undefined; }
      const zero = new vscode.Range(0, 0, 0, 0);
      return [{
        originSelectionRange: rangeOf(document, context.import.aliasRange),
        targetUri: session.uriFor(template),
        targetRange: zero,
        targetSelectionRange: zero,
      }];
    }

    const lookup = this.resolveMacroForContext(session, path, document, source, context);
    if (lookup === undefined) { return undefined; }
    return [{
      originSelectionRange: rangeOf(document, lookup.origin),
      targetUri: lookup.target.uri,
      targetRange: rangeInSource(lookup.target.source, lookup.macro.range),
      targetSelectionRange: rangeInSource(lookup.target.source, lookup.macro.nameRange),
    }];
  }

  provideHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
    const resolved = this.contextAt(document, position);
    if (resolved === undefined) { return undefined; }
    const { session, path, source, offset } = resolved;
    const context = twigMacroContextAt(source, offset);
    if (context === undefined) { return undefined; }

    if (context.kind === 'declaration') {
      const refs = this.referencesFor(session, path, context.macro.name, false);
      const uniqueFiles = new Set(refs.map((loc) => loc.uri.toString())).size;
      const content = hoverMarkdown();
      content.appendMarkdown(`$(symbol-method) **Twig macro** · ${inlineCode(`${context.macro.name}${context.macro.signature}`)}\n\n---\n\n`);
      if (refs.length > 0) {
        content.appendMarkdown(`Called or imported ${counted(refs.length, 'time')} across ${counted(uniqueFiles, 'template')}.`);
      } else {
        content.appendMarkdown('No indexed calls or imports found for this macro.');
      }
      return new vscode.Hover(content, rangeOf(document, context.macro.nameRange));
    }

    if (context.kind === 'import-alias') {
      const target = this.resolveTarget(session, path, document, source, context.import.self, context.import.template);
      if (target === undefined) { return undefined; }
      const macros = scanTwigMacros(target.source).declarations;
      const content = hoverMarkdown();
      content.appendMarkdown(`$(symbol-namespace) **Twig macro namespace** · ${inlineCode(context.import.alias)}\n\n---\n\n`);
      content.appendMarkdown(`Imports macros from ${context.import.self ? inlineCode('_self') : fileLink(session, target.projectPath, target.templateName)}.`);
      if (macros.length > 0) {
        content.appendMarkdown(`\n\n**Macros:** ${macros.map((m) => inlineCode(`${m.name}${m.signature}`)).join(', ')}`);
      }
      return new vscode.Hover(content, rangeOf(document, context.import.aliasRange));
    }

    const lookup = this.resolveMacroForContext(session, path, document, source, context);
    if (lookup === undefined) { return undefined; }
    const content = hoverMarkdown();
    content.appendMarkdown(`$(symbol-method) **Twig macro** · ${inlineCode(`${lookup.macro.name}${lookup.macro.signature}`)}\n\n---\n\n`);
    content.appendMarkdown(`Defined in ${fileLink(session, lookup.target.projectPath, lookup.target.templateName)}.`);
    if (lookup.localAlias !== undefined && lookup.localAlias !== lookup.macro.name) {
      content.appendMarkdown(`\n\nImported locally as ${inlineCode(lookup.localAlias)}.`);
    }
    return new vscode.Hover(content, rangeOf(document, lookup.origin));
  }

  provideReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.ReferenceContext,
  ): vscode.Location[] | undefined {
    const resolved = this.contextAt(document, position);
    if (resolved === undefined) { return undefined; }
    const { session, path, source, offset } = resolved;
    const macroContext = twigMacroContextAt(source, offset);
    if (macroContext === undefined) { return undefined; }

    if (macroContext.kind === 'declaration') {
      return this.referencesFor(session, path, macroContext.macro.name, context.includeDeclaration);
    }

    const lookup = this.resolveMacroForContext(session, path, document, source, macroContext);
    if (lookup === undefined) { return undefined; }
    return this.referencesFor(session, lookup.target.projectPath, lookup.macro.name, context.includeDeclaration);
  }

  private contextAt(document: vscode.TextDocument, position: vscode.Position): {
    readonly session: ProjectSession;
    readonly path: string;
    readonly source: string;
    readonly offset: number;
  } | undefined {
    const session = this.sessions.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    if (session === undefined || path === undefined || !path.endsWith('.twig')) { return undefined; }
    const source = readDocumentText(document);
    if (source === undefined) { return undefined; }
    return { session, path, source, offset: document.offsetAt(position) };
  }

  private resolveTarget(
    session: ProjectSession,
    currentPath: string,
    document: vscode.TextDocument,
    currentSource: string,
    self: boolean,
    templateName: string | undefined,
  ): MacroTarget | undefined {
    if (self) {
      const name = session.index.namesForProjectPath(currentPath)[0] ?? currentPath;
      return { projectPath: currentPath, templateName: name, uri: document.uri, source: currentSource };
    }
    if (templateName === undefined) { return undefined; }
    const template = session.lookup(templateName);
    if (template === undefined) { return undefined; }
    const file = frontendIndex(this.sessions, session).get(template.projectPath);
    if (file === undefined) { return undefined; }
    return {
      projectPath: template.projectPath,
      templateName: template.name,
      uri: session.uriFor(template),
      source: file.source,
    };
  }

  private resolveMacroForContext(
    session: ProjectSession,
    currentPath: string,
    document: vscode.TextDocument,
    currentSource: string,
    context: NonNullable<ReturnType<typeof twigMacroContextAt>>,
  ): { readonly target: MacroTarget; readonly macro: TwigMacroDeclaration; readonly origin: OffsetRange; readonly localAlias?: string } | undefined {
    if (context.kind === 'qualified-call' && context.macroName.length > 0) {
      const target = this.resolveTarget(session, currentPath, document, currentSource, context.import.self, context.import.template);
      const macro = target === undefined ? undefined : scanTwigMacros(target.source).declarations.find((d) => d.name === context.macroName);
      return target && macro ? { target, macro, origin: context.nameRange } : undefined;
    }
    if (context.kind === 'direct-call') {
      const target = this.resolveTarget(session, currentPath, document, currentSource, context.binding.self, context.binding.template);
      const macro = target === undefined ? undefined : scanTwigMacros(target.source).declarations.find((d) => d.name === context.binding.importedName);
      return target && macro ? { target, macro, origin: context.nameRange, localAlias: context.binding.localName } : undefined;
    }
    if (context.kind === 'from-name') {
      const target = this.resolveTarget(session, currentPath, document, currentSource, context.binding.self, context.binding.template);
      const macro = target === undefined ? undefined : scanTwigMacros(target.source).declarations.find((d) => d.name === context.binding.importedName);
      const origin = context.onLocalAlias ? context.binding.localNameRange : context.binding.importedNameRange;
      return target && macro ? { target, macro, origin, localAlias: context.binding.localName } : undefined;
    }
    return undefined;
  }

  private referencesFor(
    session: ProjectSession,
    definingPath: string,
    macroName: string,
    includeDeclaration: boolean,
  ): vscode.Location[] {
    const index = frontendIndex(this.sessions, session);
    const locations: vscode.Location[] = [];

    const resolvesToDefining = (filePath: string, self: boolean, template: string | undefined): boolean => {
      if (self) { return filePath === definingPath; }
      return template !== undefined && session.lookup(template)?.projectPath === definingPath;
    };

    for (const file of index.all()) {
      if (!file.projectPath.endsWith('.twig') || !this.sessions.owns(session, file.projectPath)) { continue; }
      const scanned = scanTwigMacros(file.source);
      const ranges: OffsetRange[] = [];

      if (includeDeclaration && file.projectPath === definingPath) {
        for (const decl of scanned.declarations) {
          if (decl.name === macroName) { ranges.push(decl.nameRange); }
        }
      }
      for (const imp of scanned.directImports) {
        if (imp.importedName === macroName && resolvesToDefining(file.projectPath, imp.self, imp.template)) {
          ranges.push(imp.importedNameRange);
        }
      }
      for (const call of scanned.calls) {
        if (call.kind === 'qualified' && call.name === macroName && call.namespaceImport !== undefined) {
          if (resolvesToDefining(file.projectPath, call.namespaceImport.self, call.namespaceImport.template)) {
            ranges.push(call.nameRange);
          }
        } else if (call.kind === 'direct' && call.directImport !== undefined && call.directImport.importedName === macroName) {
          if (resolvesToDefining(file.projectPath, call.directImport.self, call.directImport.template)) {
            ranges.push(call.nameRange);
          }
        }
      }

      if (ranges.length === 0) { continue; }
      const lineIndex = new LineIndex(file.source);
      const uri = session.uriOf(file.projectPath);
      for (const range of ranges) {
        locations.push(new vscode.Location(uri, lineIndex.rangeOf(range)));
      }
    }

    return deduplicateLocations(locations);
  }
}

function macroCompletionItem(
  macro: TwigMacroDeclaration,
  templateName: string,
  range: vscode.Range,
  hasCallParens: boolean,
): vscode.CompletionItem {
  const item = new vscode.CompletionItem(macro.name, vscode.CompletionItemKind.Function);
  item.detail = `Wicker · Twig macro ${macro.signature}`;
  item.documentation = `Defined in ${templateName}.`;
  item.range = range;
  if (!hasCallParens) {
    item.insertText = macro.params.length > 0
      ? new vscode.SnippetString().appendText(macro.name).appendText('(').appendTabstop().appendText(')')
      : `${macro.name}()`;
  }
  return item;
}
