# Changelog

## 1.4.0

### Added

- **Colorized Stimulus targets, values, classes, and outlets inside JS/TS controllers:**
  - Upgraded Stimulus controller member decorations to paint both `static` declarations and every in-controller invocation and lifecycle callback (`this.*Target`, `this.*Targets`, `this.has*Target`, `*TargetConnected`, `*TargetDisconnected`, `this.*Value`, `this.has*Value`, `*ValueChanged`, `this.*Class`, `this.*Classes`, `this.has*Class`, `this.*Outlet`, `this.*Outlets`, `this.*OutletElement`, `this.has*Outlet`, `*OutletConnected`, `*OutletDisconnected`) using four distinct, theme-customizable colors (`wicker.stimulusTarget`, `wicker.stimulusValue`, `wicker.stimulusClass`, `wicker.stimulusOutlet`) layered via decorations so built-in JS/TS semantic tokens stay intact.
  - Added `StimulusDocumentHighlightProvider` so placing the cursor on a Stimulus `static` declaration, generated `this.*` property, or lifecycle callback highlights every co-linked form of that member in the controller file.
- **Twig Component diagnostics and Quick Fixes (`wicker.diagnostics.componentProblems`):**
  - Reports missing required `{% props %}` (no default value) on static anonymous component invocations (`<twig:Name>`, `component('Name')`, `{% component 'Name' %}`), skipping calls with dynamic spreads (`{{ attributes }}`) or non-literal prop maps, with a Quick Fix inserting the missing prop(s).
  - Reports unknown component names when fresh `debug:twig-component` discovery is available, with a Quick Fix scaffolding `templates/components/<Name>.html.twig` pre-populated with any props already passed at the call site.
  - Reports unknown `<twig:block name="...">` and `{% component %} {% block %}` slots when the component's template chain is complete and defines no matching block, with a Quick Fix appending `{% block <name> %}{% endblock %}` to the owned component template.
- **Twig Outline and Breadcrumbs (`Ctrl+Shift+O`):**
  - Added a `DocumentSymbolProvider` for Twig templates producing a nested hierarchy across `{% props %}` (with prop children), `{% types %}` (with typed variable children), `{% block %}`, `{% macro %}`, `{% set %}`, `{% embed %}`, `{% component %}`, and `<twig:...>` / `<twig:block>` elements.
- **Twig Macros IntelliSense (`{% macro %}`, `{% import ... as %}`, `{% from ... import %}`, `_self`):**
  - Added completion on `alias.` and `{% from '...' import %}`, Go to Definition, parameter-signature Hover, `Shift+F12` Find All References across owned templates, in-file document highlights, and resolved `wickerMacro` semantic token coloring.
- **Missing route parameter Quick Fixes:**
  - Added Quick Fixes on `missing-route-parameter` diagnostics in both Twig (`path()`, `url()`) and PHP (`redirectToRoute()`, `generateUrl()`) to insert missing required route parameters into a new or existing literal hash/array (handling named parameters and trailing commas cleanly).
- **Cross-file safe Rename (`F2`) and symmetric block navigation:**
  - Added `WickerRenameProvider` (`prepareRename` + `provideRenameEdits`) to safely rename Twig blocks across parent layouts, child overrides, `{% endblock name %}`, literal `block('name')` calls, `{% embed %}` overrides, and `<twig:block name="...">` / `{% component %}` slots (declining on dynamic `extends`, vendor/unowned templates, `{% use %}` aliases, or PHP `renderBlock()` targets), and to rename Stimulus `target`, `value`, and `class` members across JS/TS `static` declarations, generated `this.*` accesses, lifecycle callbacks, and Twig/JS/PHP FormType bindings (declining on custom base classes and falling through cleanly to TypeScript for ordinary JS symbols).
  - Extended Twig block Go to Definition, Hover, and in-file document highlights to cover `{% endblock name %}` and literal `block('name')` calls symmetrically.

## 1.3.0

### Added

- **Unified top-of-file CodeLens anchors with native Peek References across reusable Symfony files:**
  - **UX Twig / Live Component templates:** Shows `<twig:Name> · Used in N templates` (or `0 usages` once discovery finishes) plus a one-click `Class: ShortName` jump for class-backed components.
  - **Component PHP classes:** Shows `Template: ...` and `<twig:Name> · Used in N templates` anchored directly above the `class` declaration.
  - **Reusable partials, embeds, macros, and form themes:** Shows a single grouped anchor (`Included in N templates`, `Embedded in N templates`, `Imported in N templates`, or `Used in N templates`) whose tooltip breaks down call kinds and summarizes explicit caller context keys (`Callers pass: ...`) observed across `{% include ... with { ... } %}`, `include('...', { ... })`, and `{% embed ... with { ... } %}`.
  - **Layouts and Stimulus controllers:** Upgraded `Extended by N templates` and `Mounted in N templates` to open VS Code's native inline Peek References at exact call/mount sites instead of jumping away or showing a bare filename QuickPick.
- **Anywhere-in-file Find Usages command:** Added **Wicker: Find usages of this template, component, or controller** (`wicker.findUsages`) to the Twig editor title bar (`$(references)`), editor context menu (Twig, PHP, JS, TS), and Command Palette so you can peek all usages from any cursor line without scrolling back to line 1.
- **Component prop and slot references, IntelliSense, and highlighting:**
  - Added `Shift+F12` Find All References and observed-value hovers for component props across anonymous `{% props %}` declarations, component PHP class properties/setters/`mount()` parameters, HTML `<twig:Name prop="...">` attributes, and Twig `component('Name', { prop: ... })` / `{% component 'Name' with { prop: ... } %}` mappings.
  - Added required vs. default metadata on anonymous `{% props %}` declarations (sorting required props first in completion and showing `(required)` / `Default:` in completion and hover).
  - Added completion, Go to Definition, Hover, Find All References, symmetric document highlights, and resolved semantic token colouring for `<twig:block name="...">` and `{% component 'Name' %} {% block %}` slots (while preventing false-positive `unknown-block` warnings inside `{% component %}` tags).
  - Added in-file document highlights linking `{% props %}` declarations with every Twig variable read in the same component template.
