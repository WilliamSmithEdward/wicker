import type { OffsetRange } from '../php/templateReferences.js';
import { closingToken, javascriptTokens, stringRange } from './javascript.js';
import type { StimulusDispatch, StimulusSource } from './stimulus.js';

export type StimulusControllerContext =
  | { readonly kind: 'static-keyword'; readonly name: string; readonly range: OffsetRange }
  | { readonly kind: 'target-declaration'; readonly name: string; readonly range: OffsetRange }
  | { readonly kind: 'class-declaration'; readonly name: string; readonly range: OffsetRange }
  | { readonly kind: 'value-declaration'; readonly name: string; readonly range: OffsetRange }
  | { readonly kind: 'value-type'; readonly valueName: string; readonly name: string; readonly range: OffsetRange }
  | { readonly kind: 'value-option'; readonly valueName: string; readonly name: string; readonly range: OffsetRange }
  | { readonly kind: 'lifecycle-callback'; readonly name: 'initialize' | 'connect' | 'disconnect'; readonly range: OffsetRange }
  | { readonly kind: 'action-method'; readonly name: string; readonly range: OffsetRange }
  | { readonly kind: 'dispatch'; readonly dispatch: StimulusDispatch }
  | { readonly kind: 'action-param'; readonly name: string; readonly range: OffsetRange }
  | { readonly kind: 'class-body-member'; readonly name: string; readonly range: OffsetRange }
  | { readonly kind: 'controller-class'; readonly range: OffsetRange };

/**
 * Identifies the Stimulus-specific cursor context inside a controller file.
 *
 * Returns `undefined` inside ordinary expressions and method bodies (except
 * `this.dispatch(...)` and `params.<name>`), so built-in JS/TS language
 * features stay unaffected everywhere else.
 */
export function stimulusControllerContextAt(source: string, info: StimulusSource,
  offset: number): StimulusControllerContext | undefined {
  if (info.targetsRange && contains(info.targetsRange, offset)) {
    const token = javascriptTokens(source, info.targetsRange.start, info.targetsRange.end)
      .find((entry) => entry.kind === 'string' && contains(stringRange(entry), offset));
    if (token) { return { kind: 'target-declaration', name: token.value ?? '', range: stringRange(token) }; }
    return undefined;
  }
  if (info.classesRange && contains(info.classesRange, offset)) {
    const token = javascriptTokens(source, info.classesRange.start, info.classesRange.end)
      .find((entry) => entry.kind === 'string' && contains(stringRange(entry), offset));
    if (token) { return { kind: 'class-declaration', name: token.value ?? '', range: stringRange(token) }; }
    return undefined;
  }
  if (info.valuesRange && contains(info.valuesRange, offset)) {
    return valuesContextAt(source, info.valuesRange, offset);
  }
  const staticDecl = info.staticDeclarations.find((decl) => contains(decl.range, offset));
  if (staticDecl) { return { kind: 'static-keyword', name: staticDecl.kind, range: staticDecl.range }; }
  const dispatch = info.dispatches.find((entry) => contains(entry.range, offset));
  if (dispatch) { return { kind: 'dispatch', dispatch }; }
  const param = info.paramAccesses.find((entry) => contains(entry.range, offset));
  if (param) { return { kind: 'action-param', name: param.name, range: param.range }; }
  const lifecycle = info.lifecycleCallbacks.find((entry) => contains(entry.range, offset));
  if (lifecycle && (lifecycle.name === 'initialize' || lifecycle.name === 'connect' || lifecycle.name === 'disconnect')) {
    return { kind: 'lifecycle-callback', name: lifecycle.name, range: lifecycle.range };
  }
  const action = info.actions.find((entry) => contains(entry.range, offset));
  if (action) { return { kind: 'action-method', name: action.name, range: action.range }; }
  const headerRange = info.classNameRange ?? info.range;
  if (headerRange.end > headerRange.start && contains(headerRange, offset)) {
    return { kind: 'controller-class', range: headerRange };
  }
  if (info.bodyRange && offset > info.bodyRange.start && offset < info.bodyRange.end) {
    return classBodyMemberContextAt(source, info.bodyRange, offset);
  }
  return undefined;
}

