import * as vscode from 'vscode';
import { joinProjectPath, parseTemplateName } from '@wicker/core';

import { componentDiagnostics } from './componentDiagnostics.js';
import { MAX_ANALYZED_BYTES, readSourceText } from './frontendProject.js';
import { missingImportDiagnostics } from './importDiagnostics.js';
import { liveComponentDiagnostics } from './liveComponents.js';
import { sameDocumentUri } from './paths.js';
import { LineIndex } from './ranges.js';
import { forgetDocument, isSupported, templateReferencesIn } from './references.js';
import { routeDiagnostics } from './routeDiagnostics.js';
import type { ProjectSession, SessionManager } from './session.js';
import { severityFromSettings } from './severity.js';
import { stimulusMemberDiagnostics, unusedStimulusMemberDiagnostics } from './stimulusDiagnostics.js';
import { twigBlockDiagnostics } from './twigBlocks.js';
import { twigCallableDiagnostics } from './twigCallables.js';

const CHECKABLE_EXT = /\.(?:twig|php|[jt]s)$/i;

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
    ...componentDiagnostics(sessions, session, document),
    ...liveComponentDiagnostics(sessions, session, document),
    ...stimulusMemberDiagnostics(sessions, session, document),
  ];
}

/**
 * Evaluates Wicker diagnostics for a project-relative path without opening
 * closed files into VS Code's TextModel registry (avoiding memory bloat,
 * waking external language servers, or polluting the live Problems panel).
 *
 * Returns `undefined` when the file is unsupported, missing, non-regular, or
 * exceeds `MAX_ANALYZED_BYTES`.
 */
export async function collectDiagnosticsForProjectFile(
  sessions: SessionManager,
  session: ProjectSession,
  projectPath: string,
): Promise<vscode.Diagnostic[] | undefined> {
  if (!CHECKABLE_EXT.test(projectPath)) { return undefined; }
  const uri = session.uriOf(projectPath);
  const open = vscode.workspace.textDocuments.find((doc) => !doc.isClosed && sameDocumentUri(doc.uri, uri));
  if (open !== undefined) {
    return isCheckableDocument(open) ? collectDiagnosticsForDocument(sessions, session, open) : undefined;
  }

  const absolutePath = joinProjectPath(session.project.root, projectPath);
  if (!await session.fileSystem.isContainedRealPath(absolutePath)) {
    return undefined;
  }
  const stat = await session.fileSystem.stat(absolutePath);
  if (stat?.type !== 'file') {
    return undefined;
  }
  // `readSourceText` enforces `MAX_ANALYZED_BYTES` via stat before reading.
  const text = await readSourceText(session, projectPath, MAX_ANALYZED_BYTES);
  if (text === undefined) { return undefined; }

  const virtualDoc = createVirtualTextDocument(uri, languageIdForPath(projectPath), text);
  try {
    return collectDiagnosticsForDocument(sessions, session, virtualDoc);
  } finally {
    // Do not retain closed-file template scans in the open-document cache.
    forgetDocument(uri);
  }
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

function languageIdForPath(projectPath: string): string {
  const lower = projectPath.toLowerCase();
  if (lower.endsWith('.twig')) { return 'twig'; }
  if (lower.endsWith('.php')) { return 'php'; }
  if (lower.endsWith('.ts')) { return 'typescript'; }
  return 'javascript';
}

function createVirtualTextDocument(uri: vscode.Uri, languageId: string, text: string): vscode.TextDocument {
  const lineIndex = new LineIndex(text);
  const adapter = {
    uri,
    fileName: uri.fsPath,
    languageId,
    version: -1,
    isClosed: false,
    isDirty: false,
    isUntitled: false,
    getText(range?: vscode.Range): string {
      if (range === undefined) { return text; }
      return text.slice(lineIndex.offsetAt(range.start), lineIndex.offsetAt(range.end));
    },
    positionAt(offset: number): vscode.Position {
      return lineIndex.positionAt(offset);
    },
    offsetAt(position: vscode.Position): number {
      return lineIndex.offsetAt(position);
    },
  };
  return adapter as unknown as vscode.TextDocument;
}
