import * as vscode from 'vscode';

import { readDocumentText, stimulusSourceOf, templatesBinding } from './frontendProject.js';
import { enginePathOf } from './paths.js';
import { rangeOf } from './ranges.js';
import type { SessionManager } from './session.js';
import { showPeekReferences, stimulusMountLocations } from './templateUsages.js';
import { counted } from './text.js';

const OPEN_STIMULUS_MOUNTS = 'wicker.openStimulusMounts';

/**
 * Shows `Mounted in N templates` above a Stimulus controller class and opens
 * native Peek References on click, matching Twig component and partial anchors.
 */
export class StimulusCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;
  private readonly subscriptions: vscode.Disposable[];
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly sessions: SessionManager) {
    this.subscriptions = [
      sessions.onDidChange(() => this.refresh()),
      sessions.onDidChangeRenderSites(() => this.refresh()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('wicker.enable') || event.affectsConfiguration('wicker.codeLens')) {
          this.refresh();
        }
      }),
      vscode.commands.registerCommand(OPEN_STIMULUS_MOUNTS,
        (controllerUri: vscode.Uri, controllerName: string, line?: number) => this.openMounts(controllerUri, controllerName, line)),
    ];
  }

  private refresh(): void {
    if (this.disposed) { return; }
    if (this.refreshTimer === undefined) {
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = undefined;
        if (!this.disposed) { this.changed.fire(); }
      }, 50);
    }
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (!vscode.workspace.getConfiguration('wicker').get<boolean>('codeLens.enabled', true)) {
      return [];
    }
    const session = this.sessions.sessionFor(document);
    if (session === undefined) { return []; }
    const path = session.relativePathOf(enginePathOf(document.uri));
    if (path === undefined) { return []; }
    const controller = session.frontend.controllers.find((entry) =>
      entry.projectPath === path && this.sessions.owns(session, entry.projectPath));
    if (controller === undefined) { return []; }

    const templates = templatesBinding(this.sessions, session, controller.name);
    if (templates.length === 0) { return []; }

    const source = readDocumentText(document);
    const info = source === undefined ? undefined : stimulusSourceOf(session, path, source);
    const anchor = info ? rangeOf(document, info.range) : new vscode.Range(0, 0, 0, 0);
    const lineRange = new vscode.Range(anchor.start.line, 0, anchor.start.line, 0);

    return [new vscode.CodeLens(lineRange, {
      title: `Mounted in ${counted(templates.length, 'template')}`,
      tooltip: `Templates binding data-controller="${controller.name}". Click to peek all mounts.`,
      command: OPEN_STIMULUS_MOUNTS,
      arguments: [document.uri, controller.name, anchor.start.line],
    })];
  }

  private async openMounts(controllerUri: vscode.Uri, controllerName: string, line = 0): Promise<void> {
    const session = this.sessions.sessionFor({ uri: controllerUri });
    if (session === undefined) { return; }
    const locations = stimulusMountLocations(this.sessions, session, controllerName);
    if (locations.length === 0) {
      this.refresh();
      return;
    }
    await showPeekReferences(controllerUri, new vscode.Position(line, 0), locations);
  }

  dispose(): void {
    this.disposed = true;
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    for (const item of this.subscriptions) { item.dispose(); }
    this.changed.dispose();
  }
}

