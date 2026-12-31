import type { OffsetRange } from '../php/templateReferences.js';
import { rememberLast } from '../util/rememberLast.js';
import { isTwigVariableName, literalTwigString, splitTwigTokens } from './contextSyntax.js';
import { tokenizeTwigExpression, type TwigExpressionToken } from './expressionLexer.js';
import { lexTwigRegions } from './twigLexer.js';

export type TwigSymbolKind = 'props' | 'types' | 'block' | 'macro' | 'variable' | 'embed' | 'component';

export interface TwigSymbol {
  readonly name: string;
  readonly detail?: string;
  readonly kind: TwigSymbolKind;
  readonly range: OffsetRange;
  readonly selectionRange: OffsetRange;
  readonly children: readonly TwigSymbol[];
}

interface MutableSymbol {
  readonly name: string;
  readonly detail?: string;
  readonly kind: TwigSymbolKind;
  readonly start: number;
  end: number;
  readonly selectionRange: OffsetRange;
  readonly children: MutableSymbol[];
  /** True for leaf/pre-populated declarations like `props` and `types` that should not absorb sibling symbols. */
  readonly sealed?: boolean;
}

interface OpenTwigFrame {
  readonly kind: 'block' | 'macro' | 'set' | 'embed' | 'component-tag';
  readonly symbol: MutableSymbol;
}

const MAX_BYTES = 512 * 1024;

/**
 * Extracts a hierarchical outline of a Twig template for Outline and Breadcrumbs:
 * `{% props %}`, `{% types %}`, `{% block %}`, `{% macro %}`, `{% set %}`,
 * `{% embed %}`, `{% component %}`, and `<twig:...>` elements.
 */
export const twigDocumentSymbols = rememberLast(parseSymbols);

