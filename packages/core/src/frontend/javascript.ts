import type { OffsetRange } from '../php/templateReferences.js';

export interface JsToken extends OffsetRange {
  readonly text: string;
  readonly kind: 'name' | 'string' | 'punctuation' | 'opaque';
  readonly value?: string;
}

/**
 * The last token stream, kept so indexing one file does not lex it repeatedly.
 *
 * A controller is lexed three times to be indexed once: the scan reads its
 * requests, the fetch-value sites are read from it again, and the Stimulus
 * declarations a third time. Each asks for the same source over the same
 * range, one after another, so one entry is all the reuse they need.
 *
 * The range is part of the key because a Twig template's scripts are lexed as
 * separate spans of one source, and answering with the wrong span would report
 * declarations from another `<script>` block entirely.
 */
let lastSource: string | undefined;
let lastStart = 0;
let lastEnd = 0;
let lastTokens: readonly JsToken[] | undefined;

const MAX_RETAINED_SOURCE = 1_000_000;

/** A small lexical subset, not executable JS. Strings, comments and regex bodies
 * cannot introduce declarations. No runtime parser dependency is shipped. */
export function javascriptTokens(source: string, start = 0, end = source.length): readonly JsToken[] {
  if (lastTokens !== undefined && lastSource === source && lastStart === start && lastEnd === end) {
    return lastTokens;
  }
  const tokens = lexJavascript(source, start, end);
  if (source.length <= MAX_RETAINED_SOURCE) {
    lastSource = source;
    lastStart = start;
    lastEnd = end;
    lastTokens = tokens;
  } else {
    lastSource = undefined;
    lastTokens = undefined;
  }
  return tokens;
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11 || code === 160 || code === 0xfeff;
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

const REGEX_PRECEDERS = new Set(['(', '{', '[', '=', ',', ':', ';', '!', '?', 'return', '=>', '&&', '||', '??']);
const TWO_CHAR_OPS = new Set(['=>', '?.', '==', '!=', '&&', '||', '??', '++', '--']);

function lexJavascript(source: string, start: number, end: number): JsToken[] {
  const tokens: JsToken[] = [];
  // Brace depth inside each active `${ ... }` template interpolation.
  const templateBraces: number[] = [];
  let i = start;

  const scanTemplateSegment = (from: number, openBacktick: boolean): void => {
    let literal = openBacktick;
    while (i < end) {
      const ch = source.charCodeAt(i);
      if (ch === 92 /* \ */) { literal = false; i += 2; continue; }
      if (ch === 96 /* ` */) {
        const value = source.slice(from + 1, i);
        i++;
        tokens.push({ kind: literal ? 'string' : 'opaque', text: source.slice(from, i), start: from, end: i,
          ...(literal ? { value } : {}) });
        return;
      }
      if (ch === 36 /* $ */ && i + 1 < end && source.charCodeAt(i + 1) === 123 /* { */) {
        i += 2;
        tokens.push({ kind: 'opaque', text: source.slice(from, i), start: from, end: i });
        templateBraces.push(0);
        return;
      }
      i++;
    }
    const clamped = Math.min(i, end);
    const value = source.slice(from + 1, clamped);
    i = clamped;
    tokens.push({ kind: literal ? 'string' : 'opaque', text: source.slice(from, i), start: from, end: i,
      ...(literal ? { value } : {}) });
  };

  while (i < end) {
    const from = i;
    const code = source.charCodeAt(i);
    if (isWhitespace(code)) { i++; continue; }
    if (code === 47 /* / */) {
      const nextCode = i + 1 < end ? source.charCodeAt(i + 1) : -1;
      if (nextCode === 47 /* / */) {
        const nl = source.indexOf('\n', i + 2);
        i = nl < 0 || nl > end ? end : nl;
        continue;
      }
      if (nextCode === 42 /* * */) {
        const close = source.indexOf('*/', i + 2);
        i = close < 0 ? end : Math.min(end, close + 2);
        continue;
      }
      const prev = tokens.at(-1)?.text;
      if (prev === undefined || REGEX_PRECEDERS.has(prev)) {
        i++;
        let bracket = false;
        while (i < end) {
          const ch = source.charCodeAt(i++);
          if (ch === 92 /* \ */) { i++; }
          else if (ch === 91 /* [ */) { bracket = true; }
          else if (ch === 93 /* ] */) { bracket = false; }
          else if (ch === 47 /* / */ && !bracket) { break; }
          else if (ch === 10 || ch === 13) { break; }
        }
        while (i < end) {
          const fl = source.charCodeAt(i);
          if ((fl >= 65 && fl <= 90) || (fl >= 97 && fl <= 122)) { i++; } else { break; }
        }
        i = Math.min(i, end);
        tokens.push({ kind: 'opaque', text: source.slice(from, i), start: from, end: i });
        continue;
      }
    }
    if (code === 34 /* " */ || code === 39 /* ' */) {
      i++;
      let literal = true;
      while (i < end && source.charCodeAt(i) !== code) {
        if (source.charCodeAt(i) === 92 /* \ */) { literal = false; i += 2; }
        else { i++; }
      }
      const closed = i < end && source.charCodeAt(i) === code;
      const value = source.slice(from + 1, Math.min(i, end));
      i = Math.min(end, i + (closed ? 1 : 0));
      tokens.push({ kind: literal ? 'string' : 'opaque', text: source.slice(from, i), start: from, end: i,
        ...(literal ? { value } : {}) });
      continue;
    }
    if (code === 96 /* ` */) {
      i++;
      scanTemplateSegment(from, true);
      continue;
    }
    if (code === 123 /* { */ && templateBraces.length > 0) {
      templateBraces[templateBraces.length - 1]! += 1;
      i++;
      tokens.push({ kind: 'punctuation', text: '{', start: from, end: i });
      continue;
    }
    if (code === 125 /* } */ && templateBraces.length > 0) {
      const top = templateBraces[templateBraces.length - 1]!;
      if (top === 0) {
        templateBraces.pop();
        i++;
        scanTemplateSegment(from, false);
        continue;
      }
      templateBraces[templateBraces.length - 1] = top - 1;
      i++;
      tokens.push({ kind: 'punctuation', text: '}', start: from, end: i });
      continue;
    }
    if (isIdentStart(code)) {
      i++;
      while (i < end && isIdentPart(source.charCodeAt(i))) { i++; }
      tokens.push({ kind: 'name', text: source.slice(from, i), start: from, end: i });
    } else {
      const pair = i + 2 <= end ? source.slice(i, i + 2) : '';
      i += TWO_CHAR_OPS.has(pair) ? 2 : 1;
      tokens.push({ kind: 'punctuation', text: source.slice(from, i), start: from, end: i });
    }
  }
  return tokens;
}

/**
 * Bracket pairs, as a Map rather than an object literal.
 *
 * A plain object answers for every name on `Object.prototype`, so a token
 * reading `constructor`, `toString`, `valueOf` or `__proto__` came back
 * truthy and was pushed onto the stack as though it opened a bracket. The
 * matching then never balanced, and a Stimulus controller that declared a
 * constructor reported no targets, values or actions at all.
 *
 * Built once. This is the innermost loop of both parsers, and the table and
 * the closing list were being allocated again for every token scanned.
 */
const OPENERS = new Map([['(', ')'], ['[', ']'], ['#[', ']'], ['{', '}']]);
const CLOSERS = new Set([')', ']', '}']);

/**
 * Every bracket's partner, worked out in one pass over the stream.
 *
 * Both parsers ask where a bracket closes from a couple of dozen places, and
 * each answer used to be a fresh scan forward from that bracket. Nested
 * declarations therefore walked the same tail of the stream again and again,
 * which a CPU profile put at an eighth of the time spent indexing a PHP file.
 *
 * Held against the token array itself, which the lexers now reuse for all the
 * readers of one file, so a file is matched once however many ask.
 */
const matches = new WeakMap<readonly { text: string }[], Int32Array>();

function matchTable(tokens: readonly { text: string }[]): Int32Array {
  const found = matches.get(tokens);
  if (found !== undefined) { return found; }

  const table = new Int32Array(tokens.length).fill(-1);
  const open: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const text = tokens[i]!.text;
    if (OPENERS.has(text)) { open.push(i); continue; }
    if (!CLOSERS.has(text)) { continue; }
    const from = open.pop();
    // A bracket closed by the wrong kind matches nothing, the same answer the
    // scan gave when its stack disagreed.
    if (from !== undefined && OPENERS.get(tokens[from]!.text) === text) { table[from] = i; }
  }
  matches.set(tokens, table);
  return table;
}

export function closingToken(tokens: readonly { text: string }[], at: number): number {
  return at >= 0 && at < tokens.length ? matchTable(tokens)[at]! : -1;
}

export function stringRange(token: JsToken): OffsetRange {
  return { start: token.start + 1, end: token.end - (token.text.at(-1) === token.text[0] && token.text.length > 1 ? 1 : 0) };
}
