import type { OffsetRange } from '../php/templateReferences.js';
import { rememberLast } from '../util/rememberLast.js';
import { literalTwigString, splitTwigTokens } from './contextSyntax.js';
import { tokenizeTwigExpression, type TwigExpressionToken } from './expressionLexer.js';
import { lexTwigRegions } from './twigLexer.js';

export interface TwigMacroParam {
  readonly name: string;
  readonly range: OffsetRange;
  readonly defaultValue?: string;
}

export interface TwigMacroDeclaration {
  readonly name: string;
  readonly nameRange: OffsetRange;
  /** From `{% macro` through `{% endmacro %}` (or end of source when still open). */
  readonly range: OffsetRange;
  readonly params: readonly TwigMacroParam[];
  /** Formatted parameter list such as `(name, value = '')`. */
  readonly signature: string;
}

/** `{% import 'forms.html.twig' as forms %}` or `{% import _self as forms %}`. */
export interface TwigNamespaceImport {
  readonly alias: string;
  readonly aliasRange: OffsetRange;
  readonly template?: string;
  readonly self: boolean;
  readonly templateRange?: OffsetRange;
  readonly range: OffsetRange;
}

/** One entry in `{% from 'forms.html.twig' import input as input_field, textarea %}`. */
export interface TwigDirectMacroImport {
  readonly importedName: string;
  readonly importedNameRange: OffsetRange;
  readonly localName: string;
  readonly localNameRange: OffsetRange;
  readonly template?: string;
  readonly self: boolean;
  readonly templateRange?: OffsetRange;
  readonly range: OffsetRange;
}

/** A `{% from '...' import ... %}` clause header, even when no names have been typed yet. */
export interface TwigFromClause {
  readonly template?: string;
  readonly self: boolean;
  readonly templateRange?: OffsetRange;
  /** Offset span after the `import` keyword up to the end of the statement tag. */
  readonly listRange: OffsetRange;
  readonly range: OffsetRange;
}

export interface TwigMacroCall {
  readonly kind: 'qualified' | 'direct';
  readonly alias?: string;
  readonly aliasRange?: OffsetRange;
  /** Name of the macro on the target template (for qualified calls) or local alias (for direct calls). */
  readonly name: string;
  readonly nameRange: OffsetRange;
  /** Matching namespace or direct import declaration in this template. */
  readonly namespaceImport?: TwigNamespaceImport;
  readonly directImport?: TwigDirectMacroImport;
}

export interface TwigMacroScan {
  readonly declarations: readonly TwigMacroDeclaration[];
  readonly namespaceImports: readonly TwigNamespaceImport[];
  readonly directImports: readonly TwigDirectMacroImport[];
  readonly fromClauses: readonly TwigFromClause[];
  readonly calls: readonly TwigMacroCall[];
}

export type TwigMacroContext =
  | { readonly kind: 'declaration'; readonly macro: TwigMacroDeclaration }
  | { readonly kind: 'import-alias'; readonly import: TwigNamespaceImport }
  | { readonly kind: 'from-name'; readonly binding: TwigDirectMacroImport; readonly onLocalAlias: boolean }
  | { readonly kind: 'from-complete'; readonly clause: TwigFromClause; readonly prefix: string; readonly range: OffsetRange }
  | {
      readonly kind: 'qualified-call';
      readonly import: TwigNamespaceImport;
      readonly macroName: string;
      readonly nameRange: OffsetRange;
      readonly hasCallParens: boolean;
    }
  | {
      readonly kind: 'direct-call';
      readonly binding: TwigDirectMacroImport;
      readonly nameRange: OffsetRange;
      readonly hasCallParens: boolean;
    };

const MAX_BYTES = 512 * 1024;

export const scanTwigMacros = rememberLast(scan);

