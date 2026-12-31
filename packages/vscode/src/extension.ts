import * as vscode from 'vscode';

import { parseTemplateName } from '@wicker/core';

import { CreateTemplateActionProvider } from './codeActions.js';
import { ComponentActionProvider } from './componentActions.js';
import {
  articleFor,
  clearCache,
  describeKind,
  forgetDocument,
  templateReferenceAt,
  type DocumentTemplateReference,
} from './references.js';
import { Deferred } from './debounce.js';
import { collectDiagnosticsForDocument, isCheckableDocument } from './diagnostics.js';
import { StimulusDocumentHighlightProvider, TwigDocumentHighlightProvider } from './documentHighlights.js';
import { explainConnection, type WickerExplainProviders } from './explainConnection.js';
import { counted } from './text.js';
import { describeImportMap } from './importDiagnostics.js';
import { ImportExtensionActionProvider } from './importActions.js';
import { WickerRenameProvider } from './renameProvider.js';
import { RouteParameterActionProvider } from './routeActions.js';
import { StimulusMemberActionProvider, connectOutlet } from './stimulusActions.js';
import { StimulusCodeLensProvider } from './stimulusCodeLens.js';
import { UnusedStimulusActionProvider } from './stimulusUnusedActions.js';
import { WickerInlayHintsProvider } from './inlayHints.js';
import { LiveComponentProvider } from './liveComponents.js';
import { ConsoleMemory } from './consoleMemory.js';
import { describeTimings } from './consoleTimings.js';
import { ComponentClassCodeLensProvider, RenderedByProvider } from './renderedBy.js';
import {
  SEMANTIC_TOKENS_LEGEND,
  TemplateNameDecorator,
  TemplateSemanticTokensProvider,
} from './semanticTokens.js';
import { StimulusMemberDecorator, type StimulusPaintedRanges } from './stimulusDecorations.js';
import { SessionManager, type ProjectSession } from './session.js';
import { WickerSidebar, type SidebarNode } from './sidebar.js';
import { TwigVariableProvider } from './twigVariables.js';
import { TwigCallableProvider } from './twigCallables.js';
import { TwigBlockProvider } from './twigBlocks.js';
import { TwigComponentProvider } from './twigComponents.js';
import { TwigMacroProvider } from './twigMacros.js';
import { TwigDocumentSymbolProvider } from './twigSymbols.js';
import { FrontendProvider } from './frontendProvider.js';
import { fileLink, hoverMarkdown, inlineCode } from './hoverFormat.js';
import { WickerMcpProvider } from './mcpProvider.js';
import { goToComponent, goToRoute, goToStimulusController, goToTemplate } from './pickers.js';

const TWIG_SELECTOR: vscode.DocumentFilter[] = [
  { language: 'twig' },
  { pattern: '**/*.twig' },
];

const SELECTOR: vscode.DocumentSelector = [
  { language: 'php' },
  { language: 'twig' },
  { pattern: '**/*.twig' },
];
const SCRIPT_SELECTOR: vscode.DocumentFilter[] = [
  { language: 'javascript' },
  { language: 'typescript' },
];
const FRONTEND_SELECTOR: vscode.DocumentFilter[] = [
  ...TWIG_SELECTOR,
  ...SCRIPT_SELECTOR,
  // Stylesheets reference other assets, and AssetMapper rewrites those paths
  // when it serves the file, so one that resolves to nothing fails silently.
  { language: 'css' },
];
const FRONTEND_AND_PHP: vscode.DocumentFilter[] = [...FRONTEND_SELECTOR, { language: 'php' }];

/** What the running extension exposes. Tests read the sidebar and the decorated ranges through it. */
export interface WickerApi {
  readonly sidebar: { readonly selection: readonly SidebarNode[] };
  readonly templateNames: { paintedIn(uri: vscode.Uri): readonly vscode.Range[] };
  readonly stimulusMembers: { paintedIn(uri: vscode.Uri): StimulusPaintedRanges };
  readonly mcp: { ensureRunning(): Promise<{ readonly url: string; readonly token: string }> };
}