- **Sidebar `Used by` and MCP usage metadata:**
  - Added usage counts and a collapsible **`Used by`** group under **Components -> `<twig:Name>`** (mirrored as **`Used as <twig:Name>`** under **Templates**) jumping directly to exact `<twig:Name>` / `component()` offsets, upgraded **Included by** rows to jump directly to exact `{% include %}` / `{% embed %}` / `{% import %}` offsets, and added `Callers pass: ...` summaries to sidebar template tooltips.
  - Enriched MCP `wicker_list_components` (`usageCount`, `usedInTemplates`, `requiredProps`) and `wicker_inspect_template` (`registeredComponents`, `callerContextKeys`).

## 1.2.1

### Fixed

- **MCP server visibility in VS Code Customizations:** Added `onStartupFinished`
  and `workspaceContains:**/*.twig` activation events so `Wicker Symfony & Twig`
  appears immediately under **Chat: Open Customizations -> MCP Servers** without
  first running `MCP: List Servers`. Startup workspace probing now checks for
  Symfony project markers before showing indexing progress, keeping non-Symfony
  workspaces quiet at startup.
- **Untrusted workspace protection:** Restricted `wicker.mcp.enabled` in
  `capabilities.untrustedWorkspaces.restrictedConfigurations` so untrusted
  workspace settings cannot override the user's MCP preference.
- **Loopback HTTP & MCP Streamable HTTP hardening:** Enforced `415 Unsupported
  Media Type` on non-JSON `POST` requests, bounded concurrent `POST` requests
  with `429 Too Many Requests`, acknowledged client JSON-RPC responses with
  `202 Accepted`, required the HTTP/1.1 `Host` header, echoed
  `MCP-Protocol-Version` on `DELETE 204`, paused oversized request streams
  before returning `413` with `Connection: close`, cleaned up aborted in-flight
  requests on socket close, and isolated `prompts/get` arguments on a
  null-prototype object.
- **Case-insensitive path exclusion and symlink containment:** Made
  `inIgnoredDirectory()` case-insensitive across `vendor`, `var`, `node_modules`,
  `.git`, and `public/`, and verified `realpath` containment before on-demand
  closed-file diagnostics reads so symlinks escaping the project root are
  rejected.

## 1.2.0

### Added

- **Built-in zero-dependency MCP server (`Wicker Symfony & Twig`):** Registers
  directly with VS Code's `mcpServerDefinitionProviders` registry over an
  authenticated loopback Streamable HTTP endpoint (`127.0.0.1`), controlled by
  `wicker.mcp.enabled` (default `true`) and `wicker.enable`:
  - **Latest MCP protocol support:** Negotiates `2025-11-25`, `2025-06-18`,
    `2025-03-26`, and stateless `2026-07-28` (`server/discover`), validates
    `Host` and `Origin` headers against DNS rebinding, enforces per-session
    32-byte bearer tokens, and streams live `resources/subscribe` updates over
    SSE.
  - **13 live workspace tools with `outputSchema` and `structuredContent`:**
    `wicker_project_overview`, `wicker_list_routes`, `wicker_search_templates`,
    `wicker_inspect_template`, `wicker_inspect_stimulus`,
    `wicker_list_components`, `wicker_page_dependencies`,
    `wicker_inspect_controller`, `wicker_twig_callables`,
    `wicker_search_assets`, `wicker_find_references`, `wicker_diagnostics`
    (supporting both open tabs and zero-TextModel on-demand checks on closed
    files via `files[]`), and `wicker_reindex`.
  - **Resources, dynamic templates, prompts, completions, and MCP Apps:**
    Exposes static resources (`wicker://projects`, `wicker://routes`,
    `wicker://components`, `wicker://stimulus`, `wicker://diagnostics`),
    parameterized templates (`wicker://template/{name}`,
    `wicker://stimulus/{controller}`, `wicker://route/{name}`,
    `wicker://controller/{name}`) with live `completion/complete` suggestions,
    workflow prompts (`trace-page`, `audit-stimulus-wiring`, `inspect-route`,
    `verify-changes`), and zero-dependency SEP-1865 MCP App views
    (`ui://wicker/project-dashboard.html`, `ui://wicker/page-graph.html`).
- **Twig semantic highlighting and linked-object highlights:** Expanded Twig
  semantic tokens to colour resolved Stimulus controllers
  (`wickerStimulusController`), declared Stimulus members
  (`wickerStimulusMember`), Symfony routes (`wickerRoute`), Twig/Live Components
  (`wickerComponent`), and mapped AssetMapper assets (`wickerAsset`) while
  leaving unresolved names uncoloured. Added a Twig `DocumentHighlightProvider`
  linking a Stimulus controller mount with every action, target, value, class,
  outlet, and action parameter bound to it in the template (plus opening/closing
  component tags, routes, and templates).
- **Stimulus and AssetMapper sprint ergonomics:**
  - Quick Fix on `unknown-import-specifier` to register a matching local mapped
    asset directly into `importmap.php`, with immediate diagnostic refresh on
    unsaved `importmap.php` buffers.
  - Connect-outlet refactoring extended to `stimulus_controller()` Twig helper
    calls alongside `data-controller` HTML attributes.
  - `Wicker: Explain this connection` (`wicker.explainConnection`) command in
    the Command Palette and editor context menu, scoped strictly to Wicker
    providers.
  - Logical Stimulus CSS class hover guidance (using `stimulusClassProperties()`
    for valid camelCase JS names and optional `has<Name>Class` checks) and
    `stimulus-*` JS/TS declaration snippets.

## 1.1.3

### Fixed

- **Hardened open-buffer precedence and diagnostic pruning under programmatic/Copilot edits:**
  Normalized Windows drive-letter and authority casing via `sameDocumentUri()` so background
  disk reads never miss an open unsaved buffer; flushed pending debounced edits immediately
  on `onDidSaveTextDocument`; pruned stale diagnostic entries for closed documents during
  full refreshes; and cleared diagnostics immediately on file delete or rename.

