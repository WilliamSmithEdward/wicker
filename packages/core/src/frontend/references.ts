import { DEFAULT_EVENTS, parseActionDescriptor } from './actionDescriptor.js';
import { significantTokens } from '../php/lexer.js';
import type { OffsetRange } from '../php/templateReferences.js';
import { tokenizeTwigExpression } from '../twig/expressionLexer.js';
import { literalTwigString, splitTwigTokens } from '../twig/contextSyntax.js';
import { lexTwigRegions } from '../twig/twigLexer.js';
import { javascriptTokens, stringRange } from './javascript.js';
import type { TwigExpressionToken } from '../twig/expressionLexer.js';

export interface FrontendReference {
  readonly kind: 'controller' | 'action' | 'target' | 'value' | 'outlet' | 'class' | 'route' | 'url'
  /** A logical asset path from `asset()`, or an importmap entrypoint from `importmap()`. */
  | 'asset' | 'entrypoint'
  /** The halves of an action descriptor that are not the controller or method. */
  | 'event' | 'keyFilter' | 'eventTarget' | 'actionOption'
  /** `data-<controller>-<name>-param`, read in a handler as `event.params.<name>`. */
  | 'actionParam'
  /** A key in the parameter hash of `path()` or `url()`. */
  | 'routeParameter';
  readonly name: string;
  readonly range: OffsetRange;
  readonly controller?: string;
  /** For a route parameter, the route whose placeholder the key fills. */
  readonly route?: string;
  readonly selector?: { readonly name: string; readonly range: OffsetRange };
  /**
   * For an action, the event named in the same descriptor.
   *
   * Carried here because an explanation of the binding needs both halves at
   * once, and the two are separate references by the time anything reads them.
   * Absent when the descriptor relies on the element's default event.
   */
  readonly event?: string;
  /**
   * The event Stimulus attaches when the descriptor names none.
   *
   * Known only where the element is: a `data-action` attribute is written on a
   * tag, while `stimulus_action()` is a call whose element nothing here can
   * see. Kept apart from `event` so that an explanation can say the event was
   * implied rather than written.
   */
  readonly defaultEvent?: string;
}
export interface StimulusEndpointBinding {
  readonly controller: string;
  readonly value: string;
  readonly endpoint: FrontendReference;
}
export interface FrontendScan {
  readonly references: readonly FrontendReference[];
  readonly requests: readonly FrontendReference[];
  readonly bindings: readonly StimulusEndpointBinding[];
  readonly scripts: readonly OffsetRange[];
  readonly routeCalls: readonly RouteCall[];
}
/** A `path()` or `url()` call with a literal route name, and what it passes. */
export interface RouteCall {
  readonly name: string;
  readonly nameRange: OffsetRange;
  /** Between the braces of a literal parameter hash, where a key can be completed. */
  readonly arguments?: OffsetRange;
  /** The keys the hash names; absent when the argument is not a literal hash, so nothing is known. */
  readonly keys?: readonly string[];
  /** Character offset right after the route name argument (after its closing quote), for inserting a parameter map. */
  readonly firstArgEnd?: number;
  /** True when the route name argument was passed as a named parameter (`name: '...'` / `route: '...'`). */
  readonly firstArgNamed?: boolean;
}
const kebab = (name: string): string => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
export const stimulusHtmlName = kebab;

/**
 * Normalizes a Stimulus controller name the same way Symfony's StimulusBundle
 * does: `/` becomes `--`, `_` becomes `-`, and a leading `@` is removed.
 */
export function normalizeStimulusControllerName(name: string): string {
  return name.replaceAll('/', '--').replaceAll('_', '-').replace(/^@/, '');
}

function normalizeStimulusEventName(event: string): string {
  const colon = event.indexOf(':');
  return colon <= 0 ? event : `${normalizeStimulusControllerName(event.slice(0, colon))}${event.slice(colon)}`;
}

