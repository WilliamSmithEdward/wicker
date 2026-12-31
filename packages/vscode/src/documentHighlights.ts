import {
  anonymousComponentProps,
  controllerForReference,
  lexTwigRegions,
  normalizeStimulusControllerName,
  outletUseRanges,
  resolveOutletReference,
  scanComponentDetails,
  scanTwigMacros,
  stimulusCallbackOwners,
  stimulusGeneratedMembers,
  stimulusHtmlName,
  stimulusIdentifier,
  stimulusOutletStem,
  stimulusMemberUseRanges,
  stimulusSource,
  tokenizeTwigExpression,
  twigBlockCallRanges,
  twigBlocks,
  twigMacroContextAt,
  type FrontendReference,
  type OffsetRange,
  type StimulusController,
  type StimulusMember,
} from '@wicker/core';
import * as vscode from 'vscode';

import {
  readDocumentText,
  scanOf,
  stimulusControllers,
  stimulusMemberName,
} from './frontendProject.js';
import { enginePathOf } from './paths.js';
import { rangeOf } from './ranges.js';
import { templateReferenceAt, templateReferencesIn } from './references.js';
import type { SessionManager } from './session.js';

/**
 * Highlights all co-linked symbols inside the active Twig template when the
 * cursor rests on a Stimulus controller, Stimulus member, Symfony route, Twig
 * component, or template reference.
 *
 * Placing the cursor on a Stimulus controller name highlights its mount plus
 * every action, target, value, class, outlet, and action parameter bound to
 * that same controller in the file.
 */
export class TwigDocumentHighlightProvider implements vscode.DocumentHighlightProvider {
  constructor(private readonly sessions: SessionManager) {}

