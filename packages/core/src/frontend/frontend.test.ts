import { describe, expect, it } from 'vitest';
import { FrontendIndex } from './index.js';
import { javascriptTokens } from './javascript.js';
import { normalizeStimulusControllerName, scanFrontend, scanPhpStimulusAttributes, stimulusControllerOutletEdit } from './references.js';
import { responseAccessAt } from './responseAccess.js';
import { endpointActions, routeForUrl, routesFromDebug, type SymfonyRoute } from './routes.js';
import { typescriptSourceForJavascript } from './sourceMaps.js';
import { stimulusClassProperties, stimulusControllerContextAt, stimulusDeclarationRanges, stimulusGeneratedMembers, stimulusIdentifier, stimulusMemberUseRanges, stimulusSource } from './stimulus.js';

const route: SymfonyRoute = { name: 'api_status', path: '/api/status', methods: 'GET', controller: 'App\\Controller\\StatusController::status', format: '', parameters: [] };

describe('route parameters', () => {
  it('reads placeholders, requirements and defaults from the router', () => {
    const routes = routesFromDebug(JSON.stringify({ item_show: {
      path: '/items/{id}/{page<\\d+>?1}/{_format}', host: '{tenant}.example.com', method: 'GET',
      defaults: { _controller: 'App\\Controller\\ItemController::show', _format: 'html', _canonical_route: 'item' },
      requirements: { id: '\\d+' },
    } }));
    expect(routes?.[0]?.canonical).toBe('item');
    expect(routes?.[0]?.parameters).toEqual([
      { name: 'tenant', required: true },
      { name: 'id', required: true, requirement: '\\d+' },
      { name: 'page', required: false, requirement: '\\d+', default: '1' },
      { name: '_format', required: false, default: 'html' },
    ]);
  });

  it('reads the keys a path() call passes, and knows when it cannot', () => {
    const scan = scanFrontend(`{{ path('item_show', {id: item.id, 'page': 2}) }} {{ url('item_show') }} `
      + `{{ path('item_show', params) }} {{ path('item_show', {id: 1}|merge(extra)) }} {{ path('item_show', {id: `, true);
    expect(scan.routeCalls.map((call) => call.keys)).toEqual([['id', 'page'], [], undefined, undefined, ['id']]);
    expect(scan.routeCalls[0]?.arguments).toBeDefined();
    expect(scan.references.filter((ref) => ref.kind === 'routeParameter').map((ref) => [ref.name, ref.route]))
      .toEqual([['id', 'item_show'], ['page', 'item_show'], ['id', 'item_show']]);
  });
});
describe('Stimulus declarations', () => {
  it('maps nested JS/TS names using StimulusBundle conventions', () => {
    expect(stimulusIdentifier('admin/user_card_controller.ts')).toBe('admin--user-card');
    expect(stimulusIdentifier('hello-controller.js')).toBe('hello');
    expect(stimulusIdentifier('helper.js')).toBeUndefined();
  });
  it('reads direct actions, target strings and top-level value keys with exact ranges', () => {
    const source = `import { Controller } from '@hotwired/stimulus';
      export default class extends Controller {
        static targets = ['output', 'status'];
        static values = { url: String, itemCount: { type: Number, default: 1 } };
        connect() { this.start(); }
        async refresh(event) { const text = 'fake() {}'; }
        #secret() {}
        static utility() {}
        get result() { return 1; }
        urlValueChanged() {}
        outputTargetConnected() {}
        reset() {}
      }`;
    const parsed = stimulusSource(source);
    expect(parsed.actions.map((entry) => entry.name)).toEqual(['refresh', 'reset']);
    expect(parsed.targets.map((entry) => entry.name)).toEqual(['output', 'status']);
    expect(parsed.values.map((entry) => entry.name)).toEqual(['url', 'itemCount']);
    for (const entry of [...parsed.actions, ...parsed.targets, ...parsed.values]) {
      expect(source.slice(entry.range.start, entry.range.end)).toBe(entry.name);
    }
  });
  it('ignores comments, computed members and side-effect modules', () => {
    expect(stimulusSource('// export default class { fake() {} }').actions).toEqual([]);
    expect(stimulusSource('export default class { [method]() {} }').actions).toEqual([]);
    expect(stimulusSource('export function connect() {}').actions).toEqual([]);
  });

  /*
   * Names that also exist on Object.prototype. Bracket matching looked its
   * table up as a plain object, so `constructor` answered with the Object
   * constructor, counted as an opening bracket, and left the stack unbalanced
   * for the rest of the class: a controller with a constructor reported no
   * members whatsoever.
   */
  /*
   * Brackets are matched for the whole stream at once rather than scanned from
   * each one, so malformed source has to degrade the same way: an unbalanced
   * or wrongly closed bracket matches nothing, and takes only itself with it.
   */
  it('reads what it can from unbalanced brackets', () => {
    expect(stimulusSource('export default class extends Controller { static targets = [\'a\';')
      .targets.map((entry) => entry.name)).toEqual([]);
    expect(() => stimulusSource('export default class extends Controller { a() { ( } }')).not.toThrow();
    expect(() => stimulusSource('export default class extends Controller { )]} }')).not.toThrow();

    // A stray closing bracket does cost the rest of the class, which both the
    // per-bracket scan and the whole-stream matching agree on. Pinned as it
    // stands rather than as it ought to be, so that improving the recovery
    // shows up here as a change instead of passing unnoticed.
    const parsed = stimulusSource(`export default class extends Controller {
        broken() { const x = ]; }
        static targets = ['output'];
      }`);
    expect(parsed.targets.map((entry) => entry.name)).toEqual([]);
  });

  const prototypeNames = [
    'constructor(...args) { super(...args); }',
    'toString() { return \'\'; }',
    'valueOf() { return 0; }',
    'hasOwnProperty(name) { return false; }',
  ];
  it.each(prototypeNames)('reads members past a method named %s', (method) => {
    const parsed = stimulusSource(`export default class extends Controller {
        static targets = ['output'];
        static values = { url: String };
        ${method}
        refresh() {}
      }`);
    expect(parsed.targets.map((entry) => entry.name)).toEqual(['output']);
    expect(parsed.values.map((entry) => entry.name)).toEqual(['url']);
    expect(parsed.actions.map((entry) => entry.name)).toContain('refresh');
  });

  it('reads methods immediately following semicolon-free class fields', () => {
    const parsed = stimulusSource(`import { Controller } from '@hotwired/stimulus';
      export default class extends Controller {
        static targets = ['username', 'password']

        prefillJohnUser() {}
        prefillJaneAdmin() {}
      }`);
    expect(parsed.targets.map((entry) => entry.name)).toEqual(['username', 'password']);
    expect(parsed.actions.map((entry) => entry.name)).toEqual(['prefillJohnUser', 'prefillJaneAdmin']);
  });

  it('reads compiled esbuild/Rollup default exports, TS abstract classes, and generic object arguments', () => {
    const bundled = stimulusSource(`
      var DropzoneController = class DropzoneController extends Controller {
        static targets = ['input', 'preview'];
        clear() {}
      };
      export { DropzoneController as default };
    `);
    expect(bundled.superClass).toBe('Controller');
    expect(bundled.targets.map((entry) => entry.name)).toEqual(['input', 'preview']);
    expect(bundled.actions.map((entry) => entry.name)).toEqual(['clear']);

    const generic = stimulusSource(`
      export default abstract class<T> extends Controller<Element & { __vue_app__?: App<Element> }> {
        static values = { component: String, props: Object };
        render() {}
      }
    `);
    expect(generic.superClass).toBe('Controller');
    expect(generic.values.map((entry) => entry.name)).toEqual(['component', 'props']);
    expect(generic.actions.map((entry) => entry.name)).toEqual(['render']);
  });

  it('keeps nested backtick template literals balanced and captures this.* accesses inside them', () => {
    const source = `export default class extends Controller {
      static values = { createOptionText: String };
      render(data) {
        return \`<div class="create">\${this.createOptionTextValue.replace('%p%', \`<strong>\${data.input}</strong>\`)}</div>\`;
      }
      reset() {}
    }`;
    const parsed = stimulusSource(source);
    expect(parsed.accesses.map((entry) => entry.name)).toContain('createOptionTextValue');
    expect(parsed.actions.map((entry) => entry.name)).toEqual(['render', 'reset']);
  });
});

