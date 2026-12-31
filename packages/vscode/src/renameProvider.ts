import * as vscode from 'vscode';

import {
  componentSlotReferenceAt,
  controllerForReference,
  hasDynamicBlockCall,
  stimulusCallbackOwners,
  stimulusClassProperties,
  stimulusGeneratedMembers,
  stimulusHtmlName,
  stimulusSource,
  stimulusTargetProperties,
  stimulusValueProperties,
  twigBlockCallRanges,
  twigBlocks,
  twigUseClauses,
  type FrontendIndex,
  type IndexedTemplate,
  type OffsetRange,
  type StimulusController,
  type StimulusMember,
  type StimulusSource,
} from '@wicker/core';

import { frontendIndex, readDocumentText, readSourceText, scanOf, stimulusMemberName } from './frontendProject.js';
import { enginePathOf } from './paths.js';
import { LineIndex, rangeOf } from './ranges.js';
import type { ProjectSession, SessionManager } from './session.js';
import { componentsForTemplate } from './templateUsages.js';
import { blockChainFor, parentOf } from './twigBlocks.js';

const TWIG_BLOCK_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const JS_IDENTIFIER = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;
const STIMULUS_CLASS_NAME = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const STIMULUS_BASE = 'Controller';

type StimulusRenameKind = 'target' | 'value' | 'class';

type RenameTarget =
  | {
      readonly kind: 'twig-block';
      readonly session: ProjectSession;
      readonly blockName: string;
      readonly origin: vscode.Range;
      /** Root template name anchoring the inheritance chain to rename. */
      readonly anchorTemplate: string;
    }
  | {
      readonly kind: 'stimulus-member';
      readonly session: ProjectSession;
      readonly controller: StimulusController;
      readonly memberKind: StimulusRenameKind;
      readonly memberName: string;
      readonly origin: vscode.Range;
    };

/**
 * Cross-file safe Rename (`F2`) for Twig blocks/component slots and Stimulus
 * controller members (`target`, `value`, `class`).
 *
 * Returns `undefined` from `prepareRename` anywhere outside these recognized
 * symbols so VS Code falls through cleanly to TypeScript or other providers.
 */
export class WickerRenameProvider implements vscode.RenameProvider {
  constructor(private readonly sessions: SessionManager) {}

  prepareRename(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): { readonly range: vscode.Range; readonly placeholder: string } | undefined {
    const target = this.locateTarget(document, position);
    if (target === undefined) { return undefined; }

    if (target.kind === 'twig-block') {
      const plan = this.planBlockRename(target.session, target.anchorTemplate, target.blockName);
      if (!plan.ok) { throw new Error(plan.reason); }
      return { range: target.origin, placeholder: target.blockName };
    }

    const check = this.validateStimulusController(target.session, target.controller);
    if (!check.ok) { throw new Error(check.reason); }
    return { range: target.origin, placeholder: target.memberName };
  }

  async provideRenameEdits(
    document: vscode.TextDocument,
    position: vscode.Position,
    newName: string,
    token: vscode.CancellationToken,
  ): Promise<vscode.WorkspaceEdit | undefined> {
    if (token.isCancellationRequested) { return undefined; }
    const target = this.locateTarget(document, position);
    if (target === undefined) { return undefined; }

    if (target.kind === 'twig-block') {
      return this.renameTwigBlock(target.session, target.anchorTemplate, target.blockName, newName);
    }
    return this.renameStimulusMember(target.session, target.controller, target.memberKind, target.memberName, newName, token);
  }

  private locateTarget(document: vscode.TextDocument, position: vscode.Position): RenameTarget | undefined {
    const session = this.sessions.sessionFor(document);
    const path = session?.relativePathOf(enginePathOf(document.uri));
    const source = session === undefined ? undefined : readDocumentText(document);
    if (session === undefined || path === undefined || source === undefined) { return undefined; }
    const offset = document.offsetAt(position);

    if (path.endsWith('.twig')) {
      return this.locateTwigTarget(session, path, document, source, offset);
    }
    if (/\.[jt]s$/.test(path)) {
      return this.locateStimulusScriptTarget(session, path, document, source, offset);
    }
    return undefined;
  }

