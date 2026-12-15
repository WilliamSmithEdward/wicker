import { parseJsonLoosely } from '../console/consoleRunner.js';
import { isRecord } from '../util/json.js';
import { significantTokens, type PhpToken } from '../php/lexer.js';
import { scanTemplateReferences, type OffsetRange, type TemplateReference } from '../php/templateReferences.js';
import { closingToken } from './javascript.js';

export interface SymfonyRoute {
  readonly name: string;
  readonly path: string;
  readonly methods: string;
  readonly controller: string;
  readonly format: string;
  /** The placeholders of the path and host, in the order they appear. */
  readonly parameters: readonly RouteParameter[];
  /** The name a localized route also answers to: `app_home` for `app_home.en`. */
  readonly canonical?: string;
}
/** A placeholder in a route's path or host, and what fills it. */
export interface RouteParameter {
  readonly name: string;
  /** False when a default exists, in the route's defaults or inline, so a call can leave it out. */
  readonly required: boolean;
  readonly requirement?: string;
  readonly default?: string;
}
export interface ResponseField { readonly name: string; readonly range: OffsetRange; readonly fields: readonly ResponseField[] }
export interface EndpointAction {
  readonly className: string;
  readonly methodName: string;
  readonly range: OffsetRange;
  readonly bodyRange: OffsetRange;
  readonly json: boolean;
  readonly fields: readonly ResponseField[];
  readonly templates: readonly string[];
}

export function routesFromDebug(raw: string): readonly SymfonyRoute[] | undefined {
  const parsed: unknown = parseJsonLoosely(raw);
  if (!isRecord(parsed)) { return undefined; }
  const routes: SymfonyRoute[] = [];
  for (const [name, value] of Object.entries(parsed)) {
    if (!isRecord(value) || typeof value['path'] !== 'string' || !value['path'].startsWith('/') ||
      typeof value['method'] !== 'string' || !isRecord(value['defaults'])) { continue; }
    const defaults = value['defaults'];
    const controller = defaults['_controller'];
    if (typeof controller !== 'string' || !/^[\w\\]+(?:::\w+)?$/.test(controller)) { continue; }
    const canonical = defaults['_canonical_route'];
    routes.push({ name, path: value['path'], methods: value['method'], controller,
      format: typeof defaults['_format'] === 'string' ? defaults['_format'] : '',
      parameters: routeParameters(value['path'], typeof value['host'] === 'string' ? value['host'] : '', defaults,
        isRecord(value['requirements']) ? value['requirements'] : {}),
      ...(typeof canonical === 'string' ? { canonical } : {}) });
  }
  return routes.length || Object.keys(parsed).length === 0 ? routes : undefined;
}

/**
 * The placeholders a route's host and path declare, in order.
 *
 * `{id}` must be passed. `{page}` with a default, given in the route's
 * defaults or inline as `{page?1}`, can be left out, and `{!page}` only keeps
 * its default in the generated URL. An inline `<\d+>` is the requirement;
 * so is an entry in the route's requirements.
 */
export function routeParameters(path: string, host: string, defaults: Readonly<Record<string, unknown>>,
  requirements: Readonly<Record<string, unknown>>): readonly RouteParameter[] {
  const parameters: RouteParameter[] = [];
  for (const match of `${host} ${path}`.matchAll(/\{!?(\w+)(?:<([^>]*)>)?(?:\?([^}]*))?\}/g)) {
    const [, name, inlineRequirement, inlineDefault] = match;
    if (name === undefined || parameters.some((parameter) => parameter.name === name)) { continue; }
    const fallback = inlineDefault ?? (Object.hasOwn(defaults, name) ? defaults[name] : undefined);
    const requirement = inlineRequirement ?? (Object.hasOwn(requirements, name) && typeof requirements[name] === 'string'
      ? requirements[name] : undefined);
    parameters.push({ name, required: fallback === undefined,
      ...(requirement === undefined ? {} : { requirement }),
      ...(fallback === undefined ? {} : { default: typeof fallback === 'string' ? fallback : JSON.stringify(fallback) }) });
  }
  return parameters;
}

/** Literal URLs only: ambiguous routes, hosts and runtime path parameters must
 * not become an invented connection. Runtime regexes are never executed. */
