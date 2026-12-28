import * as vscode from 'vscode';
import { phpRouteCalls } from '@wicker/core';

import { readDocumentText, scanOf } from './frontendProject.js';
import { enginePathOf } from './paths.js';
import type { SessionManager } from './session.js';

/**
 * Subtle inline hints for Symfony routes and Stimulus default events:
 *
 * - Beside `path('app_user_show')` / `url()` / `redirectToRoute()` / `generateUrl()`:
 *   shows the resolved route path (`→ /users/{id}`).
 * - Before `data-action="search#submit"` (when no explicit event is written):
 *   shows the implied DOM default event (`click→` / `submit→`).
 */
export class WickerInlayHintsProvider implements vscode.InlayHintsProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeInlayHints = this.changed.event;
  private readonly subscriptions: vscode.Disposable[];
  private disposed = false;

  constructor(private readonly sessions: SessionManager) {
    this.subscriptions = [
      sessions.onDidChange(() => this.fire()),
      sessions.onDidChangeRenderSites(() => this.fire()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('wicker.enable') || event.affectsConfiguration('wicker.inlayHints')) {
          this.fire();
        }
      }),
    ];
  }

  private fire(): void {
    if (!this.disposed) { this.changed.fire(); }
  }

  provideInlayHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    token: vscode.CancellationToken,
  ): vscode.InlayHint[] {
    if (token.isCancellationRequested) { return []; }
    if (!vscode.workspace.getConfiguration('wicker').get<boolean>('inlayHints.enabled', true)) {
      return [];
    }
    const session = this.sessions.sessionFor(document);
    if (session === undefined) { return []; }
    const path = session.relativePathOf(enginePathOf(document.uri));
    if (path === undefined) { return []; }
    const source = readDocumentText(document);
    if (source === undefined) { return []; }

    const minOffset = document.offsetAt(range.start);
    const maxOffset = document.offsetAt(range.end);
    const hints: vscode.InlayHint[] = [];
    const routeByName = new Map(session.frontend.routes.map((r) => [r.name, r]));

    if (document.languageId === 'php' || path.endsWith('.php')) {
      for (const call of phpRouteCalls(source)) {
        if (call.nameRange.end < minOffset || call.nameRange.start > maxOffset) { continue; }
        const route = routeByName.get(call.name);
        if (!route) { continue; }
        const afterQuote = call.nameRange.end + 1;
        const pos = document.positionAt(Math.min(source.length, afterQuote));
        const hint = new vscode.InlayHint(pos, ` → ${route.path}`, vscode.InlayHintKind.Type);
        hint.tooltip = `${route.methods} ${route.path} (${route.controller})`;
        hints.push(hint);
      }
      return hints;
    }

    if (document.languageId === 'twig' || path.endsWith('.twig')) {
      const scan = scanOf(session, path, source, true);
      for (const ref of scan.references) {
        if (ref.range.end < minOffset || ref.range.start > maxOffset) { continue; }
        if (ref.kind === 'route') {
          const route = routeByName.get(ref.name);
          if (!route) { continue; }
          const afterQuote = ref.range.end + 1;
          const pos = document.positionAt(Math.min(source.length, afterQuote));
          const hint = new vscode.InlayHint(pos, ` → ${route.path}`, vscode.InlayHintKind.Type);
          hint.tooltip = `${route.methods} ${route.path} (${route.controller})`;
          hints.push(hint);
        } else if (ref.kind === 'action' && ref.event === undefined && ref.defaultEvent !== undefined && ref.controller) {
          // Place the implied default event right before `controller#action`.
          const controllerStart = ref.range.start - ref.controller.length - 1;
          if (controllerStart >= 0 && source.slice(controllerStart, ref.range.start) === `${ref.controller}#`) {
            const hint = new vscode.InlayHint(document.positionAt(controllerStart), `${ref.defaultEvent}→`, vscode.InlayHintKind.Parameter);
            hint.tooltip = `Stimulus attaches this action to the element's default "${ref.defaultEvent}" event.`;
            hints.push(hint);
          }
        }
      }
    }

    return hints;
  }

  dispose(): void {
    this.disposed = true;
    for (const item of this.subscriptions) { item.dispose(); }
    this.changed.dispose();
  }
}
