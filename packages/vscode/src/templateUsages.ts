import * as vscode from 'vscode';

import {
  classToProjectPaths,
  componentClassSource,
  controllerForReference,
  type ComponentUse,
  type FrontendIndex,
  type IncomingUse,
  type OffsetRange,
  type RenderSite,
  type TwigComponent,
  type TwigReferenceKind,
} from '@wicker/core';

import { frontendIndex, readSourceText } from './frontendProject.js';
import { LineIndex } from './ranges.js';
import type { ProjectSession, SessionManager } from './session.js';
import { counted } from './text.js';

const KIND_SINGULAR: Record<TwigReferenceKind, string> = {
  'extends': 'extend',
  'include': 'include',
  'include-function': 'include',
  'embed': 'embed',
  'use': 'use',
  'import': 'import',
  'from': 'import',
  'source-function': 'source() read',
  'form_theme': 'form theme',
};

/** Registered Twig/Live components whose template resolves to `projectPath` in `session`. */
export function componentsForTemplate(
  sessions: SessionManager,
  session: ProjectSession,
  projectPath: string,
): readonly TwigComponent[] {
  return session.components.components.filter((component) => {
    const entry = session.lookup(component.template);
    return entry?.projectPath === projectPath && sessions.owns(session, entry.projectPath);
  });
}

