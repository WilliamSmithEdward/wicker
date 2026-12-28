import type { OffsetRange } from '../php/templateReferences.js';
import { closingToken, javascriptTokens, stringRange, type JsToken } from './javascript.js';

export interface StimulusMember { readonly name: string; readonly range: OffsetRange }
export interface StimulusAccess extends StimulusMember { readonly receiver?: string }
export type StimulusStaticKind = 'targets' | 'values' | 'classes' | 'outlets' | 'shouldLoad' | 'afterLoad';
export interface StimulusStaticDeclaration {
  readonly kind: StimulusStaticKind;
  readonly range: OffsetRange;
}
export interface StimulusValue extends StimulusMember {
  /**
   * `String`, `Number`, `Boolean`, `Array` or `Object` as written.
   *
   * Stimulus uses the type to convert the data attribute, so it decides what
   * `this.xValue` actually is. Absent when the declaration computes it.
   */
  readonly type?: string;
  /** The default as written, when the object form supplies one. */
  readonly defaultText?: string;
}
export interface StimulusDispatch extends StimulusMember {
  /**
   * True when the emitted event is `<identifier>:<name>`.
   *
   * Stimulus prefixes a dispatched event with the controller identifier unless
   * the call passes a `prefix` option. That option's value is not read, so a
   * call carrying one records the name but makes no claim about the event a
   * listener would bind, which is better than composing the wrong one.
   */
  readonly defaultPrefix: boolean;
}
export interface StimulusSource {
  readonly range: OffsetRange;
  /** The controller class identifier when named, falling back to `range` (`class`). */
  readonly classNameRange?: OffsetRange;
  /**
   * The class body's braces, so an edit can add a member.
   *
   * Absent when no controller class was found, which is what tells a caller
   * there is nowhere to put one.
   */
  readonly bodyRange?: OffsetRange;
  /**
   * The class this one extends, when it names one.
   *
   * Only direct members are read, so a controller built on a base class of
   * the project's own has members nothing here can see. A check that would
   * call a member missing has to know that, and this is how it tells.
   */
  readonly superClass?: string;
  readonly actions: readonly StimulusMember[];
  readonly targets: readonly StimulusMember[];
  readonly values: readonly StimulusValue[];
  readonly outlets: readonly StimulusMember[];
  /** Logical names from `static classes`, not the CSS classes they map to. */
  readonly classes: readonly StimulusMember[];
  /** Events the controller emits through `this.dispatch(...)`. */
  readonly dispatches: readonly StimulusDispatch[];
  /** Stimulus `static` declaration names (`targets`, `values`, `classes`, `outlets`, `shouldLoad`, `afterLoad`). */
  readonly staticDeclarations: readonly StimulusStaticDeclaration[];
  /** Lifecycle hooks (`initialize`, `connect`, `disconnect`). */
  readonly lifecycleCallbacks: readonly StimulusMember[];
  /** Action parameter reads (`event.params.<name>` or `params.<name>`). */
  readonly paramAccesses: readonly StimulusMember[];
  readonly targetsRange?: OffsetRange;
  readonly classesRange?: OffsetRange;
  readonly valuesRange?: OffsetRange;
  readonly outletsRange?: OffsetRange;
  readonly outletCallbacks: readonly StimulusMember[];
  /** Methods Stimulus calls by name: xValueChanged, xTargetConnected and the like. */
  readonly memberCallbacks: readonly StimulusMember[];
  readonly accesses: readonly StimulusAccess[];
}
export interface StimulusController { readonly name: string; readonly projectPath: string }

/** The only types Stimulus converts a value attribute to. */
export const STIMULUS_VALUE_TYPES: readonly string[] = ['String', 'Number', 'Boolean', 'Array', 'Object'];

export function stimulusIdentifier(relativePath: string): string | undefined {
  if (!/[-_]controller\.[jt]s$/.test(relativePath)) { return undefined; }
  return relativePath.replace(/[-_]controller\.[jt]s$/, '').replaceAll('_', '-').replaceAll('/', '--');
}

