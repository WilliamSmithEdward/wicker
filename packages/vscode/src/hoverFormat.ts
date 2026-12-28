import * as vscode from 'vscode';
import type { ProjectSession } from './session.js';

/**
 * Creates a theme-icon-enabled `MarkdownString` safe for untrusted workspace
 * text (`isTrusted = false` keeps `command:` URIs blocked while allowing
 * `file://` links, fenced syntax highlighting, and codicons).
 */
export function hoverMarkdown(): vscode.MarkdownString {
  const md = new vscode.MarkdownString('', true);
  md.isTrusted = false;
  return md;
}

/** Escapes characters that carry Markdown meaning in prose. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}

/** Renders an inline code span safely even if the text contains backticks. */
export function inlineCode(text: string): string {
  const ticks = text.includes('`') ? '``' : '`';
  const padded = text.startsWith('`') || text.endsWith('`') ? ` ${text} ` : text;
  return `${ticks}${padded}${ticks}`;
}

/** Renders a syntax-highlighted fenced code block. */
export function codeBlock(language: string, code: string): string {
  return `\`\`\`${language}\n${code}\n\`\`\``;
}

/** Renders a clickable Markdown link to a project file. */
export function fileLink(session: ProjectSession, projectPath: string, label = projectPath): string {
  const uri = session.uriOf(projectPath).toString();
  return `[${inlineCode(label)}](${uri})`;
}

/** Picks a theme codicon matching a Wicker candidate or Stimulus kind label. */
export function iconForLabel(label: string): string {
  const lower = label.toLowerCase();
  if (lower.includes('target')) { return '$(target)'; }
  if (lower.includes('value')) { return '$(symbol-variable)'; }
  if (lower.includes('class')) { return '$(symbol-color)'; }
  if (lower.includes('outlet')) { return '$(plug)'; }
  if (lower.includes('action') || lower.includes('event') || lower.includes('dispatch')) { return '$(symbol-event)'; }
  if (lower.includes('param')) { return '$(symbol-parameter)'; }
  if (lower.includes('lifecycle')) { return '$(debug-restart)'; }
  if (lower.includes('static')) { return '$(symbol-keyword)'; }
  if (lower.includes('controller')) { return '$(symbol-class)'; }
  if (lower.includes('route') || lower.includes('endpoint')) { return '$(globe)'; }
  if (lower.includes('template')) { return '$(file-code)'; }
  if (lower.includes('style') || lower.includes('asset')) { return '$(file-media)'; }
  return '$(symbol-misc)';
}

/**
 * Formats a bulleted list of clickable project file links, capped so huge
 * reference lists stay readable inside a hover popup.
 */
export function fileLinkList(session: ProjectSession, projectPaths: readonly string[], limit = 8): string {
  const unique = [...new Set(projectPaths)];
  const shown = unique.slice(0, limit).map((p) => `- ${fileLink(session, p)}`);
  if (unique.length > limit) {
    shown.push(`- *…and ${unique.length - limit} more*`);
  }
  return shown.join('\n');
}
