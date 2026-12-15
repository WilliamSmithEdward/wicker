/**
 * The AssetMapper side of the bridge: which files a template can actually ask
 * for, and what to call them.
 *
 * `asset('styles/app.css')` names a logical path, not a file path. AssetMapper
 * resolves it against a set of configured roots, each with an optional
 * namespace, and serves it under a hashed URL that appears nowhere in the
 * source. Nothing in a template says where `styles/app.css` lives, or whether
 * it exists at all.
 *
 * Symfony reports the configuration as JSON but has no JSON form of the asset
 * map itself, so the roots are read from the console and walked here. That
 * keeps the result project-relative, which is what lets one index be valid
 * whether Symfony sees `/app` or the editor sees a Windows drive.
 */

import type { WickerFileSystem } from '../fs/fileSystem.js';
import { joinProjectPath, normalizeProjectPath, projectPathBasename, toProjectPath } from '../util/paths.js';

/** One configured directory and the prefix its assets answer to. */
export interface AssetRoot {
  readonly directory: string;
  /** `@symfony/ux-turbo`, or empty for the application's own assets. */
  readonly namespace: string;
}

export interface AssetMapperSettings {
  readonly roots: readonly AssetRoot[];
  readonly excludedPatterns: readonly string[];
  readonly excludeDotfiles: boolean;
  /** Where the compiled assets are served from, `/assets/` by default. */
  readonly publicPrefix: string;
}

export interface MappedAsset {
  readonly logicalPath: string;
  readonly projectPath: string;
}

const DEFAULT_MAX_FILES = 20_000;
const MAX_WALK_DEPTH = 32;
const MAX_WALK_DIRS = 20_000;
const SKIP_DIRECTORIES: readonly string[] = ['.git', 'node_modules'];

/**
 * Reads `debug:config framework asset_mapper --format=json`.
 *
 * The reported directories are a mixture: some absolute inside the container,
 * some relative to the project, and the absolute ones arrive uncollapsed, as
 * `.../src/DependencyInjection/../../assets/dist`. Both forms are reduced to
 * one project-relative path. A root that resolves outside the project is
 * dropped rather than guessed at.
 */
export function assetMapperSettings(payload: unknown, runtimeRoot: string): AssetMapperSettings | undefined {
  const config = asObject(payload);
  const paths = asObject(config?.['paths']);
  if (!config || !paths) {
    return undefined;
  }

  const roots: AssetRoot[] = [];
  for (const [directory, namespace] of Object.entries(paths)) {
    const relative = toProjectPath(runtimeRoot, directory) ?? normalizeProjectPath(directory);
    if (relative !== undefined && typeof namespace === 'string') {
      roots.push({ directory: relative, namespace });
    }
  }

  const patterns = config['excluded_patterns'];
  return {
    roots,
    excludedPatterns: Array.isArray(patterns) ? patterns.filter((value): value is string => typeof value === 'string') : [],
    excludeDotfiles: config['exclude_dotfiles'] !== false,
    publicPrefix: typeof config['public_prefix'] === 'string' ? config['public_prefix'] : '/assets/',
  };
}
/**
 * Whether AssetMapper would leave a file out of the map.
 *
 * The patterns are the glob subset Symfony actually ships in this setting:
 * `*.d.ts` and `*&#47;controllers.json`. `*` matches within a segment and the
 * match is against the path relative to its root, which is what the
 * configuration describes.
 */
export function assetExcluded(settings: AssetMapperSettings, relativePath: string): boolean {
  if (settings.excludeDotfiles && relativePath.split('/').some((segment) => segment.startsWith('.'))) {
    return true;
  }
  return settings.excludedPatterns.some((pattern) => globMatches(pattern, relativePath));
}

/** Logical path to file, and back again. */
export class AssetMap {
  private readonly byLogicalPath: ReadonlyMap<string, MappedAsset>;
  private readonly byProjectPath: ReadonlyMap<string, MappedAsset>;
  /** True when the walk stopped early, so callers know the map is partial. */
  readonly truncated: boolean;

  private constructor(assets: readonly MappedAsset[], truncated: boolean) {
    this.byLogicalPath = new Map(assets.map((asset) => [asset.logicalPath, asset]));
    this.byProjectPath = new Map(assets.map((asset) => [asset.projectPath, asset]));
    this.truncated = truncated;
  }

  static empty(): AssetMap {
    return new AssetMap([], false);
  }

