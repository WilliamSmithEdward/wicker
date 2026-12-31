import { resolveOutletReference, stimulusControllerOutletEdit, stimulusHtmlName, stimulusSource, type FrontendReference, type OffsetRange, type StimulusController, type StimulusSource } from '@wicker/core';
import * as vscode from 'vscode';

import { readDocumentText, readSourceText, scanOf, stimulusMemberName } from './frontendProject.js';
import { enginePathOf } from './paths.js';
import { positionInSource } from './ranges.js';
import type { ProjectSession, SessionManager } from './session.js';

/**
 * Offers to write the member a template is already asking for.
 *
 * A binding names a method or a declaration that has to exist in the
 * controller, and when it does not the page simply does nothing: Stimulus
 * attaches no listener and reports nothing. Everything needed to fix it is
 * known here, the controller file, its class body and what the member should
 * be called, so the edit is offered rather than described.
 *
 * Only a missing member is offered. A binding that already resolves needs no
 * action, and a controller that is not registered has no file to write to,
 * so it is offered a file instead. A controller that is registered is offered
 * a connection to another one, through an outlet.
 */
export class StimulusMemberActionProvider implements vscode.CodeActionProvider {
  static readonly metadata: vscode.CodeActionProviderMetadata = {
    providedCodeActionKinds: [vscode.CodeActionKind.QuickFix, vscode.CodeActionKind.RefactorRewrite],
  };

  constructor(private readonly sessions: SessionManager) {}

  async provideCodeActions(document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection, _context?: vscode.CodeActionContext, token?: vscode.CancellationToken): Promise<vscode.CodeAction[]> {
    if (token?.isCancellationRequested) { return []; }
    const session = this.sessions.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    if (!session || !path?.endsWith('.twig')) { return []; }

    const documentText = readDocumentText(document);
    if (documentText === undefined) { return []; }
    const version = document.version;
    const offset = document.offsetAt(range.start);
    const found = scanOf(session, path, documentText, true).references.find((entry) =>
      offset >= entry.range.start && offset <= entry.range.end);
    if (!found || !ADDABLE.includes(found.kind) || found.name.length === 0) { return []; }

    const controllers = session.frontend.controllers.filter((entry) => this.sessions.owns(session, entry.projectPath));
    if (found.kind === 'controller') {
      return controllers.some((entry) => entry.name === found.name)
        ? connectAction(document, documentText, found, controllers)
        : createController(session, controllers, found.name);
    }

    // Outlet, value, and class HTML attributes name their controller as a prefix
    // of their own name; resolve the controller and member name consistently.
    let reference: FrontendReference | undefined;
    if (found.kind === 'outlet') {
      reference = resolveOutletReference(found, controllers);
    } else if ((found.kind === 'value' || found.kind === 'class') && found.controller === undefined) {
      const split = stimulusMemberName(found, controllers);
      if (split.controllerName !== undefined && split.name.length > 0) {
        const name = found.kind === 'value'
          ? split.name.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase())
          : split.name;
        reference = { ...found, controller: split.controllerName, name, range: split.range };
      }
    } else {
      reference = found;
    }
    const controller = reference && controllers.find((entry) => entry.name === reference.controller);
    if (!reference || !controller) { return []; }

    const uri = session.uriOf(controller.projectPath);
    const controllerText = await readSourceText(session, controller.projectPath);
    if (controllerText === undefined || token?.isCancellationRequested ||
      document.version !== version || this.sessions.sessionFor(document) !== session) {
      return [];
    }

    const cached = session.frontendSources.index.get(controller.projectPath);
    const info = cached?.sourceRetained && cached.source === controllerText && cached.stimulus
      ? cached.stimulus : stimulusSource(controllerText);
    if (info.bodyRange === undefined || alreadyDeclared(info, reference)) { return []; }

    const edit = edited(controllerText, uri.path.endsWith('.ts'), info, reference);
    const action = new vscode.CodeAction(edit.title, vscode.CodeActionKind.QuickFix);
    action.edit = new vscode.WorkspaceEdit();
    action.edit.insert(uri, positionInSource(controllerText, edit.offset), edit.text);
    action.isPreferred = true;
    // Opening the file is part of the fix: an edit applied out of sight is
    // hard to trust and hard to undo deliberately.
    action.command = { command: 'vscode.open', title: 'Open the controller', arguments: [uri] };
    return [action];
  }
}