## 1.1.2

### Fixed

- **Exclude compiled files under top-level `public/` from Stimulus references and indexing:**
  Expanded ignored output paths to exclude top-level `public/**` (such as `public/dist/`,
  `public/js/`, `public/assets/`, and `public/build/`) from source scanning and Stimulus
  Find All References, while preserving authored subdirectories such as `templates/public/`
  and `assets/controllers/public/`.
- Added `**/public/assets/**` and `**/public/build/**` to `files.watcherExclude` defaults
  alongside `**/var/**` to avoid file-watcher churn on compiled assets.

### Changed

- **Unified hover formatting across all remaining providers:** Upgraded Twig variable,
  Twig Component, Twig block, Twig filter/function, UX Live Component, and Stimulus
  outlet hovers to use shared theme icons, inline code spans and syntax-highlighted
  blocks, horizontal dividers, and clickable project file links.

## 1.1.1

### Added

- **Rich, syntax-colored hovers with clickable file links:** Upgraded Stimulus
  controller, Twig binding, Symfony route, and Twig template hovers with VS Code
  theme icons, syntax-highlighted TypeScript/HTML/Twig code blocks, horizontal
  dividers, and clickable project file links.
- **Stimulus Controller CodeLens (`Mounted in N templates`):** Shows how many
  Twig templates mount a Stimulus controller above its class declaration, clicking
  opens the template or a quick picker of mount sites (controlled by
  `wicker.codeLens.enabled`).
- **Quick Fix to remove unused Stimulus declarations:** Offers a one-click
  `Remove unused declaration` Quick Fix on `unused-stimulus-member` and
  `unused-stimulus-member-in-controller` diagnostics.
- **Inlay Hints for routes and Stimulus default events:** Shows resolved route
  paths beside `path()`, `url()`, `redirectToRoute()`, and `generateUrl()`, and
  implied default DOM events (such as `click→` or `submit→`) on `data-action`
  attributes (toggleable via `wicker.inlayHints.enabled`).
- **Quick Pickers for Stimulus controllers and Twig Components:** Added
  `Wicker: Go to Stimulus Controller...` (`wicker.goToStimulusController`) and
  `Wicker: Go to Twig Component...` (`wicker.goToComponent`) to the Command Palette.

## 1.1.0

### Added

- **Stimulus controller IntelliSense, navigation, references, and hovers:** Added
  rich editor support directly inside Stimulus controller files for `static targets`,
  `static values` (including `String`/`Number`/`Boolean`/`Array`/`Object` types and
  `{ type, default }` options), `static classes`, `static outlets`, `static shouldLoad`,
  `static afterLoad`, lifecycle callbacks (`initialize`, `connect`, `disconnect`),
  action methods, `this.dispatch(...)` event names (linked to template listeners),
  `event.params.*` action parameters, and controller class headers. Includes completions,
  explanatory hovers, Ctrl+Click navigation to template bindings, and Find All References
  across Twig, JS/TS, and PHP bindings.
- **Unused Stimulus member linting:** Report `static targets`, `values`, `classes`, and
  `outlets` entries that are never read or handled inside the controller itself (alongside
  unbound `targets`/`classes`/`outlets`), rendered faded with a blue squiggle by default
  (`wicker.diagnostics.unusedStimulusMember: "information"`). Automatically stands down
  for controllers extending custom base classes or using dynamic `this.targets` /
  `this.classes` / `this.outlets` / `this.data` APIs.

### Changed

- Refactored Stimulus cursor-context resolution, frontend reference scanning,
  extension activation, and `SessionManager` into smaller focused modules, and
  unified cached Stimulus source lookups across providers and diagnostics.

## 1.0.0

### Changed

- First stable 1.0.0 release of Wicker for Symfony and Twig development in VS Code
  (with automated OIDC Trusted Publishing to the Visual Studio Marketplace and Open VSX,
  build provenance attestation, and verified CI/security/malware gates).
- Updated development tooling, GitHub Actions pins, and scanner images (ClamAV 1.5.5,
  Semgrep 1.189.0, YARA Forge 20261220).

### Security

- Updated transitive `parse5` dependency from `8.0.1` to `8.1.1` to resolve
  `GHSA-wp8c-jm64-5g84`.

## 0.12.6

### Changed

- Automated releases to both the Visual Studio Marketplace and Open VSX via
  OIDC Trusted Publishing from the CI-built, scanned, and attested VSIX, and
  added the Open VSX install link to `README.md`.

## 0.12.5

### Fixed

- **Twig grammar, indentation, folding, and packaging:** Removed the
  `"text.html": "html"` embedded-language override that shadowed Wicker's
  `language-configuration.json` (restoring `{# ... #}` comment toggling, Twig
  auto-indentation, brackets, and snippets); prevented `twig-injection` from
  self-injecting into Twig string literals (`'{#'`, `'{{'`); enabled Twig
  highlighting inside HTML opening tags (`<div {{ stimulus_controller(...) }}>`,
  `<div {% if count > 0 %}>`); scoped `{% verbatim %}` across HTML attributes,
  `<script>`, and `<style>`; added paired `{ ... }` hash handling and `~`
  whitespace modifiers; kept word operators like `not (...)` scoped as
  operators; eliminated quadratic ReDoS and broken `set`/`types`/void-tag
  rules in `language-configuration.json`; fixed `vscode:prepublish` to ship
  minified production bundles; replaced recursive glob `activationEvents` with
  O(1) root checks; added `resource` scope on `wicker.diagnostics.unknownCallable`
  and integer bounds on `wicker.index.maxFiles`; and wired up virtual-workspace
  scheme support end to end.
