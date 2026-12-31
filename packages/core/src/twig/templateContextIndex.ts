import type { RenderSiteIndex } from '../php/renderSiteIndex.js';
import type { OffsetRange } from '../php/templateReferences.js';
import { normalizeProjectPath } from '../util/paths.js';

import { templateContextVariables, twigScopeAt, type TwigScope } from './contextVariables.js';
import { isTwigVariableName, literalTwigString, splitTwigTokens, twigContextMap, type ContextKey } from './contextSyntax.js';
import { tokenizeTwigExpression, type TwigExpressionToken as Token } from './expressionLexer.js';
import type { TwigTemplateIndex } from './templateIndex.js';
import { lexTwigRegions } from './twigLexer.js';

export interface TwigContextStep {
  readonly projectPath: string;
  readonly range: OffsetRange;
  readonly kind: 'include' | 'include-function' | 'embed' | 'extends';
}

export interface TwigVariableOrigin {
  readonly projectPath: string;
  readonly range: OffsetRange;
  readonly kind: 'controller' | 'set' | 'loop' | 'macro' | 'with' | 'import' | 'include' | 'props' | 'types';
  readonly label: string;
  readonly via: readonly TwigContextStep[];
}

export interface TwigContextVariable {
  readonly name: string;
  readonly origins: readonly TwigVariableOrigin[];
}

interface ContextEdge extends TwigContextStep {
  readonly templateName: string;
  readonly offset: number;
  readonly inherit: boolean;
  readonly keys: readonly ContextKey[];
}

interface TemplateRecord {
  readonly source: string;
  readonly edges: readonly ContextEdge[];
  readonly blocks: ReadonlyMap<string, number>;
  /** Lazily cached end-of-file scope so `extends` callers do not re-lex per query. */
  endScope?: TwigScope;
}

interface Query {
  readonly templates: TwigTemplateIndex;
  readonly renders: RenderSiteIndex;
  readonly owns: (path: string) => boolean;
  remaining: number;
}

type Variables = Map<string, TwigContextVariable>;

/**
 * Name evidence across literal Twig rendering edges. Values and types are not
 * inferred. A union describes possible callers, never guaranteed runtime input.
 */
export class TemplateContextIndex {
  private readonly records = new Map<string, TemplateRecord>();
  private readonly byTargetName = new Map<string, Set<ContextEdge>>();
  private sourceSize = 0;

  update(projectPath: string, source: string): void {
    const path = normalizeProjectPath(projectPath);
    if (path === undefined || this.records.get(path)?.source === source) { return; }
    this.remove(path);
    // Bound retained text and graph walks even for generated/vendor templates.
    if (source.length > 512 * 1024 || this.sourceSize + source.length > 32 * 1024 * 1024) { return; }
    const parsed = parseTemplate(path, source);
    this.records.set(path, parsed);
    this.sourceSize += source.length;
    for (const edge of parsed.edges) {
      const incoming = this.byTargetName.get(edge.templateName) ?? new Set<ContextEdge>();
      incoming.add(edge);
      this.byTargetName.set(edge.templateName, incoming);
    }
  }

  remove(projectPath: string): void {
    const path = normalizeProjectPath(projectPath);
    if (path === undefined) { return; }
    const record = this.records.get(path);
    if (record === undefined) { return; }
    this.sourceSize -= record.source.length;
    this.records.delete(path);
    for (const edge of record.edges) {
      const incoming = this.byTargetName.get(edge.templateName);
      incoming?.delete(edge);
      if (incoming?.size === 0) { this.byTargetName.delete(edge.templateName); }
    }
  }

  sourcePaths(): readonly string[] { return [...this.records.keys()]; }