export async function activate(context: vscode.ExtensionContext): Promise<WickerApi> {
  // Workspace-scoped, because the remembered namespaces describe this project
  // and mean nothing anywhere else.
  const sessions = new SessionManager(new ConsoleMemory(context.workspaceState));
  const semanticTokens = new TemplateSemanticTokensProvider(sessions);
  const stimulusMembers = new StimulusMemberDecorator(sessions);
  const templateNames = new TemplateNameDecorator(sessions);
  /** Repaints both decorations, in the given editors or every visible one. */
  const repaint = (editors?: readonly vscode.TextEditor[]): void => {
    stimulusMembers.refresh(editors);
    templateNames.refresh(editors);
  };
  const renderedBy = new RenderedByProvider(sessions);
  const stimulusCodeLens = new StimulusCodeLensProvider(sessions);
  const inlayHints = new WickerInlayHintsProvider(sessions);
  const sidebar = new WickerSidebar(sessions, context.workspaceState);
  const output = vscode.window.createOutputChannel('Wicker');
  const diagnostics = vscode.languages.createDiagnosticCollection('wicker');
  const version = (context.extension.packageJSON as { version?: string }).version ?? '0.0.0';
  const mcp = new WickerMcpProvider(sessions, diagnostics, version);
  const state = { disposed: false };

  context.subscriptions.push(
    { dispose: () => { state.disposed = true; } },
    sessions, output, diagnostics, renderedBy, stimulusCodeLens, inlayHints, sidebar, mcp,
    semanticTokens, stimulusMembers, templateNames,
  );

  const refreshDiagnostics = (document: vscode.TextDocument): void => {
    if (state.disposed) { return; }
    if (!isCheckableDocument(document)) {
      return;
    }
    const session = sessions.sessionFor(document);
    if (session === undefined) {
      diagnostics.delete(document.uri);
      return;
    }
    diagnostics.set(document.uri, collectDiagnosticsForDocument(sessions, session, document));
  };

  const refreshAllDiagnostics = (): void => {
    if (state.disposed) { return; }
    const openKeys = new Set<string>();
    for (const document of vscode.workspace.textDocuments) {
      if (document.isClosed) { continue; }
      openKeys.add(document.uri.toString());
      refreshDiagnostics(document);
    }
    // Prune stale diagnostic entries whose documents are no longer open (e.g.
    // after external file deletes, renames, or closed diff/chat tabs).
    const stale: vscode.Uri[] = [];
    diagnostics.forEach((uri) => {
      if (!openKeys.has(uri.toString())) { stale.push(uri); }
    });
    for (const uri of stale) { diagnostics.delete(uri); }
  };

  const explainProviders = registerProviders(context, sessions, renderedBy, stimulusCodeLens, inlayHints, semanticTokens);
  registerCommands(context, sessions, renderedBy, output, state, refreshAllDiagnostics, explainProviders);
  registerEventListeners(context, sessions, output, diagnostics, semanticTokens, templateNames, stimulusMembers, state, refreshDiagnostics, refreshAllDiagnostics, repaint);

  // The first index is built only now, with everything above registered:
  // on a large or remote project the read takes long enough that a command
  // or a hover asked for meanwhile should answer with nothing rather than not
  // exist. Reading the whole template tree is also past the point where
  // silence reads as a hang, so it shows progress, but only after a Symfony
  // project is actually detected so non-Symfony workspaces stay silent on
  // `onStartupFinished`.
  await sessions.publishAll((work) =>
    Promise.resolve(
      vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: 'Wicker: indexing templates' },
        work,
      ),
    ),
  );
  if (state.disposed) {
    return { sidebar, templateNames, stimulusMembers, mcp };
  }
  sidebar.finishLoading();
  refreshAllDiagnostics();
  // Editors already open when the extension activated get their colour too.
  repaint();
  // The console is asked with no progress of its own. The tree is drawn and
  // usable, its row says what is still being asked, and nothing waits for the
  // confirmation that follows; a status bar spinning through both, for a
  // minute on a machine where Symfony boots slowly, read as a hang.
  await sessions.askAll();
  return { sidebar, templateNames, stimulusMembers, mcp };
}

