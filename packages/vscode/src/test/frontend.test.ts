import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { ProjectTreeProvider, type SidebarNode } from '../sidebar.js';
import { completionItems, definitionsAt, fixture, memorySessions, replace, tooltipOf, until } from './support.js';
import { sidebarIcon } from '../sidebarIcons.js';
import { routePicks, stimulusControllerPicks } from '../pickers.js';

const JS = 'assets/controllers/wicker_test_controller.js';
const PEER = 'assets/controllers/wicker_peer_controller.ts';
const PHP = 'src/Controller/WickerFrontendTestController.php';
const TWIG = 'templates/wicker_frontend_test.html.twig';
const LAYOUT = 'templates/wicker_layout_test.html.twig';
const routes = {
  wicker_test_fragment: { path: '/_wicker-test/fragment', method: 'GET', defaults: { _controller: 'App\\Controller\\WickerFrontendTestController::fragment' } },
  wicker_test_json: { path: '/_wicker-test/api', method: 'GET', defaults: { _controller: 'App\\Controller\\WickerFrontendTestController::data' } },
  wicker_test_first: { path: '/_wicker-test/zebra', method: 'GET', defaults: { _controller: 'App\\Controller\\WickerFrontendTestController::aaa' } },
  wicker_test_last: { path: '/_wicker-test/alpha', method: 'GET', defaults: { _controller: 'App\\Controller\\WickerFrontendTestController::zzz' } },
  wicker_test_show: { path: '/_wicker-test/items/{id}/{page}', method: 'GET', requirements: { id: '\\d+' },
    defaults: { _controller: 'App\\Controller\\WickerFrontendTestController::show', page: 1 } },
};
const CONSOLE = `const args = process.argv; const root = process.cwd();
const routes = ${JSON.stringify(routes)};
try { if (!require('node:fs').readFileSync('${PHP}', 'utf8').includes("name: 'wicker_test_json'")) delete routes.wicker_test_json; } catch {}
process.stdout.write(JSON.stringify(args.includes('debug:router') ? routes :
args.includes('asset_mapper') ? {paths:{'assets/':''},excluded_patterns:['*.d.ts'],exclude_dotfiles:true,public_prefix:'/assets/'} :
args.includes('debug:config') ? {stimulus:{controller_paths:[root + '/assets/controllers'],controllers_json:root + '/assets/controllers.json'}} :
args.includes('debug:container') ? {'kernel.project_dir':root} :
{loader_paths:{'(None)':['templates']}, functions:{path:[], stimulus_controller:[], stimulus_action:[], stimulus_target:[]}, filters:{}}));`;
const phpSource = `<?php namespace App\\Controller;
class WickerFrontendTestController {
  #[Route('/_wicker-test/api', name: 'wicker_test_json', methods: ['GET'])]
  public function data() { return $this->json(['message' => 'Ready', 'meta' => ['count' => 2]]); }
  #[Route('/_wicker-test/fragment', name: 'wicker_test_fragment', methods: ['GET'])]
  public function fragment() { return $this->render('wicker_frontend_test.html.twig'); }
  public function aaa() { return $this->render('wicker_frontend_test.html.twig'); }
  public function zzz() { return $this->render('wicker_frontend_test.html.twig'); }
}`;
const jsSource = `import { Controller } from '@hotwired/stimulus';
export default class extends Controller {
  static targets = ['output'];
  static values = { url: String, itemCount: Number };
  async refresh() { const response = await fetch(this.urlValue); const data = await response.json(); this.outputTarget.textContent = data.message; }
}`;
const pageSource = `<div {{ stimulus_controller('wicker-test', {url: path('wicker_test_json')}) }}>
  <button {{ stimulus_action('wicker-test', 'refresh', 'click') }}>Refresh</button>
  <output data-wicker-test-target="output"></output>
</div>
<script>async function fragment() { const response = await fetch('/_wicker-test/fragment'); return response.text(); }</script>`;
const peerSource = `export default class { increment(): void {} reset(): void {} }`;
const outletSource = jsSource.replace('static targets', "static outlets = ['wicker-peer'];\n  static targets");
const outletPage = `<div {{ stimulus_controller('wicker-test', controllerOutlets: {'wicker-peer': '#peer'}) }}></div>
<output id="peer" {{ stimulus_controller('wicker-peer') }}></output>`;
const uri = fixture;
async function at(doc: vscode.TextDocument, marked: string): Promise<vscode.Position> {
  const offset = marked.indexOf('§'); assert.ok(offset >= 0);
  await replace(doc, marked.replace('§', '')); return doc.positionAt(offset);
}
const items = completionItems;
const definitions = async (doc: vscode.TextDocument, pos: vscode.Position): Promise<vscode.LocationLink[]> =>
  (await definitionsAt(doc, pos)).filter((link): link is vscode.LocationLink => 'targetUri' in link);
const eventually = (check: () => Promise<boolean> | boolean): Promise<void> =>
  until(check, 'Frontend discovery should follow file changes');
/** Hover text as rendered: appendText escapes punctuation, and the reader never sees those backslashes. */
const hoverTextOf = async (doc: vscode.TextDocument, marked: string): Promise<string> => {
  const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, await at(doc, marked));
  return hovers.flatMap((hover) => hover.contents)
    .map((content) => typeof content === 'string' ? content : content.value).join('\n')
    .replaceAll('\\', '').replaceAll('&nbsp;', ' ');
};

