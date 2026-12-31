import type { OffsetRange } from '../php/templateReferences.js';

import { literalTwigString, splitTwigTokens, twigContextMap } from './contextSyntax.js';
import { scanTwigCallables } from './callables.js';
import { tokenizeTwigExpression, type TwigExpressionToken } from './expressionLexer.js';
import { lexTwigRegions } from './twigLexer.js';

export interface ComponentReference {
  readonly name: string;
  readonly range: OffsetRange;
  readonly kind: 'name' | 'prop';
  readonly prop?: string;
  readonly usedProps?: readonly string[];
  readonly hasValue?: boolean;
  /** Whether the prop sits in HTML `<twig:Name prop="...">` or Twig `{ prop: ... }` syntax. */
  readonly syntax?: 'html' | 'twig';
}

export interface ComponentPropUsage {
  readonly name: string;
  readonly range: OffsetRange;
  readonly valuePreview?: string;
}

export interface ComponentUsage {
  readonly name: string;
  readonly range: OffsetRange;
  readonly closing?: boolean;
  readonly props?: readonly ComponentPropUsage[];
  /** Invocation syntax for opening calls. */
  readonly syntax?: 'html' | 'call' | 'tag';
  /**
   * True when every prop supplied at this call site is statically visible
   * (no dynamic Twig spread inside `<twig:Name ...>` and no non-literal/incomplete props hash).
   */
  readonly propsComplete?: boolean;
  /** Offset right before `>` or `/>` for HTML `<twig:Name ...>`, for inserting missing props. */
  readonly tagInsertOffset?: number;
  /** Inner `{ ... }` offset bounds for `component('Name', { ... })` or `{% component 'Name' with { ... } %}`. */
  readonly propsMapRange?: OffsetRange;
  /** Offset right after the closing quote of `'Name'` in `component('Name')` / `{% component 'Name' %}`. */
  readonly nameTokenEnd?: number;
  /** True when `component(name: 'Name')` passed the component name via a named argument. */
  readonly nameArgNamed?: boolean;
}

export interface ComponentSlotUsage {
  readonly component: string;
  readonly name: string;
  readonly range: OffsetRange;
}

export interface ComponentScanResult {
  readonly usages: readonly ComponentUsage[];
  readonly slots: readonly ComponentSlotUsage[];
}

const MAX_VALUE_PREVIEW = 40;

function trimPreview(raw: string): string | undefined {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) { return undefined; }
  return collapsed.length <= MAX_VALUE_PREVIEW ? collapsed : `${collapsed.slice(0, MAX_VALUE_PREVIEW - 1)}…`;
}

interface ParsedTwigProps {
  readonly props: readonly ComponentPropUsage[];
  readonly complete: boolean;
  readonly mapRange?: OffsetRange;
}

/** Extracts literal prop keys (and short literal value previews) from a Twig mapping token slice. */
function propsFromTwigMap(source: string, mapTokens: readonly TwigExpressionToken[]): ParsedTwigProps {
  const parsed = twigContextMap(mapTokens);
  const mapRange = mapTokens[0]?.value === '{' && mapTokens.at(-1)?.value === '}'
    ? { start: mapTokens[0].end, end: mapTokens.at(-1)!.start }
    : undefined;
  if (parsed.keys.length === 0) {
    return { props: [], complete: parsed.complete, ...(mapRange === undefined ? {} : { mapRange }) };
  }
  const result: ComponentPropUsage[] = [];
  for (const key of parsed.keys) {
    // Capture a short literal preview right after the key's `:` when simple.
    let preview: string | undefined;
    const colon = mapTokens.findIndex((tok) => tok.start >= key.range.end && tok.value === ':');
    const val = colon >= 0 ? mapTokens[colon + 1] : undefined;
    const afterVal = colon >= 0 ? mapTokens[colon + 2] : undefined;
    if (val !== undefined && (afterVal === undefined || afterVal.value === ',' || afterVal.value === '}')) {
      preview = trimPreview(source.slice(val.start, val.end));
    }
    result.push({ name: key.name, range: key.range, ...(preview === undefined ? {} : { valuePreview: preview }) });
  }
  return { props: result, complete: parsed.complete, ...(mapRange === undefined ? {} : { mapRange }) };
}

