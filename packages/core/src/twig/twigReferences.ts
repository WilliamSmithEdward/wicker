/**
 * Finding the places a Twig template names another Twig template.
 *
 * This is the other half of the bridge from the PHP scanner. Most templates in
 * a real project are never named by a controller at all: they are reached
 * through extends and include, and without this they would look like orphans.
 */

import { tokenizeTwigExpression, type TwigExpressionToken } from './expressionLexer.js';
import { lexTwigRegions, readStringLiterals, type TwigStringLiteral } from './twigLexer.js';

export interface OffsetRange {
  readonly start: number;
  readonly end: number;
}

export type TwigReferenceKind =
  | 'extends'
  | 'include'
  | 'embed'
  | 'use'
  | 'import'
  | 'from'
  | 'form_theme'
  | 'include-function'
  | 'source-function';

export interface TwigTemplateReference {
  readonly templateName: string;
  /** Offsets of the name inside its quotes. */
  readonly nameRange: OffsetRange;
  /** Offsets of the whole tag or call. */
  readonly range: OffsetRange;
  readonly kind: TwigReferenceKind;
  /**
   * True when the reference is one of several candidates Twig will try in
   * order, as in `{% include ['a.twig', 'b.twig'] %}`. A missing file is not
   * an error in that case, so diagnostics must treat these differently.
   */
  readonly isCandidateList: boolean;
}

/** Tags whose template name is the first expression after the tag name. */
const LEADING_NAME_TAGS: ReadonlyMap<string, TwigReferenceKind> = new Map([
  ['extends', 'extends'],
  ['include', 'include'],
  ['embed', 'embed'],
  ['use', 'use'],
  ['import', 'import'],
]);

/** Functions whose first argument is a template name. */
const TEMPLATE_FUNCTIONS: ReadonlyMap<string, TwigReferenceKind> = new Map([
  ['include', 'include-function'],
  ['source', 'source-function'],
]);

/**
 * Scans Twig source for references to other templates.
 *
 * Only literal names are reported. `{% extends someVariable %}` and
 * `{% include "page/" ~ slug ~ ".twig" %}` are skipped rather than guessed at.
 */
export function scanTwigTemplateReferences(source: string): readonly TwigTemplateReference[] {
  const references: TwigTemplateReference[] = [];

  for (const region of lexTwigRegions(source)) {
    if (region.kind === 'statement') {
      collectFromStatement(source, region.innerStart, region.innerEnd, region, references);
    } else if (region.kind === 'expression') {
      collectFromExpression(source, region.innerStart, region.innerEnd, region, references);
    }
    // Text and comment regions never name a template.
  }

  return references;
}

interface RegionBounds {
  readonly start: number;
  readonly end: number;
}

function collectFromStatement(
  source: string,
  innerStart: number,
  innerEnd: number,
  region: RegionBounds,
  into: TwigTemplateReference[],
): void {
  const body = source.slice(innerStart, innerEnd);
  const tagMatch = /^\s*([a-zA-Z_][a-zA-Z0-9_]*)/.exec(body);
  const tagName = tagMatch?.[1];
  if (tagName === undefined) {
    return;
  }

  if (tagName === 'form_theme') {
    collectFromFormTheme(source, innerStart, innerEnd, region, into);
    return;
  }

  // `{% from 'x.twig' import y %}` names its template after the tag, like the
  // others, so it shares the leading-name handling.
  const kind = LEADING_NAME_TAGS.get(tagName) ?? (tagName === 'from' ? 'from' : undefined);
  if (kind === undefined) {
    return;
  }

  const afterTag = innerStart + (tagMatch?.[0].length ?? 0);
  const expressionEnd = boundExpression(source, afterTag, innerEnd, kind);

  // `{% import %}` and `{% from %}` may name the current template as `_self`,
  // which is a keyword rather than a file.
  if (/^\s*_self\b/.test(source.slice(afterTag, expressionEnd))) {
    return;
  }

  const extracted = extractTemplateLiterals(source, afterTag, expressionEnd);
  for (const literal of extracted.literals) {
    into.push({
      templateName: literal.value,
      nameRange: { start: literal.start, end: literal.end },
      range: { start: region.start, end: region.end },
      kind,
      isCandidateList: extracted.isCandidateList,
    });
  }
}

/**
 * Reads template names from `{% form_theme form 'a.html.twig' %}` and
 * `{% form_theme form with ['a.html.twig', 'b.html.twig'] only %}`.
 */
