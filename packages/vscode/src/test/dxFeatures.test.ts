import * as assert from 'node:assert/strict';

import * as vscode from 'vscode';

import type { WickerApi } from '../extension.js';
import { completionItems, definitionsAt, fixture, replace, until } from './support.js';

const JS = 'assets/controllers/dx_test_controller.js';
const BASE_JS = 'assets/controllers/dx_custom_base_controller.js';
const PHP = 'src/Controller/DxTestController.php';
const PAGE = 'templates/dx_test_page.html.twig';
const LAYOUT = 'templates/dx_test_layout.html.twig';
const CHILD = 'templates/dx_test_child.html.twig';
const MACROS = 'templates/dx_test_macros.html.twig';
const MACRO_CONSUMER = 'templates/dx_test_macro_consumer.html.twig';
const COMP_BADGE = 'templates/components/DxBadge.html.twig';
const COMP_CARD = 'templates/components/DxCard.html.twig';
const CREATED_COMP = 'templates/components/DxCreatedBanner.html.twig';

const ROUTES = {
  dx_item_show: {
    path: '/dx/items/{id}/{slug}',
    method: 'GET',
    defaults: { _controller: 'App\\Controller\\DxTestController::show' },
  },
};

const CONSOLE = `const fs = require('node:fs');
const args = process.argv;
const root = process.cwd();
if (args.includes('debug:twig-component')) {
  let rows = '| Name | Class | Template | Type |\\n';
  if (fs.existsSync('${COMP_BADGE}')) rows += '| DxBadge | | components/DxBadge.html.twig | Anon |\\n';
  if (fs.existsSync('${COMP_CARD}')) rows += '| DxCard | | components/DxCard.html.twig | Anon |\\n';
  process.stdout.write(rows);
} else if (args.includes('debug:router')) {
  process.stdout.write(JSON.stringify(${JSON.stringify(ROUTES)}));
} else if (args.includes('asset_mapper')) {
  process.stdout.write(JSON.stringify({ paths: { 'assets/': '' }, excluded_patterns: ['*.d.ts'], exclude_dotfiles: true, public_prefix: '/assets/' }));
} else if (args.includes('debug:config')) {
  process.stdout.write(JSON.stringify({ stimulus: { controller_paths: [root + '/assets/controllers'], controllers_json: root + '/assets/controllers.json' } }));
} else if (args.includes('debug:container')) {
  process.stdout.write(JSON.stringify({ 'kernel.project_dir': root }));
} else {
  process.stdout.write(JSON.stringify({
    loader_paths: { '(None)': ['templates'] },
    functions: { path: [], url: [], component: [], stimulus_controller: [], stimulus_target: [], stimulus_action: [] },
    filters: {},
  }));
}`;

const INITIAL_JS = `import { Controller } from '@hotwired/stimulus';
export default class extends Controller {
  static targets = ['output'];
  static values = { statusUrl: String };
  static classes = ['loading'];
  static outlets = ['modal'];

  outputTargetConnected(el) { return el; }
  statusUrlValueChanged() {}
  modalOutletConnected() {}

  refresh() {
    if (this.hasOutputTarget && this.hasStatusUrlValue && this.hasLoadingClass && this.hasModalOutlet) {
      this.outputTarget.classList.add(this.loadingClass);
      this.modalOutlet.open();
      return [this.outputTargets, this.statusUrlValue];
    }
  }
}
`;

const INITIAL_CUSTOM_BASE_JS = `import BaseController from './base.js';
export default class extends BaseController {
  static targets = ['inherited'];
  run() { return this.inheritedTarget; }
}
`;

const INITIAL_PHP = `<?php
namespace App\\Controller;

class DxTestController {
    public function show(): mixed {
        $a = $this->redirectToRoute('dx_item_show');
        $b = $this->generateUrl('dx_item_show', ['id' => 1]);
        return [$a, $b];
    }
}
`;

const INITIAL_BADGE = `{% props label, tone = 'info' %}
<span class="badge-{{ tone }}">{{ label }}</span>
`;

const INITIAL_CARD = `{% props title %}
<section>
  <h2>{{ title }}</h2>
  {% block header %}{% endblock %}
  {% block body %}{% endblock %}
</section>
`;

