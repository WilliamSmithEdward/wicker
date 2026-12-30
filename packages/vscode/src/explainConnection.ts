import * as vscode from 'vscode';

import { enginePathOf } from './paths.js';
import type { SessionManager } from './session.js';

/**
 * Explains the Symfony, Twig, Stimulus, Component, Route, or AssetMapper
 * connection at the active cursor position in the Wicker output channel.
 *
 * Reads the live hover and definition providers so the explanation always
 * agrees with the editor's current buffers and console discovery.
 */
export async function explainConnection(
  sessions: SessionManager,
  output: vscode.OutputChannel,
): Promise<string | undefined> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showInformationMessage('Open a file and place the cursor on a Symfony, Twig, Stimulus, or AssetMapper connection first.');
    return undefined;
  }

  const document = editor.document;
  const position = editor.selection.active;
  const session = sessions.sessionFor(document);
  if (!session) {
    void vscode.window.showInformationMessage('Wicker is disabled or this file is not inside a detected Symfony project.');
    return undefined;
  }

  const projectPath = session.relativePathOf(enginePathOf(document.uri)) ?? document.uri.fsPath;
  const [hovers, definitions] = await Promise.all([
    vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', document.uri, position),
    vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>('vscode.executeDefinitionProvider', document.uri, position),
  ]);

  const sections: string[] = [];
  for (const hover of hovers ?? []) {
    for (const part of hover.contents) {
      const raw = typeof part === 'string' ? part : part.value;
      const cleaned = cleanMarkdown(raw);
      if (cleaned.length > 0 && !sections.includes(cleaned)) {
        sections.push(cleaned);
      }
    }
  }

  const targets: string[] = [];
  for (const link of definitions ?? []) {
    const uri = 'targetUri' in link ? link.targetUri : link.uri;
    const range = 'targetSelectionRange' in link && link.targetSelectionRange
      ? link.targetSelectionRange
      : 'targetRange' in link ? link.targetRange : link.range;
    const rel = session.relativePathOf(enginePathOf(uri)) ?? uri.fsPath;
    const entry = `${rel}:${range.start.line + 1}`;
    if (!targets.includes(entry)) { targets.push(entry); }
  }

  if (sections.length === 0 && targets.length === 0) {
    void vscode.window.showInformationMessage('No Wicker connection was found at the current cursor position.');
    return undefined;
  }

  const lines: string[] = [
    `Connection at ${projectPath}:${position.line + 1}:${position.character + 1}`,
    '',
  ];
  if (sections.length > 0) {
    lines.push(sections.join('\n\n'));
  }
  if (targets.length > 0) {
    if (sections.length > 0) { lines.push(''); }
    lines.push('Navigates to:');
    for (const target of targets) {
      lines.push(`  - ${target}`);
    }
  }

  const report = lines.join('\n');
  output.clear();
  output.appendLine(report);
  output.show(true);
  return report;
}

function cleanMarkdown(value: string): string {
  return value
    // Remove VS Code codicons such as `$(symbol-event)`.
    .replace(/\$\([a-z0-9-]+\)\s*/gi, '')
    // Turn markdown links `[label](url)` into readable text, keeping URLs for docs.
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1 ($2)')
    .replace(/\[([^\]]+)\]\(file:[^)]+\)/g, '$1')
    // Strip bold/italic/backtick noise while keeping fenced code blocks legible.
    .replace(/```[a-z]*\n([\s\S]*?)```/g, (_, code: string) => code.trimEnd())
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
