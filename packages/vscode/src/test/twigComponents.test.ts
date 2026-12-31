import * as assert from 'node:assert/strict';

import * as vscode from 'vscode';

import { ProjectTreeProvider } from '../sidebar.js';
import { completionItems, fixture, memorySessions, replace, until } from './support.js';

const PHP = 'src/Twig/Components/Alert.php';
const CONSOLE = `const fs = require('node:fs');
if (!process.argv.includes('debug:twig-component')) {
  process.stdout.write(JSON.stringify({loader_paths: {'(None)': ['templates'], '@Nested': ['nested-app/templates']}, filters: {}, functions: {component: []}}));
} else {
  let name = 'Alert';
  try { name = fs.readFileSync('${PHP}', 'utf8').match(/AsTwigComponent\\('([^']+)'/)?.[1] ?? name; } catch {}
  let rows = '| Name | Class | Template | Type |\\n';
  if (fs.existsSync('${PHP}')) rows += '| ' + name + ' | App\\\\Twig\\\\Components\\\\Alert | components/Alert.html.twig | |\\n';
  if (fs.existsSync('templates/components/Badge.html.twig')) rows += '| Badge | | components/Badge.html.twig | Anon |\\n';
  if (fs.existsSync('templates/components/Added.html.twig')) rows += '| Added | | components/Added.html.twig | Anon |\\n';
  rows += '| Nested | | @Nested/task/_row.html.twig | Anon |\\n';
  process.stdout.write(rows);
}`;

const uri = fixture;
const eventually = (check: () => Promise<boolean>): Promise<void> =>
  until(check, 'Component surfaces should update');
const items = async (document: vscode.TextDocument, position: vscode.Position): Promise<vscode.CompletionItem[]> =>
  (await completionItems(document, position)).filter((item) =>
    item.detail === 'Wicker · Twig component' || (item.detail?.startsWith('Wicker · Component prop') ?? false));

