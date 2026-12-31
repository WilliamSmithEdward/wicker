import { importMapInsertEdit, resolveRelativeImport, type MappedAsset } from '@wicker/core';
import * as vscode from 'vscode';

import { readSourceText } from './frontendProject.js';
import { enginePathOf } from './paths.js';
import { positionInSource } from './ranges.js';
import type { ProjectSession, SessionManager } from './session.js';

/** The extensions a script import can reach through AssetMapper. */
const EXTENSIONS = ['.js', '.ts'] as const;
const IMPORTMAP_FILE = 'importmap.php';

/**
 * Repairs unresolvable JavaScript/TypeScript imports in AssetMapper projects:
 *
 * 1. A relative import written without `.js`/`.ts` gains the extension of the
 *    matching mapped asset (`unmapped-import`).
 * 2. A bare specifier missing from `importmap.php` that matches an existing
 *    local mapped asset offers to register it in `importmap.php`
 *    (`unknown-import-specifier`).
 */
export class ImportExtensionActionProvider implements vscode.CodeActionProvider {
  static readonly metadata: vscode.CodeActionProviderMetadata = {
    providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
  };

  constructor(private readonly sessions: SessionManager) {}

  async provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext,
    token?: vscode.CancellationToken,
  ): Promise<vscode.CodeAction[]> {
    if (token?.isCancellationRequested) { return []; }
    const session = this.sessions.sessionFor(document);
    const projectPath = session?.relativePathOf(enginePathOf(document.uri));
    if (!session || projectPath === undefined) { return []; }

    const version = document.version;
    const actions: vscode.CodeAction[] = [];

    for (const diagnostic of context.diagnostics) {
      if (diagnostic.source !== 'wicker' || !diagnostic.range.intersection(range)) { continue; }
      const specifier = document.getText(diagnostic.range);

      if (diagnostic.code === 'unmapped-import') {
        // An extension that resolves to nothing is a different problem: the
        // file is missing, and no spelling of the import brings it back.
        if (/\.[a-z0-9]+$/i.test(specifier)) { continue; }
        const relative = resolveRelativeImport(projectPath, specifier);
        if (relative === undefined) { continue; }

        for (const extension of EXTENSIONS) {
          if (session.assets.map.forProjectPath(`${relative}${extension}`) === undefined) { continue; }
          const action = new vscode.CodeAction(`Add ${extension} to the import`, vscode.CodeActionKind.QuickFix);
          action.edit = new vscode.WorkspaceEdit();
          action.edit.replace(document.uri, diagnostic.range, `${specifier}${extension}`);
          action.diagnostics = [diagnostic];
          action.isPreferred = true;
          actions.push(action);
        }
      } else if (diagnostic.code === 'unknown-import-specifier' && session.assets.importMapFound) {
        const candidates = matchingLocalAssets(session, specifier);
        if (candidates.length === 0) { continue; }
        const importMapSource = await readSourceText(session, IMPORTMAP_FILE);
        if (importMapSource === undefined || token?.isCancellationRequested ||
          document.version !== version || this.sessions.sessionFor(document) !== session) {
          continue;
        }
        const importMapUri = session.uriOf(IMPORTMAP_FILE);
        for (const { asset, direct } of candidates) {
          const edit = importMapInsertEdit(importMapSource, specifier, asset.projectPath);
          if (edit === undefined) { continue; }
          const action = new vscode.CodeAction(
            `Register "${specifier}" in importmap.php (${asset.projectPath})`,
            vscode.CodeActionKind.QuickFix,
          );
          action.edit = new vscode.WorkspaceEdit();
          const replaceRange = new vscode.Range(
            positionInSource(importMapSource, edit.offset),
            positionInSource(importMapSource, edit.end),
          );
          action.edit.replace(importMapUri, replaceRange, edit.text);
          action.diagnostics = [diagnostic];
          action.isPreferred = direct && candidates.length === 1;
          action.command = { command: 'vscode.open', title: 'Open importmap.php', arguments: [importMapUri] };
          actions.push(action);
        }
      }
    }
    return actions;
  }
}

/**
 * Finds concrete local mapped assets a missing bare specifier likely refers to,
 * returning at most three matches and never inventing non-existent files.
 */
function matchingLocalAssets(
  session: ProjectSession,
  specifier: string,
): readonly { readonly asset: MappedAsset; readonly direct: boolean }[] {
  const { map } = session.assets;
  const stems = new Set<string>();
  const trimmed = specifier.replace(/^\/+/, '');
  if (trimmed.length === 0) { return []; }

  const addVariants = (base: string): void => {
    if (base.length === 0) { return; }
    stems.add(base);
    // Append .js/.ts even for stems containing dots (e.g. `date.utils`), only
    // skipping strings that already end in an explicit asset extension.
    if (!/\.(?:[jt]s|css|json)$/i.test(base)) {
      for (const ext of EXTENSIONS) { stems.add(`${base}${ext}`); }
    }
  };

  addVariants(trimmed);
  if (trimmed.startsWith('#')) {
    addVariants(trimmed.slice(1));
    const slash = trimmed.indexOf('/');
    if (slash > 1 && slash < trimmed.length - 1) {
      addVariants(trimmed.slice(slash + 1));
    }
  } else if (trimmed.startsWith('@')) {
    const slash = trimmed.indexOf('/');
    if (slash > 1 && slash < trimmed.length - 1) {
      addVariants(trimmed.slice(slash + 1));
    }
  }

  const found = new Map<string, MappedAsset>();
  for (const candidate of stems) {
    const asset = map.lookup(candidate);
    if (asset && !asset.projectPath.startsWith('vendor/')) {
      found.set(asset.projectPath, asset);
    }
  }
  if (found.size > 0) {
    return [...found.values()].slice(0, 3).map((asset) => ({ asset, direct: true }));
  }

  // Fall back to unique suffix match among local (non-vendor) mapped JS/TS
  // assets (for example `dates` matching `utils/dates.js`), only when unambiguous.
  const suffixNeedles = [...stems].filter((s) => !s.startsWith('#') && !s.startsWith('@'));
  const suffixMatches = new Map<string, MappedAsset>();
  for (const logicalPath of map.logicalPaths()) {
    if (logicalPath.startsWith('@') || !/\.[jt]s$/i.test(logicalPath)) { continue; }
    if (suffixNeedles.some((needle) => logicalPath === needle || logicalPath.endsWith(`/${needle}`))) {
      const asset = map.lookup(logicalPath);
      if (asset && !asset.projectPath.startsWith('vendor/')) {
        suffixMatches.set(asset.projectPath, asset);
      }
    }
  }
  if (suffixMatches.size === 0 || suffixMatches.size > 3) { return []; }
  return [...suffixMatches.values()].map((asset) => ({ asset, direct: false }));
}
