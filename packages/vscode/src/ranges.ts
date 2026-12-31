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

/** Precomputed line-start table for O(log lines) offset-to-position conversions. */
export class LineIndex {
  private readonly lineStarts: number[];
  private readonly length: number;

  constructor(source: string) {
    this.length = source.length;
    const starts: number[] = [0];
    for (let i = 0; i < source.length; i++) {
      if (source.charCodeAt(i) === 10 /* \n */) {
        starts.push(i + 1);
      }
    }
    this.lineStarts = starts;
  }

  positionAt(offset: number): vscode.Position {
    const clamped = Math.max(0, Math.min(offset, this.length));
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this.lineStarts[mid]! <= clamped) { lo = mid; }
      else { hi = mid - 1; }
    }
    return new vscode.Position(lo, clamped - this.lineStarts[lo]!);
  }

  offsetAt(position: vscode.Position): number {
    if (position.line < 0) { return 0; }
    if (position.line >= this.lineStarts.length) { return this.length; }
    const start = this.lineStarts[position.line]!;
    const nextStart = position.line + 1 < this.lineStarts.length ? this.lineStarts[position.line + 1]! : this.length;
    return Math.max(0, Math.min(start + Math.max(0, position.character), nextStart));
  }

  rangeOf(range: OffsetRange): vscode.Range {
    return new vscode.Range(this.positionAt(range.start), this.positionAt(range.end));
  }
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