suite('Twig Components', () => {
  let page: vscode.TextDocument;
  let php: vscode.TextDocument;
  let badge: vscode.TextDocument;
  const originals = new Map<vscode.TextDocument, string>();
  const settings = vscode.workspace.getConfiguration('wicker');
  let previousCommand: string[] | undefined;
  let previousConsole: boolean | undefined;
  const node = process.env['npm_node_execpath'] ?? 'node';

  async function command(script: string): Promise<void> {
    await settings.update('console.command', [node, '-e', script, '--'], vscode.ConfigurationTarget.Workspace);
    await vscode.commands.executeCommand('wicker.reindex');
  }
  async function at(marked: string): Promise<vscode.Position> {
    const offset = marked.indexOf('§');
    assert.ok(offset >= 0);
    await replace(page, marked.replace('§', ''));
    return page.positionAt(offset);
  }
  async function definitions(position: vscode.Position): Promise<vscode.LocationLink[]> {
    const links = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>('vscode.executeDefinitionProvider', page.uri, position);
    return links?.filter((item): item is vscode.LocationLink => 'targetUri' in item) ?? [];
  }

  suiteSetup(async () => {
    await vscode.extensions.getExtension('WilliamSmithE.wicker')!.activate();
    previousCommand = settings.inspect<string[]>('console.command')?.workspaceValue;
    previousConsole = settings.inspect<boolean>('console.enabled')?.workspaceValue;
    await settings.update('console.enabled', true, vscode.ConfigurationTarget.Workspace);
    await command(CONSOLE);
    page = await vscode.workspace.openTextDocument(uri('templates/task/index.html.twig'));
    php = await vscode.workspace.openTextDocument(uri(PHP));
    badge = await vscode.workspace.openTextDocument(uri('templates/components/Badge.html.twig'));
    for (const document of [page, php, badge]) { originals.set(document, document.getText()); }
  });
  teardown(async () => { for (const [document, text] of originals) { await replace(document, text); } });
  suiteTeardown(async () => {
    for (const [document, text] of originals) {
      await replace(document, text);
      await vscode.window.showTextDocument(document);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
    await settings.update('console.command', previousCommand, vscode.ConfigurationTarget.Workspace);
    await settings.update('console.enabled', previousConsole, vscode.ConfigurationTarget.Workspace);
    await vscode.commands.executeCommand('wicker.reindex');
  });

  /*
   * A registration pairs a name, a class and a template, and no one file holds
   * all three: the class carries an attribute the template never sees, and an
   * anonymous component has no class at all.
   */
  test('the Components section lists registrations and opens both of their files', async () => {
    const sessions = memorySessions();
    await sessions.initialize();
    const tree = new ProjectTreeProvider(sessions);
    try {
      const root = (await tree.getChildren()).find((node) => node.root.toString() === uri('').toString())!;
      const section = (await tree.getChildren(root)).find((node) => node.kind === 'section' && node.section === 'components');
      assert.ok(section, 'a project with registered components should carry the section');
      const rows = await tree.getChildren(section);
      const labels = await Promise.all(rows.map(async (node) => (await tree.getTreeItem(node)).label));
      assert.ok(labels.includes('<twig:Alert>'), `expected Alert among ${JSON.stringify(labels)}`);

      const alert = rows[labels.indexOf('<twig:Alert>')]!;
      assert.deepEqual(tree.getParent(alert), section);
      const parts = await tree.getChildren(alert);
      assert.deepEqual(parts.map((node) => node.kind === 'componentPart' ? node.part : ''), ['template', 'class']);
      for (const [part, file] of [[parts[0]!, 'templates/components/Alert.html.twig'], [parts[1]!, PHP]] as const) {
        const item = await tree.getTreeItem(part);
        assert.deepEqual(tree.getParent(part), alert);
        await vscode.commands.executeCommand(item.command!.command, ...item.command!.arguments!);
        assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), uri(file).toString());
      }

      // Anonymous components are registered by template alone, so the class
      // row would point at nothing and is left off rather than shown broken.
      const anonymous = rows[labels.indexOf('<twig:Badge>')];
      assert.ok(anonymous);
      assert.equal((await tree.getTreeItem(anonymous)).description, 'Anonymous');
      assert.deepEqual((await tree.getChildren(anonymous)).map((node) => node.kind === 'componentPart' ? node.part : ''), ['template']);
    } finally {
      tree.dispose(); sessions.dispose();
    }
  });

  test('registered component names complete in HTML, closing tags and Twig calls', async () => {
    for (const source of ['<twig:Al§ert />', '</twig:Al§ert>', "{{ component('Al§ert') }}", "{% component 'Al§ert' %}{% endcomponent %}"]) {
      const position = await at(source);
      const result = await items(page, position);
      const item = result.find((entry) => entry.label === 'Alert');
      assert.ok(item);
      const range = item.range instanceof vscode.Range ? item.range : item.range!.replacing;
      assert.equal(page.getText(range), 'Alert');
    }
  });

  test('Go to Definition offers the class and template with correct source selections', async () => {
    const links = await definitions(await at('<twig:Al§ert />'));
    assert.equal(links.length, 2);
    const classLink = links.find((link) => link.targetUri.fsPath.endsWith('Alert.php'))!;
    assert.equal(php.getText(classLink.targetSelectionRange), 'Alert');
    assert.ok(links.some((link) => link.targetUri.fsPath.endsWith('Alert.html.twig')));
  });

  test('props complete, avoid duplicates and retain existing values', async () => {
    let position = await at('<twig:Alert :message="text" §/>');
    let result = await items(page, position);
    assert.deepEqual(result.map((item) => item.label).sort(), ['dismissible', 'tone']);
    assert.equal((result.find((item) => item.label === 'tone')!.insertText as vscode.SnippetString).value, 'tone="$1"');
    position = await at('<twig:Alert to§ne="info" />');
    result = await items(page, position);
    assert.equal(result.find((item) => item.label === 'tone')!.insertText, 'tone');
    const links = await definitions(position);
    assert.equal(links.length, 1);
    assert.equal(php.getText(links[0]!.targetSelectionRange), 'tone');
  });

  test('component and prop hovers explain their source', async () => {
    for (const [marked, heading] of [['<twig:Al§ert />', 'Twig component'], ['<twig:Alert mes§sage="hello" />', 'Component prop']]) {
      const position = await at(marked!);
      const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', page.uri, position);
      const content = hovers?.flatMap((hover) => hover.contents.map((item) => typeof item === 'string' ? item : item.value)).join('\n') ?? '';
      assert.ok(content.includes(`**${heading}**`));
      assert.ok(content.includes(heading === 'Twig component' ? 'components/Alert.html.twig' : 'src/Twig/Components/Alert.php'));
    }
  });

  test('unsaved PHP prop changes and discarded edits are reflected immediately', async () => {
    const position = await at('<twig:Alert §/>');
    await replace(php, originals.get(php)!.replace('$message', '$heading'));
    assert.ok((await items(page, position)).some((item) => item.label === 'heading'));
    assert.ok(!(await items(page, position)).some((item) => item.label === 'message'));
    await vscode.window.showTextDocument(php);
    await vscode.commands.executeCommand('workbench.action.files.revert');
    assert.ok((await items(page, position)).some((item) => item.label === 'message'));
  });

  test('anonymous component props track unsaved Twig edits and navigate to declarations', async () => {
    await replace(badge, "{% props label, size = 'small' %}<b>{{ label }}</b>");
    let position = await at('<twig:Badge §/>');
    assert.deepEqual((await items(page, position)).map((item) => item.label).sort(), ['label', 'size']);
    position = await at('<twig:Badge si§ze="large" />');
    const links = await definitions(position);
    assert.equal(badge.getText(links[0]!.targetSelectionRange), 'size');
    assert.equal((await definitions(await at('<twig:Ba§dge />'))).length, 1);
  });

  test('saved registration edits refresh the component catalogue automatically', async () => {
    const position = await at('<twig:§/>');
    try {
      await replace(php, originals.get(php)!.replace("('Alert')", "('Notice')"));
      assert.ok(await php.save());
      await eventually(async () => (await items(page, position)).some((item) => item.label === 'Notice'));
      assert.ok(!(await items(page, position)).some((item) => item.label === 'Alert'));
    } finally {
      await replace(php, originals.get(php)!); await php.save(); await vscode.commands.executeCommand('wicker.reindex');
    }
  });

  test('creating and deleting an anonymous component updates discovery', async () => {
    const added = uri('templates/components/Added.html.twig');
    const position = await at('<twig:§/>');
    try {
      await vscode.workspace.fs.writeFile(added, Buffer.from('{% props added %}'));
      await eventually(async () => (await items(page, position)).some((item) => item.label === 'Added'));
      await vscode.workspace.fs.delete(added);
      await eventually(async () => !(await items(page, position)).some((item) => item.label === 'Added'));
    } finally {
      try { await vscode.workspace.fs.delete(added); } catch { /* Already removed. */ }
    }
  });

  test('unavailable discovery and disabled extension stay quiet', async () => {
    const position = await at('<twig:Alert §/>');
    const previous = settings.inspect<boolean>('enable')?.workspaceValue;
    try {
      await command("if (process.argv.includes('debug:twig-component')) process.exit(1); " + CONSOLE);
      assert.equal((await items(page, position)).length, 0);
      await command(CONSOLE);
      await settings.update('enable', false, vscode.ConfigurationTarget.Workspace);
      assert.equal((await items(page, position)).length, 0);
      assert.equal((await definitions(position)).length, 0);
    } finally {
      await settings.update('enable', previous, vscode.ConfigurationTarget.Workspace);
      await command(CONSOLE);
    }
  });

  test('nested project component sources cannot contribute to a parent', async () => {
    const nested = await vscode.workspace.openTextDocument(uri('nested-app/templates/task/_row.html.twig'));
    const original = nested.getText();
    try {
      await replace(nested, '{% props privateProp %}');
      assert.equal((await items(page, await at('<twig:Nested §/>'))).length, 0);
      assert.equal((await definitions(await at('<twig:Ne§sted />'))).length, 0);
    } finally {
      await replace(nested, original);
      await vscode.window.showTextDocument(nested);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });

  test('component and partial anchors provide CodeLens, Peek usages, prop/slot references, caller contract tooltips, and sidebar Used by', async () => {
    const alertTpl = await vscode.workspace.openTextDocument(uri('templates/components/Alert.html.twig'));
    const originalAlert = alertTpl.getText();
    const rowTpl = await vscode.workspace.openTextDocument(uri('templates/task/_row.html.twig'));
    try {
      await replace(alertTpl, '<div {{ attributes }}>{% block content %}{{ message }}{% endblock %}</div>');
      await replace(badge, "{% props label, size = 'small' %}<span>{{ label }}</span>");
      await replace(page, [
        "{% extends 'base.html.twig' %}",
        "{% include 'task/_row.html.twig' with { title: 'Demo', compact: true } %}",
        '<twig:Alert tone="warning" message="Watch out"><twig:block name="content">Custom</twig:block></twig:Alert>',
        '<twig:Badge label="New" size="large" />',
      ].join('\n'));

      // 1. Component template & PHP class CodeLens anchors
      const tplLenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', alertTpl.uri);
      const tplTitles = (tplLenses ?? []).map((l) => l.command?.title ?? '');
      assert.ok(tplTitles.includes('<twig:Alert> · Used in 1 template'), `got ${JSON.stringify(tplTitles)}`);
      assert.ok(tplTitles.includes('Class: Alert'), `got ${JSON.stringify(tplTitles)}`);

      const phpLenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', php.uri);
      const phpTitles = (phpLenses ?? []).map((l) => l.command?.title ?? '');
      assert.ok(phpTitles.includes('Template: components/Alert.html.twig'), `got ${JSON.stringify(phpTitles)}`);
      assert.ok(phpTitles.includes('<twig:Alert> · Used in 1 template'), `got ${JSON.stringify(phpTitles)}`);

      // 2. Partial CodeLens anchor + implicit caller contract tooltip
      const rowLenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', rowTpl.uri);
      const incLens = (rowLenses ?? []).find((l) => (l.command?.title ?? '').startsWith('Included in '));
      assert.ok(incLens, `expected partial lens, got ${JSON.stringify((rowLenses ?? []).map((l) => l.command?.title))}`);
      assert.match(incLens.command?.tooltip ?? '', /Callers pass:.*title/);
      assert.match(incLens.command?.tooltip ?? '', /compact/);

      // 3. Anywhere-in-file Find Usages command
      await vscode.window.showTextDocument(alertTpl);
      const foundUsages = await vscode.commands.executeCommand<vscode.Location[]>('wicker.findUsages');
      assert.ok(foundUsages && foundUsages.some((loc) => loc.uri.fsPath.endsWith('index.html.twig')));

      // 4. Per-prop references & declared-prop hover (both PHP class and anonymous {% props %})
      const toneOffset = php.getText().indexOf('tone');
      const phpPropRefs = await vscode.commands.executeCommand<vscode.Location[]>(
        'vscode.executeReferenceProvider', php.uri, php.positionAt(toneOffset + 1),
      );
      assert.ok(
        phpPropRefs?.some((loc) => loc.uri.fsPath.endsWith('index.html.twig') && page.getText(loc.range) === 'tone'),
        'PHP component prop Find References should include Twig <twig:Alert tone="..."> call site',
      );

      const sizeOffset = badge.getText().indexOf('size');
      const anonPropRefs = await vscode.commands.executeCommand<vscode.Location[]>(
        'vscode.executeReferenceProvider', badge.uri, badge.positionAt(sizeOffset + 1),
      );
      assert.ok(
        anonPropRefs?.some((loc) => loc.uri.fsPath.endsWith('index.html.twig') && page.getText(loc.range) === 'size'),
        'Anonymous {% props %} Find References should include Twig <twig:Badge size="..."> call site',
      );
      const propHovers = await vscode.commands.executeCommand<vscode.Hover[]>(
        'vscode.executeHoverProvider', badge.uri, badge.positionAt(sizeOffset + 1),
      );
      const propHoverText = propHovers?.flatMap((h) => h.contents.map((c) => typeof c === 'string' ? c : c.value)).join('\n') ?? '';
      assert.match(propHoverText, /Passed in 1 usage/);
      assert.match(propHoverText, /large/);

      // 5. Component slot (<twig:block name="...">) completion, definition, hover, and block references
      const slotOffset = page.getText().indexOf('name="content"') + 'name="'.length + 2;
      const slotDefs = await definitions(page.positionAt(slotOffset));
      assert.ok(slotDefs.some((d) => d.targetUri.fsPath.endsWith('Alert.html.twig') && alertTpl.getText(d.targetSelectionRange) === 'content'));

      const slotCompletions = await completionItems(page, page.positionAt(slotOffset));
      assert.ok(slotCompletions.some((item) => item.label === 'content' && item.detail === 'Wicker · <twig:Alert> block'));

      const blockDefOffset = alertTpl.getText().indexOf('block content') + 'block '.length + 2;
      const blockRefs = await vscode.commands.executeCommand<vscode.Location[]>(
        'vscode.executeReferenceProvider', alertTpl.uri, alertTpl.positionAt(blockDefOffset),
      );
      assert.ok(
        blockRefs?.some((loc) => loc.uri.fsPath.endsWith('index.html.twig') && page.getText(loc.range) === 'content'),
        'Find References on {% block content %} in Alert.html.twig should include <twig:block name="content">',
      );

      // 5b. DocumentHighlight links {% props %} declaration to {{ label }} reads and <twig:Alert> to <twig:block>
      const labelDeclPos = badge.positionAt(badge.getText().indexOf('label') + 1);
      const propHighlights = await vscode.commands.executeCommand<vscode.DocumentHighlight[]>(
        'vscode.executeDocumentHighlights', badge.uri, labelDeclPos,
      );
      assert.equal(propHighlights?.length, 2, 'should highlight both {% props label %} and {{ label }}');

      const alertTagPos = page.positionAt(page.getText().indexOf('twig:Alert') + 6);
      const compHighlights = await vscode.commands.executeCommand<vscode.DocumentHighlight[]>(
        'vscode.executeDocumentHighlights', page.uri, alertTagPos,
      );
      assert.ok((compHighlights?.length ?? 0) >= 3, 'should highlight <twig:Alert>, </twig:Alert>, and <twig:block name="content">');

      // 5c. Required vs default metadata on {% props %} completion and Twig component() prop IntelliSense
      const badgeCompItems = await items(page, await at('<twig:Badge §/>'));
      const labelItem = badgeCompItems.find((i) => i.label === 'label');
      const sizeItem = badgeCompItems.find((i) => i.label === 'size');
      assert.equal(labelItem?.detail, 'Wicker · Component prop (required)');
      assert.equal(sizeItem?.detail, 'Wicker · Component prop');
      assert.ok((labelItem?.sortText ?? '') < (sizeItem?.sortText ?? ''), 'required props should sort ahead of defaulted ones');

      const callPropPos = await at("{{ component('Alert', { message: 'hi', to§ne: 'info' }) }}");
      const callPropDefs = await definitions(callPropPos);
      assert.equal(callPropDefs.length, 1);
      assert.equal(php.getText(callPropDefs[0]!.targetSelectionRange), 'tone');

      // 5d. {% component 'Alert' %}{% block content %} resolves against Alert.html.twig with zero unknown-block diagnostics
      await replace(page, [
        "{% extends 'base.html.twig' %}",
        "{% block body %}",
        "  {% component 'Alert' with { tone: 'info' } %}",
        "    {% block content %}Hello{% endblock %}",
        "  {% endcomponent %}",
        "{% endblock %}",
      ].join('\n'));
      const tagBlockOffset = page.getText().indexOf('block content') + 'block '.length + 2;
      const tagBlockDefs = await definitions(page.positionAt(tagBlockOffset));
      assert.ok(tagBlockDefs.some((d) => d.targetUri.fsPath.endsWith('Alert.html.twig') && alertTpl.getText(d.targetSelectionRange) === 'content'));
      assert.equal(
        vscode.languages.getDiagnostics(page.uri).filter((d) => d.code === 'unknown-block').length,
        0,
        '{% block content %} inside {% component %} must not trigger unknown-block against base.html.twig',
      );

      // Restore component usage page before checking sidebar Used by
      await replace(page, [
        "{% extends 'base.html.twig' %}",
        "{% include 'task/_row.html.twig' with { title: 'Demo', compact: true } %}",
        '<twig:Alert tone="warning" message="Watch out"><twig:block name="content">Custom</twig:block></twig:Alert>',
      ].join('\n'));

      // 6. Sidebar Components -> <twig:Alert> -> Used by and Templates -> Alert.html.twig -> Used as <twig:Alert>
      const sessions = memorySessions();
      await sessions.initialize();
      const tree = new ProjectTreeProvider(sessions);
      try {
        const root = (await tree.getChildren()).find((node) => node.root.toString() === uri('').toString())!;
        const section = (await tree.getChildren(root)).find((node) => node.kind === 'section' && node.section === 'components')!;
        const rows = await tree.getChildren(section);
        const alertNode = rows.find((node) => node.kind === 'component' && node.name === 'Alert')!;
        const alertItem = await tree.getTreeItem(alertNode);
        assert.equal(alertItem.description, '1 template');
        const alertChildren = await tree.getChildren(alertNode);
        const usedBy = alertChildren.find((node) => node.kind === 'componentUsedBy');
        assert.ok(usedBy, 'expected Used by group under <twig:Alert>');
        const useRows = await tree.getChildren(usedBy);
        assert.equal(useRows.length, 1);
        const useItem = await tree.getTreeItem(useRows[0]!);
        assert.equal(useItem.label, 'index.html.twig');
        assert.deepEqual(tree.getParent(useRows[0]!), usedBy);
        assert.deepEqual(tree.getParent(usedBy), alertNode);
      } finally {
        tree.dispose(); sessions.dispose();
      }
    } finally {
      await replace(alertTpl, originalAlert);
      await vscode.window.showTextDocument(alertTpl);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });
});
