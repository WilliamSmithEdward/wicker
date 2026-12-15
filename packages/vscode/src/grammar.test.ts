import { readFile } from 'node:fs/promises';
import * as path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';
import * as oniguruma from 'vscode-oniguruma';
import * as textmate from 'vscode-textmate';

/**
 * Tokenizes the Twig grammar with the same engine VS Code uses, so highlighting
 * is verified rather than eyeballed. A grammar is easy to get subtly wrong in
 * ways a screenshot will not reveal, and this runs in CI with no editor.
 *
 * `text.html.basic` lives inside VS Code and is not available here, so it is
 * stubbed. That is the right boundary anyway: these tests cover the Twig
 * patterns, which are the part this repository owns.
 */

const SYNTAX_DIR = path.resolve(__dirname, '../syntaxes');

/**
 * Stands in for VS Code's HTML grammar. It models the two behaviours that
 * matter here: plain markup, and a script block whose contents are handed to
 * the JavaScript grammar. That second one is the case the injection exists to
 * rescue, so the stub has to reproduce it or the test proves nothing.
 */
const HTML_STUB: textmate.IRawGrammar = {
  scopeName: 'text.html.basic',
  patterns: [
    {
      begin: '(<)(script)(>)',
      end: '(</)(script)(>)',
      contentName: 'source.js',
      patterns: [{ match: '\\bvar\\b', name: 'storage.type.js' }],
    },
    {
      begin: '(<)(style)(>)',
      end: '(</)(style)(>)',
      contentName: 'source.css',
      patterns: [{ begin: '"', end: '"', name: 'string.quoted.double.css' }],
    },
    // Model HTML opening tags as begin/end meta.tag rules just like VS Code's
    // built-in html.tmLanguage.json so tag-level Twig injection is verified.
    {
      begin: '(<)([a-zA-Z][a-zA-Z0-9:-]*)',
      end: '(/?>)',
      name: 'meta.tag.structure.start.html',
      beginCaptures: {
        '1': { name: 'punctuation.definition.tag.begin.html' },
        '2': { name: 'entity.name.tag.html' },
      },
      endCaptures: { '1': { name: 'punctuation.definition.tag.end.html' } },
      patterns: [
        { begin: '"', end: '"', name: 'string.quoted.double.html' },
        { match: '\\b[a-zA-Z_-]+(?==)', name: 'entity.other.attribute-name.html' },
      ],
    },
    { match: '</[a-zA-Z][a-zA-Z0-9:-]*>', name: 'entity.name.tag.html' },
  ],
} as unknown as textmate.IRawGrammar;

let registry: textmate.Registry;
let grammar: textmate.IGrammar;

beforeAll(async () => {
  const wasm = await readFile(
    path.resolve(__dirname, '../../../node_modules/vscode-oniguruma/release/onig.wasm'),
  );
  await oniguruma.loadWASM(wasm);

  const twigSource = JSON.parse(
    await readFile(path.join(SYNTAX_DIR, 'twig.tmLanguage.json'), 'utf8'),
  ) as textmate.IRawGrammar;
  const injectionSource = JSON.parse(
    await readFile(path.join(SYNTAX_DIR, 'twig-injection.tmLanguage.json'), 'utf8'),
  ) as textmate.IRawGrammar;

  registry = new textmate.Registry({
    onigLib: Promise.resolve({
      createOnigScanner: (patterns) => new oniguruma.OnigScanner(patterns),
      createOnigString: (value) => new oniguruma.OnigString(value),
    }),
    loadGrammar: (scopeName) => {
      if (scopeName === 'text.html.twig') {
        return Promise.resolve(twigSource);
      }
      if (scopeName === 'twig.injection') {
        return Promise.resolve(injectionSource);
      }
      if (scopeName === 'text.html.basic') {
        return Promise.resolve(HTML_STUB);
      }
      return Promise.resolve(null);
    },
    // Mirrors the extension manifest's injectTo, so the injection is exercised
    // here exactly as the editor would apply it.
    getInjections: (scopeName) =>
      scopeName === 'text.html.twig' ? ['twig.injection'] : undefined,
  });

  const loaded = await registry.loadGrammar('text.html.twig');
  expect(loaded).not.toBeNull();
  grammar = loaded as textmate.IGrammar;
});

interface Token {
  readonly text: string;
  readonly scopes: readonly string[];
}

