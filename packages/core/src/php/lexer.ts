/**
 * A PHP tokenizer.
 *
 * Wicker ships no third-party code, so this replaces the PHP parser the
 * engine used to depend on. It is written as a general lexer rather than a
 * pattern match for today's feature, because the same token stream is what
 * broader PHP support will be built on.
 *
 * Every token carries its exact offsets. That is the whole point: the editor
 * needs to underline a template name inside its quotes, not the statement
 * around it.
 */

import { rememberLast } from '../util/rememberLast.js';

export type PhpTokenKind =
  /** Text outside `<?php ... ?>`. */
  | 'inline-html'
  | 'open-tag'
  | 'close-tag'
  | 'comment'
  | 'variable'
  | 'identifier'
  | 'number'
  /** A string whose value is known: single-quoted, or double-quoted with no interpolation. */
  | 'string'
  /** A string containing interpolation, whose value is not statically known. */
  | 'interpolated-string'
  /** `#[`, which opens an attribute rather than a comment. */
  | 'attribute-open'
  | 'operator'
  | 'punctuation'
  | 'unknown';

export interface PhpToken {
  readonly kind: PhpTokenKind;
  /** Offset of the first character. */
  readonly start: number;
  /** Offset just past the last character. */
  readonly end: number;
  /** Source text of the token, verbatim. */
  readonly text: string;
  /**
   * For a `string` token, the decoded value. Offsets of the contents, inside
   * the quotes, are `contentStart` and `contentEnd`.
   */
  readonly value?: string;
  readonly contentStart?: number;
  readonly contentEnd?: number;
}

/** Multi-character operators, longest first so the longest match wins. */
const OPERATORS: readonly string[] = [
  '<<<',
  '<=>',
  '===',
  '!==',
  '**=',
  '...',
  '<<=',
  '>>=',
  '??=',
  '?->',
  '||=',
  '&&=',
  '==',
  '!=',
  '<>',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '->',
  '=>',
  '::',
  '++',
  '--',
  '+=',
  '-=',
  '*=',
  '/=',
  '.=',
  '%=',
  '&=',
  '|=',
  '^=',
  '<<',
  '>>',
  '**',
  '+',
  '-',
  '*',
  '/',
  '%',
  '=',
  '<',
  '>',
  '!',
  '.',
  '?',
  ':',
  '&',
  '|',
  '^',
  '~',
  '@',
];

const PUNCTUATION = new Set<number>([
  40, // (
  41, // )
  91, // [
  93, // ]
  123, // {
  125, // }
  44, // ,
  59, // ;
  92, // \
]);

/** First-character buckets of `OPERATORS`, preserving longest-first order. */
const OPERATORS_BY_FIRST = new Map<number, readonly string[]>();
for (const operator of OPERATORS) {
  const first = operator.charCodeAt(0);
  const existing = OPERATORS_BY_FIRST.get(first);
  if (existing === undefined) {
    OPERATORS_BY_FIRST.set(first, [operator]);
  } else {
    (existing as string[]).push(operator);
  }
}

function isWhitespace(code: number, char: string): boolean {
  if (code < 128) {
    return code === 32 || (code >= 9 && code <= 13);
  }
  return /\s/.test(char);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 0x80;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || isDigit(code);
}

function isNumberPart(code: number): boolean {
  return (
    isDigit(code) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102) ||
    code === 120 || code === 88 || // x X
    code === 98 || code === 66 || // b B
    code === 111 || code === 79 || // o O
    code === 46 || code === 95 // . _
  );
}

function isInterpolationStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 123;
}

/**
 * Tokenizes PHP source. Never throws: anything unrecognised becomes an
 * `unknown` token so a file being typed still yields a usable stream.
 */