  provideDocumentHighlights(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.DocumentHighlight[] | undefined {
    const session = this.sessions.sessionFor(document);
    const projectPath = session?.relativePathOf(enginePathOf(document.uri));
    if (!session || projectPath === undefined || !projectPath.endsWith('.twig')) {
      return undefined;
    }
    const source = readDocumentText(document);
    if (source === undefined) { return undefined; }
    const offset = document.offsetAt(position);

    // 1. Twig template references (`extends`, `include`, `embed`, etc.).
    const tplRef = templateReferenceAt(document, position);
    if (tplRef !== undefined) {
      const matches = templateReferencesIn(document)
        .filter((r) => r.templateName === tplRef.templateName)
        .map((r) => new vscode.DocumentHighlight(r.nameRange, vscode.DocumentHighlightKind.Read));
      return matches.length > 0 ? matches : undefined;
    }

    // 2. Twig component tags / calls (`<twig:Alert>`, `</twig:Alert>`, `component('Alert')`) + matching `<twig:block>` slots.
    const { usages: compUsages, slots: compSlots } = scanComponentDetails(source);
    const compAt = compUsages.find((u) => offset >= u.range.start && offset <= u.range.end);
    if (compAt !== undefined) {
      return [
        ...compUsages
          .filter((u) => u.name === compAt.name)
          .map((u) => new vscode.DocumentHighlight(rangeOf(document, u.range), vscode.DocumentHighlightKind.Read)),
        ...compSlots
          .filter((s) => s.component === compAt.name)
          .map((s) => new vscode.DocumentHighlight(rangeOf(document, s.range), vscode.DocumentHighlightKind.Read)),
      ];
    }
    const slotAt = compSlots.find((s) => offset >= s.range.start && offset <= s.range.end);
    if (slotAt !== undefined) {
      return [
        ...compUsages
          .filter((u) => u.name === slotAt.component)
          .map((u) => new vscode.DocumentHighlight(rangeOf(document, u.range), vscode.DocumentHighlightKind.Read)),
        ...compSlots
          .filter((s) => s.component === slotAt.component && s.name === slotAt.name)
          .map((s) => new vscode.DocumentHighlight(rangeOf(document, s.range), vscode.DocumentHighlightKind.Write)),
      ];
    }

    // 3. Declared `{% props %}` and their Twig expression/statement reads inside the same component template.
    const propHighlights = highlightDeclaredProps(document, source, offset);
    if (propHighlights !== undefined) {
      return propHighlights;
    }

    // 4. Twig blocks (`{% block %}`, `{% endblock name %}`, `block('name')`) and Twig macros.
    const blockHighlights = highlightTwigBlocks(document, source, offset);
    if (blockHighlights !== undefined) {
      return blockHighlights;
    }

    const macroHighlights = highlightTwigMacros(document, source, offset);
    if (macroHighlights !== undefined) {
      return macroHighlights;
    }

    // 5. Stimulus controllers, Stimulus members, routes, and assets.
    const scan = scanOf(session, projectPath, source, true);
    const controllers = stimulusControllers(this.sessions, session);
    const ref = scan.references.filter((r) => offset >= r.range.start && offset <= r.range.end).at(-1);
    if (!ref) { return undefined; }

    if (ref.kind === 'route' || ref.kind === 'asset' || ref.kind === 'entrypoint') {
      return scan.references
        .filter((r) => r.kind === ref.kind && r.name === ref.name && r.range.start < r.range.end)
        .map((r) => new vscode.DocumentHighlight(rangeOf(document, r.range), vscode.DocumentHighlightKind.Read));
    }

    const controllerHighlight = controllerUnderCursor(source, ref, controllers, offset);
    if (controllerHighlight !== undefined) {
      return highlightsForController(document, scan.references, controllers, controllerHighlight);
    }

    const memberHighlight = memberUnderCursor(ref, controllers);
    if (memberHighlight !== undefined) {
      return highlightsForMember(document, scan.references, controllers, memberHighlight);
    }

    return undefined;
  }
}

function controllerUnderCursor(
  source: string,
  ref: FrontendReference,
  controllers: readonly StimulusController[],
  offset: number,
): string | undefined {
  if (ref.kind === 'controller' && ref.name.length > 0) {
    return ref.name;
  }
  if (ref.kind === 'actionParam' && source.slice(ref.range.start, ref.range.end) === ref.name) {
    const owner = longestPrefixController(controllers, ref.name);
    if (owner && offset <= ref.range.start + owner.name.length) {
      return owner.name;
    }
  }
  if (ref.kind === 'outlet' && !ref.controller) {
    const resolved = resolveOutletReference(ref, controllers);
    if (resolved?.controller && offset <= ref.range.start + resolved.controller.length) {
      return resolved.controller;
    }
  }
  if ((ref.kind === 'value' || ref.kind === 'class') && !ref.controller) {
    const split = stimulusMemberName(ref, controllers);
    if (split.html && split.controllerName && offset <= ref.range.start + split.controllerName.length) {
      return split.controllerName;
    }
  }
  return undefined;
}

function memberUnderCursor(
  ref: FrontendReference,
  controllers: readonly StimulusController[],
): { readonly controller: string; readonly kind: 'action' | 'target' | 'value' | 'class' | 'outlet'; readonly key: string } | undefined {
  if (ref.kind === 'outlet') {
    const resolved = resolveOutletReference(ref, controllers);
    if (!resolved?.controller || resolved.name.length === 0) { return undefined; }
    return { controller: resolved.controller, kind: 'outlet', key: normalizeStimulusControllerName(resolved.name) };
  }
  if (ref.kind === 'action' || ref.kind === 'target' || ref.kind === 'value' || ref.kind === 'class') {
    const split = stimulusMemberName(ref, controllers);
    if (!split.controllerName || split.name.length === 0) { return undefined; }
    const key = ref.kind === 'action' || ref.kind === 'target' ? split.name : canonicalKey(split.name);
    return { controller: split.controllerName, kind: ref.kind, key };
  }
  return undefined;
}

function highlightsForController(
  document: vscode.TextDocument,
  references: readonly FrontendReference[],
  controllers: readonly StimulusController[],
  controllerName: string,
): vscode.DocumentHighlight[] {
  const highlights: vscode.DocumentHighlight[] = [];
  for (const ref of references) {
    if (ref.range.start >= ref.range.end) { continue; }
    if (ref.kind === 'controller' && ref.name === controllerName) {
      highlights.push(new vscode.DocumentHighlight(rangeOf(document, ref.range), vscode.DocumentHighlightKind.Write));
      continue;
    }
    if (ref.kind === 'outlet') {
      const resolved = resolveOutletReference(ref, controllers);
      if (resolved?.controller === controllerName) {
        highlights.push(new vscode.DocumentHighlight(rangeOf(document, ref.range), vscode.DocumentHighlightKind.Read));
      }
      continue;
    }
    if (ref.kind === 'actionParam') {
      const owner = longestPrefixController(controllers, ref.name);
      if (owner?.name === controllerName) {
        highlights.push(new vscode.DocumentHighlight(rangeOf(document, ref.range), vscode.DocumentHighlightKind.Read));
      }
      continue;
    }
    if (ref.kind === 'action' || ref.kind === 'target' || ref.kind === 'value' || ref.kind === 'class') {
      const owner = controllerForReference(ref, controllers)?.name ?? stimulusMemberName(ref, controllers).controllerName;
      if (owner === controllerName) {
        highlights.push(new vscode.DocumentHighlight(rangeOf(document, ref.range), vscode.DocumentHighlightKind.Read));
      }
    }
  }
  return highlights;
}

function highlightsForMember(
  document: vscode.TextDocument,
  references: readonly FrontendReference[],
  controllers: readonly StimulusController[],
  target: { readonly controller: string; readonly kind: 'action' | 'target' | 'value' | 'class' | 'outlet'; readonly key: string },
): vscode.DocumentHighlight[] {
  const highlights: vscode.DocumentHighlight[] = [];
  for (const ref of references) {
    if (ref.kind !== target.kind) { continue; }
    if (ref.kind === 'outlet') {
      const resolved = resolveOutletReference(ref, controllers);
      if (resolved?.controller === target.controller
        && normalizeStimulusControllerName(resolved.name) === target.key
        && resolved.range.start < resolved.range.end) {
        highlights.push(new vscode.DocumentHighlight(rangeOf(document, resolved.range), vscode.DocumentHighlightKind.Read));
      }
      continue;
    }
    const split = stimulusMemberName(ref, controllers);
    if (split.controllerName !== target.controller || split.range.start >= split.range.end) { continue; }
    const key = ref.kind === 'action' || ref.kind === 'target' ? split.name : canonicalKey(split.name);
    if (key === target.key) {
      highlights.push(new vscode.DocumentHighlight(rangeOf(document, split.range), vscode.DocumentHighlightKind.Read));
    }
  }
  return highlights;
}

function longestPrefixController(controllers: readonly StimulusController[], name: string): StimulusController | undefined {
  let best: StimulusController | undefined;
  for (const controller of controllers) {
    if (name.startsWith(`${controller.name}-`) && (best === undefined || controller.name.length > best.name.length)) {
      best = controller;
    }
  }
  return best;
}

function canonicalKey(name: string): string {
  return stimulusHtmlName(name).replaceAll('_', '-').toLowerCase();
}

/**
 * Highlights a `{% props %}` declaration together with every read of that prop
 * inside Twig expressions and statements of the same component template.
 */
function highlightDeclaredProps(
  document: vscode.TextDocument,
  source: string,
  offset: number,
): vscode.DocumentHighlight[] | undefined {
  const props = anonymousComponentProps(source);
  if (props.length === 0) { return undefined; }
  const propNames = new Set(props.map((p) => p.name));

  let targetName = props.find((p) => offset >= p.range.start && offset <= p.range.end)?.name;
  const occurrences = new Map<string, OffsetRange[]>();
  for (const name of propNames) { occurrences.set(name, []); }

  let verbatim = false;
  for (const region of lexTwigRegions(source)) {
    if (region.kind !== 'expression' && region.kind !== 'statement') { continue; }
    const tokens = tokenizeTwigExpression(source, region.innerStart, region.innerEnd);
    const tag = region.kind === 'statement' ? tokens[0]?.value : undefined;
    if (tag === 'endverbatim') { verbatim = false; continue; }
    if (verbatim) { continue; }
    if (tag === 'verbatim') { verbatim = true; continue; }
    if (tag === 'props') { continue; }

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.kind !== 'name' || !propNames.has(tok.value)) { continue; }
      if (region.kind === 'statement' && i === 0) { continue; }
      if (region.kind === 'statement' && i === 1 && (tag === 'block' || tag === 'endblock' || tag === 'macro')) { continue; }
      const prev = tokens[i - 1]?.value;
      const next = tokens[i + 1]?.value;
      if (prev === '.' || prev === '?.' || prev === '|') { continue; }
      if (next === '(') { continue; }
      if (next === ':' && (prev === '{' || prev === ',')) { continue; }
      const range: OffsetRange = { start: tok.start, end: tok.end };
      occurrences.get(tok.value)!.push(range);
      if (targetName === undefined && offset >= range.start && offset <= range.end) {
        targetName = tok.value;
      }
    }
  }

  if (targetName === undefined) { return undefined; }
  const highlights: vscode.DocumentHighlight[] = [];
  for (const prop of props) {
    if (prop.name === targetName) {
      highlights.push(new vscode.DocumentHighlight(rangeOf(document, prop.range), vscode.DocumentHighlightKind.Write));
    }
  }
  for (const range of occurrences.get(targetName) ?? []) {
    highlights.push(new vscode.DocumentHighlight(rangeOf(document, range), vscode.DocumentHighlightKind.Read));
  }
  return highlights.length > 0 ? highlights : undefined;
}