function scan(source: string): TwigMacroScan {
  if (source.length === 0 || source.length > MAX_BYTES) {
    return { declarations: [], namespaceImports: [], directImports: [], fromClauses: [], calls: [] };
  }

  const declarations: TwigMacroDeclaration[] = [];
  const namespaceImports: TwigNamespaceImport[] = [];
  const directImports: TwigDirectMacroImport[] = [];
  const fromClauses: TwigFromClause[] = [];
  const openMacros: {
    readonly name: string;
    readonly nameRange: OffsetRange;
    readonly start: number;
    readonly params: readonly TwigMacroParam[];
    readonly signature: string;
  }[] = [];

  const regions = lexTwigRegions(source);
  const codeRegions: { readonly kind: 'statement' | 'expression'; readonly tokens: readonly TwigExpressionToken[]; readonly start: number; readonly end: number; readonly innerStart: number; readonly innerEnd: number }[] = [];

  let verbatim = false;
  for (const region of regions) {
    if (region.kind !== 'statement' && region.kind !== 'expression') { continue; }
    const tokens = tokenizeTwigExpression(source, region.innerStart, region.innerEnd);
    const tag = region.kind === 'statement' ? tokens[0] : undefined;
    if (tag?.kind === 'name') {
      if (tag.value === 'verbatim') { verbatim = true; continue; }
      if (tag.value === 'endverbatim') { verbatim = false; continue; }
    }
    if (verbatim) { continue; }
    codeRegions.push({ kind: region.kind, tokens, start: region.start, end: region.end, innerStart: region.innerStart, innerEnd: region.innerEnd });

    if (region.kind !== 'statement' || tag?.kind !== 'name') { continue; }
    if (tag.value === 'macro') {
      const name = tokens[1];
      if (name?.kind !== 'name') { continue; }
      const { params, signature } = parseMacroParameters(source, tokens);
      openMacros.push({
        name: name.value,
        nameRange: { start: name.start, end: name.end },
        start: region.start,
        params,
        signature,
      });
    } else if (tag.value === 'endmacro') {
      const frame = openMacros.pop();
      if (frame !== undefined) {
        declarations.push({
          name: frame.name,
          nameRange: frame.nameRange,
          range: { start: frame.start, end: region.end },
          params: frame.params,
          signature: frame.signature,
        });
      }
    } else if (tag.value === 'import') {
      parseNamespaceImport(tokens, region, namespaceImports);
    } else if (tag.value === 'from') {
      parseFromImport(tokens, region, directImports, fromClauses);
    }
  }

  for (const frame of openMacros) {
    declarations.push({
      name: frame.name,
      nameRange: frame.nameRange,
      range: { start: frame.start, end: source.length },
      params: frame.params,
      signature: frame.signature,
    });
  }
  declarations.sort((a, b) => a.range.start - b.range.start);

  const byAlias = new Map<string, TwigNamespaceImport>();
  for (const imp of namespaceImports) {
    if (!byAlias.has(imp.alias)) { byAlias.set(imp.alias, imp); }
  }
  const byLocal = new Map<string, TwigDirectMacroImport>();
  for (const imp of directImports) {
    if (!byLocal.has(imp.localName)) { byLocal.set(imp.localName, imp); }
  }

  const calls: TwigMacroCall[] = [];
  if (byAlias.size > 0 || byLocal.size > 0) {
    for (const region of codeRegions) {
      const startIndex = region.kind === 'statement' ? 1 : 0;
      const stmtTag = region.kind === 'statement' ? region.tokens[0]?.value : undefined;
      if (stmtTag === 'macro' || stmtTag === 'import' || stmtTag === 'from' || stmtTag === 'block' || stmtTag === 'endblock') {
        continue;
      }
      const tokens = region.tokens;
      for (let i = startIndex; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (tok.kind !== 'name') { continue; }
        const prev = i > 0 ? tokens[i - 1]?.value : undefined;
        if (prev === '.' || prev === '?.' || prev === '|') { continue; }

        const nsImport = byAlias.get(tok.value);
        if (nsImport !== undefined && tokens[i + 1]?.value === '.' && tokens[i + 2]?.kind === 'name' && tokens[i + 3]?.value === '(') {
          const macroTok = tokens[i + 2]!;
          calls.push({
            kind: 'qualified',
            alias: tok.value,
            aliasRange: { start: tok.start, end: tok.end },
            name: macroTok.value,
            nameRange: { start: macroTok.start, end: macroTok.end },
            namespaceImport: nsImport,
          });
          i += 2;
          continue;
        }

        const directImport = byLocal.get(tok.value);
        if (directImport !== undefined && tokens[i + 1]?.value === '(') {
          calls.push({
            kind: 'direct',
            name: tok.value,
            nameRange: { start: tok.start, end: tok.end },
            directImport,
          });
        }
      }
    }
  }

  return { declarations, namespaceImports, directImports, fromClauses, calls };
}

