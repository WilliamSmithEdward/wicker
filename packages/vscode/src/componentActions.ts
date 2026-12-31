import * as vscode from 'vscode';

import {
  scanComponentDetails,
  type ComponentProp,
  type ComponentUsage,
} from '@wicker/core';

import { missingRequiredPropsForUsage } from './componentDiagnostics.js';
import { frontendIndex, readDocumentText } from './frontendProject.js';
import { LineIndex, rangeOf } from './ranges.js';
import type { ProjectSession, SessionManager } from './session.js';

const SAFE_COMPONENT_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*(?::[a-zA-Z_][a-zA-Z0-9_]*)*$/;
const SAFE_PROP_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Quick Fixes for Twig Component diagnostics:
 * - Insert missing required props on anonymous component calls.
 * - Scaffold `templates/components/<Name>.html.twig` for unknown components.
 * - Append a missing `{% block <name> %}{% endblock %}` to an owned component template.
 */
export class ComponentActionProvider implements vscode.CodeActionProvider {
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
    const source = session === undefined ? undefined : readDocumentText(document);
    if (session === undefined || source === undefined) { return []; }

    const relevant = context.diagnostics.filter((diagnostic) =>
      diagnostic.source === 'wicker' &&
      (diagnostic.code === 'missing-required-prop' ||
        diagnostic.code === 'unknown-component' ||
        diagnostic.code === 'unknown-component-slot') &&
      diagnostic.range.intersection(range) !== undefined,
    );
    if (relevant.length === 0) { return []; }

    const scanned = scanComponentDetails(source);
    const byName = new Map(session.components.components.map((entry) => [entry.name, entry]));
    const actions: vscode.CodeAction[] = [];

    for (const diagnostic of relevant) {
      if (diagnostic.code === 'missing-required-prop') {
        const usage = scanned.usages.find((entry) => !entry.closing && rangeOf(document, entry.range).isEqual(diagnostic.range));
        const component = usage === undefined ? undefined : byName.get(usage.name);
        if (usage === undefined || component === undefined) { continue; }
        const missing = missingRequiredPropsForUsage(this.sessions, session, component, usage);
        const fix = missing.length === 0 ? undefined : insertPropsAction(document, source, usage, missing, diagnostic);
        if (fix !== undefined) { actions.push(fix); }
      } else if (diagnostic.code === 'unknown-component') {
        const usage = scanned.usages.find((entry) => !entry.closing && rangeOf(document, entry.range).isEqual(diagnostic.range));
        if (usage === undefined) { continue; }
        const fix = createComponentAction(session, usage, diagnostic);
        if (fix !== undefined) { actions.push(fix); }
      } else if (diagnostic.code === 'unknown-component-slot') {
        const slot = scanned.slots.find((entry) => rangeOf(document, entry.range).isEqual(diagnostic.range));
        const component = slot === undefined ? undefined : byName.get(slot.component);
        if (slot === undefined || component === undefined) { continue; }
        const fix = addComponentSlotAction(this.sessions, session, component.template, slot.name, diagnostic);
        if (fix !== undefined) { actions.push(fix); }
      }
    }

    return actions;
  }
}