/**
 * Highlights matching `{% block name %}`, `{% endblock name %}`, and literal
 * `block('name')` occurrences in the same Twig template.
 */
function highlightTwigBlocks(
  document: vscode.TextDocument,
  source: string,
  offset: number,
): vscode.DocumentHighlight[] | undefined {
  const blocks = twigBlocks(source);
  const calls = twigBlockCallRanges(source);

  let targetName: string | undefined;
  let targetEmbed: string | undefined;
  let targetComponent: string | undefined;

  for (const block of blocks) {
    if (contains(block.nameRange, offset) || (block.endNameRange !== undefined && contains(block.endNameRange, offset))) {
      targetName = block.name;
      targetEmbed = block.embed;
      targetComponent = block.component;
      break;
    }
  }
  if (targetName === undefined) {
    const call = calls.find((entry) => contains(entry.range, offset));
    if (call === undefined) { return undefined; }
    targetName = call.name;
  }

  const highlights: vscode.DocumentHighlight[] = [];
  for (const block of blocks) {
    if (block.name !== targetName || block.embed !== targetEmbed || block.component !== targetComponent) { continue; }
    highlights.push(new vscode.DocumentHighlight(rangeOf(document, block.nameRange), vscode.DocumentHighlightKind.Write));
    if (block.endNameRange !== undefined) {
      highlights.push(new vscode.DocumentHighlight(rangeOf(document, block.endNameRange), vscode.DocumentHighlightKind.Write));
    }
  }
  if (targetEmbed === undefined && targetComponent === undefined) {
    for (const call of calls) {
      if (call.name === targetName) {
        highlights.push(new vscode.DocumentHighlight(rangeOf(document, call.range), vscode.DocumentHighlightKind.Read));
      }
    }
  }
  return highlights.length > 0 ? highlights : undefined;
}

