import * as vscode from 'vscode';

import type { OffsetRange } from '@wicker/core';

/** The editor's range for the engine's offsets into a document. */
export function rangeOf(document: vscode.TextDocument, range: OffsetRange): vscode.Range {
  return new vscode.Range(document.positionAt(range.start), document.positionAt(range.end));
}

/** The same, in a file the caller has only the text of, such as one read from the index. */
export function rangeInSource(source: string, range: OffsetRange): vscode.Range {
  return new vscode.Range(positionInSource(source, range.start), positionInSource(source, range.end));
}

export function positionInSource(source: string, offset: number): vscode.Position {
  const clamped = Math.max(0, Math.min(offset, source.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (source.charCodeAt(i) === 10 /* \n */) {
      line++;
      lineStart = i + 1;
    }
  }
  return new vscode.Position(line, clamped - lineStart);
}
