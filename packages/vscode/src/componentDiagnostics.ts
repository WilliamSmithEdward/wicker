import * as vscode from 'vscode';

import {
  anonymousComponentProps,
  scanComponentDetails,
  type ComponentProp,
  type ComponentUsage,
  type TwigComponent,
} from '@wicker/core';

import { frontendIndex, readDocumentText } from './frontendProject.js';
import { enginePathOf } from './paths.js';
import { rangeOf } from './ranges.js';
import type { ProjectSession, SessionManager } from './session.js';
import { severityFromSettings } from './severity.js';
import { blockChainFor } from './twigBlocks.js';

/** True when `debug:twig-component` has answered cleanly for the current workspace state. */
export function hasCurrentComponentDiscovery(session: ProjectSession): boolean {
  const status = session.components.status;
  return session.discoveryCurrent &&
    !status.startsWith('unavailable') &&
    status !== 'Twig Components not detected';
}

/** Normalizes kebab-case HTML component attributes (`card-title`) to camelCase (`cardTitle`). */
function normalizeHtmlPropName(name: string): string {
  return name.replace(/-([a-zA-Z])/g, (_, ch: string) => ch.toUpperCase());
}

/** Required `{% props %}` declared by an anonymous component that `usage` does not supply. */
export function missingRequiredPropsForUsage(
  sessions: SessionManager,
  session: ProjectSession,
  component: TwigComponent,
  usage: ComponentUsage,
  cache?: Map<string, readonly ComponentProp[]>,
): readonly ComponentProp[] {
  if (component.className !== undefined || usage.closing === true || usage.propsComplete !== true) {
    return [];
  }
  let props = cache?.get(component.name);
  if (props === undefined) {
    const template = session.lookup(component.template);
    const source = template === undefined ? undefined : frontendIndex(sessions, session).get(template.projectPath)?.source;
    props = source === undefined ? [] : anonymousComponentProps(source);
    cache?.set(component.name, props);
  }
  const required = props.filter((prop) => prop.required === true);
  if (required.length === 0) { return []; }

  const supplied = new Set<string>();
  for (const prop of usage.props ?? []) {
    supplied.add(prop.name);
    if (usage.syntax === 'html') {
      supplied.add(normalizeHtmlPropName(prop.name));
    }
  }
  return required.filter((prop) => !supplied.has(prop.name));
}

/**
 * Reports Twig Component errors that fail at runtime or silently drop content:
 * 1. Unknown component names when fresh `debug:twig-component` discovery is available.
 * 2. Missing required `{% props %}` (no default value) on anonymous components,
 *    which throws a `LogicException` in Symfony UX TwigComponent.
 * 3. Unknown `<twig:block name="...">` or `{% component %} {% block %}` slots
 *    when the component's template chain is complete and defines no matching block.
 */
export function componentDiagnostics(
  sessions: SessionManager,
  session: ProjectSession,
  document: vscode.TextDocument,
): vscode.Diagnostic[] {
  const severity = severityFromSettings('componentProblems', 'warning');
  const path = session.relativePathOf(enginePathOf(document.uri));
  if (severity === undefined || path === undefined || !path.endsWith('.twig')) { return []; }

  const source = readDocumentText(document);
  if (source === undefined) { return []; }
  const scanned = scanComponentDetails(source);
  if (scanned.usages.length === 0 && scanned.slots.length === 0) { return []; }

  const byName = new Map(session.components.components.map((entry) => [entry.name, entry]));
  const canReportUnknown = hasCurrentComponentDiscovery(session);
  const propsCache = new Map<string, readonly ComponentProp[]>();
  const knownSlotsCache = new Map<string, ReadonlySet<string> | undefined>();
  const result: vscode.Diagnostic[] = [];

  for (const usage of scanned.usages) {
    if (usage.closing) { continue; }
    const component = byName.get(usage.name);
    if (component === undefined) {
      if (canReportUnknown) {
        const diagnostic = new vscode.Diagnostic(
          rangeOf(document, usage.range),
          `Component "${usage.name}" is not registered in this Symfony project.`,
          severity,
        );
        diagnostic.source = 'wicker';
        diagnostic.code = 'unknown-component';
        result.push(diagnostic);
      }
      continue;
    }

    const missing = missingRequiredPropsForUsage(sessions, session, component, usage, propsCache);
    if (missing.length > 0) {
      const names = missing.map((prop) => `"${prop.name}"`).join(', ');
      const diagnostic = new vscode.Diagnostic(
        rangeOf(document, usage.range),
        `Component "${component.name}" requires ${missing.length === 1 ? 'prop' : 'props'} ${names}, which this call does not pass.`,
        severity,
      );
      diagnostic.source = 'wicker';
      diagnostic.code = 'missing-required-prop';
      result.push(diagnostic);
    }
  }

  for (const slot of scanned.slots) {
    const component = byName.get(slot.component);
    if (component === undefined) { continue; }

    let knownSlots = knownSlotsCache.get(component.name);
    if (!knownSlotsCache.has(component.name)) {
      const chain = blockChainFor(sessions, session, component.template);
      knownSlots = chain.complete && !chain.hasDynamicBlockCall
        ? new Set([...chain.definitions.map((entry) => entry.block.name), ...chain.referenced])
        : undefined;
      knownSlotsCache.set(component.name, knownSlots);
    }
    if (knownSlots === undefined || knownSlots.has(slot.name)) { continue; }

    const diagnostic = new vscode.Diagnostic(
      rangeOf(document, slot.range),
      `Component "${component.name}" defines no block named "${slot.name}", so this slot will not render.`,
      severity,
    );
    diagnostic.source = 'wicker';
    diagnostic.code = 'unknown-component-slot';
    result.push(diagnostic);
  }

  return sessions.sessionFor(document) === session ? result : [];
}
