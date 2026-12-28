import * as vscode from 'vscode';

import { controllerForReference, outletUseRanges, resolveOutletReference, stimulusHtmlName, stimulusMemberUseRanges, stimulusOutletStem,
  type FrontendReference, type StimulusController, type StimulusMember, type StimulusSource } from '@wicker/core';

import { frontendIndex, readDocumentText, scanOf, stimulusMemberName, stimulusSourceOf } from './frontendProject.js';
import { unresolvedReason } from './frontendProvider.js';
import { enginePathOf } from './paths.js';
import { rangeOf } from './ranges.js';
import { severityFromSettings } from './severity.js';
import type { ProjectSession, SessionManager } from './session.js';

/**
 * The two directions a Stimulus binding can be wrong, and the evidence for
 * each.
 *
 * A template asks for a member by name and the controller declares it by
 * name, with nothing between the two: no import, no type, no call. When they
 * disagree Stimulus attaches nothing and says nothing, in the browser or
 * anywhere else, which is the whole reason to check it here.
 *
 * A binding naming a member the controller does not declare is reported where
 * it is written. A declaration no binding fills is reported in the controller,
 * as a hint rather than a problem: the page is what would have to provide it,
 * and a page that does not is a fair thing to write.
 *
 * Both are suspended for a controller built on a base class of the project's
 * own. Only direct members are read, so the base's targets and methods are
 * invisible here, and calling them missing would be a confident wrong answer.
 */

/** The bindings a declaration exists for, which are the ones worth checking. */
const CHECKED: readonly FrontendReference['kind'][] = ['action', 'target', 'value', 'class', 'outlet'];

/** Stimulus' own base class. Anything else is a base whose members are not read here. */
const STIMULUS_BASE = 'Controller';

const NOUNS: Record<string, string> = { action: 'method', target: 'target', value: 'value', class: 'class', outlet: 'outlet' };

/** Reports a binding whose controller declares no such member. */
export function stimulusMemberDiagnostics(sessions: SessionManager, session: ProjectSession,
  document: vscode.TextDocument): vscode.Diagnostic[] {
  const severity = severityFromSettings('unknownStimulusMember', 'warning');
  const path = session.relativePathOf(enginePathOf(document.uri));
  if (severity === undefined || path === undefined || !path.endsWith('.twig')) { return []; }

  const controllers = session.frontend.controllers.filter((entry) => sessions.owns(session, entry.projectPath));
  if (controllers.length === 0) { return []; }
  const declarations = new Map<string, StimulusSource | undefined>();
  const result: vscode.Diagnostic[] = [];

  const source = readDocumentText(document);
  if (source === undefined) { return []; }
  for (const reference of scanOf(session, path, source, true).references) {
    if (!CHECKED.includes(reference.kind) || reference.name.length === 0) { continue; }
    // An outlet attribute names its controller only as a prefix of its own
    // name, and so does a value or a class, each by its own rule.
    const member = reference.kind === 'outlet'
      ? resolveOutletReference(reference, controllers) : reference;
    const controller = member && controllerForReference(member, controllers);
    if (!member || !controller) { continue; }
    const split = member.kind === 'outlet'
      ? { name: member.name, range: member.range, html: false } : stimulusMemberName(member, controllers);
    if (split.name.length === 0) { continue; }

    if (!declarations.has(controller.projectPath)) {
      const entry = frontendIndex(sessions, session).get(controller.projectPath);
      declarations.set(controller.projectPath, entry?.stimulus ?? (entry?.source === undefined ? undefined : stimulusSourceOf(session, controller.projectPath, entry.source)));
    }
    const declared = declarations.get(controller.projectPath);
    // Only direct members are read, so a controller on a base class of the
    // project's own is left alone rather than called wrong.
    if (declared === undefined || declared.bodyRange === undefined || declared.superClass !== STIMULUS_BASE) { continue; }
    if (membersOf(declared, member.kind).some((entry) => {
      if ((split.html ? stimulusHtmlName(entry.name) : entry.name) === split.name) { return true; }
      return (member.kind === 'value' || member.kind === 'class') &&
        stimulusHtmlName(entry.name).replaceAll('_', '-') === stimulusHtmlName(split.name).replaceAll('_', '-');
    })) { continue; }

    // The same sentence the hover gives, so the squiggle and the explanation
    // behind it do not describe the binding in two different ways.
    const diagnostic = new vscode.Diagnostic(rangeOf(document, split.range),
      unresolvedReason(member.kind, controller.name, controller.projectPath, split.name)
        ?? `${controller.name} declares no ${NOUNS[member.kind] ?? 'member'} "${split.name}", so Stimulus connects nothing here.`,
      severity);
    diagnostic.source = 'wicker';
    diagnostic.code = 'unknown-stimulus-member';
    result.push(diagnostic);
  }
  return sessions.sessionFor(document) === session ? result : [];
}