/** Locates the token slice for the props mapping argument of `component('Name', { ... })` (positional 2nd arg or `props:` named arg). */
function componentCallPropsSlice(
  tokens: readonly TwigExpressionToken[],
  openParenIndex: number,
): readonly TwigExpressionToken[] | undefined {
  let depth = 0;
  let close = -1;
  for (let i = openParenIndex; i < tokens.length; i++) {
    const val = tokens[i]!.value;
    if (val === '(' || val === '[' || val === '{') { depth++; }
    else if (val === ')' || val === ']' || val === '}') {
      depth--;
      if (depth === 0 && val === ')') { close = i; break; }
    }
  }
  const inner = tokens.slice(openParenIndex + 1, close === -1 ? tokens.length : close);
  const args = splitTwigTokens(inner, ',');
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg[0]?.kind === 'name' && [':', '='].includes(arg[1]?.value ?? '')) {
      if (arg[0].value === 'props') { return arg.slice(2); }
    } else if (i === 1) {
      return arg;
    }
  }
  return undefined;
}

function stripTrailingOnly(tokens: readonly TwigExpressionToken[]): readonly TwigExpressionToken[] {
  return tokens.at(-1)?.value === 'only' ? tokens.slice(0, -1) : tokens;
}

/** Extracts props passed to `component('Name', { ... })` (positional 2nd arg or `props:` named arg). */
function propsFromComponentCall(
  source: string,
  tokens: readonly TwigExpressionToken[],
  openParenIndex: number,
): ParsedTwigProps {
  const slice = componentCallPropsSlice(tokens, openParenIndex);
  return slice === undefined ? { props: [], complete: true } : propsFromTwigMap(source, slice);
}

/**
 * Resolves a prop cursor inside `{ tone: 'warning', ... }` for
 * `component('Name', { ... })` and `{% component 'Name' with { ... } %}`.
 */
function propReferenceInTwigMap(
  componentName: string,
  mapTokens: readonly TwigExpressionToken[],
  offset: number,
): ComponentReference | undefined {
  const open = mapTokens[0];
  if (open?.value !== '{') { return undefined; }
  let depth = 0;
  let closeIndex = -1;
  for (let i = 0; i < mapTokens.length; i++) {
    const val = mapTokens[i]!.value;
    if (val === '{' || val === '[' || val === '(') { depth++; }
    else if (val === '}' || val === ']' || val === ')') {
      depth--;
      if (depth === 0 && val === '}') { closeIndex = i; break; }
    }
  }
  const close = closeIndex >= 0 ? mapTokens[closeIndex] : undefined;
  if (offset <= open.start || (close !== undefined && offset > close.start)) {
    return undefined;
  }

  const inner = mapTokens.slice(1, closeIndex >= 0 ? closeIndex : mapTokens.length);
  // Split top-level entries on `,`, remembering comma token offsets for empty slots.
  const entries: { tokens: TwigExpressionToken[]; start: number; end: number }[] = [];
  let entryStart = open.end;
  let current: TwigExpressionToken[] = [];
  let innerDepth = 0;
  for (const tok of inner) {
    if (tok.value === ',' && innerDepth === 0) {
      entries.push({ tokens: current, start: entryStart, end: tok.start });
      current = [];
      entryStart = tok.end;
      continue;
    }
    current.push(tok);
    if (tok.value === '{' || tok.value === '[' || tok.value === '(') { innerDepth++; }
    else if (tok.value === '}' || tok.value === ']' || tok.value === ')') { innerDepth = Math.max(0, innerDepth - 1); }
  }
  entries.push({ tokens: current, start: entryStart, end: close?.start ?? Number.MAX_SAFE_INTEGER });

  const keyInfo = (entry: readonly TwigExpressionToken[]): { name: string; range: OffsetRange; hasValue: boolean } | undefined => {
    const first = entry[0];
    if (first === undefined) { return undefined; }
    const hasValue = entry[1]?.value === ':';
    if (first.kind === 'name') {
      return { name: first.value, range: { start: first.start, end: first.end }, hasValue };
    }
    const lit = literalTwigString(first);
    if (lit !== undefined && /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(lit)) {
      return { name: lit, range: { start: first.start + 1, end: first.end - 1 }, hasValue };
    }
    return undefined;
  };

  const allKeys: { name: string; start: number }[] = [];
  for (const entry of entries) {
    const info = keyInfo(entry.tokens);
    if (info !== undefined) { allKeys.push({ name: info.name, start: info.range.start }); }
  }

  for (const entry of entries) {
    if (offset < entry.start || offset > entry.end) { continue; }
    if (entry.tokens.length === 0) {
      return {
        name: componentName,
        kind: 'prop',
        prop: '',
        range: { start: offset, end: offset },
        hasValue: false,
        usedProps: allKeys.map((k) => k.name),
        syntax: 'twig',
      };
    }
    const info = keyInfo(entry.tokens);
    if (info === undefined) { return undefined; }
    if (offset >= info.range.start && offset <= info.range.end) {
      return {
        name: componentName,
        kind: 'prop',
        prop: info.name,
        range: info.range,
        hasValue: info.hasValue,
        usedProps: allKeys.filter((k) => k.start !== info.range.start).map((k) => k.name),
        syntax: 'twig',
      };
    }
    return undefined;
  }
  return undefined;
}