/**
 * Connects the controller on an element to another through an outlet: the
 * declaration in the controller and the binding on the element, in one edit.
 *
 * The selector written is the general one, matching every element the other
 * controller is attached to. Narrowing it is a decision about the page that
 * only its author can make, so it is left in view to be edited. Without a
 * peer the choice is asked for; a caller that knows it passes it.
 */
export async function connectOutlet(sessions: SessionManager, uri: vscode.Uri, offset: number, name: string,
  peer?: string): Promise<boolean> {
  let document: vscode.TextDocument;
  try {
    document = await vscode.workspace.openTextDocument(uri);
  } catch {
    return false;
  }
  const session = sessions.sessionFor(document);
  const path = session?.relativePathOf(enginePathOf(document.uri));
  if (!session || path === undefined) { return false; }

  const controllers = session.frontend.controllers.filter((entry) => sessions.owns(session, entry.projectPath));
  const controller = controllers.find((entry) => entry.name === name);
  const initialSource = readDocumentText(document);
  if (!controller || initialSource === undefined) { return false; }
  const initialFound = scanOf(session, path, initialSource, true).references.find((entry) =>
    entry.kind === 'controller' && entry.name === name && offset >= entry.range.start && offset <= entry.range.end);
  if (initialFound === undefined || !canConnectOutletAt(initialSource, initialFound.range)) { return false; }

  const chosen = peer ?? (await vscode.window.showQuickPick(
    controllers.filter((entry) => entry.name !== name).map((entry) => ({ label: entry.name, description: entry.projectPath })),
    { placeHolder: `Controller to reach from ${name} through an outlet` }))?.label;
  if (chosen === undefined || chosen === name || !controllers.some((entry) => entry.name === chosen)) { return false; }
  if (document.isClosed || sessions.sessionFor(document) !== session) { return false; }

  // Re-read the document after the user prompt so edits made while QuickPick
  // was open never apply against a stale offset.
  const version = document.version;
  const source = readDocumentText(document);
  if (source === undefined) { return false; }
  const found = scanOf(session, path, source, true).references.find((entry) =>
    entry.kind === 'controller' && entry.name === name && offset >= entry.range.start && offset <= entry.range.end);
  if (found === undefined) { return false; }

  const edit = new vscode.WorkspaceEdit();
  const selector = `[data-controller~='${chosen}']`;
  const end = attributeEnd(source, found.range);
  if (end !== undefined) {
    const attribute = `data-${name}-${chosen}-outlet`;
    // Scan the full enclosing HTML start tag (skipping quoted attribute values
    // such as `data-action="click->..."`) so an existing outlet binding is not written twice.
    const tag = enclosingHtmlTag(source, found.range.start, end);
    if (!tag.includes(`${attribute}=`)) {
      edit.insert(uri, document.positionAt(end), ` ${attribute}="${selector}"`);
    }
  } else {
    const helperEdit = stimulusControllerOutletEdit(source, found.range, chosen, selector);
    if (helperEdit === undefined) { return false; }
    if (!helperEdit.alreadyBound) {
      edit.insert(uri, document.positionAt(helperEdit.offset), helperEdit.text);
    }
  }

  const controllerUri = session.uriOf(controller.projectPath);
  let controllerDocument: vscode.TextDocument;
  try {
    controllerDocument = await vscode.workspace.openTextDocument(controllerUri);
  } catch {
    return false;
  }
  if (document.isClosed || document.version !== version || sessions.sessionFor(document) !== session) {
    return false;
  }
  const controllerSource = readDocumentText(controllerDocument);
  if (controllerSource === undefined) { return false; }
  const info = stimulusSource(controllerSource);
  if (info.bodyRange !== undefined && !info.outlets.some((outlet) => outlet.name === chosen)) {
    const declaration = edited(controllerSource, controllerUri.path.endsWith('.ts'), info,
      { kind: 'outlet', name: chosen, controller: name, range: found.range });
    edit.insert(controllerUri, controllerDocument.positionAt(declaration.offset), declaration.text);
  }

  if (edit.size > 0 && !await vscode.workspace.applyEdit(edit)) { return false; }
  // Beside, so the binding just written stays in view next to its declaration.
  await vscode.window.showTextDocument(controllerDocument, { preview: true, viewColumn: vscode.ViewColumn.Beside });
  return true;
}