/** Resolves the macro declaration, import binding, or call site under `offset`. */
export function twigMacroContextAt(source: string, offset: number): TwigMacroContext | undefined {
  if (source.length === 0 || source.length > MAX_BYTES) { return undefined; }
  const scanned = scanTwigMacros(source);

  for (const macro of scanned.declarations) {
    if (contains(macro.nameRange, offset)) {
      return { kind: 'declaration', macro };
    }
  }

  for (const imp of scanned.namespaceImports) {
    if (contains(imp.aliasRange, offset)) {
      return { kind: 'import-alias', import: imp };
    }
  }

  for (const binding of scanned.directImports) {
    if (contains(binding.importedNameRange, offset)) {
      return { kind: 'from-name', binding, onLocalAlias: false };
    }
    if (contains(binding.localNameRange, offset)) {
      return { kind: 'from-name', binding, onLocalAlias: true };
    }
  }

  for (const clause of scanned.fromClauses) {
    if (offset >= clause.listRange.start && offset <= clause.listRange.end) {
      // Offer macro name completion after `import ` or `, ` (but not right after `as `).
      const before = source.slice(clause.listRange.start, offset);
      if (/\bas\s+[a-zA-Z0-9_]*$/.test(before)) { return undefined; }
      const match = /(?:^|,)\s*([a-zA-Z_][a-zA-Z0-9_]*)?$/.exec(before);
      if (match !== null) {
        const prefix = match[1] ?? '';
        return {
          kind: 'from-complete',
          clause,
          prefix,
          range: { start: offset - prefix.length, end: offset },
        };
      }
    }
  }

  if (scanned.namespaceImports.length === 0 && scanned.directImports.length === 0) {
    return undefined;
  }

  const byAlias = new Map(scanned.namespaceImports.map((imp) => [imp.alias, imp]));
  const byLocal = new Map(scanned.directImports.map((imp) => [imp.localName, imp]));

  let verbatim = false;
  for (const region of lexTwigRegions(source)) {
    if (region.kind === 'statement') {
      const tokens = tokenizeTwigExpression(source, region.innerStart, region.innerEnd);
      const tag = tokens[0]?.value;
      if (tag === 'verbatim') { verbatim = true; continue; }
      if (tag === 'endverbatim') { verbatim = false; continue; }
      if (verbatim) { continue; }
      if (offset < region.innerStart || offset > region.innerEnd) { continue; }
      if (tag === 'macro' || tag === 'import' || tag === 'from' || tag === 'block' || tag === 'endblock') { return undefined; }
      return contextInTokens(tokens, 1, offset, byAlias, byLocal);
    }
    if (region.kind === 'expression' && !verbatim) {
      if (offset < region.innerStart || offset > region.innerEnd) { continue; }
      const tokens = tokenizeTwigExpression(source, region.innerStart, region.innerEnd);
      return contextInTokens(tokens, 0, offset, byAlias, byLocal);
    }
  }

  return undefined;
}

function contextInTokens(
  tokens: readonly TwigExpressionToken[],
  startIndex: number,
  offset: number,
  byAlias: ReadonlyMap<string, TwigNamespaceImport>,
  byLocal: ReadonlyMap<string, TwigDirectMacroImport>,
): TwigMacroContext | undefined {
  for (let i = startIndex; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== 'name') { continue; }
    const prev = i > 0 ? tokens[i - 1]?.value : undefined;
    if (prev === '.' || prev === '?.' || prev === '|') { continue; }

    const nsImport = byAlias.get(tok.value);
    if (nsImport !== undefined && tokens[i + 1]?.value === '.') {
      const dot = tokens[i + 1]!;
      const next = tokens[i + 2];
      // Cursor right after `forms.` before any name is typed, or while typing `forms.in|`.
      if (next?.kind === 'name' && next.start === dot.end) {
        if (offset >= dot.end && offset <= next.end) {
          return {
            kind: 'qualified-call',
            import: nsImport,
            macroName: next.value,
            nameRange: { start: next.start, end: next.end },
            hasCallParens: tokens[i + 3]?.value === '(',
          };
        }
      } else if (offset === dot.end) {
        return {
          kind: 'qualified-call',
          import: nsImport,
          macroName: '',
          nameRange: { start: offset, end: offset },
          hasCallParens: false,
        };
      }
    }

    const directImport = byLocal.get(tok.value);
    if (directImport !== undefined && contains(tok, offset)) {
      return {
        kind: 'direct-call',
        binding: directImport,
        nameRange: { start: tok.start, end: tok.end },
        hasCallParens: tokens[i + 1]?.value === '(',
      };
    }
  }
  return undefined;
}

