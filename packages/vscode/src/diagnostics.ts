import * as vscode from 'vscode';
import { parseTemplateName } from '@wicker/core';

import { missingImportDiagnostics } from './importDiagnostics.js';
import { liveComponentDiagnostics } from './liveComponents.js';
import { isSupported, templateReferencesIn } from './references.js';
import { routeDiagnostics } from './routeDiagnostics.js';
import type { ProjectSession, SessionManager } from './session.js';
import { severityFromSettings } from './severity.js';
import { stimulusMemberDiagnostics, unusedStimulusMemberDiagnostics } from './stimulusDiagnostics.js';
import { twigBlockDiagnostics } from './twigBlocks.js';
import { twigCallableDiagnostics } from './twigCallables.js';

/** True when Wicker produces diagnostics for this document (PHP, Twig, JS, or TS). */
export function isCheckableDocument(document: vscode.TextDocument): boolean {
  return isSupported(document) || /\.[jt]s$/.test(document.uri.path);
}

/**
 * Evaluates every Wicker diagnostic check for a single document against its
 * owning session. Shared by the live VS Code DiagnosticCollection and the MCP
 * server's on-demand file verifier so both surfaces agree identically.
 */
export function collectDiagnosticsForDocument(
  sessions: SessionManager,
  session: ProjectSession,
  document: vscode.TextDocument,
): vscode.Diagnostic[] {
  if (/\.[jt]s$/.test(document.uri.path)) {
    return [
      ...missingImportDiagnostics(sessions, session, document),
      ...unusedStimulusMemberDiagnostics(sessions, session, document),
    ];
  }
  if (!isSupported(document)) {
    return [];
  }
  return [
    ...buildTemplateDiagnostics(session, document),
    ...twigCallableDiagnostics(session, document),
    ...routeDiagnostics(sessions, session, document),
    ...twigBlockDiagnostics(sessions, session, document),
    ...liveComponentDiagnostics(sessions, session, document),
    ...stimulusMemberDiagnostics(sessions, session, document),
  ];
}

export function buildTemplateDiagnostics(
  session: ProjectSession,
  document: vscode.TextDocument,
): vscode.Diagnostic[] {
  const severity = severityFromSettings('missingTemplate', 'error');
  if (severity === undefined) {
    return [];
  }

  const result: vscode.Diagnostic[] = [];
  for (const reference of templateReferencesIn(document)) {
    // One of several candidates Twig tries in turn; a missing file is normal.
    if (reference.isCandidateList) {
      continue;
    }
    if (session.lookup(reference.templateName) !== undefined) {
      continue;
    }

    const parsed = parseTemplateName(reference.templateName);
    const unregistered = parsed.ok && parsed.value.namespace !== null &&
      !session.index.allNames().some((name) => name.startsWith(`@${parsed.value.namespace}/`));
    // Bundle namespaces come from the console. One it has not yet answered
    // for is not unregistered, so the report waits rather than flashing red.
    if (unregistered && session.consolePending) {
      continue;
    }
    const message = !parsed.ok
      ? parsed.problem.message
      : unregistered
        ? `Twig namespace "@${parsed.value.namespace}" is not registered in this project.`
        : `Template "${reference.templateName}" was not found.`;

    const diagnostic = new vscode.Diagnostic(reference.nameRange, message, severity);
    diagnostic.source = 'wicker';
    diagnostic.code = parsed.ok ? 'template-not-found' : parsed.problem.kind;
    result.push(diagnostic);
  }
  return result;
}
