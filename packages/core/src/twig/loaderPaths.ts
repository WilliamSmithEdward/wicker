/**
 * The namespace-to-directory map that Twig's FilesystemLoader resolves against.
 *
 * Every directory here is stored project-relative and forward-slashed. That is
 * deliberate: `bin/console debug:twig --format=json` reports its loader paths
 * relative to the project root, so the map stays valid no matter where the
 * project is mounted. The same Wicker index therefore works whether the engine
 * runs inside the Symfony container at /app or on a host that sees the project
 * through a WSL or UNC path.
 */

import { normalizeProjectPath } from '../util/paths.js';
import {
  MAIN_NAMESPACE,
  normalizeLoaderNamespaceKey,
  type TwigTemplateName,
} from './templateName.js';

export interface LoaderPathEntry {
  /** Namespace without sigils, or null for the main namespace. */
  readonly namespace: string | null;
  /** True when this entry is the `@!Name` variant that skips app overrides. */
  readonly forcesBundleTemplate: boolean;
  /**
   * Project-relative directories, in Twig's own resolution order. The first
   * directory containing the requested file wins.
   */
  readonly directories: readonly string[];
}

/** Symfony's conventional template root when nothing else is configured. */
export const DEFAULT_TEMPLATE_DIRECTORY = 'templates';

function entryKey(namespace: string | null, forcesBundleTemplate: boolean): string {
  const sigil = forcesBundleTemplate ? '!' : '';
  return namespace === MAIN_NAMESPACE ? `${sigil}\u0000main` : `${sigil}${namespace}`;
}

/** Normalizes a project-relative loader directory, rejecting absolute or escaping paths. */
function normalizeDirectory(raw: string): string | undefined {
  return normalizeProjectPath(raw);
}

export class TwigLoaderPaths {
  private readonly entries: ReadonlyMap<string, LoaderPathEntry>;

  private constructor(entries: ReadonlyMap<string, LoaderPathEntry>) {
    this.entries = entries;
  }

  /** The fallback used before the console has been consulted: `templates/` only. */
  static default(): TwigLoaderPaths {
    return TwigLoaderPaths.fromEntries([
      {
        namespace: MAIN_NAMESPACE,
        forcesBundleTemplate: false,
        directories: [DEFAULT_TEMPLATE_DIRECTORY],
      },
    ]);
  }

  static fromEntries(entries: readonly LoaderPathEntry[]): TwigLoaderPaths {
    const map = new Map<string, LoaderPathEntry>();
    for (const entry of entries) {
      const key = entryKey(entry.namespace, entry.forcesBundleTemplate);
      const directories = entry.directories
        .map(normalizeDirectory)
        .filter((d): d is string => d !== undefined);
      if (directories.length === 0) {
        continue;
      }
      const existing = map.get(key);
      if (existing === undefined) {
        map.set(key, { ...entry, directories });
        continue;
      }
      // Merge rather than replace, so a config-derived entry can extend a
      // console-derived one without losing either side's ordering.
      const merged = [...existing.directories];
      for (const dir of directories) {
        if (!merged.includes(dir)) {
          merged.push(dir);
        }
      }
      map.set(key, { ...existing, directories: merged });
    }
    return new TwigLoaderPaths(map);
  }

  /**
   * Builds the map from `bin/console debug:twig --format=json`.
   *
   * Shape, as emitted by Symfony 8.1:
   *   { "loader_paths": { "@Maker": ["vendor/..."], "(None)": ["templates"] } }
   *
   * The input is untrusted console output, so every level is checked rather
   * than cast. A malformed payload yields the default map instead of throwing,
   * because a broken console must not take the whole index down.
   */
  static fromDebugTwigJson(payload: unknown): TwigLoaderPaths {
    const loaderPaths = readLoaderPathsObject(payload);
    if (loaderPaths === null) {
      return TwigLoaderPaths.default();
    }

    const entries: LoaderPathEntry[] = [];
    for (const [key, value] of Object.entries(loaderPaths)) {
      if (!Array.isArray(value)) {
        continue;
      }
      const directories = value
        .filter((d): d is string => typeof d === 'string')
        .map(normalizeDirectory)
        .filter((d): d is string => d !== undefined);
      if (directories.length === 0) {
        continue;
      }
      const { namespace, forcesBundleTemplate } = normalizeLoaderNamespaceKey(key);
      entries.push({ namespace, forcesBundleTemplate, directories });
    }

    if (entries.length === 0) {
      return TwigLoaderPaths.default();
    }
    return TwigLoaderPaths.fromEntries(entries);
  }

  /** Directories registered for a namespace, in resolution order. */
  directoriesFor(namespace: string | null, forcesBundleTemplate = false): readonly string[] {
    const exact = this.entries.get(entryKey(namespace, forcesBundleTemplate));
    if (exact !== undefined) {
      return exact.directories;
    }
    // A project may register `@Name` without a matching `@!Name`. Falling back
    // keeps `@!Name/x` resolvable instead of reporting a missing template.
    if (forcesBundleTemplate) {
      const relaxed = this.entries.get(entryKey(namespace, false));
      if (relaxed !== undefined) {
        return relaxed.directories;
      }
    }
    return [];
  }

  /** True when the namespace is registered in either variant. */
  hasNamespace(namespace: string | null): boolean {
    return (
      this.entries.has(entryKey(namespace, false)) || this.entries.has(entryKey(namespace, true))
    );
  }

  /** Every registered namespace, main namespace included as null, de-duplicated. */
  namespaces(): readonly (string | null)[] {
    const seen = new Set<string>();
    const result: (string | null)[] = [];
    for (const entry of this.entries.values()) {
      const id = entry.namespace ?? '\u0000main';
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      result.push(entry.namespace);
    }
    return result;
  }

  all(): readonly LoaderPathEntry[] {
    return [...this.entries.values()];
  }

  /**
   * Project-relative file paths to try for a template name, in Twig's order.
   *
   * Returns an empty array when the namespace is unknown, which the caller
   * should report as an unregistered namespace rather than a missing file.
   */
  resolveCandidates(name: TwigTemplateName): readonly string[] {
    const directories = this.directoriesFor(name.namespace, name.forcesBundleTemplate);
    return directories.map((directory) => `${directory}/${name.path}`);
  }
}

function readLoaderPathsObject(payload: unknown): Record<string, unknown> | null {
  if (typeof payload !== 'object' || payload === null) {
    return null;
  }
  const container = payload as Record<string, unknown>;
  // Accept either the full debug:twig document or just its loader_paths value.
  const candidate = 'loader_paths' in container ? container['loader_paths'] : container;
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return null;
  }
  return candidate as Record<string, unknown>;
}