describe('value types and defaults', () => {
  const values = stimulusSource(`export default class extends Controller {
    static values = {
      url: String,
      itemCount: { type: Number, default: 1 },
      tags: { type: Array, default: ['a', 'b'] },
      options: { type: Object, default: { deep: true } },
      ready: { type: Boolean },
      computed: someType,
    };
  }`).values;
  const byName = (name: string): typeof values[number] | undefined => values.find((value) => value.name === name);

  it('reads the short form, where the type is named directly', () => {
    expect(byName('url')).toMatchObject({ type: 'String' });
    expect(byName('url')?.defaultText).toBeUndefined();
  });

  it('reads the object form, with both type and default', () => {
    expect(byName('itemCount')).toMatchObject({ type: 'Number', defaultText: '1' });
    expect(byName('ready')).toMatchObject({ type: 'Boolean' });
  });

  it('keeps a structured default whole rather than its first token', () => {
    expect(byName('tags')).toMatchObject({ type: 'Array', defaultText: "['a', 'b']" });
    expect(byName('options')).toMatchObject({ type: 'Object', defaultText: '{ deep: true }' });
  });

  it('claims no type it cannot read literally', () => {
    expect(byName('computed')?.type).toBeUndefined();
  });

  it('still finds every declared name', () => {
    expect(values.map((value) => value.name))
      .toEqual(['url', 'itemCount', 'tags', 'options', 'ready', 'computed']);
  });
});

describe('stimulusGeneratedMembers', () => {
  const source = `export default class extends Controller {
    static targets = ['output'];
    static values = { statusUrl: String };
    static classes = ['error-state'];
    static outlets = ['wicker-counter'];
  }`;
  const members = stimulusGeneratedMembers(stimulusSource(source));
  const named = (kind: string): string[] => members.filter((m) => m.kind === kind).map((m) => m.name);

  it('names the properties a target generates', () => {
    expect(named('target')).toEqual(['outputTarget', 'outputTargets', 'hasOutputTarget']);
  });

  it('names the properties a value generates', () => {
    expect(named('value')).toEqual(['statusUrlValue', 'hasStatusUrlValue']);
  });

  it('camel-cases class and outlet names, which may contain dashes', () => {
    expect(named('class')).toEqual(['errorStateClass', 'errorStateClasses', 'hasErrorStateClass']);
    expect(named('outlet')).toContain('wickerCounterOutlet');
  });

  it('carries each property back to the declaration it came from', () => {
    const busy = members.find((member) => member.name === 'errorStateClass');
    expect(busy?.declaration.name).toBe('error-state');
    expect(source.slice(busy!.declaration.range.start, busy!.declaration.range.end)).toBe('error-state');
  });

  it('generates nothing for a controller that declares nothing', () => {
    expect(stimulusGeneratedMembers(stimulusSource('export default class {}'))).toEqual([]);
  });
});

describe('dispatched events', () => {
  const source = `export default class extends Controller {
    add() {
      this.dispatch('added', { detail: { id: 1 } });
      this.dispatch('changed');
    }
    quiet() {
      this.dispatch('raw', { prefix: false });
      this.dispatch(computedName);
    }
  }`;
  const found = stimulusSource(source).dispatches;

  it('reads every literal dispatched name', () => {
    expect(found.map((entry) => entry.name)).toEqual(['added', 'changed', 'raw']);
    for (const entry of found) {
      expect(source.slice(entry.range.start, entry.range.end)).toBe(entry.name);
    }
  });

  it('marks a call that overrides the prefix, whose event name it cannot compose', () => {
    // Stimulus emits "<identifier>:added" by default. A prefix option changes
    // that, and the option's value is not read, so no claim is made.
    expect(found.filter((entry) => entry.defaultPrefix).map((entry) => entry.name)).toEqual(['added', 'changed']);
  });

  it('reads nothing from a computed name', () => {
    expect(found.some((entry) => entry.name.includes('computed'))).toBe(false);
  });
});

describe('stimulusDeclarationRanges', () => {
  const source = `import { Controller } from '@hotwired/stimulus';
export default class extends Controller {
  static values = { statusUrl: String, fragmentUrl: String };
  static targets = ['output'];
  static outlets = ['wicker-counter'];
  static classes = ['loading', 'error-state'];
  async refresh() { const response = await fetch(this.statusUrlValue); this.outputTarget.textContent = 'x'; }
}`;

  function marked(ranges: readonly { start: number; end: number }[]): string[] {
    return ranges.map((range) => source.slice(range.start, range.end));
  }

  it('marks every declared value, target, outlet and class', () => {
    expect(marked(stimulusDeclarationRanges(stimulusSource(source))))
      .toEqual(['statusUrl', 'fragmentUrl', 'output', 'wicker-counter', 'loading', 'error-state']);
  });

  it('marks neither the types beside a value nor the accessors generated from it', () => {
    // The colour says "this name is declared here". String is a type, and
    // statusUrlValue is a use of the declaration rather than another one.
    const text = marked(stimulusDeclarationRanges(stimulusSource(source)));
    expect(text).not.toContain('String');
    expect(text).not.toContain('statusUrlValue');
    expect(text).not.toContain('outputTarget');
  });

  it('returns nothing for a file that declares no members', () => {
    expect(stimulusDeclarationRanges(stimulusSource('export default class {}'))).toEqual([]);
  });

  it('keeps each kind of member apart', () => {
    const info = stimulusSource(source);
    expect(info.classes.map((member) => member.name)).toEqual(['loading', 'error-state']);
    expect(info.targets.map((member) => member.name)).toEqual(['output']);
    expect(info.outlets.map((member) => member.name)).toEqual(['wicker-counter']);
  });
});