function registerProviders(
  context: vscode.ExtensionContext,
  sessions: SessionManager,
  renderedBy: RenderedByProvider,
  stimulusCodeLens: StimulusCodeLensProvider,
  inlayHints: WickerInlayHintsProvider,
  semanticTokens: TemplateSemanticTokensProvider,
): WickerExplainProviders {
  const twigVariables = new TwigVariableProvider(sessions);
  const twigCallables = new TwigCallableProvider(sessions);
  const twigComponents = new TwigComponentProvider(sessions);
  const twigBlocks = new TwigBlockProvider(sessions);
  const twigMacros = new TwigMacroProvider(sessions);
  const twigSymbols = new TwigDocumentSymbolProvider(sessions);
  const liveComponents = new LiveComponentProvider(sessions);
  const frontend = new FrontendProvider(sessions);
  const rename = new WickerRenameProvider(sessions);

  const locate = (
    document: vscode.TextDocument,
    position: vscode.Position,
  ): { session: ProjectSession; reference: DocumentTemplateReference } | undefined => {
    const reference = templateReferenceAt(document, position);
    const session = reference === undefined ? undefined : sessions.sessionFor(document);
    return reference === undefined || session === undefined ? undefined : { session, reference };
  };

  const templateDefinitionProvider: vscode.DefinitionProvider = {
    provideDefinition(document, position) {
      const found = locate(document, position);
      const template = found?.session.lookup(found.reference.templateName);
      if (found === undefined || template === undefined) {
        return undefined;
      }
      return [
        {
          originSelectionRange: found.reference.nameRange,
          targetUri: found.session.uriFor(template),
          targetRange: new vscode.Range(0, 0, 0, 0),
          targetSelectionRange: new vscode.Range(0, 0, 0, 0),
        } satisfies vscode.LocationLink,
      ];
    },
  };

  const templateHoverProvider: vscode.HoverProvider = {
    provideHover(document, position) {
      const found = locate(document, position);
      return found && new vscode.Hover(hoverContent(found.session, found.reference), found.reference.nameRange);
    },
  };

  context.subscriptions.push(
    // PHP too: a controller names routes in redirectToRoute() and generateUrl().
    vscode.languages.registerCompletionItemProvider(FRONTEND_AND_PHP, frontend, '"', "'", '#', ' ', '.', '-'),
    vscode.languages.registerDefinitionProvider(FRONTEND_AND_PHP, frontend),
    vscode.languages.registerHoverProvider(FRONTEND_AND_PHP, frontend),
    vscode.languages.registerReferenceProvider(FRONTEND_AND_PHP, frontend),
    vscode.languages.registerCodeLensProvider(TWIG_SELECTOR, renderedBy),
    vscode.languages.registerCodeLensProvider({ language: 'php' }, new ComponentClassCodeLensProvider(renderedBy)),
    vscode.languages.registerCodeLensProvider(SCRIPT_SELECTOR, stimulusCodeLens),
    vscode.languages.registerInlayHintsProvider(SELECTOR, inlayHints),
    vscode.languages.registerCompletionItemProvider(TWIG_SELECTOR, twigVariables),
    vscode.languages.registerHoverProvider(TWIG_SELECTOR, twigVariables),
    vscode.languages.registerCompletionItemProvider(TWIG_SELECTOR, twigCallables, '|'),
    vscode.languages.registerHoverProvider(TWIG_SELECTOR, twigCallables),
    vscode.languages.registerCompletionItemProvider(TWIG_SELECTOR, twigComponents, ':', ' ', "'", '"'),
    vscode.languages.registerDefinitionProvider(TWIG_SELECTOR, twigComponents),
    vscode.languages.registerHoverProvider(SELECTOR, twigComponents),
    vscode.languages.registerReferenceProvider(SELECTOR, twigComponents),
    vscode.languages.registerCompletionItemProvider(TWIG_SELECTOR, twigBlocks, '"', "'"),
    vscode.languages.registerDefinitionProvider(TWIG_SELECTOR, twigBlocks),
    vscode.languages.registerHoverProvider(TWIG_SELECTOR, twigBlocks),
    vscode.languages.registerReferenceProvider(TWIG_SELECTOR, twigBlocks),
    vscode.languages.registerCompletionItemProvider(TWIG_SELECTOR, twigMacros, '.', ' ', ','),
    vscode.languages.registerDefinitionProvider(TWIG_SELECTOR, twigMacros),
    vscode.languages.registerHoverProvider(TWIG_SELECTOR, twigMacros),
    vscode.languages.registerReferenceProvider(TWIG_SELECTOR, twigMacros),
    vscode.languages.registerDocumentSymbolProvider(TWIG_SELECTOR, twigSymbols),
    vscode.languages.registerRenameProvider([...TWIG_SELECTOR, ...SCRIPT_SELECTOR], rename),
    vscode.languages.registerCompletionItemProvider(TWIG_SELECTOR, liveComponents, '"', "'", '|'),
    vscode.languages.registerHoverProvider(TWIG_SELECTOR, liveComponents),
    vscode.languages.registerDefinitionProvider(TWIG_SELECTOR, liveComponents),
    vscode.languages.registerDefinitionProvider(SELECTOR, templateDefinitionProvider),
    vscode.languages.registerHoverProvider(SELECTOR, templateHoverProvider),
    vscode.languages.registerCompletionItemProvider(
      SELECTOR,
      {
        provideCompletionItems(document, position) {
          const found = locate(document, position);
          if (found === undefined) {
            return undefined;
          }
          const { session, reference } = found;
          return session.index.allNames().map((name) => {
            const template = session.lookup(name);
            const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.File);
            item.range = reference.nameRange;
            if (template !== undefined) {
              item.detail = template.projectPath;
            }
            // Sort main-namespace templates above namespaced ones, which are
            // usually vendor templates the user is not reaching for.
            item.sortText = `${name.startsWith('@') ? '1' : '0'}${name}`;
            return item;
          });
        },
      },
      "'", '"', '/', '@',
    ),
    // Twig only: in PHP the names are decorated, so the PHP extension keeps
    // the one semantic tokens slot VS Code gives a document.
    vscode.languages.registerDocumentSemanticTokensProvider(TWIG_SELECTOR, semanticTokens, SEMANTIC_TOKENS_LEGEND),
    vscode.languages.registerDocumentHighlightProvider(TWIG_SELECTOR, new TwigDocumentHighlightProvider(sessions)),
    vscode.languages.registerDocumentHighlightProvider(SCRIPT_SELECTOR, new StimulusDocumentHighlightProvider(sessions)),
    vscode.languages.registerCodeActionsProvider(SELECTOR, new CreateTemplateActionProvider(sessions), CreateTemplateActionProvider.metadata),
    vscode.languages.registerCodeActionsProvider(SELECTOR, new RouteParameterActionProvider(sessions), RouteParameterActionProvider.metadata),
    vscode.languages.registerCodeActionsProvider(TWIG_SELECTOR, new ComponentActionProvider(sessions), ComponentActionProvider.metadata),
    vscode.languages.registerCodeActionsProvider(TWIG_SELECTOR, new StimulusMemberActionProvider(sessions), StimulusMemberActionProvider.metadata),
    vscode.languages.registerCodeActionsProvider(SCRIPT_SELECTOR, new ImportExtensionActionProvider(sessions), ImportExtensionActionProvider.metadata),
    vscode.languages.registerCodeActionsProvider(SCRIPT_SELECTOR, new UnusedStimulusActionProvider(sessions), UnusedStimulusActionProvider.metadata),
  );

  return {
    hovers: [
      { selector: SELECTOR, provider: templateHoverProvider },
      { selector: FRONTEND_AND_PHP, provider: frontend },
      { selector: TWIG_SELECTOR, provider: twigVariables },
      { selector: TWIG_SELECTOR, provider: twigCallables },
      { selector: SELECTOR, provider: twigComponents },
      { selector: TWIG_SELECTOR, provider: twigBlocks },
      { selector: TWIG_SELECTOR, provider: twigMacros },
      { selector: TWIG_SELECTOR, provider: liveComponents },
    ],
    definitions: [
      { selector: SELECTOR, provider: templateDefinitionProvider },
      { selector: FRONTEND_AND_PHP, provider: frontend },
      { selector: TWIG_SELECTOR, provider: twigComponents },
      { selector: TWIG_SELECTOR, provider: twigBlocks },
      { selector: TWIG_SELECTOR, provider: twigMacros },
      { selector: TWIG_SELECTOR, provider: liveComponents },
    ],
  };
}