- **V8 `SlicedString` heap leak and core parser hardening:** Detached strings
  retained from discarded PHP sources in `FrontendIndex` and `RenderSiteIndex`
  so raw PHP buffers can actually be garbage-collected; rejected NUL bytes in
  paths, template names, and `NodeFileSystem`; validated `debug:twig` loader
  directories against escaping/absolute paths; eliminated `O(N^2)` and ReDoS
  hot spots in `twigReferences`, `sourceMaps`, `frontend/references`,
  `stimulus`, `templateReferences`, `componentReferences`, `blocks`,
  `templateContextIndex`, and `liveComponents`; fixed `#[` balancing in PHP
  `splitArguments`, `{ class: ... }` swallowing Stimulus methods, `class Foo;`
  recovery, `autoload-dev` PSR-4 merging, Windows Unicode case-folding in
  `toProjectPath`, prototype-key lookups, and YAML `__proto__` safety.
- **Extension lifecycle, giant-file guards, and sidebar scaling:** Prevented
  disposed `ProjectSession` instances from spawning orphaned console runs or
  `findFiles` scans; fixed `SessionManager.removeFolder()` dropping quick
  remove+re-add folders; validated `wicker.console.command` and added Windows
  process-tree termination; kept `refresh()` errors from wedging
  `discoveryPending`; avoided pre-guard `document.getText()` allocations on
  oversized open files; split presentation settings from indexing settings in
  `onDidChangeConfiguration` and serialized `rebuildIndexes()` / watcher reload
  drains; fixed the Stimulus `static values` Quick Fix insertion offset;
  memoized sidebar route/controller/script lookups with short-circuiting
  collapsible checks; and respected `CancellationToken` across async providers.
- **Sidebar crashes, import cycles, and TreeView performance:** Fixed an
  exponential `O(2^depth)` string blowup in `nodeId()` for deep loading chains,
  stopped 2+ file JS/CSS import cycles from expanding infinitely in the
  sidebar, gave distinct `TreeItem` IDs when one PHP controller action renders
  multiple templates, and memoized script/stylesheet resolution across tree
  renders.
- **VS Code engine memory and background `bin/console` storms:** Replaced
  background `vscode.workspace.openTextDocument()` calls in hover, completion,
  code-action, definition, and reference providers with size-bounded source
  reads so navigating, hovering, or moving the cursor no longer loads
  background `TextModel`s or breaks Go to Definition on binary assets. Closing
  an unmodified PHP/config file no longer spawns Symfony `bin/console`
  refreshes.
- **Session, watcher, cache, and process lifecycle:** Fixed async
  `SessionManager` races that could leak `ProjectSession` watchers on folder
  removal or dispose, bounded the per-session `sourceMaps` cache, killed active
  `bin/console` child processes on session teardown, shared one console runner
  per session, coalesced bursty watcher reloads into bounded batches with a
  1 MB read ceiling, ignored unused watcher change events, serialized
  `ConsoleMemory` writes, filtered non-project document change timers, guarded
  active-editor providers on >1 MB files, and wrapped async event listeners
  against unhandled rejections.
- **Core parser crashes, ReDoS, and symlink cycles:** Replaced dynamic regex
  glob matching in `AssetMap` with a linear-time NFA matcher (fixing `?` glob
  `SyntaxError`s, exponential backtracking, and an unbounded regex cache);
  eliminated call-stack overflows in PHP dependency scanning, YAML config
  parsing, and Twig reference scanning; added depth/directory caps and skipped
  directory symlinks in template, asset, and Stimulus directory walks; replaced
  quadratic HTML/JS attribute regexes in `scanFrontend` with linear scans;
  normalized paths in `TemplateContextIndex.remove()`; and clamped edge-case
  `<script>` and JS token offsets.
- Updated `semver` in development tools to `7.8.6` to resolve
  GHSA-rfgr-cjwv-66j6. None of the development tools ships in the extension.

## 0.12.3

### Fixed

- In a Symfony project, every PHP file lost the PHP extension's semantic
  colouring of classes, properties and parameters. VS Code gives a document one
  semantic tokens provider, and Wicker's, which coloured template names in
  PHP, took it. Template names in PHP are now a decoration in the new
  `wicker.templateName` colour, and the `wickerTemplate` token is Twig's only.
- **StimulusBundle helpers and cross-file bindings:** `stimulus_controller()`,
  `stimulus_action()`, and `stimulus_target()` now normalize controller names,
  outlets, and event prefixes the same way Symfony's StimulusBundle does (`/`
  to `--`, `_` to `-`, leading `@` removed), match `snake_case` and
  `kebab-case` value and class keys, and read 4th-argument `stimulus_action()`
  parameter hashes. Stimulus diagnostics also recognize bindings in Twig
  attribute hashes (`attributes.defaults({ ... })`), JS/TS controller markup
  strings and `setAttribute()` calls, and PHP FormType `attr` arrays.
- **Twig lexing, template references, and block diagnostics:** `{% verbatim %}`
  blocks are lexed as raw text so unclosed quotes, `{#` comments, and example
  tags inside them never corrupt the rest of a template or leak fake template
  references; `~` whitespace modifiers and `#` line comments inside Twig tags
  (such as `{% props %}`) are handled cleanly; template reference scanning
  rejects helper/method call arguments, subscripts, filters, and ternary
  conditions while reading literal ternary and `??` branches, `{% form_theme %}`,
  and named `include(template: ...)`/`source(name: ...)` arguments; and
  `unknown-block` diagnostics respect optional `block('name')` queries, dynamic
  `block(expr)` dispatch, `{% form_theme ... _self %}`, `{% use ... with orig
  as alias %}`, and PHP `renderBlock()`/`renderBlockView()` targets.
- **TypeScript controllers, PHP discovery, and AssetMapper scope:** TypeScript
  Stimulus controllers with generic base classes (`extends Controller<T>`),
  `static` `readonly`/`declare` fields, typed methods, and nested template
  literals parse cleanly; PHP scanning recognizes `#[AsTwigComponent]`,
  `#[AsLiveComponent]`, `renderBlock()`, `renderBlockView()`, and
  `renderForm()`, and ignores non-template strings in unrelated method calls;
  and AssetMapper import diagnostics stay quiet on scripts outside configured
  asset roots.
