import * as vscode from 'vscode';

import {
  componentSlotReferenceAt,
  hasDynamicBlockCall,
  hasSelfFormTheme,
  lexTwigRegions,
  scanTwigTemplateReferences,
  twigBlockCallRanges,
  twigBlockCalls,
  twigBlocks,
  twigComponentTags,
  twigEmbeds,
  twigUseClauses,
  type ComponentSlotUse,
  type FrontendFile,
  type FrontendIndex,
  type IndexedTemplate,
  type TwigBlock,
  type TwigUseClause,
} from '@wicker/core';

import { frontendIndex, readDocumentText } from './frontendProject.js';
import { fileLink, hoverMarkdown, inlineCode } from './hoverFormat.js';
import { enginePathOf } from './paths.js';
import { LineIndex, rangeInSource, rangeOf } from './ranges.js';
import type { ProjectSession, SessionManager } from './session.js';
import { severityFromSettings } from './severity.js';
import { componentsForTemplate, deduplicateLocations, locationsForIndexedRanges } from './templateUsages.js';

/** A block definition, and the template it is written in. */
export interface BlockDefinition { readonly template: IndexedTemplate; readonly source: string; readonly block: TwigBlock }

/** What a template inherits from: a literal name, one named at runtime, or nothing. */
export interface TemplateParent { readonly name?: string; readonly dynamic: boolean }

/** The chain above a template, and whether it could be read to its end. */
export interface BlockChain {
  readonly definitions: readonly BlockDefinition[];
  /** Block names queried by `block('name')` in an ancestor without a stub `{% block %}`. */
  readonly referenced: ReadonlySet<string>;
  readonly hasDynamicBlockCall: boolean;
  readonly complete: boolean;
}

interface ParsedBlocks {
  readonly blocks: readonly TwigBlock[];
  readonly calls: readonly string[];
  readonly dynamicBlockCall: boolean;
  readonly selfFormTheme: boolean;
  readonly uses: { readonly uses: readonly TwigUseClause[]; readonly dynamic: boolean };
}

/** Per-indexed-file block parse cache so base-layout walks do not re-lex every child template. */
const parsedFiles = new WeakMap<FrontendFile, ParsedBlocks>();

function blocksOf(index: FrontendIndex, projectPath: string): ParsedBlocks | undefined {
  const file = index.get(projectPath);
  if (file === undefined) { return undefined; }
  let parsed = parsedFiles.get(file);
  if (parsed === undefined) {
    parsed = {
      blocks: twigBlocks(file.source),
      calls: twigBlockCalls(file.source),
      dynamicBlockCall: hasDynamicBlockCall(file.source),
      selfFormTheme: hasSelfFormTheme(file.source),
      uses: twigUseClauses(file.source),
    };
    parsedFiles.set(file, parsed);
  }
  return parsed;
}

/** The block under the cursor, and the chain it is read against. */
interface Located {
  readonly session: ProjectSession;
  readonly source: string;
  readonly template: IndexedTemplate | undefined;
  readonly block: TwigBlock;
  readonly origin: vscode.Range;
  /** True when the cursor sits on a literal `block('name')` call rather than a `{% block %}` declaration. */
  readonly isCall?: boolean;
  /** Where the ancestor walk starts: the layout this template extends, or the template an embed names. */
  readonly root: TemplateParent;
}

/**
 * Twig inheritance, read both ways.
 *
 * A child's block overrides the nearest ancestor's block of that name, and
 * nothing in either file says so: the child names the layout on its first
 * line and never the block, and the layout does not know its children at
 * all. Definition goes up the chain, references go both ways, completion
 * offers the ancestors' names, and a block no ancestor defines is reported,
 * because Twig renders nothing for it and says nothing either.
 *
 * Sources come from the frontend index, which holds every template's text
 * with open buffers ahead of the disk, so an unsaved layout counts.
 */