function collectFromFormTheme(
  source: string,
  innerStart: number,
  innerEnd: number,
  region: RegionBounds,
  into: TwigTemplateReference[],
): void {
  const tokens = tokenizeTwigExpression(source, innerStart, innerEnd)
    .filter((token) => !(token.kind === 'string' && token.value.startsWith('#')));
  if (tokens.length < 3) {
    return;
  }

  // Locate where the template list starts: after top-level `with`, or past the form expression.
  let depth = 0;
  let themeStart = -1;
  for (let i = 1; i < tokens.length; i++) {
    const val = tokens[i]!.value;
    if (val === '(' || val === '[' || val === '{') { depth++; }
    else if (val === ')' || val === ']' || val === '}') { depth = Math.max(0, depth - 1); }
    else if (depth === 0 && val === 'with') { themeStart = i + 1; break; }
  }
  if (themeStart === -1) {
    // Skip `<formExpr>`: an identifier plus any `.prop`, `?.prop`, `[...]`, `(...)` suffix chain.
    let i = 1;
    if (tokens[i]?.kind === 'name') {
      i++;
      while (i < tokens.length) {
        const val = tokens[i]!.value;
        if ((val === '.' || val === '?.') && i + 1 < tokens.length) { i += 2; continue; }
        if (val === '[' || val === '(') {
          let nested = 1;
          i++;
          while (i < tokens.length && nested > 0) {
            const cur = tokens[i]!.value;
            if (cur === '[' || cur === '(' || cur === '{') { nested++; }
            else if (cur === ']' || cur === ')' || cur === '}') { nested--; }
            i++;
          }
          continue;
        }
        break;
      }
      themeStart = i;
    }
  }
  if (themeStart < 0 || themeStart >= tokens.length) {
    return;
  }

  let themeEnd = tokens.length;
  if (tokens[themeEnd - 1]?.value === 'only') {
    themeEnd--;
  }
  const slice = tokens.slice(themeStart, themeEnd);
  if (slice.length === 0) {
    return;
  }

  // Unwrap a single bracketed list `['a.html.twig', 'b.html.twig']`.
  const isBracketed = slice[0]?.value === '[' && slice.at(-1)?.value === ']';
  const items = isBracketed ? slice.slice(1, -1) : slice;

  // Dynamic expressions (`~`, ternary) are skipped rather than guessed at.
  if (items.some((token) => token.value === '~' || token.value === '?')) {
    return;
  }

  if (isBracketed) {
    for (const part of splitTopLevelTokens(items, ',')) {
      if (part.length !== 1 || part[0]?.kind !== 'string') { continue; }
      for (const literal of readStringLiterals(source, part[0].start, part[0].end)) {
        into.push({
          templateName: literal.value,
          nameRange: { start: literal.start, end: literal.end },
          range: { start: region.start, end: region.end },
          kind: 'form_theme',
          isCandidateList: false,
        });
      }
    }
    return;
  }

  // Space-separated form themes: `{% form_theme form 'a.html.twig' 'b.html.twig' %}`.
  // Skip tokens inside parentheses/brackets so helper call arguments are ignored.
  let itemDepth = 0;
  for (const token of items) {
    if (token.value === '(' || token.value === '[' || token.value === '{') { itemDepth++; continue; }
    if (token.value === ')' || token.value === ']' || token.value === '}') { itemDepth = Math.max(0, itemDepth - 1); continue; }
    if (itemDepth > 0 || token.kind !== 'string') { continue; }
    for (const literal of readStringLiterals(source, token.start, token.end)) {
      into.push({
        templateName: literal.value,
        nameRange: { start: literal.start, end: literal.end },
        range: { start: region.start, end: region.end },
        kind: 'form_theme',
        isCandidateList: false,
      });
    }
  }
}

interface ExtractedTemplates {
  readonly literals: readonly TwigStringLiteral[];
  readonly isCandidateList: boolean;
}

/**
 * Extracts literal template names in value position from a Twig expression.
 *
 * Only accepts standalone string literals, bracketed candidate arrays
 * (`['a.twig', 'b.twig']`), ternary value branches (`cond ? 'a.twig' : 'b.twig'`),
 * and null-coalesce fallbacks (`tpl ?? 'default.twig'`). Strings nested inside
 * function calls (`ea().templatePath('layout')`), subscript lookups, filters,
 * concatenation (`'a/' ~ slug`), or ternary conditions (`mode == 'x' ? ...`)
 * are ignored rather than reported as template names.
 */