export function routeForUrl(routes: readonly SymfonyRoute[], url: string): SymfonyRoute | undefined {
  const path = literalUrlPath(url);
  if (path === undefined) { return undefined; }
  const matches = routes.filter((route) => !/[{}]/.test(route.path) && route.path === path);
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * The path part of a URL that could name a route, or undefined.
 *
 * Shared with the indexed lookup so the two cannot drift on what counts as a
 * local URL: a scheme-relative `//host/path` is somebody else's server.
 */
export function literalUrlPath(url: string): string | undefined {
  if (!url.startsWith('/') || url.startsWith('//')) { return undefined; }
  return url.split(/[?#]/)[0];
}

const JSON_RESPONSE = 'Symfony\\Component\\HttpFoundation\\JsonResponse';
const CLASS_CLAUSES = new Set(['extends', 'implements']);

export function endpointActions(source: string, preScannedRenders?: readonly TemplateReference[]): readonly EndpointAction[] {
  const tokens = significantTokens(source);
  const renders = preScannedRenders ?? scanTemplateReferences(source).references;
  const actions: EndpointAction[] = [];
  let namespace = '';
  const jsonAliases = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.text === 'use') {
      readJsonAliases(tokens, i + 1, jsonAliases);
    }
    if (tokens[i]!.text === 'namespace') {
      const parts: string[] = [];
      while (++i < tokens.length && ![';', '{'].includes(tokens[i]!.text)) { parts.push(tokens[i]!.text); }
      namespace = parts.join('');
      continue;
    }
    const prev = tokens[i - 1]?.text;
    const next = tokens[i + 1];
    if (
      tokens[i]!.text !== 'class' ||
      prev === '::' ||
      prev?.toLowerCase() === 'new' ||
      (prev?.toLowerCase() === 'readonly' && tokens[i - 2]?.text.toLowerCase() === 'new') ||
      next?.kind !== 'identifier' ||
      CLASS_CLAUSES.has(next.text.toLowerCase())
    ) { continue; }
    const className = [namespace, next.text].filter(Boolean).join('\\');
    let open = i + 2;
    while (open < tokens.length && tokens[open]!.text !== '{' && tokens[open]!.text !== ';') { open++; }
    if (tokens[open]?.text !== '{') { continue; }
    const close = closingToken(tokens, open);
    if (close < 0) { continue; }
    for (let j = open + 1; j < close; j++) {
      if (tokens[j]!.text === 'function' && tokens[j + 1]?.kind === 'identifier' && tokens[j + 2]?.text === '(') {
        const name = tokens[j + 1]!;
        let body = closingToken(tokens, j + 2) + 1;
        while (body > 0 && body < close && !['{', ';'].includes(tokens[body]!.text)) { body++; }
        if (tokens[body]?.text !== '{') { continue; }
        const end = closingToken(tokens, body);
        if (end < 0) { continue; }
        const responses: (readonly ResponseField[])[] = [];
        let json = false;
        for (let k = body + 1; k < end; k++) {
          // Nested functions and anonymous classes have their own returns, not
          // this action's. Arrow functions (`fn`) have no brace body and
          // `Foo::class` is a class-name constant.
          const current = tokens[k]!.text;
          const before = tokens[k - 1]?.text;
          const after = tokens[k + 1]?.text;
          if (
            (current === 'function' || current === 'class') &&
            before !== '::' && before !== '->' && before !== '?->' &&
            after !== ':'
          ) {
            while (k < end && !['{', ';'].includes(tokens[k]!.text)) { k++; }
            if (tokens[k]?.text === '{') { k = Math.max(k, closingToken(tokens, k)); }
            continue;
          }
          if (current !== 'return') { continue; }
          let array = -1;
          if (tokens[k + 1]?.text === '$this' && tokens[k + 2]?.text === '->' &&
            tokens[k + 3]?.text === 'json' && tokens[k + 4]?.text === '(') { json = true; array = k + 5; }
          if (tokens[k + 1]?.text === 'new') {
            let cursor = k + 2, responseClass = '';
            while (cursor < end && (tokens[cursor]!.kind === 'identifier' || tokens[cursor]!.text === '\\')) { responseClass += tokens[cursor++]!.text; }
            if (jsonAliases.has(responseClass) || responseClass === '\\Symfony\\Component\\HttpFoundation\\JsonResponse') {
              json = true; array = tokens[cursor]?.text === '(' ? cursor + 1 : -1;
            }
          }
          if (tokens[array]?.text === 'data' && tokens[array + 1]?.text === ':') { array += 2; }
          responses.push(array >= 0 ? responseFields(tokens, array, 0) : []);
        }
        actions.push({ className, methodName: name.text, range: { start: name.start, end: name.end },
          bodyRange: { start: tokens[body]!.start, end: tokens[end]!.end }, json,
          fields: intersectFields(responses), templates: [...new Set(renders.filter((r) => r.className === className && r.methodName === name.text).map((r) => r.templateName))] });
        j = end;
      } else if (tokens[j]!.text === '{') { j = Math.max(j, closingToken(tokens, j)); }
    }
    i = close;
  }
  return actions;
}

function readJsonAliases(tokens: readonly PhpToken[], start: number, jsonAliases: Set<string>): void {
  if (tokens[start]?.text === '(') { return; }
  const isNamePart = (token: PhpToken | undefined): boolean =>
    token !== undefined && (token.text === '\\' || (token.kind === 'identifier' && token.text.toLowerCase() !== 'as'));
  let j = start;
  while (j < tokens.length && tokens[j]!.text !== ';') {
    if (tokens[j]!.text === 'function' || tokens[j]!.text === 'const') { return; }
    let base = '';
    while (j < tokens.length && isNamePart(tokens[j])) {
      base += tokens[j++]!.text;
    }
    base = base.replace(/^\\/, '');
    if (tokens[j]?.text === '{') {
      const close = closingToken(tokens, j);
      if (close < 0) { return; }
      let k = j + 1;
      while (k < close) {
        let sub = '';
        while (k < close && isNamePart(tokens[k])) {
          sub += tokens[k++]!.text;
        }
        let alias = sub.split('\\').pop() ?? sub;
        if (tokens[k]?.text.toLowerCase() === 'as' && tokens[k + 1]?.kind === 'identifier') {
          alias = tokens[k + 1]!.text;
          k += 2;
        }
        const full = (base.endsWith('\\') ? `${base}${sub}` : `${base}\\${sub}`).replace(/^\\/, '');
        if (full === JSON_RESPONSE && alias.length > 0) { jsonAliases.add(alias); }
        while (k < close && tokens[k]!.text !== ',') { k++; }
        if (tokens[k]?.text === ',') { k++; }
      }
      j = close + 1;
    } else {
      let alias = base.split('\\').pop() ?? base;
      if (tokens[j]?.text.toLowerCase() === 'as' && tokens[j + 1]?.kind === 'identifier') {
        alias = tokens[j + 1]!.text;
        j += 2;
      }
      if (base === JSON_RESPONSE && alias.length > 0) { jsonAliases.add(alias); }
    }
    if (tokens[j]?.text === ',') { j++; }
    else { break; }
  }
}

function responseFields(tokens: readonly PhpToken[], open: number, depth: number): readonly ResponseField[] {
  if (tokens[open]?.text !== '[' || depth > 8) { return []; }
  const end = closingToken(tokens, open);
  if (end < 0) { return []; }
  const fields: ResponseField[] = [];
  for (let i = open + 1; i < end; i++) {
    const token = tokens[i]!;
    if (token.kind === 'string' && tokens[i + 1]?.text === '=>' && token.value !== undefined &&
      ['[', ','].includes(tokens[i - 1]?.text ?? '')) {
      fields.push({ name: token.value, range: { start: token.contentStart!, end: token.contentEnd! }, fields: responseFields(tokens, i + 2, depth + 1) });
      i += 2;
    } else if (i === open + 1 && token.text === '[') {
      fields.push({ name: '[]', range: { start: token.start, end: token.end }, fields: responseFields(tokens, i, depth + 1) });
    }
    if (tokens[i]?.text === '...') { return []; }
    if (['[', '(', '{'].includes(tokens[i]?.text ?? '')) { const close = closingToken(tokens, i); if (close < 0) { return []; } i = close; }
  }
  return fields;
}

function intersectFields(responses: readonly (readonly ResponseField[])[]): readonly ResponseField[] {
  return (responses[0] ?? []).filter((field) => responses.every((response) => response.some((entry) => entry.name === field.name)))
    .map((field) => ({ ...field, fields: intersectFields(responses.map((response) => response.find((entry) => entry.name === field.name)!.fields)) }));
}
