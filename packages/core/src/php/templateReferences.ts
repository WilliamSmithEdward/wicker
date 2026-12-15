/**
 * Finding the places PHP names a Twig template.
 *
 * This is the controller half of the bridge. A Symfony controller refers to
 * its template as a bare string, so without this the editor sees an ordinary
 * string literal and the connection is invisible.
 *
 * It walks the token stream from the lexer rather than building a syntax
 * tree. What is needed here is shallow, a call and its arguments, and a token
 * walk is enough to get it exactly right while staying small. Broader PHP
 * features will want a real tree; the lexer is shared either way.
 *
 * Positions are returned as character offsets rather than line and column
 * pairs. The editor layer converts them using the document's own line index,
 * which keeps UTF-16 arithmetic where the document lives.
 */

import { significantTokens, type PhpToken } from './lexer.js';

/** A half-open character range within the scanned source. */
export interface OffsetRange {
  readonly start: number;
  readonly end: number;
}

export type TemplateReferenceKind =
  | 'render'
  | 'renderView'
  | 'renderBlock'
  | 'renderBlockView'
  | 'renderForm'
  | 'stream'
  | 'template-attribute'
  | 'component-attribute';

/** Method names that take a template name as their first argument. */
const RENDER_METHODS: ReadonlyMap<string, TemplateReferenceKind> = new Map([
  ['render', 'render'],
  ['renderview', 'renderView'],
  ['renderblock', 'renderBlock'],
  ['renderblockview', 'renderBlockView'],
  ['renderform', 'renderForm'],
  ['stream', 'stream'],
]);

/** Matched on the trailing segment, so a fully qualified attribute also counts. */
const TEMPLATE_ATTRIBUTES: ReadonlySet<string> = new Set(['template']);

/** Symfony UX component attributes whose second parameter (`template:`) names a template. */
const COMPONENT_ATTRIBUTES: ReadonlySet<string> = new Set(['astwigcomponent', 'aslivecomponent']);

const TEMPLATE_ARGUMENT_NAMES: ReadonlySet<string> = new Set(['view', 'template', 'name']);

const BLOCK_ARGUMENT_NAMES: ReadonlySet<string> = new Set(['block']);

const COMPONENT_TEMPLATE_ARGUMENT_NAMES: ReadonlySet<string> = new Set(['template']);

/** Quick pre-check: skip tokenizing PHP files that mention no render method or template attribute. */
const POSSIBLE_TEMPLATE_REFERENCE = /render|stream|template|astwigcomponent|aslivecomponent/i;

const CONTEXT_ARGUMENT_NAMES: ReadonlySet<string> = new Set([
  'parameters',
  'context',
  'variables',
  'data',
]);

const TYPE_KEYWORDS: ReadonlySet<string> = new Set(['class', 'interface', 'trait', 'enum']);

export interface TemplateReference {
  readonly templateName: string;
  /** Offsets of the name itself, inside the quotes. */
  readonly nameRange: OffsetRange;
  /** Offsets of the whole call or attribute, for code lens placement. */
  readonly range: OffsetRange;
  readonly kind: TemplateReferenceKind;
  readonly contextKeys: readonly string[];
  /**
   * True when a context argument was present but not a literal array, so the
   * key list is known to be incomplete and must not drive a diagnostic.
   */
  readonly contextIsDynamic: boolean;
  /** Receiver variable or property for a method call, e.g. `this` or `twig`. */
  readonly receiver: string | undefined;
  readonly className: string | undefined;
  readonly methodName: string | undefined;
  /** Literal block name passed to `renderBlock()` or `renderBlockView()`. */
  readonly blockName?: string;
}

export interface TemplateReferenceScan {
  readonly references: readonly TemplateReference[];
  /**
   * True when the source could not be read at all. The lexer is forgiving by
   * design, so this is reserved for a genuine failure rather than for a file
   * that is merely mid-edit.
   */
  readonly parseFailed: boolean;
}

/** Tracks which class and method the walk is currently inside. */
interface Scope {
  readonly className: string | undefined;
  readonly methodName: string | undefined;
  /** Brace depth at which this scope was entered. */
  readonly depth: number;
}