/**
 * Offers to create a controller a template binds but nothing registers.
 *
 * Stimulus names the file from the identifier, so where it belongs is not a
 * guess: the configured controller directory, and `user-card` becomes
 * `user_card_controller.js`. Without the console that directory is unknown,
 * and inventing one would create a file Stimulus never loads. The file is
 * TypeScript when every controller the project has is, so it matches them.
 */
function createController(session: ProjectSession, controllers: readonly StimulusController[], name: string): vscode.CodeAction[] {
  const directory = session.frontend.controllerDirectory;
  if (directory === undefined || !IDENTIFIER.test(name)) { return []; }

  const typescript = controllers.length > 0 && controllers.every((entry) => entry.projectPath.endsWith('.ts'));
  const projectPath = `${directory}/${name.replaceAll('--', '/').replaceAll('-', '_')}_controller.${typescript ? 'ts' : 'js'}`;
  const uri = session.uriOf(projectPath);

  const action = new vscode.CodeAction(`Create ${projectPath}`, vscode.CodeActionKind.QuickFix);
  action.edit = new vscode.WorkspaceEdit();
  action.edit.createFile(uri, { ignoreIfExists: true });
  action.edit.insert(uri, new vscode.Position(0, 0), CONTROLLER_SCAFFOLD);
  action.isPreferred = true;
  action.command = { command: 'vscode.open', title: 'Open the new controller', arguments: [uri] };
  return [action];
}

/**
 * Offers to reach another controller from this element through an outlet,
 * whether the controller is bound via `data-controller="..."` or
 * `stimulus_controller('...')`.
 */
function connectAction(
  document: vscode.TextDocument,
  source: string,
  found: FrontendReference,
  controllers: readonly StimulusController[],
): vscode.CodeAction[] {
  if (!controllers.some((entry) => entry.name !== found.name)) { return []; }
  if (!canConnectOutletAt(source, found.range)) { return []; }
  const action = new vscode.CodeAction(`Connect ${found.name} to another controller through an outlet...`,
    vscode.CodeActionKind.RefactorRewrite);
  action.command = { command: 'wicker.connectOutlet', title: 'Connect through an outlet',
    arguments: [document.uri, found.range.start, found.name] };
  return [action];
}

function canConnectOutletAt(source: string, range: OffsetRange): boolean {
  return attributeEnd(source, range) !== undefined
    || stimulusControllerOutletEdit(source, range, '__probe__', '') !== undefined;
}

/**
 * The offset just past the closing quote of the `data-controller` attribute
 * holding a reference, or nothing when the reference is written elsewhere.
 */
