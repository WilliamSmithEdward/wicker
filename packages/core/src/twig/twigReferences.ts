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
  const matches = buildBracketMatches(tokens);
  const literals: TwigStringLiteral[] = [];
  const isCandidateList = collectValueLiterals(tokens, 0, tokens.length, matches, source, literals);
  return { literals, isCandidateList };
}

const MAX_EXPR_DEPTH = 64;

/** Precomputes matching closing indices for `(`, `[`, `{` in a single O(N) pass. */
function buildBracketMatches(tokens: readonly TwigExpressionToken[]): Int32Array {
  const matches = new Int32Array(tokens.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const val = tokens[i]!.value;
    if (val === '(' || val === '[' || val === '{') {
      stack.push(i);
    } else if (val === ')' || val === ']' || val === '}') {
      const open = val === ')' ? '(' : val === ']' ? '[' : '{';
      if (stack.length > 0 && tokens[stack[stack.length - 1]!]!.value === open) {
        matches[stack.pop()!] = i;
      }
    }
  }
  return matches;
}

/** Counts enclosing balanced `(...)` pairs wrapping `[lo, hi)` in O(N). */
function enclosingParenPairs(tokens: readonly TwigExpressionToken[], lo: number, hi: number): number {
  const len = hi - lo;
  let maxPairs = 0;
  while (maxPairs < (len >> 1) && tokens[lo + maxPairs]?.value === '(' && tokens[hi - 1 - maxPairs]?.value === ')') {
    maxPairs++;
  }
  if (maxPairs === 0) {
    return 0;
  }
  let depth = 0;
  let minInside = maxPairs;
  const checkStart = lo + maxPairs - 1;
  const checkEnd = hi - maxPairs;
  for (let i = lo; i < hi; i++) {
    const val = tokens[i]!.value;
    if (val === '(') { depth++; }
    else if (val === ')') { depth--; }
    if (depth < 0) { return 0; }
    if (i >= checkStart && i < checkEnd && depth < minInside) {
      minInside = depth;
    }
  }
  return depth === 0 ? Math.max(0, minInside) : 0;
}

function collectValueLiterals(
  tokens: readonly TwigExpressionToken[],
  start: number,
  end: number,
  matches: Int32Array,
  source: string,
  into: TwigStringLiteral[],
  depth = 0,
): boolean {
  if (depth >= MAX_EXPR_DEPTH) {
    return false;
  }
  // Unwrap enclosing balanced parentheses: `('base.html.twig')` in a single O(N) pass.
  const wrapped = enclosingParenPairs(tokens, start, end);
  const lo = start + wrapped;
  const hi = end - wrapped;
  const length = hi - lo;
  if (length <= 0) {
    return false;
  }

  // Sole string literal.
  if (length === 1) {
    const only = tokens[lo]!;
    if (only.kind === 'string') {
      for (const literal of readStringLiterals(source, only.start, only.end)) {
        into.push(literal);
      }
    }
    return false;
  }

  // Top-level ternary `cond ? thenBranch : elseBranch` (or shorthand `cond ?: elseBranch` / `cond ? thenBranch`).
  const ternary = findTopLevelTernary(tokens, lo, hi, matches);
  if (ternary !== undefined) {
    if (ternary.colon === -1) {
      collectValueLiterals(tokens, ternary.question + 1, hi, matches, source, into, depth + 1);
    } else {
      if (ternary.colon > ternary.question + 1) {
        collectValueLiterals(tokens, ternary.question + 1, ternary.colon, matches, source, into, depth + 1);
      }
      collectValueLiterals(tokens, ternary.colon + 1, hi, matches, source, into, depth + 1);
    }
    return true;
  }

  // Top-level null-coalesce `expr ?? fallback`.
  const coalesceRanges = splitTopLevelRanges(tokens, lo, hi, matches, '??');
  if (coalesceRanges.length > 1) {
    for (const part of coalesceRanges) {
      collectValueLiterals(tokens, part.start, part.end, matches, source, into, depth + 1);
    }
    return true;
  }

  // Top-level bracketed candidate list `['a.twig', 'b.twig']`.
  if (tokens[lo]?.value === '[' && matches[lo] === hi - 1) {
    for (const element of splitTopLevelRanges(tokens, lo + 1, hi - 1, matches, ',')) {
      collectValueLiterals(tokens, element.start, element.end, matches, source, into, depth + 1);
    }
    return true;
  }

  // Anything else (concatenation, function/method call, subscript, filter) is dynamic.
  return false;
}