function extractTemplateLiterals(source: string, from: number, to: number): ExtractedTemplates {
  const tokens = tokenizeTwigExpression(source, from, to)
    .filter((token) => !(token.kind === 'string' && token.value.startsWith('#')));
  const literals: TwigStringLiteral[] = [];
  const isCandidateList = collectValueLiterals(tokens, source, literals);
  return { literals, isCandidateList };
}

const MAX_EXPR_DEPTH = 64;

function collectValueLiterals(
  rawTokens: readonly TwigExpressionToken[],
  source: string,
  into: TwigStringLiteral[],
  depth = 0,
): boolean {
  if (depth >= MAX_EXPR_DEPTH) {
    return false;
  }
  // Unwrap enclosing balanced parentheses: `('base.html.twig')` in O(N) without quadratic slicing.
  let lo = 0;
  let hi = rawTokens.length;
  while (hi - lo >= 2 && rawTokens[lo]?.value === '(' && matchingBracket(rawTokens, lo, hi) === hi - 1) {
    lo++;
    hi--;
  }
  const tokens = lo === 0 && hi === rawTokens.length ? rawTokens : rawTokens.slice(lo, hi);
  if (tokens.length === 0) {
    return false;
  }

  // Sole string literal.
  if (tokens.length === 1) {
    const only = tokens[0]!;
    if (only.kind === 'string') {
      into.push(...readStringLiterals(source, only.start, only.end));
    }
    return false;
  }

  // Top-level ternary `cond ? thenBranch : elseBranch` (or shorthand `cond ?: elseBranch` / `cond ? thenBranch`).
  const ternary = findTopLevelTernary(tokens);
  if (ternary !== undefined) {
    if (ternary.colon === -1) {
      collectValueLiterals(tokens.slice(ternary.question + 1), source, into, depth + 1);
    } else {
      if (ternary.colon > ternary.question + 1) {
        collectValueLiterals(tokens.slice(ternary.question + 1, ternary.colon), source, into, depth + 1);
      }
      collectValueLiterals(tokens.slice(ternary.colon + 1), source, into, depth + 1);
    }
    return true;
  }

  // Top-level null-coalesce `expr ?? fallback`.
  const coalesceParts = splitTopLevelTokens(tokens, '??');
  if (coalesceParts.length > 1) {
    for (const part of coalesceParts) {
      collectValueLiterals(part, source, into, depth + 1);
    }
    return true;
  }

  // Top-level bracketed candidate list `['a.twig', 'b.twig']`.
  if (tokens[0]?.value === '[' && matchingBracket(tokens, 0) === tokens.length - 1) {
    for (const element of splitTopLevelTokens(tokens.slice(1, -1), ',')) {
      collectValueLiterals(element, source, into, depth + 1);
    }
    return true;
  }

  // Anything else (concatenation, function/method call, subscript, filter) is dynamic.
  return false;
}

function matchingBracket(tokens: readonly TwigExpressionToken[], openIndex: number, limit = tokens.length): number {
  const open = tokens[openIndex]?.value;
  const close = open === '(' ? ')' : open === '[' ? ']' : open === '{' ? '}' : undefined;
  if (close === undefined) { return -1; }
  let depth = 0;
  for (let i = openIndex; i < limit; i++) {
    const val = tokens[i]!.value;
    if (val === open) { depth++; }
    else if (val === close && --depth === 0) { return i; }
  }
  return -1;
}

function findTopLevelTernary(tokens: readonly TwigExpressionToken[]): { question: number; colon: number } | undefined {
  let depth = 0;
  let question = -1;
  let nestedTernary = 0;
  for (let i = 0; i < tokens.length; i++) {
    const val = tokens[i]!.value;
    if (val === '(' || val === '[' || val === '{') { depth++; continue; }
    if (val === ')' || val === ']' || val === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) { continue; }
    if (val === '?') {
      if (question === -1) { question = i; }
      else { nestedTernary++; }
    } else if (val === ':' && question !== -1) {
      if (nestedTernary === 0) { return { question, colon: i }; }
      nestedTernary--;
    }
  }
  return question === -1 ? undefined : { question, colon: -1 };
}

function splitTopLevelTokens(
  tokens: readonly TwigExpressionToken[],
  separator: string,
): readonly (readonly TwigExpressionToken[])[] {
  const parts: TwigExpressionToken[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    const val = token.value;
    if (val === '(' || val === '[' || val === '{') { depth++; }
    else if (val === ')' || val === ']' || val === '}') { depth = Math.max(0, depth - 1); }
    if (val === separator && depth === 0) {
      parts.push([]);
      continue;
    }
    parts[parts.length - 1]!.push(token);
  }
  return parts.filter((part) => part.length > 0);
}