function parseSymbols(source: string): readonly TwigSymbol[] {
  if (source.length === 0 || source.length > MAX_BYTES) { return []; }

  const flat: MutableSymbol[] = [];
  const twigStack: OpenTwigFrame[] = [];
  const masked: string[] = [];
  let verbatim = false;

  const closeTwig = (kind: OpenTwigFrame['kind'], end: number): void => {
    for (let i = twigStack.length - 1; i >= 0; i--) {
      if (twigStack[i]!.kind === kind) {
        const frame = twigStack.splice(i, 1)[0]!;
        frame.symbol.end = Math.max(frame.symbol.selectionRange.end, end);
        return;
      }
    }
  };

  for (const region of lexTwigRegions(source)) {
    const text = source.slice(region.start, region.end);
    if (region.kind === 'text') {
      masked.push(verbatim ? ' '.repeat(text.length) : text);
      continue;
    }
    masked.push(' '.repeat(text.length));
    if (region.kind !== 'statement') { continue; }
    const tokens = tokenizeTwigExpression(source, region.innerStart, region.innerEnd);
    const tag = tokens[0];
    if (tag?.kind !== 'name') { continue; }
    if (tag.value === 'verbatim') { verbatim = true; continue; }
    if (tag.value === 'endverbatim') { verbatim = false; continue; }
    if (verbatim) { continue; }

    switch (tag.value) {
      case 'props': {
        const children = parsePropsChildren(source, tokens.slice(1));
        const names = children.map((child) => child.name);
        flat.push({
          name: 'props',
          ...(names.length > 0 ? { detail: names.join(', ') } : {}),
          kind: 'props',
          start: region.start,
          end: region.end,
          selectionRange: { start: tag.start, end: tag.end },
          children,
          sealed: true,
        });
        break;
      }
      case 'types': {
        const children = parseTypesChildren(tokens.slice(1));
        const names = children.map((child) => child.name);
        flat.push({
          name: 'types',
          ...(names.length > 0 ? { detail: names.join(', ') } : {}),
          kind: 'types',
          start: region.start,
          end: region.end,
          selectionRange: { start: tag.start, end: tag.end },
          children,
          sealed: true,
        });
        break;
      }
      case 'block': {
        const name = tokens[1];
        if (name?.kind !== 'name' || name.value.length === 0) { break; }
        const symbol: MutableSymbol = {
          name: name.value,
          kind: 'block',
          start: region.start,
          end: region.end,
          selectionRange: { start: name.start, end: name.end },
          children: [],
        };
        flat.push(symbol);
        if (tokens.length === 2) {
          twigStack.push({ kind: 'block', symbol });
        }
        break;
      }
      case 'endblock': {
        closeTwig('block', region.end);
        break;
      }
      case 'macro': {
        const name = tokens[1];
        if (name?.kind !== 'name' || name.value.length === 0) { break; }
        const detail = formatMacroParams(source, tokens);
        const symbol: MutableSymbol = {
          name: name.value,
          ...(detail === undefined ? {} : { detail }),
          kind: 'macro',
          start: region.start,
          end: region.end,
          selectionRange: { start: name.start, end: name.end },
          children: [],
        };
        flat.push(symbol);
        twigStack.push({ kind: 'macro', symbol });
        break;
      }
      case 'endmacro': {
        closeTwig('macro', region.end);
        break;
      }
      case 'set': {
        const equals = tokens.findIndex((tok) => tok.value === '=');
        const filter = tokens.findIndex((tok) => tok.value === '|');
        const nameEnd = equals !== -1 ? equals : (filter !== -1 ? filter : tokens.length);
        const vars = tokens.slice(1, nameEnd).filter((tok) => tok.kind === 'name' && tok.value.length > 0);
        if (vars.length === 0) { break; }
        if (equals !== -1) {
          for (const variable of vars) {
            flat.push({
              name: variable.value,
              kind: 'variable',
              start: region.start,
              end: region.end,
              selectionRange: { start: variable.start, end: variable.end },
              children: [],
              sealed: true,
            });
          }
        } else {
          const primary = vars[0]!;
          const symbol: MutableSymbol = {
            name: primary.value,
            kind: 'variable',
            start: region.start,
            end: region.end,
            selectionRange: { start: primary.start, end: primary.end },
            children: [],
          };
          flat.push(symbol);
          twigStack.push({ kind: 'set', symbol });
        }
        break;
      }
      case 'endset': {
        closeTwig('set', region.end);
        break;
      }
      case 'embed': {
        const target = tokens[1];
        const literal = literalTwigString(target);
        const name = literal && literal.length > 0 ? literal : 'embed';
        const selectionRange = target !== undefined && literal !== undefined && literal.length > 0
          ? { start: target.start + 1, end: target.end - 1 }
          : { start: tag.start, end: tag.end };
        const symbol: MutableSymbol = {
          name,
          detail: 'embed',
          kind: 'embed',
          start: region.start,
          end: region.end,
          selectionRange,
          children: [],
        };
        flat.push(symbol);
        twigStack.push({ kind: 'embed', symbol });
        break;
      }
      case 'endembed': {
        closeTwig('embed', region.end);
        break;
      }
      case 'component': {
        const target = tokens[1];
        const literal = literalTwigString(target);
        const name = literal && literal.length > 0 ? literal : 'component';
        const selectionRange = target !== undefined && literal !== undefined && literal.length > 0
          ? { start: target.start + 1, end: target.end - 1 }
          : { start: tag.start, end: tag.end };
        const symbol: MutableSymbol = {
          name,
          detail: 'component',
          kind: 'component',
          start: region.start,
          end: region.end,
          selectionRange,
          children: [],
        };
        flat.push(symbol);
        twigStack.push({ kind: 'component-tag', symbol });
        break;
      }
      case 'endcomponent': {
        closeTwig('component-tag', region.end);
        break;
      }
      default:
        break;
    }
  }

  for (const frame of twigStack) {
    frame.symbol.end = Math.max(frame.symbol.selectionRange.end, source.length);
  }

  const html = masked.join('');
  if (html.includes('<twig:') || html.includes('</twig:')) {
    scanHtmlComponentSymbols(html, source, flat);
  }

  // Build clean containment hierarchy across both Twig statements and HTML `<twig:...>` tags.
  flat.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const roots: MutableSymbol[] = [];
  const containers: MutableSymbol[] = [];
  for (const symbol of flat) {
    while (containers.length > 0) {
      const top = containers[containers.length - 1]!;
      if (symbol.start >= top.start && symbol.end <= top.end) { break; }
      containers.pop();
    }
    const parent = containers.at(-1);
    if (parent !== undefined) {
      parent.children.push(symbol);
    } else {
      roots.push(symbol);
    }
    if (!symbol.sealed) {
      containers.push(symbol);
    }
  }

  return roots.map(freezeSymbol);
}

