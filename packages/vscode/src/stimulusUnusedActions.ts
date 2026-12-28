import * as vscode from 'vscode';

import { readDocumentText } from './frontendProject.js';
import type { SessionManager } from './session.js';

const UNUSED_CODES = new Set(['unused-stimulus-member', 'unused-stimulus-member-in-controller']);

/**
 * Offers a one-click Quick Fix to remove an unused entry from
 * `static targets`, `static values`, `static classes`, or `static outlets`.
 */
export class UnusedStimulusActionProvider implements vscode.CodeActionProvider {
  static readonly metadata: vscode.CodeActionProviderMetadata = {
    providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
  };

  constructor(private readonly sessions: SessionManager) {}

  provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range,
    context: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    if (this.sessions.sessionFor(document) === undefined) { return []; }
    const source = readDocumentText(document);
    if (source === undefined) { return []; }

    const actions: vscode.CodeAction[] = [];
    for (const diagnostic of context.diagnostics) {
      if (diagnostic.source !== 'wicker' || typeof diagnostic.code !== 'string' || !UNUSED_CODES.has(diagnostic.code)) {
        continue;
      }
      const deletion = removalRangeForMember(source, document.offsetAt(diagnostic.range.start), document.offsetAt(diagnostic.range.end));
      if (deletion === undefined) { continue; }

      const name = document.getText(diagnostic.range);
      const action = new vscode.CodeAction(`Remove unused declaration "${name}"`, vscode.CodeActionKind.QuickFix);
      action.diagnostics = [diagnostic];
      action.isPreferred = true;
      const edit = new vscode.WorkspaceEdit();
      edit.delete(document.uri, new vscode.Range(document.positionAt(deletion.start), document.positionAt(deletion.end)));
      action.edit = edit;
      actions.push(action);
    }
    return actions;
  }
}

/**
 * Computes the character range to delete for a single entry inside an array
 * (`['a', 'b']`) or object (`{ a: String, b: { type: Number, default: 1 } }`),
 * consuming its surrounding quotes/value and either its trailing or leading comma.
 */
function removalRangeForMember(source: string, rawStart: number, rawEnd: number): { start: number; end: number } | undefined {
  let start = rawStart;
  let end = rawEnd;
  // Expand over surrounding quotes when the member is a string literal (`'foo'` / `"foo"`).
  const prev = source[start - 1];
  if ((prev === "'" || prev === '"') && source[end] === prev) {
    start--;
    end++;
  }

  // If followed by `:`, this is a `static values` object entry — advance past its value expression.
  let probe = end;
  while (probe < source.length && /\s/.test(source[probe]!)) { probe++; }
  if (source[probe] === ':') {
    probe++;
    let depth = 0;
    let quote = '';
    while (probe < source.length) {
      const ch = source[probe]!;
      if (quote) {
        if (ch === '\\') { probe += 2; continue; }
        if (ch === quote) { quote = ''; }
      } else if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '{' || ch === '[' || ch === '(') {
        depth++;
      } else if (ch === '}' || ch === ']' || ch === ')') {
        if (depth === 0) { break; }
        depth--;
      } else if (ch === ',' && depth === 0) {
        break;
      }
      probe++;
    }
    end = probe;
  }

  // Prefer consuming a trailing comma (plus trailing horizontal spaces/newline on that line).
  let after = end;
  while (after < source.length && /[ \t]/.test(source[after]!)) { after++; }
  if (source[after] === ',') {
    after++;
    while (after < source.length && /[ \t]/.test(source[after]!)) { after++; }
    if (source[after] === '\r') { after++; }
    if (source[after] === '\n') {
      after++;
      // Also consume leading indentation on this entry's line when deleting a full line.
      let lineStart = start;
      while (lineStart > 0 && /[ \t]/.test(source[lineStart - 1]!)) { lineStart--; }
      if (lineStart === 0 || source[lineStart - 1] === '\n') { start = lineStart; }
    }
    return { start, end: after };
  }

  // Otherwise consume a leading comma (for the last item in a list/object).
  let before = start;
  while (before > 0 && /\s/.test(source[before - 1]!)) { before--; }
  if (before > 0 && source[before - 1] === ',') {
    return { start: before - 1, end };
  }

  // Sole item in `['only']` or `{ only: String }`.
  return { start, end };
}