  variablesFor(projectPath: string, offset: number, templates: TwigTemplateIndex,
    renders: RenderSiteIndex, owns: (path: string) => boolean = () => true): readonly TwigContextVariable[] {
    const path = normalizeProjectPath(projectPath);
    if (path === undefined) { return []; }
    return [...this.visible(path, offset, { templates, renders, owns, remaining: 256 }, new Set()).values()]
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Explicit context keys passed directly into this template by `{% include ... with { ... } %}`,
   * `include('...', { ... })`, and `{% embed ... with { ... } %}` callers, ordered by frequency.
   *
   * Turns undocumented Twig partials into a self-documenting contract without guessing types.
   */
  directIncomingContextKeys(
    projectPath: string,
    templates: TwigTemplateIndex,
    owns: (path: string) => boolean = () => true,
  ): readonly { readonly name: string; readonly count: number }[] {
    const path = normalizeProjectPath(projectPath);
    if (path === undefined) { return []; }
    const callersByKey = new Map<string, Set<string>>();
    for (const name of templates.namesForProjectPath(path)) {
      if (templates.lookup(name)?.projectPath !== path) { continue; }
      for (const edge of this.byTargetName.get(name) ?? []) {
        if (edge.kind === 'extends' || !owns(edge.projectPath)) { continue; }
        for (const key of edge.keys) {
          let callers = callersByKey.get(key.name);
          if (callers === undefined) {
            callers = new Set<string>();
            callersByKey.set(key.name, callers);
          }
          callers.add(`${edge.projectPath}:${edge.offset}`);
        }
      }
    }
    return [...callersByKey.entries()]
      .map(([name, callers]) => ({ name, count: callers.size }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }

  private visible(path: string, offset: number, query: Query, visited: ReadonlySet<string>): Variables {
    const record = this.records.get(path);
    if (record === undefined || !query.owns(path) || visited.has(path) || visited.size >= 16 || query.remaining-- <= 0) {
      return new Map();
    }
    const next = new Set([...visited, path]);
    const scope = scopeOf(record, offset);
    const variables: Variables = new Map();
    if (!scope.isolated) {
      const sites = query.renders.forTemplate(path, query.templates).filter((site) => query.owns(site.projectPath));
      for (const variable of templateContextVariables(sites)) {
        merge(variables, { name: variable.name, origins: variable.sources.map((site) => ({
          kind: 'controller', projectPath: site.projectPath, range: site.nameRange, via: [],
          label: site.methodName === undefined ? site.projectPath : `${site.className?.split('\\').at(-1) ?? 'Controller'}::${site.methodName}`,
        })) });
      }
      for (const name of query.templates.namesForProjectPath(path)) {
        if (query.templates.lookup(name)?.projectPath !== path) { continue; }
        for (const edge of this.byTargetName.get(name) ?? []) {
          if (!query.owns(edge.projectPath) || query.templates.namesForProjectPath(edge.projectPath).length === 0) { continue; }
          const caller = this.records.get(edge.projectPath);
          if (caller === undefined) { continue; }
          const incoming = edge.inherit ? this.visible(edge.projectPath,
            edge.kind === 'extends' ? caller.source.length : edge.offset, query, next) : new Map<string, TwigContextVariable>();
          for (const [key, variable] of incoming) {
            incoming.set(key, { name: key, origins: variable.origins.map((origin) => ({ ...origin, via: [...origin.via, edge] })) });
          }
          for (const key of edge.keys) {
            incoming.set(key.name, { name: key.name, origins: [{ kind: 'include', projectPath: edge.projectPath,
              range: key.range, label: edge.kind === 'include-function' ? 'include() arguments' : 'include with', via: [edge] }] });
          }
          for (const variable of incoming.values()) { merge(variables, variable); }
        }
      }
      if (scope.blockName !== undefined) {
        // Child top-level assignments run before its blocks are rendered by the
        // parent, including assignments written after a block declaration.
        if (record.edges.some((edge) => edge.kind === 'extends')) {
          this.applyLocals(variables, path, scopeOf(record, record.source.length));
          this.parentBindings(variables, record, scope.blockName, query, new Set([path]));
        }
      }
    }
    const inheritedOverrides = new Set<string>();
    const blockStart = scope.blockName === undefined ? undefined : record.blocks.get(scope.blockName);
    if (blockStart !== undefined) {
      for (const binding of scope.bindings) {
        if (binding.range.start < blockStart && variables.get(binding.name)?.origins.some((origin) =>
          origin.projectPath !== path && origin.kind !== 'controller' && origin.via.some((step) => step.kind === 'extends'))) {
          inheritedOverrides.add(binding.name);
        }
      }
    }
    for (const name of scope.localNames) { if (!inheritedOverrides.has(name)) { variables.delete(name); } }
    this.applyLocals(variables, path, scope, inheritedOverrides);
    return variables;
  }

  private applyLocals(variables: Variables, path: string, scope: TwigScope, skip: ReadonlySet<string> = new Set()): void {
    for (const binding of scope.bindings) {
      if (!isTwigVariableName(binding.name) || binding.kind === 'import' || skip.has(binding.name)) { continue; }
      const label = binding.kind === 'types' && binding.declaredType !== undefined
        ? `Twig types (${binding.declaredType})`
        : `Twig ${binding.kind}`;
      const entry: TwigContextVariable = {
        name: binding.name,
        origins: [{ kind: binding.kind, range: binding.range, projectPath: path, label, via: [] }],
      };
      if (binding.kind === 'types') { merge(variables, entry); }
      else { variables.set(binding.name, entry); }
    }
  }

  private parentBindings(variables: Variables, child: TemplateRecord, block: string, query: Query, visited: Set<string>): void {
    const parents = child.edges.filter((edge) => edge.kind === 'extends');
    if (parents.length !== 1 || visited.size >= 16 || query.remaining-- <= 0) { return; }
    const edge = parents[0]!;
    const parentPath = query.templates.lookup(edge.templateName)?.projectPath;
    if (parentPath === undefined || !query.owns(parentPath) || visited.has(parentPath)) { return; }
    const parent = this.records.get(parentPath);
    if (parent === undefined) { return; }
    visited.add(parentPath);
    const parentExtends = parent.edges.some((item) => item.kind === 'extends');
    const offset = parentExtends ? parent.source.length : parent.blocks.get(block);
    if (offset === undefined) { return; }
    const inherited: Variables = new Map();
    this.applyLocals(inherited, parentPath, scopeOf(parent, offset));
    for (const [name, variable] of inherited) {
      const shifted: TwigContextVariable = { name, origins: variable.origins.map((origin) => ({ ...origin, via: [edge] })) };
      if (variable.origins.every((origin) => origin.kind === 'types')) { merge(variables, shifted); }
      else { variables.set(name, shifted); }
    }
    this.parentBindings(variables, parent, block, query, visited);
  }
}

function scopeOf(record: TemplateRecord, offset: number): TwigScope {
  if (offset === record.source.length) {
    record.endScope ??= twigScopeAt(record.source, record.source.length);
    return record.endScope;
  }
  return twigScopeAt(record.source, offset);
}

function merge(variables: Variables, variable: TwigContextVariable): void {
  const origins = [...(variables.get(variable.name)?.origins ?? [])];
  for (const origin of variable.origins) {
    const key = originKey(origin);
    if (origins.length < 16 && !origins.some((item) => originKey(item) === key)) { origins.push(origin); }
  }
  variables.set(variable.name, { name: variable.name, origins });
}

function originKey(origin: TwigVariableOrigin): string {
  return `${origin.projectPath}:${origin.range.start}:${origin.kind}:${origin.via.map((step) => `${step.projectPath}:${step.range.start}`).join('>')}`;
}

function parseTemplate(projectPath: string, source: string): TemplateRecord {
  const edges: ContextEdge[] = [];
  const blocks = new Map<string, number>();
  let verbatim = false;
  for (const region of lexTwigRegions(source)) {
    if (region.kind !== 'expression' && region.kind !== 'statement') { continue; }
    const tokens = tokenizeTwigExpression(source, region.innerStart, region.innerEnd)
      .filter((token) => !(token.kind === 'string' && token.value.startsWith('#')));
    const tag = region.kind === 'statement' ? tokens[0]?.value : undefined;
    if (verbatim) { if (tag === 'endverbatim') { verbatim = false; } continue; }
    if (tag === 'verbatim') { verbatim = true; continue; }
    if (tag === 'block' && tokens[1]?.kind === 'name') { blocks.set(tokens[1].value, region.start); }
    if (tag === 'include' || tag === 'embed' || tag === 'extends') {
      const templateName = literalTwigString(tokens[1]);
      if (templateName !== undefined) {
        let tail = tokens.slice(2);
        if (tail[0]?.value === 'ignore' && tail[1]?.value === 'missing') { tail = tail.slice(2); }
        const only = tail.at(-1)?.value === 'only';
        if (only) { tail = tail.slice(0, -1); }
        const context = tail[0]?.value === 'with' ? twigContextMap(tail.slice(1)) : undefined;
        if ((tag === 'extends' && tokens.length === 2) ||
            ((tag === 'include' || tag === 'embed') && (tail.length === 0 || context !== undefined))) {
          edges.push({ kind: tag, projectPath, templateName, offset: region.start,
            range: { start: tokens[1]!.start, end: tokens[1]!.end },
            inherit: !only && (context?.complete ?? true), keys: context?.keys ?? [] });
        }
      }
    }
    let parens: Int32Array | undefined;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i]?.value !== 'include' || tokens[i + 1]?.value !== '(' ||
          ['.', '?.', '|', 'is'].includes(tokens[i - 1]?.value ?? '')) { continue; }
      if (parens === undefined) {
        parens = new Int32Array(tokens.length).fill(-1);
        const stack: number[] = [];
        for (let k = 0; k < tokens.length; k++) {
          if (tokens[k]?.value === '(') { stack.push(k); }
          else if (tokens[k]?.value === ')' && stack.length > 0) { parens[stack.pop()!] = k; }
        }
      }
      const end = parens[i + 1] ?? -1;
      if (end === -1) { continue; }
      const head = tokens[i + 2];
      const headIsNamed = head?.kind === 'name' && [':', '='].includes(tokens[i + 3]?.value ?? '');
      if (head === undefined || (head.kind !== 'string' && !headIsNamed)) { continue; }
      const args = new Map<string, readonly Token[]>();
      splitTwigTokens(tokens.slice(i + 2, end), ',').forEach((argument, index) => {
        if (argument[0]?.kind === 'name' && [':', '='].includes(argument[1]?.value ?? '')) {
          args.set(argument[0].value.replace(/_/g, '').toLowerCase(), argument.slice(2));
        } else { args.set(['template', 'variables', 'withcontext', 'ignoremissing', 'sandboxed'][index] ?? 'unknown', argument); }
      });
      const target = args.get('template');
      const templateName = target?.length === 1 ? literalTwigString(target[0]) : undefined;
      if (templateName === undefined) { continue; }
      const context = args.has('variables') ? twigContextMap(args.get('variables')!) : undefined;
      const withContext = args.get('withcontext');
      edges.push({ kind: 'include-function', projectPath, templateName, offset: tokens[i]!.start,
        range: { start: target![0]!.start, end: target![0]!.end }, keys: context?.keys ?? [],
        inherit: (context?.complete ?? true) && (withContext === undefined || (withContext.length === 1 && withContext[0]?.value === 'true')) });
    }
  }
  return { source, edges, blocks };
}