/**
 * Scans every literal Twig component usage (`<twig:Name>`, `component('Name')`,
 * `{% component 'Name' %}`), the props passed at each call site, and any slot
 * overrides (`<twig:block name="...">` inside `<twig:Name>`, or `{% block %}`
 * directly inside `{% component 'Name' %}`).
 */
export function scanComponentDetails(source: string): ComponentScanResult {
  if (source.length > 512 * 1024) { return { usages: [], slots: [] }; }
  const usages: ComponentUsage[] = [];
  const slots: ComponentSlotUsage[] = [];
  const regions = lexTwigRegions(source);
  const masked: string[] = [];
  const twigFrames: ({ readonly kind: 'embed' } | { readonly kind: 'component'; readonly name: string })[] = [];
  let verbatim = false;
  let functionCallStarts: Set<number> | undefined;

  for (const region of regions) {
    const text = source.slice(region.start, region.end);
    const tokens = region.kind === 'statement' || region.kind === 'expression'
      ? tokenizeTwigExpression(source, region.innerStart, region.innerEnd) : [];
    const tag = region.kind === 'statement' ? tokens[0]?.value : undefined;
    if (tag === 'endverbatim') { verbatim = false; masked.push(' '.repeat(text.length)); continue; }
    if (verbatim) { masked.push(' '.repeat(text.length)); continue; }
    if (tag === 'verbatim') { verbatim = true; masked.push(' '.repeat(text.length)); continue; }

    if (tag === 'embed') {
      twigFrames.push({ kind: 'embed' });
    } else if (tag === 'endembed') {
      for (let i = twigFrames.length - 1; i >= 0; i--) {
        if (twigFrames[i]!.kind === 'embed') { twigFrames.splice(i, 1); break; }
      }
    } else if (tag === 'endcomponent') {
      for (let i = twigFrames.length - 1; i >= 0; i--) {
        if (twigFrames[i]!.kind === 'component') { twigFrames.splice(i, 1); break; }
      }
    } else if (tag === 'block') {
      const top = twigFrames.at(-1);
      const blockName = tokens[1];
      if (top?.kind === 'component' && top.name.length > 0 && blockName?.kind === 'name') {
        slots.push({
          component: top.name,
          name: blockName.value,
          range: { start: blockName.start, end: blockName.end },
        });
      }
    }

    let pushedComponentFrame = false;
    for (let at = 0; at < tokens.length; at++) {
      if (tokens[at]?.value !== 'component') { continue; }
      const functionCall = tokens[at + 1]?.value === '(' && !['.', '?.', '|'].includes(tokens[at - 1]?.value ?? '');
      let nameAt = at + (functionCall ? 2 : 1);
      if (!functionCall && !(at === 0 && tag === 'component')) { continue; }
      let nameArgNamed = false;
      if (functionCall && tokens[nameAt]?.value === 'name' && [':', '='].includes(tokens[nameAt + 1]?.value ?? '')) {
        nameAt += 2;
        nameArgNamed = true;
      }
      const token = tokens[nameAt];
      if (token?.kind !== 'string' || !['"', "'"].includes(token.value[0] ?? '')) { continue; }
      const next = tokens[nameAt + 1]?.value;
      if (next !== undefined && !(functionCall ? [',', ')'] : ['with', 'only']).includes(next)) { continue; }
      const closed = token.value.length > 1 && token.value.endsWith(token.value[0]!);
      if (!closed) { continue; }
      if (functionCall) {
        if (functionCallStarts === undefined) {
          functionCallStarts = new Set(
            scanTwigCallables(source)
              .filter((call) => call.kind === 'function')
              .map((call) => call.range.start),
          );
        }
        if (!functionCallStarts.has(tokens[at]!.start)) { continue; }
      }
      const name = literalTwigString(token);
      if (name !== undefined && name.length > 0 && !name.includes('#{')) {
        let parsedProps: ParsedTwigProps = { props: [], complete: true };
        if (functionCall) {
          parsedProps = propsFromComponentCall(source, tokens, at + 1);
        } else {
          twigFrames.push({ kind: 'component', name });
          pushedComponentFrame = true;
          if (tokens[nameAt + 1]?.value === 'with') {
            parsedProps = propsFromTwigMap(source, stripTrailingOnly(tokens.slice(nameAt + 2)));
          }
        }
        usages.push({
          name,
          range: { start: token.start + 1, end: token.end - 1 },
          syntax: functionCall ? 'call' : 'tag',
          propsComplete: parsedProps.complete,
          nameTokenEnd: token.end,
          ...(nameArgNamed ? { nameArgNamed: true } : {}),
          ...(parsedProps.mapRange === undefined ? {} : { propsMapRange: parsedProps.mapRange }),
          ...(parsedProps.props.length > 0 ? { props: parsedProps.props } : {}),
        });
      }
    }
    if (tag === 'component' && !pushedComponentFrame) {
      // Dynamic `{% component expr %}` still owns an `{% endcomponent %}` closer.
      twigFrames.push({ kind: 'component', name: '' });
    }
    masked.push(region.kind === 'text' ? text : ' '.repeat(text.length));
  }

  const html = masked.join('');
  const htmlComponentStack: string[] = [];
  for (let at = 0; at < html.length; at++) {
    if (html.startsWith('<!--', at)) {
      const end = html.indexOf('-->', at + 4);
      at = end < 0 ? html.length : end + 2;
      continue;
    }
    if (html[at] !== '<') { continue; }
    let cursor = at + 1;
    const closing = html[cursor] === '/';
    if (closing) { cursor++; }
    const tagStart = cursor;
    while (/[\w:.-]/.test(html[cursor] ?? '') && cursor < html.length) { cursor++; }
    const tag = html.slice(tagStart, cursor);
    if (tag.length === 0) { continue; }

    const isComponentTag = tag.startsWith('twig:') && !['twig:block', 'twig:component'].includes(tag);
    const isBlockTag = tag === 'twig:block';
    const props: ComponentPropUsage[] = [];
    let blockSlot: { name: string; range: OffsetRange } | undefined;
    let selfClosing = false;
    let hasDynamicTwigInTag = false;
    let tagInsertOffset = cursor;

    const checkMaskedDynamic = (from: number, to: number): void => {
      if (!isComponentTag || closing || hasDynamicTwigInTag) { return; }
      for (let k = from; k + 1 < to; k++) {
        if (source[k] === '{' && (source[k + 1] === '{' || source[k + 1] === '%')) {
          hasDynamicTwigInTag = true;
          return;
        }
      }
    };

    while (cursor < html.length && html[cursor] !== '>' && html[cursor] !== '<') {
      const wsStart = cursor;
      while (/\s/.test(html[cursor] ?? '') && cursor < html.length) { cursor++; }
      checkMaskedDynamic(wsStart, cursor);
      if (html[cursor] === '/' && html[cursor + 1] === '>') {
        selfClosing = true;
        cursor++;
        break;
      }
      if (html[cursor] === '>' || html[cursor] === '<' || cursor >= html.length) {
        break;
      }
      const dynamicBind = html[cursor] === ':';
      if (dynamicBind) {
        cursor++;
        if (cursor >= html.length || html[cursor] === '>' || html[cursor] === '<') {
          break;
        }
      }
      const attrStart = cursor;
      while (/[\w:.-]/.test(html[cursor] ?? '') && cursor < html.length) { cursor++; }
      if (cursor === attrStart) { cursor++; continue; }
      const attrName = html.slice(attrStart, cursor);
      const attrRange: OffsetRange = { start: attrStart, end: cursor };
      tagInsertOffset = cursor;

      while (/\s/.test(html[cursor] ?? '') && cursor < html.length) { cursor++; }
      let rawValue: string | undefined;
      let valueInnerRange: OffsetRange | undefined;
      if (html[cursor] === '=') {
        cursor++;
        while (/\s/.test(html[cursor] ?? '') && cursor < html.length) { cursor++; }
        const quote = html[cursor];
        if (quote === '"' || quote === "'") {
          const innerStart = cursor + 1;
          cursor++;
          while (cursor < html.length && html[cursor] !== quote) { cursor++; }
          const innerEnd = cursor;
          rawValue = source.slice(innerStart, innerEnd);
          valueInnerRange = { start: innerStart, end: innerEnd };
          if (cursor < html.length) { cursor++; }
        } else {
          const valStart = cursor;
          while (cursor < html.length && !/[\s/>]/.test(html[cursor]!)) { cursor++; }
          rawValue = source.slice(valStart, cursor);
          valueInnerRange = { start: valStart, end: cursor };
        }
        tagInsertOffset = cursor;
      }

      if (isComponentTag && !closing) {
        const preview = rawValue !== undefined ? trimPreview(dynamicBind ? `:${rawValue}` : rawValue) : undefined;
        props.push({ name: attrName, range: attrRange, ...(preview === undefined ? {} : { valuePreview: preview }) });
      } else if (isBlockTag && !closing && attrName === 'name' && rawValue !== undefined && valueInnerRange !== undefined) {
        const trimmed = rawValue.trim();
        if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(trimmed)) {
          const lead = rawValue.indexOf(trimmed);
          blockSlot = {
            name: trimmed,
            range: { start: valueInnerRange.start + lead, end: valueInnerRange.start + lead + trimmed.length },
          };
        }
      }
    }
    if (isComponentTag) {
      const name = tag.slice(5);
      if (name.length > 0) {
        usages.push({
          name,
          range: { start: tagStart + 5, end: tagStart + tag.length },
          ...(closing
            ? { closing: true }
            : {
                syntax: 'html' as const,
                propsComplete: !hasDynamicTwigInTag,
                tagInsertOffset,
                ...(props.length > 0 ? { props } : {}),
              }),
        });
        if (closing) {
          for (let i = htmlComponentStack.length - 1; i >= 0; i--) {
            if (htmlComponentStack[i] === name) {
              htmlComponentStack.splice(i);
              break;
            }
          }
        } else if (!selfClosing) {
          htmlComponentStack.push(name);
        }
      }
    } else if (isBlockTag && !closing && blockSlot !== undefined && htmlComponentStack.length > 0) {
      slots.push({
        component: htmlComponentStack[htmlComponentStack.length - 1]!,
        name: blockSlot.name,
        range: blockSlot.range,
      });
    }

    at = html[cursor] === '<' ? cursor - 1 : cursor;
    const lowerTag = tag.toLowerCase();
    if (!closing && !selfClosing && (lowerTag === 'script' || lowerTag === 'style')) {
      const pattern = lowerTag === 'script' ? /<\/script\b/gi : /<\/style\b/gi;
      pattern.lastIndex = Math.max(0, at);
      const endMatch = pattern.exec(html);
      at = endMatch === null ? html.length : endMatch.index - 1;
    }
  }
  usages.sort((a, b) => a.range.start - b.range.start);
  slots.sort((a, b) => a.range.start - b.range.start);
  return { usages, slots };
}