export class TwigBlockProvider implements vscode.DefinitionProvider, vscode.HoverProvider, vscode.ReferenceProvider, vscode.CompletionItemProvider {
  constructor(private readonly sessions: SessionManager) {}

  provideDefinition(document: vscode.TextDocument, position: vscode.Position): vscode.LocationLink[] | undefined {
    const slot = this.locateSlot(document, position);
    if (slot !== undefined) {
      const target = slot.definitions.find((entry) => entry.block.name === slot.name);
      if (target === undefined) { return undefined; }
      return [{
        originSelectionRange: slot.origin,
        targetUri: slot.session.uriFor(target.template),
        targetRange: rangeInSource(target.source, target.block.range),
        targetSelectionRange: rangeInSource(target.source, target.block.nameRange),
      }];
    }
    const at = this.locate(document, position);
    if (!at) { return undefined; }
    if (at.isCall) {
      const local = twigBlocks(at.source).find((entry) => entry.embed === undefined && entry.component === undefined && entry.name === at.block.name);
      if (local !== undefined) {
        return [{
          originSelectionRange: at.origin,
          targetUri: document.uri,
          targetRange: rangeOf(document, local.range),
          targetSelectionRange: rangeOf(document, local.nameRange),
        }];
      }
    }
    const target = this.above(at)[0];
    if (!target) { return undefined; }
    return [{ originSelectionRange: at.origin, targetUri: at.session.uriFor(target.template),
      targetRange: rangeInSource(target.source, target.block.range), targetSelectionRange: rangeInSource(target.source, target.block.nameRange) }];
  }

  provideHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
    const slot = this.locateSlot(document, position);
    if (slot !== undefined && slot.name.length > 0) {
      const target = slot.definitions.find((entry) => entry.block.name === slot.name);
      const content = hoverMarkdown();
      content.appendMarkdown(`$(symbol-namespace) **Component slot** · ${inlineCode(`<twig:block name="${slot.name}">`)}\n\n---\n\n`);
      if (target !== undefined) {
        content.appendMarkdown(
          `Overrides ${inlineCode(`{% block ${slot.name} %}`)} in ${inlineCode(`<twig:${slot.component}>`)} (${fileLink(slot.session, target.template.projectPath, target.template.name)}).`,
        );
      } else {
        content.appendMarkdown(
          `Targets block ${inlineCode(slot.name)} on ${inlineCode(`<twig:${slot.component}>`)}.`,
        );
      }
      return new vscode.Hover(content, slot.origin);
    }
    const at = this.locate(document, position);
    if (!at) { return undefined; }
    const chain = ancestorsOf(this.sessions, at.session, at.root);
    const nearest = chain.definitions.find((entry) => entry.block.name === at.block.name);
    const below = this.below(at);
    const slotOverrides = this.componentSlotsBelow(at);
    const content = hoverMarkdown();
    content.appendMarkdown(
      at.isCall
        ? `$(symbol-namespace) **Twig block call** · ${inlineCode(`block('${at.block.name}')`)}\n\n---\n\n`
        : `$(symbol-namespace) **Twig block** · ${inlineCode(`{% block ${at.block.name} %}`)}\n\n---\n\n`,
    );
    if (at.isCall) {
      const local = twigBlocks(at.source).find((entry) => entry.embed === undefined && entry.component === undefined && entry.name === at.block.name);
      if (local !== undefined) {
        content.appendMarkdown(`Renders or checks ${inlineCode(`{% block ${at.block.name} %}`)} defined in this template.`);
      } else if (nearest) {
        content.appendMarkdown(`Renders or checks ${inlineCode(`{% block ${at.block.name} %}`)} from ${fileLink(at.session, nearest.template.projectPath, nearest.template.name)}.`);
      } else {
        content.appendMarkdown(`Queries optional block ${inlineCode(at.block.name)} on this template chain.`);
      }
    } else if (nearest) {
      content.appendMarkdown(`Overrides ${inlineCode(`{% block ${at.block.name} %}`)} in ${fileLink(at.session, nearest.template.projectPath, nearest.template.name)}.`);
    } else if (at.root.dynamic) {
      content.appendMarkdown(`Extends a template named at runtime, so what ${inlineCode(`{% block ${at.block.name} %}`)} overrides cannot be known.`);
    } else if (at.root.name !== undefined && chain.referenced.has(at.block.name)) {
      content.appendMarkdown(`Provides optional ${inlineCode(`{% block ${at.block.name} %}`)}, queried via ${inlineCode(`block('${at.block.name}')`)} in an ancestor.`);
    } else if (at.root.name !== undefined && chain.complete && !chain.hasDynamicBlockCall && !hasDynamicBlockCall(at.source)) {
      content.appendMarkdown(`No ancestor of this template defines a block named ${inlineCode(at.block.name)}, so Twig never renders it.`);
    } else {
      content.appendMarkdown(`Defines ${inlineCode(`{% block ${at.block.name} %}`)}.`);
    }
    const overriddenLinks: string[] = [];
    const seenPaths = new Set<string>();
    for (const entry of below) {
      if (seenPaths.has(entry.template.projectPath)) { continue; }
      seenPaths.add(entry.template.projectPath);
      overriddenLinks.push(fileLink(at.session, entry.template.projectPath, entry.template.name));
    }
    for (const entry of slotOverrides) {
      if (seenPaths.has(entry.projectPath)) { continue; }
      seenPaths.add(entry.projectPath);
      const label = at.session.index.namesForProjectPath(entry.projectPath)[0] ?? entry.projectPath;
      overriddenLinks.push(`${fileLink(at.session, entry.projectPath, label)} (${inlineCode(`<twig:${entry.component}>`)})`);
    }
    if (overriddenLinks.length > 0) {
      content.appendMarkdown(`\n\n**Overridden in:** ${overriddenLinks.join(', ')}.`);
    }
    return new vscode.Hover(content, at.origin);
  }

  provideReferences(document: vscode.TextDocument, position: vscode.Position): vscode.Location[] | undefined {
    const slot = this.locateSlot(document, position);
    if (slot !== undefined && slot.name.length > 0) {
      const index = frontendIndex(this.sessions, slot.session);
      const defLocations = slot.definitions
        .filter((entry) => entry.block.name === slot.name)
        .map((entry) => new vscode.Location(slot.session.uriFor(entry.template), rangeInSource(entry.source, entry.block.nameRange)));
      const siblingSlots = index.componentSlotsFor(slot.component, slot.name)
        .filter((entry) => this.sessions.owns(slot.session, entry.projectPath));
      return deduplicateLocations([
        ...defLocations,
        new vscode.Location(document.uri, slot.origin),
        ...locationsForIndexedRanges(slot.session, index, siblingSlots),
      ]);
    }
    const at = this.locate(document, position);
    if (!at) { return undefined; }
    const lineIndices = new Map<string, LineIndex>();
    const rangeFor = (entry: BlockDefinition): vscode.Range => {
      let index = lineIndices.get(entry.template.projectPath);
      if (index === undefined) {
        index = new LineIndex(entry.source);
        lineIndices.set(entry.template.projectPath, index);
      }
      return index.rangeOf(entry.block.nameRange);
    };
    const index = frontendIndex(this.sessions, at.session);
    const slotLocations = at.block.component !== undefined
      ? locationsForIndexedRanges(
        at.session,
        index,
        index.componentSlotsFor(at.block.component, at.block.name).filter((s) => this.sessions.owns(at.session, s.projectPath)),
      )
      : locationsForIndexedRanges(at.session, index, this.componentSlotsBelow(at));
    return deduplicateLocations([
      new vscode.Location(document.uri, rangeOf(document, at.block.nameRange)),
      ...[...this.above(at), ...this.below(at)].map((entry) =>
        new vscode.Location(at.session.uriFor(entry.template), rangeFor(entry))),
      ...slotLocations,
    ]);
  }

  /** Inside `{% block` or `<twig:block name="...">`, the block names the parent/component declares. */
  provideCompletionItems(document: vscode.TextDocument, position: vscode.Position): vscode.CompletionItem[] | undefined {
    const slot = this.locateSlot(document, position);
    if (slot !== undefined) {
      const offered = new Map<string, BlockDefinition>();
      for (const entry of slot.definitions) {
        if (!offered.has(entry.block.name)) { offered.set(entry.block.name, entry); }
      }
      return [...offered.values()].map((entry) => {
        const item = new vscode.CompletionItem(entry.block.name, vscode.CompletionItemKind.Property);
        item.detail = `Wicker · <twig:${slot.component}> block`;
        item.documentation = `Overrides {% block ${entry.block.name} %} in ${entry.template.name}.`;
        item.range = slot.origin;
        return item;
      });
    }
    const session = this.sessions.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    if (!session || path === undefined) { return undefined; }
    const source = readDocumentText(document);
    if (source === undefined) { return undefined; }
    const offset = document.offsetAt(position);
    const region = lexTwigRegions(source).find((entry) => entry.kind === 'statement' && offset >= entry.innerStart && offset <= entry.innerEnd);
    const typed = region && /^\s*block\s+(\w*)$/.exec(source.slice(region.innerStart, offset));
    if (!region || !typed) { return undefined; }

    const embed = twigEmbeds(source).find((entry) => offset >= entry.range.start && offset <= entry.range.end);
    const compTag = embed === undefined
      ? twigComponentTags(source).find((entry) => offset >= entry.range.start && offset <= entry.range.end)
      : undefined;
    const root = embed !== undefined
      ? embedParent(embed.template)
      : compTag !== undefined
        ? componentTagParent(session, compTag.component)
        : parentOf(source);
    const defined = new Set(twigBlocks(source)
      .filter((block) => block.embed === embed?.template && block.component === compTag?.component
        && !(offset >= block.nameRange.start && offset <= block.nameRange.end))
      .map((block) => block.name));
    const offered = new Map<string, BlockDefinition>();
    for (const entry of ancestorsOf(this.sessions, session, root).definitions) {
      if (!defined.has(entry.block.name) && !offered.has(entry.block.name)) { offered.set(entry.block.name, entry); }
    }
    const prefixStart = offset - (typed[1]?.length ?? 0);
    return [...offered.values()].map((entry) => {
      const item = new vscode.CompletionItem(entry.block.name, vscode.CompletionItemKind.Property);
      item.detail = 'Wicker · Twig block';
      item.documentation = `Overrides {% block ${entry.block.name} %} in ${entry.template.name}.`;
      item.range = new vscode.Range(document.positionAt(prefixStart), position);
      return item;
    });
  }

  /** Matches `<twig:block name="...">` inside an enclosing `<twig:Component>` and resolves that component's block chain. */
  private locateSlot(document: vscode.TextDocument, position: vscode.Position): {
    readonly session: ProjectSession;
    readonly component: string;
    readonly name: string;
    readonly origin: vscode.Range;
    readonly definitions: readonly BlockDefinition[];
  } | undefined {
    const session = this.sessions.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    if (!session || path === undefined || !path.endsWith('.twig')) { return undefined; }
    const source = readDocumentText(document);
    if (source === undefined) { return undefined; }
    const slot = componentSlotReferenceAt(source, document.offsetAt(position));
    if (slot === undefined) { return undefined; }
    const component = session.components.components.find((entry) => entry.name === slot.component);
    if (component === undefined) { return undefined; }
    const chain = ancestorsOf(this.sessions, session, { name: component.template, dynamic: false });
    return {
      session,
      component: component.name,
      name: slot.name,
      origin: rangeOf(document, slot.range),
      definitions: chain.definitions,
    };
  }

  /** Slot overrides (`<twig:block name="...">` / `{% component %} {% block %}`) targeting components backed by this template or its descendants. */
  private componentSlotsBelow(at: Located): readonly ComponentSlotUse[] {
    if (at.template === undefined || at.block.embed !== undefined || at.block.component !== undefined) { return []; }
    const session = at.session;
    const index = frontendIndex(this.sessions, session);
    const candidateTemplates = new Set<string>([at.template.projectPath]);
    const queue = [at.template];
    for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
      for (const templateName of session.index.namesForProjectPath(current.projectPath)) {
        for (const childPath of index.extendedBy(templateName)) {
          if (candidateTemplates.has(childPath)) { continue; }
          candidateTemplates.add(childPath);
          const child = session.index.namesForProjectPath(childPath).map((entry) => session.lookup(entry))
            .find((entry) => entry?.projectPath === childPath);
          if (child !== undefined) { queue.push(child); }
        }
      }
    }
    const slots: ComponentSlotUse[] = [];
    const seenComponents = new Set<string>();
    for (const tplPath of candidateTemplates) {
      for (const component of componentsForTemplate(this.sessions, session, tplPath)) {
        if (seenComponents.has(component.name)) { continue; }
        seenComponents.add(component.name);
        for (const slot of index.componentSlotsFor(component.name, at.block.name)) {
          if (this.sessions.owns(session, slot.projectPath)) {
            slots.push(slot);
          }
        }
      }
    }
    return slots;
  }

  /** The block whose name, or whose `parent()` call, sits under the cursor. */
  private locate(document: vscode.TextDocument, position: vscode.Position): Located | undefined {
    const session = this.sessions.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    if (!session || path === undefined || !path.endsWith('.twig')) { return undefined; }
    const source = readDocumentText(document);
    if (source === undefined) { return undefined; }
    const offset = document.offsetAt(position);
    const blocks = twigBlocks(source);
    let block = blocks.find((entry) =>
      (offset >= entry.nameRange.start && offset <= entry.nameRange.end) ||
      (entry.endNameRange !== undefined && offset >= entry.endNameRange.start && offset <= entry.endNameRange.end));
    let origin = block && rangeOf(
      document,
      block.endNameRange !== undefined && offset >= block.endNameRange.start && offset <= block.endNameRange.end
        ? block.endNameRange
        : block.nameRange,
    );
    let isCall = false;
    if (block === undefined) {
      const call = twigBlockCallRanges(source).find((entry) => offset >= entry.range.start && offset <= entry.range.end);
      if (call !== undefined) {
        isCall = true;
        origin = rangeOf(document, call.range);
        block = blocks.find((entry) => entry.embed === undefined && entry.component === undefined && entry.name === call.name) ?? {
          name: call.name,
          nameRange: call.range,
          range: call.range,
          depth: 0,
        };
      }
    }
    if (block === undefined) {
      // `{{ parent() }}` names no block; it means the innermost one around it.
      const word = document.getWordRangeAtPosition(position, /parent(?=\s*\()/);
      if (word === undefined) { return undefined; }
      block = [...blocks].reverse().find((entry) => offset >= entry.range.start && offset <= entry.range.end);
      origin = word;
    }
    if (block === undefined || origin === undefined) { return undefined; }
    const template = session.index.namesForProjectPath(path).map((name) => session.lookup(name))
      .find((entry) => entry?.projectPath === path);
    const root = block.embed !== undefined
      ? embedParent(block.embed)
      : block.component !== undefined
        ? componentTagParent(session, block.component)
        : parentOf(source);
    return { session, source, template, block, origin, ...(isCall ? { isCall: true } : {}), root };
  }

  /** Definitions of the block above this one, nearest first. */
  private above(at: Located): BlockDefinition[] {
    return ancestorsOf(this.sessions, at.session, at.root).definitions.filter((entry) => entry.block.name === at.block.name);
  }

  /** Definitions of the block in the templates extending this one, however deep. */
  private below(at: Located): BlockDefinition[] {
    if (at.template === undefined || at.block.embed !== undefined || at.block.component !== undefined) { return []; }
    const session = at.session;
    const index = frontendIndex(this.sessions, session);
    const found: BlockDefinition[] = [];
    const visited = new Set<string>([at.template.projectPath]);
    const queue = [at.template];
    for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
      for (const templateName of session.index.namesForProjectPath(current.projectPath)) {
        for (const childPath of index.extendedBy(templateName)) {
          if (visited.has(childPath)) { continue; }
          visited.add(childPath);
          const child = session.index.namesForProjectPath(childPath).map((entry) => session.lookup(entry))
            .find((entry) => entry?.projectPath === childPath);
          const childFile = index.get(childPath);
          const childParsed = blocksOf(index, childPath);
          if (child === undefined || childFile === undefined || childParsed === undefined) { continue; }
          for (const block of childParsed.blocks) {
            if (block.name === at.block.name && block.embed === undefined) {
              found.push({ template: child, source: childFile.source, block });
            }
          }
          queue.push(child);
        }
      }
    }
    return found;
  }
}