/** Resolves a registered component's PHP class file path within `session`, if owned and unambiguous. */
export function componentClassPathOf(
  sessions: SessionManager,
  session: ProjectSession,
  component: TwigComponent,
): string | undefined {
  if (!component.className) { return undefined; }
  const indexed = frontendIndex(sessions, session).classPaths(component.className)
    .filter((candidate) => sessions.owns(session, candidate));
  if (indexed.length === 1) { return indexed[0]; }
  const manifest = session.components.manifest;
  if (!manifest) { return undefined; }
  for (const candidate of classToProjectPaths(manifest, component.className)) {
    if (sessions.owns(session, candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/** Registered Twig/Live components backed by the PHP class file at `projectPath`. */
export function componentsForClass(
  sessions: SessionManager,
  session: ProjectSession,
  projectPath: string,
): readonly TwigComponent[] {
  return session.components.components.filter((component) =>
    component.className !== undefined && componentClassPathOf(sessions, session, component) === projectPath);
}

/** Every opening `<twig:Name>`, `component('Name')`, or `{% component 'Name' %}` usage owned by `session`. */
export function componentUsagesOf(
  sessions: SessionManager,
  session: ProjectSession,
  componentName: string,
): readonly ComponentUse[] {
  return frontendIndex(sessions, session).componentUsedBy(componentName)
    .filter((use) => sessions.owns(session, use.projectPath));
}

/** Every exact incoming Twig reference (`extends`, `include`, `embed`, etc.) pointing to `projectPath`. */
export function templateIncomingUses(
  sessions: SessionManager,
  session: ProjectSession,
  projectPath: string,
): readonly IncomingUse[] {
  const index = frontendIndex(sessions, session);
  const seen = new Set<string>();
  const result: IncomingUse[] = [];
  for (const name of session.index.namesForProjectPath(projectPath)) {
    if (session.lookup(name)?.projectPath !== projectPath) { continue; }
    for (const use of index.incomingUses(name)) {
      if (!sessions.owns(session, use.projectPath)) { continue; }
      const key = `${use.projectPath}:${use.kind}:${use.range.start}:${use.range.end}`;
      if (seen.has(key)) { continue; }
      seen.add(key);
      result.push(use);
    }
  }
  result.sort((a, b) => a.projectPath.localeCompare(b.projectPath) || a.range.start - b.range.start);
  return result;
}

/** Converts indexed `{ projectPath, range }` sites into exact VS Code `Location`s without opening closed files. */
export function locationsForIndexedRanges(
  session: ProjectSession,
  index: FrontendIndex,
  entries: readonly { readonly projectPath: string; readonly range: OffsetRange }[],
): vscode.Location[] {
  const lineIndices = new Map<string, LineIndex | undefined>();
  const lineIndexFor = (projectPath: string): LineIndex | undefined => {
    if (lineIndices.has(projectPath)) { return lineIndices.get(projectPath); }
    const file = index.get(projectPath);
    const li = file?.sourceRetained ? new LineIndex(file.source) : undefined;
    lineIndices.set(projectPath, li);
    return li;
  };
  return entries.map((entry) => {
    const li = lineIndexFor(entry.projectPath);
    const range = li === undefined ? new vscode.Range(0, 0, 0, 0) : li.rangeOf(entry.range);
    return new vscode.Location(session.uriOf(entry.projectPath), range);
  });
}

/** Converts PHP render sites into exact VS Code `Location`s without loading closed TextModels. */
export async function locationsForRenderSites(
  session: ProjectSession,
  sites: readonly RenderSite[],
): Promise<vscode.Location[]> {
  const lineIndices = new Map<string, LineIndex | undefined>();
  const locations: vscode.Location[] = [];
  for (const site of sites) {
    if (!lineIndices.has(site.projectPath)) {
      const text = await readSourceText(session, site.projectPath);
      lineIndices.set(site.projectPath, text === undefined ? undefined : new LineIndex(text));
    }
    const li = lineIndices.get(site.projectPath);
    const range = li === undefined ? new vscode.Range(0, 0, 0, 0) : li.rangeOf(site.nameRange);
    locations.push(new vscode.Location(session.uriOf(site.projectPath), range));
  }
  return locations;
}

/** Every exact `data-controller` / `stimulus_controller()` mount (or fallback binding) location for `controllerName` in `session`. */
export function stimulusMountLocations(
  sessions: SessionManager,
  session: ProjectSession,
  controllerName: string,
): vscode.Location[] {
  const index = frontendIndex(sessions, session);
  const controllers = session.frontend.controllers;
  const entries: { readonly projectPath: string; readonly range: OffsetRange }[] = [];
  for (const file of index.all()) {
    if (!sessions.owns(session, file.projectPath)) { continue; }
    const mounts: OffsetRange[] = [];
    const bindings: OffsetRange[] = [];
    for (const ref of file.scan.references) {
      if (controllerForReference(ref, controllers)?.name !== controllerName) { continue; }
      if (ref.kind === 'controller') { mounts.push(ref.range); }
      else { bindings.push(ref.range); }
    }
    const chosen = mounts.length > 0 ? mounts : bindings.slice(0, 1);
    for (const range of chosen) {
      entries.push({ projectPath: file.projectPath, range });
    }
  }
  entries.sort((a, b) => a.projectPath.localeCompare(b.projectPath) || a.range.start - b.range.start);
  return deduplicateLocations(locationsForIndexedRanges(session, index, entries));
}

/** Deduplicates VS Code locations by URI + start/end position while preserving order. */
export function deduplicateLocations(locations: readonly vscode.Location[]): vscode.Location[] {
  const seen = new Set<string>();
  const result: vscode.Location[] = [];
  for (const loc of locations) {
    const key = `${loc.uri.toString()}:${loc.range.start.line}:${loc.range.start.character}:${loc.range.end.line}:${loc.range.end.character}`;
    if (seen.has(key)) { continue; }
    seen.add(key);
    result.push(loc);
  }
  return result;
}

/** Opens VS Code's native Peek References widget at `position` for `locations`. */
export async function showPeekReferences(
  uri: vscode.Uri,
  position: vscode.Position,
  locations: readonly vscode.Location[],
): Promise<void> {
  await vscode.commands.executeCommand(
    'editor.action.showReferences',
    uri,
    position,
    [...locations],
  );
}

/**
 * Calm label for grouped non-extends incoming Twig references on a reusable
 * partial, embed, macro, or form-theme file.
 */
export function partialLensTitle(uses: readonly IncomingUse[]): string {
  const files = new Set(uses.map((u) => u.projectPath)).size;
  const count = counted(files, 'template');
  if (uses.every((u) => u.kind === 'include' || u.kind === 'include-function')) {
    return `Included in ${count}`;
  }
  if (uses.every((u) => u.kind === 'embed')) {
    return `Embedded in ${count}`;
  }
  if (uses.every((u) => u.kind === 'import' || u.kind === 'from')) {
    return `Imported in ${count}`;
  }
  if (uses.every((u) => u.kind === 'form_theme')) {
    return `Form theme in ${count}`;
  }
  return `Used in ${count}`;
}

/**
 * Formats a concise breakdown of incoming Twig references plus the observed
 * `with { ... }` / `include(..., { ... })` context keys callers pass.
 */
export function incomingContractSummary(
  sessions: SessionManager,
  session: ProjectSession,
  projectPath: string,
  uses: readonly IncomingUse[],
): string {
  const byVerb = new Map<string, number>();
  for (const use of uses) {
    const label = KIND_SINGULAR[use.kind];
    byVerb.set(label, (byVerb.get(label) ?? 0) + 1);
  }
  const uniqueFiles = new Set(uses.map((u) => u.projectPath)).size;
  const parts = [...byVerb.entries()].map(([label, n]) => counted(n, label));
  const lines = [`${parts.join(', ')} across ${counted(uniqueFiles, 'template')}.`];
  const keys = observedCallerContextKeys(sessions, session, projectPath);
  if (keys.length > 0) {
    const shown = keys.slice(0, 12).map((entry) => entry.name);
    const suffix = keys.length > shown.length ? `, +${keys.length - shown.length} more` : '';
    lines.push(`Callers pass: ${shown.join(', ')}${suffix}.`);
  }
  lines.push('Click to peek all call sites.');
  return lines.join('\n');
}

/** Explicit context keys passed into `projectPath` across literal include/embed callers. */
export function observedCallerContextKeys(
  sessions: SessionManager,
  session: ProjectSession,
  projectPath: string,
): readonly { readonly name: string; readonly count: number }[] {
  return session.templateContexts.index.directIncomingContextKeys(
    projectPath,
    session.index,
    (path) => sessions.owns(session, path),
  );
}

/** Opens a component's PHP class file directly at its `class` declaration. */
export async function openComponentClassFile(
  sessions: SessionManager,
  session: ProjectSession,
  component: TwigComponent,
): Promise<void> {
  const classPath = componentClassPathOf(sessions, session, component);
  if (classPath === undefined) { return; }
  try {
    const document = await vscode.workspace.openTextDocument(session.uriOf(classPath));
    const parsed = component.className === undefined ? undefined : componentClassSource(document.getText(), component.className);
    const selection = parsed === undefined ? undefined : new vscode.Range(
      document.positionAt(parsed.range.start),
      document.positionAt(parsed.range.end),
    );
    await vscode.window.showTextDocument(document, { preview: true, ...(selection === undefined ? {} : { selection }) });
  } catch {
    // Ignore vanished file.
  }
}