const FETCH_LITERAL_CALL = /\bfetch\s*\(\s*['"`]/;
const JS_STIMULUS_SUFFIX = /-(?:target|class|outlet)(?=\s*=\s*\\?['"]|['"])/gi;
const PHP_STIMULUS_ATTR = /['"]data-(?:controller|action|[a-z0-9-]+-(?:target|value|class|outlet|param))['"]/i;
const TWIG_HELPERS = new Set(['path', 'url', 'asset', 'importmap', 'stimulus_controller', 'stimulus_action', 'stimulus_target']);

/** Precomputes matching `)` indices for `(` tokens in O(N). */
function twigParenMatches(tokens: readonly TwigExpressionToken[]): Int32Array {
  const matches = new Int32Array(tokens.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const val = tokens[i]!.value;
    if (val === '(') { stack.push(i); }
    else if (val === ')' && stack.length > 0) { matches[stack.pop()!] = i; }
  }
  return matches;
}

/** Finds route references strictly or inclusively inside `[start, end]` in O(log N). */
function findRoutesInRange(
  sortedRoutes: readonly FrontendReference[],
  start: number,
  end: number,
  strict: boolean,
): FrontendReference[] {
  let lo = 0;
  let hi = sortedRoutes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = sortedRoutes[mid]!;
    if (strict ? candidate.range.start <= start : candidate.range.start < start) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const found: FrontendReference[] = [];
  for (let i = lo; i < sortedRoutes.length; i++) {
    const candidate = sortedRoutes[i]!;
    if (strict ? candidate.range.start >= end : candidate.range.start > end) { break; }
    if (strict ? candidate.range.end < end : candidate.range.end <= end) {
      found.push(candidate);
    }
  }
  return found;
}

/** Parses the actual Twig helpers and literal HTML attributes. Comments,
 * verbatim blocks and JS strings that resemble markup are never HTML. */
export function scanFrontend(source: string, twig: boolean): FrontendScan {
  if (!twig) {
    const requests = fetchReferences(source, 0, source.length);
    const references: FrontendReference[] = [...requests];
    scanJsStimulusBindings(source, references);
    return { references, requests, bindings: [], scripts: [{ start: 0, end: source.length }], routeCalls: [] };
  }
  const references: FrontendReference[] = [], requests: FrontendReference[] = [], bindings: StimulusEndpointBinding[] = [], scripts: OffsetRange[] = [];
  const routeCalls: RouteCall[] = [];
  const routeReferences: FrontendReference[] = [];
  // The string form keeps TypeScript tooling from reading <!-- as a legacy
  // JavaScript comment opener inside a regex literal.
  const htmlComment = new RegExp('<!--[\\s\\S]*?(?:-->|$)', 'g');
  const comments: OffsetRange[] = [...source.matchAll(htmlComment)].map((match) => ({ start: match.index, end: match.index + match[0].length }));
  let commentCursor = 0;
  const blanked: OffsetRange[] = [];
  let verbatim = false;
  for (const region of lexTwigRegions(source)) {
    const body = source.slice(region.innerStart, region.innerEnd).trim();
    while (commentCursor < comments.length && comments[commentCursor]!.end < region.end) {
      commentCursor++;
    }
    const inComment = commentCursor < comments.length &&
      region.start >= comments[commentCursor]!.start &&
      region.end <= comments[commentCursor]!.end;
    if (!verbatim && !inComment &&
      (region.kind === 'expression' || region.kind === 'statement')) {
      const tokens = tokenizeTwigExpression(source, region.innerStart, region.innerEnd);
      scanTwigHelperCalls(tokens, source, references, routeReferences, routeCalls, bindings);
      // Twig hashes carrying Stimulus data-* attributes, e.g. `attributes.defaults({ 'data-dialog-target': 'trigger' })`.
      scanTwigDataAttributes(tokens, source, references, routeReferences, bindings);
    }
    if (region.kind !== 'text' || verbatim) { blanked.push({ start: region.start, end: region.end }); }
    if (region.kind === 'statement' && /^verbatim\b/.test(body)) { verbatim = true; }
    else if (region.kind === 'statement' && /^endverbatim\b/.test(body)) { verbatim = false; }
  }
  const html = blankTwigRegions(source, blanked, htmlComment);
  scanHtmlTags(html, source, references, routeReferences, bindings, scripts, requests);
  return { references, requests, bindings, scripts, routeCalls };
}

function scanTwigHelperCalls(
  tokens: readonly TwigExpressionToken[],
  source: string,
  references: FrontendReference[],
  routeReferences: FrontendReference[],
  routeCalls: RouteCall[],
  bindings: StimulusEndpointBinding[],
): void {
  const parens = twigParenMatches(tokens);
  const inside = (token: TwigExpressionToken): OffsetRange =>
    ({ start: token.start + 1, end: token.end - (source[token.end - 1] === source[token.start] ? 1 : 0) });
  for (let i = 0; i < tokens.length; i++) {
    const helper = tokens[i]!.value;
    if (!TWIG_HELPERS.has(helper) ||
      tokens[i + 1]?.value !== '(' || ['.', '?.'].includes(tokens[i - 1]?.value ?? '')) { continue; }
    const matched = parens[i + 1] ?? -1;
    const end = matched === -1 ? tokens.length : matched;
    // Skip calls whose first token cannot begin a literal string, array,
    // or named argument, avoiding O(N^2) tail slicing on nested/unclosed calls.
    const head = tokens[i + 2];
    const headIsNamed = head?.kind === 'name' && [':', '='].includes(tokens[i + 3]?.value ?? '');
    if (head === undefined || (head.kind !== 'string' && head.value !== '[' && !headIsNamed)) {
      continue;
    }
    const args = helperArguments(splitTwigTokens(tokens.slice(i + 2, end), ','), helper);
    const first = args[0]?.[0];
    // importmap() takes one entrypoint or a list of them, and a page that
    // adds its own to the layout's writes the list. Each literal in it is
    // an entrypoint; an element that is computed names nothing here.
    if (helper === 'importmap' && first?.value === '[' && args[0]?.at(-1)?.value === ']') {
      for (const element of splitTwigTokens(args[0].slice(1, -1), ',')) {
        const only = element.length === 1 ? element[0] : undefined;
        const entry = literalTwigString(only);
        if (only !== undefined && entry !== undefined) { references.push({ kind: 'entrypoint', name: entry, range: inside(only) }); }
      }
      i = end;
      continue;
    }
    const name = literalTwigString(first);
    if (first === undefined || name === undefined || args[0]?.length !== 1) { continue; }
    const firstRange = inside(first);
    const helperKind = helper === 'path' || helper === 'url' ? 'route'
      : helper === 'asset' ? 'asset' : helper === 'importmap' ? 'entrypoint' : 'controller';
    const resolvedName = helperKind === 'controller' ? normalizeStimulusControllerName(name) : name;
    const ref: FrontendReference = { kind: helperKind, name: resolvedName, range: firstRange };
    references.push(ref);
    if (helperKind === 'route') {
      routeReferences.push(ref);
      routeCalls.push(routeCall(name, firstRange, args[1], references, first.end, headIsNamed));
      i = end;
      continue;
    }
    if (helper === 'asset' || helper === 'importmap') { i = end; continue; }
    recordStimulusHelperArguments(helper, resolvedName, args, source, references, bindings);
  }
}

function recordStimulusHelperArguments(
  helper: string,
  resolvedName: string,
  args: readonly (readonly TwigExpressionToken[])[],
  source: string,
  references: FrontendReference[],
  bindings: StimulusEndpointBinding[],
): void {
  const second = args[1]?.[0];
  const secondName = literalTwigString(second);
  if (second && secondName !== undefined && args[1]?.length === 1 && ['stimulus_action', 'stimulus_target'].includes(helper)) {
    const rawEvent = helper === 'stimulus_action' ? literalTwigString(args[2]?.[0]) : undefined;
    const eventName = rawEvent === undefined ? undefined : normalizeStimulusEventName(rawEvent);
    addWords(references, source, second.start + 1, second.end - 1,
      helper === 'stimulus_action' ? 'action' : 'target', resolvedName, eventName);
  }
  const actionParams = args[3];
  if (helper === 'stimulus_action' && actionParams?.[0]?.value === '{') {
    for (const entry of splitTwigTokens(actionParams.slice(1, actionParams.at(-1)?.value === '}' ? -1 : undefined), ',')) {
      const key = entry[0];
      const paramName = key?.kind === 'name' ? key.value : literalTwigString(key);
      if (!key || paramName === undefined || entry[1]?.value !== ':') { continue; }
      references.push({
        kind: 'actionParam',
        name: `${resolvedName}-${stimulusHtmlName(paramName).replaceAll('_', '-')}`,
        range: key.kind === 'string' ? { start: key.start + 1, end: key.end - 1 } : { start: key.start, end: key.end },
      });
    }
  }
  if (helper === 'stimulus_controller' && second?.value === '{') {
    for (const entry of splitTwigTokens(args[1]!.slice(1, args[1]!.at(-1)?.value === '}' ? -1 : undefined), ',')) {
      const key = entry[0];
      const value = key?.kind === 'name' ? key.value : literalTwigString(key);
      if (!key || value === undefined || entry[1]?.value !== ':') { continue; }
      references.push({ kind: 'value', controller: resolvedName, name: value,
        range: key.kind === 'string' ? { start: key.start + 1, end: key.end - 1 } : { start: key.start, end: key.end } });
      const routeName = literalTwigString(entry[4]);
      if (['path', 'url'].includes(entry[2]?.value ?? '') && entry[3]?.value === '(' && routeName !== undefined &&
        [')', ','].includes(entry[5]?.value ?? '')) {
        bindings.push({ controller: resolvedName, value, endpoint: { kind: 'route', name: routeName,
          range: { start: entry[4]!.start + 1, end: entry[4]!.end - 1 } } });
      }
    }
  }
  const classMap = args[2];
  if (helper === 'stimulus_controller' && classMap?.[0]?.value === '{') {
    for (const entry of splitTwigTokens(classMap.slice(1, classMap.at(-1)?.value === '}' ? -1 : undefined), ',')) {
      const key = entry[0];
      const logical = key?.kind === 'name' ? key.value : literalTwigString(key);
      if (!key || logical === undefined || entry[1]?.value !== ':') { continue; }
      references.push({ kind: 'class', controller: resolvedName, name: logical,
        range: key.kind === 'string' ? { start: key.start + 1, end: key.end - 1 } : { start: key.start, end: key.end } });
    }
  }
  const outletMap = args[3];
  if (helper === 'stimulus_controller' && outletMap?.[0]?.value === '{') {
    for (const entry of splitTwigTokens(outletMap.slice(1, outletMap.at(-1)?.value === '}' ? -1 : undefined), ',')) {
      const key = entry[0], selector = entry[2];
      const outlet = key?.kind === 'name' ? key.value : literalTwigString(key);
      if (!key || outlet === undefined || entry[1]?.value !== ':') { continue; }
      const selectorName = entry.length === 3 ? literalTwigString(selector) : undefined;
      references.push({ kind: 'outlet', name: normalizeStimulusControllerName(outlet), controller: resolvedName,
        range: key.kind === 'string' ? { start: key.start + 1, end: key.end - 1 } : { start: key.start, end: key.end },
        ...(selector && selectorName !== undefined ? { selector: { name: selectorName, range: { start: selector.start + 1, end: selector.end - 1 } } } : {}) });
    }
  }
}

/**
 * Replaces Twig regions and HTML comments with spaces so remaining HTML keeps
 * exact character offsets relative to `source`.
 */
function blankTwigRegions(source: string, blanked: readonly OffsetRange[], htmlComment: RegExp): string {
  const pieces: string[] = [];
  let mask = 0;
  for (const region of blanked) {
    if (region.end <= mask) { continue; }
    const start = Math.max(mask, region.start);
    pieces.push(source.slice(mask, start), ' '.repeat(region.end - start));
    mask = region.end;
  }
  pieces.push(source.slice(mask));
  return pieces.join('').replace(htmlComment, (comment) => ' '.repeat(comment.length));
}

function scanHtmlTags(
  html: string,
  source: string,
  references: FrontendReference[],
  routeReferences: readonly FrontendReference[],
  bindings: StimulusEndpointBinding[],
  scripts: OffsetRange[],
  requests: FrontendReference[],
): void {
  const tag = /<([a-z][\w:-]*)\b/gi;
  let match: RegExpExecArray | null;
  while ((match = tag.exec(html))) {
    let end = tag.lastIndex, quote = '';
    for (; end < html.length; end++) {
      const char = html[end]!;
      if (quote) { if (char === quote) { quote = ''; } }
      else if (char === '"' || char === "'") { quote = char; }
      else if (char === '>') { break; }
    }
    const rawTag = match[1]!.toLowerCase();
    // Linear attribute scan avoids O(N^2) regex backtracking on long unquoted
    // HTML5 values such as `<img src=data:image/png;base64,...>`.
    let cursor = tag.lastIndex;
    while (cursor < end) {
      while (cursor < end && /\s/.test(html[cursor]!)) { cursor++; }
      if (cursor >= end) { break; }
      const attrStart = cursor;
      while (cursor < end && !/[\s=<>]/.test(html[cursor]!)) { cursor++; }
      const attrEnd = cursor;
      if (attrEnd === attrStart) { cursor++; continue; }
      while (cursor < end && /\s/.test(html[cursor]!)) { cursor++; }
      if (cursor >= end || html[cursor] !== '=') { continue; }
      cursor++;
      while (cursor < end && /\s/.test(html[cursor]!)) { cursor++; }
      if (cursor >= end) { break; }
      const attrQuote = html[cursor]!;
      if (attrQuote === '"' || attrQuote === "'") {
        const start = cursor + 1;
        const close = html.indexOf(attrQuote, start);
        const stop = close === -1 || close > end ? end : close;
        recordDataAttribute(html.slice(attrStart, attrEnd), attrStart, start, stop, html, source, rawTag, references, routeReferences, bindings);
        cursor = stop < end ? stop + 1 : end;
      } else {
        while (cursor < end && !/[\s>]/.test(html[cursor]!)) { cursor++; }
      }
    }
    if (end >= html.length) {
      break;
    }
    tag.lastIndex = end + 1;
    if (rawTag === 'script' || rawTag === 'style') {
      const closing = rawTag === 'script' ? /<\/script\s*>/gi : /<\/style\s*>/gi;
      closing.lastIndex = tag.lastIndex;
      const finish = closing.exec(html);
      const stop = finish?.index ?? html.length;
      if (rawTag === 'script') {
        scripts.push({ start: tag.lastIndex, end: stop });
        const calls = fetchReferences(source, tag.lastIndex, stop, routeReferences);
        for (const call of calls) {
          requests.push(call);
          if (call.kind === 'url') {
            references.push(call);
          }
        }
      }
      tag.lastIndex = finish ? closing.lastIndex : html.length;
    }
  }
}

/** Named arguments are reordered to the public helper signature. Filters have
 * the same explicit arguments: Twig supplies their implicit attributes object. */
/**
 * What a route call passes, when that can be read.
 *
 * Only a literal hash says which keys it has: a variable, or a hash with a
 * filter applied, could hold anything, and a call with no second argument
 * passes nothing. An unclosed hash is still being typed and counts to its end.
 */
function routeCall(name: string, nameRange: OffsetRange, argument: readonly TwigExpressionToken[] | undefined,
  references: FrontendReference[], firstArgEnd?: number, firstArgNamed?: boolean): RouteCall {
  const extra = {
    ...(firstArgEnd === undefined ? {} : { firstArgEnd }),
    ...(firstArgNamed ? { firstArgNamed: true } : {}),
  };
  const open = argument?.[0];
  if (argument === undefined || open === undefined) { return { name, nameRange, keys: [], ...extra }; }
  if (open.value !== '{') { return { name, nameRange, ...extra }; }
  let depth = 0, close: number | undefined;
  for (let index = 0; index < argument.length; index++) {
    const value = argument[index]!.value;
    if (value === '{' || value === '[' || value === '(') { depth++; }
    else if ((value === '}' || value === ']' || value === ')') && --depth === 0) { close = index; break; }
  }
  if (close !== undefined && close !== argument.length - 1) { return { name, nameRange, ...extra }; }
  const keys: string[] = [];
  for (const entry of splitTwigTokens(argument.slice(1, close), ',')) {
    const key = entry[0];
    const value = key?.kind === 'name' ? key.value : literalTwigString(key);
    if (!key || value === undefined || entry[1]?.value !== ':') { continue; }
    keys.push(value);
    references.push({ kind: 'routeParameter', name: value, route: name,
      range: key.kind === 'string' ? { start: key.start + 1, end: key.end - 1 } : { start: key.start, end: key.end } });
  }
  const last = argument[close ?? argument.length - 1]!;
  return { name, nameRange, keys, arguments: { start: open.end, end: close === undefined ? last.end : last.start }, ...extra };
}

function helperArguments(args: readonly (readonly TwigExpressionToken[])[], helper: string): readonly (readonly TwigExpressionToken[])[] {
  const names = helper === 'stimulus_controller' ? ['controllerName', 'controllerValues', 'controllerClasses', 'controllerOutlets']
    : helper === 'stimulus_action' ? ['controllerName', 'actionName', 'eventName', 'parameters']
      : helper === 'stimulus_target' ? ['controllerName', 'targetNames'] : ['name', 'parameters', 'relative'];
  const result: (readonly TwigExpressionToken[])[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg[0]?.kind === 'name' && [':', '='].includes(arg[1]?.value ?? '')) {
      const index = names.indexOf(arg[0].value);
      if (index >= 0) { result[index] = arg.slice(2); }
    } else { result[i] = arg; }
  }
  return result;
}

function recordDataAttribute(
  attrName: string,
  attrStart: number,
  start: number,
  stop: number,
  html: string,
  source: string,
  tagName: string | undefined,
  references: FrontendReference[],
  routeReferences: readonly FrontendReference[],
  bindings: StimulusEndpointBinding[],
): void {
  if (attrName === 'data-controller') {
    addWords(references, html, start, stop, 'controller', undefined, undefined, source);
    return;
  }
  if (attrName === 'data-action') {
    recordDataActionAttribute(start, stop, html, source, tagName, references);
    return;
  }
  if (attrName.startsWith('data-') && attrName.endsWith('-target') && attrName.length > 12) {
    const controller = attrName.slice(5, -7);
    references.push({ kind: 'controller', name: controller, range: { start: attrStart + 5, end: attrStart + attrName.length - 7 } });
    addWords(references, html, start, stop, 'target', controller, undefined, source);
    return;
  }
  if (attrName.startsWith('data-') && attrName.endsWith('-outlet') && attrName.length > 12) {
    const raw = source.slice(start, stop);
    references.push({ kind: 'outlet', name: attrName.slice(5, -7),
      range: { start: attrStart + 5, end: attrStart + attrName.length - 7 },
      ...(start <= stop && !/[{}]/.test(raw) ? { selector: { name: raw, range: { start, end: stop } } } : {}) });
    return;
  }
  if (attrName.startsWith('data-') && attrName.endsWith('-param') && attrName.length > 11) {
    // No declaration exists for these. Stimulus collects them onto
    // event.params, so the name is invented in the template and read in
    // the handler, with nothing connecting the two.
    const combined = attrName.slice(5, -6);
    references.push({ kind: 'actionParam', name: combined, range: { start: attrStart + 5, end: attrStart + attrName.length - 6 } });
    return;
  }
  if (attrName.startsWith('data-') && attrName.endsWith('-class') && attrName.length > 11) {
    // Same shape as a value attribute: the controller name may itself
    // contain dashes, so the combined name is kept and the longest
    // registered prefix is resolved later.
    const combined = attrName.slice(5, -6);
    references.push({ kind: 'class', name: combined, range: { start: attrStart + 5, end: attrStart + attrName.length - 6 } });
    return;
  }
  if (attrName.startsWith('data-') && attrName.endsWith('-value') && attrName.length > 11) {
    // Controller names themselves contain dashes. Resolve the longest registered
    // prefix later; keep this attribute's combined name until then.
    const combined = attrName.slice(5, -6);
    references.push({ kind: 'value', name: combined, range: { start: attrStart + 5, end: attrStart + attrName.length - 6 } });
    if (start <= stop) {
      const route = findRoutesInRange(routeReferences, start, stop, false)[0];
      const raw = source.slice(start, stop);
      if (route || /^\/(?!\/)[^{}\s]*$/.test(raw)) {
        bindings.push({ controller: '', value: combined, endpoint: route ?? { kind: 'url', name: raw, range: { start, end: stop } } });
      }
    }
  }
}

function recordDataActionAttribute(
  start: number,
  stop: number,
  html: string,
  source: string,
  tagName: string | undefined,
  references: FrontendReference[],
): void {
  const rawAttr = source.slice(start, stop);
  const hasTwig = rawAttr.includes('{');
  const pattern = hasTwig ? /\S+/g : /\S+|^$/g;
  for (const word of html.slice(start, stop).matchAll(pattern)) {
    const text = word[0];
    if (text.includes('{')) { continue; }
    const offset = start + word.index;
    // Skip fragments glued to a blanked Twig expression such as `{{ ctrl }}#act`.
    if (hasTwig && offset > start && source[offset - 1] === '}') { continue; }
    const touchesTrailingTwig = hasTwig && offset + text.length < stop && source[offset + text.length] === '{';
    const from = text.includes('->') ? text.indexOf('->') + 2 : 0;
    const hash = text.indexOf('#', from);
    const controller = text.slice(from, hash < 0 ? undefined : hash);
    if (hasTwig && controller.length === 0) { continue; }
    // The halves that are not the controller or method. Pushed first so
    // the method stays last, which is where an empty name marks the
    // editing position. None of these ranges overlap.
    const descriptor = parseActionDescriptor(text, offset);
    if (descriptor.event) { references.push({ kind: 'event', ...descriptor.event }); }
    if (descriptor.keyFilter) { references.push({ kind: 'keyFilter', ...descriptor.keyFilter }); }
    if (descriptor.eventTarget) { references.push({ kind: 'eventTarget', ...descriptor.eventTarget }); }
    for (const option of descriptor.options) { references.push({ kind: 'actionOption', ...option }); }

    if (!(touchesTrailingTwig && hash < 0)) {
      references.push({ kind: 'controller', name: controller, range: { start: offset + from, end: offset + (hash < 0 ? text.length : hash) } });
    }
    if (hash >= 0 && !touchesTrailingTwig) {
      const action = text.slice(hash + 1).split(':')[0]!;
      const implied = tagName !== undefined && Object.hasOwn(DEFAULT_EVENTS, tagName)
        ? DEFAULT_EVENTS[tagName] : undefined;
      references.push({ kind: 'action', controller, name: action,
        range: { start: offset + hash + 1, end: offset + hash + 1 + action.length },
        ...(descriptor.event && descriptor.event.name ? { event: descriptor.event.name }
          : implied === undefined ? {} : { defaultEvent: implied }) });
    }
  }
}

/**
 * Scans Twig attribute hashes such as `attributes.defaults({ 'data-dialog-target': 'trigger' })`.
 *
 * Components built with Symfony UX Toolkit commonly attach Stimulus targets,
 * actions and values through attribute hashes rather than literal HTML attributes.
 */
function scanTwigDataAttributes(
  tokens: readonly TwigExpressionToken[],
  source: string,
  references: FrontendReference[],
  routeReferences: readonly FrontendReference[],
  bindings: StimulusEndpointBinding[],
): void {
  for (let i = 0; i < tokens.length; i++) {
    const key = tokens[i]!;
    if (key.kind !== 'string' || tokens[i + 1]?.value !== ':') { continue; }
    if (i === 0 || !['{', ','].includes(tokens[i - 1]!.value)) { continue; }
    const attrName = literalTwigString(key);
    if (attrName === undefined || !attrName.startsWith('data-')) { continue; }
    const attrStart = key.start + 1;
    const val = tokens[i + 2];
    const afterVal = tokens[i + 3]?.value;
    const isLiteralVal = val !== undefined && literalTwigString(val) !== undefined &&
      (afterVal === undefined || [',', '}', '|'].includes(afterVal));
    if (isLiteralVal) {
      const valStart = val.start + 1;
      const valEnd = val.end - (source[val.end - 1] === source[val.start] ? 1 : 0);
      recordDataAttribute(attrName, attrStart, valStart, valEnd, source, source, undefined, references, routeReferences, bindings);
    } else if (attrName.endsWith('-value') || attrName.endsWith('-class') || attrName.endsWith('-outlet') || attrName.endsWith('-param')) {
      // Key-encoded Stimulus attributes still bind the member even when their value is a Twig expression.
      let valEnd = i + 2;
      let depth = 0;
      while (valEnd < tokens.length) {
        const text = tokens[valEnd]!.value;
        if (text === '{' || text === '[' || text === '(') { depth++; }
        else if ((text === '}' || text === ']' || text === ')') && depth === 0) { break; }
        else if (text === '}' || text === ']' || text === ')') { depth--; }
        else if (text === ',' && depth === 0) { break; }
        valEnd++;
      }
      const rangeStart = val?.start ?? key.end;
      const rangeStop = valEnd > i + 2 ? tokens[valEnd - 1]!.end : rangeStart;
      // For outlet hashes with non-literal selectors, pass stop < start so no selector is attached.
      const valueRange = attrName.endsWith('-value') ? [rangeStart, rangeStop] : [rangeStart, rangeStart - 1];
      recordDataAttribute(attrName, attrStart, valueRange[0]!, valueRange[1]!, source, source, undefined, references, routeReferences, bindings);
    }
  }
}

function addWords(result: FrontendReference[], source: string, start: number, end: number,
  kind: FrontendReference['kind'], controller?: string, event?: string, rawSource = source): void {
  const raw = rawSource.slice(start, end);
  const text = source.slice(start, end);
  if (rawSource === source && /[{}]/.test(text)) { return; }
  const hasTwig = raw !== text;
  const extra = { ...(controller === undefined ? {} : { controller }), ...(event === undefined ? {} : { event }) };
  for (const word of text.matchAll(hasTwig ? /[^\s]+/g : /[^\s]+|^$/g)) {
    const wordStart = start + word.index;
    const wordEnd = wordStart + word[0].length;
    if (hasTwig && ((wordStart > start && rawSource[wordStart - 1] === '}') || (wordEnd < end && rawSource[wordEnd] === '{'))) {
      continue;
    }
    result.push({ kind, name: word[0], range: { start: wordStart, end: wordEnd }, ...extra });
  }
  // A space after an existing item starts another controller or target.
  if (!hasTwig && /\s$/.test(text)) { result.push({ kind, name: '', range: { start: end, end }, ...(controller === undefined ? {} : { controller }) }); }
}

function fetchReferences(source: string, start: number, end: number, routeReferences: readonly FrontendReference[] = []): FrontendReference[] {
  const hit = source.indexOf('fetch', start);
  if (hit === -1 || hit >= end) { return []; }
  if (!FETCH_LITERAL_CALL.test(source.slice(hit, end))) { return []; }
  const tokens = javascriptTokens(source, start, end);
  return tokens.flatMap((token, i): FrontendReference[] => {
    const arg = tokens[i + 2];
    if (token.text !== 'fetch' || tokens[i + 1]?.text !== '(' || arg?.kind !== 'string' ||
      ![')', ','].includes(tokens[i + 3]?.text ?? '') ||
      ['.', '?.'].includes(tokens[i - 1]?.text ?? '') && !['window', 'globalThis'].includes(tokens[i - 2]?.text ?? '')) { return []; }
    if (arg.value?.startsWith('/') && !arg.value.startsWith('//')) { return [{ kind: 'url', name: arg.value, range: stringRange(arg) }]; }
    if (/^\{\{\s*(?:path|url)\([\s\S]*\)\s*\}\}$/.test(arg.value ?? '')) {
      const matches = findRoutesInRange(routeReferences, arg.start, arg.end, true);
      if (matches.length === 1) { return matches; }
    }
    return [];
  });
}

/**
 * Finds Stimulus target, class and outlet bindings emitted dynamically by a
 * JS/TS file, either inside HTML string/template literals or `setAttribute()`.
 *
 * Controllers often clone or render markup carrying their own targets (such as
 * `data-datum-list-target="element"`), so counting these bindings prevents
 * false unused-member hints without claiming `data-controller` mounts from
 * arbitrary strings.
 */
function isAttrNameChar(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 45 /* - */;
}

/**
 * Walks backwards from a `-target`/`-class`/`-outlet` suffix in O(1) bounded
 * steps to locate `data-<name>-<suffix>`, completely avoiding regex backtracking.
 */
function findDataAttrStart(text: string, suffixIndex: number): number {
  let start = suffixIndex;
  const floor = Math.max(0, suffixIndex - 160);
  while (start > floor && isAttrNameChar(text.charCodeAt(start - 1))) { start--; }
  if (start > 0 && isAttrNameChar(text.charCodeAt(start - 1))) { return -1; }
  if (suffixIndex - start <= 5) { return -1; }
  return text.slice(start, start + 5).toLowerCase() === 'data-' ? start : -1;
}

function hasJsStimulusCandidate(source: string): boolean {
  if (!source.includes('data-')) { return false; }
  JS_STIMULUS_SUFFIX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JS_STIMULUS_SUFFIX.exec(source))) {
    if (findDataAttrStart(source, match.index) !== -1) { return true; }
  }
  return false;
}

function scanJsStringStimulusAttrs(text: string, baseOffset: number, references: FrontendReference[]): void {
  if (!text.includes('data-')) { return; }
  JS_STIMULUS_SUFFIX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JS_STIMULUS_SUFFIX.exec(text))) {
    const localStart = findDataAttrStart(text, match.index);
    if (localStart === -1) { continue; }
    const attrEnd = match.index + match[0].length;
    let cursor = attrEnd;
    while (cursor < text.length && /\s/.test(text[cursor]!)) { cursor++; }
    if (text[cursor] !== '=') { continue; }
    cursor++;
    while (cursor < text.length && /\s/.test(text[cursor]!)) { cursor++; }
    if (text[cursor] === '\\') { cursor++; }
    const quote = text[cursor];
    if (quote !== '"' && quote !== "'") { continue; }
    const valStart = cursor + 1;
    let valEnd = valStart;
    while (valEnd < text.length) {
      if (text[valEnd] === '\\' && text[valEnd + 1] === quote) { break; }
      if (text[valEnd] === quote) { break; }
      valEnd++;
    }
    const attrName = text.slice(localStart, attrEnd).toLowerCase();
    const attrStart = baseOffset + localStart;
    if (attrName.endsWith('-target') && attrName.length > 12) {
      const controller = attrName.slice(5, -7);
      const value = text.slice(valStart, valEnd);
      const valueOffset = baseOffset + valStart;
      for (const word of value.matchAll(/\S+/g)) {
        if (/[${}<>\\]/.test(word[0])) { continue; }
        references.push({ kind: 'target', controller, name: word[0],
          range: { start: valueOffset + word.index, end: valueOffset + word.index + word[0].length } });
      }
    } else if (attrName.endsWith('-class') && attrName.length > 11) {
      references.push({ kind: 'class', name: attrName.slice(5, -6),
        range: { start: attrStart + 5, end: attrStart + attrName.length - 6 } });
    } else if (attrName.endsWith('-outlet') && attrName.length > 12) {
      references.push({ kind: 'outlet', name: attrName.slice(5, -7),
        range: { start: attrStart + 5, end: attrStart + attrName.length - 7 } });
    }
  }
}