/** Resolves key, type, or `{ type, default }` option positions inside `static values = { ... }`. */
function valuesContextAt(source: string, range: OffsetRange, offset: number): StimulusControllerContext | undefined {
  const tokens = javascriptTokens(source, range.start, range.end);
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i]!.text === ',') { i++; continue; }
    const key = tokens[i]!;
    if (!['name', 'string'].includes(key.kind)) {
      if (['{', '[', '('].includes(key.text)) {
        const close = closingToken(tokens, i);
        if (close >= 0) { i = close + 1; continue; }
      }
      i++;
      continue;
    }
    const keyRange = key.kind === 'string' ? stringRange(key) : { start: key.start, end: key.end };
    const valueName = key.value ?? key.text;
    if (contains(keyRange, offset)) {
      return { kind: 'value-declaration', name: valueName, range: keyRange };
    }
    if (tokens[i + 1]?.text !== ':') { i++; continue; }
    const colon = tokens[i + 1]!;
    let entryEnd = tokens.length;
    for (let k = i + 2; k < tokens.length; k++) {
      if (tokens[k]!.text === ',') { entryEnd = k; break; }
      if (['{', '[', '('].includes(tokens[k]!.text)) {
        const close = closingToken(tokens, k);
        if (close >= 0) { k = close; }
      }
    }
    const valueStart = colon.end;
    const valueEnd = entryEnd < tokens.length ? tokens[entryEnd]!.start : range.end;
    if (offset >= valueStart && offset <= valueEnd) {
      const first = tokens[i + 2];
      if (first?.text === '{') {
        const close = closingToken(tokens, i + 2);
        const innerEnd = close >= 0 ? tokens[close]!.start : valueEnd;
        if (offset >= first.end && offset <= innerEnd) {
          return valueObjectContextAt(source, valueName, first.end, innerEnd, offset);
        }
        return undefined;
      }
      if (first?.kind === 'name' && contains({ start: first.start, end: first.end }, offset)) {
        return { kind: 'value-type', valueName, name: first.text, range: { start: first.start, end: first.end } };
      }
      const prefix = source.slice(valueStart, offset);
      const match = /^\s*([A-Za-z_$][\w$]*)?$/.exec(prefix);
      if (match) {
        const typed = match[1] ?? '';
        return { kind: 'value-type', valueName, name: typed, range: { start: offset - typed.length, end: offset } };
      }
      return undefined;
    }
    i = entryEnd + 1;
  }
  // Empty slot at top level of `static values = { ... }` (before a colon).
  const before = source.slice(range.start, offset);
  const lastComma = before.lastIndexOf(',');
  const segment = before.slice(lastComma + 1);
  if (!segment.includes(':')) {
    const match = /^\s*([A-Za-z_$][\w$]*)?$/.exec(segment);
    if (match) {
      const typed = match[1] ?? '';
      return { kind: 'value-declaration', name: typed, range: { start: offset - typed.length, end: offset } };
    }
  }
  return undefined;
}

/** Resolves `type` / `default` keys and `type: <Constructor>` inside `{ type: ..., default: ... }`. */
function valueObjectContextAt(source: string, valueName: string, start: number, end: number,
  offset: number): StimulusControllerContext | undefined {
  const tokens = javascriptTokens(source, start, end);
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i]!.text === ',') { i++; continue; }
    const key = tokens[i]!;
    if (key.kind !== 'name') {
      if (['{', '[', '('].includes(key.text)) {
        const close = closingToken(tokens, i);
        if (close >= 0) { i = close + 1; continue; }
      }
      i++;
      continue;
    }
    if (contains({ start: key.start, end: key.end }, offset)) {
      return { kind: 'value-option', valueName, name: key.text, range: { start: key.start, end: key.end } };
    }
    if (tokens[i + 1]?.text !== ':') { i++; continue; }
    const colon = tokens[i + 1]!;
    let entryEnd = tokens.length;
    for (let k = i + 2; k < tokens.length; k++) {
      if (tokens[k]!.text === ',') { entryEnd = k; break; }
      if (['{', '[', '('].includes(tokens[k]!.text)) {
        const close = closingToken(tokens, k);
        if (close >= 0) { k = close; }
      }
    }
    const valueEnd = entryEnd < tokens.length ? tokens[entryEnd]!.start : end;
    if (key.text === 'type' && offset >= colon.end && offset <= valueEnd) {
      const first = tokens[i + 2];
      if (first?.kind === 'name' && contains({ start: first.start, end: first.end }, offset)) {
        return { kind: 'value-type', valueName, name: first.text, range: { start: first.start, end: first.end } };
      }
      const match = /^\s*([A-Za-z_$][\w$]*)?$/.exec(source.slice(colon.end, offset));
      if (match) {
        const typed = match[1] ?? '';
        return { kind: 'value-type', valueName, name: typed, range: { start: offset - typed.length, end: offset } };
      }
      return undefined;
    }
    i = entryEnd + 1;
  }
  const before = source.slice(start, offset);
  const segment = before.slice(before.lastIndexOf(',') + 1);
  if (!segment.includes(':')) {
    const match = /^\s*([A-Za-z_$][\w$]*)?$/.exec(segment);
    if (match) {
      const typed = match[1] ?? '';
      return { kind: 'value-option', valueName, name: typed, range: { start: offset - typed.length, end: offset } };
    }
  }
  return undefined;
}

/** Resolves `static <keyword>` or a new method/callback name directly inside the class body. */
function classBodyMemberContextAt(source: string, bodyRange: OffsetRange,
  offset: number): StimulusControllerContext | undefined {
  const tokens = javascriptTokens(source, bodyRange.start + 1, bodyRange.end);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.start >= offset) { break; }
    if (['{', '[', '('].includes(token.text)) {
      const close = closingToken(tokens, i);
      // Cursor sits inside a method body, initializer, or parameter list.
      if (close < 0 || offset <= tokens[close]!.start) { return undefined; }
      i = close;
    }
  }
  const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
  const linePrefix = source.slice(lineStart, offset);
  const staticMatch = /^\s*static\s+([A-Za-z_$][\w$]*)?$/.exec(linePrefix);
  if (staticMatch) {
    const typed = staticMatch[1] ?? '';
    return { kind: 'static-keyword', name: typed, range: { start: offset - typed.length, end: offset } };
  }
  const memberMatch = /^\s*(?:async\s+)?([A-Za-z_$][\w$]*)$/.exec(linePrefix);
  if (memberMatch) {
    const typed = memberMatch[1]!;
    if (['static', 'async', 'get', 'set', 'private', 'protected', 'public', 'readonly', 'declare', 'override'].includes(typed)) {
      return undefined;
    }
    return { kind: 'class-body-member', name: typed, range: { start: offset - typed.length, end: offset } };
  }
  return undefined;
}

function contains(range: OffsetRange, offset: number): boolean {
  return offset >= range.start && offset <= range.end;
}