/** Tokenizes one line and returns each token with its scope stack. */
function tokenize(line: string): readonly Token[] {
  const result = grammar.tokenizeLine(line, textmate.INITIAL);
  return result.tokens.map((token) => ({
    text: line.slice(token.startIndex, token.endIndex),
    scopes: token.scopes,
  }));
}

/**
 * The scope stack of the token covering a snippet's first character.
 *
 * Located by index rather than by comparing token text: a token may be a
 * fragment of the snippet or extend past it, and matching on text picks the
 * wrong one.
 */
function scopesOf(line: string, snippet: string): readonly string[] {
  const at = line.indexOf(snippet);
  expect(at, `line should contain ${snippet}`).toBeGreaterThanOrEqual(0);

  const result = grammar.tokenizeLine(line, textmate.INITIAL);
  const token = result.tokens.find(
    (candidate) => candidate.startIndex <= at && at < candidate.endIndex,
  );
  expect(token, `expected a token covering ${snippet} at ${at}`).toBeDefined();
  return (token as textmate.IToken).scopes;
}

function hasScope(scopes: readonly string[], needle: string): boolean {
  return scopes.some((scope) => scope.startsWith(needle));
}

describe('statements', () => {
  it('marks the delimiters and the tag name', () => {
    const tokens = tokenize("{% extends 'base.html.twig' %}");
    expect(hasScope(tokens[0]!.scopes, 'punctuation.definition.tag.begin.twig')).toBe(true);
    expect(hasScope(scopesOf("{% extends 'x' %}", 'extends'), 'keyword.control.twig')).toBe(true);
  });

  it('marks a template name as a string', () => {
    const scopes = scopesOf("{% extends 'base.html.twig' %}", 'base.html.twig');
    expect(hasScope(scopes, 'string.quoted.single.twig')).toBe(true);
  });

  it('handles whitespace control modifiers', () => {
    const tokens = tokenize("{%- extends 'base.html.twig' -%}");
    expect(hasScope(tokens[0]!.scopes, 'punctuation.definition.tag.begin.twig')).toBe(true);
    expect(hasScope(scopesOf("{%- extends 'x' -%}", 'extends'), 'keyword.control.twig')).toBe(true);
  });

  it('marks block and endblock', () => {
    expect(hasScope(scopesOf('{% block body %}', 'block'), 'keyword.control.twig')).toBe(true);
    expect(hasScope(scopesOf('{% endblock %}', 'endblock'), 'keyword.control.twig')).toBe(true);
  });

  it('marks for and in', () => {
    const line = '{% for task in tasks %}';
    expect(hasScope(scopesOf(line, 'for'), 'keyword.control.twig')).toBe(true);
    expect(hasScope(scopesOf(line, 'in tasks'), 'keyword')).toBe(true);
  });
});

describe('expressions', () => {
  it('marks the output delimiters', () => {
    const tokens = tokenize('{{ openCount }}');
    expect(hasScope(tokens[0]!.scopes, 'punctuation.definition.tag.begin.twig')).toBe(true);
  });

  it('marks a bare variable', () => {
    expect(hasScope(scopesOf('{{ openCount }}', 'openCount'), 'variable.other.twig')).toBe(true);
  });

  it('distinguishes a property from a variable', () => {
    const scopes = scopesOf('{{ task.title }}', '.title');
    expect(hasScope(scopes, 'variable.other.property.twig') || hasScope(scopes, 'punctuation.accessor.twig')).toBe(true);
  });

  it('marks a filter after a pipe', () => {
    expect(hasScope(scopesOf("{{ name|upper }}", '|upper'), 'keyword.operator.filter.twig')).toBe(
      true,
    );
  });

  it('marks a function call', () => {
    expect(hasScope(scopesOf("{{ path('task_index') }}", 'path'), 'support.function.twig')).toBe(
      true,
    );
  });

  it('marks numbers and language constants', () => {
    expect(hasScope(scopesOf('{{ 42 }}', '42'), 'constant.numeric.twig')).toBe(true);
    expect(hasScope(scopesOf('{{ true }}', 'true'), 'constant.language.twig')).toBe(true);
  });

  it('marks a ternary operator', () => {
    expect(hasScope(scopesOf("{{ a ? 'y' : 'n' }}", '?'), 'keyword.operator.twig')).toBe(true);
  });
});