function insertPropsAction(
  document: vscode.TextDocument,
  source: string,
  usage: ComponentUsage,
  missing: readonly ComponentProp[],
  diagnostic: vscode.Diagnostic,
): vscode.CodeAction | undefined {
  const edit = new vscode.WorkspaceEdit();
  if (usage.syntax === 'html') {
    if (usage.tagInsertOffset === undefined) { return undefined; }
    const text = ` ${missing.map((prop) => `${prop.name}=""`).join(' ')}`;
    edit.insert(document.uri, document.positionAt(usage.tagInsertOffset), text);
  } else if (usage.syntax === 'call' || usage.syntax === 'tag') {
    const pairs = missing.map((prop) => `${prop.name}: ''`).join(', ');
    if (usage.propsMapRange !== undefined) {
      const inserted = insertIntoTwigMap(source, usage.propsMapRange.start, usage.propsMapRange.end, pairs);
      edit.insert(document.uri, document.positionAt(inserted.offset), inserted.text);
    } else if (usage.nameTokenEnd !== undefined) {
      const prefix = usage.syntax === 'tag'
        ? ' with '
        : usage.nameArgNamed ? ', props: ' : ', ';
      edit.insert(document.uri, document.positionAt(usage.nameTokenEnd), `${prefix}{ ${pairs} }`);
    } else {
      return undefined;
    }
  } else {
    return undefined;
  }

  const label = missing.length === 1
    ? `Add required prop "${missing[0]!.name}"`
    : `Add required props (${missing.map((prop) => prop.name).join(', ')})`;
  const action = new vscode.CodeAction(label, vscode.CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  action.isPreferred = true;
  action.edit = edit;
  return action;
}

function createComponentAction(
  session: ProjectSession,
  usage: ComponentUsage,
  diagnostic: vscode.Diagnostic,
): vscode.CodeAction | undefined {
  if (!SAFE_COMPONENT_NAME.test(usage.name)) { return undefined; }
  const templateName = `components/${usage.name.replaceAll(':', '/')}.html.twig`;
  const target = session.suggestedPathFor(templateName);
  if (target === undefined) { return undefined; }

  const propNames = [...new Set((usage.props ?? [])
    .map((prop) => prop.name)
    .filter((name) => SAFE_PROP_NAME.test(name)))];
  const propsHeader = propNames.length > 0
    ? `{% props ${propNames.map((name) => `${name} = ''`).join(', ')} %}\n\n`
    : '';
  const scaffold = `${propsHeader}<div{{ attributes }}>\n    {% block content %}{% endblock %}\n</div>\n`;

  const action = new vscode.CodeAction(`Create ${target.projectPath}`, vscode.CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  action.isPreferred = true;

  const edit = new vscode.WorkspaceEdit();
  edit.createFile(target.uri, { ignoreIfExists: true });
  edit.insert(target.uri, new vscode.Position(0, 0), scaffold);
  action.edit = edit;
  action.command = {
    command: 'vscode.open',
    title: 'Open the new component template',
    arguments: [target.uri],
  };
  return action;
}

function addComponentSlotAction(
  sessions: SessionManager,
  session: ProjectSession,
  componentTemplate: string,
  slotName: string,
  diagnostic: vscode.Diagnostic,
): vscode.CodeAction | undefined {
  if (!SAFE_PROP_NAME.test(slotName)) { return undefined; }
  const template = session.lookup(componentTemplate);
  if (template === undefined || !sessions.owns(session, template.projectPath)) { return undefined; }
  const file = frontendIndex(sessions, session).get(template.projectPath);
  if (file === undefined) { return undefined; }

  const source = file.source;
  const endPos = new LineIndex(source).positionAt(source.length);
  const leading = source.length === 0 ? '' : source.endsWith('\n') ? '\n' : '\n\n';
  const snippet = `${leading}{% block ${slotName} %}{% endblock %}\n`;
  const targetUri = session.uriFor(template);

  const action = new vscode.CodeAction(`Add {% block ${slotName} %} to ${template.name}`, vscode.CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  action.isPreferred = true;

  const edit = new vscode.WorkspaceEdit();
  edit.insert(targetUri, endPos, snippet);
  action.edit = edit;
  return action;
}

/** Computes a clean insertion offset and text inside an existing Twig `{ ... }` literal map. */
export function insertIntoTwigMap(
  source: string,
  start: number,
  end: number,
  pairs: string,
): { readonly offset: number; readonly text: string } {
  const inner = source.slice(start, end);
  const trimmed = inner.trim();
  if (trimmed.length === 0) {
    const padLeft = inner.startsWith(' ') ? '' : ' ';
    const padRight = inner.endsWith(' ') ? '' : ' ';
    return { offset: start, text: `${padLeft}${pairs}${padRight}` };
  }
  let lastNonWs = end;
  while (lastNonWs > start && /\s/.test(source[lastNonWs - 1]!)) { lastNonWs--; }
  const trailingComma = source[lastNonWs - 1] === ',';
  return {
    offset: lastNonWs,
    text: trailingComma ? ` ${pairs}` : `, ${pairs}`,
  };
}
