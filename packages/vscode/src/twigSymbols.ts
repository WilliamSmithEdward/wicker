import * as vscode from 'vscode';

import { twigDocumentSymbols, type TwigSymbol, type TwigSymbolKind } from '@wicker/core';

import { readDocumentText } from './frontendProject.js';
import { rangeOf } from './ranges.js';
import type { SessionManager } from './session.js';

/**
 * Provides hierarchical Outline (`Ctrl+Shift+O`) and editor Breadcrumbs for
 * Twig templates: `{% props %}`, `{% types %}`, `{% block %}`, `{% macro %}`,
 * `{% set %}`, `{% embed %}`, `{% component %}`, and `<twig:...>` elements.
 */
export class TwigDocumentSymbolProvider implements vscode.DocumentSymbolProvider {
  constructor(private readonly sessions: SessionManager) {}

  provideDocumentSymbols(document: vscode.TextDocument): vscode.DocumentSymbol[] | undefined {
    const session = this.sessions.sessionFor(document);
    if (session === undefined) { return undefined; }
    const source = readDocumentText(document);
    if (source === undefined) { return undefined; }
    return twigDocumentSymbols(source).map((symbol) => toDocumentSymbol(document, symbol));
  }
}

function toDocumentSymbol(document: vscode.TextDocument, symbol: TwigSymbol): vscode.DocumentSymbol {
  const selectionRange = rangeOf(document, symbol.selectionRange);
  const fullRange = rangeOf(document, symbol.range).union(selectionRange);
  const node = new vscode.DocumentSymbol(
    symbol.name,
    symbol.detail ?? '',
    symbolKindOf(symbol.kind),
    fullRange,
    selectionRange,
  );
  node.children = symbol.children.map((child) => toDocumentSymbol(document, child));
  return node;
}

function symbolKindOf(kind: TwigSymbolKind): vscode.SymbolKind {
  switch (kind) {
    case 'props': return vscode.SymbolKind.Interface;
    case 'types': return vscode.SymbolKind.TypeParameter;
    case 'block': return vscode.SymbolKind.Namespace;
    case 'macro': return vscode.SymbolKind.Function;
    case 'variable': return vscode.SymbolKind.Variable;
    case 'embed': return vscode.SymbolKind.Module;
    case 'component': return vscode.SymbolKind.Class;
  }
}