/**
 * Reports a top-level block that no ancestor defines.
 *
 * In a template that extends another, only blocks the chain declares are
 * rendered; a misspelt one is dropped without a word. Blocks inside an embed
 * belong to the embedded template and are left alone, as is a template
 * whose chain cannot be read to its end.
 */
export function twigBlockDiagnostics(sessions: SessionManager, session: ProjectSession, document: vscode.TextDocument): vscode.Diagnostic[] {
  const severity = severityFromSettings('unknownBlock', 'warning');
  const path = session.relativePathOf(enginePathOf(document.uri));
  if (severity === undefined || path === undefined || !path.endsWith('.twig')) { return []; }
  const source = readDocumentText(document);
  if (source === undefined) { return []; }
  const parent = parentOf(source);
  if (parent.name === undefined || parent.dynamic || hasSelfFormTheme(source) || hasDynamicBlockCall(source)) { return []; }
  const chain = ancestorsOf(sessions, session, parent);
  if (!chain.complete || chain.hasDynamicBlockCall) { return []; }
  const childUses = twigUseClauses(source);
  if (childUses.dynamic) { return []; }
  const known = new Set<string>([
    ...chain.definitions.map((entry) => entry.block.name),
    ...chain.referenced,
    ...twigBlockCalls(source),
  ]);
  const index = frontendIndex(sessions, session);
  for (const used of childUses.uses) {
    const usedTemplate = session.lookup(used.template);
    const usedParsed = usedTemplate === undefined ? undefined : blocksOf(index, usedTemplate.projectPath);
    if (usedTemplate === undefined || usedParsed === undefined || usedParsed.dynamicBlockCall) { return []; }
    for (const block of usedParsed.blocks) {
      if (block.embed === undefined) {
        known.add(block.name);
        const alias = used.aliases.get(block.name);
        if (alias !== undefined) { known.add(alias); }
      }
    }
    for (const alias of used.aliases.values()) { known.add(alias); }
    for (const name of usedParsed.calls) {
      known.add(name);
      const alias = used.aliases.get(name);
      if (alias !== undefined) { known.add(alias); }
    }
  }
  for (const site of session.renderSites.index.forTemplate(path, session.index)) {
    if (!sessions.owns(session, site.projectPath)) { continue; }
    if (site.kind === 'renderBlock' || site.kind === 'renderBlockView') {
      if (site.blockName === undefined) { return []; }
      known.add(site.blockName);
    }
  }
  return twigBlocks(source).filter((block) => block.depth === 0 && block.embed === undefined && block.component === undefined && !known.has(block.name)).map((block) => {
    const diagnostic = new vscode.Diagnostic(rangeOf(document, block.nameRange),
      `Block "${block.name}" is defined by no ancestor of this template, so Twig never renders it.`, severity);
    diagnostic.source = 'wicker';
    diagnostic.code = 'unknown-block';
    return diagnostic;
  });
}

