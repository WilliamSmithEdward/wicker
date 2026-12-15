import type { TwigTemplateIndex } from '../twig/templateIndex.js';
import { contentFingerprint } from '../util/fingerprint.js';
import { normalizeProjectPath } from '../util/paths.js';
import { detachOptionalString, detachString } from '../util/strings.js';

import { scanTemplateReferences, type TemplateReference } from './templateReferences.js';

/** A PHP render call or Template attribute, with its project-relative source file. */
export interface RenderSite extends TemplateReference {
  readonly projectPath: string;
}

export interface RenderingController {
  readonly projectPath: string;
  readonly className: string;
  readonly sites: readonly RenderSite[];
}

/**
 * The reverse half of template navigation. Source edits replace one file's
 * records; template resolution is checked at query time so loader changes and
 * overrides cannot leave links pointing at the wrong template.
 */
export class RenderSiteIndex {
  private readonly fingerprints = new Map<string, string>();
  private readonly bySource = new Map<string, readonly RenderSite[]>();
  private readonly byTemplateName = new Map<string, Set<RenderSite>>();
  /** Bumped whenever the sites change, so a derived list can tell it is stale. */
  private revision = 0;
  private controllerMemo?: { revision: number; controllers: readonly RenderingController[] };

  /** What the index is on now, for a caller holding something derived from it. */
  get version(): number { return this.revision; }

  /**
   * Indexes one PHP source, returning true when render sites changed.
   *
   * Pass `preScanned` and `sourceFingerprint` when the caller already scanned
   * the same source for another index (such as `FrontendIndex`), avoiding both
   * a second full PHP lex and retaining raw PHP source strings in memory.
   */
  update(
    projectPath: string,
    source: string,
    preScanned?: readonly TemplateReference[],
    sourceFingerprint?: string,
  ): boolean {
    const path = normalizeProjectPath(projectPath);
    if (path === undefined) {
      return false;
    }
    const fp = sourceFingerprint ?? contentFingerprint(source);
    if (this.fingerprints.get(path) === fp) {
      return false;
    }
    const before = this.revision;
    this.remove(path);
    this.fingerprints.set(path, fp);
    const references = preScanned ?? scanTemplateReferences(source).references;
    const sites = references.map((reference) => detachRenderSite(reference, path));
    if (sites.length === 0) {
      return this.revision !== before;
    }
    this.revision++;
    this.bySource.set(path, sites);
    for (const site of sites) {
      let entries = this.byTemplateName.get(site.templateName);
      if (entries === undefined) {
        entries = new Set();
        this.byTemplateName.set(site.templateName, entries);
      }
      entries.add(site);
    }
    return true;
  }

  /** Removes one source, returning true when it held render sites. */
  remove(projectPath: string): boolean {
    const path = normalizeProjectPath(projectPath);
    if (path === undefined) {
      return false;
    }
    this.fingerprints.delete(path);
    const hadSites = this.bySource.has(path);
    if (hadSites) {
      this.revision++;
    }
    for (const site of this.bySource.get(path) ?? []) {
      const entries = this.byTemplateName.get(site.templateName);
      entries?.delete(site);
      if (entries?.size === 0) {
        this.byTemplateName.delete(site.templateName);
      }
    }
    this.bySource.delete(path);
    return hadSites;
  }

  sourcePaths(): readonly string[] {
    return [...this.bySource.keys()];
  }

  /**
   * Controllers following Symfony's Controller directory/namespace or class
   * suffix convention. This is a view of literal renders, not a PHP class or
   * route index: services, dynamic names and methods without renders stay out.
   */
  controllers(): readonly RenderingController[] {
    if (this.controllerMemo?.revision !== this.revision) {
      this.controllerMemo = { revision: this.revision, controllers: this.buildControllers() };
    }
    return this.controllerMemo.controllers;
  }

  /**
   * Derived once per change, because the list does not depend on who asks.
   *
   * The sidebar needs it to draw a controller row, and again to find that
   * controller's render sites for the row's label, its actions and each of its
   * templates, so a project's whole PHP index was regrouped and re-sorted
   * several times per row on screen.
   */
  private buildControllers(): readonly RenderingController[] {
    const controllers: RenderingController[] = [];
    for (const [projectPath, sites] of this.bySource) {
      const byClass = new Map<string, RenderSite[]>();
      for (const site of sites) {
        if (site.className === undefined || site.methodName === undefined ||
          !(site.className.endsWith('Controller') || site.className.split('\\').includes('Controller') ||
            projectPath.split('/').slice(0, -1).includes('Controller'))) {
          continue;
        }
        const group = byClass.get(site.className) ?? [];
        group.push(site);
        byClass.set(site.className, group);
      }
      for (const [className, references] of byClass) {
        controllers.push({ projectPath, className, sites: references });
      }
    }
    return controllers.sort((a, b) => a.className.localeCompare(b.className) || a.projectPath.localeCompare(b.projectPath));
  }

  forTemplate(projectPath: string, templates: TwigTemplateIndex): readonly RenderSite[] {
    const path = normalizeProjectPath(projectPath);
    if (path === undefined) {
      return [];
    }
    const sites: RenderSite[] = [];
    for (const name of templates.namesForProjectPath(path)) {
      if (templates.lookup(name)?.projectPath === path) {
        const entries = this.byTemplateName.get(name);
        if (entries !== undefined) {
          for (const entry of entries) {
            sites.push(entry);
          }
        }
      }
    }
    return sites.sort((a, b) =>
      a.projectPath.localeCompare(b.projectPath) || a.nameRange.start - b.nameRange.start,
    );
  }
}

/** Breaks V8 SlicedString parent references so raw PHP sources can be GC'd. */
function detachRenderSite(reference: TemplateReference, projectPath: string): RenderSite {
  const receiver = detachOptionalString(reference.receiver);
  const className = detachOptionalString(reference.className);
  const methodName = detachOptionalString(reference.methodName);
  const blockName = detachOptionalString(reference.blockName);
  return {
    kind: reference.kind,
    templateName: detachString(reference.templateName),
    range: { start: reference.range.start, end: reference.range.end },
    nameRange: { start: reference.nameRange.start, end: reference.nameRange.end },
    contextKeys: reference.contextKeys.map(detachString),
    contextIsDynamic: reference.contextIsDynamic,
    receiver,
    className,
    methodName,
    ...(blockName === undefined ? {} : { blockName }),
    projectPath,
  };
}