/**
 * Scans every literal Twig component reference in a template:
 * `<twig:Name>`, `component('Name')`, and `{% component 'Name' %}`.
 */
export function scanComponentReferences(source: string): readonly ComponentUsage[] {
  return scanComponentDetails(source).usages;
}

/**
 * Returns the `<twig:block name="...">` slot under `offset` (including empty
 * or partially typed names for completion), paired with its enclosing
 * `<twig:Component>` name.
 */
export function componentSlotReferenceAt(source: string, offset: number): ComponentSlotUsage | undefined {
  if (source.length > 512 * 1024) { return undefined; }
  const regions = lexTwigRegions(source);
  const masked: string[] = [];
  let verbatim = false;
  for (const region of regions) {
    const text = source.slice(region.start, region.end);
    const tokens = region.kind === 'statement' ? tokenizeTwigExpression(source, region.innerStart, region.innerEnd) : [];
    const tag = tokens[0]?.value;
    if (offset >= region.start && offset < region.end && (verbatim || region.kind !== 'text')) { return undefined; }
    if (tag === 'endverbatim') { verbatim = false; masked.push(' '.repeat(text.length)); continue; }
    if (verbatim) { masked.push(' '.repeat(text.length)); continue; }
    if (tag === 'verbatim') { verbatim = true; masked.push(' '.repeat(text.length)); continue; }
    masked.push(region.kind === 'text' ? text : ' '.repeat(text.length));
  }
  const html = masked.join('');
  const stack: string[] = [];
  for (let at = 0; at < html.length; at++) {
    if (html.startsWith('<!--', at)) {
      const end = html.indexOf('-->', at + 4);
      at = end < 0 ? html.length : end + 2;
      continue;
    }
    if (html[at] !== '<') { continue; }
    let cursor = at + 1;
    const closing = html[cursor] === '/';
    if (closing) { cursor++; }
    const tagStart = cursor;
    while (/[\w:.-]/.test(html[cursor] ?? '') && cursor < html.length) { cursor++; }
    const tag = html.slice(tagStart, cursor);
    if (tag.length === 0) { continue; }
    const isComponentTag = tag.startsWith('twig:') && !['twig:block', 'twig:component'].includes(tag);
    const isBlockTag = tag === 'twig:block';
    let selfClosing = false;

    while (cursor < html.length && html[cursor] !== '>' && html[cursor] !== '<') {
      while (/\s/.test(html[cursor] ?? '') && cursor < html.length) { cursor++; }
      if (html[cursor] === '/' && html[cursor + 1] === '>') { selfClosing = true; cursor++; break; }
      if (html[cursor] === '>' || html[cursor] === '<' || cursor >= html.length) { break; }
      if (html[cursor] === ':') { cursor++; }
      const attrStart = cursor;
      while (/[\w:.-]/.test(html[cursor] ?? '') && cursor < html.length) { cursor++; }
      if (cursor === attrStart) { cursor++; continue; }
      const attrName = html.slice(attrStart, cursor);
      while (/\s/.test(html[cursor] ?? '') && cursor < html.length) { cursor++; }
      if (html[cursor] !== '=') { continue; }
      cursor++;
      while (/\s/.test(html[cursor] ?? '') && cursor < html.length) { cursor++; }
      const quote = html[cursor];
      if (quote === '"' || quote === "'") {
        const innerStart = cursor + 1;
        cursor++;
        while (cursor < html.length && html[cursor] !== quote) { cursor++; }
        const innerEnd = cursor;
        if (isBlockTag && !closing && attrName === 'name' && stack.length > 0 && offset >= innerStart && offset <= innerEnd) {
          const val = source.slice(innerStart, innerEnd);
          if (/^[a-zA-Z0-9_]*$/.test(val)) {
            return { component: stack[stack.length - 1]!, name: val, range: { start: innerStart, end: innerEnd } };
          }
        }
        if (cursor < html.length) { cursor++; }
      } else {
        const valStart = cursor;
        while (cursor < html.length && !/[\s/>]/.test(html[cursor]!)) { cursor++; }
        if (isBlockTag && !closing && attrName === 'name' && stack.length > 0 && offset >= valStart && offset <= cursor) {
          const val = source.slice(valStart, cursor);
          if (/^[a-zA-Z0-9_]*$/.test(val)) {
            return { component: stack[stack.length - 1]!, name: val, range: { start: valStart, end: cursor } };
          }
        }
      }
    }

    if (isComponentTag) {
      const name = tag.slice(5);
      if (name.length > 0) {
        if (closing) {
          for (let i = stack.length - 1; i >= 0; i--) {
            if (stack[i] === name) { stack.splice(i); break; }
          }
        } else if (!selfClosing) {
          stack.push(name);
        }
      }
    }
    at = html[cursor] === '<' ? cursor - 1 : cursor;
    const lowerTag = tag.toLowerCase();
    if (!closing && !selfClosing && (lowerTag === 'script' || lowerTag === 'style')) {
      const pattern = lowerTag === 'script' ? /<\/script\b/gi : /<\/style\b/gi;
      pattern.lastIndex = Math.max(0, at);
      const endMatch = pattern.exec(html);
      at = endMatch === null ? html.length : endMatch.index - 1;
    }
  }
  return undefined;
}