export function scanTemplateReferences(source: string): TemplateReferenceScan {
  if (!POSSIBLE_TEMPLATE_REFERENCE.test(source)) {
    return { references: [], parseFailed: false };
  }
  let tokens: readonly PhpToken[];
  try {
    tokens = significantTokens(source);
  } catch {
    return { references: [], parseFailed: true };
  }

  const references: TemplateReference[] = [];
  const brackets = buildPhpBrackets(tokens);
  const decoratedMethods = new Map<number, string | undefined>();
  const decoratedClasses = new Map<number, string | undefined>();

  let namespaceName: string | undefined;
  let depth = 0;
  const scopes: Scope[] = [];
  let pendingClass: string | undefined;
  let pendingMethod: string | undefined;

  const currentClass = (): string | undefined => scopes.at(-1)?.className;
  const currentMethod = (): string | undefined => scopes.at(-1)?.methodName;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) {
      continue;
    }

    if (token.kind === 'punctuation') {
      if (token.text === '{') {
        depth += 1;
        if (pendingClass !== undefined || pendingMethod !== undefined) {
          scopes.push({
            className: pendingClass ?? currentClass(),
            methodName: pendingMethod,
            depth,
          });
          pendingClass = undefined;
          pendingMethod = undefined;
        }
        continue;
      }
      if (token.text === '}') {
        while (scopes.length > 0 && (scopes.at(-1)?.depth ?? 0) >= depth) {
          scopes.pop();
        }
        depth -= 1;
        continue;
      }
      if (token.text === ';') {
        // An abstract or interface method never opens a brace.
        pendingMethod = undefined;
        continue;
      }
    }

    if (token.kind === 'identifier') {
      const keyword = token.text.toLowerCase();

      if (keyword === 'namespace') {
        const name = readQualifiedName(tokens, index + 1);
        if (name.text.length > 0) {
          namespaceName = name.text;
          index = name.nextIndex - 1;
        }
        continue;
      }

      if (TYPE_KEYWORDS.has(keyword)) {
        const prev = tokens[index - 1]?.text;
        const next = tokens[index + 1];
        const isAnonymousClass = keyword === 'class' && (
          prev?.toLowerCase() === 'new' ||
          (prev?.toLowerCase() === 'readonly' && tokens[index - 2]?.text.toLowerCase() === 'new')
        );
        // `Foo::class` and `new class extends Base` are not named declarations.
        if (!isAnonymousClass && next?.kind === 'identifier' && prev !== '::') {
          pendingClass =
            namespaceName === undefined ? next.text : `${namespaceName}\\${next.text}`;
          index += 1;
        }
        continue;
      }

      if (keyword === 'function') {
        const next = tokens[index + 1];
        if (next?.kind === 'identifier') {
          pendingMethod = next.text;
          index += 1;
        }
        continue;
      }
    }

    // `$receiver->method(`, `$this->twig->method(`, `$this->getTwig()->method(`, or nullsafe `?->`
    if (token.kind === 'operator' && (token.text === '->' || token.text === '?->')) {
      const method = tokens[index + 1];
      const open = tokens[index + 2];

      if (method?.kind === 'identifier' && open?.text === '(') {
        const kind = RENDER_METHODS.get(method.text.toLowerCase());
        if (kind !== undefined) {
          const { receiver, rangeStart } = readReceiver(tokens, index, brackets);
          const reference = readCall(tokens, index + 2, brackets, {
            kind,
            receiver,
            className: currentClass(),
            methodName: currentMethod(),
            rangeStart,
          });
          if (reference !== undefined) {
            references.push(reference);
          }
        }
      }
      continue;
    }

    if (token.kind === 'attribute-open') {
      const found = readAttributes(
        tokens, index, brackets, namespaceName, currentClass(), currentMethod(), decoratedMethods, decoratedClasses,
      );
      for (const reference of found) {
        references.push(reference);
      }
      continue;
    }
  }

  return { references, parseFailed: false };
}

interface CallContext {
  readonly kind: TemplateReferenceKind;
  readonly receiver: string | undefined;
  readonly className: string | undefined;
  readonly methodName: string | undefined;
  readonly rangeStart: number;
}