/** Tokens that may sit immediately before a class method name. */
const METHOD_MODIFIERS = new Set(['#', 'private', 'protected', 'public', 'static', 'async', 'get', 'set', 'override', 'readonly', 'declare', '*']);

/** Skips a balanced TypeScript `<...>` type argument/parameter list starting at `at`. */
function skipAngleBrackets(tokens: readonly JsToken[], at: number, limit: number): number {
  if (tokens[at]?.text !== '<') { return at; }
  let depth = 0;
  for (let i = at; i < limit; i++) {
    const text = tokens[i]!.text;
    if (text === '<') { depth++; }
    else if (text === '>') { if (--depth === 0) { return i + 1; } }
    else if (text === '(' || text === '[' || text === '{') {
      const nested = closingToken(tokens, i);
      if (nested >= 0 && nested < limit) { i = nested; }
    }
  }
  return at;
}

/** Finds the `class` keyword for the module's default-exported class. */
function findDefaultExportClass(tokens: readonly JsToken[]): number {
  const exported = tokens.findIndex((t, i) => t.text === 'export' && tokens[i + 1]?.text === 'default');
  if (exported >= 0) {
    let klass = exported + 2;
    if (tokens[klass]?.text === 'abstract') { klass++; }
    if (tokens[klass]?.text === 'class') { return klass; }
    const name = tokens[klass]?.kind === 'name' ? tokens[klass]!.text : undefined;
    return name === undefined ? -1 : findNamedClass(tokens, name);
  }
  // Esbuild/Rollup bundles emit `export { Foo as default }` rather than `export default`.
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.text !== 'export' || tokens[i + 1]?.text !== '{') { continue; }
    const close = closingToken(tokens, i + 1);
    if (close < 0) { continue; }
    for (let j = i + 2; j + 2 < close; j++) {
      if (tokens[j]!.kind === 'name' && tokens[j + 1]?.text === 'as' && tokens[j + 2]?.text === 'default' &&
        ['{', ','].includes(tokens[j - 1]?.text ?? '') && [',', '}'].includes(tokens[j + 3]?.text ?? '')) {
        return findNamedClass(tokens, tokens[j]!.text);
      }
    }
    i = close;
  }
  return -1;
}

/** Locates `class Name` or `var/let/const Name = class [Name]`. */
function findNamedClass(tokens: readonly JsToken[], name: string): number {
  const decl = tokens.findIndex((t, i) => t.text === 'class' && tokens[i + 1]?.text === name);
  if (decl >= 0) { return decl; }
  for (let i = 0; i + 2 < tokens.length; i++) {
    if (tokens[i]!.text !== name || tokens[i + 1]?.text !== '=') { continue; }
    let at = i + 2;
    if (tokens[at]?.text === 'abstract') { at++; }
    if (tokens[at]?.text === 'class') { return at; }
  }
  return -1;
}

/** Direct members of the default exported class only. Inheritance, computed
 * declarations and runtime registrations deliberately remain unknown. */