/**
 * Reports unused Stimulus declarations in a controller:
 *
 * 1. A `static targets`, `classes` or `outlets` entry no page binds (for a
 *    controller mounted somewhere in the project), since reading it throws
 *    where nothing provides it.
 * 2. A `static targets`, `values`, `classes` or `outlets` entry that the
 *    controller never reads through any generated `this.*` property or
 *    handles through a connected/disconnected/changed callback (when the
 *    controller does not use Stimulus's dynamic `this.targets` / `this.classes`
 *    / `this.outlets` / `this.data` API).
 *
 * Rendered faded (`DiagnosticTag.Unnecessary`) with a blue squiggle by default
 * (`DiagnosticSeverity.Information`). Suspended for controllers extending a
 * custom base class, whose inherited uses cannot be read here.
 */
export function unusedStimulusMemberDiagnostics(sessions: SessionManager, session: ProjectSession,
  document: vscode.TextDocument): vscode.Diagnostic[] {
  const severity = severityFromSettings('unusedStimulusMember', 'information');
  const path = session.relativePathOf(enginePathOf(document.uri));
  const controller = path === undefined ? undefined : session.frontend.controllers.find((entry) => entry.projectPath === path);
  if (severity === undefined || controller === undefined || !sessions.owns(session, controller.projectPath)) { return []; }

  const source = readDocumentText(document);
  if (source === undefined) { return []; }
  const declared = stimulusSourceOf(session, controller.projectPath, source);
  if (declared.bodyRange === undefined || declared.superClass !== STIMULUS_BASE) { return []; }

  const bound = boundMembers(sessions, session);
  const mounted = bound.has(controller.name);
  const controllerBindings = bound.get(controller.name);
  const result: vscode.Diagnostic[] = [];
  const reportedRanges = new Set<number>();

  if (mounted) {
    for (const kind of ['target', 'class', 'outlet'] as const) {
      for (const member of membersOf(declared, kind)) {
        if (
          controllerBindings?.has(`${kind}\u0000${member.name}`) === true ||
          controllerBindings?.has(`${kind}\u0000${stimulusHtmlName(member.name)}`) === true ||
          controllerBindings?.has(`${kind}\u0000${stimulusHtmlName(member.name).replaceAll('_', '-')}`) === true
        ) { continue; }
        const guarded = hasGuardAccess(declared, kind, member.name);
        const message = guarded
          ? `No page binds the ${NOUNS[kind]} "${member.name}".`
          : `No page binds the ${NOUNS[kind]} "${member.name}". Reading it throws where nothing provides it.`;
        const diagnostic = new vscode.Diagnostic(rangeOf(document, member.range), message, severity);
        diagnostic.source = 'wicker';
        diagnostic.code = 'unused-stimulus-member';
        diagnostic.tags = [vscode.DiagnosticTag.Unnecessary];
        result.push(diagnostic);
        reportedRanges.add(member.range.start);
      }
    }
  }

  for (const kind of ['target', 'value', 'class', 'outlet'] as const) {
    if (hasDynamicApiAccess(declared, kind)) { continue; }
    for (const member of membersOf(declared, kind)) {
      if (reportedRanges.has(member.range.start)) { continue; }
      const uses = kind === 'outlet'
        ? outletUseRanges(declared, member.name)
        : stimulusMemberUseRanges(declared, kind, member.name);
      if (uses.length > 0) { continue; }
      const staticName = kind === 'target' ? 'targets' : kind === 'value' ? 'values' : kind === 'class' ? 'classes' : 'outlets';
      const diagnostic = new vscode.Diagnostic(
        rangeOf(document, member.range),
        `The ${NOUNS[kind]} "${member.name}" is declared in static ${staticName} but never used in this controller.`,
        severity,
      );
      diagnostic.source = 'wicker';
      diagnostic.code = 'unused-stimulus-member-in-controller';
      diagnostic.tags = [vscode.DiagnosticTag.Unnecessary];
      result.push(diagnostic);
    }
  }
  return sessions.sessionFor(document) === session ? result : [];
}