suite('Stimulus and API connections', () => {
  const settings = vscode.workspace.getConfiguration('wicker');
  let previousCommand: string[] | undefined, previousConsole: boolean | undefined;
  let page: vscode.TextDocument, js: vscode.TextDocument, php: vscode.TextDocument, peer: vscode.TextDocument;
  suiteSetup(async () => {
    await vscode.extensions.getExtension('WilliamSmithE.wicker')!.activate();
    previousCommand = settings.inspect<string[]>('console.command')?.workspaceValue;
    previousConsole = settings.inspect<boolean>('console.enabled')?.workspaceValue;
    for (const [file, source] of [[TWIG, pageSource], [JS, jsSource], [PHP, phpSource], [PEER, peerSource]]) {
      await vscode.workspace.fs.writeFile(uri(file!), Buffer.from(source!));
    }
    await settings.update('console.command', [process.env['npm_node_execpath'] ?? 'node', '-e', CONSOLE, '--'], vscode.ConfigurationTarget.Workspace);
    await settings.update('console.enabled', true, vscode.ConfigurationTarget.Workspace);
    await vscode.commands.executeCommand('wicker.reindex');
    page = await vscode.workspace.openTextDocument(uri(TWIG));
    js = await vscode.workspace.openTextDocument(uri(JS));
    php = await vscode.workspace.openTextDocument(uri(PHP));
    peer = await vscode.workspace.openTextDocument(uri(PEER));
  });
  teardown(async () => { await replace(page, pageSource); await replace(js, jsSource); await replace(php, phpSource); await replace(peer, peerSource); });
  suiteTeardown(async () => {
    for (const doc of [page, js, php, peer]) {
      if (!doc) { continue; }
      await vscode.window.showTextDocument(doc); await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      await vscode.workspace.fs.delete(doc.uri);
    }
    await settings.update('console.command', previousCommand, vscode.ConfigurationTarget.Workspace);
    await settings.update('console.enabled', previousConsole, vscode.ConfigurationTarget.Workspace);
    await vscode.commands.executeCommand('wicker.reindex');
  });

  test('controller, action, target and value completion replace the exact reference', async () => {
    for (const [marked, expected] of [
      [`<div data-controller="wick§er-test">`, 'wicker-test'],
      [`{{ stimulus_action('wicker-test', 'ref§resh') }}`, 'refresh'],
      [`<output data-wicker-test-target="out§put">`, 'output'],
      [`{{ stimulus_controller('wicker-test', {itemCo§unt: 2}) }}`, 'itemCount'],
    ]) {
      const position = await at(page, marked!);
      const result = (await items(page, position)).find((item) => item.label === expected && item.detail?.startsWith('Stimulus'));
      assert.ok(result, `${expected} should complete`);
      const range = result.range instanceof vscode.Range ? result.range : result.range!.replacing;
      assert.equal(page.getText(range), expected);
    }
  });
  test('action, target and value definitions select declarations in the JS file', async () => {
    for (const [marked, expected] of [
      [`<button data-action="click->wicker-test#ref§resh:prevent">`, 'refresh'],
      [`{{ stimulus_target('wicker-test', 'out§put') }}`, 'output'],
      [`<div data-wicker-test-item-cou§nt-value="2">`, 'itemCount'],
    ]) {
      const links = await definitions(page, await at(page, marked!));
      const link = links.find((entry) => entry.targetUri.toString() === js.uri.toString());
      assert.ok(link, `${expected} should navigate`);
      assert.equal(js.getText(link.targetSelectionRange), expected);
    }
  });
  test('unsaved action renames change suggestions immediately', async () => {
    await replace(js, jsSource.replace('async refresh()', 'async reload()'));
    const result = await items(page, await at(page, `{{ stimulus_action('wicker-test', '§') }}`));
    assert.ok(result.some((item) => item.label === 'reload' && item.detail?.startsWith('Stimulus')));
    assert.ok(!result.some((item) => item.label === 'refresh' && item.detail?.startsWith('Stimulus')));
  });
  test('outlet names complete in named, positional, filtered and raw Twig bindings', async () => {
    await replace(js, outletSource);
    for (const marked of [
      `{{ stimulus_controller('wicker-test', controllerOutlets: {'wicker-p§eer': '#peer'}) }}`,
      `{{ stimulus_controller('wicker-test', {}, {}, {'wicker-p§eer': '#peer'}) }}`,
      `{{ stimulus_controller('other')|stimulus_controller('wicker-test', controllerOutlets: {'wicker-p§eer': '#peer'}) }}`,
      `<div data-wicker-test-wicker-p§eer-outlet="#peer">`,
    ]) {
      const position = await at(page, marked);
      const completion = (await items(page, position)).find((item) => item.label === 'wicker-peer' && item.detail?.startsWith('Stimulus outlet'));
      assert.ok(completion);
      const range = completion.range instanceof vscode.Range ? completion.range : completion.range!.replacing;
      assert.equal(page.getText(range), 'wicker-peer');
      const links = await definitions(page, position);
      assert.ok(links.some((link) => link.targetUri.toString() === js.uri.toString() && js.getText(link.targetSelectionRange) === 'wicker-peer'));
      assert.ok(links.some((link) => link.targetUri.toString() === peer.uri.toString()));
    }
  });
  test('outlet declarations complete registered controllers and navigate to TypeScript', async () => {
    const position = await at(js, outletSource.replace("'wicker-peer'", "'wicker-p§eer'"));
    assert.ok((await items(js, position)).some((item) => item.label === 'wicker-peer' && item.detail?.startsWith('Stimulus outlet')));
    assert.ok((await definitions(js, position)).some((link) => link.targetUri.toString() === peer.uri.toString()));
  });
  test('generated outlet properties coexist with ordinary JS and TS completions', async () => {
    for (const doc of [js, peer]) {
      const position = await at(doc, `export default class { static outlets = ['wicker-peer']; refresh() {} run() { this.§ } }`);
      const completions = await items(doc, position);
      assert.ok(completions.some((item) => item.label === 'hasWickerPeerOutlet' && item.detail?.startsWith('Stimulus outlet')));
      assert.ok(completions.some((item) => item.label === 'wickerPeerOutletElements' && item.detail?.startsWith('Stimulus outlet')));
      assert.ok(completions.some((item) => item.label === 'refresh'), 'Built-in JS/TS member completion must still run');
    }
  });
  test('outlet property and callback navigation returns the declaration, and methods reach the receiver', async () => {
    for (const suffix of ['run() { this.wickerPeerOut§let.increment(); }', 'wickerPeerOutletConn§ected(outlet, element) {}']) {
      const position = await at(js, outletSource.replace('async refresh()', `${suffix}\n  async refresh()`));
      const link = (await definitions(js, position)).find((link) => link.targetUri.toString() === js.uri.toString());
      assert.ok(link);
      assert.equal(js.getText(link.targetSelectionRange), 'wicker-peer');
    }
    const position = await at(js, outletSource.replace('async refresh()', 'run() { this.wickerPeerOutlet.incr§ement(); }\n async refresh()'));
    assert.ok((await items(js, position)).some((item) => item.label === 'increment' && item.detail?.startsWith('Stimulus outlet method')));
    const link = (await definitions(js, position)).find((link) => link.targetUri.toString() === peer.uri.toString());
    assert.ok(link);
    assert.equal(peer.getText(link.targetSelectionRange), 'increment');
    await replace(peer, peerSource.replace('increment', 'increase'));
    const completions = await items(js, position);
    assert.ok(completions.some((item) => item.label === 'increase' && item.detail?.startsWith('Stimulus outlet method')));
    assert.ok(!completions.some((item) => item.label === 'increment' && item.detail?.startsWith('Stimulus outlet method')));
  });
  test('selector hover explains page-wide controller matching and optional outlet access', async () => {
    await replace(js, outletSource);
    const position = await at(page, outletPage.replace('#peer', '#pe§er'));
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', page.uri, position);
    const text = hovers?.flatMap((hover) => hover.contents.map((content) => typeof content === 'string' ? content : content.value)).join('\n') ?? '';
    assert.ok(text.includes('anywhere on the page'), text);
    assert.ok(text.includes('hasWickerPeerOutlet'));
    const links = Array.from(text.matchAll(/\]\(([^)]+)\)/g), (match) => match[1]);
    assert.ok(links.some((link) => link === 'https://stimulus.hotwired.dev/reference/outlets'));
    assert.ok((await definitions(page, position)).some((link) => link.targetUri.toString() === peer.uri.toString()));
    assert.ok(!(await items(page, position)).some((item) => item.detail?.startsWith('Stimulus outlet')), 'Selector text must not be replaced by an outlet name');
  });
  test('outlet Find All References includes Twig bindings and generated accesses and follows unsaved changes', async () => {
    await replace(page, outletPage);
    const position = await at(js, outletSource.replace("'wicker-peer'", "'wicker-p§eer'").replace('async refresh()',
      'run() { if (this.hasWickerPeerOutlet) this.wickerPeerOutlet.increment(); }\n async refresh()'));
    const references = async (): Promise<vscode.Location[]> => await vscode.commands.executeCommand<vscode.Location[]>('vscode.executeReferenceProvider', js.uri, position) ?? [];
    await eventually(async () => (await references()).some((ref) => ref.uri.toString() === page.uri.toString()));
    assert.ok((await references()).some((ref) => ref.uri.toString() === js.uri.toString() && js.getText(ref.range) === 'hasWickerPeerOutlet'));
    await replace(page, outletPage.replace("'wicker-peer':", "'other':"));
    await eventually(async () => !(await references()).some((ref) => ref.uri.toString() === page.uri.toString()));
  });
  test('turning off Wicker removes outlet completions, definitions, hovers and references', async () => {
    await replace(js, outletSource);
    const position = await at(page, outletPage.replace("'wicker-peer':", "'wicker-p§eer':"));
    const previous = settings.inspect<boolean>('enable')?.workspaceValue;
    try {
      await settings.update('enable', false, vscode.ConfigurationTarget.Workspace);
      await eventually(async () => !(await items(page, position)).some((item) => item.detail?.startsWith('Stimulus outlet')));
      assert.ok(!(await definitions(page, position)).some((link) => link.targetUri.toString() === peer.uri.toString()));
      const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', page.uri, position);
      assert.ok(!hovers?.some((hover) => hover.contents.some((content) => (typeof content === 'string' ? content : content.value).includes('hasWickerPeerOutlet'))));
      const refs = await vscode.commands.executeCommand<vscode.Location[]>('vscode.executeReferenceProvider', page.uri, position);
      assert.ok(!refs?.some((ref) => ref.uri.toString() === js.uri.toString()));
    } finally { await settings.update('enable', previous, vscode.ConfigurationTarget.Workspace); await vscode.commands.executeCommand('wicker.reindex'); }
  });
  test('outlet member navigation disappears when the receiving controller is deleted', async () => {
    const added = uri('assets/controllers/wicker_outlet_added_controller.ts');
    try {
      await vscode.workspace.fs.writeFile(added, Buffer.from('export default class { run(): void {} }'));
      const position = await at(js, `export default class { static outlets = ['wicker-outlet-added']; connect() { this.wickerOutletAddedOutlet.r§un(); } }`);
      await eventually(async () => (await definitions(js, position)).some((link) => link.targetUri.toString() === added.toString()));
      await vscode.workspace.fs.delete(added);
      await eventually(async () => !(await definitions(js, position)).some((link) => link.targetUri.toString() === added.toString()));
      assert.ok(!(await items(js, position)).some((item) => item.detail?.startsWith('Stimulus outlet method')));
    } finally { await deleteDependencyFiles([added]); }
  });
  test('outlet references never borrow a nested project binding', async () => {
    const nested = await vscode.workspace.openTextDocument(uri('nested-app/templates/task/_row.html.twig'));
    const original = nested.getText();
    try {
      await replace(page, '');
      await replace(nested, outletPage);
      const position = await at(js, outletSource.replace("'wicker-peer'", "'wicker-p§eer'"));
      const refs = await vscode.commands.executeCommand<vscode.Location[]>('vscode.executeReferenceProvider', js.uri, position);
      assert.ok(!refs?.some((ref) => ref.uri.toString() === nested.uri.toString()));
    } finally {
      await replace(nested, original);
      await vscode.window.showTextDocument(nested);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });
  test('route names and literal fetch URLs navigate to the correct PHP action', async () => {
    let links = await definitions(page, await at(page, `{{ path('wicker_test_js§on') }}`));
    assert.equal(php.getText(links.find((link) => link.targetUri.toString() === php.uri.toString())!.targetSelectionRange), 'data');
    links = await definitions(js, await at(js, `fetch('/_wicker-test/frag§ment')`));
    assert.equal(php.getText(links.find((link) => link.targetUri.toString() === php.uri.toString())!.targetSelectionRange), 'fragment');
    assert.ok(links.some((link) => link.targetUri.toString() === page.uri.toString()), 'Fetched HTML also links directly to its Twig template');
  });
  test('JSON fields complete and navigate from JS through Twig-bound Stimulus values', async () => {
    const position = await at(js, jsSource.replace('data.message', 'data.me§ssage'));
    const result = await items(js, position);
    assert.ok(result.some((item) => item.label === 'message' && item.detail?.startsWith('JSON response')));
    const links = await definitions(js, position);
    assert.equal(php.getText(links.find((link) => link.targetUri.toString() === php.uri.toString())!.targetSelectionRange), 'message');
    await replace(php, phpSource.replace("'message'", "'heading'"));
    const refreshed = await items(js, position);
    assert.ok(refreshed.some((item) => item.label === 'heading' && item.detail?.startsWith('JSON response')));
    assert.ok(!refreshed.some((item) => item.label === 'message' && item.detail?.startsWith('JSON response')));
  });
  test('inline JavaScript in Twig receives nested JSON fields without inventing Twig variables', async () => {
    const position = await at(page, `<script>async function run() { const response = await fetch("{{ path('wicker_test_json') }}"); const data = await response.json(); data.meta.co§unt; }</script>`);
    assert.ok((await items(page, position)).some((item) => item.label === 'count' && item.detail?.startsWith('JSON response')));
    const twigPosition = await at(page, '{{ data.me§ssage }}');
    assert.ok(!(await items(page, twigPosition)).some((item) => item.detail?.startsWith('JSON response')));
  });
  test('Find All References connects the PHP endpoint to Twig and JS consumers', async () => {
    const position = php.positionAt(php.getText().indexOf('function data') + 11);
    const refs = await vscode.commands.executeCommand<vscode.Location[]>('vscode.executeReferenceProvider', php.uri, position);
    assert.ok(refs?.some((ref) => ref.uri.toString() === page.uri.toString()));
    assert.ok(refs?.some((ref) => ref.uri.toString() === js.uri.toString()));
  });
  test('route sections show JSON and Twig endpoints with distinct identities and correct navigation', async () => {
    const sessions = memorySessions();
    await sessions.initialize();
    const tree = new ProjectTreeProvider(sessions);
    try {
      const root = (await tree.getChildren()).find((node) => node.root.toString() === uri('').toString())!;
      const controllers = (await tree.getChildren(root)).find((node) => node.kind === 'section' && node.section === 'controllers');
      assert.ok(controllers);
      const controller = (await tree.getChildren(controllers)).find((node) => node.kind === 'controller' && node.className === 'App\\Controller\\WickerFrontendTestController');
      assert.ok(controller);
      // A controller is read by what it produces: what it renders first, each
      // template naming the action beneath it, then what it answers as JSON.
      // The JSON endpoint renders nothing, so it is its own row; listing its
      // route under API routes while omitting it here would leave the tree
      // disagreeing with itself about what the controller contains.
      const controllerRows = (await tree.getChildren(controller))
        .filter((node) => node.kind === 'controllerTemplate' || node.kind === 'controllerMethod');
      // Ordered by route path, which the fixture deliberately crosses with
      // the method names: aaa answers /zebra and zzz answers /alpha.
      assert.deepEqual(await Promise.all(controllerRows.map(async (node) => {
        const row = await tree.getTreeItem(node);
        return `${typeof row.label === 'string' ? row.label : ''} ${String(row.description)}`;
      })), [
        'wicker_frontend_test.html.twig zzz()',
        'wicker_frontend_test.html.twig fragment()',
        'wicker_frontend_test.html.twig aaa()',
        'GET /_wicker-test/api data()',
      ]);
      const jsonAction = controllerRows.find((node) => node.kind === 'controllerMethod' && node.methodName === 'data')!;
      assert.equal(((await tree.getTreeItem(jsonAction)).iconPath as vscode.ThemeIcon).id, 'symbol-object');
      const rendered = controllerRows.find((node) => node.kind === 'controllerTemplate' && node.methodName === 'fragment')!;
      assert.equal(leafIconName(await tree.getTreeItem(rendered)), 'template-leaf');
      const action = (await tree.getChildren(rendered))[0]!;
      const actionItem = await tree.getTreeItem(action);
      assert.equal(actionItem.label, 'GET /_wicker-test/fragment');
      assert.equal(actionItem.description, 'fragment()');
      assert.equal(leafIconName(actionItem), 'route-leaf');
      // A routed action offers its route to copy, as redirectToRoute() wants it.
      assert.match(actionItem.contextValue ?? '', /\brouted\b/);
      await vscode.commands.executeCommand('wicker.copyRoutePath', action);
      assert.equal(await vscode.env.clipboard.readText(), '/_wicker-test/fragment');
      assert.ok(typeof actionItem.tooltip === 'string');
      assert.ok(actionItem.tooltip.includes('wicker_test_fragment'));
      assert.ok(actionItem.tooltip.includes('wicker_frontend_test.html.twig'));
      // Under the template it renders, the row names the controller and wears
      // the controller's icon, as the class rows under Controllers do.
      const renders = (await tree.getChildren({ kind: 'template', root: root.root, name: TWIG.slice(10) }))
        .find((node) => node.kind === 'renderedBy' && node.label === 'WickerFrontendTestController::fragment()');
      assert.ok(renders, 'the template should list the action that renders it');
      assert.equal(((await tree.getTreeItem(renders)).iconPath as vscode.ThemeIcon).id, 'symbol-class');
      assert.match(tooltipOf(await tree.getTreeItem(renders)), /Routes:\nGET \/_wicker-test\/fragment/);
      const owningSession = sessions.sessionFor({ uri: uri('') })!;
      const discovered = owningSession.frontend;
      try {
        owningSession.frontend = { ...discovered, routes: [] };
        const fallback = await tree.getTreeItem(action);
        assert.equal(fallback.id, actionItem.id);
        assert.equal(fallback.label, 'fragment()');
        assert.equal(fallback.description, '');
        // The icon is read from the PHP, so it does not change while the
        // console is still answering: this row renders Twig either way.
        assert.equal(leafIconName(fallback), 'route-leaf');
      } finally { owningSession.frontend = discovered; }
      await vscode.commands.executeCommand(actionItem.command!.command, ...actionItem.command!.arguments!);
      assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), php.uri.toString());
      assert.equal(vscode.window.activeTextEditor?.document.getText(vscode.window.activeTextEditor.selection), 'wicker_frontend_test.html.twig');
      const section = (await tree.getChildren(root)).find((node) => node.kind === 'section' && node.section === 'api'); assert.ok(section);
      // API routes holds JSON endpoints and nothing else. The fragment route is
      // fetched by script, but it renders a template, and a leaf icon under a
      // section that promises JSON read as a route filed in the wrong place.
      // Grouped by path: the folder is the prefix, read once, and the row
      // beneath it is named by where the path ends.
      const folders = await tree.getChildren(section);
      assert.deepEqual(await Promise.all(folders.map(async (node) => (await tree.getTreeItem(node)).label)), ['_wicker-test']);
      const entries = await tree.getChildren(folders[0]);
      assert.deepEqual(await Promise.all(entries.map(async (node) => (await tree.getTreeItem(node)).label)), ['GET api']);
      assert.equal(((await tree.getTreeItem(entries[0]!)).iconPath as vscode.ThemeIcon).id, 'symbol-object');
      assert.equal((await tree.getTreeItem(entries[0]!)).description, 'wicker_test_json', 'a JSON endpoint explains itself');
      // A route row stands for its action's file, so its git state shows here
      // as it does under the controller.
      assert.equal((await tree.getTreeItem(entries[0]!)).resourceUri?.toString(), php.uri.toString());
      const json = await tree.getChildren(entries[0]);
      assert.ok(json.some((node) => node.kind === 'routeConsumer' && node.projectPath === JS));
      const templateSection = (await tree.getChildren(root)).find((node) => node.kind === 'section' && node.section === 'templateRoutes');
      assert.ok(templateSection);
      assert.equal((await tree.getTreeItem(templateSection)).label, 'Template routes');
      // Template routes group by path too: one folder for the shared prefix,
      // and each row named by where its path ends.
      const templateFolders = await tree.getChildren(templateSection);
      assert.deepEqual(await Promise.all(templateFolders.map(async (node) => (await tree.getTreeItem(node)).label)), ['_wicker-test']);
      const templateEntries = await tree.getChildren(templateFolders[0]);
      assert.deepEqual(await Promise.all(templateEntries.map(async (node) => (await tree.getTreeItem(node)).label)),
        ['GET alpha', 'GET fragment', 'GET zebra']);
      const templateRoute = templateEntries.find((node) => node.kind === 'route' && node.name === 'wicker_test_fragment')!;
      assert.equal(leafIconName(await tree.getTreeItem(templateRoute)), 'route-leaf');
      // It is a fragment: the page's own inline script fetches it, and the row
      // says so, because nothing else in a template route would.
      const fragmentItem = await tree.getTreeItem(templateRoute);
      assert.equal(fragmentItem.description, `wicker_test_fragment · fetched by ${TWIG.slice(10)}`);
      assert.match(tooltipOf(fragmentItem), /Fetched by:\n[^\n]*wicker_frontend_test\.html\.twig/);
      const plainRoute = templateEntries.find((node) => node.kind === 'route' && node.name === 'wicker_test_first')!;
      assert.equal((await tree.getTreeItem(plainRoute)).description, 'wicker_test_first', 'a route nothing fetches is the plain route');
      await vscode.commands.executeCommand('wicker.copyRouteName', templateRoute);
      assert.equal(await vscode.env.clipboard.readText(), 'wicker_test_fragment');
      // The route picker is the router's table with the framework's own rows
      // left out: every entry has an action in the workspace to open.
      const picks = routePicks(sessions);
      const fragmentPick = picks.find((pick) => pick.description === 'wicker_test_fragment');
      assert.ok(fragmentPick);
      assert.equal(fragmentPick.label, 'GET /_wicker-test/fragment');
      assert.ok(fragmentPick.detail?.startsWith('WickerFrontendTestController::fragment()'), fragmentPick.detail);
      assert.equal(fragmentPick.projectPath, PHP);
      assert.ok(picks.every((pick) => pick.projectPath.endsWith('.php')));
      assert.deepEqual(picks.map((pick) => pick.label), [...picks.map((pick) => pick.label)].sort(), 'sorted by path');
      assert.deepEqual(tree.getParent(templateRoute), templateFolders[0]);
      assert.deepEqual(tree.getParent(templateFolders[0]!), templateSection);
      const renderedTemplate = (await tree.getChildren(templateRoute)).find((node) => node.kind === 'routeTemplate');
      assert.ok(renderedTemplate);
      assert.equal(leafIconName(await tree.getTreeItem(renderedTemplate)), 'template-leaf');
      for (const treeItem of [await tree.getTreeItem(renderedTemplate), await tree.getTreeItem(templateRoute)]) {
        const icon = treeItem.iconPath as { light: vscode.Uri; dark: vscode.Uri };
        for (const theme of [icon.light, icon.dark]) {
          const svg = leafSvg(theme);
          assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'), svg);
          assert.ok(svg.includes('M5.5 17.5C3 14.5'), 'the leaf should be drawn');
        }
        // The two themes must actually differ, or one of them is unreadable.
        assert.notEqual(leafSvg(icon.light), leafSvg(icon.dark));
      }
      assert.deepEqual(tree.getParent(renderedTemplate), templateRoute);
      await vscode.commands.executeCommand('wicker.openEndpoint', renderedTemplate);
      assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), page.uri.toString());
      await vscode.commands.executeCommand('wicker.openEndpoint', entries[0]);
      assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), php.uri.toString());
      assert.equal(vscode.window.activeTextEditor?.document.getText(vscode.window.activeTextEditor.selection), 'data');
      await replace(php, phpSource.replaceAll("$this->render('wicker_frontend_test.html.twig')", "$this->json(['message' => 'changed'])"));
      assert.ok(!(await tree.getChildren(root)).some((node) => node.kind === 'section' && node.section === 'templateRoutes'), 'Unsaved response changes update the route section');
    } finally { tree.dispose(); sessions.dispose(); }
  });
  test('wicker.enable disables the new surfaces', async () => {
    const previous = settings.inspect<boolean>('enable')?.workspaceValue;
    const position = await at(page, `{{ stimulus_action('wicker-test', 'ref§resh') }}`);
    try {
      await settings.update('enable', false, vscode.ConfigurationTarget.Workspace);
      assert.ok(!(await items(page, position)).some((item) => item.detail?.startsWith('Stimulus')));
      assert.equal((await definitions(page, position)).length, 0);
    } finally { await settings.update('enable', previous, vscode.ConfigurationTarget.Workspace); }
  });
  test('controller dependencies navigate to current project declarations and follow edits, deletion and disabling', async () => {
    const files = [
      ['src/Controller/WickerDependencyService.php', '<?php namespace App\\Service; class WickerDependencyService {}'],
      ['src/Controller/WickerDependencyRepository.php', '<?php namespace App\\Repository; class WickerDependencyRepository {}'],
      ['src/Controller/WickerDependencyEntity.php', '<?php namespace App\\Entity; class WickerDependencyEntity {}'],
      ['src/Controller/WickerDependencyContract.php', '<?php namespace App\\Contract; interface WickerDependencyContract {}'],
      ['src/Controller/WickerDependencyStatus.php', '<?php namespace App\\Model; enum WickerDependencyStatus { case Ready; }'],
      ['src/Controller/WickerDependencyOther.php', '<?php namespace App\\Model; class WickerDependencyOther {}'],
      // A nested project's declaration must not compete with the parent's type.
      ['nested-app/src/Controller/WickerDependencyService.php', '<?php namespace App\\Service; class WickerDependencyService {}'],
    ] as const;
    const injected = phpSource.replace('class WickerFrontendTestController {', `
use App\\Service\\WickerDependencyService as Worker;
use App\\Repository\\WickerDependencyRepository as Records;
use App\\Entity\\WickerDependencyEntity;
use App\\Contract\\WickerDependencyContract;
use App\\Model\\{WickerDependencyStatus, WickerDependencyOther};
class WickerFrontendTestController {
  public function __construct(private readonly Worker $worker, private Records $records) {}
  public WickerDependencyContract $contract;
  public function related(WickerDependencyEntity $entity, Worker $alsoWorker,
    WickerDependencyStatus $status, WickerDependencyOther $other) {}
`);
    const sessions = memorySessions();
    const tree = new ProjectTreeProvider(sessions);
    let target: vscode.TextDocument | undefined;
    const previous = settings.inspect<boolean>('enable')?.workspaceValue;
    try {
      for (const [file, source] of files) {
        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri(file), '..'));
        await vscode.workspace.fs.writeFile(uri(file), Buffer.from(source));
      }
      await replace(php, injected);
      await vscode.commands.executeCommand('wicker.reindex');
      await sessions.initialize();
      const root = (await tree.getChildren()).find((node) => node.root.toString() === uri('').toString())!;
      const controllers = (await tree.getChildren(root)).find((node) => node.kind === 'section' && node.section === 'controllers')!;
      const controller = (await tree.getChildren(controllers)).find((node) => node.kind === 'controller' && node.className.endsWith('WickerFrontendTestController'))!;
      const group = (await tree.getChildren(controller)).find((node) => node.kind === 'controllerDependencies');
      assert.ok(group);
      assert.equal((await tree.getTreeItem(group)).label, 'Dependencies');
      assert.deepEqual(tree.getParent(group), controller);
      const entries = await tree.getChildren(group);
      assert.deepEqual(await Promise.all(entries.map(async (node) => (await tree.getTreeItem(node)).label)), [
        'WickerDependencyContract', 'WickerDependencyEntity', 'WickerDependencyOther',
        'WickerDependencyRepository', 'WickerDependencyService', 'WickerDependencyStatus',
      ]);
      const iconIds = await Promise.all([...entries, controller, group].map(async (node) => ((await tree.getTreeItem(node)).iconPath as vscode.ThemeIcon).id));
      assert.equal(new Set(iconIds).size, iconIds.length, 'Each kind of object has a distinct icon');
      const service = entries.find((node) => node.kind === 'controllerDependency' && node.typeName.endsWith('WickerDependencyService'))!;
      const item = await tree.getTreeItem(service);
      assert.equal(item.description, '$worker, $alsoWorker');
      assert.ok(typeof item.tooltip === 'string' && item.tooltip.includes('__construct()') && item.tooltip.includes('related()'));
      assert.deepEqual(tree.getParent(service), group);
      await vscode.commands.executeCommand(item.command!.command, ...item.command!.arguments!);
      target = vscode.window.activeTextEditor!.document;
      assert.equal(target.uri.toString(), uri(files[0][0]).toString());
      assert.equal(target.getText(vscode.window.activeTextEditor!.selection), 'WickerDependencyService');
      await replace(target, `<?php\n// unsaved line shift\n\n${files[0][1].slice(6)}`);
      await vscode.commands.executeCommand(item.command!.command, ...item.command!.arguments!);
      assert.equal(target.getText(vscode.window.activeTextEditor!.selection), 'WickerDependencyService');
      await replace(target, target.getText().replace('class WickerDependencyService', 'class RenamedService'));
      assert.ok(!(await tree.getChildren(group)).some((node) => node.kind === 'controllerDependency' && node.typeName.endsWith('WickerDependencyService')));
      await replace(target, files[0][1]);
      const duplicate = uri('src/Controller/WickerDependencyDuplicate.php');
      try {
        await vscode.workspace.fs.writeFile(duplicate, Buffer.from(files[0][1]));
        await eventually(async () => !(await tree.getChildren(group)).some((node) => node.kind === 'controllerDependency' && node.typeName.endsWith('WickerDependencyService')));
      } finally { await vscode.workspace.fs.delete(duplicate); }
      await eventually(async () => (await tree.getChildren(group)).some((node) => node.kind === 'controllerDependency' && node.typeName.endsWith('WickerDependencyService')));
      await vscode.workspace.fs.delete(uri(files[1][0]));
      await eventually(async () => !(await tree.getChildren(group)).some((node) => node.kind === 'controllerDependency' && node.typeName.endsWith('WickerDependencyRepository')));
      await replace(php, phpSource);
      assert.ok(!(await tree.getChildren(controller)).some((node) => node.kind === 'controllerDependencies'), 'Empty dependency groups disappear after unsaved edits');
      await replace(php, injected);
      await settings.update('enable', false, vscode.ConfigurationTarget.Workspace);
      assert.deepEqual(await tree.getChildren(group), []);
      await vscode.window.showTextDocument(page);
      await vscode.commands.executeCommand(item.command!.command, ...item.command!.arguments!);
      assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), page.uri.toString(), 'Stale commands respect wicker.enable');
    } finally {
      await settings.update('enable', previous, vscode.ConfigurationTarget.Workspace);
      await replace(php, phpSource);
      if (target) { await vscode.window.showTextDocument(target); await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor'); }
      await deleteDependencyFiles(files.map(([file]) => uri(file)));
      tree.dispose(); sessions.dispose();
    }
  });
  /*
   * A controller file never names a template. The identifier lives in markup
   * and the behaviour lives in the script, so "where is this mounted" cannot
   * be answered from either file alone.
   */
  test('the Stimulus section lists controllers and the templates that mount them', async () => {
    const sessions = memorySessions();
    await sessions.initialize();
    const tree = new ProjectTreeProvider(sessions);
    try {
      const root = (await tree.getChildren()).find((node) => node.root.toString() === uri('').toString())!;
      const section = (await tree.getChildren(root)).find((node) => node.kind === 'section' && node.section === 'stimulus');
      assert.ok(section, 'a project with Stimulus controllers should carry the section');
      const rows = await tree.getChildren(section);
      const labels = await Promise.all(rows.map(async (node) => (await tree.getTreeItem(node)).label));
      assert.ok(labels.includes('wicker-test'), `expected wicker-test among ${JSON.stringify(labels)}`);

      const bound = rows[labels.indexOf('wicker-test')]!;
      const boundItem = await tree.getTreeItem(bound);
      assert.equal(boundItem.description, '1 template');
      assert.deepEqual(tree.getParent(bound), section);
      await vscode.commands.executeCommand(boundItem.command!.command, ...boundItem.command!.arguments!);
      assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), js.uri.toString());

      const uses = await tree.getChildren(bound);
      assert.deepEqual(uses.map((node) => node.kind === 'stimulusUse' ? node.projectPath : ''), [TWIG]);
      const useItem = await tree.getTreeItem(uses[0]!);
      assert.deepEqual(tree.getParent(uses[0]!), bound);
      await vscode.commands.executeCommand(useItem.command!.command, ...useItem.command!.arguments!);
      assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), page.uri.toString());

      // A controller nothing mounts says so rather than looking bound. The
      // peer is only ever reached through an outlet, never written in markup.
      const unused = rows[labels.indexOf('wicker-peer')];
      assert.ok(unused);
      assert.equal((await tree.getTreeItem(unused)).description, 'Unused');
      assert.deepEqual(await tree.getChildren(unused), []);

      // The binding is read from the markup, so removing it removes the row.
      await replace(page, '<p>nothing binds a controller now</p>');
      await eventually(async () => (await tree.getChildren(bound)).length === 0);
      assert.equal((await tree.getTreeItem(bound)).description, 'Unused');

      // The other input is the controller list, and a rediscovery can replace
      // it without any indexed file changing. An answer held against the file
      // index alone would keep naming a controller that no longer exists.
      await replace(page, pageSource);
      await eventually(async () => (await tree.getChildren(bound)).length === 1);
      const session = sessions.all().find((entry) => entry.project.root.endsWith('symfony-app'))!;
      const discovered = session.frontend;
      try {
        session.frontend = { ...discovered, controllers: discovered.controllers.filter((entry) => entry.name !== 'wicker-test') };
        assert.deepEqual(await tree.getChildren(bound), [], 'a controller the console no longer reports binds nothing');
      } finally {
        session.frontend = discovered;
      }
      assert.equal((await tree.getChildren(bound)).length, 1);
    } finally {
      tree.dispose(); sessions.dispose();
    }
  });
  /*
   * The wiring is spread across elements and often across files, and no single
   * file shows all of it: a layout's bindings are live on every page that
   * extends it. Each row opens the attribute itself.
   */
  test('a template lists the controllers it mounts and the attributes wiring them', async () => {
    const sessions = memorySessions();
    await sessions.initialize();
    const tree = new ProjectTreeProvider(sessions);
    try {
      const root = (await tree.getChildren()).find((node) => node.root.toString() === uri('').toString())!;
      const leaf = { kind: 'template' as const, root: root.root, name: TWIG.slice(10) };
      const group = (await tree.getChildren(leaf)).find((node) => node.kind === 'stimulusGroup');
      assert.ok(group, 'a page that mounts a controller should say so');
      const groupItem = await tree.getTreeItem(group);
      assert.equal(groupItem.label, 'Stimulus');
      assert.equal(groupItem.description, '1');
      assert.deepEqual(tree.getParent(group), leaf);

      const mounted = await tree.getChildren(group);
      assert.deepEqual(await Promise.all(mounted.map(async (node) => (await tree.getTreeItem(node)).label)), ['wicker-test']);
      const controllerItem = await tree.getTreeItem(mounted[0]!);
      assert.equal(controllerItem.description, TWIG.slice(10));
      assert.deepEqual(tree.getParent(mounted[0]!), group);

      // Every half of the binding, named as Stimulus names it. An action keeps
      // its event: which event fires a method is the question being asked.
      const wiring = await tree.getChildren(mounted[0]);
      assert.deepEqual(await Promise.all(wiring.map(async (node) => {
        const item = await tree.getTreeItem(node);
        return [item.label, item.description];
      })), [['click → refresh', 'Action'], ['output', 'Target'], ['url', 'Value']]);

      // One row per occurrence, not per distinct name. Three buttons with the
      // same target are three places in the markup, and the row exists to
      // reach the one you meant.
      await replace(page, `<div {{ stimulus_controller('wicker-test') }}>
  <output data-wicker-test-target="output">a</output>
  <output data-wicker-test-target="output">b</output>
</div>`);
      await eventually(async () => (await tree.getChildren(mounted[0])).length === 2);
      const both = await tree.getChildren(mounted[0]);
      assert.deepEqual(await Promise.all(both.map(async (node) => (await tree.getTreeItem(node)).label)),
        ['output', 'output']);
      // Each reaches its own element, so the two rows are not one row twice.
      const offsets: number[] = [];
      for (const row of both) {
        const item = await tree.getTreeItem(row);
        await vscode.commands.executeCommand(item.command!.command, ...item.command!.arguments!);
        offsets.push(page.offsetAt(vscode.window.activeTextEditor!.selection.start));
      }
      assert.equal(new Set(offsets).size, 2, 'each row should select its own attribute');
      assert.ok(offsets.every((offset) => page.getText().slice(offset, offset + 6) === 'output'));
      await replace(page, pageSource);
      await eventually(async () => (await tree.getChildren(mounted[0])).length === 3);

      // An event the element implies is shown too, marked as not written
      // there: a reader looking for "click" must not have to know the table.
      await replace(page, `<button data-controller="wicker-test" data-action="wicker-test#refresh"></button>`);
      await eventually(async () => (await tree.getChildren(mounted[0])).length === 1);
      const implied = await tree.getTreeItem((await tree.getChildren(mounted[0]))[0]!);
      assert.equal(implied.label, 'click → refresh');
      assert.equal(implied.description, 'Action · default event');
      await replace(page, pageSource);
      assert.deepEqual(tree.getParent(wiring[0]!), mounted[0]!);

      // The row opens the attribute, not the file: the whole point is finding
      // where a binding is written.
      const target = wiring[1]!;
      const targetItem = await tree.getTreeItem(target);
      await vscode.commands.executeCommand(targetItem.command!.command, ...targetItem.command!.arguments!);
      assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), page.uri.toString());
      assert.equal(page.getText(vscode.window.activeTextEditor.selection.with(undefined,
        vscode.window.activeTextEditor.selection.start.translate(0, 6))), 'output');

      // A binding written in a layout belongs to every page that extends it,
      // and the row says which file to open.
      await vscode.workspace.fs.writeFile(uri(LAYOUT),
        Buffer.from(`<body {{ stimulus_controller('wicker-peer') }}>{% block body %}{% endblock %}</body>`));
      await replace(page, `{% extends '${LAYOUT.slice(10)}' %}{% block body %}${pageSource}{% endblock %}`);
      await eventually(async () => (await tree.getChildren(group)).length === 2);
      const rows = await Promise.all((await tree.getChildren(group)).map((node) => tree.getTreeItem(node)));
      const inherited = rows.find((item) => item.label === 'wicker-peer');
      assert.ok(inherited, 'a layout binding should be listed on the page that extends it');
      assert.equal(inherited.description, LAYOUT.slice(10));
    } finally {
      try { await vscode.workspace.fs.delete(uri(LAYOUT)); } catch { /* never written */ }
      tree.dispose(); sessions.dispose();
    }
  });
  test('Twig and controller script branches share links and prefer verified TypeScript sources', async () => {
    const tsPath = 'assets/controllers/wicker_test_controller.ts';
    const mapPath = `${JS}.map`;
    const includedPath = 'templates/wicker_script_include.html.twig';
    const sessions = memorySessions();
    const tree = new ProjectTreeProvider(sessions);
    let ts: vscode.TextDocument | undefined;
    try {
      await sessions.initialize();
      const root = (await tree.getChildren()).find((node) => node.root.toString() === uri('').toString())!;
      const leaf = { kind: 'template' as const, root: root.root, name: TWIG.slice(10) };
      // Who renders the page comes before what it loads, so the scripts are
      // picked out by kind rather than by position.
      const initial = (await tree.getChildren(leaf)).filter((node) => node.kind === 'script');
      assert.equal(initial.length, 1);
      assert.equal((await tree.getTreeItem(initial[0]!)).label, 'wicker_test_controller.js');
      assert.deepEqual(tree.getParent(initial[0]!), leaf);
      assert.equal((await tree.getTreeItem(leaf)).collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
      assert.equal(leafIconName(await tree.getTreeItem(leaf)), 'template-leaf');
      const controllers = (await tree.getChildren(root)).find((node) => node.kind === 'section' && node.section === 'controllers')!;
      const controller = (await tree.getChildren(controllers)).find((node) => node.kind === 'controller' && node.className.endsWith('WickerFrontendTestController'))!;
      const group = (await tree.getChildren(controller)).find((node) => node.kind === 'controllerScripts');
      assert.ok(group);
      assert.equal((await tree.getTreeItem(group)).label, 'Scripts');
      assert.deepEqual(tree.getParent(group), controller);
      const controllerScript = (await tree.getChildren(group)).find((node) => node.kind === 'script' && node.projectPath === JS);
      assert.ok(controllerScript);
      assert.notEqual((await tree.getTreeItem(controllerScript)).id, (await tree.getTreeItem(initial[0]!)).id);
      const item = await tree.getTreeItem(controllerScript);
      await vscode.commands.executeCommand(item.command!.command, ...item.command!.arguments!);
      assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), js.uri.toString());
      // A same-named TS file that independently calls the route is kept until
      // the compiled JS explicitly names a map pointing at that source.
      await vscode.workspace.fs.writeFile(uri(tsPath), Buffer.from("fetch('/_wicker-test/fragment');"));
      ts = await vscode.workspace.openTextDocument(uri(tsPath));
      assert.equal((await tree.getChildren(leaf)).filter((node) => node.kind === 'script').length, 1);
      await eventually(async () => (await tree.getChildren(group)).filter((node) => node.kind === 'script').length === 2);
      const scriptIcons = await Promise.all((await tree.getChildren(group)).map(async (node) => ((await tree.getTreeItem(node)).iconPath as vscode.ThemeIcon).id));
      assert.equal(new Set(scriptIcons).size, 2, 'Independent JS and TS files have distinct icons');
      await vscode.workspace.fs.writeFile(uri(mapPath), Buffer.from(JSON.stringify({ version: 3,
        sources: ['wicker_test_controller.ts'], names: [], mappings: '' })));
      await replace(js, `${jsSource}\n//# sourceMappingURL=wicker_test_controller.js.map`);
      await eventually(async () => (await tree.getChildren(leaf)).some((node) => node.kind === 'script' && node.projectPath === tsPath));
      assert.equal((await tree.getChildren(group)).length, 1, 'Generated JS and its TS source collapse into one entry');
      // The map resolved the row without ever being indexed. Source maps are
      // the largest files a project has and nothing is parsed out of them, so
      // reading every one of them to open a project bought nothing; this is
      // what keeps them off that path.
      assert.equal(sessions.sessionFor({ uri: uri(mapPath) })?.frontendSources.index.get(mapPath), undefined,
        'a source map should be read on demand, not indexed');
      const preferred = (await tree.getChildren(leaf)).find((node) => node.kind === 'script')!;
      const preferredItem = await tree.getTreeItem(preferred);
      assert.ok(typeof preferredItem.tooltip === 'string' && preferredItem.tooltip.includes(JS));
      await vscode.commands.executeCommand(preferredItem.command!.command, ...preferredItem.command!.arguments!);
      assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), ts.uri.toString());
      await replace(page, '<p>No scripts here</p>');
      // The render sites stay: nothing about the page's own markup changes who
      // renders it. Only what it pulls in goes.
      assert.deepEqual((await tree.getChildren(leaf)).filter((node) => node.kind === 'script' || node.kind === 'style'), []);
      await vscode.window.showTextDocument(page);
      await vscode.commands.executeCommand(preferredItem.command!.command, ...preferredItem.command!.arguments!);
      assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), page.uri.toString(), 'Stale associations do not navigate');
      // Literal includes carry their bindings, with cycles bounded by file identity.
      await vscode.workspace.fs.writeFile(uri(includedPath), Buffer.from(`${pageSource}\n{% include '${TWIG.slice(10)}' %}`));
      await replace(page, `{% include '${includedPath.slice(10)}' %}`);
      await vscode.commands.executeCommand('wicker.reindex');
      await sessions.refreshAll();
      await eventually(async () => (await tree.getChildren(leaf)).filter((node) => node.kind === 'script').length === 1);
      assert.equal(leafIconName(await tree.getTreeItem(leaf)), 'template-leaf');
      await vscode.workspace.fs.delete(uri(mapPath));
      await eventually(async () => (await tree.getChildren(leaf)).some((node) => node.kind === 'script' && node.projectPath === JS));
    } finally {
      await replace(page, pageSource); await replace(js, jsSource);
      if (ts) { await vscode.window.showTextDocument(ts); await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor'); }
      await deleteDependencyFiles([uri(tsPath), uri(mapPath), uri(includedPath)]);
      tree.dispose(); sessions.dispose();
    }
  });
  test('creating and deleting a controller refreshes Stimulus without a manual rebuild', async () => {
    const added = uri('assets/controllers/wicker_added_controller.js');
    const position = await at(page, '<div data-controller="§">');
    try {
      await vscode.workspace.fs.writeFile(added, Buffer.from('export default class { run() {} }'));
      await eventually(async () => (await items(page, position)).some((item) => item.label === 'wicker-added'));
      await vscode.workspace.fs.delete(added);
      await eventually(async () => !(await items(page, position)).some((item) => item.label === 'wicker-added'));
    } finally { try { await vscode.workspace.fs.delete(added); } catch { /* Already removed. */ } }
  });
  test('saved PHP registration changes remove stale route navigation automatically', async () => {
    const position = await at(page, `{{ path('wicker_test_js§on') }}`);
    assert.ok((await definitions(page, position)).length);
    try {
      await replace(php, phpSource.replace("name: 'wicker_test_json'", "name: 'renamed'"));
      assert.ok(await php.save());
      await eventually(async () => (await definitions(page, position)).length === 0);
    } finally { await replace(php, phpSource); await php.save(); await vscode.commands.executeCommand('wicker.reindex'); }
  });
  test('asset() completes and opens mapped files, and importmap() offers only entrypoints', async () => {
    // The controller written by this suite lives under the configured root, so
    // the asset map should know it by its logical path.
    const logical = 'controllers/wicker_test_controller.js';

    const assetPosition = await at(page, `<link href="{{ asset('§') }}">`);
    await eventually(async () => (await items(page, assetPosition)).some((item) => item.label === logical));

    const opened = await definitions(page, await at(page, `<link href="{{ asset('${logical}§') }}">`));
    assert.equal(opened.length, 1);
    assert.ok(opened[0]!.targetUri.path.endsWith(JS), `expected ${JS}, got ${opened[0]!.targetUri.path}`);

    // An entrypoint is a key of importmap.php, not a logical path. Offering
    // logical paths here would suggest names importmap() cannot take.
    const entrypoint = await at(page, `{{ importmap('§') }}`);
    const offered = (await items(page, entrypoint)).map((item) => item.label);
    assert.ok(!offered.includes(logical), 'a logical asset path is not an entrypoint');
  });

  test('import specifiers navigate, by importmap alias and by relative path', async () => {
    const original = js.getText();
    try {
      // A relative specifier names a file directly; the peer controller this
      // suite writes sits beside the importing file.
      const relative = './wicker_peer_controller.ts';
      const withImport = `import peer from '${relative}';\n${original}`;
      await replace(js, withImport);
      const at = js.positionAt(withImport.indexOf(relative) + 2);
      const links = await definitions(js, at);
      assert.equal(links.length, 1);
      assert.ok(links[0]!.targetUri.path.endsWith(PEER), `expected ${PEER}, got ${links[0]!.targetUri.path}`);

      // Completion inside the quotes offers what importmap.php declares, which
      // is the only way a bare specifier can resolve at all.
      assert.ok((await items(js, at)).some((item) => item.label === '#fixture/peer'),
        'the importmap alias should be offered inside an import');

      // And the alias itself navigates. This is the form that replaces the
      // relative climb, so it has to reach the same file.
      const alias = '#fixture/peer';
      const withAlias = `import peer from '${alias}';\n${original}`;
      await replace(js, withAlias);
      const aliasLinks = await definitions(js, js.positionAt(withAlias.indexOf(alias) + 2));
      assert.equal(aliasLinks.length, 1);
      assert.ok(aliasLinks[0]!.targetUri.path.endsWith(PEER), `expected ${PEER}, got ${aliasLinks[0]!.targetUri.path}`);
    } finally {
      await replace(js, original);
    }
  });

  test('reports imports the browser could not resolve, and only those', async () => {
    const original = js.getText();
    const importDiags = (): vscode.Diagnostic[] => vscode.languages.getDiagnostics(js.uri)
      .filter((entry) => typeof entry.code === 'string' && entry.code.includes('import'));
    const messages = async (): Promise<string[]> => {
      await eventually(() => importDiags().length > 0);
      return importDiags().map((entry) => entry.message);
    };
    try {
      await replace(js, [
        `import a from './wicker_peer_controller.ts';`,   // relative, exists
        `import b from '#fixture/peer';`,                 // importmap alias
        `import c from '@hotwired/stimulus';`,            // importmap package
        `import d from './gone.js';`,                     // relative, no such asset
        `import e from './wicker_peer_controller';`,      // no file extension
        `import f from 'never-declared';`,                // in no importmap entry
        original,
      ].join('\n'));

      const found = await messages();
      // Named individually: the point is which ones are quiet, not the count.
      assert.ok(found.some((text) => text.includes('./gone.js')), 'a missing relative target');
      assert.ok(found.some((text) => text.includes('no file extension')), 'an extension-less relative import');
      assert.ok(found.some((text) => text.includes('never-declared')), 'a bare specifier in no entry');

      for (const quiet of ['./wicker_peer_controller.ts', '#fixture/peer', '@hotwired/stimulus']) {
        assert.ok(!found.some((text) => text.includes(`"${quiet}"`)), `${quiet} resolves and must not be reported`);
      }

      // An importmap.php that yields nothing has not been read, whatever the
      // reason. Treating it as a project that declares nothing marks every
      // bare specifier in the codebase as unresolvable.
      const importMap = uri('importmap.php');
      const declared = await vscode.workspace.fs.readFile(importMap);
      try {
        await vscode.workspace.fs.writeFile(importMap, Buffer.from('<?php\n// unreadable to this parser\n'));
        await vscode.commands.executeCommand('wicker.reindex');
        await eventually(async () => !(await messages()).some((text) => text.includes('never-declared')));
      } finally {
        await vscode.workspace.fs.writeFile(importMap, Buffer.from(declared));
        await vscode.commands.executeCommand('wicker.reindex');
      }
      await eventually(async () => (await messages()).some((text) => text.includes('never-declared')));
    } finally {
      await replace(js, original);
    }
  });

  /*
   * importmap.php is the whole import map only while Symfony's own reader
   * reads it. A project can replace asset_mapper.importmap.config_reader and
   * generate an entry for every file it authors, none of them ever written to
   * importmap.php, and then a specifier missing from the file says nothing
   * about what the browser is given. Reported from a real project, where
   * every such import carried a warning that the page disproved.
   */
  test('leaves bare imports alone where the project has a say in the import map', async () => {
    const original = js.getText();
    const services = uri('config/services.yaml');
    const decorator = uri('src/AssetMapper/WickerProbeImportMapReader.php');
    const reported = (): boolean => vscode.languages.getDiagnostics(js.uri)
      .some((entry) => entry.code === 'unknown-import-specifier' && entry.message.includes('#app/analytics/modal.js'));
    // One alias that names nothing, and one whose remainder is a mapped asset's logical path.
    const aliased = `import modal from '#app/analytics/modal.js';\nimport peer from '#app/controllers/wicker_peer_controller.ts';\n${original}`;
    const peerLinks = (): Promise<vscode.LocationLink[]> => definitions(js, js.positionAt(aliased.indexOf('#app/controllers') + 2));
    try {
      await replace(js, aliased);
      await eventually(() => reported());
      // Importmap.php is the whole map here, so following the alias would
      // invent a resolution the browser does not make.
      assert.equal((await peerLinks()).length, 0);

      // Replaced in configuration, which is how the project that reported it does it.
      await vscode.workspace.fs.writeFile(services, Buffer.from(
        'services:\n    asset_mapper.importmap.config_reader:\n        class: App\\AssetMapper\\AppImportMapConfigReader\n'));
      await vscode.commands.executeCommand('wicker.reindex');
      await eventually(() => !reported());
      const report = await vscode.commands.executeCommand<string>('wicker.showProjectInfo');
      assert.match(report ?? '', /config\/services\.yaml names asset_mapper\.importmap\.config_reader/);
      // The alias is in no file, so it is followed to the asset it names. That
      // is what lets the chain from an entrypoint reach everything it loads:
      // in such a project the authored files import each other this way.
      const links = await peerLinks();
      assert.equal(links.length, 1);
      assert.ok(links[0]!.targetUri.path.endsWith(PEER), `expected ${PEER}, got ${links[0]!.targetUri.path}`);

      // Giving every authored file an entry is what lets a page name its own
      // script as an entrypoint, beside the layout's, in the list importmap()
      // takes. The alias is followed from there too, or nothing the page
      // loads is ever reached.
      const listed = `{{ importmap(['app', '#app/controllers/wicker_peer_controller.ts']) }}`;
      await replace(page, listed);
      const entryLinks = await definitions(page, page.positionAt(listed.indexOf('#app/') + 2));
      assert.equal(entryLinks.length, 1);
      assert.ok(entryLinks[0]!.targetUri.path.endsWith(PEER), `expected ${PEER}, got ${entryLinks[0]!.targetUri.path}`);
      const opened = memorySessions();
      await opened.initialize();
      const tree = new ProjectTreeProvider(opened);
      try {
        const find = async (node: SidebarNode | undefined, depth = 0): Promise<SidebarNode | undefined> => {
          for (const child of await tree.getChildren(node)) {
            if (child.kind === 'template' && child.name === 'wicker_frontend_test.html.twig') { return child; }
            const found = depth < 6 ? await find(child, depth + 1) : undefined;
            if (found) { return found; }
          }
          return undefined;
        };
        const template = await find(undefined);
        assert.ok(template);
        const loaded = (await tree.getChildren(template)).flatMap((child) => child.kind === 'loaded' ? [child.projectPath] : []);
        assert.ok(loaded.includes('assets/app.js'), `the layout's entrypoint, among ${loaded.join(', ')}`);
        assert.ok(loaded.includes(PEER), `the page's own entrypoint, among ${loaded.join(', ')}`);
      } finally {
        tree.dispose();
        opened.dispose();
      }
      await vscode.workspace.fs.delete(services);
      await vscode.commands.executeCommand('wicker.reindex');
      await eventually(() => reported());

      // Decorated by attribute, which names the service in PHP and nowhere else.
      await vscode.workspace.fs.writeFile(decorator, Buffer.from(
        "<?php namespace App\\AssetMapper;\n#[AsDecorator(decorates: 'asset_mapper.importmap.config_reader')]\nclass WickerProbeImportMapReader {}\n"));
      await eventually(() => !reported());
    } finally {
      for (const file of [services, decorator]) { try { await vscode.workspace.fs.delete(file); } catch { /* never written */ } }
      try { await vscode.workspace.fs.delete(uri('src/AssetMapper'), { recursive: true }); } catch { /* never created */ }
      await replace(js, original);
      await vscode.commands.executeCommand('wicker.reindex');
      await vscode.commands.executeCommand('workbench.action.closePanel');
    }
  });

  /*
   * A template asks for a member by name and the controller declares it by
   * name, with nothing between them. When they disagree Stimulus attaches
   * nothing and says nothing, in the browser or anywhere else.
   */
  test('reports a binding no member answers, and a declaration no page fills', async () => {
    const problems = (document: vscode.TextDocument): vscode.Diagnostic[] =>
      vscode.languages.getDiagnostics(document.uri).filter((entry) => typeof entry.code === 'string' && entry.code.endsWith('stimulus-member'));
    const messages = (document: vscode.TextDocument): string => problems(document).map((entry) => entry.message).join('\n');

    // A target, a method and a value the controller does not declare.
    await replace(page, `<div {{ stimulus_controller('wicker-test') }} data-wicker-test-nickname-value="x">
      <output data-wicker-test-target="missing"></output>
      <button data-action="click->wicker-test#nope"></button>
    </div>`);
    await eventually(() => problems(page).length === 3);
    assert.match(messages(page), /does not declare "missing" in static targets/);
    assert.match(messages(page), /declares no nope\(\) method/);
    assert.match(messages(page), /does not declare "nickname" in static values/);
    assert.ok(problems(page).every((entry) => entry.severity === vscode.DiagnosticSeverity.Warning));

    // The bindings the fixture's own page writes all resolve, and a value
    // nothing sets is not reported: a value declares its own default.
    await replace(page, pageSource);
    await eventually(() => problems(page).length === 0 && problems(js).length === 0);

    // A target no page fills throws when the controller reads it, so it is
    // faded with a blue squiggle (Information + Unnecessary) where declared.
    await replace(js, jsSource.replace("['output']", "['output', 'orphan']"));
    await eventually(() => problems(js).length === 1);
    const unused = problems(js)[0]!;
    assert.match(unused.message, /No page binds the target "orphan"\. Reading it throws/);
    assert.equal(unused.severity, vscode.DiagnosticSeverity.Information);
    assert.deepEqual(unused.tags, [vscode.DiagnosticTag.Unnecessary]);
    assert.equal(js.getText(unused.range), 'orphan');

    // When the controller guards the member with has<Name>Target, the hint
    // drops the "Reading it throws" warning.
    await replace(js, jsSource.replace("['output']", "['output', 'orphan']")
      .replace('async refresh()', 'async refresh() { if (this.hasOrphanTarget) {} } //'));
    await eventually(() => problems(js).length === 1 && !problems(js)[0]!.message.includes('Reading it throws'));

    // HTML data-<controller>-<name>-class attributes bind static classes in
    // kebab-case and must not trigger false unused-stimulus-member hints.
    await replace(js, jsSource.replace("static targets = ['output'];",
      "static targets = ['output'];\n  static classes = ['loading', 'activeItem'];"));
    await replace(page, `${pageSource}\n<div data-controller="wicker-test" data-wicker-test-loading-class="opacity-50" data-wicker-test-active-item-class="bg-blue"></div>`);
    await eventually(() => problems(page).length === 0 && problems(js).length === 0);

    // Only direct members are read, so a controller built on a base class of
    // the project's own is left alone in both directions rather than called
    // wrong about members nothing here can see.
    await replace(js, jsSource.replace("['output']", "['output', 'orphan']").replace('extends Controller', 'extends BaseController'));
    await replace(page, `<div {{ stimulus_controller('wicker-test') }}><output data-wicker-test-target="missing"></output></div>`);
    await eventually(() => problems(js).length === 0 && problems(page).length === 0);
  });

  test('completes every part of an action descriptor, not just the method', async () => {
    const offers = async (marked: string): Promise<string[]> =>
      (await items(page, await at(page, marked))).map((item) => item.label as string);

    assert.ok((await offers('<button data-action="§->wicker-test#refresh"></button>')).includes('click'),
      'the event position should offer DOM events');
    assert.ok((await offers('<button data-action="keydown.§->wicker-test#refresh"></button>')).includes('enter'),
      'the key filter position should offer filters');
    assert.ok((await offers('<button data-action="scroll@§->wicker-test#refresh"></button>')).includes('window'),
      'the target position should offer window and document');
    assert.ok((await offers('<button data-action="click->wicker-test#refresh:§"></button>')).includes('prevent'),
      'the option position should offer action options');

    // The method position still resolves against the controller rather than
    // being taken over by the descriptor vocabularies.
    assert.ok((await offers('<button data-action="click->wicker-test#§"></button>')).includes('refresh'),
      'the method position should still offer controller actions');
  });

  test('connects a dispatched event to the action listening for it', async () => {
    const originalJs = js.getText();
    try {
      // Stimulus composes "<identifier>:<name>", so this controller emits
      // wicker-test:refreshed. Neither file mentions the other.
      await replace(js, jsSource.replace('async refresh()',
        "notify() { this.dispatch('refreshed'); }\n  async refresh()"));

      const eventPosition = await at(page, '<div data-action="§->wicker-test#refresh"></div>');
      await eventually(async () => (await items(page, eventPosition))
        .some((item) => item.label === 'wicker-test:refreshed'));

      const listening = await at(page, '<div data-action="wicker-test:refreshed§->wicker-test#refresh"></div>');
      const links = await definitions(page, listening);
      assert.equal(links.length, 1, 'the composed event name should open its dispatch call');
      assert.ok(links[0]!.targetUri.path.endsWith(JS), `expected ${JS}, got ${links[0]!.targetUri.path}`);
    } finally {
      await replace(js, originalJs);
    }
  });

  test('completes and navigates the properties Stimulus generates', async () => {
    const original = js.getText();
    try {
      const withClasses = jsSource
        .replace('static targets', "static classes = ['busy'];\n  static targets")
        .replace('async refresh()', 'use() { this.\n  }\n  async refresh()');
      await replace(js, withClasses);
      const caret = js.positionAt(withClasses.indexOf('this.\n') + 5);

      // Declared nowhere: Stimulus creates these at runtime, so no other tool
      // in the editor knows they exist.
      const offered = (await items(js, caret)).map((item) => item.label as string);
      for (const generated of ['outputTarget', 'hasOutputTarget', 'urlValue', 'busyClass', 'hasBusyClass']) {
        assert.ok(offered.includes(generated), `${generated} should be offered after this.`);
      }

      // And each one leads back to the declaration it was generated from.
      const marked = withClasses.replace('this.\n', 'this.busyClass;\n');
      await replace(js, marked);
      const links = await definitions(js, js.positionAt(marked.indexOf('this.busyClass') + 7));
      assert.equal(links.length, 1);
      assert.equal(js.getText(links[0]!.targetRange), 'busy');
    } finally {
      await replace(js, original);
    }
  });

  test('shows a value type and default where the template binds it', async () => {
    const original = js.getText();
    try {
      await replace(js, jsSource.replace('static values = { url: String, itemCount: Number };',
        'static values = { url: String, itemCount: { type: Number, default: 5 } };'));

      const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
        'vscode.executeHoverProvider', page.uri, await at(page,
          '<div data-wicker-test-item-c§ount-value="3"></div>'));
      const text = hovers.flatMap((hover) => hover.contents)
        .map((content) => typeof content === 'string' ? content : content.value).join('\n');

      // The type decides what this.itemCountValue is, and the default is what
      // it holds when the template binds nothing. Neither is visible here.
      assert.match(text, /Number/);
      assert.match(text, /default 5/);
    } finally {
      await replace(js, original);
    }
  });

  /*
   * A controller's own stylesheet is reached through the binding in the
   * markup: the template names the controller, the controller imports the CSS,
   * and no template mentions the file at all.
   */
  test('lists a stylesheet a bound Stimulus controller imports', async () => {
    const sheet = 'assets/controllers/wicker_test_controller.css';
    const sessions = memorySessions();
    const tree = new ProjectTreeProvider(sessions);
    try {
      await vscode.workspace.fs.writeFile(uri(sheet), Buffer.from('.widget { color: red }'));
      await replace(js, `import './wicker_test_controller.css';\n${jsSource}`);
      await sessions.initialize();
      const leaf = { kind: 'template' as const, name: TWIG.slice(10),
        root: (await tree.getChildren()).find((node) => node.root.toString() === uri('').toString())!.root };
      await eventually(async () => (await tree.getChildren(leaf))
        .some((node) => node.kind === 'style' && node.projectPath === sheet));
      const style = (await tree.getChildren(leaf)).find((node) => node.kind === 'style' && node.projectPath === sheet)!;
      assert.match(tooltipOf(await tree.getTreeItem(style)), /Stimulus wicker-test/);
    } finally {
      await replace(js, jsSource);
      try { await vscode.workspace.fs.delete(uri(sheet)); } catch { /* never written */ }
      tree.dispose(); sessions.dispose();
    }
  });

  test('lists the stylesheets a template links, following its layout', async () => {
    const original = page.getText();
    const sessions = memorySessions();
    await sessions.initialize();
    const tree = new ProjectTreeProvider(sessions);
    try {
      // The entrypoint route only: no asset() link, no direct mention of CSS,
      // which is how a real AssetMapper layout is written.
      await replace(page, `{{ importmap('app') }}`);
      await eventually(() => true);

      const find = async (node: SidebarNode | undefined, depth = 0): Promise<SidebarNode | undefined> => {
        for (const child of await tree.getChildren(node)) {
          if (child.kind === 'template' && child.name === 'wicker_frontend_test.html.twig') { return child; }
          const found = depth < 6 ? await find(child, depth + 1) : undefined;
          if (found) { return found; }
        }
        return undefined;
      };
      const template = await find(undefined);
      assert.ok(template, 'the edited template should appear in the tree');

      const styles = (await tree.getChildren(template)).filter((child) => child.kind === 'style');
      // theme.css is named in no template and no script: it is reached only by
      // app.css importing it, which is the common shape and the easy one to
      // miss. print.css is reached by a bare @import, which only the asset map
      // resolves, so it also pins which mechanism a stylesheet's specifiers use.
      assert.deepEqual(styles.map((style) => style.kind === 'style' ? style.projectPath : ''),
        ['assets/styles/app.css', 'assets/styles/print.css', 'assets/styles/theme.css']);
      assert.match(tooltipOf(await tree.getTreeItem(styles[0]!)), /through the app entrypoint/);
    } finally {
      tree.dispose();
      sessions.dispose();
      await replace(page, original);
    }
  });

  test('explains a binding in the project\'s own names', async () => {
    const hoverText = (marked: string): Promise<string> => hoverTextOf(page, marked);

    // The sentence the sprint asks for: each half of a binding names the
    // other, so the connection reads without opening the file.
    assert.match(await hoverText('<button data-action="click->wicker-test#refr§esh"></button>'),
      /A click on this element calls refresh\(\) in wicker_test_controller\.js/);

    // A descriptor naming no event relies on the element's default, and the
    // sentence says which event that is rather than leaving it to be looked
    // up. Where the element has no default, it stays unnamed.
    assert.match(await hoverText('<button data-action="wicker-test#refr§esh"></button>'),
      /default event, click, calls refresh\(\)/);
    assert.match(await hoverText('<div data-action="wicker-test#refr§esh"></div>'),
      /This element's default event calls refresh\(\)/);

    assert.match(await hoverText('<output data-wicker-test-target="out§put"></output>'),
      /reads this element as this\.outputTarget/);

    assert.match(await hoverText(`{{ stimulus_controller('wicker-test', {u§rl: 'x'}) }}`),
      /Sets this\.urlValue/);
  });

  test('completes, explains and checks the parameters a route call passes', async () => {
    const hoverText = (marked: string): Promise<string> => hoverTextOf(page, marked);
    const parameters = async (marked: string): Promise<Map<string, string | undefined>> => {
      const position = await at(page, marked);
      return new Map((await items(page, position)).filter((item) => item.detail?.startsWith('Route parameter'))
        .map((item) => [typeof item.label === 'string' ? item.label : item.label.label, item.detail]));
    };
    const offered = await parameters(`{{ path('wicker_test_show', { § }) }}`);
    assert.equal(offered.get('id'), 'Route parameter · required');
    assert.equal(offered.get('page'), 'Route parameter · optional, default 1');
    // A key already passed is not offered again, and a value is not a key.
    assert.deepEqual([...(await parameters(`{{ path('wicker_test_show', {id: 1, § }) }}`)).keys()], ['page']);
    assert.deepEqual([...(await parameters(`{{ path('wicker_test_show', {id: it§em.id}) }}`)).keys()], []);
    // Hover on the route lists its placeholders; on a key, what the key fills.
    assert.match(await hoverText(`{{ path('wicker_test_s§how') }}`), /\*\*Parameters:\*\* `\{id\} \(d\+\)`, `\{page\} = 1`/);
    assert.match(await hoverText(`{{ path('wicker_test_show', {i§d: 1}) }}`), /Fills \{id\} in \/_wicker-test\/items\/\{id\}\/\{page\}, which must match d\+/);
    assert.match(await hoverText(`{{ path('wicker_test_show', {so§rt: 1}) }}`), /appended to the URL as a query string/);

    // A call leaving out a required placeholder is reported, as is a route
    // nothing registers; a default, a variable and a filtered hash are not.
    const codes = (): unknown[] => vscode.languages.getDiagnostics(page.uri).map((entry) => entry.code)
      .filter((code) => code === 'missing-route-parameter' || code === 'unknown-route');
    await replace(page, `{{ path('wicker_test_show') }} {{ url('nope') }}`);
    await until(() => codes().length === 2, 'a missing parameter and an unknown route should be reported');
    const missing = vscode.languages.getDiagnostics(page.uri).find((entry) => entry.code === 'missing-route-parameter');
    assert.ok(missing);
    assert.match(missing.message, /needs \{id\}/);
    assert.ok(!missing.message.includes('{page}'), 'a placeholder with a default is not required');
    await replace(page, `{{ path('wicker_test_show', {id: 1}) }} {{ path('wicker_test_show', params) }} {{ path('wicker_test_show', {id: 1}|merge(extra)) }}`);
    await until(() => codes().length === 0, 'a passed, dynamic or filtered argument is not reported');
  });

  test('answers redirectToRoute() and generateUrl() in PHP the way it answers path()', async () => {
    const inClass = (body: string): string => phpSource.replace('  public function aaa()', `  ${body}\n  public function aaa()`);
    const detailsAt = async (body: string, prefix: string): Promise<Map<string, string | undefined>> => {
      const position = await at(php, inClass(body));
      return new Map((await items(php, position)).filter((item) => item.detail?.startsWith(prefix))
        .map((item) => [typeof item.label === 'string' ? item.label : item.label.label, item.detail]));
    };
    try {
      // The route name completes, with the route itself as the detail; only
      // routes with an action in the project are offered, as in Twig.
      assert.equal((await detailsAt(`public function go() { return $this->redirectToRoute('wicker_test_§'); }`, 'GET ')).get('wicker_test_fragment'),
        'GET /_wicker-test/fragment');
      const keys = await detailsAt(`public function go() { return $this->generateUrl('wicker_test_show', ['§']); }`, 'Route parameter');
      assert.equal(keys.get('id'), 'Route parameter · required');
      assert.equal(keys.get('page'), 'Route parameter · optional, default 1');
      assert.deepEqual([...(await detailsAt(`public function go() { return $this->generateUrl('wicker_test_show', ['id' => 1, '§']); }`, 'Route parameter')).keys()], ['page']);
      assert.deepEqual([...(await detailsAt(`public function go() { return $this->generateUrl('wicker_test_show', ['id' => §]); }`, 'Route parameter')).keys()], []);
      assert.match(await hoverTextOf(php, inClass(`public function go() { return $this->redirectToRoute('wicker_test_s§how'); }`)),
        /\*\*Parameters:\*\* `\{id\} \(d\+\)`, `\{page\} = 1`/);
      assert.match(await hoverTextOf(php, inClass(`public function go() { return $this->redirectToRoute('wicker_test_show', ['i§d' => 1]); }`)), /Fills \{id\}/);

      const codes = (): unknown[] => vscode.languages.getDiagnostics(php.uri).map((entry) => entry.code)
        .filter((code) => code === 'missing-route-parameter' || code === 'unknown-route');
      await replace(php, inClass(`public function go() { $this->generateUrl('nope'); return $this->redirectToRoute('wicker_test_show'); }`));
      await until(() => codes().length === 2, 'a missing parameter and an unknown route should be reported in PHP');
      await replace(php, inClass(`public function go() { return $this->redirectToRoute('wicker_test_show', $params); }`));
      await until(() => codes().length === 0, 'a variable array cannot be checked');
    } finally {
      await replace(php, phpSource);
    }
  });

  test('offers to write the member a binding is already asking for', async () => {
    const original = js.getText();
    const fixes = async (marked: string): Promise<vscode.CodeAction[]> => {
      const position = await at(page, marked);
      return (await vscode.commands.executeCommand<vscode.CodeAction[]>(
        'vscode.executeCodeActionProvider', page.uri, new vscode.Range(position, position))) ?? [];
    };
    try {
      // A binding to a method that does not exist attaches no listener and
      // reports nothing, so the page silently does nothing at all.
      const missing = await fixes('<button data-action="click->wicker-test#save§Draft"></button>');
      const add = missing.find((action) => action.title === 'Add saveDraft() to this controller');
      assert.ok(add, `expected an add action, got ${missing.map((a) => a.title).join(', ') || 'none'}`);

      assert.ok(await vscode.workspace.applyEdit(add.edit!));
      const written = (await vscode.workspace.openTextDocument(uri(JS))).getText();
      assert.match(written, /saveDraft\(event\) \{/);
      // Written inside the class, not after it.
      assert.ok(written.lastIndexOf('saveDraft') < written.lastIndexOf('}'), 'the method belongs inside the class');

      // A binding that already resolves needs no action.
      const resolved = await fixes('<button data-action="click->wicker-test#refr§esh"></button>');
      assert.ok(!resolved.some((action) => action.title.startsWith('Add refresh')));
    } finally {
      await replace(js, original);
    }
  });

  test('declares an outlet, types a stub for TypeScript, and connects two controllers', async () => {
    const originals = { js: js.getText(), peer: peer.getText() };
    const fixes = async (marked: string): Promise<vscode.CodeAction[]> => {
      const position = await at(page, marked);
      return (await vscode.commands.executeCommand<vscode.CodeAction[]>(
        'vscode.executeCodeActionProvider', page.uri, new vscode.Range(position, position))) ?? [];
    };
    try {
      // An outlet attribute names its controller as a prefix of its own name,
      // and the declaration it needs goes in that controller.
      const outlet = await fixes('<div data-controller="wicker-test" data-wicker-test-wicker-p§eer-outlet="#peer"></div>');
      const declare = outlet.find((action) => action.title === 'Declare static outlets with wicker-peer');
      assert.ok(declare, `expected an outlet declaration, got ${outlet.map((a) => a.title).join(', ') || 'none'}`);
      assert.ok(await vscode.workspace.applyEdit(declare.edit!));
      assert.match(js.getText(), /static outlets = \['wicker-peer'\];/);

      // A TypeScript controller gets a typed parameter.
      const typed = await fixes('<button data-action="click->wicker-peer#bu§mp"></button>');
      const stub = typed.find((action) => action.title === 'Add bump() to this controller');
      assert.ok(stub, `expected a stub, got ${typed.map((a) => a.title).join(', ') || 'none'}`);
      assert.ok(await vscode.workspace.applyEdit(stub.edit!));
      assert.match(peer.getText(), /bump\(event: Event\) \{/);

      // Connecting writes both halves: the binding on the element and the
      // declaration in the controller.
      await replace(js, originals.js);
      const offered = await fixes('<div data-controller="wicker-te§st"></div>');
      const connect = offered.find((action) => action.title.startsWith('Connect wicker-test to another controller'));
      assert.ok(connect?.command, `expected a connect action, got ${offered.map((a) => a.title).join(', ') || 'none'}`);
      assert.equal(await vscode.commands.executeCommand(connect.command.command, ...connect.command.arguments!, 'wicker-peer'), true);
      assert.match(page.getText(), /data-controller="wicker-test" data-wicker-test-wicker-peer-outlet="\[data-controller~='wicker-peer'\]"/);
      assert.match(js.getText(), /static outlets = \['wicker-peer'\];/);
      // The declaration opened beside the template; put the layout back.
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      // A preceding `data-action="click->..."` must not trick connectOutlet into writing a duplicate outlet attribute.
      const withAction = await fixes('<div data-controller="wicker-te§st" data-action="click->wicker-test#refresh" data-wicker-test-wicker-peer-outlet=".peer"></div>');
      const connectWithAction = withAction.find((action) => action.title.startsWith('Connect wicker-test to another controller'));
      assert.ok(connectWithAction?.command);
      assert.equal(await vscode.commands.executeCommand(connectWithAction.command.command, ...connectWithAction.command.arguments!, 'wicker-peer'), true);
      assert.equal(page.getText().match(/data-wicker-test-wicker-peer-outlet=/g)?.length, 1);
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      // The helper form also connects through an outlet, rewriting the
      // stimulus_controller() call and declaring static outlets in the controller.
      await replace(js, originals.js);
      const helper = await fixes(`<div {{ stimulus_controller('wicker-te§st') }}></div>`);
      const helperConnect = helper.find((action) => action.title.startsWith('Connect wicker-test to another controller'));
      assert.ok(helperConnect?.command, `expected helper connect action, got ${helper.map((a) => a.title).join(', ') || 'none'}`);
      assert.equal(await vscode.commands.executeCommand(helperConnect.command.command, ...helperConnect.command.arguments!, 'wicker-peer'), true);
      assert.ok(page.getText().includes("'wicker-peer': \"[data-controller~='wicker-peer']\""));
      assert.match(js.getText(), /static outlets = \['wicker-peer'\];/);
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    } finally {
      await replace(js, originals.js);
      await replace(peer, originals.peer);
    }
  });

  test('adds the extension a relative import is missing', async () => {
    const original = js.getText();
    try {
      await replace(js, `${jsSource}\nimport './wicker_peer_controller';\n`);
      const reported = (): vscode.Diagnostic | undefined =>
        vscode.languages.getDiagnostics(js.uri).find((entry) => entry.code === 'unmapped-import');
      await until(() => reported() !== undefined, 'the missing extension should be reported');
      const offered = (await vscode.commands.executeCommand<vscode.CodeAction[]>(
        'vscode.executeCodeActionProvider', js.uri, reported()!.range)) ?? [];
      const add = offered.find((action) => action.title === 'Add .ts to the import');
      assert.ok(add, `expected the extension fix, got ${offered.map((a) => a.title).join(', ') || 'none'}`);
      assert.ok(await vscode.workspace.applyEdit(add.edit!));
      assert.match(js.getText(), /import '\.\/wicker_peer_controller\.ts';/);
    } finally {
      await replace(js, original);
    }
  });

  test('registers a missing local bare specifier in importmap.php and highlights resolved Twig Stimulus links', async () => {
    const originalJs = js.getText();
    const originalPage = page.getText();
    const importMapUri = uri('importmap.php');
    const originalImportMap = await vscode.workspace.fs.readFile(importMapUri);
    try {
      // 1. Missing bare specifier matching a local mapped asset offers Quick Fix to edit importmap.php.
      await replace(js, `${jsSource}\nimport '#app/controllers/wicker_test_controller';\n`);
      const bareDiag = (): vscode.Diagnostic | undefined =>
        vscode.languages.getDiagnostics(js.uri).find((entry) => entry.code === 'unknown-import-specifier');
      await until(() => bareDiag() !== undefined, 'missing bare specifier should be reported');
      const offered = (await vscode.commands.executeCommand<vscode.CodeAction[]>(
        'vscode.executeCodeActionProvider', js.uri, bareDiag()!.range, vscode.CodeActionKind.QuickFix.value)) ?? [];
      const register = offered.find((action) => action.title.includes('importmap.php') && action.title.includes('wicker_test_controller'));
      assert.ok(register?.edit, `expected importmap.php quick fix, got ${offered.map((a) => a.title).join(', ') || 'none'}`);
      assert.ok(await vscode.workspace.applyEdit(register.edit));
      const importMapDoc = await vscode.workspace.openTextDocument(importMapUri);
      assert.ok(importMapDoc.getText().includes("'#app/controllers/wicker_test_controller'"));
      assert.ok(importMapDoc.getText().includes('./assets/controllers/wicker_test_controller.js'));
      // Unsaved importmap.php edit clears the missing bare specifier squiggle immediately.
      await until(() => bareDiag() === undefined, 'unsaved importmap.php quick fix should clear bare import diagnostic');
      await vscode.window.showTextDocument(importMapDoc);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');

      // 2. Logical CSS class hover explains logical slot and emits valid camelCase JS properties for dashed names.
      await replace(js, jsSource.replace("static targets = ['output'];", "static targets = ['output'];\n  static classes = ['loading', 'no-results'];"));
      const markup = `<div {{ stimulus_controller('wicker-test', {}, { loading: 'opacity-50', 'no-results': 'hidden' }) }} data-action="click->wicker-test#refresh"><output data-wicker-test-target="output"></output><span data-wicker-test-target="missing"></span><a href="{{ path('wicker_test_json') }}">API</a></div>`;
      await replace(page, markup);
      const classHover = await hoverTextOf(page, markup.replace('loading', 'load§ing'));
      assert.match(classHover, /logical Stimulus CSS class slot/);
      assert.match(classHover, /hasLoadingClass/);
      const dashedClassHover = await hoverTextOf(page, markup.replace('no-results', 'no-res§ults'));
      assert.match(dashedClassHover, /this\.noResultsClass/);
      assert.match(dashedClassHover, /this\.hasNoResultsClass/);

      // 3. Semantic highlighting colours resolved Stimulus controller, declared members, and resolved route,
      //    while leaving undeclared Stimulus members uncoloured.
      await replace(page, markup);
      const semTokens = await vscode.commands.executeCommand<vscode.SemanticTokens | undefined>(
        'vscode.provideDocumentSemanticTokens', page.uri);
      assert.ok(semTokens && semTokens.data.length >= 20, 'expected semantic tokens for Twig Stimulus & route links');
      const tokenRanges: vscode.Range[] = [];
      let line = 0;
      let char = 0;
      for (let i = 0; i + 4 < semTokens.data.length; i += 5) {
        const dLine = semTokens.data[i]!;
        const dStart = semTokens.data[i + 1]!;
        const len = semTokens.data[i + 2]!;
        line += dLine;
        char = dLine === 0 ? char + dStart : dStart;
        tokenRanges.push(new vscode.Range(line, char, line, char + len));
      }
      const posOf = (needle: string): vscode.Position => page.positionAt(page.getText().indexOf(needle) + 2);
      assert.ok(tokenRanges.some((r) => r.contains(posOf('wicker-test'))), 'resolved Stimulus controller should be highlighted');
      assert.ok(tokenRanges.some((r) => r.contains(posOf('loading'))), 'declared Stimulus class should be highlighted');
      assert.ok(tokenRanges.some((r) => r.contains(posOf('refresh'))), 'declared Stimulus action should be highlighted');
      assert.ok(tokenRanges.some((r) => r.contains(posOf('"output"'))), 'declared Stimulus target should be highlighted');
      assert.ok(tokenRanges.some((r) => r.contains(posOf('wicker_test_json'))), 'resolved route should be highlighted');
      assert.ok(!tokenRanges.some((r) => r.contains(posOf('missing'))), 'undeclared Stimulus target must stay unhighlighted');

      // 4. DocumentHighlightProvider links all bindings belonging to a Stimulus controller in Twig.
      const highlights = await vscode.commands.executeCommand<vscode.DocumentHighlight[]>(
        'vscode.executeDocumentHighlights', page.uri, posOf('wicker-test'));
      assert.ok((highlights?.length ?? 0) >= 4, `expected controller mount + linked bindings highlighted, got ${highlights?.length ?? 0}`);
    } finally {
      await vscode.workspace.fs.writeFile(importMapUri, originalImportMap);
      await replace(js, originalJs);
      await replace(page, originalPage);
      await vscode.commands.executeCommand('wicker.reindex');
    }
  });

  test('explains a binding that connects to nothing', async () => {
    const hoverText = (marked: string): Promise<string> => hoverTextOf(page, marked);

    // Stimulus reports none of this. An unknown method, target or controller
    // all fail the same silent way, so naming which one it is is the whole
    // value.
    assert.match(await hoverText('<button data-action="click->wicker-test#save§Draft"></button>'),
      /declares no saveDraft\(\) method.*attaches no listener/s);

    assert.match(await hoverText('<output data-wicker-test-target="dr§aft"></output>'),
      /does not declare "draft" in static targets/);

    assert.match(await hoverText('<div data-controller="no-such-con§troller"></div>'),
      /No controller named "no-such-controller" is registered/);

    // A binding that does resolve must keep explaining what it connects to,
    // not why it failed.
    const working = await hoverText('<button data-action="click->wicker-test#refr§esh"></button>');
    assert.match(working, /calls refresh\(\)/);
    assert.ok(!/declares no/.test(working));
  });

  test('connects a callback to the declaration that makes Stimulus call it', async () => {
    const original = js.getText();
    try {
      const withCallbacks = jsSource.replace('async refresh()',
        'urlValueChanged() {}\n  outputTargetConnected() {}\n  strayValueChanged() {}\n  async refresh()');
      await replace(js, withCallbacks);

      // Nothing in the project calls these; Stimulus finds them by name.
      // The built-in JavaScript provider answers here too and definitions
      // merge, so the declaration has to be present rather than alone.
      const targets = async (marker: string): Promise<string[]> =>
        (await definitions(js, js.positionAt(withCallbacks.indexOf(marker) + 2)))
          .map((link) => js.getText(link.targetRange));

      assert.ok((await targets('urlValueChanged')).includes('url'), 'the value declaration');
      assert.ok((await targets('outputTargetConnected')).includes('output'), 'the target declaration');

      // A callback naming nothing declared may belong to an inherited
      // declaration, which this parser cannot see, so it claims nothing.
      assert.ok(!(await targets('strayValueChanged')).includes('stray'), 'no declaration to claim');
    } finally {
      await replace(js, original);
    }
  });

  test('navigates what a stylesheet points at', async () => {
    const sheet = await vscode.workspace.openTextDocument(uri('assets/styles/app.css'));
    const original = sheet.getText();
    try {
      // AssetMapper rewrites both forms when it serves the file, so a path
      // resolving to nothing is a missing import or image with no error.
      const text = `@import './theme.css';\na { background: url('./theme.css#top'); }`;
      await replace(sheet, text);

      const atImport = await definitions(sheet, sheet.positionAt(text.indexOf('./theme.css') + 3));
      assert.equal(atImport.length, 1);
      assert.ok(atImport[0]!.targetUri.path.endsWith('assets/styles/theme.css'));

      // A fragment addresses part of the same file and must not stop it
      // resolving.
      const atUrl = await definitions(sheet, sheet.positionAt(text.lastIndexOf('./theme.css') + 3));
      assert.equal(atUrl.length, 1);
      assert.ok(atUrl[0]!.targetUri.path.endsWith('assets/styles/theme.css'));
    } finally {
      await replace(sheet, original);
      await vscode.window.showTextDocument(sheet);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });

  test('explains an action parameter, which declares nothing anywhere', async () => {
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
      'vscode.executeHoverProvider', page.uri, await at(page,
        '<button data-wicker-test-item-i§d-param="7"></button>'));
    const text = hovers.flatMap((hover) => hover.contents)
      .map((content) => typeof content === 'string' ? content : content.value).join('\n')
      .replaceAll('\\', '').replaceAll('&nbsp;', ' ');

    // The name is invented in the template and read in the handler, with
    // nothing connecting the two, so saying what it becomes is all there is.
    assert.match(text, /event\.params\.itemId/);
  });

  test('makes the loading chain explorable one import at a time', async () => {
    const original = page.getText();
    const sessions = memorySessions();
    await sessions.initialize();
    const tree = new ProjectTreeProvider(sessions);
    try {
      await replace(page, `{{ importmap('app') }}`);
      await eventually(() => true);

      const find = async (node: SidebarNode | undefined, depth = 0): Promise<SidebarNode | undefined> => {
        for (const child of await tree.getChildren(node)) {
          if (child.kind === 'template' && child.name === 'wicker_frontend_test.html.twig') { return child; }
          const found = depth < 6 ? await find(child, depth + 1) : undefined;
          if (found) { return found; }
        }
        return undefined;
      };
      const template = await find(undefined);
      assert.ok(template);

      // Step one: the entrypoint the template names.
      const entry = (await tree.getChildren(template)).find((child) =>
        child.kind === 'loaded' && child.projectPath === 'assets/app.js');
      assert.ok(entry, 'the entrypoint should head the chain');
      assert.match(tooltipOf(await tree.getTreeItem(entry)), /importmap\('app'\)/);

      // Step two: what that file imports, named in no template.
      const imported = await tree.getChildren(entry);
      assert.deepEqual(imported.map((child) => child.kind === 'loaded' ? child.projectPath : ''),
        ['assets/styles/app.css']);
      assert.match(tooltipOf(await tree.getTreeItem(imported[0]!)), /imported by app\.js/);

      // Step three: a stylesheet's own imports keep going, relative and bare
      // alike, the bare one resolved as a logical asset path.
      const deeper = await tree.getChildren(imported[0]);
      assert.deepEqual(deeper.map((child) => child.kind === 'loaded' ? child.projectPath : ''),
        ['assets/styles/print.css', 'assets/styles/theme.css']);
    } finally {
      tree.dispose();
      sessions.dispose();
      await replace(page, original);
    }
  });

  test('offers to create a controller a template binds but nothing registers', async () => {
    const created = uri('assets/controllers/user_card_controller.js');
    const fixes = async (marked: string): Promise<vscode.CodeAction[]> => {
      const position = await at(page, marked);
      return (await vscode.commands.executeCommand<vscode.CodeAction[]>(
        'vscode.executeCodeActionProvider', page.uri, new vscode.Range(position, position))) ?? [];
    };
    try {
      // Stimulus names the file from the identifier, so where it belongs is
      // not a guess: user-card becomes user_card_controller.js.
      const offered = await fixes('<div data-controller="user-c§ard"></div>');
      const create = offered.find((action) =>
        action.title === 'Create assets/controllers/user_card_controller.js');
      assert.ok(create, `expected a create action, got ${offered.map((a) => a.title).join(', ') || 'none'}`);

      assert.ok(await vscode.workspace.applyEdit(create.edit!));
      const written = (await vscode.workspace.openTextDocument(created)).getText();
      assert.match(written, /extends Controller/);

      // A controller that is registered needs nothing.
      const registered = await fixes('<div data-controller="wicker-t§est"></div>');
      assert.ok(!registered.some((action) => action.title.startsWith('Create assets/controllers/wicker_test')));
    } finally {
      try {
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(created));
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
        await vscode.workspace.fs.delete(created);
      } catch { /* Never created, so nothing to remove. */ }
    }
  });

  test('nested Twig bindings cannot supply JSON fields to the parent project', async () => {
    const nested = await vscode.workspace.openTextDocument(uri('nested-app/templates/task/_row.html.twig'));
    const original = nested.getText();
    try {
      await replace(page, '');
      await replace(nested, pageSource);
      const position = js.positionAt(js.getText().indexOf('data.message') + 7);
      assert.ok(!(await items(js, position)).some((item) => item.detail?.startsWith('JSON response')));
    } finally {
      await replace(nested, original);
      await vscode.window.showTextDocument(nested);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });

  test('does not report AssetMapper import diagnostics on scripts outside configured asset roots', async () => {
    const toolingUri = uri('tests/wicker_tooling_probe.js');
    const jsOriginal = js.getText();
    let toolingDoc: vscode.TextDocument | undefined;
    try {
      await vscode.workspace.fs.writeFile(toolingUri, Buffer.from("import test from 'node:test';\nimport './helper';\n"));
      toolingDoc = await vscode.workspace.openTextDocument(toolingUri);
      // Confirm AssetMapper import checks are active on a mapped asset first.
      await replace(js, `${jsOriginal}\nimport 'no-such-importmap-pkg';\n`);
      await until(() => vscode.languages.getDiagnostics(js.uri).some((entry) => entry.code === 'unknown-import-specifier'),
        'mapped assets should still report missing importmap entries');
      // Outside configured asset roots, Node/bundler scripts stay quiet.
      const toolingImportDiags = vscode.languages.getDiagnostics(toolingDoc.uri)
        .filter((entry) => entry.code === 'unknown-import-specifier' || entry.code === 'unmapped-import');
      assert.deepEqual(toolingImportDiags, []);
    } finally {
      await replace(js, jsOriginal);
      if (toolingDoc !== undefined) {
        await vscode.window.showTextDocument(toolingDoc);
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      }
      try { await vscode.workspace.fs.delete(toolingUri); } catch { /* Already absent. */ }
    }
  });

  test('normalizes StimulusBundle helper names, action params, JS self-emitted targets, and PHP FormType bindings', async () => {
    const formUri = uri('src/Form/WickerStimulusFormType.php');
    let formDoc: vscode.TextDocument | undefined;
    try {
      const normalizedTpl = `<div {{ stimulus_controller('wicker_test', { item_count: 5 }) }}>
  <output {{ stimulus_target('wicker_test', 'output') }}></output>
  <button {{ stimulus_action('wicker_test', 'refresh', 'click', { item_id: 7 }) }}></button>
</div>`;
      await replace(page, normalizedTpl);
      const ctrlHover = await hoverTextOf(page, normalizedTpl.replace("'wicker_test'", "'wicker_t§est'"));
      assert.match(ctrlHover, /Stimulus controller/);
      const valueHover = await hoverTextOf(page, normalizedTpl.replace('item_count', 'item_§count'));
      assert.match(valueHover, /Stimulus value · wicker-test/);
      const paramHover = await hoverTextOf(page, normalizedTpl.replace('item_id', 'item_§id'));
      assert.match(paramHover, /event\.params\.itemId/);
      await replace(page, normalizedTpl);
      await until(() => vscode.languages.getDiagnostics(page.uri)
        .filter((d) => d.code === 'unknown-stimulus-member').length === 0,
      'normalized StimulusBundle helper bindings should produce no unknown-member warnings');

      // Self-emitted JS markup targets and PHP FormType attributes count as bound targets.
      await vscode.workspace.fs.writeFile(formUri, Buffer.from(
        "<?php\nnamespace App\\Form;\nclass WickerStimulusFormType {\n" +
        "  public function buildForm() { return ['attr' => ['data-wicker-test-target' => 'phpBound']]; }\n" +
        "}\n",
      ));
      formDoc = await vscode.workspace.openTextDocument(formUri);
      await replace(js, `import { Controller } from '@hotwired/stimulus';
export default class extends Controller {
  static targets = ['output', 'dynamicEl', 'phpBound'];
  static values = { url: String, itemCount: Number };
  async refresh() {
    const html = \`<span data-wicker-test-target="dynamicEl"></span>\`;
    this.outputTarget.innerHTML = html;
  }
}`);
      // Force diagnostics to settle with an unused target first, then verify only that one fires.
      await replace(js, `import { Controller } from '@hotwired/stimulus';
export default class extends Controller {
  static targets = ['output', 'dynamicEl', 'phpBound', 'trulyUnused'];
  static values = { url: String, itemCount: Number };
  async refresh() {
    const html = \`<span data-wicker-test-target="dynamicEl"></span>\`;
    this.outputTarget.innerHTML = html;
  }
}`);
      await until(() => vscode.languages.getDiagnostics(js.uri)
        .some((d) => d.code === 'unused-stimulus-member' && d.message.includes('trulyUnused')),
      'trulyUnused target should be reported while JS self-emitted and PHP FormType targets stay bound');
      const unusedMessages = vscode.languages.getDiagnostics(js.uri)
        .filter((d) => d.code === 'unused-stimulus-member')
        .map((d) => d.message);
      assert.equal(unusedMessages.length, 1, `Expected only trulyUnused hint, got: ${unusedMessages.join('; ')}`);
    } finally {
      await replace(js, jsSource);
      await replace(page, pageSource);
      if (formDoc !== undefined) {
        await vscode.window.showTextDocument(formDoc);
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      }
      try { await vscode.workspace.fs.delete(formUri); } catch { /* Already absent. */ }
    }
  });

  test('resolves Stimulus hover/actions and cyclic loading chains without opening background TextDocuments', async () => {
    const cycleA = uri('assets/wicker_cycle_a.js');
    const cycleB = uri('assets/wicker_cycle_b.js');
    const pngUri = uri('assets/wicker_probe.png');
    try {
      await vscode.workspace.fs.writeFile(cycleA, Buffer.from("import './wicker_cycle_b.js';\n"));
      await vscode.workspace.fs.writeFile(cycleB, Buffer.from("import './wicker_cycle_a.js';\n"));
      await vscode.workspace.fs.writeFile(pngUri, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      await vscode.commands.executeCommand('wicker.reindex');

      // Ctrl-click/Go to Definition on a binary asset resolves directly via stat without openTextDocument().
      const assetTpl = `<img src="{{ asset('wicker_probe.png') }}">`;
      await replace(page, assetTpl);
      const links = await definitions(page, page.positionAt(assetTpl.indexOf('wicker_probe.png') + 3));
      assert.equal(links.length, 1, 'binary asset should still resolve to a definition link');
      assert.equal(links[0]!.targetUri.toString(), pngUri.toString());

      // Cyclic JS imports in the sidebar loading chain must stop instead of expanding forever.
      const sessions = memorySessions();
      await sessions.initialize();
      const tree = new ProjectTreeProvider(sessions);
      try {
        await replace(page, `<script src="{{ asset('wicker_cycle_a.js') }}"></script>`);
        const root = (await tree.getChildren()).find((node) => node.root.toString() === uri('').toString())!;
        const leaf = { kind: 'template' as const, root: root.root, name: TWIG.slice(10) };
        let loadedA: SidebarNode | undefined;
        await eventually(async () => {
          loadedA = (await tree.getChildren(leaf))
            .find((node) => node.kind === 'loaded' && node.projectPath === 'assets/wicker_cycle_a.js');
          return loadedA !== undefined;
        });
        assert.ok(loadedA);
        const childrenA = await tree.getChildren(loadedA);
        assert.equal(childrenA.length, 1);
        assert.equal((childrenA[0] as Extract<SidebarNode, { kind: 'loaded' }>).projectPath, 'assets/wicker_cycle_b.js');
        const childrenB = await tree.getChildren(childrenA[0]);
        assert.deepEqual(childrenB, [], 'cyclic import back to ancestor must terminate');
      } finally {
        tree.dispose();
        sessions.dispose();
      }

      // Quick Fix adding a second Stimulus value to `static values = { ... }` must insert valid JS syntax.
      const valueCtrlUri = uri('assets/controllers/wicker_values_controller.js');
      try {
        await vscode.workspace.fs.writeFile(valueCtrlUri, Buffer.from(
          "import { Controller } from '@hotwired/stimulus';\nexport default class extends Controller {\n  static values = { url: String };\n}\n",
        ));
        await vscode.commands.executeCommand('wicker.reindex');
        const valueTpl = `<div data-controller="wicker-values" data-wicker-values-count-value="1"></div>`;
        await replace(page, valueTpl);
        const pos = page.positionAt(valueTpl.indexOf('count-value') + 2);
        let actions: vscode.CodeAction[] = [];
        await eventually(async () => {
          actions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
            'vscode.executeCodeActionProvider', page.uri, new vscode.Range(pos, pos),
          ) ?? [];
          return actions.some((action) => action.title === 'Add count to static values');
        });
        const addValue = actions.find((action) => action.title === 'Add count to static values');
        assert.ok(addValue?.edit, 'expected Quick Fix to add second static value');
        assert.equal(await vscode.workspace.applyEdit(addValue.edit), true);
        const updatedCtrl = await vscode.workspace.openTextDocument(valueCtrlUri);
        assert.match(updatedCtrl.getText(), /static values = \{ url: String, count: String \};/);
        await vscode.window.showTextDocument(updatedCtrl);
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      } finally {
        try { await vscode.workspace.fs.delete(valueCtrlUri); } catch { /* already gone */ }
      }
    } finally {
      await replace(page, pageSource);
      for (const file of [cycleA, cycleB, pngUri]) {
        try { await vscode.workspace.fs.delete(file); } catch { /* already gone */ }
      }
      await vscode.commands.executeCommand('wicker.reindex');
    }
  });

  test('Stimulus controller declarations and adjacencies provide IntelliSense, clickability, references, and hovers', async () => {
    const richPage = `<div {{ stimulus_controller('wicker-test', {url: path('wicker_test_json'), itemCount: 2}, {loading: 'opacity-50'}) }}
  data-wicker-test-extra-value="1"
  data-wicker-test-active-class="is-active"
  data-wicker-test-wicker-peer-outlet="#peer"
  data-action="wicker-test:saved@window->wicker-peer#increment">
  <button data-action="click->wicker-test#refresh" data-wicker-test-item-id-param="42">Refresh</button>
  <button data-action="click->wicker-test#save">Save</button>
  <output data-wicker-test-target="output"></output>
  <span data-wicker-test-target="badge"></span>
</div>
<output id="peer" {{ stimulus_controller('wicker-peer') }}></output>`;
    const richPeer = `export default class extends Controller {
  static values = { total: Number };
  increment(): void {}
}`;
    const richJs = `import { Controller } from '@hotwired/stimulus';
export default class WickerTestController extends Controller {
  static targets = ['output'];
  static classes = ['loading'];
  static values = { url: String, itemCount: { type: Number, default: 1 } };
  static outlets = ['wicker-peer'];
  connect() {}
  async refresh(event) {
    const id = event.params.itemId;
    this.wickerPeerOutlet.totalValue;
    this.outputTarget.textContent = String(id);
    if (this.hasLoadingClass) { this.outputTarget.classList.add(this.loadingClass); }
    this.dispatch('saved');
  }
}`;
    await replace(page, richPage);
    await replace(peer, richPeer);
    await replace(js, richJs);

    // 1. Target declaration: hover, click-to-binding definition, Find All References, and template-bound completion.
    const targetHover = await hoverTextOf(js, richJs.replace("'output'", "'out§put'"));
    assert.match(targetHover, /this\.outputTarget/);
    assert.match(targetHover, /data-wicker-test-target="output"/);
    assert.match(targetHover, /wicker_frontend_test\.html\.twig/);
    assert.match(targetHover, /stimulus\.hotwired\.dev\/reference\/targets/);
    const targetPos = await at(js, richJs.replace("'output'", "'out§put'"));
    const targetDefs = await definitions(js, targetPos);
    assert.ok(targetDefs.some((link) => link.targetUri.toString() === page.uri.toString()), 'Ctrl+Click on static target should jump to Twig binding');
    const targetRefs = await vscode.commands.executeCommand<vscode.Location[]>('vscode.executeReferenceProvider', js.uri, targetPos);
    assert.ok(targetRefs?.some((loc) => loc.uri.toString() === page.uri.toString()), 'References on static target should include Twig binding');
    assert.ok(targetRefs?.some((loc) => loc.uri.toString() === js.uri.toString() && js.getText(loc.range) === 'outputTarget'), 'References on static target should include this.outputTarget');

    const targetCompletionPos = await at(js, richJs.replace("'output'", "'output', '§'"));
    const targetCompletions = await items(js, targetCompletionPos);
    assert.ok(targetCompletions.some((item) => item.label === 'badge'), 'static targets should suggest undeclared template-bound target "badge"');

    // 2. Value declaration: hover (with type, default, route), click-to-binding, type completion, and option completion.
    await replace(js, richJs);
    const valueHover = await hoverTextOf(js, richJs.replace('url: String', 'ur§l: String'));
    assert.match(valueHover, /this\.urlValue/);
    assert.match(valueHover, /wicker_test_json/);
    assert.match(valueHover, /stimulus\.hotwired\.dev\/reference\/values/);
    const valueDefs = await definitions(js, await at(js, richJs.replace('url: String', 'ur§l: String')));
    assert.ok(valueDefs.some((link) => link.targetUri.toString() === page.uri.toString()), 'Ctrl+Click on static value should jump to Twig binding');

    const valueTypeCompletions = await items(js, await at(js, richJs.replace('url: String', 'url: §')));
    assert.ok(valueTypeCompletions.some((item) => item.label === 'Boolean' && item.detail?.startsWith('Stimulus value type')));
    const valueOptCompletions = await items(js, await at(js, richJs.replace('{ type: Number, default: 1 }', '{ § }')));
    assert.ok(valueOptCompletions.some((item) => item.label === 'type' && item.detail?.startsWith('Stimulus value option')));
    assert.ok(valueOptCompletions.some((item) => item.label === 'default' && item.detail?.startsWith('Stimulus value option')));
    const valueKeyCompletions = await items(js, await at(js, richJs.replace('default: 1 } }', 'default: 1 }, § }')));
    assert.ok(valueKeyCompletions.some((item) => item.label === 'extra'), 'static values should suggest undeclared template-bound value "extra"');

    // 3. CSS class declaration: hover distinguishing logical name, click-to-binding, and template-bound completion.
    await replace(js, richJs);
    const classHover = await hoverTextOf(js, richJs.replace("'loading'", "'load§ing'"));
    assert.match(classHover, /logical class slot/i);
    assert.match(classHover, /this\.loadingClass/);
    assert.match(classHover, /stimulus\.hotwired\.dev\/reference\/css-classes/);
    const classDefs = await definitions(js, await at(js, richJs.replace("'loading'", "'load§ing'")));
    assert.ok(classDefs.some((link) => link.targetUri.toString() === page.uri.toString()), 'Ctrl+Click on static class should jump to Twig binding');
    const classCompletions = await items(js, await at(js, richJs.replace("'loading'", "'loading', '§'")));
    assert.ok(classCompletions.some((item) => item.label === 'active'), 'static classes should suggest undeclared template-bound class "active"');

    // 4. Static keywords (`shouldLoad`, `afterLoad`), lifecycle callbacks, and class-body callback/action completions.
    await replace(js, richJs);
    const staticKwHover = await hoverTextOf(js, richJs.replace('static targets', 'static tar§gets'));
    assert.match(staticKwHover, /Stimulus static targets/);
    const staticKwCompletions = await items(js, await at(js, richJs.replace('connect() {}', 'static §\n  connect() {}')));
    assert.ok(staticKwCompletions.some((item) => item.label === 'shouldLoad' && item.detail === 'Stimulus static shouldLoad'));
    assert.ok(staticKwCompletions.some((item) => item.label === 'afterLoad' && item.detail === 'Stimulus static afterLoad'));
    assert.ok(!staticKwCompletions.some((item) => item.label === 'targets' && item.detail?.startsWith('Stimulus static')),
      'Already-declared static targets should be omitted from Wicker suggestions');

    const lifecycleHover = await hoverTextOf(js, richJs.replace('connect() {}', 'con§nect() {}'));
    assert.match(lifecycleHover, /Stimulus lifecycle callback/);
    assert.match(lifecycleHover, /stimulus\.hotwired\.dev\/reference\/lifecycle-callbacks/);

    const classBodyCompletions = await items(js, await at(js, richJs.replace('connect() {}', 'connect() {}\n  out§')));
    assert.ok(classBodyCompletions.some((item) => item.label === 'outputTargetConnected'));
    assert.ok(classBodyCompletions.some((item) => item.label === 'urlValueChanged'));
    assert.ok(classBodyCompletions.some((item) => item.label === 'wickerPeerOutletConnected'));
    assert.ok(classBodyCompletions.some((item) => item.label === 'save'), 'Unimplemented template-bound action "save" should be suggested');

    // 5. Action method, this.dispatch(), event.params, controller class header, and outlet receiver generated members.
    await replace(js, richJs);
    const actionHover = await hoverTextOf(js, richJs.replace('async refresh(event)', 'async ref§resh(event)'));
    assert.match(actionHover, /\*\*Stimulus action\*\* · `wicker-test#refresh\(\)`/);
    assert.match(actionHover, /wicker_frontend_test\.html\.twig/);

    const dispatchPos = await at(js, richJs.replace("'saved'", "'sa§ved'"));
    const dispatchHover = await hoverTextOf(js, richJs.replace("'saved'", "'sa§ved'"));
    assert.match(dispatchHover, /wicker-test:saved/);
    assert.match(dispatchHover, /wicker_frontend_test\.html\.twig/);
    const dispatchDefs = await definitions(js, dispatchPos);
    assert.ok(dispatchDefs.some((link) => link.targetUri.toString() === page.uri.toString()), 'Ctrl+Click on this.dispatch() should jump to Twig listener');

    const paramPos = await at(js, richJs.replace('event.params.itemId', 'event.params.item§Id'));
    const paramHover = await hoverTextOf(js, richJs.replace('event.params.itemId', 'event.params.item§Id'));
    assert.match(paramHover, /data-wicker-test-item-id-param/);
    const paramDefs = await definitions(js, paramPos);
    assert.ok(paramDefs.some((link) => link.targetUri.toString() === page.uri.toString()), 'Ctrl+Click on event.params.itemId should jump to Twig param binding');
    const paramCompletions = await items(js, await at(js, richJs.replace('event.params.itemId', 'event.params.§')));
    assert.ok(paramCompletions.some((item) => item.label === 'itemId'));

    const classHeaderHover = await hoverTextOf(js, richJs.replace('WickerTestController', 'WickerTest§Controller'));
    assert.match(classHeaderHover, /\*\*Stimulus controller\*\* · `wicker-test`/);
    assert.match(classHeaderHover, /wicker_frontend_test\.html\.twig/);

    const outletValuePos = await at(js, richJs.replace('this.wickerPeerOutlet.totalValue', 'this.wickerPeerOutlet.total§Value'));
    const outletValueCompletions = await items(js, outletValuePos);
    assert.ok(outletValueCompletions.some((item) => item.label === 'totalValue' && item.detail?.startsWith('Stimulus outlet value')));
    const outletValueDefs = await definitions(js, outletValuePos);
    assert.ok(outletValueDefs.some((link) => link.targetUri.toString() === peer.uri.toString() && peer.getText(link.targetSelectionRange) === 'total'));

    // 6. Unused declarations in the controller (targets, values, classes, outlets) show faded blue squiggles.
    const unusedCtrl = `import { Controller } from '@hotwired/stimulus';
export default class extends Controller {
  static targets = ['output', 'deadTarget'];
  static values = { url: String, itemCount: Number };
  static classes = ['loading'];
  static outlets = ['wicker-peer'];
  async refresh() {
    this.outputTarget.textContent = this.urlValue;
  }
}`;
    await replace(page, `<div {{ stimulus_controller('wicker-test', {url: path('wicker_test_json'), itemCount: 2}, {loading: 'opacity-50'}) }}
  data-wicker-test-wicker-peer-outlet="#peer">
  <output data-wicker-test-target="output"></output>
  <span data-wicker-test-target="deadTarget"></span>
</div>`);
    await replace(js, unusedCtrl);
    const unusedInCtrl = (): vscode.Diagnostic[] => vscode.languages.getDiagnostics(js.uri)
      .filter((d) => d.code === 'unused-stimulus-member-in-controller');
    await eventually(() => unusedInCtrl().length === 4);
    for (const d of unusedInCtrl()) {
      assert.equal(d.severity, vscode.DiagnosticSeverity.Information);
      assert.deepEqual(d.tags, [vscode.DiagnosticTag.Unnecessary]);
    }
    assert.deepEqual(unusedInCtrl().map((d) => js.getText(d.range)).sort(), ['deadTarget', 'itemCount', 'loading', 'wicker-peer']);
    // Reading them via generated properties or callbacks clears the unused diagnostics.
    await replace(js, unusedCtrl.replace(
      'this.outputTarget.textContent = this.urlValue;',
      'this.outputTarget.textContent = `${this.urlValue}:${this.itemCountValue}:${this.deadTargetTarget.textContent}:${this.hasLoadingClass}:${this.hasWickerPeerOutlet}`;',
    ));
    await eventually(() => unusedInCtrl().length === 0);
  });

  test('provides formatted hovers, Stimulus CodeLens, unused-member Quick Fix, Inlay Hints, and controller pickers', async () => {
    const js = await vscode.workspace.openTextDocument(fixture(JS));
    const twig = await vscode.workspace.openTextDocument(fixture(TWIG));

    const ctrl = [
      "import { Controller } from '@hotwired/stimulus';",
      'export default class extends Controller {',
      "  static targets = ['output', 'unusedTarget'];",
      '  static values = { url: String };',
      '  refresh() { this.outputTarget.textContent = this.urlValue; }',
      '}',
    ].join('\n');
    await replace(js, ctrl);
    await replace(twig, [
      '<div data-controller="wicker-test" data-wicker-test-url-value="{{ path(\'wicker_test_json\') }}">',
      '  <button data-action="wicker-test#refresh">Go</button>',
      '  <span data-wicker-test-target="output"></span>',
      '</div>',
    ].join('\n'));

    // 1. Formatted hover with theme icon, fenced code block, and clickable file link
    const targetPos = js.positionAt(ctrl.indexOf('output') + 2);
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', js.uri, targetPos);
    const hoverMd = hovers.flatMap((h) => h.contents.map((c) => typeof c === 'string' ? c : c.value)).join('\n');
    assert.match(hoverMd, /\$\(target\)/);
    assert.match(hoverMd, /```ts/);
    assert.match(hoverMd, /```html/);
    assert.match(hoverMd, /file:\/\//);

    // 2. Stimulus Controller CodeLens shows mount count and wicker.findUsages peeks mounts from JS
    const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', js.uri);
    assert.ok(lenses.some((lens) => lens.command?.title === 'Mounted in 1 template'));
    await vscode.window.showTextDocument(js);
    const mountLocations = await vscode.commands.executeCommand<vscode.Location[]>('wicker.findUsages');
    assert.ok(mountLocations && mountLocations.some((loc) => loc.uri.toString() === twig.uri.toString()));

    // 3. Unused Stimulus declaration Quick Fix removes the unused entry cleanly
    const unusedDiag = (): vscode.Diagnostic | undefined =>
      vscode.languages.getDiagnostics(js.uri).find((d) =>
        (d.code === 'unused-stimulus-member' || d.code === 'unused-stimulus-member-in-controller')
        && js.getText(d.range) === 'unusedTarget');
    await eventually(() => unusedDiag() !== undefined);
    const diag = unusedDiag()!;
    const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
      'vscode.executeCodeActionProvider', js.uri, diag.range, vscode.CodeActionKind.QuickFix.value,
    );
    const removeAction = actions.find((a) => a.title.includes('Remove unused declaration'));
    assert.ok(removeAction?.edit);
    await vscode.workspace.applyEdit(removeAction.edit);
    assert.ok(!js.getText().includes('unusedTarget'));

    // 4. Inlay Hints show resolved route path and implied default DOM event
    const fullTwigRange = new vscode.Range(0, 0, twig.lineCount, 0);
    const hints = await vscode.commands.executeCommand<vscode.InlayHint[]>(
      'vscode.executeInlayHintProvider', twig.uri, fullTwigRange,
    );
    const labels = hints.map((h) => typeof h.label === 'string' ? h.label : h.label.map((p) => p.value).join(''));
    assert.ok(labels.some((l) => l.includes('/_wicker-test/api')));
    assert.ok(labels.some((l) => l === 'click→'));

    // 5. Stimulus controller quick picker lists owned controller with mount count
    const sessions = memorySessions();
    try {
      await sessions.initialize();
      const picks = stimulusControllerPicks(sessions);
      const hit = picks.find((p) => p.label === 'wicker-test');
      assert.ok(hit);
      assert.match(hit.detail ?? '', /Mounted in 1 template/);
    } finally {
      sessions.dispose();
    }

    // 6. Compiled output deployed under public/ is excluded from Stimulus references
    const publicCompiled = fixture('public/dist/wicker_test_compiled.js');
    await vscode.workspace.fs.writeFile(publicCompiled, Buffer.from(
      'const html = `<span data-wicker-test-target="output"></span>`;\n', 'utf8',
    ));
    try {
      await vscode.commands.executeCommand('wicker.reindex');
      const outputPos = js.positionAt(js.getText().indexOf('output') + 2);
      const refs = await vscode.commands.executeCommand<vscode.Location[]>(
        'vscode.executeReferenceProvider', js.uri, outputPos,
      );
      assert.ok(!refs.some((loc) => loc.uri.fsPath.replace(/\\/g, '/').includes('/public/dist/')));
    } finally {
      await vscode.workspace.fs.delete(publicCompiled, { useTrash: false });
      await vscode.commands.executeCommand('wicker.reindex');
    }

    // 7. Programmatic edits (e.g. Copilot Edits) evaluate the new state with no duplicates,
    //    rolling back restores prior diagnostics, and virtual non-file documents stay clean.
    const brokenTwig = '<div data-controller="wicker-test"><span data-wicker-test-target="ghostTarget"></span></div>';
    const fixedTwig = '<div data-controller="wicker-test"><span data-wicker-test-target="output"></span></div>';
    await replace(twig, brokenTwig);
    const unknownMemberDiags = (): vscode.Diagnostic[] =>
      vscode.languages.getDiagnostics(twig.uri).filter((d) => d.code === 'unknown-stimulus-member');
    await eventually(() => unknownMemberDiags().length === 1);
    // Edit fixes the issue -> stale diagnostic clears with zero duplicates.
    await replace(twig, fixedTwig);
    await eventually(() => unknownMemberDiags().length === 0);
    // Rollback to broken state -> diagnostic returns once (no duplication).
    await replace(twig, brokenTwig);
    await eventually(() => unknownMemberDiags().length === 1);
    // Virtual non-file document (like a Copilot diff snapshot) gets zero Wicker diagnostics.
    const untitled = await vscode.workspace.openTextDocument({ language: 'twig', content: brokenTwig });
    assert.equal(vscode.languages.getDiagnostics(untitled.uri).filter((d) => d.source === 'wicker').length, 0);
  });
});

async function deleteDependencyFiles(files: readonly vscode.Uri[]): Promise<void> {
  for (const file of files) {
    try { await vscode.workspace.fs.delete(file); }
    catch (error) { if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') { throw error; } }
  }
}

/**
 * Which leaf a row is drawn with.
 *
 * The icons are inline data URIs rather than files, so there is no filename to
 * match on; they are compared against what the sidebar builds for each name.
 */
function leafIconName(item: vscode.TreeItem): string {
  assert.ok(item.iconPath && typeof item.iconPath === 'object' && 'dark' in item.iconPath);
  const icon = item.iconPath as { light: vscode.Uri; dark: vscode.Uri };
  assert.ok(icon.dark instanceof vscode.Uri);
  for (const [name, role] of [['template-leaf', 'template'], ['route-leaf', 'templateRoute']] as const) {
    const built = sidebarIcon(role);
    if ('dark' in built && built.dark.toString(true) === icon.dark.toString(true)) { return name; }
  }
  return `unrecognised icon: ${icon.dark.toString(true)}`;
}

/**
 * The drawing an icon carries.
 *
 * Also proves the URI survives being parsed and rendered back, which is the
 * form VS Code hands to the renderer. Base64 padding and its `+` and `/` would
 * be silently mangled by an encoding change, and the icon would just vanish.
 */
function leafSvg(uri: vscode.Uri): string {
  // skipEncoding, because that is what the workbench uses when it turns an
  // icon into a CSS url(). Plain toString() percent-encodes the very
  // characters a data URI is made of, so asserting on it would be testing a
  // form nothing renders.
  const [header, payload] = uri.toString(true).split(',');
  assert.equal(header, 'data:image/svg+xml;base64', 'icon should be an inline SVG');
  return Buffer.from(payload!, 'base64').toString('utf8');
}