export function stimulusSource(source: string): StimulusSource {
  const tokens = javascriptTokens(source);
  const empty: StimulusSource = {
    range: { start: 0, end: 0 }, actions: [], targets: [], values: [], outlets: [], classes: [],
    dispatches: [], staticDeclarations: [], lifecycleCallbacks: [], paramAccesses: [],
    outletCallbacks: [], memberCallbacks: [], accesses: [],
  };
  const klass = findDefaultExportClass(tokens);
  if (klass < 0 || tokens[klass]?.text !== 'class') { return empty; }
  // Walk the class header, skipping TS generics like `extends Controller<Element & { ... }>`
  // so an object type inside `<...>` is never mistaken for the class body.
  let cursor = klass + 1;
  let superClass: string | undefined;
  let classNameRange: OffsetRange | undefined;
  let headerAngleUnclosed = false;
  if (tokens[cursor]?.kind === 'name' && !['extends', 'implements'].includes(tokens[cursor]!.text)) {
    classNameRange = { start: tokens[cursor]!.start, end: tokens[cursor]!.end };
    cursor++;
  }
  if (tokens[cursor]?.text === '<') {
    const next = skipAngleBrackets(tokens, cursor, tokens.length);
    if (next > cursor) { cursor = next; } else { headerAngleUnclosed = true; }
  }
  while (cursor < tokens.length && tokens[cursor]?.text !== '{') {
    const text = tokens[cursor]!.text;
    if (text === 'extends' && tokens[cursor + 1]?.kind === 'name') {
      superClass = tokens[cursor + 1]!.text;
      cursor += 2;
      continue;
    }
    if (text === '<') {
      if (!headerAngleUnclosed) {
        const next = skipAngleBrackets(tokens, cursor, tokens.length);
        if (next > cursor) { cursor = next; continue; }
        headerAngleUnclosed = true;
      }
      cursor++;
      continue;
    }
    if (text === '(' || text === '[') {
      const nested = closingToken(tokens, cursor);
      if (nested >= 0) { cursor = nested + 1; continue; }
    }
    cursor++;
  }
  const open = cursor < tokens.length && tokens[cursor]?.text === '{' ? cursor : -1;
  const close = closingToken(tokens, open);
  if (close < 0) { return empty; }
  const actions: StimulusMember[] = [], targets: StimulusMember[] = [], values: StimulusValue[] = [];
  const outlets: StimulusMember[] = [], classes: StimulusMember[] = [], outletCallbacks: StimulusMember[] = [];
  const memberCallbacks: StimulusMember[] = [];
  const staticDeclarations: StimulusStaticDeclaration[] = [];
  const lifecycleCallbacks: StimulusMember[] = [];
  const staticBodies: OffsetRange[] = [];
  let targetsRange: OffsetRange | undefined;
  let classesRange: OffsetRange | undefined;
  let valuesRange: OffsetRange | undefined;
  let outletsRange: OffsetRange | undefined;
  const lifecycle = new Set(['constructor', 'initialize', 'connect', 'disconnect']);
  for (let i = open + 1; i < close; i++) {
    const t = tokens[i]!;
    if (t.text === 'static' && ['targets', 'values', 'outlets', 'classes', 'shouldLoad'].includes(tokens[i + 1]?.text ?? '')) {
      const staticName = tokens[i + 1]!;
      const kind = staticName.text as StimulusStaticKind;
      let eq = i + 2;
      // Optional TS field type annotation before `=`, e.g. `static targets: string[] = [...]`.
      if (tokens[eq]?.text === ':') {
        eq++;
        while (eq < close && !['=', ';', '}'].includes(tokens[eq]!.text)) {
          if (['{', '[', '('].includes(tokens[eq]!.text)) {
            const nested = closingToken(tokens, eq);
            if (nested >= 0 && nested < close) { eq = nested + 1; continue; }
          }
          eq++;
        }
      }
      if (tokens[eq]?.text === '=') {
        staticDeclarations.push({ kind, range: { start: staticName.start, end: staticName.end } });
        if (kind === 'shouldLoad') { continue; }
        const from = eq + 1, end = closingToken(tokens, from);
        if (end < 0) { continue; }
        if (kind === 'targets' && tokens[from]?.text === '[') { targetsRange = { start: tokens[from].end, end: tokens[end]!.start }; }
        if (kind === 'classes' && tokens[from]?.text === '[') { classesRange = { start: tokens[from].end, end: tokens[end]!.start }; }
        if (kind === 'values' && tokens[from]?.text === '{') { valuesRange = { start: tokens[from].end, end: tokens[end]!.start }; }
        if (kind === 'outlets' && tokens[from]?.text === '[') { outletsRange = { start: tokens[from].end, end: tokens[end]!.start }; }
        for (let j = from + 1; j < end; j++) {
          const member = tokens[j]!;
          if (['targets', 'outlets', 'classes'].includes(kind) && tokens[from]?.text === '[' && member.kind === 'string' && ['[', ','].includes(tokens[j - 1]?.text ?? '') &&
            [',', ']'].includes(tokens[j + 1]?.text ?? '') && member.value) {
            const into = kind === 'outlets' ? outlets : kind === 'classes' ? classes : targets;
            into.push({ name: member.value, range: stringRange(member) });
          }
          if (kind === 'values' && ['name', 'string'].includes(member.kind) && tokens[j + 1]?.text === ':' &&
            ['{', ','].includes(tokens[j - 1]?.text ?? '')) {
            values.push({ name: member.value ?? member.text,
              range: member.kind === 'string' ? stringRange(member) : { start: member.start, end: member.end },
              ...valueShape(source, tokens, j + 2, end) });
          }
          if (['{', '[', '('].includes(member.text)) { const nested = closingToken(tokens, j); if (nested >= 0) { j = nested; } }
        }
        i = end;
        continue;
      }
    }
    if (t.kind === 'name' && tokens[i + 1]?.text === '(') {
      const args = closingToken(tokens, i + 1);
      let body = args + 1;
      // Return type annotations may precede a method body, including inline object types.
      if (tokens[body]?.text === ':') {
        body++;
        let returnAngleUnclosed = false;
        while (body < close && ![';', '='].includes(tokens[body]?.text ?? '')) {
          if (tokens[body]?.text === '{') {
            const nested = closingToken(tokens, body);
            const after = nested >= 0 ? tokens[nested + 1]?.text : undefined;
            if (nested >= 0 && after !== undefined && ['{', '|', '&', '[', '>', ')'].includes(after)) {
              body = nested + 1;
              continue;
            }
            break;
          }
          if (tokens[body]?.text === '<') {
            if (!returnAngleUnclosed) {
              const next = skipAngleBrackets(tokens, body, close);
              if (next > body) { body = next; continue; }
              returnAngleUnclosed = true;
            }
          }
          if (['(', '['].includes(tokens[body]?.text ?? '')) {
            const nested = closingToken(tokens, body);
            if (nested >= 0 && nested < close) { body = nested + 1; continue; }
          }
          body++;
        }
      }
      if (args >= 0 && tokens[body]?.text === '{') {
        // Walk only over valid method modifiers so a semicolon-free field before
        // this method (such as `static targets = [...]`) cannot leak `=` or `static`.
        const modifiers: string[] = [];
        for (let j = i - 1; j > open; j--) {
          const prev = tokens[j]!.text;
          if (METHOD_MODIFIERS.has(prev)) { modifiers.push(prev); continue; }
          if (prev === '=' || prev === 'function') { modifiers.push(prev); }
          break;
        }
        const instance = !modifiers.some((m) => ['#', 'private', 'protected', 'static', '=', 'function'].includes(m));
        const tokenRange = { start: t.start, end: t.end };
        if (modifiers.includes('static') && (t.text === 'shouldLoad' || t.text === 'afterLoad')) {
          staticDeclarations.push({ kind: t.text, range: tokenRange });
        }
        if (instance && ['initialize', 'connect', 'disconnect'].includes(t.text) && !modifiers.some((m) => ['get', 'set'].includes(m))) {
          lifecycleCallbacks.push({ name: t.text, range: tokenRange });
        }
        if (instance && /(?:OutletConnected|OutletDisconnected)$/.test(t.text)) { outletCallbacks.push({ name: t.text, range: tokenRange }); }
        if (instance && /(?:TargetConnected|TargetDisconnected|ValueChanged)$/.test(t.text)) {
          memberCallbacks.push({ name: t.text, range: tokenRange });
        }
        if (!lifecycle.has(t.text) && !/(?:TargetConnected|TargetDisconnected|ValueChanged|OutletConnected|OutletDisconnected)$/.test(t.text) &&
          !modifiers.some((m) => ['#', 'private', 'protected', 'static', 'get', 'set', '=', 'function'].includes(m))) {
          actions.push({ name: t.text, range: tokenRange });
        }
        const end = closingToken(tokens, body);
        if (end >= 0 && modifiers.includes('static')) { staticBodies.push({ start: tokens[body]!.start, end: tokens[end]!.end }); }
        if (end >= 0) { i = end; }
        continue;
      }
    }
    if (['{', '[', '('].includes(t.text)) { const end = closingToken(tokens, i); if (end >= 0) { i = end; } }
  }
  const accesses: StimulusAccess[] = [];
  const dispatches: StimulusDispatch[] = [];
  const paramAccesses: StimulusMember[] = [];
  let staticCursor = 0;
  for (let i = open + 1; i < close; i++) {
    const token = tokens[i]!;
    while (staticCursor < staticBodies.length && staticBodies[staticCursor]!.end < token.end) {
      staticCursor++;
    }
    if (staticCursor < staticBodies.length &&
      token.start >= staticBodies[staticCursor]!.start && token.end <= staticBodies[staticCursor]!.end) {
      continue;
    }
    // A nested ordinary function or class has its own `this`. Property accesses
    // (`el.class`) and object keys (`{ class: 'open' }`) are not declarations.
    const prevText = tokens[i - 1]?.text;
    const nextText = tokens[i + 1]?.text;
    if (
      (token.text === 'function' || token.text === 'class') &&
      prevText !== '.' && prevText !== '?.' &&
      nextText !== ':'
    ) {
      let body = i + 1;
      while (body < close && tokens[body]!.text !== '{' && tokens[body]!.text !== ';' && tokens[body]!.text !== '}') {
        body++;
      }
      if (tokens[body]?.text === '{') {
        const end = closingToken(tokens, body);
        if (end >= 0) { i = end; continue; }
      }
    }
    if (token.text === 'params' && ['.', '?.'].includes(tokens[i + 1]?.text ?? '') &&
      !(prevText === '.' && tokens[i - 2]?.text === 'this') &&
      !(prevText === '?.' && tokens[i - 2]?.text === 'this')) {
      const param = tokens[i + 2];
      paramAccesses.push(param?.kind === 'name'
        ? { name: param.text, range: { start: param.start, end: param.end } }
        : { name: '', range: { start: tokens[i + 1]!.end, end: tokens[i + 1]!.end } });
      continue;
    }
    if (token.text !== 'this' || !['.', '?.'].includes(tokens[i + 1]?.text ?? '')) { continue; }
    const property = tokens[i + 2];
    accesses.push(property?.kind === 'name'
      ? { name: property.text, range: { start: property.start, end: property.end } }
      : { name: '', range: { start: tokens[i + 1]!.end, end: tokens[i + 1]!.end } });
    if (property?.text === 'dispatch' && tokens[i + 3]?.text === '(') {
      const emitted = tokens[i + 4];
      const args = closingToken(tokens, i + 3);
      if (emitted?.kind === 'string' && emitted.value !== undefined && args > 0) {
        let hasPrefix = false;
        for (let k = i + 5; k < args; k++) {
          if (tokens[k]!.text === 'prefix') { hasPrefix = true; break; }
        }
        dispatches.push({ name: emitted.value, range: stringRange(emitted), defaultPrefix: !hasPrefix });
      }
    }
    if (property?.kind === 'name' && ['.', '?.'].includes(tokens[i + 3]?.text ?? '')) {
      const member = tokens[i + 4];
      accesses.push({ receiver: property.text, ...(member?.kind === 'name'
        ? { name: member.text, range: { start: member.start, end: member.end } }
        : { name: '', range: { start: tokens[i + 3]!.end, end: tokens[i + 3]!.end } }) });
    }
  }
  const klassToken = tokens[klass];
  return {
    range: { start: klassToken.start, end: klassToken.end },
    ...(classNameRange === undefined ? {} : { classNameRange }),
    bodyRange: { start: tokens[open]!.start, end: tokens[close]!.end },
    ...(superClass === undefined ? {} : { superClass }),
    actions, targets, values, outlets, classes, dispatches,
    staticDeclarations, lifecycleCallbacks, paramAccesses,
    ...(targetsRange ? { targetsRange } : {}),
    ...(classesRange ? { classesRange } : {}),
    ...(valuesRange ? { valuesRange } : {}),
    ...(outletsRange ? { outletsRange } : {}),
    outletCallbacks, memberCallbacks, accesses,
  };
}

