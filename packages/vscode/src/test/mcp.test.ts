import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as vscode from 'vscode';

import type { WickerApi } from '../extension.js';

const FIXTURE_ROOT = path.resolve(__dirname, '../../fixtures/symfony-app');
const fixtureUri = (...segments: string[]): vscode.Uri => vscode.Uri.file(path.join(FIXTURE_ROOT, ...segments));

suite('Wicker MCP server and explainConnection', () => {
  test('serves latest MCP protocol (tools, structuredContent, resources, templates, prompts, completions, MCP Apps, and on-demand diagnostics)', async () => {
    const ext = vscode.extensions.getExtension<WickerApi>('WilliamSmithE.wicker');
    assert.ok(ext, 'Wicker extension should be loaded');
    const api = ext.isActive ? ext.exports : await ext.activate();
    const { url, token } = await api.mcp.ensureRunning();
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const rpc = async (id: number, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      assert.equal(response.status, 200);
      return await response.json() as Record<string, unknown>;
    };

    // 1. Handshake (2025-11-25) & stateless 2026-07-28 server/discover
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-11-25' });
    const initRes = init['result'] as { protocolVersion: string; instructions: string; capabilities: Record<string, unknown> };
    assert.equal(initRes.protocolVersion, '2025-11-25');
    assert.ok(initRes.instructions.includes('Wicker'));
    assert.ok(initRes.capabilities['resources']);
    assert.ok(initRes.capabilities['prompts']);
    assert.ok(initRes.capabilities['completions']);

    const discover = await rpc(2, 'server/discover', {});
    const discRes = discover['result'] as { resultType: string; supportedVersions: string[] };
    assert.equal(discRes.resultType, 'complete');
    assert.ok(discRes.supportedVersions.includes('2026-07-28'));

    // 2. tools/list exposes all 13 tools + MCP App metadata
    const list = await rpc(3, 'tools/list');
    const listedTools = (list['result'] as { tools: { name: string; outputSchema?: unknown; _meta?: { ui?: { resourceUri: string } } }[] }).tools;
    const names = listedTools.map((t) => t.name);
    for (const expected of [
      'wicker_project_overview', 'wicker_list_routes', 'wicker_search_templates',
      'wicker_inspect_template', 'wicker_inspect_stimulus', 'wicker_list_components',
      'wicker_page_dependencies', 'wicker_inspect_controller', 'wicker_twig_callables',
      'wicker_search_assets', 'wicker_find_references', 'wicker_diagnostics', 'wicker_reindex',
    ]) {
      assert.ok(names.includes(expected), `expected tool ${expected}`);
    }
    const overviewTool = listedTools.find((t) => t.name === 'wicker_project_overview')!;
    assert.equal(overviewTool._meta?.ui?.resourceUri, 'ui://wicker/project-dashboard.html');
    assert.ok(overviewTool.outputSchema);

    // 3. tools/call returns BOTH text content and structuredContent
    const overviewCall = await rpc(4, 'tools/call', { name: 'wicker_project_overview', arguments: {} });
    const overviewResult = overviewCall['result'] as {
      structuredContent: { projectCount: number; projects: { templates: { files: number } }[] };
      content: { text: string }[];
    };
    assert.ok(overviewResult.structuredContent.projectCount >= 1);
    assert.ok(overviewResult.structuredContent.projects[0]!.templates.files > 0);
    assert.deepEqual(JSON.parse(overviewResult.content[0]!.text), overviewResult.structuredContent);

    // 4. wicker_search_assets resolves importmap entries and flags missing relative JS imports as unresolved
    const assetsCall = await rpc(5, 'tools/call', {
      name: 'wicker_search_assets',
      arguments: { specifier: 'app' },
    });
    const assetsData = (assetsCall['result'] as {
      structuredContent: {
        importMapEntries: { specifier: string }[];
        resolution?: { resolved: boolean; kind: string; projectPath?: string };
      };
    }).structuredContent;
    assert.ok(assetsData.importMapEntries.some((e) => e.specifier === 'app'));
    assert.equal(assetsData.resolution?.resolved, true);
    assert.equal(assetsData.resolution?.kind, 'importmap-entrypoint');

    const brokenRelCall = await rpc(51, 'tools/call', {
      name: 'wicker_search_assets',
      arguments: { specifier: './does-not-exist.js', fromFile: 'assets/app.js' },
    });
    const brokenRel = (brokenRelCall['result'] as {
      structuredContent: { resolution?: { resolved: boolean; reason?: string } };
    }).structuredContent;
    assert.equal(brokenRel.resolution?.resolved, false);
    assert.match(brokenRel.resolution?.reason ?? '', /not a mapped asset/);

    // 5. wicker_find_references locates Twig blocks and template callers
    const blockRefsCall = await rpc(6, 'tools/call', {
      name: 'wicker_find_references',
      arguments: { kind: 'block', name: 'body' },
    });
    const blockRefs = (blockRefsCall['result'] as {
      structuredContent: { count: number; references: { projectPath: string }[] };
    }).structuredContent;
    assert.ok(blockRefs.count >= 2);
    assert.ok(blockRefs.references.some((r) => r.projectPath === 'templates/task/index.html.twig'));

    const tplRefsCall = await rpc(7, 'tools/call', {
      name: 'wicker_find_references',
      arguments: { kind: 'template', name: 'base.html.twig' },
    });
    const tplRefs = (tplRefsCall['result'] as {
      structuredContent: { references: { role: string; projectPath: string }[] };
    }).structuredContent;
    assert.ok(tplRefs.references.some((r) => r.role === 'twig-extends' && r.projectPath === 'templates/task/index.html.twig'));

    // 6. wicker_diagnostics on-demand `files[]` checks a closed template without opening it or polluting Problems
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    const targetUri = fixtureUri('templates/task/index.html.twig');
    const wasOpen = vscode.workspace.textDocuments.some((d) => !d.isClosed && d.uri.fsPath.toLowerCase() === targetUri.fsPath.toLowerCase());
    const diagCall = await rpc(8, 'tools/call', {
      name: 'wicker_diagnostics',
      arguments: { files: ['templates/task/index.html.twig'] },
    });
    const diagData = (diagCall['result'] as {
      structuredContent: { mode: string; checkedFiles: string[]; diagnostics: { message: string }[] };
    }).structuredContent;
    assert.equal(diagData.mode, 'on-demand');
    assert.deepEqual(diagData.checkedFiles, ['templates/task/index.html.twig']);
    assert.ok(diagData.diagnostics.some((d) => d.message.includes('task/_gone.html.twig')));
    if (!wasOpen) {
      assert.equal(
        vscode.languages.getDiagnostics(targetUri).filter((d) => d.source === 'wicker').length,
        0,
        'on-demand diagnostics on a closed file must not pollute the live VS Code Problems panel',
      );
    }

    // 7. Resources, dynamic resource templates, and MCP App HTML resource
    const resList = await rpc(9, 'resources/list');
    const uris = ((resList['result'] as { resources: { uri: string }[] }).resources).map((r) => r.uri);
    assert.ok(uris.includes('wicker://projects'));
    assert.ok(uris.includes('ui://wicker/project-dashboard.html'));

    const tplRes = await rpc(10, 'resources/read', { uri: 'wicker://template/task/index.html.twig' });
    const tplBody = JSON.parse(((tplRes['result'] as { contents: { text: string }[] }).contents)[0]!.text) as {
      name: string;
      blocks: string[];
    };
    assert.equal(tplBody.name, 'task/index.html.twig');
    assert.ok(tplBody.blocks.includes('body'));

    const appRes = await rpc(11, 'resources/read', { uri: 'ui://wicker/project-dashboard.html' });
    const appContent = ((appRes['result'] as { contents: { mimeType: string; text: string }[] }).contents)[0]!;
    assert.equal(appContent.mimeType, 'text/html;profile=mcp-app');
    assert.ok(appContent.text.includes('ui/initialize'));

    // 8. Prompts & live completion/complete
    const promptGet = await rpc(12, 'prompts/get', { name: 'trace-page', arguments: { template: 'task/index.html.twig' } });
    const promptText = ((promptGet['result'] as { messages: { content: { text: string } }[] }).messages)[0]!.content.text;
    assert.ok(promptText.includes('task/index.html.twig'));

    const comp = await rpc(13, 'completion/complete', {
      ref: { type: 'ref/resource', uri: 'wicker://template/{name}' },
      argument: { name: 'name', value: 'task/' },
    });
    const compValues = (comp['result'] as { completion: { values: string[] } }).completion.values;
    assert.ok(compValues.includes('task/index.html.twig'));
  });

  test('explains the Symfony/Twig connection at the active cursor and ignores non-Wicker symbols', async () => {
    const taskDoc = await vscode.workspace.openTextDocument(fixtureUri('templates/task/index.html.twig'));
    const editor = await vscode.window.showTextDocument(taskDoc, { preview: false });
    const baseOffset = taskDoc.getText().indexOf('base.html.twig') + 2;
    const basePos = taskDoc.positionAt(baseOffset);
    editor.selection = new vscode.Selection(basePos, basePos);
    const explanation = await vscode.commands.executeCommand<string>('wicker.explainConnection');
    assert.ok(explanation && explanation.includes('templates/base.html.twig'), `expected base.html.twig explanation, got ${explanation}`);
    assert.ok(!explanation.includes('\\_'), 'cleanMarkdown should not leak escaped underscores');

    // On a plain JS token unrelated to Wicker, explainConnection stays quiet (does not dump TS hover).
    const jsDoc = await vscode.workspace.openTextDocument(fixtureUri('assets/app.js'));
    const jsEditor = await vscode.window.showTextDocument(jsDoc, { preview: false });
    jsEditor.selection = new vscode.Selection(new vscode.Position(0, 2), new vscode.Position(0, 2));
    const none = await vscode.commands.executeCommand<string | undefined>('wicker.explainConnection');
    assert.equal(none, undefined);
    await vscode.commands.executeCommand('workbench.action.closePanel');
  });
});