const INITIAL_LAYOUT = `<!doctype html>
<html>
  <body>
    {% if block('hero') is defined %}{{ block('hero') }}{% endif %}
    {% block hero %}Default{% endblock hero %}
  </body>
</html>
`;

const INITIAL_CHILD = `{% extends 'dx_test_layout.html.twig' %}
{% block hero %}Custom{% endblock hero %}
`;

const INITIAL_MACROS = `{% macro field(name, value = "", required = false) %}
  <input name="{{ name }}" value="{{ value }}">
{% endmacro %}
{% macro badge(text) %}
  <span>{{ text }}</span>
{% endmacro %}
`;

const INITIAL_MACRO_CONSUMER = `{% import 'dx_test_macros.html.twig' as forms %}
{% from 'dx_test_macros.html.twig' import badge as pill %}
{% import _self as selfMacros %}
{% macro localTag(label) %}<b>{{ label }}</b>{% endmacro %}
{{ forms.field('email', 'a@b.c') }}
{{ pill('New') }}
{{ selfMacros.localTag('Hi') }}
`;

const INITIAL_PAGE = `<div data-controller="dx-test" data-dx-test-status-url-value="/api" data-dx-test-loading-class="spin">
  <output data-dx-test-target="output"></output>
  {{ stimulus_controller('dx-test', { statusUrl: '/v2' }, { loading: 'busy' }) }}
  <twig:DxCard title="Hello">
    <twig:block name="header">Top</twig:block>
  </twig:DxCard>
</div>
`;

const uri = fixture;

async function codeActionsFor(document: vscode.TextDocument, range: vscode.Range): Promise<vscode.CodeAction[]> {
  const actions = await vscode.commands.executeCommand<(vscode.CodeAction | vscode.Command)[]>(
    'vscode.executeCodeActionProvider', document.uri, range, vscode.CodeActionKind.QuickFix.value,
  );
  return (actions ?? []).filter((entry): entry is vscode.CodeAction => 'title' in entry && !('arguments' in entry && !('edit' in entry)));
}

function posOf(document: vscode.TextDocument, needle: string, context = needle): vscode.Position {
  const outer = document.getText().indexOf(context);
  assert.ok(outer >= 0, `expected "${context}" in ${document.uri.fsPath}`);
  const inner = context.indexOf(needle);
  assert.ok(inner >= 0, `expected "${needle}" inside "${context}"`);
  return document.positionAt(outer + inner + 1);
}

