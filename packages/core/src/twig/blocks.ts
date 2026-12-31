import type { OffsetRange } from '../php/templateReferences.js';
import { rememberLast } from '../util/rememberLast.js';
import { tokenizeTwigExpression } from './expressionLexer.js';
import { lexTwigRegions } from './twigLexer.js';

/** A `{% block %}` a template declares. */
export interface TwigBlock {
  readonly name: string;
  readonly nameRange: OffsetRange;
  /** Offset of the optional matching block name inside `{% endblock name %}`. */
  readonly endNameRange?: OffsetRange;
  /** From the opening tag to the end of its `endblock`, or of the tag alone in the inline form. */
  readonly range: OffsetRange;
  /** How many blocks enclose this one. */
  readonly depth: number;
  /** The template an enclosing `{% embed %}` names, when the block sits inside one; empty when that name is not literal. */
  readonly embed?: string;
  /** The component an enclosing `{% component %}` names, when the block overrides a component slot; empty when dynamic. */
  readonly component?: string;
}

/** A literal `block('name')` or `block('name', _self)` call targeting a block on this template chain. */
export interface TwigBlockCall {
  readonly name: string;
  readonly range: OffsetRange;
}

/** An `{% embed %}` and the template it takes its blocks from. */
export interface TwigEmbed {
  /** Empty when the template is named at runtime. */
  readonly template: string;
  /** From the opening tag to the end of `endembed`, or of the source when it is still open. */
  readonly range: OffsetRange;
}

/** A `{% component 'Name' %} ... {% endcomponent %}` tag span. */
export interface TwigComponentTag {
  /** Empty when the component is named at runtime. */
  readonly component: string;
  /** From the opening tag to the end of `endcomponent`, or of the source when still open. */
  readonly range: OffsetRange;
}

/** A `{% use %}` directive and any `with block as alias` block renames it declares. */
export interface TwigUseClause {
  readonly template: string;
  /** Maps original block name -> local alias declared by `with original as alias`. */
  readonly aliases: ReadonlyMap<string, string>;
}

interface Structure {
  readonly blocks: readonly TwigBlock[];
  readonly embeds: readonly TwigEmbed[];
  readonly componentTags: readonly TwigComponentTag[];
  readonly blockCalls: readonly string[];
  readonly blockCallRanges: readonly TwigBlockCall[];
  readonly dynamicBlockCall: boolean;
  readonly selfFormTheme: boolean;
  readonly uses: readonly TwigUseClause[];
  readonly hasDynamicUse: boolean;
}
type Frame =
  | { readonly kind: 'block'; readonly name: string; readonly nameRange: OffsetRange; readonly start: number; readonly depth: number; readonly embed?: string; readonly component?: string }
  | { readonly kind: 'embed'; readonly template: string; readonly start: number }
  | { readonly kind: 'component'; readonly component: string; readonly start: number };

const structure = rememberLast(parse);

/**
 * The blocks a template declares, in source order.
 *
 * Nesting is kept, because a child may override a nested block as well as
 * the one around it, and a block inside `{% embed %}` or `{% component %}`
 * belongs to the target template/component chain rather than this one's.
 */
export function twigBlocks(source: string): readonly TwigBlock[] { return structure(source).blocks; }

export function twigEmbeds(source: string): readonly TwigEmbed[] { return structure(source).embeds; }

export function twigComponentTags(source: string): readonly TwigComponentTag[] { return structure(source).componentTags; }

/**
 * Block names queried or rendered via `block('name')` or `block('name', _self)`.
 *
 * A parent layout can leave an optional block undeclared and test
 * `{% if block('demo_title') is defined %}`, and a child template can consume
 * a helper block of its own via `block('helper')`. Recognizing these prevents
 * false unknown-block warnings without altering real block definitions.
 */
export function twigBlockCalls(source: string): readonly string[] { return structure(source).blockCalls; }

/** Exact inner-string ranges of literal `block('name')` / `block('name', _self)` calls. */
export function twigBlockCallRanges(source: string): readonly TwigBlockCall[] { return structure(source).blockCallRanges; }

/** True when the template calls `block(expr)` on itself with a non-literal block name. */
export function hasDynamicBlockCall(source: string): boolean { return structure(source).dynamicBlockCall; }

/** True when the template declares `{% form_theme ... _self %}` outside verbatim. */
export function hasSelfFormTheme(source: string): boolean { return structure(source).selfFormTheme; }

/** Literal `{% use %}` directives with any `with block as alias` renames, plus whether any dynamic `use` appeared. */
export function twigUseClauses(source: string): { readonly uses: readonly TwigUseClause[]; readonly dynamic: boolean } {
  const s = structure(source);
  return { uses: s.uses, dynamic: s.hasDynamicUse };
}