/**
 * Reads the receiver and start offset of a `->` / `?->` render call.
 *
 * Supports direct calls (`$this->render`), property chains (`$this->twig->render`),
 * and call chains (`$this->getTwig()->render`).
 */
function readReceiver(
  tokens: readonly PhpToken[],
  arrowIndex: number,
  brackets: PhpBrackets,
): { receiver: string | undefined; rangeStart: number } {
  const prev = tokens[arrowIndex - 1];
  if (prev === undefined) {
    return { receiver: undefined, rangeStart: tokens[arrowIndex]?.start ?? 0 };
  }
  const receiver =
    prev.kind === 'variable' ? prev.text.slice(1)
    : prev.kind === 'identifier' ? prev.text
    : undefined;

  let cursor = arrowIndex - 1;
  while (cursor > 0) {
    const current = tokens[cursor];
    if (current?.text === ')') {
      const open = brackets.backward[cursor] ?? -1;
      if (open <= 0) { break; }
      cursor = open - 1;
      continue;
    }
    const op = tokens[cursor - 1];
    const lhs = tokens[cursor - 2];
    if ((op?.text === '->' || op?.text === '?->' || op?.text === '::') &&
      (lhs?.kind === 'variable' || lhs?.kind === 'identifier' || lhs?.text === ')')) {
      cursor -= 2;
      continue;
    }
    break;
  }

  return { receiver, rangeStart: tokens[cursor]?.start ?? prev.start };
}

/** Reads a call's arguments, starting at the index of its opening paren. */
function readCall(
  tokens: readonly PhpToken[],
  openIndex: number,
  brackets: PhpBrackets,
  context: CallContext,
): TemplateReference | undefined {
  const closeIndex = brackets.forward[openIndex] ?? -1;
  if (closeIndex === -1) {
    return undefined;
  }

  const args = splitArguments(tokens, openIndex + 1, closeIndex);
  const takesBlock = context.kind === 'renderBlock' || context.kind === 'renderBlockView';
  const read = readTemplateArguments(tokens, args, brackets, takesBlock);
  if (read === undefined) {
    return undefined;
  }
  const { literal, contextInfo, blockName } = read;

  const closeToken = tokens[closeIndex];

  return {
    templateName: literal.value ?? '',
    nameRange: { start: literal.contentStart ?? literal.start, end: literal.contentEnd ?? literal.end },
    range: { start: context.rangeStart, end: closeToken?.end ?? literal.end },
    kind: context.kind,
    contextKeys: contextInfo.keys,
    contextIsDynamic: contextInfo.dynamic,
    receiver: context.receiver,
    className: context.className,
    methodName: context.methodName,
    ...(blockName === undefined ? {} : { blockName }),
  };
}

/**
 * The template literal and the context keys of an argument list.
 *
 * A render call and a `#[Template]` attribute take the same two arguments,
 * by position or by name, so both readers share this and differ only in
 * where the call's own range starts and ends. `renderBlock()` and
 * `renderBlockView()` insert the block name in slot 1, shifting the context
 * array to slot 2.
 */
function readTemplateArguments(
  tokens: readonly PhpToken[],
  args: readonly Argument[],
  brackets: PhpBrackets,
  takesBlock: boolean,
): { literal: PhpToken; contextInfo: ContextInfo; blockName?: string } | undefined {
  const templateArg = selectArgument(args, 0, TEMPLATE_ARGUMENT_NAMES);
  if (templateArg === undefined) {
    return undefined;
  }

  const literal = readSoleString(tokens, templateArg.start, templateArg.end);
  if (literal === undefined) {
    return undefined;
  }

  let blockName: string | undefined;
  if (takesBlock) {
    const blockArg = selectArgument(args, 1, BLOCK_ARGUMENT_NAMES);
    const blockLiteral = blockArg === undefined ? undefined : readSoleString(tokens, blockArg.start, blockArg.end);
    blockName = blockLiteral?.value;
  }

  const contextArg = selectArgument(args, takesBlock ? 2 : 1, CONTEXT_ARGUMENT_NAMES);
  const contextInfo =
    contextArg === undefined
      ? { keys: [], dynamic: false }
      : readContextKeys(tokens, contextArg.start, contextArg.end, brackets);
  return { literal, contextInfo, ...(blockName === undefined ? {} : { blockName }) };
}

