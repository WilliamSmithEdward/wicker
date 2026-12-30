import {
  controllerForReference,
  resolveOutletReference,
  scanComponentReferences,
  stimulusHtmlName,
  type FrontendReference,
  type StimulusController,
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

    // 2. Twig component tags / calls (`<twig:Alert>`, `component('Alert')`).
    const compUsages = scanComponentReferences(source);
    const compAt = compUsages.find((u) => offset >= u.range.start && offset <= u.range.end);
    if (compAt !== undefined) {
      return compUsages
        .filter((u) => u.name === compAt.name)
        .map((u) => new vscode.DocumentHighlight(rangeOf(document, u.range), vscode.DocumentHighlightKind.Read));
    }

    // 3. Stimulus controllers, Stimulus members, routes, and assets.
    const scan = scanOf(session, projectPath, source, true);
    const controllers = stimulusControllers(this.sessions, session);
    const ref = scan.references.filter((r) => offset >= r.range.start && offset <= r.range.end).at(-1);
    if (!ref) { return undefined; }

    if (ref.kind === 'route' || ref.kind === 'asset' || ref.kind === 'entrypoint') {
      return scan.references
        .filter((r) => r.kind === ref.kind && r.name === ref.name)
        .map((r) => new vscode.DocumentHighlight(rangeOf(document, r.range), vscode.DocumentHighlightKind.Read));
    }

    const controllerHighlight = controllerUnderCursor(ref, controllers, offset);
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
  ref: FrontendReference,
  controllers: readonly StimulusController[],
  offset: number,
): string | undefined {
  if (ref.kind === 'controller' && ref.name.length > 0) {
    return ref.name;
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
): { readonly controller: string; readonly kind: 'action' | 'target' | 'value' | 'class' | 'outlet'; readonly canonical: string } | undefined {
  if (ref.kind === 'outlet') {
    const resolved = resolveOutletReference(ref, controllers);
    if (!resolved?.controller || resolved.name.length === 0) { return undefined; }
    return { controller: resolved.controller, kind: 'outlet', canonical: canonicalKey(resolved.name) };
  }
  if (ref.kind === 'action' || ref.kind === 'target' || ref.kind === 'value' || ref.kind === 'class') {
    const split = stimulusMemberName(ref, controllers);
    if (!split.controllerName || split.name.length === 0) { return undefined; }
    return { controller: split.controllerName, kind: ref.kind, canonical: canonicalKey(split.name) };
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
      if (ref.name.startsWith(`${controllerName}-`)) {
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
  target: { readonly controller: string; readonly kind: 'action' | 'target' | 'value' | 'class' | 'outlet'; readonly canonical: string },
): vscode.DocumentHighlight[] {
  const highlights: vscode.DocumentHighlight[] = [];
  for (const ref of references) {
    if (ref.kind !== target.kind) { continue; }
    if (ref.kind === 'outlet') {
      const resolved = resolveOutletReference(ref, controllers);
      if (resolved?.controller === target.controller && canonicalKey(resolved.name) === target.canonical) {
        highlights.push(new vscode.DocumentHighlight(rangeOf(document, resolved.range), vscode.DocumentHighlightKind.Read));
      }
      continue;
    }
    const split = stimulusMemberName(ref, controllers);
    if (split.controllerName === target.controller && canonicalKey(split.name) === target.canonical) {
      highlights.push(new vscode.DocumentHighlight(rangeOf(document, split.range), vscode.DocumentHighlightKind.Read));
    }
  }
  return highlights;
}

function canonicalKey(name: string): string {
  return stimulusHtmlName(name).replaceAll('_', '-').toLowerCase();
}