  private locateTwigTarget(
    session: ProjectSession,
    path: string,
    document: vscode.TextDocument,
    source: string,
    offset: number,
  ): RenameTarget | undefined {
    // 1. `<twig:block name="...">` component slot override.
    const slot = componentSlotReferenceAt(source, offset);
    if (slot !== undefined && slot.name.length > 0) {
      const component = session.components.components.find((entry) => entry.name === slot.component);
      if (component !== undefined) {
        return {
          kind: 'twig-block',
          session,
          blockName: slot.name,
          origin: rangeOf(document, slot.range),
          anchorTemplate: component.template,
        };
      }
    }

    // 2. `{% block name %}` or `{% endblock name %}`.
    for (const block of twigBlocks(source)) {
      const hitRange = contains(block.nameRange, offset)
        ? block.nameRange
        : block.endNameRange !== undefined && contains(block.endNameRange, offset)
          ? block.endNameRange
          : undefined;
      if (hitRange === undefined) { continue; }
      let anchor: string | undefined;
      if (block.embed !== undefined) {
        anchor = block.embed.length > 0 ? block.embed : undefined;
      } else if (block.component !== undefined) {
        const comp = session.components.components.find((entry) => entry.name === block.component);
        anchor = comp?.template;
      } else {
        anchor = session.index.namesForProjectPath(path)[0];
      }
      if (anchor === undefined) { return undefined; }
      return {
        kind: 'twig-block',
        session,
        blockName: block.name,
        origin: rangeOf(document, hitRange),
        anchorTemplate: anchor,
      };
    }

    // 3. Literal `block('name')` / `block('name', _self)`.
    for (const call of twigBlockCallRanges(source)) {
      if (contains(call.range, offset)) {
        const anchor = session.index.namesForProjectPath(path)[0];
        if (anchor === undefined) { return undefined; }
        return {
          kind: 'twig-block',
          session,
          blockName: call.name,
          origin: rangeOf(document, call.range),
          anchorTemplate: anchor,
        };
      }
    }

    // 4. Stimulus `target`, `value`, or `class` binding in Twig.
    const controllers = session.frontend.controllers.filter((entry) => this.sessions.owns(session, entry.projectPath));
    if (controllers.length === 0) { return undefined; }
    const scanned = scanOf(session, path, source, true);
    for (const ref of scanned.references) {
      if (ref.kind !== 'target' && ref.kind !== 'value' && ref.kind !== 'class') { continue; }
      if (ref.name.length === 0) { continue; }
      const controller = controllerForReference(ref, controllers);
      if (controller === undefined) { continue; }
      const split = stimulusMemberName(ref, controllers);
      if (split.name.length === 0 || !contains(split.range, offset)) { continue; }
      const declared = this.controllerSource(session, controller);
      if (declared === undefined) { continue; }
      const member = findDeclaredMember(declared, ref.kind, split.name, split.html);
      if (member === undefined) { continue; }
      return {
        kind: 'stimulus-member',
        session,
        controller,
        memberKind: ref.kind,
        memberName: member.name,
        origin: rangeOf(document, split.range),
      };
    }

    return undefined;
  }

  private locateStimulusScriptTarget(
    session: ProjectSession,
    path: string,
    document: vscode.TextDocument,
    source: string,
    offset: number,
  ): RenameTarget | undefined {
    const controller = session.frontend.controllers.find((entry) => entry.projectPath === path);
    if (controller === undefined || !this.sessions.owns(session, controller.projectPath)) { return undefined; }
    const info = stimulusSource(source);

    // 1. Static declarations (`targets`, `values`, `classes`).
    const groups: readonly [StimulusRenameKind, readonly StimulusMember[]][] = [
      ['target', info.targets],
      ['value', info.values],
      ['class', info.classes],
    ];
    for (const [memberKind, members] of groups) {
      for (const member of members) {
        if (contains(member.range, offset)) {
          return {
            kind: 'stimulus-member',
            session,
            controller,
            memberKind,
            memberName: member.name,
            origin: rangeOf(document, member.range),
          };
        }
      }
    }

    // 2. Generated `this.*` property accesses (`this.outputTarget`, `this.urlValue`, `this.loadingClass`, ...).
    const generated = stimulusGeneratedMembers(info);
    for (const access of info.accesses) {
      if (access.receiver !== undefined || !contains(access.range, offset)) { continue; }
      const match = generated.find((entry) => entry.name === access.name);
      if (match === undefined || match.kind === 'outlet') { continue; }
      return {
        kind: 'stimulus-member',
        session,
        controller,
        memberKind: match.kind,
        memberName: match.declaration.name,
        origin: rangeOf(document, access.range),
      };
    }

    // 3. Lifecycle callbacks (`outputTargetConnected`, `outputTargetDisconnected`, `urlValueChanged`).
    for (const owner of stimulusCallbackOwners(info)) {
      if (contains(owner.callback.range, offset)) {
        return {
          kind: 'stimulus-member',
          session,
          controller,
          memberKind: owner.kind,
          memberName: owner.declaration.name,
          origin: rangeOf(document, owner.callback.range),
        };
      }
    }

    return undefined;
  }