/** Stimulus removes namespace separators when generating outlet accessors. */
export function stimulusOutletStem(identifier: string): string {
  return identifier.replaceAll('--', '-').replace(/[_-](\w|$)/g, (_, letter: string) => letter.toUpperCase());
}

export function stimulusOutletProperties(identifier: string): readonly string[] {
  const stem = stimulusOutletStem(identifier);
  return [`${stem}Outlet`, `${stem}Outlets`, `${stem}OutletElement`, `${stem}OutletElements`,
    `has${stem.charAt(0).toUpperCase()}${stem.slice(1)}Outlet`];
}

/** `output` becomes `this.outputTarget`, and the plural and presence forms. */
export function stimulusTargetProperties(name: string): readonly string[] {
  return [`${name}Target`, `${name}Targets`, `has${capitalize(name)}Target`];
}

/** `statusUrl` becomes `this.statusUrlValue` and `this.hasStatusUrlValue`. */
export function stimulusValueProperties(name: string): readonly string[] {
  return [`${name}Value`, `has${capitalize(name)}Value`];
}

export interface GeneratedMember {
  /** The property as written in JavaScript, such as `statusUrlValue`. */
  readonly name: string;
  readonly kind: 'target' | 'value' | 'class' | 'outlet';
  /** The declaration it comes from, for navigation back to the source. */
  readonly declaration: StimulusMember;
}