function attributeEnd(source: string, range: OffsetRange): number | undefined {
  const opening = /data-controller\s*=\s*(["'])[^"']*$/.exec(source.slice(Math.max(0, range.start - 200), range.start));
  if (opening === null) { return undefined; }
  const closing = source.indexOf(opening[1] ?? '"', range.end);
  return closing === -1 ? undefined : closing + 1;
}

/**
 * Extracts the HTML start tag enclosing `aroundOffset` while skipping quoted
 * attribute values (such as `data-action="click->..."`) and Twig delimiters.
 */
function enclosingHtmlTag(source: string, aroundOffset: number, afterAttrEnd: number): string {
  // Walk backward to the nearest unquoted `<tag` opener.
  let open = aroundOffset;
  let quote = '';
  for (let i = aroundOffset; i >= 0; i--) {
    const ch = source[i]!;
    if (quote) {
      if (ch === quote) { quote = ''; }
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '<' && /[a-zA-Z]/.test(source[i + 1] ?? '')) {
      open = i;
      break;
    }
  }
  // Walk forward from `afterAttrEnd` to the unquoted closing `>` of that tag.
  let close = source.length;
  quote = '';
  for (let i = afterAttrEnd; i < source.length; i++) {
    const ch = source[i]!;
    if (quote) {
      if (ch === quote) { quote = ''; }
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '{' && ['{', '%', '#'].includes(source[i + 1] ?? '')) {
      const endSeq = source[i + 1] === '{' ? '}}' : `${source[i + 1]!}}`;
      const endTwig = source.indexOf(endSeq, i + 2);
      i = endTwig === -1 ? source.length : endTwig + 1;
      continue;
    }
    if (ch === '>') {
      close = i + 1;
      break;
    }
  }
  return source.slice(open, close);
}

const CONTROLLER_SCAFFOLD = `import { Controller } from '@hotwired/stimulus';

export default class extends Controller {
    connect() {
    }
}
`;

const ADDABLE: readonly FrontendReference['kind'][] = ['controller', 'action', 'target', 'value', 'class', 'outlet'];

/** Identifier characters StimulusBundle maps back to a file name. */
const IDENTIFIER = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:--[a-z0-9]+(?:-[a-z0-9]+)*)*$/;

function alreadyDeclared(info: StimulusSource, reference: FrontendReference): boolean {
  const list = reference.kind === 'action' ? info.actions : declared(info, reference.kind);
  if (list.some((member) => member.name === reference.name)) { return true; }
  if (reference.kind === 'value' || reference.kind === 'class') {
    const normalized = stimulusHtmlName(reference.name).replaceAll('_', '-');
    return list.some((member) => stimulusHtmlName(member.name).replaceAll('_', '-') === normalized);
  }
  return false;
}

/** The static list a declaration of this kind joins. */
function declared(info: StimulusSource, kind: FrontendReference['kind']): readonly { readonly name: string; readonly range: OffsetRange }[] {
  return kind === 'target' ? info.targets : kind === 'value' ? info.values : kind === 'outlet' ? info.outlets : info.classes;
}

/**
 * Where to write, and what.
 *
 * A method goes just inside the closing brace, with a typed parameter when
 * the file is TypeScript. A declaration joins its static list when one
 * exists (including empty `[]` / `{}`), and starts one at the top of the body
 * when it does not, which is where every Stimulus controller keeps them.
 */
function edited(sourceText: string, isTypeScript: boolean, info: StimulusSource, reference: FrontendReference):
{ title: string; offset: number; text: string } {
  const body = info.bodyRange!;
  const indent = indentOf(sourceText, body.start);

  if (reference.kind === 'action') {
    const parameter = isTypeScript ? 'event: Event' : 'event';
    return {
      title: `Add ${reference.name}() to this controller`,
      offset: body.end - 1,
      text: `\n${indent}${reference.name}(${parameter}) {\n${indent}${indent}\n${indent}}\n`,
    };
  }

  const entry = reference.kind === 'value' ? `${reference.name}: String` : `'${reference.name}'`;
  const existingRange = reference.kind === 'value' ? info.valuesRange
    : reference.kind === 'target' ? info.targetsRange
      : reference.kind === 'class' ? info.classesRange
        : reference.kind === 'outlet' ? info.outletsRange : undefined;

  if (existingRange !== undefined) {
    let insertAt = existingRange.end;
    while (insertAt > existingRange.start && /\s/.test(sourceText[insertAt - 1]!)) {
      insertAt--;
    }
    const empty = insertAt === existingRange.start;
    const trailingComma = !empty && sourceText[insertAt - 1] === ',';
    const text = empty
      ? (reference.kind === 'value' ? ` ${entry} ` : entry)
      : trailingComma ? ` ${entry}` : `, ${entry}`;
    return { title: `Add ${reference.name} to static ${plural(reference.kind)}`, offset: insertAt, text };
  }

  const last = declared(info, reference.kind).at(-1);
  if (last) {
    return { title: `Add ${reference.name} to static ${plural(reference.kind)}`,
      offset: last.range.end + 1, text: `, ${entry}` };
  }

  const brackets = reference.kind === 'value' ? ['{ ', ' }'] : ['[', ']'];
  return {
    title: `Declare static ${plural(reference.kind)} with ${reference.name}`,
    offset: body.start + 1,
    text: `\n${indent}static ${plural(reference.kind)} = ${brackets[0]}${entry}${brackets[1]};\n`,
  };
}

function plural(kind: FrontendReference['kind']): string {
  return kind === 'class' ? 'classes' : `${kind}s`;
}

/** The indentation the file already uses, so an inserted member matches it. */
function indentOf(source: string, bodyStart: number): string {
  const after = source.slice(bodyStart + 1);
  const match = /\n([ \t]+)\S/.exec(after);
  return match?.[1] ?? '  ';
}
