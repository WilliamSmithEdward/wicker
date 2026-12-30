import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

import type { WickerApi } from '../extension.js';

suite('Wicker MCP server', () => {
  test('serves live Symfony project overview, template inspection, and diagnostics over MCP HTTP', async () => {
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

    const list = await rpc(1, 'tools/list');
    const tools = ((list['result'] as { tools: { name: string }[] }).tools).map((t) => t.name);
    assert.ok(tools.includes('wicker_project_overview'));
    assert.ok(tools.includes('wicker_list_routes'));
    assert.ok(tools.includes('wicker_inspect_template'));
    assert.ok(tools.includes('wicker_inspect_stimulus'));
    assert.ok(tools.includes('wicker_page_dependencies'));
    assert.ok(tools.includes('wicker_diagnostics'));

    const overviewRes = await rpc(2, 'tools/call', { name: 'wicker_project_overview', arguments: {} });
    const overview = JSON.parse((overviewRes['result'] as { content: { text: string }[] }).content[0]!.text) as {
      projectCount: number;
      projects: { templates: { files: number } }[];
    };
    assert.ok(overview.projectCount >= 1);
    assert.ok(overview.projects[0]!.templates.files > 0);

    const inspectRes = await rpc(3, 'tools/call', {
      name: 'wicker_inspect_template',
      arguments: { template: 'task/index.html.twig' },
    });
    const inspected = JSON.parse((inspectRes['result'] as { content: { text: string }[] }).content[0]!.text) as {
      name: string;
      projectPath: string;
      blocks: string[];
    };
    assert.equal(inspected.name, 'task/index.html.twig');
    assert.equal(inspected.projectPath, 'templates/task/index.html.twig');
    assert.ok(inspected.blocks.includes('body'));
  });
});
