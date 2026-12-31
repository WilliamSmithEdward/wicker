import type * as vscode from 'vscode';

import { normalizeRootPath, toProjectPath } from '@wicker/core';

/**
 * The engine's path form for a URI.
 *
 * `Uri.path` is the wrong source on Windows: for `F:\project` it yields
 * `/f:/project`, with a leading slash and a lowercased drive. The engine then
 * sees a path that is neither posix nor Windows, its drive-aware comparisons
 * never engage, and `Uri.file` cannot round-trip it back.
 *
 * `fsPath` gives the platform's own form, which is what the engine normalizes
 * cleanly, and on a remote or container workspace it is already posix. Only
 * non-file schemes, where `fsPath` is not meaningful, fall back to `path`.
 */
export function enginePathOf(uri: vscode.Uri): string {
  return normalizeRootPath(uri.scheme === 'file' ? uri.fsPath : uri.path);
}

/**
 * Whether two URIs refer to the same document, normalizing Windows drive-letter
 * casing and authority case so open-buffer precedence never misses a match.
 */
export function sameDocumentUri(left: vscode.Uri, right: vscode.Uri): boolean {
  return left.scheme === right.scheme
    && left.authority.toLowerCase() === right.authority.toLowerCase()
    && enginePathOf(left) === enginePathOf(right);
}

/**
 * Directories a scan of a project's own sources does not descend into.
 *
 * Named once, with the search filter and the path test both derived from it.
 * Written separately they drift, and the drift is silent in the worst
 * direction: a widened glob whose path guard still rejects the new files finds
 * nothing and looks like the feature simply does not work.
 *
 * `vendor` belongs here because these scans read what the project itself
 * wrote. Bundle templates and packaged controllers are still reached, through
 * the loader paths and the console, rather than by walking the tree.
 */
const IGNORED_DIRECTORIES = ['vendor', 'var', 'node_modules', '.git'] as const;
/**
 * Top-level Symfony web root (`public/`) holds compiled/deployed production
 * assets (AssetMapper, Encore, Vite, static copies) rather than authored
 * sources. Scoped to the project root so authored folders such as
 * `templates/public/` or `assets/controllers/public/` stay indexed.
 */
const IGNORED_ROOT_TREES = ['public'] as const;
/** Compiled frontend output trees that should never be scanned anywhere. */
const IGNORED_TREES = ['public/build', 'public/bundles', 'public/assets'] as const;

/** The exclude pattern for `findFiles`. */
export const IGNORED_GLOB = `{${[
  ...IGNORED_DIRECTORIES.map((name) => `**/${name}/**`),
  ...IGNORED_ROOT_TREES.map((tree) => `${tree}/**`),
  ...IGNORED_TREES.map((tree) => `**/${tree}/**`),
].join(',')}}`;

const IGNORED = new Set<string>(IGNORED_DIRECTORIES);

/** Whether a project-relative path passes through an ignored directory or compiled tree. */
export function inIgnoredDirectory(projectPath: string): boolean {
  const lower = projectPath.toLowerCase();
  if (lower.split('/').some((segment) => IGNORED.has(segment))) { return true; }
  for (const rootTree of IGNORED_ROOT_TREES) {
    if (lower === rootTree || lower.startsWith(`${rootTree}/`)) {
      return true;
    }
  }
  for (const tree of IGNORED_TREES) {
    if (lower === tree || lower.startsWith(`${tree}/`) || lower.includes(`/${tree}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Verifies that a resolved real path stays strictly inside the resolved project
 * root and outside any ignored/compiled directory (case-insensitively).
 */
export function isRealPathContained(realRoot: string, realTarget: string): boolean {
  const relative = toProjectPath(normalizeRootPath(realRoot), normalizeRootPath(realTarget));
  return relative !== undefined && !inIgnoredDirectory(relative);
}

/** The last segment of a posix path: the file or folder it names. */
export function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** Everything above the last segment, or nothing when there is only one. */
export function dirname(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}