function registerCommands(
  context: vscode.ExtensionContext,
  sessions: SessionManager,
  renderedBy: RenderedByProvider,
  output: vscode.OutputChannel,
  state: { readonly disposed: boolean },
  refreshAllDiagnostics: () => void,
  explainProviders: WickerExplainProviders,
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('wicker.reindex', async () => {
      if (state.disposed) { return; }
      clearCache();
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: 'Wicker: rebuilding template index' },
        () => sessions.refreshAll(),
      );
      if (!state.disposed) {
        refreshAllDiagnostics();
      }
    }),
    vscode.commands.registerCommand('wicker.findUsages', () => renderedBy.findUsagesOfActiveEditor()),
    vscode.commands.registerCommand('wicker.goToRoute', () => goToRoute(sessions)),
    vscode.commands.registerCommand('wicker.goToTemplate', () => goToTemplate(sessions)),
    vscode.commands.registerCommand('wicker.goToStimulusController', () => goToStimulusController(sessions)),
    vscode.commands.registerCommand('wicker.goToComponent', () => goToComponent(sessions)),
    vscode.commands.registerCommand('wicker.showProjectInfo', (node?: SidebarNode) => showProjectInfo(sessions, output, node)),
    vscode.commands.registerCommand('wicker.explainConnection', () => explainConnection(sessions, output, explainProviders)),
    vscode.commands.registerCommand('wicker.connectOutlet', (uri: vscode.Uri, offset: number, name: string, peer?: string) =>
      connectOutlet(sessions, uri, offset, name, peer)),
  );
}