function hasDynamicApiAccess(source: StimulusSource, kind: 'target' | 'value' | 'class' | 'outlet'): boolean {
  const api = kind === 'target' ? 'targets' : kind === 'class' ? 'classes' : kind === 'outlet' ? 'outlets' : 'data';
  return source.accesses.some((access) => access.receiver === undefined && (access.name === api || access.name === 'data'));
}

function hasGuardAccess(source: StimulusSource, kind: 'target' | 'class' | 'outlet', name: string): boolean {
  const stem = kind === 'outlet' ? stimulusOutletStem(name) : name;
  const suffix = kind === 'target' ? 'Target' : kind === 'class' ? 'Class' : 'Outlet';
  const guard = `has${stem.charAt(0).toUpperCase()}${stem.slice(1)}${suffix}`;
  return source.accesses.some((access) => access.receiver === undefined && access.name === guard);
}

function membersOf(source: StimulusSource, kind: FrontendReference['kind']): readonly StimulusMember[] {
  return kind === 'action' ? source.actions : kind === 'target' ? source.targets
    : kind === 'value' ? source.values : kind === 'outlet' ? source.outlets : source.classes;
}

/**
 * Every member each controller is bound to anywhere, built once per index.
 *
 * Scripts count as well as templates: a controller that writes markup of its
 * own binds from there, and a target filled that way is filled all the same.
 */
const memo = new WeakMap<object, { version: number; controllers: readonly StimulusController[]; bound: ReadonlyMap<string, ReadonlySet<string>> }>();

function boundMembers(sessions: SessionManager, session: ProjectSession): ReadonlyMap<string, ReadonlySet<string>> {
  const index = frontendIndex(sessions, session);
  const found = memo.get(index);
  if (found !== undefined && found.version === index.frontendVersion && found.controllers === session.frontend.controllers) {
    return found.bound;
  }

  const bound = new Map<string, Set<string>>();
  for (const file of index.all()) {
    for (const reference of file.scan.references) {
      const member = reference.kind === 'outlet'
        ? resolveOutletReference(reference, session.frontend.controllers) : reference;
      const controller = member && controllerForReference(member, session.frontend.controllers);
      if (!member || !controller) { continue; }
      const members = bound.get(controller.name) ?? new Set<string>();
      // A controller named anywhere gets an entry, so a mounted controller is
      // told apart from one no page has ever bound.
      if (member.kind !== 'controller') {
        const split = member.kind === 'outlet'
          ? { name: member.name, html: false }
          : stimulusMemberName(member, session.frontend.controllers);
        if (split.name.length > 0) {
          members.add(`${member.kind}\u0000${split.name}`);
          if (!split.html) {
            members.add(`${member.kind}\u0000${stimulusHtmlName(split.name).replaceAll('_', '-')}`);
          }
        }
      }
      bound.set(controller.name, members);
    }
  }
  memo.set(index, { version: index.frontendVersion, controllers: session.frontend.controllers, bound });
  return bound;
}