function scanHtmlComponentSymbols(html: string, source: string, into: MutableSymbol[]): void {
  const htmlStack: { readonly tag: string; readonly symbol: MutableSymbol }[] = [];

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
    while (cursor < html.length && /[\w:.-]/.test(html[cursor] ?? '')) { cursor++; }
    const tag = html.slice(tagStart, cursor);
    if (tag.length === 0) { continue; }

    const isBlockSlot = tag === 'twig:block';
    const isComponent = tag.startsWith('twig:') && tag.length > 5 && !isBlockSlot && tag !== 'twig:component';
    let selfClosing = false;
    let slotName: { value: string; range: OffsetRange } | undefined;

    while (cursor < html.length && html[cursor] !== '>' && html[cursor] !== '<') {
      while (cursor < html.length && /\s/.test(html[cursor] ?? '')) { cursor++; }
      if (html[cursor] === '/' && html[cursor + 1] === '>') {
        selfClosing = true;
        cursor += 2;
        break;
      }
      if (html[cursor] === '>' || html[cursor] === '<' || cursor >= html.length) { break; }
      if (html[cursor] === ':') { cursor++; }
      const attrStart = cursor;
      while (cursor < html.length && /[\w:.-]/.test(html[cursor] ?? '')) { cursor++; }
      if (cursor === attrStart) { cursor++; continue; }
      const attrName = html.slice(attrStart, cursor);
      while (cursor < html.length && /\s/.test(html[cursor] ?? '')) { cursor++; }
      if (html[cursor] === '=') {
        cursor++;
        while (cursor < html.length && /\s/.test(html[cursor] ?? '')) { cursor++; }
        const quote = html[cursor];
        if (quote === '"' || quote === "'") {
          const valStart = cursor + 1;
          cursor++;
          while (cursor < html.length && html[cursor] !== quote) { cursor++; }
          const valEnd = cursor;
          if (isBlockSlot && !closing && attrName === 'name') {
            const raw = source.slice(valStart, valEnd);
            const trimmed = raw.trim();
            if (trimmed.length > 0 && !trimmed.includes('{')) {
              const lead = raw.indexOf(trimmed);
              slotName = { value: trimmed, range: { start: valStart + lead, end: valStart + lead + trimmed.length } };
            }
          }
          if (cursor < html.length) { cursor++; }
        } else {
          const valStart = cursor;
          while (cursor < html.length && !/[\s/>]/.test(html[cursor]!)) { cursor++; }
          if (isBlockSlot && !closing && attrName === 'name' && cursor > valStart) {
            const raw = source.slice(valStart, cursor);
            if (!raw.includes('{')) {
              slotName = { value: raw, range: { start: valStart, end: cursor } };
            }
          }
        }
      }
    }
    const tagEnd = !selfClosing && html[cursor] === '>' ? cursor + 1 : cursor;

    if (isComponent || isBlockSlot) {
      if (closing) {
        for (let i = htmlStack.length - 1; i >= 0; i--) {
          if (htmlStack[i]!.tag === tag) {
            const entry = htmlStack.splice(i, 1)[0]!;
            entry.symbol.end = Math.max(entry.symbol.selectionRange.end, tagEnd);
            break;
          }
        }
      } else if (isBlockSlot) {
        const name = slotName?.value ?? 'block';
        const selectionRange = slotName?.range ?? { start: tagStart, end: tagStart + tag.length };
        const symbol: MutableSymbol = {
          name,
          detail: 'slot',
          kind: 'block',
          start: at,
          end: tagEnd,
          selectionRange,
          children: [],
          ...(selfClosing ? { sealed: true } : {}),
        };
        into.push(symbol);
        if (!selfClosing) { htmlStack.push({ tag, symbol }); }
      } else {
        const componentName = tag.slice(5);
        const symbol: MutableSymbol = {
          name: `<twig:${componentName}>`,
          kind: 'component',
          start: at,
          end: tagEnd,
          selectionRange: { start: tagStart + 5, end: tagStart + tag.length },
          children: [],
          ...(selfClosing ? { sealed: true } : {}),
        };
        into.push(symbol);
        if (!selfClosing) { htmlStack.push({ tag, symbol }); }
      }
    }

    at = html[cursor] === '<' ? cursor - 1 : Math.max(at, tagEnd - 1);
    const lowerTag = tag.toLowerCase();
    if (!closing && !selfClosing && (lowerTag === 'script' || lowerTag === 'style')) {
      const pattern = lowerTag === 'script' ? /<\/script\b/gi : /<\/style\b/gi;
      pattern.lastIndex = Math.max(0, at);
      const endMatch = pattern.exec(html);
      at = endMatch === null ? html.length : endMatch.index - 1;
    }
  }

  for (const open of htmlStack) {
    open.symbol.end = Math.max(open.symbol.selectionRange.end, source.length);
  }
}