describe('comments', () => {
  it('marks the whole comment', () => {
    const scopes = scopesOf('{# a note #}', 'a note');
    expect(hasScope(scopes, 'comment.block.twig')).toBe(true);
  });

  it('does not highlight Twig inside a comment', () => {
    const scopes = scopesOf("{# {% extends 'x' %} #}", 'extends');
    expect(hasScope(scopes, 'comment.block.twig')).toBe(true);
    expect(hasScope(scopes, 'keyword.control.twig')).toBe(false);
  });
});

describe('HTML alongside Twig', () => {
  it('hands markup to the HTML grammar', () => {
    const scopes = scopesOf('<h1>Tasks</h1>', 'h1');
    expect(hasScope(scopes, 'entity.name.tag.html')).toBe(true);
  });

  it('keeps Twig highlighted when it sits inside markup', () => {
    const line = '<h1>{{ title }}</h1>';
    expect(hasScope(scopesOf(line, 'title'), 'variable.other.twig')).toBe(true);
    expect(hasScope(scopesOf(line, 'h1'), 'entity.name.tag.html')).toBe(true);
  });
});

describe('tag names', () => {
  it.each([
    'extends',
    'block',
    'endblock',
    'for',
    'endfor',
    'if',
    'elseif',
    'else',
    'endif',
    'embed',
    'macro',
    'apply',
    'set',
    'use',
    'import',
    'trans',
    'form_theme',
  ])('treats %s as a known tag', (tag) => {
    expect(hasScope(scopesOf(`{% ${tag} x %}`, tag), 'keyword.control.twig')).toBe(true);
  });

  it('does not treat an unknown tag as a keyword, so a typo reads differently', () => {
    const scopes = scopesOf('{% fro task in tasks %}', 'fro');
    expect(hasScope(scopes, 'keyword.control.twig')).toBe(false);
    expect(hasScope(scopes, 'entity.name.tag.twig')).toBe(true);
  });

  it('still names a custom tag from a Twig extension', () => {
    const scopes = scopesOf('{% mycustomtag %}', 'mycustomtag');
    expect(hasScope(scopes, 'entity.name.tag.twig')).toBe(true);
  });

  it('only treats the first word as the tag name', () => {
    // `block` here is a variable being iterated, not a second tag.
    const scopes = scopesOf('{% for block in blocks %}', 'block in');
    expect(hasScope(scopes, 'keyword.control.twig')).toBe(false);
  });
});

describe('injection into sub-grammars', () => {
  it('highlights Twig inside an HTML attribute value', () => {
    const line = '<a href="{{ path(\'task_index\') }}">Tasks</a>';
    expect(hasScope(scopesOf(line, 'path'), 'support.function.twig')).toBe(true);
  });

  it('highlights Twig inside a script block', () => {
    const line = '<script>var n = {{ openCount }};</script>';
    expect(hasScope(scopesOf(line, 'openCount'), 'variable.other.twig')).toBe(true);
  });

  it('leaves the surrounding JavaScript to the JavaScript grammar', () => {
    const line = '<script>var n = {{ openCount }};</script>';
    expect(hasScope(scopesOf(line, 'var'), 'storage.type.js')).toBe(true);
  });
});