  private planBlockRename(
    session: ProjectSession,
    anchorTemplate: string,
    blockName: string,
  ): { readonly ok: true; readonly templates: readonly IndexedTemplate[] } | { readonly ok: false; readonly reason: string } {
    const startTemplate = session.lookup(anchorTemplate);
    if (startTemplate === undefined) {
      return { ok: false, reason: `Cannot rename block "${blockName}" because template "${anchorTemplate}" could not be resolved.` };
    }
    const index = frontendIndex(this.sessions, session);
    const startFile = index.get(startTemplate.projectPath);
    if (startFile === undefined) {
      return { ok: false, reason: `Cannot rename block "${blockName}" because "${startTemplate.projectPath}" is not indexed.` };
    }

    // 1. Walk UP to the highest ancestor defining (or querying) `blockName`, checking completeness and ownership.
    const chain = blockChainFor(this.sessions, session, anchorTemplate);
    if (!chain.complete) {
      return { ok: false, reason: `Cannot safely rename block "${blockName}" because the template inheritance chain is dynamic or incomplete.` };
    }
    if (chain.hasDynamicBlockCall) {
      return { ok: false, reason: `Cannot safely rename block "${blockName}" because an ancestor template calls block() dynamically.` };
    }

    const ancestorChain: IndexedTemplate[] = [startTemplate];
    const seenUp = new Set<string>([startTemplate.projectPath]);
    let cur: IndexedTemplate | undefined = startTemplate;
    while (cur !== undefined) {
      const file = index.get(cur.projectPath);
      if (file === undefined) {
        return { ok: false, reason: `Cannot safely rename block "${blockName}" because "${cur.projectPath}" could not be read.` };
      }
      const uses = twigUseClauses(file.source);
      if (uses.dynamic || uses.uses.some((clause) => clause.aliases.has(blockName) || [...clause.aliases.values()].includes(blockName))) {
        return { ok: false, reason: `Cannot safely rename block "${blockName}" because "${cur.projectPath}" uses a {% use %} trait alias.` };
      }
      const parent = parentOf(file.source);
      if (parent.dynamic) {
        return { ok: false, reason: `Cannot safely rename block "${blockName}" because "${cur.projectPath}" extends a dynamic template.` };
      }
      if (parent.name === undefined) { break; }
      const next = session.lookup(parent.name);
      if (next === undefined || seenUp.has(next.projectPath)) {
        return { ok: false, reason: `Cannot safely rename block "${blockName}" because parent template "${parent.name}" could not be resolved.` };
      }
      seenUp.add(next.projectPath);
      ancestorChain.push(next);
      cur = next;
    }

    // Find the highest ancestor that defines or queries `blockName`.
    let rootTemplate = startTemplate;
    for (const candidate of ancestorChain) {
      const file = index.get(candidate.projectPath);
      if (file === undefined) { continue; }
      const definesHere = twigBlocks(file.source).some((b) => b.embed === undefined && b.component === undefined && b.name === blockName);
      const callsHere = twigBlockCallRanges(file.source).some((c) => c.name === blockName);
      if (definesHere || callsHere) {
        rootTemplate = candidate;
      }
    }

    // 2. Walk DOWN from `rootTemplate` to collect the entire inheriting subtree.
    const family = new Map<string, IndexedTemplate>([[rootTemplate.projectPath, rootTemplate]]);
    const queue: IndexedTemplate[] = [rootTemplate];
    for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
      for (const name of session.index.namesForProjectPath(current.projectPath)) {
        for (const childPath of index.extendedBy(name)) {
          if (family.has(childPath)) { continue; }
          const child = session.index.namesForProjectPath(childPath)
            .map((entry) => session.lookup(entry))
            .find((entry) => entry?.projectPath === childPath);
          if (child === undefined) { continue; }
          family.set(childPath, child);
          queue.push(child);
        }
      }
    }