describe('stimulusClassProperties', () => {
  it('names the properties a logical class generates', () => {
    expect(stimulusClassProperties('loading'))
      .toEqual(['loadingClass', 'loadingClasses', 'hasLoadingClass']);
  });

  it('camel-cases a hyphenated name the way Stimulus does', () => {
    expect(stimulusClassProperties('error-state'))
      .toEqual(['errorStateClass', 'errorStateClasses', 'hasErrorStateClass']);
  });
});

describe('Twig/JavaScript frontend references', () => {
  it('connects helper controllers, actions, targets, values and route bindings', () => {
    const source = `{{ stimulus_controller('status', {url: path('api_status')}) }}
      {{ stimulus_action('status', 'refresh', 'click')|stimulus_target('status', 'output') }}`;
    const parsed = scanFrontend(source, true);
    expect(parsed.references.map((entry) => [entry.kind, entry.name])).toEqual([
      ['controller', 'status'], ['value', 'url'], ['route', 'api_status'], ['controller', 'status'], ['action', 'refresh'], ['controller', 'status'], ['target', 'output'],
    ]);
    expect(parsed.bindings[0]).toMatchObject({ controller: 'status', value: 'url', endpoint: { kind: 'route', name: 'api_status' } });
    for (const entry of parsed.references) { expect(source.slice(entry.range.start, entry.range.end)).toBe(entry.name); }
  });
  it('reads logical CSS class names from the helper and the HTML attribute', () => {
    const source = `{{ stimulus_controller('slideshow', {}, {loading: 'spinner border', 'error-state': 'red'}) }}
      <div data-slideshow-loading-class="spinner border"></div>`;
    const parsed = scanFrontend(source, true);
    const classes = parsed.references.filter((ref) => ref.kind === 'class');
    expect(classes.map((ref) => [ref.controller, ref.name]))
      .toEqual([['slideshow', 'loading'], ['slideshow', 'error-state'], [undefined, 'slideshow-loading']]);
    for (const entry of classes) { expect(source.slice(entry.range.start, entry.range.end)).toBe(entry.name); }
  });

  it('treats the mapped CSS as stylesheet content rather than a declaration', () => {
    // Only the key is a Stimulus name. "spinner border" is ordinary CSS and
    // claiming it would put the extension's colour on someone else's classes.
    const parsed = scanFrontend(`{{ stimulus_controller('slideshow', {}, {loading: 'spinner border'}) }}`, true);
    expect(parsed.references.filter((ref) => ref.name.includes('spinner'))).toEqual([]);
  });

  it('accepts the class map as a named argument', () => {
    const parsed = scanFrontend(`{{ stimulus_controller('slideshow', controllerClasses: {loading: 'spinner'}) }}`, true);
    expect(parsed.references.filter((ref) => ref.kind === 'class').map((ref) => ref.name)).toEqual(['loading']);
  });

  it('reads the event half of an action descriptor, which nothing else checks', () => {
    const source = `<div data-action="keydown.enter@window->search#submit:prevent click->cart#add"></div>`;
    const parsed = scanFrontend(source, true);
    expect(parsed.references.map((ref) => [ref.kind, ref.name])).toEqual([
      ['event', 'keydown'], ['keyFilter', 'enter'], ['eventTarget', 'window'],
      ['actionOption', 'prevent'], ['controller', 'search'], ['action', 'submit'],
      ['event', 'click'], ['controller', 'cart'], ['action', 'add'],
    ]);
    for (const entry of parsed.references) { expect(source.slice(entry.range.start, entry.range.end)).toBe(entry.name); }
  });

  it('reports no event text for a descriptor relying on the element default', () => {
    // `<button data-action="cart#add">` binds click without naming it, so
    // there is no event text to point at. The event itself is still known,
    // separately, because the element it was written on says which it is.
    const parsed = scanFrontend('<button data-action="cart#add"></button>', true);
    expect(parsed.references.map((ref) => ref.kind)).toEqual(['controller', 'action']);
    const action = (source: string): { event?: string; defaultEvent?: string } =>
      scanFrontend(source, true).references.at(-1)!;
    expect(action('<button data-action="cart#add"></button>').event).toBeUndefined();
    expect(action('<button data-action="cart#add"></button>').defaultEvent).toBe('click');
    expect(action('<FORM data-action="cart#save"></FORM>').defaultEvent).toBe('submit');
    // A written event is the one that fires; nothing is implied over it.
    expect(action('<button data-action="keydown->cart#add">')).toMatchObject({ event: 'keydown' });
    expect(action('<button data-action="keydown->cart#add">').defaultEvent).toBeUndefined();
    // Stimulus attaches click to any element it has no default for, but that
    // is a runtime fallback rather than something this element states.
    expect(action('<div data-action="cart#add"></div>').defaultEvent).toBeUndefined();
  });

  it('reads logical asset paths and importmap entrypoints', () => {
    const source = `<link rel="stylesheet" href="{{ asset('styles/app.css') }}">
      {{ importmap('app') }}`;
    const parsed = scanFrontend(source, true);
    expect(parsed.references.map((ref) => [ref.kind, ref.name]))
      .toEqual([['asset', 'styles/app.css'], ['entrypoint', 'app']]);
    for (const entry of parsed.references) { expect(source.slice(entry.range.start, entry.range.end)).toBe(entry.name); }
  });

  it('leaves a computed asset path alone rather than guessing at it', () => {
    expect(scanFrontend(`{{ asset('images/' ~ name ~ '.png') }}`, true).references).toEqual([]);
    expect(scanFrontend(`{{ importmap(entrypoints) }}`, true).references).toEqual([]);
  });

  it('reads every literal in the list importmap() takes, which is how a page adds its own entrypoint', () => {
    const source = `{{ importmap(['app', "#app/pages/dashboard.js", 'pages/' ~ name, other]) }}`;
    const parsed = scanFrontend(source, true);
    // The computed element and the variable name nothing; the literals stand.
    expect(parsed.references.map((ref) => [ref.kind, ref.name]))
      .toEqual([['entrypoint', 'app'], ['entrypoint', '#app/pages/dashboard.js']]);
    for (const entry of parsed.references) { expect(source.slice(entry.range.start, entry.range.end)).toBe(entry.name); }
  });

  it('handles multiple controllers, action options and target lists', () => {
    const source = `<div data-controller="status other" data-action="click->status#refresh:prevent keydown.enter@window->other#run"
      data-status-target="output status" data-status-url-value="{{ path('api_status') }}"></div>`;
    const parsed = scanFrontend(source, true);
    expect(parsed.references.filter((ref) => ref.kind === 'action').map((ref) => [ref.controller, ref.name])).toEqual([['status', 'refresh'], ['other', 'run']]);
    expect(parsed.references.filter((ref) => ref.kind === 'target').map((ref) => ref.name)).toEqual(['output', 'status']);
    expect(parsed.bindings).toHaveLength(1);
  });
  it('offers empty names at helper and HTML editing positions', () => {
    expect(scanFrontend(`{{ stimulus_action('status', '') }}`, true).references.at(-1)).toMatchObject({ kind: 'action', name: '' });
    expect(scanFrontend('<div data-controller="status ">', true).references.at(-1)).toMatchObject({ kind: 'controller', name: '' });
    expect(scanFrontend('<button data-action="click->status#">', true).references.at(-1)).toMatchObject({ kind: 'action', name: '' });
  });
  it('ignores Twig comments/verbatim, HTML comments and JS markup strings', () => {
    const source = `{# {{ stimulus_controller('fake') }} #}
      {% verbatim %}{{ stimulus_controller('fake') }}<div data-controller="fake">{% endverbatim %}
      <!-- <div data-controller="fake"> -->
      <!-- {{ stimulus_controller('fake') }} {{ path('fake') }} -->
      <script>const example = '<div data-controller="fake">'; // fetch('/api/status')
      fetch('/api/status');</script>`;
    expect(scanFrontend(source, true).references.map((ref) => ref.kind)).toEqual(['url']);
  });
  it('does not treat arbitrary URL strings or concatenated fetch arguments as requests', () => {
    expect(scanFrontend(`const url = '/api/status'; /* fetch('/api/status') */ fetch('/api/' + id);`, false).references).toEqual([]);
    expect(scanFrontend(`fetch('//external.test/api/status')`, false).references).toEqual([]);
    expect(scanFrontend(`client.fetch('/api/status')`, false).requests).toEqual([]);
    expect(scanFrontend(`<script>const url = "{{ path('api_status') }}";</script>`, true).requests).toEqual([]);
    expect(scanFrontend(`<script>fetch("{{ path('api_status') }}")</script>`, true).requests[0]).toMatchObject({ kind: 'route', name: 'api_status' });
  });

  /*
   * Each block is lexed as its own span of the one template, so a reader that
   * confuses two spans reports the first block's code as the second's. The
   * offsets are checked as well as the names, because a wrong span still
   * yields plausible-looking names while pointing at the wrong text.
   */
  it('keeps two script blocks in one template apart', () => {
    const source = [
      `<script>fetch('/api/first');</script>`,
      `<p>between</p>`,
      `<script>fetch('/api/second');</script>`,
    ].join('\n');
    const scan = scanFrontend(source, true);

    expect(scan.requests.map((request) => request.name)).toEqual(['/api/first', '/api/second']);
    for (const request of scan.requests) {
      expect(source.slice(request.range.start, request.range.end)).toBe(request.name);
    }
    expect(scan.scripts.length).toBe(2);
  });
});