- **Large-project memory and indexing speed:** Non-LiveComponent PHP files no
  longer retain raw source text in the frontend and render-site indexes,
  preventing large codebases from hitting the 32 MB text cap or re-lexing PHP
  files twice; `.twig` and `.php` files are indexed ahead of large JS/CSS
  bundles; minified JS bundles skip unnecessary lexing; and per-language index
  revisions and cached block/scope reads eliminate redundant work during
  editing.
- Updated `minimatch` in development tools to resolve GHSA-3924-r96c-gp9w. None
  of the development tools ships in the extension.

### Added

- Twig variable completion and hover now read `{% props %}` and
  `{% types { ... } %}` declarations, merging declared types with controller
  and include origins rather than hiding them.

## 0.12.2

### Fixed

- A Twig tag whose only content is a whitespace modifier, such as `{%-%}` or an
  unterminated `{%-`, reported content that ended before it started. Its
  content is now empty.
- Updated the development tools' cross-spawn, glob and minimatch to resolve
  the reported dependency vulnerabilities. None of them ships in the
  extension.

### Added

- Property-based tests, with fast-check, of the PHP and Twig lexers and the
  YAML, JSON and import-map readers, which found the fix above. The daily Fuzz
  workflow runs them two hundred thousand times.
- OpenSSF Scorecard rates the repository's security practices on every change
  to main and weekly, and the README shows its badge.
- Releases are built in CI from the tagged commit, scanned, and signed: each
  carries the VSIX's build provenance as `wicker-X.Y.Z.sigstore.json`, which
  `gh attestation verify` checks.

## 0.12.1

### Fixed

- Asset paths and CSS `url()` references avoid excessive regular-expression
  backtracking on malformed input. CSS URL navigation also preserves the correct
  source range when a filename is `url`.
- Updated the integration test runner's dependency chain to resolve the reported
  dependency vulnerabilities.

### Added

- CodeQL, Semgrep and dependency audits run on repository changes and releases.
  Unexpected findings or incomplete scans fail the security gate.
- Future releases include a security summary and the complete scanner evidence
  for their exact commit. The repository now documents private vulnerability
  reporting and uses Dependabot for development-tool updates.

## 0.12.0

Stimulus bindings are checked in both directions.

### Added

- **A binding no member answers is reported.** An action naming no method, or
  a target, value, class or outlet in none of the controller's `static` lists,
  is reported where it is written, under
  `wicker.diagnostics.unknownStimulusMember`. Stimulus attaches nothing and
  reports nothing, in the browser or anywhere else.
- **A declaration no page fills is greyed.** A `static targets`, `classes` or
  `outlets` entry nothing binds is marked where it is declared, under
  `wicker.diagnostics.unusedStimulusMember`, since reading it throws where
  nothing provides it. Values are left out, because a value declares its own
  default, and actions because a method is callable from the controller
  itself. Both checks stand down for a controller built on a base class of
  your own, whose inherited members are not read.
- **Controllers group by namespace.** The part that tells them apart becomes
  a row, so `App\Controller\Admin\UserController` sits under **Admin**, while
  the namespace every controller shares is folded away and a project with one
  namespace is unchanged. `wicker.sidebar.controllerNamespaces` turns it off.

## 0.11.0

A controller is read by what it produces.

### Changed

- **The Controllers section leads with what a controller renders.** Each
  template is a row of its own with the action that renders it beneath, then
  the JSON endpoints, then any other action, in that order. What a page is
  called is the thing worth reading, and it used to sit a level down behind a
  chevron.
- **An action's icon says what it produces**, now read from the PHP rather
  than from its route: the leaf for Twig, the object for JSON, the plain
  method icon for neither. It no longer starts as a method and turns into a
  leaf once the console answers.

## 0.10.1

### Changed

- **Template routes group by path as well**, under the same setting, which is
  now `wicker.sidebar.routeHierarchy` because it governs both sections.
  `wicker.sidebar.apiRouteHierarchy`, from 0.10.0, is gone; set the new name
  to `false` for the flat list.
- **An action wears what its route does.** Under a controller, an action that
  renders Twig takes the leaf and one that answers JSON the object, so a page
  and an endpoint are told apart where the controller is read. A method no
  route reaches keeps the plain method icon.

## 0.10.0

The API routes open by path, and a controller that renders nothing has a row.

### Added

- **API routes as a hierarchy.** The section opens a path segment at a time,
  so `/api/v1/tasks/{id}` sits under api › v1 › tasks. Each folder counts what
  lies beneath it, and each row is named by its last segment with the whole
  path in its tooltip. `wicker.sidebar.apiRouteHierarchy`, on by default,
  gives the flat list with full paths back.

### Fixed

- **Controllers that only answer JSON.** The Controllers section was built
  from render calls alone, so a controller rendering nothing had no row. A
  controller is now listed when a route names it and counts all its actions,
  and an action that renders nothing opens where it is declared instead of
  opening nothing.
- **Scripts and styles in a project that generates its import map.**
  `importmap()` is read whether it takes one entrypoint or a list, and a
  generated `#` alias passed to it is followed to the asset it names. Where
  neither was read a template had no entrypoint, and so no scripts or
  stylesheets beneath it.

## 0.9.3

### Fixed

- **A project that generates its import map.** `importmap.php` is the whole
  import map only while Symfony's own reader reads it. Where a project's
  configuration or PHP names `asset_mapper.importmap.config_reader`, it can
  add entries the file never holds. Bare imports are no longer reported there,
  and a generated `#` alias such as `#app/analytics/modal.js` is followed to
  the mapped asset whose logical path it names. Such a project's files import
  each other that way, so the chain from an entrypoint stopped at the first
  one, and the scripts and stylesheets under its templates and controllers
  were missing. Show diagnostics says what the import map is read from and
  which file names the service.

## 0.9.2

### Changed

- **The status bar stops once the tree is drawn.** It read "asking the
  Symfony console" until the console had answered and what was remembered
  had been confirmed, and nothing waits for either. The row in the tree says
  what is still being asked.
- **Show diagnostics says how long each console command took**, slowest
  first, and the project tooltip names the slowest, so a slow open can be
  read off rather than described.

## 0.9.1

The first open of a project no longer waits for Symfony.

### Fixed