function scanJsStimulusBindings(source: string, references: FrontendReference[]): void {
  if (!hasJsStimulusCandidate(source)) { return; }
  const tokens = javascriptTokens(source, 0, source.length);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.text === 'setAttribute' && tokens[i + 1]?.text === '(') {
      const attrToken = tokens[i + 2];
      const valToken = tokens[i + 3]?.text === ',' ? tokens[i + 4] : undefined;
      if (attrToken?.kind === 'string' && attrToken.value !== undefined) {
        const attrName = attrToken.value.toLowerCase();
        const attrStart = attrToken.start + 1;
        if (attrName.startsWith('data-') && attrName.endsWith('-target') && attrName.length > 12 &&
          valToken?.kind === 'string' && valToken.value !== undefined) {
          const controller = attrName.slice(5, -7);
          const valStart = valToken.start + 1;
          for (const word of valToken.value.matchAll(/\S+/g)) {
            references.push({ kind: 'target', controller, name: word[0],
              range: { start: valStart + word.index, end: valStart + word.index + word[0].length } });
          }
        } else if (attrName.startsWith('data-') && attrName.endsWith('-class') && attrName.length > 11) {
          references.push({ kind: 'class', name: attrName.slice(5, -6),
            range: { start: attrStart + 5, end: attrStart + attrName.length - 6 } });
        } else if (attrName.startsWith('data-') && attrName.endsWith('-outlet') && attrName.length > 12) {
          references.push({ kind: 'outlet', name: attrName.slice(5, -7),
            range: { start: attrStart + 5, end: attrStart + attrName.length - 7 } });
        }
      }
      continue;
    }
    const isStringOrTemplate = token.kind === 'string' ||
      (token.kind === 'opaque' && (token.text.startsWith('`') || token.text.startsWith('}') ||
        token.text.startsWith('"') || token.text.startsWith("'")));
    if (!isStringOrTemplate) { continue; }
    scanJsStringStimulusAttrs(token.text, token.start, references);
  }
}