/** Resolves the full block inheritance chain starting at `templateName` (including its own blocks and `{% use %}` traits). */
export function blockChainFor(sessions: SessionManager, session: ProjectSession, templateName: string): BlockChain {
  return ancestorsOf(sessions, session, { name: templateName, dynamic: false });
}

/**
 * Every block the chain above a template declares, nearest template first.
 *
 * A template's own blocks come before those it takes with `{% use %}`, and
 * both before its parent's. The walk is complete when it ends at a template
 * that extends nothing; it stops short at a template it cannot find, one
 * that names its parent at runtime, or a cycle.
 */
export function ancestorsOf(sessions: SessionManager, session: ProjectSession, root: TemplateParent): BlockChain {
  const index = frontendIndex(sessions, session);
  const definitions: BlockDefinition[] = [];
  const referenced = new Set<string>();
  const visited = new Set<string>();
  let complete = true;
  let dynamicCall = false;
  let next = root;
  while (next.name !== undefined) {
    const template = session.lookup(next.name);
    const file = template === undefined ? undefined : index.get(template.projectPath);
    const parsed = template === undefined ? undefined : blocksOf(index, template.projectPath);
    if (template === undefined || file === undefined || parsed === undefined || visited.has(template.projectPath)) {
      return { definitions, referenced, hasDynamicBlockCall: dynamicCall, complete: false };
    }
    visited.add(template.projectPath);
    if (parsed.dynamicBlockCall) { dynamicCall = true; }
    for (const block of parsed.blocks) {
      if (block.embed === undefined) { definitions.push({ template, source: file.source, block }); }
    }
    for (const name of parsed.calls) { referenced.add(name); }
    if (parsed.uses.dynamic) { complete = false; }
    for (const used of parsed.uses.uses) {
      const usedTemplate = session.lookup(used.template);
      const usedFile = usedTemplate === undefined ? undefined : index.get(usedTemplate.projectPath);
      const usedParsed = usedTemplate === undefined ? undefined : blocksOf(index, usedTemplate.projectPath);
      if (usedTemplate === undefined || usedFile === undefined || usedParsed === undefined) {
        complete = false;
        continue;
      }
      if (usedParsed.dynamicBlockCall) { dynamicCall = true; }
      for (const block of usedParsed.blocks) {
        if (block.embed === undefined) {
          const alias = used.aliases.get(block.name);
          definitions.push({
            template: usedTemplate,
            source: usedFile.source,
            block: alias === undefined ? block : { ...block, name: alias },
          });
        }
      }
      for (const name of usedParsed.calls) {
        referenced.add(name);
        const alias = used.aliases.get(name);
        if (alias !== undefined) { referenced.add(alias); }
      }
    }
    next = parentOf(file.source);
  }
  return { definitions, referenced, hasDynamicBlockCall: dynamicCall, complete: complete && !next.dynamic };
}

/** What a template extends: nothing, a literal name, or one named at runtime. */
export function parentOf(source: string): TemplateParent {
  const found = scanTwigTemplateReferences(source).find((reference) => reference.kind === 'extends');
  if (found === undefined) { return { dynamic: dynamicExtends(source) }; }
  return found.isCandidateList ? { dynamic: true } : { name: found.templateName, dynamic: false };
}

/** An embed's blocks are read against the template it names, as a child's are against its layout. */
function embedParent(template: string): TemplateParent {
  return template === '' ? { dynamic: true } : { name: template, dynamic: false };
}

/** A `{% component 'Name' %}` tag's blocks are read against that component's template chain. */
function componentTagParent(session: ProjectSession, componentName: string): TemplateParent {
  if (componentName === '') { return { dynamic: true }; }
  const component = session.components.components.find((entry) => entry.name === componentName);
  return component === undefined ? { dynamic: true } : { name: component.template, dynamic: false };
}

/** An `{% extends %}` whose argument is not a literal, which the reference scan leaves out. */
function dynamicExtends(source: string): boolean {
  return lexTwigRegions(source).some((region) => region.kind === 'statement' && /^\s*extends\b/.test(source.slice(region.innerStart, region.innerEnd)));
}