/**
 * Highlights co-linked Twig macro declarations, namespace/direct imports, and
 * call sites within the same template.
 */
function highlightTwigMacros(
  document: vscode.TextDocument,
  source: string,
  offset: number,
): vscode.DocumentHighlight[] | undefined {
  const ctx = twigMacroContextAt(source, offset);
  if (ctx === undefined || ctx.kind === 'from-complete') { return undefined; }
  const scanned = scanTwigMacros(source);

  if (ctx.kind === 'import-alias') {
    const highlights: vscode.DocumentHighlight[] = [
      new vscode.DocumentHighlight(rangeOf(document, ctx.import.aliasRange), vscode.DocumentHighlightKind.Write),
    ];
    for (const call of scanned.calls) {
      if (call.kind === 'qualified' && call.alias === ctx.import.alias && call.aliasRange !== undefined) {
        highlights.push(new vscode.DocumentHighlight(rangeOf(document, call.aliasRange), vscode.DocumentHighlightKind.Read));
      }
    }
    return highlights;
  }

  const isSameSource = (
    a: { readonly self: boolean; readonly template?: string },
    b: { readonly self: boolean; readonly template?: string },
  ): boolean => a.self === b.self && a.template === b.template;

  let sourceSpec: { readonly self: boolean; readonly template?: string };
  let macroName: string;
  if (ctx.kind === 'declaration') {
    sourceSpec = { self: true };
    macroName = ctx.macro.name;
  } else if (ctx.kind === 'qualified-call') {
    if (ctx.macroName.length === 0) { return undefined; }
    sourceSpec = { self: ctx.import.self, ...(ctx.import.template === undefined ? {} : { template: ctx.import.template }) };
    macroName = ctx.macroName;
  } else if (ctx.kind === 'direct-call') {
    sourceSpec = { self: ctx.binding.self, ...(ctx.binding.template === undefined ? {} : { template: ctx.binding.template }) };
    macroName = ctx.binding.importedName;
  } else {
    sourceSpec = { self: ctx.binding.self, ...(ctx.binding.template === undefined ? {} : { template: ctx.binding.template }) };
    macroName = ctx.binding.importedName;
  }

  const seen = new Set<string>();
  const highlights: vscode.DocumentHighlight[] = [];
  const push = (range: OffsetRange, kind: vscode.DocumentHighlightKind): void => {
    const key = `${range.start}:${range.end}`;
    if (seen.has(key)) { return; }
    seen.add(key);
    highlights.push(new vscode.DocumentHighlight(rangeOf(document, range), kind));
  };

  if (sourceSpec.self) {
    for (const decl of scanned.declarations) {
      if (decl.name === macroName) { push(decl.nameRange, vscode.DocumentHighlightKind.Write); }
    }
  }
  for (const imp of scanned.directImports) {
    if (imp.importedName === macroName && isSameSource(imp, sourceSpec)) {
      push(imp.importedNameRange, vscode.DocumentHighlightKind.Write);
      if (imp.localNameRange.start !== imp.importedNameRange.start) {
        push(imp.localNameRange, vscode.DocumentHighlightKind.Write);
      }
    }
  }
  for (const call of scanned.calls) {
    if (call.kind === 'qualified' && call.name === macroName && call.namespaceImport !== undefined && isSameSource(call.namespaceImport, sourceSpec)) {
      push(call.nameRange, vscode.DocumentHighlightKind.Read);
    } else if (call.kind === 'direct' && call.directImport !== undefined && call.directImport.importedName === macroName && isSameSource(call.directImport, sourceSpec)) {
      push(call.nameRange, vscode.DocumentHighlightKind.Read);
    }
  }
  return highlights.length > 0 ? highlights : undefined;
}