describe('endpoint declarations', () => {
  it('reads actual debug:router JSON and rejects malformed data', () => {
    expect(routesFromDebug(JSON.stringify({ api_status: { path: '/api/status', method: 'GET', defaults: { _controller: route.controller } } }))).toEqual([route]);
    expect(routesFromDebug('invalid')).toBeUndefined();
    expect(routesFromDebug('{"routes":[]}')).toBeUndefined();
    expect(routesFromDebug('[]')).toBeUndefined();
  });
  it('resolves only unambiguous literal URLs', () => {
    expect(routeForUrl([route], '/api/status?verbose=1')).toEqual(route);
    expect(routeForUrl([route, { ...route, name: 'other' }], '/api/status')).toBeUndefined();
    expect(routeForUrl([{ ...route, path: '/api/{id}' }], '/api/12')).toBeUndefined();
  });
  it('reads JSON keys, nested shapes and rendered templates in their own actions', () => {
    const source = `<?php namespace App\\Controller;
      use Symfony\\Component\\HttpFoundation\\JsonResponse as Json;
      #[Route('/api')]
      class StatusController {
        #[Route('/status', name: 'api_status', methods: ['GET'])]
        public function status(): Json { return new Json(['message' => 'Ready', 'meta' => ['total' => 2]]); }
        public function fragment() { return $this->render('status/fragment.html.twig'); }
      }`;
    const actions = endpointActions(source);
    expect(actions[0]).toMatchObject({ className: 'App\\Controller\\StatusController', methodName: 'status', json: true });
    expect(actions[0]?.fields.map((field) => field.name)).toEqual(['message', 'meta']);
    expect(actions[0]?.fields[1]?.fields[0]?.name).toBe('total');
    expect(actions[1]?.templates).toEqual(['status/fragment.html.twig']);
    for (const field of actions[0]!.fields) { expect(source.slice(field.range.start, field.range.end)).toBe(field.name); }
  });
  it('only suggests fields shared by all return branches', () => {
    const source = `<?php class C { function status() { if ($error) { return $this->json(['message' => 'Error']); } return $this->json(['message' => 'OK', 'count' => 2]); } }`;
    expect(endpointActions(source)[0]?.fields.map((field) => field.name)).toEqual(['message']);
    expect(endpointActions(source.replace("['message' => 'Error']", '$dynamic'))[0]?.fields).toEqual([]);
  });
  it('ignores fake declarations in PHP strings and nested function returns', () => {
    const source = `<?php class C { function status() { $f = function () { return $this->json(['fake' => 1]); }; return $this->json(['real' => 1]); } }`;
    expect(endpointActions(source)[0]?.fields.map((field) => field.name)).toEqual(['real']);
  });

  it('ignores anonymous classes and preserves returns past fn() arrows, ::class, and group use aliases', () => {
    const source = `<?php
      namespace App\\Controller;
      use Symfony\\Component\\HttpFoundation\\{Response, JsonResponse as Jr};
      $fixer = new class implements FixerInterface {
        public function getName() { return 'x'; }
      };
      class ApiController {
        public function check($items) {
          if (array_any($items, fn($x) => $x > 0) && $items !== Foo::class) {
            return new Jr(['found' => true]);
          }
          return new Jr(['found' => false]);
        }
      }`;
    const actions = endpointActions(source);
    expect(actions.map((a) => `${a.className}::${a.methodName}`)).toEqual(['App\\Controller\\ApiController::check']);
    expect(actions[0]?.json).toBe(true);
    expect(actions[0]?.fields.map((f) => f.name)).toEqual(['found']);
  });
});