suite('DX features: Stimulus colors, component diagnostics, outline, macros, route fixes, and safe rename', () => {
  const settings = vscode.workspace.getConfiguration('wicker');
  let api: WickerApi;
  let previousCommand: string[] | undefined;
  let previousConsole: boolean | undefined;

  let js: vscode.TextDocument;
  let baseJs: vscode.TextDocument;
  let php: vscode.TextDocument;
  let page: vscode.TextDocument;
  let layout: vscode.TextDocument;
  let child: vscode.TextDocument;
  let macros: vscode.TextDocument;
  let macroConsumer: vscode.TextDocument;
  let badge: vscode.TextDocument;
  let card: vscode.TextDocument;

  const createdFiles = [
    JS, BASE_JS, PHP, PAGE, LAYOUT, CHILD, MACROS, MACRO_CONSUMER, COMP_BADGE, COMP_CARD,
  ];

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<WickerApi>('WilliamSmithE.wicker')!;
    api = await ext.activate();
    previousCommand = settings.inspect<string[]>('console.command')?.workspaceValue;
    previousConsole = settings.inspect<boolean>('console.enabled')?.workspaceValue;

    const files: readonly [string, string][] = [
      [JS, INITIAL_JS],
      [BASE_JS, INITIAL_CUSTOM_BASE_JS],
      [PHP, INITIAL_PHP],
      [PAGE, INITIAL_PAGE],
      [LAYOUT, INITIAL_LAYOUT],
      [CHILD, INITIAL_CHILD],
      [MACROS, INITIAL_MACROS],
      [MACRO_CONSUMER, INITIAL_MACRO_CONSUMER],
      [COMP_BADGE, INITIAL_BADGE],
      [COMP_CARD, INITIAL_CARD],
    ];
    for (const [file, content] of files) {
      await vscode.workspace.fs.writeFile(uri(file), Buffer.from(content));
    }

    await settings.update('console.command', [process.env['npm_node_execpath'] ?? 'node', '-e', CONSOLE, '--'], vscode.ConfigurationTarget.Workspace);
    await settings.update('console.enabled', true, vscode.ConfigurationTarget.Workspace);
    await vscode.commands.executeCommand('wicker.reindex');

    js = await vscode.workspace.openTextDocument(uri(JS));
    baseJs = await vscode.workspace.openTextDocument(uri(BASE_JS));
    php = await vscode.workspace.openTextDocument(uri(PHP));
    page = await vscode.workspace.openTextDocument(uri(PAGE));
    layout = await vscode.workspace.openTextDocument(uri(LAYOUT));
    child = await vscode.workspace.openTextDocument(uri(CHILD));
    macros = await vscode.workspace.openTextDocument(uri(MACROS));
    macroConsumer = await vscode.workspace.openTextDocument(uri(MACRO_CONSUMER));
    badge = await vscode.workspace.openTextDocument(uri(COMP_BADGE));
    card = await vscode.workspace.openTextDocument(uri(COMP_CARD));
  });

  teardown(async () => {
    const restores: readonly [vscode.TextDocument, string][] = [
      [js, INITIAL_JS],
      [baseJs, INITIAL_CUSTOM_BASE_JS],
      [php, INITIAL_PHP],
      [page, INITIAL_PAGE],
      [layout, INITIAL_LAYOUT],
      [child, INITIAL_CHILD],
      [macros, INITIAL_MACROS],
      [macroConsumer, INITIAL_MACRO_CONSUMER],
      [badge, INITIAL_BADGE],
      [card, INITIAL_CARD],
    ];
    for (const [doc, text] of restores) {
      if (doc.getText() !== text) {
        await replace(doc, text);
      }
    }
    try { await vscode.workspace.fs.delete(uri(CREATED_COMP)); } catch { /* Already absent. */ }
  });

  suiteTeardown(async () => {
    for (const doc of [js, baseJs, php, page, layout, child, macros, macroConsumer, badge, card]) {
      if (!doc) { continue; }
      await vscode.window.showTextDocument(doc);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
    for (const file of [...createdFiles, CREATED_COMP]) {
      try { await vscode.workspace.fs.delete(uri(file)); } catch { /* Already removed. */ }
    }
    await settings.update('console.command', previousCommand, vscode.ConfigurationTarget.Workspace);
    await settings.update('console.enabled', previousConsole, vscode.ConfigurationTarget.Workspace);
    await vscode.commands.executeCommand('wicker.reindex');
  });

  test('colorizes Stimulus targets, values, classes, and outlets across declarations, this.* accesses, and callbacks', async () => {
    await vscode.window.showTextDocument(js);
    await until(() => api.stimulusMembers.paintedIn(js.uri).target.length > 0, 'Stimulus member decorations should paint');

    const painted = api.stimulusMembers.paintedIn(js.uri);
    const texts = (ranges: readonly vscode.Range[]): string[] => ranges.map((r) => js.getText(r)).sort();

    assert.deepEqual(texts(painted.target), ['hasOutputTarget', 'output', 'outputTarget', 'outputTargetConnected', 'outputTargets']);
    assert.deepEqual(texts(painted.value), ['hasStatusUrlValue', 'statusUrl', 'statusUrlValue', 'statusUrlValueChanged']);
    assert.deepEqual(texts(painted.class), ['hasLoadingClass', 'loading', 'loadingClass']);
    assert.deepEqual(texts(painted.outlet), ['hasModalOutlet', 'modal', 'modalOutlet', 'modalOutletConnected']);

    const previousEnable = settings.inspect<boolean>('enable')?.workspaceValue;
    try {
      await settings.update('enable', false, vscode.ConfigurationTarget.Workspace);
      await until(() => api.stimulusMembers.paintedIn(js.uri).target.length === 0, 'disabling wicker.enable should clear Stimulus decorations');
    } finally {
      await settings.update('enable', previousEnable, vscode.ConfigurationTarget.Workspace);
      await until(() => api.stimulusMembers.paintedIn(js.uri).target.length > 0, 're-enabling wicker.enable should restore Stimulus decorations');
    }
  });

  test('reports missing required props, unknown components, and unknown slots with working Quick Fixes', async () => {
    await replace(page, [
      '<twig:DxBadge />',
      '<twig:DxBadge {{ attributes }} />',
      "{{ component('DxBadge') }}",
      '<twig:DxCreatedBanner title="Hi" />',
      '<twig:DxCard title="Ok"><twig:block name="missingSlot">Oops</twig:block></twig:DxCard>',
    ].join('\n'));

    const diags = (): vscode.Diagnostic[] => vscode.languages.getDiagnostics(page.uri).filter((d) => d.source === 'wicker');
    await until(
      () => diags().some((d) => d.code === 'missing-required-prop') &&
        diags().some((d) => d.code === 'unknown-component') &&
        diags().some((d) => d.code === 'unknown-component-slot'),
      'component diagnostics should appear',
    );

    // Dynamic spread `<twig:DxBadge {{ attributes }} />` must NOT trigger missing-required-prop.
    const missingPropDiags = diags().filter((d) => d.code === 'missing-required-prop');
    assert.equal(missingPropDiags.length, 2, 'only the two static DxBadge calls should report missing required prop');

    // Quick Fix 1: insert missing required prop on HTML `<twig:DxBadge />`.
    const htmlFix = (await codeActionsFor(page, missingPropDiags[0]!.range))
      .find((a) => a.title.includes('Add required prop "label"'));
    assert.ok(htmlFix?.edit, 'expected Quick Fix for HTML missing required prop');
    assert.ok(await vscode.workspace.applyEdit(htmlFix.edit));
    assert.ok(page.getText().includes('<twig:DxBadge label="" />'), `got:\n${page.getText()}`);
    await until(
      () => diags().filter((d) => d.code === 'missing-required-prop').length === 1,
      'fixing the HTML component call should clear its missing-required-prop diagnostic',
    );

    // Quick Fix 2: insert missing required prop on `component('DxBadge')`.
    const callDiag = diags().find((d) => d.code === 'missing-required-prop');
    assert.ok(callDiag, 'component() call should still report missing prop');
    const callFix = (await codeActionsFor(page, callDiag.range))
      .find((a) => a.title.includes('Add required prop "label"'));
    assert.ok(callFix?.edit, 'expected Quick Fix for component() missing required prop');
    assert.ok(await vscode.workspace.applyEdit(callFix.edit));
    assert.ok(page.getText().includes("component('DxBadge', { label: '' })"), `got:\n${page.getText()}`);
    await until(
      () => diags().filter((d) => d.code === 'missing-required-prop').length === 0,
      'fixing the component() call should clear all missing-required-prop diagnostics',
    );

    // Quick Fix 3: append unknown slot block to component template.
    const slotDiag = diags().find((d) => d.code === 'unknown-component-slot');
    assert.ok(slotDiag);
    const slotFix = (await codeActionsFor(page, slotDiag.range))
      .find((a) => a.title.includes('{% block missingSlot %}'));
    assert.ok(slotFix?.edit, 'expected Quick Fix for unknown component slot');
    assert.ok(await vscode.workspace.applyEdit(slotFix.edit));
    assert.ok(card.getText().includes('{% block missingSlot %}{% endblock %}'));

    // Quick Fix 4: scaffold anonymous component template for unknown component.
    const unknownDiag = diags().find((d) => d.code === 'unknown-component');
    assert.ok(unknownDiag);
    const createFix = (await codeActionsFor(page, unknownDiag.range))
      .find((a) => a.title.includes('DxCreatedBanner.html.twig'));
    assert.ok(createFix?.edit, 'expected Quick Fix creating anonymous component template');
    assert.ok(await vscode.workspace.applyEdit(createFix.edit));
    const createdDoc = await vscode.workspace.openTextDocument(uri(CREATED_COMP));
    assert.ok(createdDoc.getText().includes("{% props title = '' %}"));
    await vscode.window.showTextDocument(createdDoc);
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  });

  test('provides hierarchical Twig Outline and Breadcrumbs symbols', async () => {
    await replace(page, [
      '{% props title, tone = "info" %}',
      '{% types { user: "App\\\\Entity\\\\User" } %}',
      '{% macro chip(text) %}<span>{{ text }}</span>{% endmacro %}',
      '{% block main %}',
      '  {% set count = 1 %}',
      '  <twig:DxCard title="{{ title }}">',
      '    <twig:block name="header">Hi</twig:block>',
      '  </twig:DxCard>',
      '{% endblock %}',
    ].join('\n'));

    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      'vscode.executeDocumentSymbolProvider', page.uri,
    );
    assert.ok(symbols && symbols.length === 4, `expected 4 root symbols, got ${symbols?.map((s) => s.name).join(', ')}`);
    assert.deepEqual(symbols.map((s) => s.name), ['props', 'types', 'chip', 'main']);
    assert.deepEqual(symbols[0]!.children.map((c) => c.name), ['title', 'tone']);
    assert.deepEqual(symbols[1]!.children.map((c) => c.name), ['user']);
    assert.deepEqual(symbols[3]!.children.map((c) => c.name), ['count', '<twig:DxCard>']);
    assert.deepEqual(symbols[3]!.children[1]!.children.map((c) => c.name), ['header']);
  });

  test('supports Twig macro completion, Go to Definition, Hover, and Find All References including _self', async () => {
    // 1. Go to Definition on qualified call, aliased direct call, and _self call.
    const qualDefs = (await definitionsAt(macroConsumer, posOf(macroConsumer, 'field', 'forms.field')))
      .filter((d): d is vscode.LocationLink => 'targetUri' in d);
    assert.equal(qualDefs.length, 1);
    assert.ok(qualDefs[0]!.targetUri.fsPath.endsWith('dx_test_macros.html.twig'));
    assert.equal(macros.getText(qualDefs[0]!.targetSelectionRange), 'field');

    const directDefs = (await definitionsAt(macroConsumer, posOf(macroConsumer, 'pill', "pill('New')")))
      .filter((d): d is vscode.LocationLink => 'targetUri' in d);
    assert.equal(directDefs.length, 1);
    assert.equal(macros.getText(directDefs[0]!.targetSelectionRange), 'badge');

    const selfDefs = (await definitionsAt(macroConsumer, posOf(macroConsumer, 'localTag', 'selfMacros.localTag')))
      .filter((d): d is vscode.LocationLink => 'targetUri' in d);
    assert.equal(selfDefs.length, 1);
    assert.equal(macroConsumer.getText(selfDefs[0]!.targetSelectionRange), 'localTag');

    // 2. Hover shows macro signature and source.
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
      'vscode.executeHoverProvider', macroConsumer.uri, posOf(macroConsumer, 'field', 'forms.field'),
    );
    const hoverText = hovers.flatMap((h) => h.contents.map((c) => typeof c === 'string' ? c : c.value)).join('\n');
    assert.ok(hoverText.includes('field(name, value = "", required = false)'), `got hover:\n${hoverText}`);

    // 3. Find All References from macro definition includes import + calls.
    const refs = await vscode.commands.executeCommand<vscode.Location[]>(
      'vscode.executeReferenceProvider', macros.uri, posOf(macros, 'badge', 'macro badge'),
    );
    assert.ok(refs.some((loc) => loc.uri.fsPath.endsWith('dx_test_macro_consumer.html.twig') && macroConsumer.getText(loc.range) === 'pill'));
    assert.ok(refs.some((loc) => loc.uri.fsPath.endsWith('dx_test_macro_consumer.html.twig') && macroConsumer.getText(loc.range) === 'badge'));

    // 4. Completion on `forms.` offers macros from dx_test_macros.html.twig.
    await replace(macroConsumer, `${INITIAL_MACRO_CONSUMER}{{ forms. }}\n`);
    const dotPos = macroConsumer.positionAt(macroConsumer.getText().indexOf('forms. ') + 'forms.'.length);
    const items = await completionItems(macroConsumer, dotPos);
    assert.ok(items.some((item) => item.label === 'field' && (item.detail?.includes('Twig macro') ?? false)));
    assert.ok(items.some((item) => item.label === 'badge' && (item.detail?.includes('Twig macro') ?? false)));
  });

  test('offers Quick Fixes for missing route parameters in Twig and PHP', async () => {
    await replace(page, "{{ path('dx_item_show') }}\n{{ url('dx_item_show', { id: 42 }) }}\n");
    await until(
      () => vscode.languages.getDiagnostics(page.uri).filter((d) => d.code === 'missing-route-parameter').length === 2,
      'Twig missing-route-parameter diagnostics should appear',
    );
    const twigDiags = vscode.languages.getDiagnostics(page.uri).filter((d) => d.code === 'missing-route-parameter');

    const fixNoArgs = (await codeActionsFor(page, twigDiags[0]!.range)).find((a) => a.title.includes('Add missing parameters'));
    assert.ok(fixNoArgs?.edit);
    assert.ok(await vscode.workspace.applyEdit(fixNoArgs.edit));
    assert.ok(page.getText().includes("path('dx_item_show', { id: '', slug: '' })"), `got:\n${page.getText()}`);
    await until(
      () => vscode.languages.getDiagnostics(page.uri).filter((d) => d.code === 'missing-route-parameter').length === 1,
      'fixing the first Twig route call should leave only the second diagnostic',
    );

    const remainingTwigDiag = vscode.languages.getDiagnostics(page.uri).find((d) => d.code === 'missing-route-parameter');
    assert.ok(remainingTwigDiag);
    const fixExisting = (await codeActionsFor(page, remainingTwigDiag.range)).find((a) => a.title.includes('Add missing parameter "slug"'));
    assert.ok(fixExisting?.edit);
    assert.ok(await vscode.workspace.applyEdit(fixExisting.edit));
    assert.ok(page.getText().includes("url('dx_item_show', { id: 42, slug: '' })"), `got:\n${page.getText()}`);
    await until(
      () => vscode.languages.getDiagnostics(page.uri).filter((d) => d.code === 'missing-route-parameter').length === 0,
      'fixing both Twig route calls should clear missing-route-parameter diagnostics',
    );

    // PHP route parameter Quick Fixes.
    await until(
      () => vscode.languages.getDiagnostics(php.uri).filter((d) => d.code === 'missing-route-parameter').length === 2,
      'PHP missing-route-parameter diagnostics should appear',
    );
    const phpDiags = vscode.languages.getDiagnostics(php.uri).filter((d) => d.code === 'missing-route-parameter');
    const phpFix1 = (await codeActionsFor(php, phpDiags[0]!.range)).find((a) => a.title.includes('Add missing parameters'));
    assert.ok(phpFix1?.edit);
    assert.ok(await vscode.workspace.applyEdit(phpFix1.edit));
    assert.ok(php.getText().includes("redirectToRoute('dx_item_show', ['id' => '', 'slug' => ''])"), `got:\n${php.getText()}`);
    await until(
      () => vscode.languages.getDiagnostics(php.uri).filter((d) => d.code === 'missing-route-parameter').length === 1,
      'fixing the first PHP route call should leave only the second diagnostic',
    );

    const phpDiag2 = vscode.languages.getDiagnostics(php.uri).find((d) => d.code === 'missing-route-parameter');
    assert.ok(phpDiag2);
    const phpFix2 = (await codeActionsFor(php, phpDiag2.range)).find((a) => a.title.includes('Add missing parameter "slug"'));
    assert.ok(phpFix2?.edit);
    assert.ok(await vscode.workspace.applyEdit(phpFix2.edit));
    assert.ok(php.getText().includes("generateUrl('dx_item_show', ['id' => 1, 'slug' => ''])"), `got:\n${php.getText()}`);
    await until(
      () => vscode.languages.getDiagnostics(php.uri).filter((d) => d.code === 'missing-route-parameter').length === 0,
      'fixing both PHP route calls should clear missing-route-parameter diagnostics',
    );
  });

  test('performs safe cross-file F2 Rename for Twig blocks, component slots, and Stimulus members', async () => {
    // 1. Twig block rename updates layout, endblock name, block() call, and child override.
    const blockEdit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
      'vscode.executeDocumentRenameProvider', layout.uri, posOf(layout, 'hero', 'block hero'), 'banner',
    );
    assert.ok(blockEdit, 'expected WorkspaceEdit for Twig block rename');
    assert.ok(await vscode.workspace.applyEdit(blockEdit));
    assert.ok(layout.getText().includes("block('banner')"));
    assert.ok(layout.getText().includes('{% block banner %}Default{% endblock banner %}'));
    assert.ok(child.getText().includes('{% block banner %}Custom{% endblock banner %}'));

    // 2. Component slot rename updates both component template block and <twig:block name="..."> caller.
    const slotEdit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
      'vscode.executeDocumentRenameProvider', page.uri, posOf(page, 'header', 'name="header"'), 'heading',
    );
    assert.ok(slotEdit, 'expected WorkspaceEdit for component slot rename');
    assert.ok(await vscode.workspace.applyEdit(slotEdit));
    assert.ok(page.getText().includes('<twig:block name="heading">'));
    assert.ok(card.getText().includes('{% block heading %}{% endblock %}'));

    // 3. Stimulus target rename from `this.outputTarget` updates JS static/properties/callback AND Twig template.
    const targetEdit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
      'vscode.executeDocumentRenameProvider', js.uri, posOf(js, 'outputTarget', 'this.outputTarget.'), 'result',
    );
    assert.ok(targetEdit, 'expected WorkspaceEdit for Stimulus target rename');
    assert.ok(await vscode.workspace.applyEdit(targetEdit));
    assert.ok(js.getText().includes("static targets = ['result']"));
    assert.ok(js.getText().includes('resultTargetConnected(el)'));
    assert.ok(js.getText().includes('this.hasResultTarget'));
    assert.ok(js.getText().includes('this.resultTarget.classList'));
    assert.ok(js.getText().includes('this.resultTargets'));
    assert.ok(page.getText().includes('data-dx-test-target="result"'));

    // 4. Stimulus camelCase value rename updates JS AND both kebab-case HTML and camelCase Twig helper.
    const valueEdit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
      'vscode.executeDocumentRenameProvider', js.uri, posOf(js, 'statusUrl', 'statusUrl: String'), 'endpointUrl',
    );
    assert.ok(valueEdit, 'expected WorkspaceEdit for Stimulus value rename');
    assert.ok(await vscode.workspace.applyEdit(valueEdit));
    assert.ok(js.getText().includes('static values = { endpointUrl: String }'));
    assert.ok(js.getText().includes('endpointUrlValueChanged()'));
    assert.ok(js.getText().includes('this.hasEndpointUrlValue'));
    assert.ok(js.getText().includes('this.endpointUrlValue'));
    assert.ok(page.getText().includes('data-dx-test-endpoint-url-value="/api"'));
    assert.ok(page.getText().includes("stimulus_controller('dx-test', { endpointUrl: '/v2' }"));

    // 5. Refuses unsafe rename on custom Stimulus base class and dynamic Twig extends.
    await assert.rejects(
      async () => vscode.commands.executeCommand(
        'vscode.executeDocumentRenameProvider', baseJs.uri, posOf(baseJs, 'inherited', "'inherited'"), 'renamed',
      ),
      /custom base class/i,
    );

    await replace(child, '{% extends dynamicLayout %}\n{% block hero %}x{% endblock %}\n');
    await assert.rejects(
      async () => vscode.commands.executeCommand(
        'vscode.executeDocumentRenameProvider', child.uri, posOf(child, 'hero', 'block hero'), 'banner',
      ),
      /dynamic or incomplete/i,
    );
  });

  test('provides Stimulus/Twig document highlights, endblock/block() navigation, and resolved macro semantic tokens', async () => {
    // 1. Stimulus JS document highlights link static declaration, this.* accesses, and callbacks.
    const jsHighlights = await vscode.commands.executeCommand<vscode.DocumentHighlight[]>(
      'vscode.executeDocumentHighlights', js.uri, posOf(js, 'outputTarget', 'this.outputTarget.'),
    );
    const jsHighlightTexts = (jsHighlights ?? []).map((h) => js.getText(h.range)).sort();
    assert.deepEqual(jsHighlightTexts, ['hasOutputTarget', 'output', 'outputTarget', 'outputTargetConnected', 'outputTargets']);

    // 2. Twig block document highlights and symmetric navigation/hover on {% endblock name %} and block('name').
    const blockHighlights = await vscode.commands.executeCommand<vscode.DocumentHighlight[]>(
      'vscode.executeDocumentHighlights', layout.uri, posOf(layout, 'hero', 'endblock hero'),
    );
    assert.equal(blockHighlights?.length, 4, 'expected {% block hero %}, {% endblock hero %}, and both block(\'hero\') calls highlighted');

    const endblockDefs = (await definitionsAt(child, posOf(child, 'hero', 'endblock hero')))
      .filter((d): d is vscode.LocationLink => 'targetUri' in d);
    assert.equal(endblockDefs.length, 1);
    assert.ok(endblockDefs[0]!.targetUri.fsPath.endsWith('dx_test_layout.html.twig'));

    const callDefs = (await definitionsAt(layout, posOf(layout, 'hero', "block('hero')")))
      .filter((d): d is vscode.LocationLink => 'targetUri' in d);
    assert.equal(callDefs.length, 1);
    assert.equal(layout.getText(callDefs[0]!.targetSelectionRange), 'hero');

    const callHovers = await vscode.commands.executeCommand<vscode.Hover[]>(
      'vscode.executeHoverProvider', layout.uri, posOf(layout, 'hero', "block('hero')"),
    );
    const callHoverText = callHovers.flatMap((h) => h.contents.map((c) => typeof c === 'string' ? c : c.value)).join('\n');
    assert.ok(callHoverText.includes('Twig block call'), `expected Twig block call hover, got:\n${callHoverText}`);

    // 3. Twig macro document highlights link {% from %} import, alias, and calls.
    const macroHighlights = await vscode.commands.executeCommand<vscode.DocumentHighlight[]>(
      'vscode.executeDocumentHighlights', macroConsumer.uri, posOf(macroConsumer, 'pill', "pill('New')"),
    );
    const macroTexts = (macroHighlights ?? []).map((h) => macroConsumer.getText(h.range)).sort();
    assert.deepEqual(macroTexts, ['badge', 'pill', 'pill']);

    // 4. Semantic tokens color resolved Twig macro calls/imports and leave unresolved ones plain.
    await replace(macroConsumer, `${INITIAL_MACRO_CONSUMER}{{ forms.missingMacro('x') }}\n`);
    const legend = await vscode.commands.executeCommand<vscode.SemanticTokensLegend>(
      'vscode.provideDocumentSemanticTokensLegend', macroConsumer.uri,
    );
    const tokens = await vscode.commands.executeCommand<vscode.SemanticTokens>(
      'vscode.provideDocumentSemanticTokens', macroConsumer.uri,
    );
    assert.ok(legend && tokens, 'expected semantic tokens for macro consumer template');
    const macroTypeIndex = legend.tokenTypes.indexOf('wickerMacro');
    assert.ok(macroTypeIndex >= 0, 'wickerMacro should be in semantic token legend');

    const coloredMacros: string[] = [];
    let line = 0;
    let char = 0;
    for (let i = 0; i + 4 < tokens.data.length; i += 5) {
      const dLine = tokens.data[i]!;
      const dChar = tokens.data[i + 1]!;
      const length = tokens.data[i + 2]!;
      const type = tokens.data[i + 3]!;
      line += dLine;
      char = dLine === 0 ? char + dChar : dChar;
      if (type === macroTypeIndex) {
        coloredMacros.push(macroConsumer.getText(new vscode.Range(line, char, line, char + length)));
      }
    }
    assert.ok(coloredMacros.includes('field'), `expected resolved forms.field colored, got ${JSON.stringify(coloredMacros)}`);
    assert.ok(coloredMacros.includes('badge'), `expected resolved badge import colored, got ${JSON.stringify(coloredMacros)}`);
    assert.ok(coloredMacros.includes('pill'), `expected resolved pill call colored, got ${JSON.stringify(coloredMacros)}`);
    assert.ok(coloredMacros.includes('localTag'), `expected resolved _self localTag colored, got ${JSON.stringify(coloredMacros)}`);
    assert.ok(!coloredMacros.includes('missingMacro'), 'unresolved macro call must stay plain');
  });
});