    // 3. Verify every template in the family is owned, has no dynamic block calls, and is not rendered by PHP renderBlock().
    for (const tpl of family.values()) {
      if (!this.sessions.owns(session, tpl.projectPath)) {
        return { ok: false, reason: `Cannot safely rename block "${blockName}" because "${tpl.projectPath}" is outside this project (or in vendor).` };
      }
      const file = index.get(tpl.projectPath);
      if (file === undefined) {
        return { ok: false, reason: `Cannot safely rename block "${blockName}" because "${tpl.projectPath}" is not indexed.` };
      }
      if (hasDynamicBlockCall(file.source)) {
        return { ok: false, reason: `Cannot safely rename block "${blockName}" because "${tpl.projectPath}" calls block() dynamically.` };
      }
      const uses = twigUseClauses(file.source);
      if (uses.dynamic || uses.uses.some((clause) => clause.aliases.has(blockName) || [...clause.aliases.values()].includes(blockName))) {
        return { ok: false, reason: `Cannot safely rename block "${blockName}" because "${tpl.projectPath}" uses a {% use %} alias.` };
      }
      for (const site of session.renderSites.index.forTemplate(tpl.projectPath, session.index)) {
        if ((site.kind === 'renderBlock' || site.kind === 'renderBlockView') &&
          (site.blockName === undefined || site.blockName === blockName)) {
          return { ok: false, reason: `Cannot safely rename block "${blockName}" because "${site.projectPath}" renders it via ${site.kind}().` };
        }
      }
    }

