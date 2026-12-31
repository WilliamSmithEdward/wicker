import * as vscode from 'vscode';

import { enginePathOf } from './paths.js';
import type { SessionManager } from './session.js';

export interface WickerHoverEntry {
  readonly selector: vscode.DocumentSelector;
  readonly provider: vscode.HoverProvider;
}

export interface WickerDefinitionEntry {
  readonly selector: vscode.DocumentSelector;
  readonly provider: vscode.DefinitionProvider;
}

export interface WickerExplainProviders {
  readonly hovers: readonly WickerHoverEntry[];
  readonly definitions: readonly WickerDefinitionEntry[];
}

/**
 * Explains the Symfony, Twig, Stimulus, Component, Route, or AssetMapper
 * connection at the active cursor position in the Wicker output channel.
 *
 * Queries Wicker's own registered hover and definition providers directly so
 * third-party or built-in HTML/CSS/JS/PHP language servers never pollute the
 * explanation when the cursor is on non-Wicker code.
 */
export async function explainConnection(
  sessions: SessionManager,
  output: vscode.OutputChannel,
  providers: WickerExplainProviders,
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

  const tokenSource = new vscode.CancellationTokenSource();
  try {
    const projectPath = session.relativePathOf(enginePathOf(document.uri)) ?? document.uri.fsPath;
    const hoverCalls = providers.hovers
      .filter((entry) => vscode.languages.match(entry.selector, document) > 0)
      .map((entry) => Promise.resolve(entry.provider.provideHover(document, position, tokenSource.token)));
    const defCalls = providers.definitions
      .filter((entry) => vscode.languages.match(entry.selector, document) > 0)
      .map((entry) => Promise.resolve(entry.provider.provideDefinition(document, position, tokenSource.token)));

    const [hoverResults, defResults] = await Promise.all([
      Promise.all(hoverCalls),
      Promise.all(defCalls),
    ]);

    const sections: string[] = [];
    for (const hover of hoverResults) {
      if (!hover) { continue; }
      for (const part of hover.contents) {
        const raw = typeof part === 'string' ? part : part.value;
        const cleaned = cleanMarkdown(raw);
        if (cleaned.length > 0 && !sections.includes(cleaned)) {
          sections.push(cleaned);
        }
      }
    }

    const targets: string[] = [];
    for (const result of defResults) {
      if (!result) { continue; }
      const list = Array.isArray(result) ? result : [result];
      for (const link of list) {
        const uri = 'targetUri' in link ? link.targetUri : link.uri;
        const range = 'targetSelectionRange' in link && link.targetSelectionRange
          ? link.targetSelectionRange
          : 'targetRange' in link ? link.targetRange : link.range;
        const rel = session.relativePathOf(enginePathOf(uri)) ?? uri.fsPath;
        const entry = `${rel}:${range.start.line + 1}`;
        if (!targets.includes(entry)) { targets.push(entry); }
      }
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
  } finally {
    tokenSource.dispose();
  }
}

/**
 * Strips Markdown formatting from Wicker hover strings while preserving
 * literal code blocks, inline code spans (including double-backtick spans and
 * regex `*` characters), and HTTP documentation URLs.
 */
export function cleanMarkdown(value: string): string {
  const placeholders: string[] = [];
  const protect = (text: string): string => {
    const index = placeholders.length;
    placeholders.push(text);
    return `\uE000${index}\uE001`;
  };

  // 1. Protect fenced code blocks and inline code spans before touching `*`, `_`, or `\`.
  let text = value
    .replace(/```[^\r\n]*\r?\n([\s\S]*?)```/g, (_, code: string) => protect(code.trimEnd()))
    .replace(/`` ([\s\S]*?) ``/g, (_, code: string) => protect(code))
    .replace(/`([^`\r\n]+)`/g, (_, code: string) => protect(code));

  // 2. Strip codicons, unwrap links (keeping http(s) URLs, dropping file:/vscode-remote: URIs),
  //    remove bold/italic wrappers, and unescape `escapeMarkdown()` backslashes.
  text = text
    .replace(/\$\([a-z0-9-]+\)\s*/gi, '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1 ($2)')
    .replace(/\[([^\]]+)\]\((?!https?:\/\/)[^)]+\)/g, '$1')
    .replace(/\*\*([^*\r\n]+)\*\*/g, '$1')
    .replace(/\*([^*\r\n]+)\*/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!|<>])/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // 3. Restore protected code spans verbatim.
  return text.replace(/\uE000(\d+)\uE001/g, (_, idx: string) => placeholders[Number(idx)] ?? '');
}