/**
 * Extracts Stimulus `data-*` attribute bindings from PHP FormType `attr`
 * arrays and assignments, such as `'data-controller' => 'my-ctrl'` or
 * `$view->vars['attr']['data-my-ctrl-target'] = 'input'`.
 */
export function scanPhpStimulusAttributes(source: string): readonly FrontendReference[] {
  if (!source.includes('data-') || !PHP_STIMULUS_ATTR.test(source)) { return []; }
  const tokens = significantTokens(source);
  const references: FrontendReference[] = [];
  const bindings: StimulusEndpointBinding[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const key = tokens[i]!;
    if (key.kind !== 'string' || key.value === undefined || key.contentStart === undefined || !key.value.startsWith('data-')) {
      continue;
    }
    let valIndex = -1;
    if (tokens[i + 1]?.text === '=>') {
      valIndex = i + 2;
    } else if (tokens[i - 1]?.text === '[' && tokens[i + 1]?.text === ']' && tokens[i + 2]?.text === '=') {
      valIndex = i + 3;
    }
    if (valIndex === -1) { continue; }
    const attrName = key.value.toLowerCase();
    const val = tokens[valIndex];
    const afterVal = tokens[valIndex + 1]?.text;
    const isLiteralVal = val?.kind === 'string' && val.value !== undefined &&
      val.contentStart !== undefined && val.contentEnd !== undefined &&
      (afterVal === undefined || [',', ']', ')', ';'].includes(afterVal));
    if (isLiteralVal) {
      let start = val.contentStart;
      let stop = val.contentEnd;
      while (start < stop && /\s/.test(source[start]!)) { start++; }
      while (stop > start && /\s/.test(source[stop - 1]!)) { stop--; }
      if (start < stop) {
        recordDataAttribute(attrName, key.contentStart, start, stop, source, source, undefined, references, [], bindings);
      }
    } else if (attrName.endsWith('-value') || attrName.endsWith('-class') || attrName.endsWith('-outlet') || attrName.endsWith('-param')) {
      recordDataAttribute(attrName, key.contentStart, key.end, key.end - 1, source, source, undefined, references, [], bindings);
    }
  }
  return references;
}

