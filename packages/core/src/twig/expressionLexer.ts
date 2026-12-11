import type { OffsetRange } from '../php/templateReferences.js';

export interface TwigExpressionToken extends OffsetRange {
  readonly value: string;
  readonly kind: 'name' | 'string' | 'number' | 'punctuation';
}

const NAME = /^[a-zA-Z_\u0080-\uffff][a-zA-Z0-9_\u0080-\uffff]*$/;

const TOKEN_PATTERN = /\s+|[a-zA-Z_\u0080-\uffff][a-zA-Z0-9_\u0080-\uffff]*|\d+(?:\.\d+)?|\?\.|=>|==|!=|<=|>=|\?\?|\.\.|\*\*|\/\/|./gy;

/** Strings stay opaque, including interpolation, until their expressions can be parsed. */
export function tokenizeTwigExpression(source: string, start: number, end: number): TwigExpressionToken[] {
  const tokens: TwigExpressionToken[] = [];
  // Slice only the region itself rather than `source.slice(0, end)`, which
  // otherwise copies an O(N^2) prefix on templates with many Twig tags.
  const text = source.slice(start, end);
  let cursor = 0;
  const len = text.length;
  while (cursor < len) {
    const char = text[cursor];
    if (char === '#') {
      const from = cursor;
      const newline = text.indexOf('\n', cursor);
      cursor = newline === -1 ? len : newline;
      tokens.push({ value: text.slice(from, cursor), start: start + from, end: start + cursor, kind: 'string' });
      continue;
    }
    if (char === "'" || char === '"') {
      const from = cursor++;
      while (cursor < len) {
        const current = text[cursor++];
        if (current === '\\') { cursor = Math.min(len, cursor + 1); }
        else if (current === char) { break; }
      }
      tokens.push({ value: text.slice(from, cursor), start: start + from, end: start + cursor, kind: 'string' });
      continue;
    }
    TOKEN_PATTERN.lastIndex = cursor;
    const match = TOKEN_PATTERN.exec(text);
    if (match === null) { break; }
    const value = match[0];
    const from = cursor;
    cursor += value.length;
    if (!/^\s+$/.test(value)) {
      tokens.push({ value, start: start + from, end: start + cursor,
        kind: NAME.test(value) ? 'name' : /^\d/.test(value) ? 'number' : 'punctuation' });
    }
  }
  return tokens;
}
