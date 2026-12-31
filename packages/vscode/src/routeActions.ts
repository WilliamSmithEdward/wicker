import * as vscode from 'vscode';

import { phpRouteCalls, type RouteCall } from '@wicker/core';

import { insertIntoTwigMap } from './componentActions.js';
import { readDocumentText, scanOf } from './frontendProject.js';
import { enginePathOf } from './paths.js';
import { rangeOf } from './ranges.js';
import type { SessionManager } from './session.js';

const BARE_TWIG_KEY = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Quick Fix for `missing-route-parameter` diagnostics in Twig (`path()` /
 * `url()`) and PHP (`redirectToRoute()` / `generateUrl()`). Inserts every
 * missing required route parameter into a new or existing literal parameter map.
 */
export class RouteParameterActionProvider implements vscode.CodeActionProvider {
  static readonly metadata: vscode.CodeActionProviderMetadata = {
    providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
  };

  constructor(private readonly sessions: SessionManager) {}

  provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    const session = this.sessions.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    if (session === undefined || path === undefined) { return []; }
    const isTwig = path.endsWith('.twig');
    const isPhp = path.endsWith('.php');
    if (!isTwig && !isPhp) { return []; }

    const relevant = context.diagnostics.filter((diagnostic) =>
      diagnostic.source === 'wicker' &&
      diagnostic.code === 'missing-route-parameter' &&
      diagnostic.range.intersection(range) !== undefined,
    );
    if (relevant.length === 0) { return []; }

    const source = readDocumentText(document);
    if (source === undefined) { return []; }
    const calls: readonly RouteCall[] = isTwig ? scanOf(session, path, source, true).routeCalls : phpRouteCalls(source);
    const routes = session.frontend.routes;
    const actions: vscode.CodeAction[] = [];

    for (const diagnostic of relevant) {
      const call = calls.find((candidate) => rangeOf(document, candidate.nameRange).isEqual(diagnostic.range));
      if (call === undefined || call.keys === undefined) { continue; }
      const route = routes.find((entry) => entry.name === call.name || entry.canonical === call.name);
      if (route === undefined) { continue; }
      const missing = route.parameters.filter((param) => param.required && !call.keys!.includes(param.name));
      if (missing.length === 0) { continue; }

      const edit = isTwig
        ? twigRouteEdit(document, source, call, missing.map((p) => p.name))
        : phpRouteEdit(document, source, call, missing.map((p) => p.name));
      if (edit === undefined) { continue; }

      const label = missing.length === 1
        ? `Add missing parameter "${missing[0]!.name}"`
        : `Add missing parameters (${missing.map((p) => p.name).join(', ')})`;
      const action = new vscode.CodeAction(label, vscode.CodeActionKind.QuickFix);
      action.diagnostics = [diagnostic];
      action.isPreferred = true;
      action.edit = edit;
      actions.push(action);
    }

    return actions;
  }
}

function twigRouteEdit(
  document: vscode.TextDocument,
  source: string,
  call: RouteCall,
  missingNames: readonly string[],
): vscode.WorkspaceEdit | undefined {
  const pairs = missingNames.map((name) => {
    const key = BARE_TWIG_KEY.test(name) ? name : `'${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    return `${key}: ''`;
  }).join(', ');

  const edit = new vscode.WorkspaceEdit();
  if (call.arguments !== undefined) {
    const inserted = insertIntoTwigMap(source, call.arguments.start, call.arguments.end, pairs);
    edit.insert(document.uri, document.positionAt(inserted.offset), inserted.text);
    return edit;
  }
  if (call.firstArgEnd !== undefined) {
    const prefix = call.firstArgNamed ? ', parameters: ' : ', ';
    edit.insert(document.uri, document.positionAt(call.firstArgEnd), `${prefix}{ ${pairs} }`);
    return edit;
  }
  return undefined;
}

function phpRouteEdit(
  document: vscode.TextDocument,
  source: string,
  call: RouteCall,
  missingNames: readonly string[],
): vscode.WorkspaceEdit | undefined {
  const pairs = missingNames.map((name) => `'${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' => ''`).join(', ');
  const edit = new vscode.WorkspaceEdit();
  if (call.arguments !== undefined) {
    const inner = source.slice(call.arguments.start, call.arguments.end);
    const trimmed = inner.trim();
    if (trimmed.length === 0) {
      edit.insert(document.uri, document.positionAt(call.arguments.start), pairs);
    } else {
      let lastNonWs = call.arguments.end;
      while (lastNonWs > call.arguments.start && /\s/.test(source[lastNonWs - 1]!)) { lastNonWs--; }
      const trailingComma = source[lastNonWs - 1] === ',';
      edit.insert(document.uri, document.positionAt(lastNonWs), trailingComma ? ` ${pairs}` : `, ${pairs}`);
    }
    return edit;
  }
  if (call.firstArgEnd !== undefined) {
    const prefix = call.firstArgNamed ? ', parameters: ' : ', ';
    edit.insert(document.uri, document.positionAt(call.firstArgEnd), `${prefix}[${pairs}]`);
    return edit;
  }
  return undefined;
}