describe('response field access', () => {
  const prefix = `async function show() { const response = await fetch('/api/status'); const data = await response.json(); `;
  it('follows local await fetch/json assignments through nested property access', () => {
    const source = `${prefix}data.meta.to }`;
    expect(responseAccessAt(source, source.indexOf('to }') + 2, false)).toMatchObject({ name: 'to', path: ['meta'], endpoint: { kind: 'url', name: '/api/status' } });
    const empty = `${prefix}data. }`;
    expect(responseAccessAt(empty, empty.indexOf('data. }') + 5, false)?.name).toBe('');
  });
  it('connects a Stimulus URL value and inline Twig route generation', () => {
    const value = `${prefix.replace("'/api/status'", 'this.urlValue')}data.message }`;
    expect(responseAccessAt(value, value.indexOf('message') + 3, false)?.endpoint).toMatchObject({ kind: 'stimulus-value', name: 'url' });
    const inline = `<script>${prefix.replace("'/api/status'", `"{{ path('api_status') }}"`)}data.message }</script>`;
    expect(responseAccessAt(inline, inline.indexOf('message') + 3, true)?.endpoint).toMatchObject({ kind: 'route', name: 'api_status' });
  });
  it('does not leak across functions or through reassignment, comments and unrelated objects', () => {
    const other = `${prefix}} function other() { data.message }`;
    expect(responseAccessAt(other, other.lastIndexOf('message') + 3, false)).toBeUndefined();
    const overwritten = `${prefix}data = other; data.message }`;
    expect(responseAccessAt(overwritten, overwritten.lastIndexOf('message') + 3, false)).toBeUndefined();
    const comment = `${prefix}// data.message\n }`;
    expect(responseAccessAt(comment, comment.indexOf('message') + 3, false)).toBeUndefined();
  });
});

describe('what points at a template', () => {
  const index = (): FrontendIndex => {
    const built = new FrontendIndex();
    built.update('templates/page.html.twig',
      `{% extends 'base.html.twig' %}{% include '_row.html.twig' %}{% import '_macros.html.twig' as m %}`);
    built.update('templates/other.html.twig', `{% embed '_row.html.twig' %}{% endembed %}`);
    return built;
  };

  it('separates extending from including, and names the tag each used', () => {
    expect(index().extendedBy('base.html.twig')).toEqual(['templates/page.html.twig']);
    expect(index().includedBy('base.html.twig')).toEqual([]);
    expect(index().includedBy('_row.html.twig')).toEqual([
      { projectPath: 'templates/other.html.twig', kind: 'embed' },
      { projectPath: 'templates/page.html.twig', kind: 'include' },
    ]);
    expect(index().includedBy('_macros.html.twig')).toEqual([
      { projectPath: 'templates/page.html.twig', kind: 'import' },
    ]);
    // Both directions share one walk, so an edit has to discard both.
    const built = index();
    built.update('templates/page.html.twig', '<p>nothing now</p>');
    expect(built.extendedBy('base.html.twig')).toEqual([]);
    expect(built.includedBy('_row.html.twig')).toEqual([
      { projectPath: 'templates/other.html.twig', kind: 'embed' },
    ]);
  });

  // A scoped copy is what every editor query actually reads, and a cache keyed
  // on its version would never invalidate if the copy started over at zero.
  it('carries its version into a scoped copy', () => {
    const built = index();
    const before = built.filtered(() => true).version;
    built.update('templates/third.html.twig', `{% include '_row.html.twig' %}`);
    expect(built.filtered(() => true).version).not.toBe(before);
  });

  // Twig tries a candidate list in order, so no one file is the one included.
  it('ignores a candidate list, which names no single template', () => {
    const built = new FrontendIndex();
    built.update('templates/page.html.twig', `{% include ['a.html.twig', 'b.html.twig'] %}`);
    expect(built.includedBy('a.html.twig')).toEqual([]);
  });
});