function showProjectInfo(sessions: SessionManager, output: vscode.OutputChannel, node?: SidebarNode): string | undefined {
  let all = sessions.all();
  if (node !== undefined) {
    if (node.kind !== 'project') {
      return undefined;
    }
    const session = sessions.sessionFor({ uri: node.root });
    if (session?.fileSystem.toUri(session.project.root).toString() !== node.root.toString()) {
      return undefined;
    }
    all = [session];
  }
  if (all.length === 0) {
    output.clear();
    output.appendLine('Wicker found no Symfony project in this workspace.');
    output.appendLine('');
    output.appendLine('A folder is treated as a Symfony application when it contains');
    output.appendLine('a composer.json alongside any one of:');
    output.appendLine('  - a symfony/framework-bundle requirement');
    output.appendLine('  - config/bundles.php');
    output.appendLine('  - src/Kernel.php');
    output.appendLine('');
    output.appendLine('A bin/console script or a symfony/ package alone is not enough,');
    output.appendLine('because those also describe a plain console tool or a library.');
    output.appendLine('');
    output.appendLine('If the project lives in a subfolder, open that folder or add it');
    output.appendLine('to the workspace.');
    output.show(true);
    return undefined;
  }
  const lines = all.map((session) => {
    const namespaces = session.index
      .allNames()
      .filter((name) => name.startsWith('@'))
      .map((name) => name.slice(1, name.indexOf('/')));
    const loaderPaths = session.loaderPaths;
    const unavailable = loaderPaths.consoleError === undefined ? '' : ` (console unavailable: ${loaderPaths.consoleError})`;
    const origin =
      loaderPaths.source === 'console'
        ? 'bin/console debug:twig'
        : loaderPaths.source === 'remembered'
          ? `an earlier bin/console debug:twig, remembered${unavailable}`
          : `config/packages/twig.yaml${unavailable}`;

    return [
      session.project.root,
      `  templates      ${counted(session.index.fileCount, 'file')}, reachable under ${counted(
        session.index.nameCount,
        'name',
      )}${session.index.truncated ? ' (truncated at the configured limit)' : ''}`,
      `  namespaces     ${[...new Set(namespaces)].join(', ') || '(main only)'}`,
      `  read from      ${origin}`,
      `  Components     ${session.components.status}`,
      `  Stimulus       ${session.frontend.stimulusStatus}`,
      `  Routes         ${session.frontend.routesStatus}`,
      `  Import map     ${describeImportMap(sessions, session)}`,
      `  Console took   ${describeTimings(session.consoleTimings)}`,
      `  Twig callables ${session.loaderPaths.callables === undefined ? 'unavailable; unknown-name checks suspended' :
        `${session.loaderPaths.callables.filters.entries.length} filters, ${session.loaderPaths.callables.functions.entries.length} functions${session.canCheckCallables ? '' : ' (refresh pending or unsaved project changes)'}`}`,
      `  detected by    ${session.project.evidence.join(', ')}`,
    ].join('\n');
  });

  let report = `${all.length === 1 ? 'Symfony project' : `${all.length} Symfony projects`}\n\n${lines.join('\n\n')}`;
  if (all.some((session) => session.loaderPaths.source === 'config')) {
    report += '\n\nBundle namespaces such as @Twig are declared in no configuration\n' +
      'file, so they can only be read from the console. Set\n' +
      'wicker.console.command if PHP is not on this machine, for example:\n' +
      '  ["docker", "exec", "my-php-1", "php", "bin/console"]';
  }
  output.clear();
  output.appendLine(report);
  output.show(true);
  return report;
}