function findTopLevelTernary(
  tokens: readonly TwigExpressionToken[],
  lo: number,
  hi: number,
  matches: Int32Array,
): { question: number; colon: number } | undefined {
  let question = -1;
  let nestedTernary = 0;
  for (let i = lo; i < hi; i++) {
    const val = tokens[i]!.value;
    if (val === '(' || val === '[' || val === '{') {
      const close = matches[i] ?? -1;
      if (close < 0 || close >= hi) { break; }
      i = close;
      continue;
    }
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

function splitTopLevelRanges(
  tokens: readonly TwigExpressionToken[],
  lo: number,
  hi: number,
  matches: Int32Array,
  separator: string,
): OffsetRange[] {
  const parts: OffsetRange[] = [];
  let partStart = lo;
  for (let i = lo; i < hi; i++) {
    const val = tokens[i]!.value;
    if (val === '(' || val === '[' || val === '{') {
      const close = matches[i] ?? -1;
      if (close < 0 || close >= hi) { break; }
      i = close;
      continue;
    }
    if (val === separator) {
      if (i > partStart) { parts.push({ start: partStart, end: i }); }
      partStart = i + 1;
    }
  }
  if (hi > partStart) {
    parts.push({ start: partStart, end: hi });
  }
  return parts;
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
  const pattern = kind === 'from' ? /(?<=\s)import\b/ : /(?<=\s)(?:with|only|ignore\s+missing|as)\b/;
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
  const body = source.slice(innerStart, innerEnd);
  if (!body.includes('include') && !body.includes('source')) {
    return;
  }
  const tokens = tokenizeTwigExpression(source, innerStart, innerEnd)
    .filter((token) => !(token.kind === 'string' && token.value.startsWith('#')));
  const matches = buildBracketMatches(tokens);

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== 'name' || tokens[i + 1]?.value !== '(') {
      continue;
    }
    // Skip property/method/filter calls such as `obj.source('x')` or `x|include('y')`.
    const prev = tokens[i - 1]?.value;
    if (prev === '.' || prev === '?.' || prev === '|') {
      continue;
    }
    const kind = TEMPLATE_FUNCTIONS.get(token.value);
    if (kind === undefined) {
      continue;
    }

    const argsStart = i + 2;
    const close = matches[i + 1] ?? -1;
    const argsEnd = close === -1 ? tokens.length : close;
    let firstArgEnd = argsEnd;
    for (let j = argsStart; j < argsEnd; j++) {
      const val = tokens[j]!.value;
      if (val === '(' || val === '[' || val === '{') {
        const nested = matches[j] ?? -1;
        if (nested < 0 || nested >= argsEnd) { break; }
        j = nested;
        continue;
      }
      if (val === ',') {
        firstArgEnd = j;
        break;
      }
    }

    // Strip a leading named parameter such as `include(template: 'a.twig')` or `source(name: 'a.twig')`.
    let valueStart = argsStart;
    const first = tokens[valueStart];
    const second = tokens[valueStart + 1];
    if (
      first?.kind === 'name' &&
      (first.value === 'template' || first.value === 'name') &&
      (second?.value === ':' || second?.value === '=')
    ) {
      valueStart += 2;
    }

    const literals: TwigStringLiteral[] = [];
    const isCandidateList = collectValueLiterals(tokens, valueStart, firstArgEnd, matches, source, literals);
    for (const literal of literals) {
      into.push({
        templateName: literal.value,
        nameRange: { start: literal.start, end: literal.end },
        range: { start: region.start, end: region.end },
        kind,
        isCandidateList,
      });
    }
  }
}
