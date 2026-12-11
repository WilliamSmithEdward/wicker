import type { OffsetRange } from '../php/templateReferences.js';
import { rememberLast } from '../util/rememberLast.js';
import { tokenizeTwigExpression } from './expressionLexer.js';
import { lexTwigRegions } from './twigLexer.js';

/** A `{% block %}` a template declares. */
export interface TwigBlock {
  readonly name: string;
  readonly nameRange: OffsetRange;
  /** From the opening tag to the end of its `endblock`, or of the tag alone in the inline form. */
  readonly range: OffsetRange;
  /** How many blocks enclose this one. */
  readonly depth: number;
  /** The template an enclosing `{% embed %}` names, when the block sits inside one; empty when that name is not literal. */
  readonly embed?: string;
}

/** An `{% embed %}` and the template it takes its blocks from. */
export interface TwigEmbed {
  /** Empty when the template is named at runtime. */
  readonly template: string;
  /** From the opening tag to the end of `endembed`, or of the source when it is still open. */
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
  readonly blockCalls: readonly string[];
  readonly dynamicBlockCall: boolean;
  readonly selfFormTheme: boolean;
  readonly uses: readonly TwigUseClause[];
  readonly hasDynamicUse: boolean;
}
type Frame =
  | { readonly kind: 'block'; readonly name: string; readonly nameRange: OffsetRange; readonly start: number; readonly depth: number; readonly embed?: string }
  | { readonly kind: 'embed'; readonly template: string; readonly start: number };

const structure = rememberLast(parse);

/**
 * The blocks a template declares, in source order.
 *
 * Nesting is kept, because a child may override a nested block as well as
 * the one around it, and a block inside `{% embed %}` belongs to the embedded
 * template's chain rather than this one's. An unclosed block runs to the end
 * of the source, since a template is unclosed for most of the time it is
 * being typed. `{% verbatim %}` is skipped: what it holds is text.
 */
export function twigBlocks(source: string): readonly TwigBlock[] { return structure(source).blocks; }

export function twigEmbeds(source: string): readonly TwigEmbed[] { return structure(source).embeds; }

/**
 * Block names queried or rendered via `block('name')` or `block('name', _self)`.
 *
 * A parent layout can leave an optional block undeclared and test
 * `{% if block('demo_title') is defined %}`, and a child template can consume
 * a helper block of its own via `block('helper')`. Recognizing these prevents
 * false unknown-block warnings without altering real block definitions.
 */
export function twigBlockCalls(source: string): readonly string[] { return structure(source).blockCalls; }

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
  const blockCallSet = new Set<string>();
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
      if (collectBlockCalls(tokenizeTwigExpression(source, region.innerStart, region.innerEnd), blockCallSet)) {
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

    if (collectBlockCalls(tokens, blockCallSet)) {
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
      let depth = 0;
      for (const frame of frames) {
        if (frame.kind === 'embed') { embed = frame.template; } else { depth += 1; }
      }
      const block = { name: name.value, nameRange: { start: name.start, end: name.end }, depth, ...(embed === undefined ? {} : { embed }) };
      // The inline form carries its content in the tag and has no endblock.
      if (tokens.length > 2) { blocks.push({ ...block, range: { start: region.start, end: region.end } }); }
      else { frames.push({ kind: 'block', ...block, start: region.start }); }
    } else if (tag.value === 'endblock') {
      const index = lastIndex(frames, 'block');
      if (index === -1) { continue; }
      const [frame] = frames.splice(index, 1) as [Extract<Frame, { kind: 'block' }>];
      blocks.push(closed(frame, region.end));
    } else if (tag.value === 'embed') {
      const name = tokens[1];
      frames.push({ kind: 'embed', template: name?.kind === 'string' ? name.value.slice(1, -1) : '', start: region.start });
    } else if (tag.value === 'endembed') {
      const index = lastIndex(frames, 'embed');
      if (index === -1) { continue; }
      const [frame] = frames.splice(index, 1) as [Extract<Frame, { kind: 'embed' }>];
      embeds.push({ template: frame.template, range: { start: frame.start, end: region.end } });
    }
  }
  for (const frame of frames) {
    if (frame.kind === 'block') { blocks.push(closed(frame, source.length)); }
    else { embeds.push({ template: frame.template, range: { start: frame.start, end: source.length } }); }
  }
  blocks.sort((left, right) => left.range.start - right.range.start);
  embeds.sort((left, right) => left.range.start - right.range.start);
  return { blocks, embeds, blockCalls: [...blockCallSet], dynamicBlockCall, selfFormTheme, uses, hasDynamicUse };
}

/** Collects literal `block('name')` calls and returns true if any dynamic `block(expr)` call appeared. */
function collectBlockCalls(tokens: readonly { kind: string; value: string }[], into: Set<string>): boolean {
  let dynamic = false;
  for (let i = 0; i + 2 < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== 'name' || token.value !== 'block') { continue; }
    const prev = tokens[i - 1]?.value;
    if (prev === '.' || prev === '?.' || prev === '|') { continue; }
    if (tokens[i + 1]?.value !== '(') { continue; }
    // Find matching `)` and split top-level arguments.
    let depth = 0;
    let close = -1;
    const args: { kind: string; value: string }[][] = [[]];
    for (let j = i + 2; j < tokens.length; j++) {
      const cur = tokens[j]!;
      if (cur.value === '(' || cur.value === '[' || cur.value === '{') { depth++; }
      else if (cur.value === ')' && depth === 0) { close = j; break; }
      else if (cur.value === ')' || cur.value === ']' || cur.value === '}') { depth = Math.max(0, depth - 1); }
      else if (cur.value === ',' && depth === 0) { args.push([]); continue; }
      args[args.length - 1]!.push(cur);
    }
    if (close === -1) { continue; }
    const nonEmpty = args.filter((arg) => arg.length > 0);
    if (nonEmpty.length === 0) { continue; }
    const targetsSelf = nonEmpty.length === 1 ||
      (nonEmpty.length === 2 && nonEmpty[1]!.length === 1 && nonEmpty[1]![0]!.kind === 'name' && nonEmpty[1]![0]!.value === '_self');
    if (!targetsSelf) { continue; }
    const first = nonEmpty[0]!;
    if (first.length === 1 && first[0]!.kind === 'string' && first[0]!.value.length >= 3) {
      const raw = first[0]!.value;
      const quote = raw[0];
      if ((quote === "'" || quote === '"') && raw[raw.length - 1] === quote && !(quote === '"' && raw.includes('#{'))) {
        into.add(raw.slice(1, -1));
        continue;
      }
    }
    dynamic = true;
  }
  return dynamic;
}

function closed(frame: Extract<Frame, { kind: 'block' }>, end: number): TwigBlock {
  const { name, nameRange, depth, embed, start } = frame;
  return { name, nameRange, depth, range: { start, end }, ...(embed === undefined ? {} : { embed }) };
}

function lastIndex(frames: readonly Frame[], kind: Frame['kind']): number {
  for (let index = frames.length - 1; index >= 0; index--) {
    if (frames[index]!.kind === kind) { return index; }
  }
  return -1;
}