- **Opening a project over a slow console.** The tree waited until every
  console command had answered or hit a fifteen-second cap, so on a remote
  machine six kernel boots at once timed out together, the project appeared
  late, and its routes, components and bundle namespaces came up as
  unavailable until a retry ran against the cache those boots had warmed. A
  project is now drawn as soon as its files are read, with what the console
  said the last time it was opened, and the console is asked after: an
  **Asking the Symfony console** row stands in until it answers, checks that
  need a current answer wait, and a command gets a minute rather than fifteen
  seconds. One that runs out of time says so instead of "Command failed". A
  trust prompt answered during the first read is no longer missed, and every
  workspace folder is drawn before any console is asked.

### Changed

- **Console answers are remembered between sessions**, command by command,
  in workspace state. Routes and components stand in from the last answer
  only until the console answers; namespaces keep falling back to it when
  the console fails, as before. The three configuration answers are kept for
  the first pass and confirmed after it, so a first open boots the kernel
  three times before anything is shown and three times after, and a
  configuration changed while the editor was closed is read again.
- **`var/` is excluded from the file watcher by default.** Symfony writes its
  cache there every time the console boots, and VS Code's own exclusions do
  not cover it. Set `"**/var/**": false` in `files.watcherExclude` to watch
  it again.

## 0.9.0

Routes, blocks and live components read from the template side, and a
binding that asks for something gets it written.

### Added

- **Route parameters.** A route now carries its placeholders, with the
  router's requirements and defaults. Inside `path()` and `url()`, and
  inside `redirectToRoute()` and `generateUrl()` in PHP, the keys complete;
  hover on the route lists its placeholders and hover on a key says what it
  fills. A call that names an unregistered route, or leaves out a placeholder
  its route requires, is reported under
  `wicker.diagnostics.missingRouteParameter`. A key the route does not
  declare is explained, not refused: Symfony appends it as a query string.
  In PHP the route name completes as well.
- **Twig blocks.** Go to Definition on a block name, or on `parent()` inside
  it, opens the block it overrides. Find All References lists every
  definition up and down the inheritance chain, and hover names the ancestor
  a block overrides and the templates overriding it. After `{% block`,
  completion offers the ancestors' names this template has not overridden.
  A top-level block no ancestor defines is reported under
  `wicker.diagnostics.unknownBlock`, because Twig renders nothing for it and
  says nothing. Blocks inside `{% embed %}` read against the embedded
  template, and `{% use %}` counts.
- **Live Components.** In the template of a component the console reports as
  live, `data-model` completes the props marked writable, past modifiers
  such as `on(change)|`, and `live_action()` completes the methods marked as
  actions. Hover says what a name is and Go to Definition opens its
  declaration. A missing prop or action, or a `data-model` on a prop that is
  not writable, is reported under `wicker.diagnostics.unknownLiveMember`.
- **Create and connect edits.** A missing outlet is declared like a missing
  target. A stub written into a TypeScript controller takes a typed event,
  and a controller created for an unregistered identifier is TypeScript when
  the project's controllers are. A relative import written without its
  extension is offered the one that exists. On a `data-controller`
  attribute, a refactoring connects the controller to another through an
  outlet, declaring it in the controller and binding it on the element in
  one edit.

## 0.8.0

A sidebar you can read at a glance and work from with the mouse, and a
faster extension underneath.

### Added

- **Rows are coloured by what they are.** Green for templates, purple for
  PHP, yellow for JavaScript, blue for TypeScript, cyan for API routes, orange
  for Stimulus, magenta for stylesheets, red for components.
  `wicker.sidebar.colors` turns it off; warnings keep their colour.
- **Right-click a row** to open its file to the side, reveal it in the
  Explorer, or copy what it names: a template's logical name, a route's name
  or path, a Stimulus controller's identifier.
- **The sidebar follows the active editor**, as the Explorer follows a file.
  `wicker.sidebar.autoReveal` turns that off.
- **Wicker: Go to Route** and **Wicker: Go to Template** in the Command
  Palette list every route with an action in the workspace, and every
  template by its logical name.
- **Git state on every row.** Folders, namespaces, routes and the project
  itself now carry their file or directory, so the editor's badges reach them
  as they already reached a controller.
- **A warning when the console cannot answer.** Routes, components and
  Stimulus controllers used to be silently absent; the tree now says what
  went unanswered, with the retry and settings actions the namespace warning
  has.
- **Show diagnostics** in the view's overflow menu.

### Changed

- **API routes lists JSON endpoints only.** A route that renders a template
  is a template route, whatever its path.
- **PHP rows wear PHP icons.** An action under its controller, and the row
  naming the controller under a template, keep the class and method glyphs;
  the leaf and the JSON object mark routes.
- **Less work on every keystroke, save and rebuild.** A document is re-parsed
  when typing pauses or a query asks, not at each key; a rebuild searches the
  workspace once; a template change asks the console nothing and a PHP change
  half of what it used to; reads over a remote connection are kept in flight.
- **Commands and providers exist before the first index is built**, so a
  hover or a palette command during the read of a large project answers with
  nothing instead of not existing.

### Fixed

- **A template name with a leading slash, or a `.` or `..` segment, is
  found**, not only accepted. 0.7.0 stopped the diagnostic refusing the name;
  the lookup still failed on it.
- **An `importmap.php` that could not be read** no longer marks every bare
  import in the project as missing.
- **Restricted Mode.** The extension runs in an untrusted workspace, without
  the console. Nothing had told VS Code so, and it disabled the extension
  outright.

## 0.7.0

What points at a file, and what a page actually runs.

### Added

- **A template says what points at it.** Which controller action renders it,
  which pages extend it, and which templates include it, each as rows under the
  template in the sidebar. An included row names the tag it was pulled in with,
  so an include, an embed and a macro import are told apart without opening the
  file.
- **Components and Stimulus controllers are browsable.** Both were already
  discovered and used for completion and hovers, and neither was listed
  anywhere. A component expands to the two files it is made of, which no single
  file names; a controller expands to the templates that mount it, or says
  Unused.