function parseMacroParameters(source: string, tokens: readonly TwigExpressionToken[]): {
  readonly params: readonly TwigMacroParam[];
  readonly signature: string;
} {
  if (tokens[2]?.value !== '(') {
    return { params: [], signature: '()' };
  }
  const closeIndex = tokens.at(-1)?.value === ')' ? tokens.length - 1 : tokens.length;
  const inner = tokens.slice(3, closeIndex);
  const params: TwigMacroParam[] = [];
  for (const part of splitTwigTokens(inner, ',')) {
    const first = part[0];
    if (first?.kind !== 'name') { continue; }
    let defaultValue: string | undefined;
    if (part[1]?.value === '=' && part[2] !== undefined) {
      const raw = source.slice(part[2].start, part[part.length - 1]!.end).replace(/\s+/g, ' ').trim();
      if (raw.length > 0) {
        defaultValue = raw.length <= 32 ? raw : `${raw.slice(0, 31)}…`;
      }
    }
    params.push({
      name: first.value,
      range: { start: first.start, end: first.end },
      ...(defaultValue === undefined ? {} : { defaultValue }),
    });
  }
  const sig = params.map((p) => (p.defaultValue === undefined ? p.name : `${p.name} = ${p.defaultValue}`)).join(', ');
  return { params, signature: `(${sig})` };
}

function parseNamespaceImport(
  tokens: readonly TwigExpressionToken[],
  region: { readonly start: number; readonly end: number },
  into: TwigNamespaceImport[],
): void {
  const sourceToken = tokens[1];
  const asToken = tokens[2];
  const aliasToken = tokens[3];
  if (sourceToken === undefined || asToken?.value !== 'as' || aliasToken?.kind !== 'name') { return; }
  const isSelf = sourceToken.kind === 'name' && sourceToken.value === '_self';
  const template = isSelf ? undefined : literalTwigString(sourceToken);
  if (!isSelf && (template === undefined || template.length === 0)) { return; }
  into.push({
    alias: aliasToken.value,
    aliasRange: { start: aliasToken.start, end: aliasToken.end },
    ...(template === undefined ? {} : { template }),
    self: isSelf,
    ...(isSelf ? {} : { templateRange: { start: sourceToken.start + 1, end: sourceToken.end - 1 } }),
    range: { start: region.start, end: region.end },
  });
}

function parseFromImport(
  tokens: readonly TwigExpressionToken[],
  region: { readonly start: number; readonly end: number; readonly innerEnd: number },
  into: TwigDirectMacroImport[],
  clauses: TwigFromClause[],
): void {
  const sourceToken = tokens[1];
  const importKw = tokens[2];
  if (sourceToken === undefined || importKw?.value !== 'import') { return; }
  const isSelf = sourceToken.kind === 'name' && sourceToken.value === '_self';
  const template = isSelf ? undefined : literalTwigString(sourceToken);
  if (!isSelf && (template === undefined || template.length === 0)) { return; }
  const templateRange = isSelf ? undefined : { start: sourceToken.start + 1, end: sourceToken.end - 1 };

  clauses.push({
    ...(template === undefined ? {} : { template }),
    self: isSelf,
    ...(templateRange === undefined ? {} : { templateRange }),
    listRange: { start: importKw.end, end: region.innerEnd },
    range: { start: region.start, end: region.end },
  });

  for (const part of splitTwigTokens(tokens.slice(3), ',')) {
    const imported = part[0];
    if (imported?.kind !== 'name') { continue; }
    const hasAlias = part[1]?.value === 'as' && part[2]?.kind === 'name';
    const local = hasAlias ? part[2]! : imported;
    into.push({
      importedName: imported.value,
      importedNameRange: { start: imported.start, end: imported.end },
      localName: local.value,
      localNameRange: { start: local.start, end: local.end },
      ...(template === undefined ? {} : { template }),
      self: isSelf,
      ...(templateRange === undefined ? {} : { templateRange }),
      range: { start: region.start, end: region.end },
    });
  }
}

function contains(range: OffsetRange, offset: number): boolean {
  return offset >= range.start && offset <= range.end;
}
