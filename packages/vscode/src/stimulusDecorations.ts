import {
  outletUseRanges,
  stimulusIdentifier,
  stimulusMemberUseRanges,
  stimulusSource,
  type OffsetRange,
} from '@wicker/core';
import * as vscode from 'vscode';

import { readDocumentText } from './frontendProject.js';
import { enginePathOf } from './paths.js';
import { rangeOf } from './ranges.js';
import type { SessionManager } from './session.js';

export interface StimulusPaintedRanges {
  readonly target: readonly vscode.Range[];
  readonly value: readonly vscode.Range[];
  readonly class: readonly vscode.Range[];
  readonly outlet: readonly vscode.Range[];
}

const EMPTY_PAINTED: StimulusPaintedRanges = { target: [], value: [], class: [], outlet: [] };

/**
 * Colours Stimulus targets, values, logical classes, and outlets inside JS/TS
 * controller files: both their `static` declarations and every generated
 * `this.*` property access and lifecycle callback (`this.myTarget`,
 * `this.myTargets`, `this.hasMyTarget`, `myTargetConnected`, `this.urlValue`,
 * `urlValueChanged`, `this.loadingClass`, `this.modalOutlet`, etc.).
 *
 * Decorations rather than semantic tokens, deliberately. VS Code selects a
 * single semantic tokens provider per document, and the built-in TypeScript
 * extension already supplies one for JavaScript and TypeScript. Registering
 * another would either take that slot, losing built-in JS/TS colouring, or
 * lose it and never run. Decorations layer cleanly over the existing colouring.
 */
export class StimulusMemberDecorator implements vscode.Disposable {
  private readonly decorations = {
    target: vscode.window.createTextEditorDecorationType({
      color: new vscode.ThemeColor('wicker.stimulusTarget'),
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    }),
    value: vscode.window.createTextEditorDecorationType({
      color: new vscode.ThemeColor('wicker.stimulusValue'),
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    }),
    class: vscode.window.createTextEditorDecorationType({
      color: new vscode.ThemeColor('wicker.stimulusClass'),
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    }),
    outlet: vscode.window.createTextEditorDecorationType({
      color: new vscode.ThemeColor('wicker.stimulusOutlet'),
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    }),
  };

  private readonly painted = new Map<string, StimulusPaintedRanges>();
  private disposed = false;

  constructor(private readonly sessions: SessionManager) {}

  /** Repaints every visible editor. Cheap enough: only controllers are parsed. */
  refresh(editors: readonly vscode.TextEditor[] = vscode.window.visibleTextEditors): void {
    if (this.disposed) { return; }
    for (const editor of editors) {
      const grouped = this.rangesFor(editor.document);
      editor.setDecorations(this.decorations.target, grouped.target);
      editor.setDecorations(this.decorations.value, grouped.value);
      editor.setDecorations(this.decorations.class, grouped.class);
      editor.setDecorations(this.decorations.outlet, grouped.outlet);
      const key = editor.document.uri.toString();
      if (
        grouped.target.length === 0 &&
        grouped.value.length === 0 &&
        grouped.class.length === 0 &&
        grouped.outlet.length === 0
      ) {
        this.painted.delete(key);
      } else {
        this.painted.set(key, grouped);
      }
    }
  }

  /** Ranges last painted for a controller URI, exposed for integration verification. */
  paintedIn(uri: vscode.Uri): StimulusPaintedRanges {
    return this.painted.get(uri.toString()) ?? EMPTY_PAINTED;
  }

  forget(uri: vscode.Uri): void {
    this.painted.delete(uri.toString());
  }

  dispose(): void {
    this.disposed = true;
    this.painted.clear();
    this.decorations.target.dispose();
    this.decorations.value.dispose();
    this.decorations.class.dispose();
    this.decorations.outlet.dispose();
  }

  /**
   * Grouped Stimulus ranges in a document, or empty groups when it is not a
   * Stimulus controller inside a project Wicker owns.
   *
   * Going through `sessionFor` means `wicker.enable` turns this off with
   * everything else rather than leaving stray colour behind.
   */
  private rangesFor(document: vscode.TextDocument): StimulusPaintedRanges {
    if (!/\.[jt]s$/.test(document.uri.path)) {
      return EMPTY_PAINTED;
    }
    const session = this.sessions.sessionFor(document);
    const projectPath = session?.relativePathOf(enginePathOf(document.uri));
    if (projectPath === undefined || session === undefined) {
      return EMPTY_PAINTED;
    }
    const isController = stimulusIdentifier(projectPath) !== undefined ||
      session.frontend.controllers.some((entry) => entry.projectPath === projectPath);
    if (!isController) {
      return EMPTY_PAINTED;
    }

    const text = readDocumentText(document);
    if (text === undefined) {
      return EMPTY_PAINTED;
    }
    const info = stimulusSource(text);
    const toRanges = (ranges: readonly OffsetRange[]): vscode.Range[] => {
      const seen = new Set<string>();
      const out: vscode.Range[] = [];
      for (const range of ranges) {
        const key = `${range.start}:${range.end}`;
        if (seen.has(key)) { continue; }
        seen.add(key);
        out.push(rangeOf(document, range));
      }
      return out;
    };

    const targetOffsets: OffsetRange[] = [];
    for (const member of info.targets) {
      targetOffsets.push(member.range, ...stimulusMemberUseRanges(info, 'target', member.name));
    }

    const valueOffsets: OffsetRange[] = [];
    for (const member of info.values) {
      valueOffsets.push(member.range, ...stimulusMemberUseRanges(info, 'value', member.name));
    }

    const classOffsets: OffsetRange[] = [];
    for (const member of info.classes) {
      classOffsets.push(member.range, ...stimulusMemberUseRanges(info, 'class', member.name));
    }

    const outletOffsets: OffsetRange[] = [];
    for (const member of info.outlets) {
      outletOffsets.push(member.range, ...outletUseRanges(info, member.name));
    }

    return {
      target: toRanges(targetOffsets),
      value: toRanges(valueOffsets),
      class: toRanges(classOffsets),
      outlet: toRanges(outletOffsets),
    };
  }
}