/**
 * Highlights a Stimulus member's `static` declaration alongside every generated
 * `this.*` property access and lifecycle callback in the same JS/TS controller.
 *
 * Returns `undefined` anywhere outside Stimulus members so TypeScript's own
 * document highlights remain undisturbed for normal JS/TS identifiers.
 */
export class StimulusDocumentHighlightProvider implements vscode.DocumentHighlightProvider {
  constructor(private readonly sessions: SessionManager) {}

  provideDocumentHighlights(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.DocumentHighlight[] | undefined {
    if (!/\.[jt]s$/.test(document.uri.path)) { return undefined; }
    const session = this.sessions.sessionFor(document);
    const projectPath = session?.relativePathOf(enginePathOf(document.uri));
    if (session === undefined || projectPath === undefined) { return undefined; }
    const isController = stimulusIdentifier(projectPath) !== undefined ||
      session.frontend.controllers.some((entry) => entry.projectPath === projectPath);
    if (!isController) { return undefined; }

    const source = readDocumentText(document);
    if (source === undefined) { return undefined; }
    const offset = document.offsetAt(position);
    const info = stimulusSource(source);

    let matched: { readonly kind: 'target' | 'value' | 'class' | 'outlet'; readonly member: StimulusMember } | undefined;

    const groups: readonly ['target' | 'value' | 'class' | 'outlet', readonly StimulusMember[]][] = [
      ['target', info.targets],
      ['value', info.values],
      ['class', info.classes],
      ['outlet', info.outlets],
    ];
    for (const [kind, members] of groups) {
      const hit = members.find((m) => contains(m.range, offset));
      if (hit !== undefined) {
        matched = { kind, member: hit };
        break;
      }
    }

    if (matched === undefined) {
      const generated = stimulusGeneratedMembers(info);
      const access = info.accesses.find((a) => a.receiver === undefined && contains(a.range, offset));
      if (access !== undefined) {
        const gen = generated.find((entry) => entry.name === access.name);
        if (gen !== undefined) {
          matched = { kind: gen.kind, member: gen.declaration };
        }
      }
    }

    if (matched === undefined) {
      const owner = stimulusCallbackOwners(info).find((entry) => contains(entry.callback.range, offset));
      if (owner !== undefined) {
        matched = { kind: owner.kind, member: owner.declaration };
      }
    }

    if (matched === undefined) {
      const outletCb = info.outletCallbacks.find((cb) => contains(cb.range, offset));
      if (outletCb !== undefined) {
        const outlet = info.outlets.find((o) =>
          [`${stimulusOutletStem(o.name)}OutletConnected`, `${stimulusOutletStem(o.name)}OutletDisconnected`].includes(outletCb.name));
        if (outlet !== undefined) {
          matched = { kind: 'outlet', member: outlet };
        }
      }
    }

    if (matched === undefined) { return undefined; }

    const uses = matched.kind === 'outlet'
      ? outletUseRanges(info, matched.member.name)
      : stimulusMemberUseRanges(info, matched.kind, matched.member.name);
    const seen = new Set<string>([`${matched.member.range.start}:${matched.member.range.end}`]);
    const highlights: vscode.DocumentHighlight[] = [
      new vscode.DocumentHighlight(rangeOf(document, matched.member.range), vscode.DocumentHighlightKind.Write),
    ];
    for (const range of uses) {
      const key = `${range.start}:${range.end}`;
      if (seen.has(key)) { continue; }
      seen.add(key);
      highlights.push(new vscode.DocumentHighlight(rangeOf(document, range), vscode.DocumentHighlightKind.Read));
    }
    return highlights;
  }
}

function contains(range: OffsetRange, offset: number): boolean {
  return offset >= range.start && offset <= range.end;
}