/** HTML-like component tags plus literal component() and component tag names. */
export function componentReferenceAt(source: string, offset: number): ComponentReference | undefined {
  if (source.length > 512 * 1024) { return undefined; }
  const regions = lexTwigRegions(source);
  const masked: string[] = [];
  let verbatim = false;
  let blockedOffset = false;
  let functionCallStarts: Set<number> | undefined;
  for (const region of regions) {
    const text = source.slice(region.start, region.end);
    const tokens = region.kind === 'statement' || region.kind === 'expression'
      ? tokenizeTwigExpression(source, region.innerStart, region.innerEnd) : [];
    const tag = region.kind === 'statement' ? tokens[0]?.value : undefined;
    if (offset >= region.start && offset < region.end && (verbatim || region.kind !== 'text')) { blockedOffset = true; }
    if (tag === 'endverbatim') { verbatim = false; masked.push(' '.repeat(text.length)); continue; }
    if (verbatim) { masked.push(' '.repeat(text.length)); continue; }
    if (tag === 'verbatim') { verbatim = true; masked.push(' '.repeat(text.length)); continue; }
    if (offset >= region.start && offset <= region.end && tokens.length > 0) {
      for (let at = 0; at < tokens.length; at++) {
        if (tokens[at]?.value !== 'component') { continue; }
        const functionCall = tokens[at + 1]?.value === '(' && !['.', '?.', '|'].includes(tokens[at - 1]?.value ?? '');
        let nameAt = at + (functionCall ? 2 : 1);
        if (!functionCall && !(at === 0 && tag === 'component')) { continue; }
        if (functionCall && tokens[nameAt]?.value === 'name' && [':', '='].includes(tokens[nameAt + 1]?.value ?? '')) { nameAt += 2; }
        const token = tokens[nameAt];
        if (token?.kind !== 'string' || !['"', "'"].includes(token.value[0] ?? '')) { continue; }
        const next = tokens[nameAt + 1]?.value;
        if (next !== undefined && !(functionCall ? [',', ')'] : ['with', 'only']).includes(next)) { continue; }
        const closed = token.value.length > 1 && token.value.endsWith(token.value[0]!);
        const range = { start: token.start + 1, end: token.end - (closed ? 1 : 0) };
        if (functionCall) {
          if (functionCallStarts === undefined) {
            functionCallStarts = new Set(
              scanTwigCallables(source)
                .filter((call) => call.kind === 'function')
                .map((call) => call.range.start),
            );
          }
          if (!functionCallStarts.has(tokens[at]!.start)) { continue; }
        }
        const name = closed ? literalTwigString(token) : token.value.slice(1);
        if (name === undefined || name.includes('#{')) { continue; }
        if (offset >= range.start && offset <= range.end) {
          return { name, range, kind: 'name' };
        }
        if (!closed || name.length === 0) { continue; }
        const mapSlice = functionCall
          ? componentCallPropsSlice(tokens, at + 1)
          : tokens[nameAt + 1]?.value === 'with' ? stripTrailingOnly(tokens.slice(nameAt + 2)) : undefined;
        if (mapSlice !== undefined) {
          const propRef = propReferenceInTwigMap(name, mapSlice, offset);
          if (propRef !== undefined) { return propRef; }
        }
      }
    }
    masked.push(region.kind === 'text' ? text : ' '.repeat(text.length));
  }
  if (blockedOffset) { return undefined; }
  // Masking preserves offsets while keeping comments, expressions and verbatim
  // out of HTML matching. Attribute values still have their surrounding quotes.
  const html = masked.join('');
  for (let at = 0; at < html.length; at++) {
    if (html.startsWith('<!--', at)) {
      const end = html.indexOf('-->', at + 4); at = end < 0 ? html.length : end + 2; continue;
    }
    if (html[at] !== '<') { continue; }
    let cursor = at + 1;
    const closing = html[cursor] === '/';
    if (closing) { cursor++; }
    const tagStart = cursor;
    while (/[\w:.-]/.test(html[cursor] ?? '') && cursor < html.length) { cursor++; }
    const tag = html.slice(tagStart, cursor);
    if (tag.length === 0) { continue; }
    const component = tag.startsWith('twig:') && !['twig:block', 'twig:component'].includes(tag);
    const name = tag.slice(5);
    const nameRange = { start: tagStart + 5, end: cursor };
    if (component && offset >= nameRange.start && offset <= nameRange.end) { return { name, range: nameRange, kind: 'name' }; }
    const attributes: { name: string; range: OffsetRange; hasValue: boolean }[] = [];
    let selected: ComponentReference | undefined;
    while (cursor < html.length && html[cursor] !== '>' && html[cursor] !== '<') {
      const spaceStart = cursor;
      while (/\s/.test(html[cursor] ?? '') && cursor < html.length) { cursor++; }
      if (component && !closing && offset > spaceStart && offset <= cursor) {
        selected = { name, range: { start: offset, end: offset }, kind: 'prop', prop: '', hasValue: false };
      }
      if (['>', '/', '<', undefined].includes(html[cursor])) { if (html[cursor] === '/') { cursor++; } else { break; } continue; }
      if (html[cursor] === ':') {
        cursor++;
        if (cursor >= html.length || html[cursor] === '>' || html[cursor] === '<') { break; }
      }
      const start = cursor;
      while (/[\w:.-]/.test(html[cursor] ?? '') && cursor < html.length) { cursor++; }
      if (cursor === start) {
        if (cursor >= html.length || html[cursor] === '>' || html[cursor] === '<') { break; }
        cursor++;
        continue;
      }
      const prop = html.slice(start, cursor);
      const range = { start, end: cursor };
      while (/\s/.test(html[cursor] ?? '') && cursor < html.length) { cursor++; }
      const hasValue = html[cursor] === '=';
      attributes.push({ name: prop, range, hasValue });
      if (component && !closing && offset >= start && offset <= range.end) {
        selected = { name, range, kind: 'prop', prop, hasValue };
      }
      if (!hasValue) { continue; }
      cursor++;
      while (/\s/.test(html[cursor] ?? '') && cursor < html.length) { cursor++; }
      const quote = html[cursor];
      if (quote === '"' || quote === "'") {
        cursor++;
        while (cursor < html.length && html[cursor] !== quote) { cursor++; }
        if (cursor < html.length) { cursor++; }
      } else {
        while (cursor < html.length && !/[\s>]/.test(html[cursor]!)) { cursor++; }
      }
    }
    if (selected) {
      return { ...selected, usedProps: attributes.filter((attr) => attr.range.start !== selected.range.start).map((attr) => attr.name) };
    }
    at = html[cursor] === '<' ? cursor - 1 : cursor;
    const lowerTag = tag.toLowerCase();
    if (!closing && (lowerTag === 'script' || lowerTag === 'style')) {
      const pattern = lowerTag === 'script' ? /<\/script\b/gi : /<\/style\b/gi;
      pattern.lastIndex = Math.max(0, at);
      const endMatch = pattern.exec(html);
      at = endMatch === null ? html.length : endMatch.index - 1;
    }
  }
  return undefined;
}