function parse(source: string): Structure {
  const blocks: TwigBlock[] = [];
  const embeds: TwigEmbed[] = [];
  const componentTags: TwigComponentTag[] = [];
  const blockCallSet = new Set<string>();
  const blockCallRanges: TwigBlockCall[] = [];
  const uses: TwigUseClause[] = [];
  let dynamicBlockCall = false;
  let selfFormTheme = false;
  let hasDynamicUse = false;
  const frames: Frame[] = [];
  let verbatim = false;
  for (const region of lexTwigRegions(source)) {
    if (region.kind === 'expression') {
      if (verbatim) { continue; }
      const hit = source.indexOf('block', region.innerStart);
      if (hit === -1 || hit >= region.innerEnd) { continue; }
      if (collectBlockCalls(tokenizeTwigExpression(source, region.innerStart, region.innerEnd), blockCallSet, blockCallRanges)) {
        dynamicBlockCall = true;
      }
      continue;
    }
    if (region.kind !== 'statement') { continue; }
    const tokens = tokenizeTwigExpression(source, region.innerStart, region.innerEnd);
    const tag = tokens[0];
    if (tag?.kind !== 'name') { continue; }
    if (tag.value === 'verbatim') { verbatim = true; continue; }
    if (tag.value === 'endverbatim') { verbatim = false; continue; }
    if (verbatim) { continue; }

    if (collectBlockCalls(tokens, blockCallSet, blockCallRanges)) {
      dynamicBlockCall = true;
    }

    if (tag.value === 'form_theme') {
      if (tokens.slice(1).some((token) => token.kind === 'name' && token.value === '_self')) {
        selfFormTheme = true;
      }
    } else if (tag.value === 'use') {
      const tpl = tokens[1];
      const quote = tpl?.kind === 'string' ? tpl.value[0] : undefined;
      if (tpl === undefined || (quote !== "'" && quote !== '"') || tpl.value.length < 3 ||
        tpl.value[tpl.value.length - 1] !== quote || (quote === '"' && tpl.value.includes('#{'))) {
        hasDynamicUse = true;
      } else {
        const aliases = new Map<string, string>();
        if (tokens[2]?.kind === 'name' && tokens[2].value === 'with') {
          for (let i = 3; i + 2 < tokens.length; i++) {
            const orig = tokens[i];
            const asKw = tokens[i + 1];
            const alias = tokens[i + 2];
            if (orig?.kind === 'name' && asKw?.kind === 'name' && asKw.value === 'as' && alias?.kind === 'name') {
              aliases.set(orig.value, alias.value);
              i += 2;
            }
          }
        }
        uses.push({ template: tpl.value.slice(1, -1), aliases });
      }
    } else if (tag.value === 'block') {
      const name = tokens[1];
      if (name?.kind !== 'name') { continue; }
      let embed: string | undefined;
      let component: string | undefined;
      let depth = 0;
      for (const frame of frames) {
        if (frame.kind === 'embed') { embed = frame.template; component = undefined; }
        else if (frame.kind === 'component') { component = frame.component; embed = undefined; }
        else { depth += 1; }
      }
      const block = {
        name: name.value,
        nameRange: { start: name.start, end: name.end },
        depth,
        ...(embed === undefined ? {} : { embed }),
        ...(component === undefined ? {} : { component }),
      };
      // The inline form carries its content in the tag and has no endblock.
      if (tokens.length > 2) { blocks.push({ ...block, range: { start: region.start, end: region.end } }); }
      else { frames.push({ kind: 'block', ...block, start: region.start }); }
    } else if (tag.value === 'endblock') {
      const index = lastIndex(frames, 'block');
      if (index === -1) { continue; }
      const [frame] = frames.splice(index, 1) as [Extract<Frame, { kind: 'block' }>];
      const endToken = tokens[1];
      const endNameRange = endToken?.kind === 'name' && endToken.value === frame.name
        ? { start: endToken.start, end: endToken.end }
        : undefined;
      blocks.push(closed(frame, region.end, endNameRange));
    } else if (tag.value === 'embed') {
      const name = tokens[1];
      frames.push({ kind: 'embed', template: name?.kind === 'string' ? name.value.slice(1, -1) : '', start: region.start });
    } else if (tag.value === 'endembed') {
      const index = lastIndex(frames, 'embed');
      if (index === -1) { continue; }
      const [frame] = frames.splice(index, 1) as [Extract<Frame, { kind: 'embed' }>];
      embeds.push({ template: frame.template, range: { start: frame.start, end: region.end } });
    } else if (tag.value === 'component') {
      const name = tokens[1];
      const literal = name?.kind === 'string' && name.value.length >= 2 && name.value[0] === name.value[name.value.length - 1]
        && !name.value.includes('#{')
        ? name.value.slice(1, -1) : '';
      frames.push({ kind: 'component', component: literal, start: region.start });
    } else if (tag.value === 'endcomponent') {
      const index = lastIndex(frames, 'component');
      if (index === -1) { continue; }
      const [frame] = frames.splice(index, 1) as [Extract<Frame, { kind: 'component' }>];
      componentTags.push({ component: frame.component, range: { start: frame.start, end: region.end } });
    }
  }
  for (const frame of frames) {
    if (frame.kind === 'block') { blocks.push(closed(frame, source.length)); }
    else if (frame.kind === 'embed') { embeds.push({ template: frame.template, range: { start: frame.start, end: source.length } }); }
    else { componentTags.push({ component: frame.component, range: { start: frame.start, end: source.length } }); }
  }
  blocks.sort((left, right) => left.range.start - right.range.start);
  embeds.sort((left, right) => left.range.start - right.range.start);
  componentTags.sort((left, right) => left.range.start - right.range.start);
  return { blocks, embeds, componentTags, blockCalls: [...blockCallSet], blockCallRanges, dynamicBlockCall, selfFormTheme, uses, hasDynamicUse };
}