  /** Walks the configured roots. Bounded, because a root can be a whole vendor tree. */
  static async build(
    fileSystem: WickerFileSystem,
    projectRoot: string,
    settings: AssetMapperSettings,
    options: { readonly maxFiles?: number } = {},
  ): Promise<AssetMap> {
    const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    const assets: MappedAsset[] = [];
    const seen = new Set<string>();
    let count = 0;
    let dirCount = 0;
    let truncated = false;

    for (const root of settings.roots) {
      const visit = async (directory: string, depth: number): Promise<void> => {
        if (truncated) {
          return;
        }
        if (depth > MAX_WALK_DEPTH || ++dirCount > MAX_WALK_DIRS) {
          truncated = true;
          return;
        }
        const entries = [...await fileSystem.readDirectory(joinProjectPath(projectRoot, directory))]
          .sort((left, right) => left.name.localeCompare(right.name));
        for (const entry of entries) {
          const child = `${directory}/${entry.name}`;
          if (entry.type === 'directory') {
            if (SKIP_DIRECTORIES.includes(entry.name)) { continue; }
            await visit(child, depth + 1);
            if (truncated) { return; }
            continue;
          }
          if (++count > maxFiles) { truncated = true; return; }
          const relative = child.slice(root.directory.length + 1);
          if (assetExcluded(settings, relative)) { continue; }
          const logicalPath = root.namespace === '' ? relative : `${root.namespace}/${relative}`;
          // A file reachable through two roots keeps the first name, matching
          // the order the configuration lists them in.
          if (seen.has(logicalPath)) { continue; }
          seen.add(logicalPath);
          assets.push({ logicalPath, projectPath: child });
        }
      };
      await visit(root.directory, 0);
    }

    return new AssetMap(assets, truncated);
  }

  /**
   * The asset a reference names, ignoring anything addressing part of it.
   *
   * `asset('icons.svg#pin')` and `url('font.woff2?v=2')` both name a file the
   * map holds, with a fragment selecting a symbol inside it and a query
   * busting a cache. Matching those literally finds nothing and makes a
   * perfectly good reference look broken.
   */
  lookup(logicalPath: string): MappedAsset | undefined {
    const direct = this.byLogicalPath.get(logicalPath);
    if (direct) { return direct; }
    const suffix = logicalPath.search(/[?#]/);
    return suffix < 0 ? undefined : this.byLogicalPath.get(logicalPath.slice(0, suffix));
  }

  /** The name a file answers to, for the reverse direction. */
  forProjectPath(projectPath: string): MappedAsset | undefined {
    return this.byProjectPath.get(projectPath);
  }

  /** Every logical path, sorted, for completion. */
  logicalPaths(): readonly string[] {
    return [...this.byLogicalPath.keys()].sort();
  }

  get size(): number {
    return this.byLogicalPath.size;
  }
}

type GlobAtom =
  | { readonly kind: 'any' }
  | { readonly kind: 'seg' }
  | { readonly kind: 'one' }
  | { readonly kind: 'char'; readonly code: number };

function compileGlobAtoms(pattern: string): readonly GlobAtom[] {
  const atoms: GlobAtom[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        while (pattern[i + 1] === '*') { i++; }
        if (atoms.at(-1)?.kind !== 'any') { atoms.push({ kind: 'any' }); }
      } else if (atoms.at(-1)?.kind !== 'seg' && atoms.at(-1)?.kind !== 'any') {
        atoms.push({ kind: 'seg' });
      }
    } else if (ch === '?') {
      atoms.push({ kind: 'one' });
    } else {
      atoms.push({ kind: 'char', code: ch.charCodeAt(0) });
    }
  }
  return atoms;
}

/**
 * Linear-time NFA glob matcher: `*` within a segment, `**` across segments,
 * `?` for one non-slash character. Avoids dynamic RegExp compilation, syntax
 * errors on metacharacters like `?`, exponential backtracking, and global caches.
 */
function matchGlobLinear(pattern: string, value: string): boolean {
  const atoms = compileGlobAtoms(pattern);
  const m = atoms.length;
  let state = new Uint8Array(m + 1);
  let next = new Uint8Array(m + 1);
  state[0] = 1;
  for (let j = 0; j < m; j++) {
    if (state[j] === 1 && (atoms[j]!.kind === 'any' || atoms[j]!.kind === 'seg')) {
      state[j + 1] = 1;
    }
  }

  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const isSlash = code === 47 /* / */;
    next.fill(0);
    let anyActive = false;
    for (let j = 0; j < m; j++) {
      if (state[j] === 0) { continue; }
      const atom = atoms[j]!;
      if (atom.kind === 'any') {
        next[j] = 1;
        anyActive = true;
      } else if (atom.kind === 'seg') {
        if (!isSlash) {
          next[j] = 1;
          anyActive = true;
        }
      } else if (atom.kind === 'one') {
        if (!isSlash) {
          next[j + 1] = 1;
          anyActive = true;
        }
      } else if (atom.code === code) {
        next[j + 1] = 1;
        anyActive = true;
      }
    }
    if (!anyActive) { return false; }
    for (let j = 0; j < m; j++) {
      if (next[j] === 1 && (atoms[j]!.kind === 'any' || atoms[j]!.kind === 'seg')) {
        next[j + 1] = 1;
      }
    }
    const swap = state;
    state = next;
    next = swap;
  }
  return state[m] === 1;
}

function globMatches(pattern: string, value: string): boolean {
  // Anchored, but a pattern with no slash matches a bare filename anywhere,
  // which is how "*.d.ts" is meant to read.
  return matchGlobLinear(pattern, value) ||
    (!pattern.includes('/') && matchGlobLinear(pattern, projectPathBasename(value)));
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