    return { ok: true, templates: [...family.values()] };
  }

  private renameTwigBlock(
    session: ProjectSession,
    anchorTemplate: string,
    oldName: string,
    newName: string,
  ): vscode.WorkspaceEdit {
    if (!TWIG_BLOCK_NAME.test(newName)) {
      throw new Error('Invalid Twig block name. Use letters, digits, and underscores starting with a letter or underscore.');
    }
    const plan = this.planBlockRename(session, anchorTemplate, oldName);
    if (!plan.ok) { throw new Error(plan.reason); }

    const edit = new vscode.WorkspaceEdit();
    if (newName === oldName) { return edit; }

    const index = frontendIndex(this.sessions, session);
    const familyPaths = new Set(plan.templates.map((tpl) => tpl.projectPath));
    const familyNames = new Set<string>();
    const componentNames = new Set<string>();

    for (const tpl of plan.templates) {
      const file = index.get(tpl.projectPath);
      if (file === undefined) { continue; }
      if (twigBlocks(file.source).some((b) => b.embed === undefined && b.component === undefined && b.name === newName)) {
        throw new Error(`Block "${newName}" already exists in "${tpl.projectPath}".`);
      }
      for (const name of session.index.namesForProjectPath(tpl.projectPath)) { familyNames.add(name); }
      for (const component of componentsForTemplate(this.sessions, session, tpl.projectPath)) {
        componentNames.add(component.name);
      }
    }

    const editsByFile = new Map<string, Map<string, { readonly range: OffsetRange; readonly text: string }>>();
    const addEdit = (projectPath: string, range: OffsetRange, text: string): void => {
      let map = editsByFile.get(projectPath);
      if (map === undefined) { map = new Map(); editsByFile.set(projectPath, map); }
      map.set(`${range.start}:${range.end}`, { range, text });
    };

    // 1. Update declarations, closing endblock names, and literal `block('name')` calls in the family.
    for (const tpl of plan.templates) {
      const file = index.get(tpl.projectPath);
      if (file === undefined) { continue; }
      for (const block of twigBlocks(file.source)) {
        if (block.embed !== undefined || block.component !== undefined || block.name !== oldName) { continue; }
        addEdit(tpl.projectPath, block.nameRange, newName);
        if (block.endNameRange !== undefined) {
          addEdit(tpl.projectPath, block.endNameRange, newName);
        }
      }
      for (const call of twigBlockCallRanges(file.source)) {
        if (call.name === oldName) {
          addEdit(tpl.projectPath, call.range, newName);
        }
      }
    }

    // 2. Update `{% embed %}` overrides and `<twig:block>` / `{% component %} {% block %}` slots across owned Twig files.
    for (const file of index.all()) {
      if (!file.projectPath.endsWith('.twig') || !this.sessions.owns(session, file.projectPath)) { continue; }
      for (const block of twigBlocks(file.source)) {
        if (block.name !== oldName) { continue; }
        const matchesEmbed = block.embed !== undefined && block.embed.length > 0 &&
          (familyNames.has(block.embed) || (session.lookup(block.embed) !== undefined && familyPaths.has(session.lookup(block.embed)!.projectPath)));
        const matchesComponent = block.component !== undefined && componentNames.has(block.component);
        if (matchesEmbed || matchesComponent) {
          addEdit(file.projectPath, block.nameRange, newName);
          if (block.endNameRange !== undefined) {
            addEdit(file.projectPath, block.endNameRange, newName);
          }
        }
      }
      for (const slot of file.componentSlots) {
        if (slot.name === oldName && componentNames.has(slot.component)) {
          addEdit(file.projectPath, slot.range, newName);
        }
      }
    }

    for (const [projectPath, entries] of editsByFile) {
      const file = index.get(projectPath);
      if (file === undefined) { continue; }
      const lineIndex = new LineIndex(file.source);
      const uri = session.uriOf(projectPath);
      for (const entry of entries.values()) {
        edit.replace(uri, lineIndex.rangeOf(entry.range), entry.text);
      }
    }
    return edit;
  }

  private validateStimulusController(
    session: ProjectSession,
    controller: StimulusController,
  ): { readonly ok: true; readonly info: StimulusSource; readonly source: string } | { readonly ok: false; readonly reason: string } {
    if (!this.sessions.owns(session, controller.projectPath)) {
      return { ok: false, reason: `Cannot rename members of "${controller.name}" because "${controller.projectPath}" is outside this project.` };
    }
    const file = frontendIndex(this.sessions, session).get(controller.projectPath);
    if (file === undefined || !file.sourceRetained) {
      return { ok: false, reason: `Cannot read Stimulus controller "${controller.projectPath}".` };
    }
    const info = stimulusSource(file.source);
    if (info.bodyRange === undefined || info.superClass !== STIMULUS_BASE) {
      return { ok: false, reason: `Cannot safely rename members on "${controller.name}" because it extends a custom base class rather than Stimulus Controller.` };
    }
    return { ok: true, info, source: file.source };
  }

  private async renameStimulusMember(
    session: ProjectSession,
    controller: StimulusController,
    memberKind: StimulusRenameKind,
    oldName: string,
    newName: string,
    token: vscode.CancellationToken,
  ): Promise<vscode.WorkspaceEdit> {
    if (memberKind === 'class') {
      if (!STIMULUS_CLASS_NAME.test(newName)) {
        throw new Error('Invalid Stimulus class name. Use letters, digits, hyphens, or underscores.');
      }
    } else if (!JS_IDENTIFIER.test(newName)) {
      throw new Error(`Invalid Stimulus ${memberKind} name. Use a valid JavaScript identifier.`);
    }

    const check = this.validateStimulusController(session, controller);
    if (!check.ok) { throw new Error(check.reason); }
    const edit = new vscode.WorkspaceEdit();
    if (newName === oldName) { return edit; }

    const existing = memberKind === 'target' ? check.info.targets
      : memberKind === 'value' ? check.info.values : check.info.classes;
    if (existing.some((entry) => entry.name === newName)) {
      throw new Error(`Controller "${controller.name}" already declares a ${memberKind} named "${newName}".`);
    }

    const editsByFile = new Map<string, Map<string, { readonly range: OffsetRange; readonly text: string }>>();
    const addEdit = (projectPath: string, range: OffsetRange, text: string): void => {
      let map = editsByFile.get(projectPath);
      if (map === undefined) { map = new Map(); editsByFile.set(projectPath, map); }
      map.set(`${range.start}:${range.end}`, { range, text });
    };

    // 1. Controller static declaration.
    for (const member of existing) {
      if (member.name === oldName) {
        addEdit(controller.projectPath, member.range, newName);
      }
    }

    // 2. Generated `this.*` property accesses in the controller.
    const oldProps = memberKind === 'target' ? stimulusTargetProperties(oldName)
      : memberKind === 'value' ? stimulusValueProperties(oldName) : stimulusClassProperties(oldName);
    const newProps = memberKind === 'target' ? stimulusTargetProperties(newName)
      : memberKind === 'value' ? stimulusValueProperties(newName) : stimulusClassProperties(newName);
    const propMap = new Map<string, string>();
    for (let i = 0; i < oldProps.length && i < newProps.length; i++) {
      propMap.set(oldProps[i]!, newProps[i]!);
    }
    for (const access of check.info.accesses) {
      if (access.receiver !== undefined) { continue; }
      const replacement = propMap.get(access.name);
      if (replacement !== undefined) {
        addEdit(controller.projectPath, access.range, replacement);
      }
    }

    // 3. Lifecycle callbacks in the controller.
    const callbackMap = new Map<string, string>(
      memberKind === 'target'
        ? [
            [`${oldName}TargetConnected`, `${newName}TargetConnected`],
            [`${oldName}TargetDisconnected`, `${newName}TargetDisconnected`],
          ]
        : memberKind === 'value'
          ? [[`${oldName}ValueChanged`, `${newName}ValueChanged`]]
          : [],
    );
    for (const callback of check.info.memberCallbacks) {
      const replacement = callbackMap.get(callback.name);
      if (replacement !== undefined) {
        addEdit(controller.projectPath, callback.range, replacement);
      }
    }

    // 4. All owned templates, scripts, and PHP FormType bindings referencing this member.
    const index: FrontendIndex = frontendIndex(this.sessions, session);
    const controllers = session.frontend.controllers;
    const oldHtml = stimulusHtmlName(oldName).replaceAll('_', '-');
    const newHtml = stimulusHtmlName(newName).replaceAll('_', '-');

    for (const file of index.all()) {
      if (!this.sessions.owns(session, file.projectPath)) { continue; }
      for (const ref of file.scan.references) {
        if (ref.kind !== memberKind || ref.name.length === 0) { continue; }
        const matchedController = controllerForReference(ref, controllers);
        if (matchedController?.projectPath !== controller.projectPath) { continue; }
        const split = stimulusMemberName(ref, controllers);
        if (split.name.length === 0) { continue; }

        const matches = memberKind === 'target'
          ? split.name === oldName
          : split.html
            ? split.name === oldHtml || split.name === stimulusHtmlName(oldName)
            : split.name === oldName || stimulusHtmlName(split.name).replaceAll('_', '-') === oldHtml;
        if (!matches) { continue; }

        const replacement = memberKind === 'target' ? newName : split.html ? newHtml : newName;
        addEdit(file.projectPath, split.range, replacement);
      }
    }

    for (const [projectPath, entries] of editsByFile) {
      if (token.isCancellationRequested) { return new vscode.WorkspaceEdit(); }
      const file = index.get(projectPath);
      const sourceText = file?.sourceRetained ? file.source : await readSourceText(session, projectPath);
      if (sourceText === undefined) { continue; }
      const lineIndex = new LineIndex(sourceText);
      const uri = session.uriOf(projectPath);
      for (const entry of entries.values()) {
        edit.replace(uri, lineIndex.rangeOf(entry.range), entry.text);
      }
    }

    return edit;
  }

  private controllerSource(session: ProjectSession, controller: StimulusController): StimulusSource | undefined {
    const file = frontendIndex(this.sessions, session).get(controller.projectPath);
    if (file === undefined || !file.sourceRetained) { return undefined; }
    return file.stimulus ?? stimulusSource(file.source);
  }
}

function findDeclaredMember(
  source: StimulusSource,
  kind: StimulusRenameKind,
  name: string,
  html: boolean,
): StimulusMember | undefined {
  const members = kind === 'target' ? source.targets : kind === 'value' ? source.values : source.classes;
  return members.find((entry) => {
    if ((html ? stimulusHtmlName(entry.name) : entry.name) === name) { return true; }
    return (kind === 'value' || kind === 'class') &&
      stimulusHtmlName(entry.name).replaceAll('_', '-') === stimulusHtmlName(name).replaceAll('_', '-');
  });
}

function contains(range: OffsetRange, offset: number): boolean {
  return offset >= range.start && offset <= range.end;
}