describe('verbatim', () => {
  it('does not treat its contents as Twig', () => {
    const lines = ['{% verbatim %}', "{{ notATwigVariable }}", '{% endverbatim %}'];
    let state = textmate.INITIAL;
    const perLine: Token[][] = [];
    for (const line of lines) {
      const result = grammar.tokenizeLine(line, state);
      state = result.ruleStack;
      perLine.push(
        result.tokens.map((token) => ({
          text: line.slice(token.startIndex, token.endIndex),
          scopes: token.scopes,
        })),
      );
    }

    const inside = perLine[1] ?? [];
    const variableToken = inside.find((token) => token.text.includes('notATwigVariable'));
    expect(variableToken).toBeDefined();
    expect(hasScope((variableToken as Token).scopes, 'variable.other.twig')).toBe(false);
  });

  it('suppresses Twig inside attributes, scripts, styles, and ~ modifiers within verbatim', () => {
    const lines = [
      '{%~ verbatim ~%}',
      '<div title="{{ notTwig }}">{#</div>',
      '<div title="{#">',
      '<script>var x = {{ notTwig }};</script>',
      '{%~ endverbatim ~%}',
      '{{ liveAfter }}',
    ];
    let state = textmate.INITIAL;
    const perLine: Token[][] = [];
    for (const line of lines) {
      const result = grammar.tokenizeLine(line, state);
      state = result.ruleStack;
      perLine.push(result.tokens.map((t) => ({ text: line.slice(t.startIndex, t.endIndex), scopes: t.scopes })));
    }
    const attrTok = perLine[1]!.find((t) => t.text.includes('notTwig'));
    expect(hasScope(attrTok!.scopes, 'variable.other.twig')).toBe(false);
    const scriptTok = perLine[3]!.find((t) => t.text.includes('notTwig'));
    expect(hasScope(scriptTok!.scopes, 'variable.other.twig')).toBe(false);
    const liveTok = perLine[5]!.find((t) => t.text.includes('liveAfter'));
    expect(hasScope(liveTok!.scopes, 'variable.other.twig')).toBe(true);
  });

  it('does not self-inject into Twig strings, highlights Twig inside HTML opening tags, and handles nested braces and word operators', () => {
    // Self-injection guard: Twig strings holding `{#` or `{{` stay strings.
    const commentInString = "{% if str starts with '{#' %}{{ after }}";
    expect(hasScope(scopesOf(commentInString, 'after'), 'variable.other.twig')).toBe(true);
    expect(hasScope(scopesOf(commentInString, 'after'), 'comment.block.twig')).toBe(false);

    // Twig inside HTML opening tags (Stimulus helpers and conditional attributes).
    const htmlTagHelper = "<div {{ stimulus_controller('search') }}></div>";
    expect(hasScope(scopesOf(htmlTagHelper, 'stimulus_controller'), 'support.function.twig')).toBe(true);
    const htmlTagIf = '<div {% if count > 0 %}class="active"{% endif %}></div>';
    expect(hasScope(scopesOf(htmlTagIf, 'if'), 'keyword.control.twig')).toBe(true);
    expect(hasScope(scopesOf(htmlTagIf, 'active'), 'string.quoted.double.html')).toBe(true);

    // Nested hashes do not close `{{ ... }}` or `"#{...}"` early.
    expect(hasScope(scopesOf('{{ {a: {b: 1}}|json_encode }}', 'json_encode'), 'support.function.filter.twig')).toBe(true);
    expect(hasScope(scopesOf('{{ "#{ {a: 1}|length }" }}', 'length'), 'support.function.filter.twig')).toBe(true);

    // Word operators before parentheses stay operators, while `is_granted()` stays a function.
    expect(hasScope(scopesOf('{% if not (a or b) and (c or d) %}', 'not'), 'keyword.operator.twig')).toBe(true);
    expect(hasScope(scopesOf('{% if not (a or b) and (c or d) %}', 'and'), 'keyword.operator.twig')).toBe(true);
    expect(hasScope(scopesOf("{{ is_granted('ROLE_USER') }}", 'is_granted'), 'support.function.twig')).toBe(true);
  });

  it('keeps language-configuration indentation and folding rules linear and accurate', async () => {
    const config = JSON.parse(
      await readFile(path.resolve(__dirname, '../language-configuration.json'), 'utf8'),
    ) as {
      folding: { markers: { start: string; end: string } };
      indentationRules: { increaseIndentPattern: string; decreaseIndentPattern: string };
    };
    const inc = new RegExp(config.indentationRules.increaseIndentPattern);
    const dec = new RegExp(config.indentationRules.decreaseIndentPattern);
    const foldStart = new RegExp(config.folding.markers.start);

    expect(inc.test('  <twig:Alert>')).toBe(true);
    expect(dec.test('  </twig:Alert>')).toBe(true);
    expect(inc.test('  <input type="text">')).toBe(false);
    expect(inc.test('  {% form_theme form "a.html.twig" %}')).toBe(false);
    expect(inc.test('  {% set x = 1 %}')).toBe(false);
    expect(inc.test('  {% set body %}')).toBe(true);
    expect(inc.test('  {%~ if ok ~%}')).toBe(true);
    expect(dec.test('  {%~ endif ~%}')).toBe(true);

    expect(foldStart.test('  {% set x = 1 %}')).toBe(false);
    expect(foldStart.test('  {% types { a: "int" } %}')).toBe(false);
    expect(foldStart.test('  {% block a %}{% if b %}{% endif %}')).toBe(true);

    // ReDoS guard: 60 KB adversarial line completes in milliseconds.
    const started = performance.now();
    expect(inc.test('<a '.repeat(20_000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(50);
  });
});