function registerEventListeners(
  context: vscode.ExtensionContext,
  sessions: SessionManager,
  output: vscode.OutputChannel,
  diagnostics: vscode.DiagnosticCollection,
  semanticTokens: TemplateSemanticTokensProvider,
  templateNames: TemplateNameDecorator,
  stimulusMembers: StimulusMemberDecorator,
  state: { readonly disposed: boolean },
  refreshDiagnostics: (document: vscode.TextDocument) => void,
  refreshAllDiagnostics: () => void,
  repaint: (editors?: readonly vscode.TextEditor[]) => void,
): void {
  // Presentation settings (enable, diagnostics, CodeLens) only re-evaluate open
  // editors and never require booting Symfony or re-scanning 20,000 files.
  // Sidebar settings are handled directly by the tree. Everything else from the
  // manifest triggers a full refresh so new indexing settings are never missed.
  const manifest = context.extension.packageJSON as { contributes: { configuration: { properties: Record<string, unknown> } } };
  const allSettings = Object.keys(manifest.contributes.configuration.properties);
  const isPresentationSetting = (key: string): boolean =>
    key === 'wicker.enable' || key.startsWith('wicker.diagnostics.') || key.startsWith('wicker.codeLens.') || key.startsWith('wicker.inlayHints.') || key.startsWith('wicker.mcp.');
  const presentationSettings = allSettings.filter(isPresentationSetting);
  const indexingSettings = allSettings.filter((key) => !key.startsWith('wicker.sidebar.') && !isPresentationSetting(key));

  // Diagnostics and decorations follow typing at a pause, not at each key.
  const afterTyping = new Deferred<vscode.TextDocument>(300);
  const afterChange = new Deferred<undefined>(0);
  let changeScheduled = false;
  const scheduleFullRefresh = (): void => {
    changeScheduled = true;
    afterChange.schedule('all', undefined, () => {
      changeScheduled = false;
      refreshAllDiagnostics();
      semanticTokens.refresh();
      repaint();
    });
  };

  context.subscriptions.push(
    afterTyping,
    afterChange,
    vscode.workspace.onDidOpenTextDocument(refreshDiagnostics),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.contentChanges.length === 0) { return; }
      const changed = event.document;
      if (!isCheckableDocument(changed)) {
        return;
      }
      afterTyping.schedule(changed.uri.toString(), changed, (document) => {
        if (state.disposed || document.isClosed) { return; }
        sessions.sessionFor(document);
        if (changeScheduled) { return; }
        if (document.uri.path.endsWith('/importmap.php')) {
          // Unsaved importmap.php edits immediately affect open JS/TS import diagnostics.
          refreshAllDiagnostics();
        } else {
          refreshDiagnostics(document);
        }
        repaint(vscode.window.visibleTextEditors.filter((editor) => editor.document === document));
      });
    }),
    vscode.window.onDidChangeVisibleTextEditors((editors) => repaint(editors)),
    vscode.workspace.onDidSaveTextDocument((document) => {
      afterTyping.cancel(document.uri.toString());
      if (state.disposed || document.isClosed) { return; }
      sessions.sessionFor(document);
      refreshDiagnostics(document);
      repaint(vscode.window.visibleTextEditors.filter((editor) => editor.document === document));
    }),
    vscode.workspace.onDidDeleteFiles((event) => {
      for (const uri of event.files) {
        afterTyping.cancel(uri.toString());
        templateNames.forget(uri);
        stimulusMembers.forget(uri);
        forgetDocument(uri);
        diagnostics.delete(uri);
      }
    }),
    vscode.workspace.onDidRenameFiles((event) => {
      for (const { oldUri } of event.files) {
        afterTyping.cancel(oldUri.toString());
        templateNames.forget(oldUri);
        stimulusMembers.forget(oldUri);
        forgetDocument(oldUri);
        diagnostics.delete(oldUri);
      }
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      afterTyping.cancel(document.uri.toString());
      templateNames.forget(document.uri);
      stimulusMembers.forget(document.uri);
      forgetDocument(document.uri);
      diagnostics.delete(document.uri);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders((event) => {
      for (const folder of event.removed) {
        sessions.removeFolder(folder);
      }
      void (async () => {
        try {
          for (const folder of event.added) {
            if (state.disposed) { return; }
            try {
              await sessions.addFolder(folder);
            } catch (error: unknown) {
              if (!state.disposed) {
                output.appendLine(`Workspace folder update failed: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          }
        } finally {
          if (!state.disposed) {
            refreshAllDiagnostics();
          }
        }
      })();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      void sessions.refreshAll().catch((error: unknown) => {
        if (!state.disposed) {
          output.appendLine(`Workspace trust refresh failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (indexingSettings.some((setting) => event.affectsConfiguration(setting))) {
        void (async () => {
          await sessions.refreshAll();
          if (state.disposed) { return; }
          refreshAllDiagnostics();
          semanticTokens.refresh();
          repaint();
        })().catch((error: unknown) => {
          if (!state.disposed) {
            output.appendLine(`Configuration refresh failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        });
      } else if (presentationSettings.some((setting) => event.affectsConfiguration(setting))) {
        refreshAllDiagnostics();
        semanticTokens.refresh();
        repaint();
      }
    }),
    sessions.onDidChange(scheduleFullRefresh),
    sessions.onDidChangeRenderSites(scheduleFullRefresh),
  );
}

export function deactivate(): void {
  clearCache();
}

function hoverContent(
  session: ProjectSession,
  reference: DocumentTemplateReference,
): vscode.MarkdownString {
  const markdown = hoverMarkdown();
  const kind = describeKind(reference);

  const template = session.lookup(reference.templateName);
  if (template === undefined) {
    markdown.appendMarkdown(`$(warning) **Template not found**\n\n`);
    markdown.appendMarkdown(`${inlineCode(reference.templateName)} from ${articleFor(kind)} ${kind}.\n\n`);

    const parsed = parseTemplateName(reference.templateName);
    if (!parsed.ok) {
      markdown.appendMarkdown(`${parsed.problem.message}\n`);
    } else if (parsed.value.namespace !== null) {
      markdown.appendMarkdown(
        `The ${inlineCode(`@${parsed.value.namespace}`)} namespace is not registered in this project.\n`,
      );
    }
    return markdown;
  }

  markdown.appendMarkdown(`$(file-code) **${template.name}**\n\n`);
  markdown.appendMarkdown(`${fileLink(session, template.projectPath)}\n\n`);
  markdown.appendMarkdown(`---\n\nReferenced by ${articleFor(kind)} ${kind}.`);

  if (reference.contextKeys.length > 0) {
    const keys = reference.contextKeys.map((key) => inlineCode(key)).join(', ');
    markdown.appendMarkdown(`\n\n**Passes:** ${keys}`);
    if (reference.contextIsDynamic) {
      markdown.appendMarkdown(', and more that are not statically known');
    }
    markdown.appendMarkdown('.');
  } else if (reference.contextIsDynamic) {
    markdown.appendMarkdown('\n\nPasses variables that are not statically known.');
  }

  const shadowed = session.index.candidatesFor(template.name).filter((entry) => entry.shadowed);
  if (shadowed.length > 0) {
    markdown.appendMarkdown(
      `\n\n**Overrides:** ${shadowed.map((entry) => fileLink(session, entry.projectPath)).join(', ')}.`,
    );
  }

  return markdown;
}