export function tokenizePhp(source: string): readonly PhpToken[] {
  const tokens: PhpToken[] = [];
  const length = source.length;
  let cursor = 0;
  let inPhp = false;

  const push = (token: PhpToken): void => {
    tokens.push(token);
    cursor = token.end;
  };

  while (cursor < length) {
    if (!inPhp) {
      const openAt = source.indexOf('<?php', cursor);
      const shortAt = source.indexOf('<?=', cursor);
      const at = pickFirst(openAt, shortAt);

      if (at === -1) {
        push({ kind: 'inline-html', start: cursor, end: length, text: source.slice(cursor) });
        break;
      }
      if (at > cursor) {
        push({ kind: 'inline-html', start: cursor, end: at, text: source.slice(cursor, at) });
      }
      const tagLen = source.startsWith('<?php', at) ? 5 : 3;
      push({ kind: 'open-tag', start: at, end: at + tagLen, text: source.slice(at, at + tagLen) });
      inPhp = true;
      continue;
    }

    const code = source.charCodeAt(cursor);
    const char = source[cursor]!;

    if (isWhitespace(code, char)) {
      cursor += 1;
      continue;
    }

    if (code === 63 /* ? */ && source.charCodeAt(cursor + 1) === 62 /* > */) {
      push({ kind: 'close-tag', start: cursor, end: cursor + 2, text: '?>' });
      inPhp = false;
      continue;
    }

    // `#[` opens an attribute; a lone `#` starts a comment. Checked in this
    // order because the attribute form would otherwise be read as a comment
    // and every #[Route] and #[Template] would vanish.
    if (code === 35 /* # */) {
      if (source.charCodeAt(cursor + 1) === 91 /* [ */) {
        push({ kind: 'attribute-open', start: cursor, end: cursor + 2, text: '#[' });
      } else {
        push(readLineComment(source, cursor));
      }
      continue;
    }

    if (code === 47 /* / */) {
      const next = source.charCodeAt(cursor + 1);
      if (next === 47 /* / */) {
        push(readLineComment(source, cursor));
        continue;
      }
      if (next === 42 /* * */) {
        push(readBlockComment(source, cursor));
        continue;
      }
    }

    if (code === 36 /* $ */) {
      push(readVariable(source, cursor));
      continue;
    }

    if (code === 39 /* ' */) {
      push(readSingleQuoted(source, cursor));
      continue;
    }

    if (code === 34 /* " */) {
      push(readDoubleQuoted(source, cursor));
      continue;
    }

    if (code === 60 /* < */ && source.charCodeAt(cursor + 1) === 60 && source.charCodeAt(cursor + 2) === 60) {
      const heredoc = readHeredoc(source, cursor);
      if (heredoc !== undefined) {
        push(heredoc);
        continue;
      }
    }

    if (isDigit(code)) {
      push(readNumber(source, cursor));
      continue;
    }

    if (isIdentStart(code)) {
      push(readIdentifier(source, cursor));
      continue;
    }

    if (PUNCTUATION.has(code)) {
      push({ kind: 'punctuation', start: cursor, end: cursor + 1, text: char });
      continue;
    }

    const candidates = OPERATORS_BY_FIRST.get(code);
    if (candidates !== undefined) {
      let operator: string | undefined;
      for (const candidate of candidates) {
        if (source.startsWith(candidate, cursor)) {
          operator = candidate;
          break;
        }
      }
      if (operator !== undefined) {
        push({ kind: 'operator', start: cursor, end: cursor + operator.length, text: operator });
        continue;
      }
    }

    push({ kind: 'unknown', start: cursor, end: cursor + 1, text: char });
  }

  return tokens;
}

function pickFirst(a: number, b: number): number {
  if (a === -1) {
    return b;
  }
  if (b === -1) {
    return a;
  }
  return Math.min(a, b);
}

function readLineComment(source: string, start: number): PhpToken {
  // A line comment ends at a newline or at `?>`, which closes PHP even from
  // inside one.
  const nl = source.indexOf('\n', start);
  const close = source.indexOf('?>', start);
  const stop = pickFirst(nl, close);
  const end = stop === -1 ? source.length : stop;
  return { kind: 'comment', start, end, text: source.slice(start, end) };
}

function readBlockComment(source: string, start: number): PhpToken {
  const closeAt = source.indexOf('*/', start + 2);
  const end = closeAt === -1 ? source.length : closeAt + 2;
  return { kind: 'comment', start, end, text: source.slice(start, end) };
}

function readVariable(source: string, start: number): PhpToken {
  let end = start + 1;
  while (end < source.length && isIdentPart(source.charCodeAt(end))) {
    end += 1;
  }
  return { kind: 'variable', start, end, text: source.slice(start, end) };
}

function readIdentifier(source: string, start: number): PhpToken {
  let end = start + 1;
  while (end < source.length && isIdentPart(source.charCodeAt(end))) {
    end += 1;
  }
  return { kind: 'identifier', start, end, text: source.slice(start, end) };
}

function readNumber(source: string, start: number): PhpToken {
  let end = start + 1;
  while (end < source.length && isNumberPart(source.charCodeAt(end))) {
    end += 1;
  }
  return { kind: 'number', start, end, text: source.slice(start, end) };
}

/** Single quotes: only `\'` and `\\` are escapes, everything else is literal. */
function readSingleQuoted(source: string, start: number): PhpToken {
  let cursor = start + 1;
  let value = '';
  let chunkStart = cursor;

  while (cursor < source.length) {
    const code = source.charCodeAt(cursor);
    if (code === 92 /* \ */) {
      const next = source.charCodeAt(cursor + 1);
      if (next === 39 /* ' */ || next === 92 /* \ */) {
        value += source.slice(chunkStart, cursor) + source[cursor + 1]!;
        cursor += 2;
        chunkStart = cursor;
        continue;
      }
      cursor += 1;
      continue;
    }
    if (code === 39 /* ' */) {
      const decoded =
        chunkStart === start + 1
          ? source.slice(chunkStart, cursor)
          : value + source.slice(chunkStart, cursor);
      return {
        kind: 'string',
        start,
        end: cursor + 1,
        text: source.slice(start, cursor + 1),
        value: decoded,
        contentStart: start + 1,
        contentEnd: cursor,
      };
    }
    cursor += 1;
  }

  // Unterminated, which happens constantly while typing.
  const decoded =
    chunkStart === start + 1 ? source.slice(chunkStart) : value + source.slice(chunkStart);
  return {
    kind: 'string',
    start,
    end: source.length,
    text: source.slice(start),
    value: decoded,
    contentStart: start + 1,
    contentEnd: source.length,
  };
}