- **A page's Stimulus wiring sits under the template that mounts it.** Actions
  with the event that fires them, targets, values, classes, outlets and params.
  Selecting one opens the attribute itself, including where it is written in a
  layout rather than in the page.
- **`wicker.codeLens.enabled`** turns off the lenses above a template, and the
  lens now counts the templates extending a layout.

### Fixed

- **A template name starting with `/` is no longer reported as an error.**
  Twig's own loader trims leading slashes, so the file is found and only the
  diagnostic was wrong. Backslashes, doubled slashes and `..` now follow the
  rules Twig applies rather than being refused.
- **The tree's leaf icons draw over a remote connection.** An icon addressed by
  file URI is resolved against the window rather than the extension host, so
  over SSH it pointed at a path on the other machine and silently drew nothing.
- **A Stimulus controller declaring a `constructor` reported no targets, values
  or actions at all.** Bracket matching read its table as a plain object, so a
  token naming anything on `Object.prototype` was taken for an opening bracket
  and the matching never balanced again. `toString`, `valueOf` and
  `hasOwnProperty` did the same.
- **The hover names the event a `data-action` relies on** instead of calling it
  the element's default and leaving it to be looked up.

### Changed

- **Opening a project reads each file once.** Its PHP was read for render sites
  and again for the frontend index, and its templates for their contexts and
  again for the same index. Source maps are read only when a row asks about one.
- **The Controllers section no longer costs seconds to expand.** The controller
  list was regrouped and re-sorted from the whole PHP index on every call, then
  filtered by an ownership question asked once per controller. Two hundred
  controllers with four hundred actions measured 313ms and now measure 7ms.
- **Indexing costs less per file**, with PHP tokenised, JavaScript lexed and
  Twig regions marked once each rather than once per question. Grouping three
  thousand template names for the tree went from 49.8ms to 0.8ms, and deciding
  which project owns a file from 4.7us to 1.3us.

## 0.6.1

What a large project was waiting for.

### Fixed

- **The route sections no longer cost seconds.** Working out which files reach
  a route walked every indexed file once per route, and the Stimulus half
  walked them all again inside that. The sidebar ran it on every refresh, so a
  project with 2000 files and 200 routes measured 9.3 seconds. The same work
  now measures a millisecond.
- **A rebuild interrupted by an edit is no longer thrown away.** It restarted
  from nothing whenever a watched file changed while it ran, so where building
  takes seconds the next change usually arrived first and the index could stay
  empty for as long as someone kept working.
- **Generated trees stop triggering rebuilds.** A file appearing under `var`,
  `node_modules` or `.git` queued a full one. `vendor` is still watched, since
  bundle templates and packaged Stimulus controllers are indexed from there.
- **Hover, completion, definition and quick fixes reuse the parse** the index
  already made of that exact text instead of re-reading the document, and the
  scoped view of the index is kept until something can change it.
- **The index has a ceiling.** It held every file's text plus every parsed
  structure with no aggregate bound, roughly nine times the text it came from.
  It stops at the same 32MB the template context index has always used.

## 0.6.0

The connections Stimulus and AssetMapper make by naming convention alone.

### Added

- **Callbacks reach their declaration.** Nothing calls `urlValueChanged()` or
  `outputTargetConnected()`; Stimulus finds them by name because `url` and
  `output` are declared. Each now navigates to the declaration that causes it
  to run, and says that renaming one without the other stops it silently.
- **Stylesheets navigate.** `@import` and `url()` open what they point at,
  resolved relative to the stylesheet, with a bare specifier falling back to a
  logical asset path.
- **Action parameters are explained.** `data-<controller>-<name>-param` says
  what it becomes in the handler, `event.params.name`, and that the two names
  must simply agree because nothing declares them.

### Fixed

- An asset reference addressing part of a file resolves. `icons.svg#pin` names
  a symbol inside a mapped file and `f.woff2?v=2` busts a cache; matching
  either literally found nothing and made a working reference look broken.

## 0.5.0

Stimulus and AssetMapper, and the connections between them.

### Added

- **AssetMapper.** Configured roots, namespaces and exclusions read from the
  console and the asset map walked from them. `asset()` completes logical paths
  and opens the file behind one; `importmap()` completes entrypoints only.
- **Import specifiers** navigate in JavaScript and TypeScript, relative against
  the importing file and bare against `importmap.php`, which is where a `#`
  alias is declared. Unresolvable imports are reported, with each check
  suspended when the discovery it depends on is unavailable.
- **Stylesheets beneath a template**, found by whatever route reaches them: a
  direct `asset()` link, an importmap entrypoint, a Stimulus controller, and
  the `@import` chain of any stylesheet those lead to.
- **Stimulus CSS classes** end to end: `static classes`, the
  `data-<identifier>-<name>-class` attribute and the helper's class argument.
- **Action descriptors in full.** Events, key filters, `window` and `document`
  targets and action options all complete, not only the method.
- **Events between controllers.** `this.dispatch('changed')` is offered to a
  listener as `<identifier>:changed`, and the composed name opens the dispatch.
- **Generated members.** `statusUrlValue`, `hasBusyClass` and `outputTarget`
  complete after `this.` and lead back to the declaration they came from.
- **Value types and defaults**, shown wherever the value appears.
- **Outlets**: declarations, generated properties, callbacks, receiver methods,
  Twig bindings in every helper form, and Find All References across both.
- **Explanations in the project's own names.** A binding says which method an
  event calls and in which file. A binding that connects to nothing says which
  of the three ways it failed, since Stimulus reports none of them.
- **A quick fix that writes the missing member**, adding a method inside the
  class body or a name to its static list.
- Declared Stimulus members are coloured in JavaScript and TypeScript through a
  themeable `wicker.stimulusMember` colour.

### Fixed

- JSON endpoints appear under their controller in the sidebar. Action rows came
  from render sites alone, so an action returning JSON had no row at all while
  its route was listed under API routes.
- Route icons are decided in one place. The same route could be drawn as a
  globe in its section and a leaf under its controller, and the leaf claims a
  template is rendered.