/**
 * Computes an edit inserting an outlet mapping into a Twig
 * `stimulus_controller(...)` call holding `controllerRange`, or `undefined`
 * if `controllerRange` is not inside a rewritable `stimulus_controller()` call.
 */
export function stimulusControllerOutletEdit(
  source: string,
  controllerRange: OffsetRange,
  outletName: string,
  selector: string,
): { readonly offset: number; readonly text: string; readonly alreadyBound?: boolean } | undefined {
  const escapedOutlet = outletName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const escapedSelector = selector.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/#\{/g, '\\#{');
  const pair = `'${escapedOutlet}': "${escapedSelector}"`;

  for (const region of lexTwigRegions(source)) {
    if (region.kind !== 'expression' && region.kind !== 'statement') { continue; }
    if (controllerRange.start < region.innerStart || controllerRange.end > region.innerEnd) { continue; }
    const tokens = tokenizeTwigExpression(source, region.innerStart, region.innerEnd);
    const parens = twigParenMatches(tokens);

    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i]!.value !== 'stimulus_controller' || tokens[i + 1]?.value !== '('
        || ['.', '?.'].includes(tokens[i - 1]?.value ?? '')) { continue; }
      const closeIdx = parens[i + 1] ?? -1;
      if (closeIdx === -1) { continue; }
      const openTok = tokens[i + 1]!;
      const closeTok = tokens[closeIdx]!;
      if (controllerRange.start < openTok.end || controllerRange.end > closeTok.start) { continue; }

      const rawArgs = splitTwigTokens(tokens.slice(i + 2, closeIdx), ',');
      const nonEmptyArgs = rawArgs.filter((arg) => arg.length > 0);
      const mapped = helperArguments(rawArgs, 'stimulus_controller');
      const first = mapped[0]?.[0];
      if (!first || first.kind !== 'string' || mapped[0]?.length !== 1) { continue; }
      const firstStart = first.start + 1;
      const firstEnd = first.end - (source[first.end - 1] === source[first.start] ? 1 : 0);
      if (controllerRange.start < firstStart || controllerRange.end > firstEnd) { continue; }

      const outletsArg = mapped[3];
      if (outletsArg !== undefined && outletsArg.length > 0) {
        if (!isSingleHashLiteral(outletsArg)) { return undefined; }
        const innerEntries = splitTwigTokens(outletsArg.slice(1, -1), ',');
        const normalizedTarget = normalizeStimulusControllerName(outletName);
        for (const entry of innerEntries) {
          const key = entry[0];
          const keyName = key?.kind === 'name' ? key.value : literalTwigString(key);
          if (keyName !== undefined && normalizeStimulusControllerName(keyName) === normalizedTarget) {
            return { offset: closeTok.start, text: '', alreadyBound: true };
          }
        }
        const openBrace = outletsArg[0]!;
        const closeBrace = outletsArg.at(-1)!;
        let insertAt = closeBrace.start;
        while (insertAt > openBrace.end && /\s/.test(source[insertAt - 1]!)) { insertAt--; }
        const empty = insertAt === openBrace.end;
        const hasTrailingComma = !empty && source[insertAt - 1] === ',';
        const text = empty ? ` ${pair} ` : hasTrailingComma ? ` ${pair}` : `, ${pair}`;
        return { offset: insertAt, text };
      }

      const namedSep = nonEmptyArgs.find((arg) => arg[0]?.kind === 'name' && [':', '='].includes(arg[1]?.value ?? ''))?.[1]?.value;
      let insertAt = closeTok.start;
      while (insertAt > openTok.end && /\s/.test(source[insertAt - 1]!)) { insertAt--; }
      const hasTrailingComma = insertAt > openTok.end && source[insertAt - 1] === ',';
      const sep = hasTrailingComma ? ' ' : ', ';
      if (namedSep !== undefined) {
        const assign = namedSep === '=' ? ' = ' : ': ';
        return { offset: insertAt, text: `${sep}controllerOutlets${assign}{ ${pair} }` };
      }
      const missingBefore = Math.max(0, 3 - nonEmptyArgs.length);
      const padding = missingBefore > 0 ? `${Array(missingBefore).fill('{}').join(', ')}, ` : '';
      return { offset: insertAt, text: `${sep}${padding}{ ${pair} }` };
    }
  }
  return undefined;
}

function isSingleHashLiteral(tokens: readonly TwigExpressionToken[]): boolean {
  if (tokens.length < 2 || tokens[0]?.value !== '{' || tokens.at(-1)?.value !== '}') { return false; }
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const val = tokens[i]!.value;
    if (val === '{' || val === '[' || val === '(') { depth++; }
    else if (val === '}' || val === ']' || val === ')') {
      depth--;
      if (depth === 0) { return i === tokens.length - 1; }
    }
  }
  return false;
}