/**
 * Double quotes, which interpolate. A string containing `$name` or `{$expr}`
 * has no statically known value and is reported as interpolated so callers
 * skip it rather than navigating somewhere wrong.
 */
function readDoubleQuoted(source: string, start: number): PhpToken {
  let cursor = start + 1;
  let value = '';
  let chunkStart = cursor;
  let interpolated = false;

  while (cursor < source.length) {
    const code = source.charCodeAt(cursor);
    if (code === 92 /* \ */) {
      const next = source[cursor + 1] ?? '';
      value += source.slice(chunkStart, cursor) + decodeEscape(next);
      cursor += 2;
      chunkStart = cursor;
      continue;
    }
    if (code === 34 /* " */) {
      const decoded =
        chunkStart === start + 1
          ? source.slice(chunkStart, cursor)
          : value + source.slice(chunkStart, cursor);
      return {
        kind: interpolated ? 'interpolated-string' : 'string',
        start,
        end: cursor + 1,
        text: source.slice(start, cursor + 1),
        value: decoded,
        contentStart: start + 1,
        contentEnd: cursor,
      };
    }
    if (code === 36 /* $ */ && cursor + 1 < source.length && isInterpolationStart(source.charCodeAt(cursor + 1))) {
      interpolated = true;
    } else if (code === 123 /* { */ && source.charCodeAt(cursor + 1) === 36 /* $ */) {
      interpolated = true;
    }
    cursor += 1;
  }

  const decoded =
    chunkStart === start + 1 ? source.slice(chunkStart) : value + source.slice(chunkStart);
  return {
    kind: interpolated ? 'interpolated-string' : 'string',
    start,
    end: source.length,
    text: source.slice(start),
    value: decoded,
    contentStart: start + 1,
    contentEnd: source.length,
  };
}

function decodeEscape(char: string): string {
  switch (char) {
    case 'n':
      return '\n';
    case 't':
      return '\t';
    case 'r':
      return '\r';
    case 'v':
      return '\v';
    case 'f':
      return '\f';
    case 'e':
      return '\x1b';
    case '0':
      return '\0';
    default:
      // Covers \\ \" \$ and, per PHP, any other character stands for itself.
      return char;
  }
}

/**
 * Heredoc and nowdoc.
 *
 * Nowdoc, with a single-quoted label, does not interpolate. Heredoc does, and
 * is treated like a double-quoted string. The closing label may be indented
 * since PHP 7.3, and that indentation is stripped from the body.
 */
function readHeredoc(source: string, start: number): PhpToken | undefined {
  const header = /^<<<[ \t]*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)"|([A-Za-z_][A-Za-z0-9_]*))\r?\n/.exec(
    source.slice(start),
  );
  if (header === null) {
    return undefined;
  }

  const nowdocLabel = header[1];
  const label = nowdocLabel ?? header[2] ?? header[3];
  if (label === undefined) {
    return undefined;
  }

  const bodyStart = start + header[0].length;
  const closer = new RegExp(`^[ \\t]*${label}\\b`, 'm');
  const match = closer.exec(source.slice(bodyStart));

  if (match === null) {
    return {
      kind: 'string',
      start,
      end: source.length,
      text: source.slice(start),
      value: source.slice(bodyStart),
      contentStart: bodyStart,
      contentEnd: source.length,
    };
  }

  const bodyEnd = bodyStart + match.index;
  const indent = (/^[ \t]*/.exec(match[0]) ?? [''])[0].length;
  // The body keeps a trailing newline before the closer; drop it.
  const rawBody = source.slice(bodyStart, bodyEnd).replace(/\r?\n$/, '');
  const body =
    indent === 0
      ? rawBody
      : rawBody
          .split('\n')
          .map((line) => (line.startsWith(' '.repeat(indent)) || line.startsWith('\t'.repeat(indent)) ? line.slice(indent) : line))
          .join('\n');

  const interpolated = nowdocLabel === undefined && /\$[A-Za-z_{]|\{\$/.test(rawBody);

  return {
    kind: interpolated ? 'interpolated-string' : 'string',
    start,
    end: bodyStart + match.index + match[0].length,
    text: source.slice(start, bodyStart + match.index + match[0].length),
    value: body,
    contentStart: bodyStart,
    contentEnd: bodyEnd,
  };
}

/** Tokens that carry no meaning for a parser walking the stream. */
function isTrivia(token: PhpToken): boolean {
  return token.kind === 'comment' || token.kind === 'inline-html';
}

/**
 * The token stream with comments and inline HTML removed.
 *
 * Remembered, because indexing one PHP file asks for this four times over: the
 * route actions are read from it, the templates those actions render are read
 * from it again, the type declarations after that, and the render sites once
 * more, each with the same source one after another.
 */
export const significantTokens = rememberLast(
  (source: string): readonly PhpToken[] => tokenizePhp(source).filter((token) => !isTrivia(token)),
);