/**
 * Every property Stimulus generates from a controller's declarations.
 *
 * These exist only at runtime: nothing declares `statusUrlValue`, so an editor
 * reading the file sees an unknown property and a typo in one is invisible
 * until the page runs. Target and value names are used verbatim, while class
 * and outlet names are camel-cased, because those two may contain dashes.
 */
export function stimulusGeneratedMembers(source: StimulusSource): readonly GeneratedMember[] {
  const groups: readonly [readonly StimulusMember[], GeneratedMember['kind'], (name: string) => readonly string[]][] = [
    [source.targets, 'target', stimulusTargetProperties],
    [source.values, 'value', stimulusValueProperties],
    [source.classes, 'class', stimulusClassProperties],
    [source.outlets, 'outlet', stimulusOutletProperties],
  ];
  return groups.flatMap(([members, kind, properties]) =>
    members.flatMap((declaration) => properties(declaration.name)
      .map((name) => ({ name, kind, declaration }))));
}

function capitalize(name: string): string {
  return `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

/**
 * The declared member names in a controller, for an editor to mark.
 *
 * To a JavaScript grammar these are an object key and two array entries, so
 * nothing distinguishes them from any other literal. Each one is really a
 * declaration: Stimulus generates accessors and presence checks from it, and
 * the same name appears in Twig as a data attribute. Only the declarations are
 * returned, never the types beside them or the members' later uses, so marking
 * these claims no more than the source states.
 */
export function stimulusDeclarationRanges(source: StimulusSource): readonly OffsetRange[] {
  return [...source.values, ...source.targets, ...source.outlets, ...source.classes]
    .map((member) => member.range)
    .sort((left, right) => left.start - right.start);
}

/**
 * The properties Stimulus generates for a logical CSS class name.
 *
 * `static classes = ['loading']` does not declare a CSS class called loading.
 * It declares a slot the template fills through `data-<identifier>-loading-class`,
 * read back through these. That indirection is the reason a logical name is
 * worth telling apart from an ordinary class attribute.
 */
export function stimulusClassProperties(name: string): readonly string[] {
  const stem = name.replace(/[_-](\w|$)/g, (_, letter: string) => letter.toUpperCase());
  return [`${stem}Class`, `${stem}Classes`, `has${stem.charAt(0).toUpperCase()}${stem.slice(1)}Class`];
}

/**
 * The type and default of one value declaration.
 *
 * Two forms are legal: `url: String` names only the type, and
 * `count: { type: Number, default: 1 }` supplies both. The default is taken as
 * written, since showing the source text says more than a parsed
 * approximation and cannot misreport it.
 */
function valueShape(source: string, tokens: readonly JsToken[], at: number,
  limit: number): { type?: string; defaultText?: string } {
  const first = tokens[at];
  if (first === undefined || at >= limit) { return {}; }
  if (first.text !== '{') {
    // A name that is not one of the five constructors is a variable holding
    // one. Which it holds cannot be read here, so no type is claimed.
    return STIMULUS_VALUE_TYPES.includes(first.text) ? { type: first.text } : {};
  }

  const close = closingToken(tokens, at);
  if (close < 0) { return {}; }
  const shape: { type?: string; defaultText?: string } = {};
  for (let i = at + 1; i < close; i++) {
    const key = tokens[i]!;
    if (key.kind !== 'name' || tokens[i + 1]?.text !== ':') { continue; }
    const value = tokens[i + 2];
    if (value === undefined) { break; }
    if (key.text === 'type' && STIMULUS_VALUE_TYPES.includes(value.text)) { shape.type = value.text; }
    if (key.text === 'default') {
      // A default may be an array or object literal, so the whole expression
      // is taken verbatim rather than just its first token.
      const nested = ['{', '['].includes(value.text) ? closingToken(tokens, i + 2) : -1;
      shape.defaultText = source.slice(value.start, nested >= 0 ? tokens[nested]!.end : value.end);
    }
    if (['{', '[', '('].includes(value.text)) {
      const nested = closingToken(tokens, i + 2);
      if (nested >= 0) { i = nested; continue; }
    }
    i += 2;
  }
  return shape;
}

export interface CallbackOwner {
  readonly callback: StimulusMember;
  readonly declaration: StimulusMember;
  readonly kind: 'value' | 'target';
  /** What Stimulus calls it for. */
  readonly reason: 'changed' | 'connected' | 'disconnected';
}

/**
 * Callback methods paired with the declaration that causes them to run.
 *
 * `urlValueChanged()` is never called by any code in the project: Stimulus
 * finds it by name because `url` is a declared value. Nothing links the two,
 * so a declaration renamed without its callback leaves a method that is simply
 * never called again, and nothing reports it.
 */
export function stimulusCallbackOwners(source: StimulusSource): readonly CallbackOwner[] {
  const suffixes: readonly [string, CallbackOwner['kind'], CallbackOwner['reason']][] = [
    ['ValueChanged', 'value', 'changed'],
    ['TargetConnected', 'target', 'connected'],
    ['TargetDisconnected', 'target', 'disconnected'],
  ];

  return source.memberCallbacks.flatMap((callback) => {
    for (const [suffix, kind, reason] of suffixes) {
      if (!callback.name.endsWith(suffix)) { continue; }
      const stem = callback.name.slice(0, -suffix.length);
      const declared = kind === 'value' ? source.values : source.targets;
      const declaration = declared.find((member) => member.name === stem);
      // A callback naming nothing declared is left alone: it may belong to an
      // inherited declaration, which this parser deliberately cannot see.
      return declaration ? [{ callback, declaration, kind, reason }] : [];
    }
    return [];
  });
}

/**
 * Every in-controller reference to a declared target, value or class:
 * generated `this.*` property accesses plus matching lifecycle callbacks
 * (`xTargetConnected`, `xTargetDisconnected`, `xValueChanged`).
 */
export function stimulusMemberUseRanges(info: StimulusSource, kind: 'target' | 'value' | 'class',
  name: string): readonly OffsetRange[] {
  const properties = kind === 'target' ? stimulusTargetProperties(name)
    : kind === 'value' ? stimulusValueProperties(name) : stimulusClassProperties(name);
  const callbacks = kind === 'target' ? [`${name}TargetConnected`, `${name}TargetDisconnected`]
    : kind === 'value' ? [`${name}ValueChanged`] : [];
  return [
    ...info.accesses.filter((member) => member.receiver === undefined && properties.includes(member.name)),
    ...info.memberCallbacks.filter((member) => callbacks.includes(member.name)),
  ].map((member) => member.range);
}

export { stimulusControllerContextAt, type StimulusControllerContext } from './stimulusContext.js';