/** Collects literal `block('name')` calls and returns true if any dynamic `block(expr)` call appeared. */
function collectBlockCalls(
  tokens: readonly { kind: string; value: string; start: number; end: number }[],
  into: Set<string>,
  rangesInto: TwigBlockCall[],
): boolean {
  let hasBlock = false;
  for (let i = 0; i + 2 < tokens.length; i++) {
    if (tokens[i]!.kind === 'name' && tokens[i]!.value === 'block' && tokens[i + 1]?.value === '(') {
      hasBlock = true;
      break;
    }
  }
  if (!hasBlock) { return false; }

  // Precompute matching bracket positions in O(N) so unclosed or nested `block(`
  // calls never trigger O(N^2) forward scans.
  const matches = new Int32Array(tokens.length).fill(-1);
  const parens: number[] = [];
  const squares: number[] = [];
  const braces: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const val = tokens[i]!.value;
    if (val === '(') { parens.push(i); }
    else if (val === ')') { const open = parens.pop(); if (open !== undefined) { matches[open] = i; } }
    else if (val === '[') { squares.push(i); }
    else if (val === ']') { const open = squares.pop(); if (open !== undefined) { matches[open] = i; } }
    else if (val === '{') { braces.push(i); }
    else if (val === '}') { const open = braces.pop(); if (open !== undefined) { matches[open] = i; } }
  }

  let dynamic = false;
  for (let i = 0; i + 2 < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== 'name' || token.value !== 'block') { continue; }
    const prev = tokens[i - 1]?.value;
    if (prev === '.' || prev === '?.' || prev === '|') { continue; }
    if (tokens[i + 1]?.value !== '(') { continue; }
    const close = matches[i + 1] ?? -1;
    if (close === -1) { continue; }

    // Find top-level argument ranges, jumping over nested brackets in O(1).
    const ranges: { start: number; end: number }[] = [];
    let argStart = i + 2;
    for (let j = i + 2; j < close; j++) {
      const val = tokens[j]!.value;
      if (val === '(' || val === '[' || val === '{') {
        const nested = matches[j] ?? -1;
        if (nested < 0 || nested >= close) { break; }
        j = nested;
        continue;
      }
      if (val === ',') {
        if (j > argStart) { ranges.push({ start: argStart, end: j }); }
        argStart = j + 1;
        if (ranges.length >= 2) { break; }
      }
    }
    if (ranges.length < 2 && close > argStart) {
      ranges.push({ start: argStart, end: close });
    }
    if (ranges.length === 0) { continue; }
    const second = ranges[1];
    const targetsSelf = ranges.length === 1 || (
      ranges.length === 2 &&
      second !== undefined &&
      second.end - second.start === 1 &&
      tokens[second.start]?.kind === 'name' &&
      tokens[second.start]?.value === '_self' &&
      // Ensure no third non-empty argument exists after `_self`.
      second.end === close
    );
    if (!targetsSelf) { continue; }
    const first = ranges[0]!;
    const firstToken = tokens[first.start];
    if (first.end - first.start === 1 && firstToken?.kind === 'string' && firstToken.value.length >= 3) {
      const raw = firstToken.value;
      const quote = raw[0];
      if ((quote === "'" || quote === '"') && raw[raw.length - 1] === quote && !(quote === '"' && raw.includes('#{'))) {
        const blockName = raw.slice(1, -1);
        into.add(blockName);
        rangesInto.push({ name: blockName, range: { start: firstToken.start + 1, end: firstToken.end - 1 } });
        continue;
      }
    }
    dynamic = true;
  }
  return dynamic;
}

function closed(frame: Extract<Frame, { kind: 'block' }>, end: number, endNameRange?: OffsetRange): TwigBlock {
  const { name, nameRange, depth, embed, component, start } = frame;
  return {
    name,
    nameRange,
    ...(endNameRange === undefined ? {} : { endNameRange }),
    depth,
    range: { start, end },
    ...(embed === undefined ? {} : { embed }),
    ...(component === undefined ? {} : { component }),
  };
}

function lastIndex(frames: readonly Frame[], kind: Frame['kind']): number {
  for (let index = frames.length - 1; index >= 0; index--) {
    if (frames[index]!.kind === kind) { return index; }
  }
  return -1;
}