- The Scripts group has an icon that exists. `code-block` is not a codicon, and
  `ThemeIcon` draws nothing for an unknown id without reporting a problem.

## 0.4.0

### Added

- Stimulus controller, action, target and value completion/navigation from Twig
  helpers and HTML attributes, using the project's runtime configuration and
  direct JavaScript/TypeScript declarations, including unsaved member edits.
- Route completion/navigation in Twig, fetch-to-controller/template navigation,
  Template routes and API routes in the sidebar, and Find All References for
  explicit Twig/JS consumers.
- JSON response field completion and declaration navigation in JavaScript and
  inline Twig scripts, following local awaited fetch/json assignments, literal
  PHP response arrays and Twig-supplied Stimulus URL values.
- Controller action rows show their HTTP method and URL first, keeping the PHP
  method name as secondary detail. Without route discovery, template targets
  provide context beside the method name.
- Distinct icons for each tree object type. Twig templates use a leaf, Twig
  routes use a leaf with a route arrow, and JSON routes use the object icon.
- Route rows sort by URL path in both route sections and under controllers.
- Controller dependencies link directly to project services, repositories,
  entities and other declared types, following unsaved source edits.
- Associated scripts beneath Twig templates and controllers, connected through
  Stimulus bindings, literal template relationships and route consumers. Local
  source maps let the tree prefer TypeScript over its generated JavaScript.

## 0.3.0

### Added

- Twig Component name completion, hover and navigation from HTML-like tags,
  `component()` and component tags, using Symfony's registered class/template
  pairs. Prop completion and navigation cover direct PHP properties, setters,
  mount parameters and anonymous `{% props %}`, including unsaved source edits.
- Twig local-variable completion and hover for assignments, loop bindings,
  macro parameters and literal `with` scopes. Literal includes and inheritance
  carry context across files, respecting `only`, overrides and project boundaries.
  Hover identifies possible PHP/Twig sources. Follows unsaved edits and file
  changes without adding unknown-variable diagnostics.
- Twig filter and function completion using the project's `debug:twig` output,
  including custom registrations. Hover shows discovered metadata and official
  references for standard names. Wildcard registrations resolve without being
  inserted as literal callable names.
- Unknown Twig filter/function warnings when discovery is fresh and complete,
  configurable through `wicker.diagnostics.unknownCallable`. Application PHP,
  configuration and dependency changes refresh discovery automatically. Warnings
  are suspended for unsaved project changes or unavailable/incomplete discovery.

### Fixed

- Rebuild again when a project change arrives during an in-flight refresh,
  preventing older discovery results from overwriting newer project state.

## 0.2.0

### Added

- Controllers and Templates sections in the Wicker sidebar. Expand controller
  actions to browse literal render targets, jump to PHP calls or attributes,
  and open their Twig files. Follows unsaved edits and shows unresolved targets.
- Twig variable completion and hover from literal controller context keys.
  Hover identifies each PHP source and explains when only some render calls
  supply a variable. Follows unsaved edits, respects local bindings and
  `wicker.enable`, and keeps nested workspace contexts separate.
- Wicker sidebar with a monochrome leaf Activity Bar icon. Browse templates by
  project, namespace and folder, see the namespace source, reveal the current template,
  refresh the index, and open Wicker settings. Includes empty and disabled states.
  Bundle namespaces are hidden by default, with a workspace-persistent toggle
  to show them. Application templates and overrides remain visible.
- "Rendered by" links above Twig templates jump to each PHP render call or
  `#[Template]` attribute that resolves to the file. Links follow unsaved PHP
  edits, file creation, changes, renames and deletion, and template overrides.
  They respect `wicker.enable` and VS Code's `editor.codeLens` setting.

### Removed

- Persistent Wicker status bar item. Namespace status and project details are
  available from the Wicker sidebar.

### Changed

- Hide minimap region headings in Twig by default. Folding markers for ordinary
  Twig blocks were producing oversized labels containing raw template syntax.
- Moved namespace source information into the project tooltip. Limited
  resolution shows a warning with Retry and Settings actions. The project
  context menu's Show diagnostics action opens a report for that project;
  normal tree rows no longer open Output.

## 0.1.1

### Fixed

- `wicker.enable` now works. It was declared in the settings but read by
  nothing, so turning Wicker off left every feature running. Setting it to
  false now silences navigation, hover, completion, colouring, quick fixes and
  diagnostics together, and hides the status bar item.

### Changed

- General PHP language support is no longer on the roadmap. VS Code selects a
  single provider for completion and for semantic tokens, so competing there
  with an established PHP extension either replaces a mature implementation or
  ships features that silently never run. Wicker stays on Symfony and Twig and
  expects to sit alongside a PHP extension.

## 0.1.0

First release. The bridge between a Symfony controller and the Twig template it
renders.

### Added

- **Go to definition** on every template name, from PHP and from Twig.
- **Hover** naming the resolved file, the kind of reference that reached it, and
  the variables the controller passes alongside.
- **Completion** of indexed template names inside the quotes.
- **Diagnostics** for a name that resolves to nothing, telling a missing file
  apart from an unregistered namespace, and staying silent on a name built at
  runtime.
- **Quick fix** creating the missing template, scaffolded and opened. It
  declines when the namespace is unregistered, since there is nowhere to put a
  file Twig could load.
- **Semantic colouring** of template names that resolve, so the references the
  extension understands are visible in the code rather than only on hover.
- **Twig syntax highlighting**, with HTML, JavaScript and CSS embedded.
- **Namespace resolution** from `bin/console debug:twig`, remembered so a
  stopped container does not lose it, falling back to
  `config/packages/twig.yaml` where no PHP is reachable at all.

References covered: `render()` and its siblings, `#[Template]`, and named
arguments in PHP; `extends`, `include`, `embed`, `use`, `import`, `from` and the
`include()` and `source()` functions in Twig.

### Notes

The extension ships no third-party runtime code. The Twig lexer, the PHP lexer
and the YAML reader were written for it.

Install from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=WilliamSmithE.wicker),
or from the `.vsix` attached to the release.
