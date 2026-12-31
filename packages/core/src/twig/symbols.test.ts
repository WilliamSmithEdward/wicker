import { describe, expect, it } from 'vitest';

import { twigDocumentSymbols } from './symbols.js';

describe('twigDocumentSymbols', () => {
  it('builds a nested outline for props, types, blocks, macros, sets, embeds, and components', () => {
    const source = [
      '{% props title, tone = "info" %}',
      '{% types { user?: "App\\\\Entity\\\\User" } %}',
      '{% macro badge(label, muted = false) %}<span>{{ label }}</span>{% endmacro %}',
      '{% block body %}',
      '  {% set heading = title %}',
      '  <twig:Card title="{{ title }}">',
      '    <twig:block name="header">',
      '      {% set inner = 1 %}',
      '    </twig:block>',
      '  </twig:Card>',
      '  {% embed "card.html.twig" %}',
      '    {% block footer %}done{% endblock %}',
      '  {% endembed %}',
      '  {% component "Alert" with { tone: "warning" } %}',
      '    {% block content %}hi{% endblock %}',
      '  {% endcomponent %}',
      '{% endblock %}',
    ].join('\n');

    const symbols = twigDocumentSymbols(source);
    expect(symbols.map((s) => `${s.kind}:${s.name}`)).toEqual([
      'props:props',
      'types:types',
      'macro:badge',
      'block:body',
    ]);

    expect(symbols[0]!.children.map((c) => `${c.name}:${c.detail}`)).toEqual([
      'title:required',
      'tone:= "info"',
    ]);
    expect(symbols[1]!.children.map((c) => `${c.name}:${c.detail}`)).toEqual([
      'user:App\\Entity\\User',
    ]);
    expect(symbols[2]!.detail).toBe('(label, muted = false)');

    const bodyChildren = symbols[3]!.children;
    expect(bodyChildren.map((c) => `${c.kind}:${c.name}`)).toEqual([
      'variable:heading',
      'component:<twig:Card>',
      'embed:card.html.twig',
      'component:Alert',
    ]);

    const card = bodyChildren[1]!;
    expect(card.children.map((c) => `${c.kind}:${c.name}:${c.detail}`)).toEqual([
      'block:header:slot',
    ]);
    expect(card.children[0]!.children.map((c) => `${c.kind}:${c.name}`)).toEqual([
      'variable:inner',
    ]);
    expect(bodyChildren[2]!.children.map((c) => `${c.kind}:${c.name}`)).toEqual([
      'block:footer',
    ]);
    expect(bodyChildren[3]!.children.map((c) => `${c.kind}:${c.name}`)).toEqual([
      'block:content',
    ]);
  });

  it('handles self-closing components with Twig expressions in attributes and ignores verbatim', () => {
    const source = [
      '{% block main %}',
      '  <twig:Badge label="{{ user.name }}" />',
      '  {% verbatim %}',
      '    {% block ignored %}{% endblock %}',
      '    <twig:Ignored />',
      '  {% endverbatim %}',
      '{% endblock %}',
    ].join('\n');

    const symbols = twigDocumentSymbols(source);
    expect(symbols).toHaveLength(1);
    expect(symbols[0]!.name).toBe('main');
    expect(symbols[0]!.children.map((c) => c.name)).toEqual(['<twig:Badge>']);
    const badge = symbols[0]!.children[0]!;
    expect(source.slice(badge.selectionRange.start, badge.selectionRange.end)).toBe('Badge');
    expect(badge.range.start).toBeLessThanOrEqual(badge.selectionRange.start);
    expect(badge.range.end).toBeGreaterThanOrEqual(badge.selectionRange.end);
  });

  it('handles inline blocks, capture sets, and multi-variable sets', () => {
    const source = [
      '{% block title "Hello" %}',
      '{% set a, b = 1, 2 %}',
      '{% set snippet %}<p>hi</p>{% endset %}',
    ].join('\n');

    const symbols = twigDocumentSymbols(source);
    expect(symbols.map((s) => `${s.kind}:${s.name}`)).toEqual([
      'block:title',
      'variable:a',
      'variable:b',
      'variable:snippet',
    ]);
  });
});