/**
 * Reads `#[Template('...')]`, `#[AsTwigComponent(..., template: '...')]`, and
 * `#[AsLiveComponent(..., template: '...')]`, including multi-attribute groups
 * such as `#[Route('/x'), Template('a.html.twig')]`.
 */
function readAttributes(
  tokens: readonly PhpToken[],
  openIndex: number,
  brackets: PhpBrackets,
  namespaceName: string | undefined,
  className: string | undefined,
  methodName: string | undefined,
  decoratedMethods: Map<number, string | undefined>,
  decoratedClasses: Map<number, string | undefined>,
): TemplateReference[] {
  const closeIndex = brackets.forward[openIndex] ?? -1;
  if (closeIndex === -1) {
    return [];
  }

  const segments = splitArguments(tokens, openIndex + 1, closeIndex);
  const single = segments.length === 1;
  const results: TemplateReference[] = [];

  for (const segment of segments) {
    const name = readQualifiedName(tokens, segment.start);
    if (name.text.length === 0) {
      continue;
    }
    const lastSegment = (name.text.split('\\').pop() ?? name.text).toLowerCase();
    const isTemplate = TEMPLATE_ATTRIBUTES.has(lastSegment);
    const isComponent = !isTemplate && COMPONENT_ATTRIBUTES.has(lastSegment);
    if (!isTemplate && !isComponent) {
      continue;
    }

    const parenIndex = name.nextIndex;
    if (tokens[parenIndex]?.text !== '(') {
      continue;
    }
    const argsClose = brackets.forward[parenIndex] ?? -1;
    if (argsClose === -1 || argsClose >= segment.end) {
      continue;
    }

    const args = splitArguments(tokens, parenIndex + 1, argsClose);
    const range: OffsetRange = single
      ? { start: tokens[openIndex]?.start ?? 0, end: tokens[closeIndex]?.end ?? 0 }
      : { start: tokens[segment.start]?.start ?? 0, end: tokens[argsClose]?.end ?? 0 };

    if (isTemplate) {
      const read = readTemplateArguments(tokens, args, brackets, false);
      if (read === undefined) {
        continue;
      }
      const { literal, contextInfo } = read;
      results.push({
        templateName: literal.value ?? '',
        nameRange: { start: literal.contentStart ?? literal.start, end: literal.contentEnd ?? literal.end },
        range,
        kind: 'template-attribute',
        contextKeys: contextInfo.keys,
        contextIsDynamic: contextInfo.dynamic,
        receiver: undefined,
        className,
        // An attribute is written above the method it decorates, so that method
        // has not been entered yet. Look ahead for it instead.
        methodName: findDecoratedMethod(tokens, closeIndex + 1, brackets, decoratedMethods) ?? methodName,
      });
    } else {
      // AsTwigComponent / AsLiveComponent take `(?string $name = null, string|FromMethod|null $template = null, ...)`.
      const templateArg = selectArgument(args, 1, COMPONENT_TEMPLATE_ARGUMENT_NAMES);
      const literal = templateArg === undefined ? undefined : readSoleString(tokens, templateArg.start, templateArg.end);
      if (literal === undefined) {
        continue;
      }
      results.push({
        templateName: literal.value ?? '',
        nameRange: { start: literal.contentStart ?? literal.start, end: literal.contentEnd ?? literal.end },
        range,
        kind: 'component-attribute',
        contextKeys: [],
        contextIsDynamic: false,
        receiver: undefined,
        className: findDecoratedClass(tokens, closeIndex + 1, namespaceName, brackets, decoratedClasses) ?? className,
        methodName: undefined,
      });
    }
  }

  return results;
}