/**
 * Replaces the contents of every string literal with spaces, preserving
 * offsets so the result can be scanned for operators safely.
 */
function maskStringContents(text: string): string {
  let masked = '';
  let quote: string | undefined;

  for (let cursor = 0; cursor < text.length; cursor += 1) {
    const char = text[cursor] ?? '';
    if (quote !== undefined) {
      if (char === '\\') {
        masked += '  ';
        cursor += 1;
        continue;
      }
      if (char === quote) {
        quote = undefined;
        masked += char;
        continue;
      }
      masked += ' ';
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    }
    masked += char;
  }
  return masked;
}

/**
 * Limits how far a tag's template expression runs.
 *
 * `{% include 'a.twig' with { title: 'b.twig' } %}` must not treat the value
 * inside `with` as a second template, so the expression stops at the first
 * keyword that ends it.
 */
function boundExpression(
  source: string,
  from: number,
  to: number,
  kind: TwigReferenceKind,
): number {
  const masked = maskStringContents(source.slice(from, to));
  const pattern = kind === 'from' ? /\s+import\b/ : /\s+(?:with|only|ignore\s+missing|as)\b/;
  const match = pattern.exec(masked);
  return match === null ? to : from + match.index;
}

function collectFromExpression(
  source: string,
  innerStart: number,
  innerEnd: number,
  region: RegionBounds,
  into: TwigTemplateReference[],
): void {
  // Mask strings first so `include(` or `source(` inside a string literal is ignored.
  const masked = maskStringContents(source.slice(innerStart, innerEnd));
  const callPattern = /\b(include|source)\s*\(/g;

  let match: RegExpExecArray | null;
  while ((match = callPattern.exec(masked)) !== null) {
    // Skip property/method calls such as `obj.source('x')` or `obj?.include('x')`.
    const before = masked.slice(0, match.index).trimEnd();
    if (before.endsWith('.') || before.endsWith('|')) {
      continue;
    }
    const functionName = match[1];
    if (functionName === undefined) {
      continue;
    }
    const kind = TEMPLATE_FUNCTIONS.get(functionName);
    if (kind === undefined) {
      continue;
    }

    const argumentsStart = innerStart + match.index + match[0].length;
    const argumentsEnd = findMatchingParenthesis(source, argumentsStart, innerEnd);
    const firstArgumentEnd = boundFirstArgument(source, argumentsStart, argumentsEnd);

    // Strip a leading named parameter such as `include(template: 'a.twig')` or `source(name: 'a.twig')`.
    const argSlice = source.slice(argumentsStart, firstArgumentEnd);
    const namedPrefix = /^\s*(?:template|name)\s*[:=]\s*/.exec(argSlice);
    const valueStart = namedPrefix === null ? argumentsStart : argumentsStart + namedPrefix[0].length;

    const extracted = extractTemplateLiterals(source, valueStart, firstArgumentEnd);
    for (const literal of extracted.literals) {
      into.push({
        templateName: literal.value,
        nameRange: { start: literal.start, end: literal.end },
        range: { start: region.start, end: region.end },
        kind,
        isCandidateList: extracted.isCandidateList,
      });
    }
  }
}

/**
 * Offset of the first character outside a string literal that `stopAt`
 * accepts, or `to`. Escapes inside a literal are honoured, so a quote after
 * a backslash does not end it.
 */
function scanOutsideQuotes(source: string, from: number, to: number, stopAt: (char: string | undefined) => boolean): number {
  let quote: string | undefined;

  for (let cursor = from; cursor < to; cursor += 1) {
    const char = source[cursor];
    if (quote !== undefined) {
      if (char === '\\') {
        cursor += 1;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (stopAt(char)) {
      return cursor;
    }
  }
  return to;
}

/** Offset of the parenthesis closing the one just opened, or `to`. */
function findMatchingParenthesis(source: string, from: number, to: number): number {
  let depth = 1;
  return scanOutsideQuotes(source, from, to, (char) => {
    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
    }
    return depth === 0;
  });
}

/** Offset where the first argument ends, at the top-level comma if there is one. */
function boundFirstArgument(source: string, from: number, to: number): number {
  let depth = 0;
  return scanOutsideQuotes(source, from, to, (char) => {
    if (char === '(' || char === '[' || char === '{') {
      depth += 1;
    } else if (char === ')' || char === ']' || char === '}') {
      depth -= 1;
    }
    return char === ',' && depth === 0;
  });
}