describe('consumer index', () => {
  it('connects Twig bindings and actual JS requests, and updates on removal', () => {
    const index = new FrontendIndex();
    index.update('templates/status.html.twig', `{{ stimulus_controller('status', {url: path('api_status')}) }}`);
    index.update('assets/controllers/status_controller.js', 'export default class { async load() { const response = await fetch(this.urlValue); } }');
    const controllers = [{ name: 'status', projectPath: 'assets/controllers/status_controller.js' }];
    expect(index.consumers(route, [route], controllers).map((use) => use.projectPath)).toEqual(['templates/status.html.twig', 'assets/controllers/status_controller.js']);
    index.remove('templates/status.html.twig');
    expect(index.consumers(route, [route], controllers)).toEqual([]);
  });

  // The answers are derived once for every route and reused. An edit has to
  // discard that, or the index keeps reporting what the file used to say.
  it('reflects an edited file rather than the answer derived before it', () => {
    const index = new FrontendIndex();
    index.update('templates/status.html.twig', `{{ stimulus_controller('status', {url: path('api_status')}) }}`);
    const controllers = [{ name: 'status', projectPath: 'assets/controllers/status_controller.js' }];
    expect(index.consumers(route, [route], controllers).map((use) => use.projectPath))
      .toEqual(['templates/status.html.twig']);

    index.update('templates/status.html.twig', '<p>nothing binds a route now</p>');
    expect(index.consumers(route, [route], controllers)).toEqual([]);

    index.update('templates/status.html.twig', `{{ stimulus_controller('status', {url: path('api_status')}) }}`);
    expect(index.consumers(route, [route], controllers).map((use) => use.projectPath))
      .toEqual(['templates/status.html.twig']);
  });

  // The parsed structures come to several times the text, so an index with no
  // ceiling is a way for one enormous project to take the editor down with it.
  it('stops retaining once it is holding too much', () => {
    const index = new FrontendIndex();
    const chunk = 'x'.repeat(4 * 1024 * 1024);
    for (let i = 0; i < 9; i += 1) { index.update(`assets/big_${i}.css`, chunk); }
    expect(index.all().length).toBeLessThan(9);
  });

  it('counts a replaced file once rather than every time it is written', () => {
    const index = new FrontendIndex();
    const chunk = 'x'.repeat(8 * 1024 * 1024);
    for (let i = 0; i < 10; i += 1) { index.update('assets/one.css', chunk); }
    expect(index.all().length).toBe(1);
  });

  it('answers the same for a route list rebuilt with equal contents', () => {
    const index = new FrontendIndex();
    index.update('templates/status.html.twig', `{{ stimulus_controller('status', {url: path('api_status')}) }}`);
    const controllers = [{ name: 'status', projectPath: 'assets/controllers/status_controller.js' }];
    expect(index.consumers(route, [route], controllers).length).toBe(1);
    // A rebuild hands over fresh arrays holding the same routes.
    expect(index.consumers({ ...route }, [{ ...route }], [...controllers]).length).toBe(1);
  });

  it('skips inverted ranges on bare data-* attributes, ignores Twig in HTML attributes, and reads Twig attribute hashes', () => {
    const tpl = `<div data-value="1" data-class="a" data-param="b" data-target="c" data-outlet="d"></div>
      <div data-action="keydown.esc->modal#close:prevent {{ backdrop is not same as('static') ? 'click->modal#closeOutside' }}"></div>
      <div data-action="{{ ctrl }}#remove"></div>
      <button {{ attributes.defaults({ 'data-dialog-target': 'trigger', 'data-action': 'click->dialog#open'|html_attr_type('sst') }) }}></button>`;
    const scan = scanFrontend(tpl, true);
    for (const ref of scan.references) {
      expect(ref.range.start).toBeGreaterThanOrEqual(0);
      expect(ref.range.end).toBeGreaterThanOrEqual(ref.range.start);
      expect(ref.range.end).toBeLessThanOrEqual(tpl.length);
    }
    const actions = scan.references.filter((r) => r.kind === 'action').map((r) => `${r.controller}#${r.name}`).sort();
    expect(actions).toEqual(['dialog#open', 'modal#close']);
    const targets = scan.references.filter((r) => r.kind === 'target').map((r) => `${r.controller}#${r.name}`);
    expect(targets).toEqual(['dialog#trigger']);
  });

  it('treats unchanged updates as no-ops, isolates language revisions, and tracks importmap readers incrementally', () => {
    const index = new FrontendIndex();
    expect(index.update('src/AssetMapper/Reader.php', "<?php #[AsDecorator('asset_mapper.importmap.config_reader')] class Reader {}")).toBe(true);
    const v1 = index.version;
    const phpV1 = index.phpVersion;
    expect(index.update('src/AssetMapper/Reader.php', "<?php #[AsDecorator('asset_mapper.importmap.config_reader')] class Reader {}")).toBe(false);
    expect(index.version).toBe(v1);
    expect(index.importMapReaderPath()).toBe('src/AssetMapper/Reader.php');
    expect(index.filtered((p) => p.startsWith('src/')).importMapReaderPath()).toBe('src/AssetMapper/Reader.php');
    expect(index.filtered(() => false).importMapReaderPath()).toBeUndefined();

    expect(index.update('templates/a.html.twig', '<div>hi</div>')).toBe(true);
    expect(index.phpVersion).toBe(phpV1);
    expect(index.twigVersion).toBe(1);
    expect(index.update('src/AssetMapper/Reader.php', '<?php class Reader {}')).toBe(true);
    expect(index.importMapReaderPath()).toBeUndefined();
  });

  it('normalizes Symfony StimulusBundle controller, outlet, event, and action parameter names', () => {
    expect(normalizeStimulusControllerName('pages/latex_preview')).toBe('pages--latex-preview');
    expect(normalizeStimulusControllerName('@symfony/ux-dropzone/dropzone')).toBe('symfony--ux-dropzone--dropzone');

    const tpl = `<div {{ stimulus_controller('pages/latex_preview', { api_url: path('api_status') }, { is_loading: 'spin' }, { 'pages/result_list': '.results' }) }}>
      <input {{ stimulus_target('pages/latex_preview', 'input') }}>
      <button {{ stimulus_action('pages/latex_preview', 'update', 'pages/other_ctrl:saved', { item_id: 7 }) }}></button>
      <div {{ stimulus_controller('@symfony/ux-dropzone/dropzone') }}></div>
    </div>`;
    const scan = scanFrontend(tpl, true);
    expect(scan.references.filter((r) => r.kind === 'controller').map((r) => r.name)).toEqual([
      'pages--latex-preview',
      'pages--latex-preview',
      'pages--latex-preview',
      'symfony--ux-dropzone--dropzone',
    ]);
    expect(scan.references.find((r) => r.kind === 'target')).toMatchObject({
      controller: 'pages--latex-preview',
      name: 'input',
    });
    expect(scan.references.find((r) => r.kind === 'action')).toMatchObject({
      controller: 'pages--latex-preview',
      name: 'update',
      event: 'pages--other-ctrl:saved',
    });
    expect(scan.references.find((r) => r.kind === 'actionParam')).toMatchObject({
      name: 'pages--latex-preview-item-id',
    });
    expect(scan.references.find((r) => r.kind === 'outlet')).toMatchObject({
      controller: 'pages--latex-preview',
      name: 'pages--result-list',
    });

    const index = new FrontendIndex();
    index.update('templates/latex.html.twig', tpl);
    const controllers = [{ name: 'pages--latex-preview', projectPath: 'assets/controllers/pages/latex_preview_controller.js' }];
    expect(index.routesForValue('assets/controllers/pages/latex_preview_controller.js', 'apiUrl', [route], controllers))
      .toEqual([route]);
  });

  it('extracts JS self-emitted Stimulus target/class/outlet bindings and PHP FormType data-* bindings', () => {
    const js = [
      'export default class extends Controller {',
      '  add() {',
      '    const html = `<div data-datum-list-target="element" data-datum-list-loading-class="busy" data-datum-list-modal-outlet="#m">${x}</div>`;',
      "    el.setAttribute('data-datum-list-target', 'extra');",
      '    const escaped = "<span data-datum-list-target=\\"escaped\\"></span>";',
      '  }',
      '}',
    ].join('\n');
    const jsScan = scanFrontend(js, false);
    expect(jsScan.references.filter((r) => r.kind === 'target').map((r) => `${r.controller}#${r.name}`)).toEqual([
      'datum-list#element',
      'datum-list#extra',
      'datum-list#escaped',
    ]);
    expect(jsScan.references.find((r) => r.kind === 'class')?.name).toBe('datum-list-loading');
    expect(jsScan.references.find((r) => r.kind === 'outlet')?.name).toBe('datum-list-modal');
    expect(jsScan.references.some((r) => r.kind === 'controller')).toBe(false);

    const php = `<?php
    class SampleFormType {
      public function buildForm() {
        $opts = [
          'attr' => [
            'data-controller' => 'pages--label-lines-mode',
            'data-action' => 'change->pages--label-lines-mode#notify',
            'data-pages--label-lines-mode-target' => 'input',
            'data-pages--label-lines-mode-title-value' => $this->trans('x'),
          ],
        ];
        $view->vars['attr']['data-pages--label-lines-mode-active-class'] = 'on';
      }
    }`;
    const phpRefs = scanPhpStimulusAttributes(php);
    expect(phpRefs.filter((r) => r.kind === 'controller').map((r) => r.name)).toContain('pages--label-lines-mode');
    expect(phpRefs.find((r) => r.kind === 'action')).toMatchObject({ controller: 'pages--label-lines-mode', name: 'notify' });
    expect(phpRefs.find((r) => r.kind === 'target')).toMatchObject({ controller: 'pages--label-lines-mode', name: 'input' });
    expect(phpRefs.find((r) => r.kind === 'value')?.name).toBe('pages--label-lines-mode-title');
    expect(phpRefs.find((r) => r.kind === 'class')?.name).toBe('pages--label-lines-mode-active');

    const index = new FrontendIndex();
    const fv0 = index.frontendVersion;
    index.update('src/Form/SampleFormType.php', php);
    expect(index.frontendVersion).toBeGreaterThan(fv0);
    expect(index.get('src/Form/SampleFormType.php')?.scan.references.length).toBeGreaterThan(0);
  });

  it('discards raw non-LiveComponent PHP text so huge PHP trees never exhaust the 32 MB budget', () => {
    const index = new FrontendIndex();
    const padding = ' '.repeat(4 * 1024 * 1024);
    for (let i = 0; i < 10; i++) {
      const php = `<?php namespace App\\Controller; class C${i} { public function index() { return $this->render('p${i}.html.twig'); } } /*${padding}*/`;
      expect(index.update(`src/Controller/C${i}.php`, php)).toBe(true);
      expect(index.update(`src/Controller/C${i}.php`, php)).toBe(false);
    }
    // 40 MB of PHP indexed with 0 evictions, while LiveComponent PHP retains its text.
    expect(index.all()).toHaveLength(10);
    expect(index.get('src/Controller/C0.php')?.sourceRetained).toBe(false);
    expect(index.get('src/Controller/C0.php')?.source).toBe('');
    expect(index.get('src/Controller/C0.php')?.renderReferences[0]?.templateName).toBe('p0.html.twig');
    expect(index.get('src/Controller/C0.php')?.sourceFingerprint).toBeTruthy();

    const live = `<?php #[AsLiveComponent] class Search { #[LiveProp(writable: true)] public string $q = ''; }`;
    index.update('src/Twig/Components/Search.php', live);
    expect(index.get('src/Twig/Components/Search.php')?.sourceRetained).toBe(true);
    expect(index.get('src/Twig/Components/Search.php')?.source).toBe(live);
  });

  it('avoids quadratic backtracking on unquoted data URIs and repeated data- strings, and keeps script/JS offsets in bounds', () => {
    expect(scanFrontend('<script', true).scripts).toEqual([]);
    expect(scanFrontend(`<img src=data:image/png;base64,${'A'.repeat(40_000)}>`, true).references).toEqual([]);
    expect(scanFrontend(`const s = "${'data-'.repeat(8_000)}";`, false).references).toEqual([]);
    for (const token of javascriptTokens('/\\')) {
      expect(token.end).toBeLessThanOrEqual(2);
    }
    for (const token of javascriptTokens('a=>b', 0, 2)) {
      expect(token.end).toBeLessThanOrEqual(2);
    }
  });

  it('guards prototype properties, class/function keys, semicolon classes, path normalization, and unterminated block comments', async () => {
    // Object.prototype keys in route placeholders and HTML tag names.
    const protoRoutes = routesFromDebug(JSON.stringify({
      docs: { path: '/docs/{constructor}/{toString}', method: 'GET', defaults: { _controller: 'App\\Controller\\Docs::show' } },
    }));
    expect(protoRoutes?.[0]?.parameters).toEqual([
      { name: 'constructor', required: true },
      { name: 'toString', required: true },
    ]);
    const actionRef = scanFrontend('<constructor data-action="modal#open"></constructor>', true).references.find((r) => r.kind === 'action');
    expect(actionRef?.defaultEvent).toBeUndefined();

    // Object key / property named `class` must not swallow the next Stimulus controller method.
    const ctrl = stimulusSource(`export default class ModalController extends Controller {
      static targets = ['panel']
      static values = { url: String }
      a() { const opts = { class: 'open' }; const c = opts.class; }
      b() { this.panelTarget.show(); this.dispatch('opened'); }
    }`);
    expect(ctrl.accesses.map((a) => a.name)).toContain('panelTarget');
    expect(ctrl.dispatches.map((d) => d.name)).toEqual(['opened']);
    expect(ctrl.valuesRange).toBeDefined();

    // Semicolon class stub must not hijack the next class's methods.
    const actions = endpointActions(`<?php
namespace App\\Controller;
class Broken;
class RealController {
  public function index() { return $this->json(['ok' => true]); }
}`);
    expect(actions.map((a) => `${a.className}::${a.methodName}`)).toEqual(['App\\Controller\\RealController::index']);

    // FrontendIndex normalizes Windows backslash paths consistently across update/get/remove.
    const index = new FrontendIndex();
    index.update('templates\\home.html.twig', '<div data-controller="modal"></div>');
    expect(index.get('templates/home.html.twig')?.projectPath).toBe('templates/home.html.twig');
    expect(index.remove('templates/home.html.twig')).toBe(true);
    expect(index.sourcePaths()).toEqual([]);

    // Unterminated block comments do not trigger O(N^2) backtracking in sourceMappingUrl.
    const mapped = await typescriptSourceForJavascript('a.js', '/*a'.repeat(10_000), () => Promise.resolve(undefined));
    expect(mapped).toBeUndefined();
  });

  it('extracts Stimulus controller static declarations, lifecycle hooks, action params, contexts and use ranges', () => {
    const src = `export default class SearchController extends Controller {
  static targets = ['output', 'input'];
  static classes = ['loading'];
  static values = { url: String, count: { type: Number, default: 1 } };
  static get shouldLoad() { return true; }
  static afterLoad(id, app) {}
  connect() { this.outputTarget.textContent = this.urlValue; }
  outputTargetConnected(el) {}
  urlValueChanged(v) {}
  submit(event) {
    const id = event.params.itemId;
    const ignored = this.params.localOnly;
    this.dispatch('submitted');
    if (this.hasLoadingClass) { this.outputTarget.classList.add(this.loadingClass); }
  }
}`;
    const info = stimulusSource(src);
    expect(info.staticDeclarations.map((d) => d.kind)).toEqual(['targets', 'classes', 'values', 'shouldLoad', 'afterLoad']);
    expect(info.lifecycleCallbacks.map((c) => c.name)).toEqual(['connect']);
    expect(info.paramAccesses.map((p) => p.name)).toEqual(['itemId']);
    expect(info.targetsRange).toBeDefined();
    expect(info.classesRange).toBeDefined();
    expect(info.valuesRange).toBeDefined();
    expect(info.classNameRange).toBeDefined();

    // Context resolution across every controller position.
    const at = (needle: string): number => src.indexOf(needle) + 1;
    expect(stimulusControllerContextAt(src, info, at("'output'") + 1)?.kind).toBe('target-declaration');
    expect(stimulusControllerContextAt(src, info, at("'loading'") + 1)?.kind).toBe('class-declaration');
    expect(stimulusControllerContextAt(src, info, at('url: String'))?.kind).toBe('value-declaration');
    expect(stimulusControllerContextAt(src, info, at('String'))?.kind).toBe('value-type');
    expect(stimulusControllerContextAt(src, info, at('type: Number'))?.kind).toBe('value-option');
    expect(stimulusControllerContextAt(src, info, at('Number'))?.kind).toBe('value-type');
    expect(stimulusControllerContextAt(src, info, at('targets ='))?.kind).toBe('static-keyword');
    expect(stimulusControllerContextAt(src, info, at('shouldLoad()'))?.kind).toBe('static-keyword');
    expect(stimulusControllerContextAt(src, info, at('afterLoad('))?.kind).toBe('static-keyword');
    expect(stimulusControllerContextAt(src, info, at('connect()'))?.kind).toBe('lifecycle-callback');
    expect(stimulusControllerContextAt(src, info, at('submit(event)'))?.kind).toBe('action-method');
    expect(stimulusControllerContextAt(src, info, at("'submitted'") + 1)?.kind).toBe('dispatch');
    expect(stimulusControllerContextAt(src, info, at('itemId'))?.kind).toBe('action-param');
    expect(stimulusControllerContextAt(src, info, at('SearchController'))?.kind).toBe('controller-class');

    // Member use ranges cover both `this.*` accesses and callbacks.
    expect(stimulusMemberUseRanges(info, 'target', 'output')).toHaveLength(3);
    expect(stimulusMemberUseRanges(info, 'value', 'url')).toHaveLength(2);
    expect(stimulusMemberUseRanges(info, 'class', 'loading')).toHaveLength(2);

    // Typing `static ` or a callback name at class body level resolves cleanly without firing inside method bodies.
    const typing = `export default class extends Controller {\n  static \n  con\n  run() { const x = 1; }\n}`;
    const typingInfo = stimulusSource(typing);
    expect(stimulusControllerContextAt(typing, typingInfo, typing.indexOf('static ') + 'static '.length))
      .toMatchObject({ kind: 'static-keyword', name: '' });
    expect(stimulusControllerContextAt(typing, typingInfo, typing.indexOf('  con') + '  con'.length))
      .toMatchObject({ kind: 'class-body-member', name: 'con' });
    expect(stimulusControllerContextAt(typing, typingInfo, typing.indexOf('const x'))).toBeUndefined();
  });

  it('rewrites stimulus_controller() calls to attach an outlet cleanly across argument forms', () => {
    const apply = (src: string, outlet = 'counter', sel = "[data-controller~='counter']"): string | undefined => {
      const ref = scanFrontend(src, true).references.find((r) => r.kind === 'controller');
      if (!ref) { return undefined; }
      const edit = stimulusControllerOutletEdit(src, ref.range, outlet, sel);
      if (!edit) { return undefined; }
      if (edit.alreadyBound) { return src; }
      return `${src.slice(0, edit.offset)}${edit.text}${src.slice(edit.offset)}`;
    };

    expect(apply("{{ stimulus_controller('sender') }}")).toBe(
      `{{ stimulus_controller('sender', {}, {}, { 'counter': "[data-controller~='counter']" }) }}`,
    );
    expect(apply("{{ stimulus_controller('sender', { count: 1 }) }}")).toBe(
      `{{ stimulus_controller('sender', { count: 1 }, {}, { 'counter': "[data-controller~='counter']" }) }}`,
    );
    expect(apply("{{ stimulus_controller('sender', {}, { loading: 'spin' }) }}")).toBe(
      `{{ stimulus_controller('sender', {}, { loading: 'spin' }, { 'counter': "[data-controller~='counter']" }) }}`,
    );
    expect(apply("{{ stimulus_controller('sender', {}, {}, { other: '.other' }) }}")).toBe(
      `{{ stimulus_controller('sender', {}, {}, { other: '.other', 'counter': "[data-controller~='counter']" }) }}`,
    );
    expect(apply("{{ stimulus_controller('sender', {}, {}, {}) }}")).toBe(
      `{{ stimulus_controller('sender', {}, {}, { 'counter': "[data-controller~='counter']" }) }}`,
    );
    expect(apply("{{ stimulus_controller('sender', controllerValues: { count: 1 }) }}")).toBe(
      `{{ stimulus_controller('sender', controllerValues: { count: 1 }, controllerOutlets: { 'counter': "[data-controller~='counter']" }) }}`,
    );
    // Trailing commas count non-empty positional arguments only (never shifting outlets into controllerClasses).
    expect(apply("{{ stimulus_controller('sender', ) }}")).toBe(
      `{{ stimulus_controller('sender', {}, {}, { 'counter': "[data-controller~='counter']" } ) }}`,
    );
    expect(apply("{{ stimulus_controller('sender', { count: 1 }, ) }}")).toBe(
      `{{ stimulus_controller('sender', { count: 1 }, {}, { 'counter': "[data-controller~='counter']" } ) }}`,
    );
    // Twig 3.12 `=` named argument separator is preserved, and `#{` in selectors is escaped.
    expect(apply("{{ stimulus_controller(controllerName = 'sender') }}", 'counter', '#{unsafe}')).toBe(
      `{{ stimulus_controller(controllerName = 'sender', controllerOutlets = { 'counter': "\\#{unsafe}" }) }}`,
    );
    // Already bound outlet is detected as a no-op.
    const existing = "{{ stimulus_controller('sender', {}, {}, { 'counter': '#c' }) }}";
    expect(apply(existing)).toBe(existing);
    // Non-literal, multi-hash, or method-call forms are declined rather than mangled.
    expect(apply("{{ stimulus_controller('sender', {}, {}, dynamicOutlets) }}")).toBeUndefined();
    expect(apply("{{ stimulus_controller('sender', {}, {}, { a: '.a' } ?? { b: '.b' }) }}")).toBeUndefined();
    const methodSrc = "{{ helper.stimulus_controller('sender') }}";
    const start = methodSrc.indexOf('sender');
    expect(stimulusControllerOutletEdit(methodSrc, { start, end: start + 6 }, 'counter', '.c')).toBeUndefined();
  });
});