function parsePropsChildren(source: string, tokens: readonly TwigExpressionToken[]): MutableSymbol[] {
  const children: MutableSymbol[] = [];
  for (const entry of splitTwigTokens(tokens, ',')) {
    const first = entry[0];
    if (first?.kind !== 'name' || !isTwigVariableName(first.value)) { continue; }
    if (entry.length === 1) {
      children.push({
        name: first.value,
        detail: 'required',
        kind: 'variable',
        start: first.start,
        end: first.end,
        selectionRange: { start: first.start, end: first.end },
        children: [],
        sealed: true,
      });
    } else if (entry[1]?.value === '=') {
      const end = entry[entry.length - 1]!.end;
      const defaultRaw = entry[2] !== undefined ? source.slice(entry[2].start, end).replace(/\s+/g, ' ').trim() : '';
      const detail = defaultRaw.length === 0 ? undefined
        : defaultRaw.length <= 32 ? `= ${defaultRaw}` : `= ${defaultRaw.slice(0, 31)}…`;
      children.push({
        name: first.value,
        ...(detail === undefined ? {} : { detail }),
        kind: 'variable',
        start: first.start,
        end,
        selectionRange: { start: first.start, end: first.end },
        children: [],
        sealed: true,
      });
    }
  }
  return children;
}

function parseTypesChildren(tokens: readonly TwigExpressionToken[]): MutableSymbol[] {
  if (tokens[0]?.value !== '{') { return []; }
  const close = tokens.at(-1)?.value === '}' ? tokens.length - 1 : tokens.length;
  const children: MutableSymbol[] = [];
  for (const entry of splitTwigTokens(tokens.slice(1, close), ',')) {
    const first = entry[0];
    if (first === undefined) { continue; }
    const name = first.kind === 'name' ? first.value : literalTwigString(first);
    if (name === undefined || !isTwigVariableName(name)) { continue; }
    const colon = entry[1]?.value === '?' ? 2 : 1;
    if (entry[colon]?.value !== ':') { continue; }
    const typeToken = entry[colon + 1];
    const declaredType = literalTwigString(typeToken);
    const selectionRange = first.kind === 'string'
      ? { start: first.start + 1, end: first.end - 1 }
      : { start: first.start, end: first.end };
    const end = entry[entry.length - 1]!.end;
    children.push({
      name,
      ...(declaredType === undefined ? {} : { detail: declaredType }),
      kind: 'variable',
      start: first.start,
      end: Math.max(selectionRange.end, end),
      selectionRange,
      children: [],
      sealed: true,
    });
  }
  return children;
}

function formatMacroParams(source: string, tokens: readonly TwigExpressionToken[]): string | undefined {
  const open = tokens[2];
  if (open?.value !== '(') { return undefined; }
  const close = tokens.at(-1)?.value === ')' ? tokens.at(-1)! : undefined;
  if (close === undefined || close.start < open.start) { return undefined; }
  const raw = source.slice(open.start, close.end).replace(/\s+/g, ' ').trim();
  return raw.length <= 60 ? raw : `${raw.slice(0, 59)}…)`;
}

function freezeSymbol(symbol: MutableSymbol): TwigSymbol {
  const start = Math.min(symbol.start, symbol.selectionRange.start);
  const end = Math.max(symbol.end, symbol.selectionRange.end);
  return {
    name: symbol.name,
    ...(symbol.detail === undefined ? {} : { detail: symbol.detail }),
    kind: symbol.kind,
    range: { start, end },
    selectionRange: symbol.selectionRange,
    children: symbol.children.map(freezeSymbol),
  };
}