/** The class a class-level attribute decorates, scanning past modifiers and further attributes. */
function findDecoratedClass(
  tokens: readonly PhpToken[],
  start: number,
  namespaceName: string | undefined,
  brackets: PhpBrackets,
  memo: Map<number, string | undefined>,
): string | undefined {
  if (memo.has(start)) {
    return memo.get(start);
  }
  const visited: number[] = [start];
  let resolved: string | undefined;
  for (let index = start; index < tokens.length; index += 1) {
    if (memo.has(index)) {
      resolved = memo.get(index);
      break;
    }
    const token = tokens[index];
    if (token === undefined) {
      break;
    }
    if (token.kind === 'attribute-open') {
      const close = brackets.forward[index] ?? -1;
      if (close === -1) {
        break;
      }
      visited.push(close + 1);
      index = close;
      continue;
    }
    if (token.kind === 'identifier') {
      const keyword = token.text.toLowerCase();
      if (keyword === 'final' || keyword === 'abstract' || keyword === 'readonly') {
        continue;
      }
      if (keyword === 'class') {
        const name = tokens[index + 1];
        if (name?.kind === 'identifier') {
          resolved = namespaceName === undefined ? name.text : `${namespaceName}\\${name.text}`;
        }
      }
      break;
    }
    break;
  }
  for (const position of visited) {
    memo.set(position, resolved);
  }
  return resolved;
}

/** Modifiers that may sit between an attribute and the `function` it decorates. */
const METHOD_MODIFIERS: ReadonlySet<string> = new Set([
  'public',
  'protected',
  'private',
  'static',
  'final',
  'abstract',
  'readonly',
]);

/**
 * The method an attribute decorates, by scanning forward past any modifiers
 * and any further attribute groups.
 *
 * Returns undefined when the attribute decorates something that is not a
 * method, such as a class or a property, so those do not borrow a name.
 */
function findDecoratedMethod(
  tokens: readonly PhpToken[],
  start: number,
  brackets: PhpBrackets,
  memo: Map<number, string | undefined>,
): string | undefined {
  if (memo.has(start)) {
    return memo.get(start);
  }
  const visited: number[] = [start];
  let resolved: string | undefined;
  for (let index = start; index < tokens.length; index += 1) {
    if (memo.has(index)) {
      resolved = memo.get(index);
      break;
    }
    const token = tokens[index];
    if (token === undefined) {
      break;
    }

    if (token.kind === 'attribute-open') {
      const close = brackets.forward[index] ?? -1;
      if (close === -1) {
        break;
      }
      visited.push(close + 1);
      index = close;
      continue;
    }

    if (token.kind === 'identifier') {
      const keyword = token.text.toLowerCase();
      if (METHOD_MODIFIERS.has(keyword)) {
        continue;
      }
      if (keyword === 'function') {
        const name = tokens[index + 1];
        resolved = name?.kind === 'identifier' ? name.text : undefined;
      }
      break;
    }

    break;
  }
  for (const position of visited) {
    memo.set(position, resolved);
  }
  return resolved;
}

interface Argument {
  /** Token index of the first token, inclusive. */
  readonly start: number;
  /** Token index just past the last token. */
  readonly end: number;
  /** Present when written as `name: value`. */
  readonly name: string | undefined;
  /** Token index of the value, past any `name:` prefix. */
  readonly valueStart: number;
}

/** Splits an argument list at top-level commas. */
function splitArguments(
  tokens: readonly PhpToken[],
  start: number,
  end: number,
): readonly Argument[] {
  const args: Argument[] = [];
  let depth = 0;
  let cursor = start;

  const push = (stop: number): void => {
    if (stop > cursor) {
      args.push(describeArgument(tokens, cursor, stop));
    }
    cursor = stop + 1;
  };

  for (let index = start; index < end; index += 1) {
    const text = tokens[index]?.text ?? '';
    if (text === '(' || text === '[' || text === '{' || text === '#[') {
      depth += 1;
    } else if (text === ')' || text === ']' || text === '}') {
      depth = Math.max(0, depth - 1);
    } else if (text === ',' && depth === 0) {
      push(index);
    }
  }
  push(end);

  return args;
}

/** Detects the `name:` prefix of a PHP 8 named argument. */
function describeArgument(tokens: readonly PhpToken[], start: number, end: number): Argument {
  const first = tokens[start];
  const second = tokens[start + 1];

  // `name:` but not `Foo::BAR`, which the lexer emits as a single `::` token.
  if (first?.kind === 'identifier' && second?.text === ':') {
    return { start, end, name: first.text, valueStart: start + 2 };
  }
  return { start, end, name: undefined, valueStart: start };
}

/**
 * Picks an argument by position or by name.
 *
 * A named argument anywhere in the list wins over the positional slot, which
 * is what PHP itself does.
 */
function selectArgument(
  args: readonly Argument[],
  position: number,
  acceptedNames: ReadonlySet<string>,
): { start: number; end: number } | undefined {
  for (const arg of args) {
    if (arg.name !== undefined && acceptedNames.has(arg.name.toLowerCase())) {
      return { start: arg.valueStart, end: arg.end };
    }
  }

  const positional = args.filter((arg) => arg.name === undefined);
  const candidate = positional[position];
  return candidate === undefined ? undefined : { start: candidate.valueStart, end: candidate.end };
}

/**
 * The string token that is the whole of a span.
 *
 * Requiring it to be the only token is what rejects `'a' . $b` and
 * `$template`: a concatenation's leading fragment is not the template name,
 * and reporting it would be a confident wrong answer.
 */
function readSoleString(
  tokens: readonly PhpToken[],
  start: number,
  end: number,
): PhpToken | undefined {
  if (end - start !== 1) {
    return undefined;
  }
  const token = tokens[start];
  return token?.kind === 'string' ? token : undefined;
}

interface ContextInfo {
  readonly keys: readonly string[];
  readonly dynamic: boolean;
}

/**
 * Reads the statically known keys of a context array.
 *
 * A spread, a computed key, or a non-array argument means the real key set is
 * larger than what is visible, which is recorded so a later unknown-variable
 * check stays quiet rather than reporting a false error.
 */
function readContextKeys(
  tokens: readonly PhpToken[],
  start: number,
  end: number,
  brackets: PhpBrackets,
): ContextInfo {
  const open = tokens[start];
  if (open?.text !== '[' || (brackets.forward[start] ?? -1) !== end - 1) {
    // Not a literal array: `$params`, `array(...)`, a method call, anything.
    return { keys: [], dynamic: true };
  }

  const entries = splitArguments(tokens, start + 1, end - 1);
  const keys: string[] = [];
  let dynamic = false;

  for (const entry of entries) {
    const first = tokens[entry.start];
    const second = tokens[entry.start + 1];

    if (first?.text === '...') {
      dynamic = true;
      continue;
    }
    if (first?.kind !== 'string' || second?.text !== '=>') {
      // A computed key, or a list-style entry with no key at all.
      dynamic = true;
      continue;
    }
    keys.push(first.value ?? '');
  }

  return { keys, dynamic };
}

/** Reads `Foo\Bar` or `\Foo\Bar`, returning the name and where it ended. */
function readQualifiedName(
  tokens: readonly PhpToken[],
  start: number,
): { text: string; nextIndex: number } {
  let index = start;
  let text = '';

  if (tokens[index]?.text === '\\') {
    index += 1;
  }

  while (index < tokens.length) {
    const token = tokens[index];
    if (token?.kind !== 'identifier') {
      break;
    }
    text += token.text;
    index += 1;

    if (tokens[index]?.text === '\\') {
      text += '\\';
      index += 1;
      continue;
    }
    break;
  }

  return { text, nextIndex: index };
}

interface PhpBrackets {
  readonly forward: Int32Array;
  readonly backward: Int32Array;
}

/** Precomputes matching `(`, `[`, `#[`, `{` bracket pairs in strictly O(N). */
function buildPhpBrackets(tokens: readonly PhpToken[]): PhpBrackets {
  const forward = new Int32Array(tokens.length).fill(-1);
  const backward = new Int32Array(tokens.length).fill(-1);
  const parens: number[] = [];
  const squares: number[] = [];
  const braces: number[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const text = tokens[index]?.text ?? '';
    if (text === '(') {
      parens.push(index);
    } else if (text === ')') {
      const open = parens.pop();
      if (open !== undefined) { forward[open] = index; backward[index] = open; }
    } else if (text === '[' || text === '#[') {
      squares.push(index);
    } else if (text === ']') {
      const open = squares.pop();
      if (open !== undefined) { forward[open] = index; backward[index] = open; }
    } else if (text === '{') {
      braces.push(index);
    } else if (text === '}') {
      const open = braces.pop();
      if (open !== undefined) { forward[open] = index; backward[index] = open; }
    }
  }
  return { forward, backward };
}
