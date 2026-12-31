import { describe, expect, it } from 'vitest';
import { hasDynamicBlockCall, hasSelfFormTheme, twigBlockCalls, twigBlocks, twigComponentTags, twigEmbeds, twigUseClauses } from './blocks.js';

describe('twigBlocks', () => {
  const source = `{% extends 'base.html.twig' %}
{% block title 'Tasks' %}
{% block body %}
  {% block inner %}x{% endblock inner %}
  {% embed 'card.html.twig' %}{% block card_body %}y{% endblock %}{% endembed %}
{% endblock %}
{% verbatim %}{% block ignored %}{% endverbatim %}
{% block trailing %}`;

  it('reads nested, inline, embedded and unclosed blocks in source order', () => {
    expect(twigBlocks(source).map((block) => [block.name, block.depth, block.embed ?? null])).toEqual([
      ['title', 0, null], ['body', 0, null], ['inner', 1, null], ['card_body', 1, 'card.html.twig'], ['trailing', 0, null],
    ]);
  });

  it('keeps exact ranges for the name, the tag and the whole block', () => {
    const text = (range: { start: number; end: number }): string => source.slice(range.start, range.end);
    const by = (name: string) => twigBlocks(source).find((block) => block.name === name)!;
    expect(text(by('body').nameRange)).toBe('body');
    expect(text(by('body').range).startsWith('{% block body %}')).toBe(true);
    expect(text(by('body').range).endsWith('{% endblock %}')).toBe(true);
    expect(text(by('title').range)).toBe(`{% block title 'Tasks' %}`);
    expect(by('trailing').range.end).toBe(source.length);
  });

  it('records each embed with the template it takes its blocks from', () => {
    expect(twigEmbeds(source).map((embed) => embed.template)).toEqual(['card.html.twig']);
    expect(twigEmbeds(`{% embed layout ~ '.twig' %}{% block a %}{% endblock %}`).map((embed) => [embed.template, embed.range.end]))
      .toEqual([['', 55]]);
  });

  it('reads literal block() queries and detects {% form_theme ... _self %}', () => {
    const tpl = `{% form_theme form with [_self, 'form/base.html.twig'] %}
{% if block('demo_title') is defined %}{{ block('demo_title') }}{% endif %}
{% set helper = block('grid_theme', _self) %}
{{ block('external', 'other.html.twig') }}
{{ obj.block('ignored_method') }}
{% verbatim %}{{ block('in_verbatim') }}{% endverbatim %}`;
    expect(twigBlockCalls(tpl)).toEqual(['demo_title', 'grid_theme']);
    expect(hasSelfFormTheme(tpl)).toBe(true);
    expect(hasSelfFormTheme(`{% form_theme form 'form/base.html.twig' %}`)).toBe(false);
  });

  it('detects dynamic self-template block() calls while ignoring external template queries and verbatim blocks', () => {
    expect(hasDynamicBlockCall(`{{ block('item_' ~ item.value) }}`)).toBe(true);
    expect(hasDynamicBlockCall(`{{ block(blockName, _self) }}`)).toBe(true);
    expect(hasDynamicBlockCall(`{{ block('fixed') }}`)).toBe(false);
    expect(hasDynamicBlockCall(`{{ block(name, 'other.html.twig') }}`)).toBe(false);
    expect(hasDynamicBlockCall(`{{ obj.block(name) }}`)).toBe(false);
    expect(hasDynamicBlockCall(`{% verbatim %}{{ block(name) }}{% endverbatim %}`)).toBe(false);
  });

  it('parses {% use ... with orig as alias %} clauses and marks dynamic uses', () => {
    const parsed = twigUseClauses(`{% use 'blocks.html.twig' with sidebar as base_sidebar, header as base_header %}`);
    expect(parsed.dynamic).toBe(false);
    expect(parsed.uses).toHaveLength(1);
    expect(parsed.uses[0]?.template).toBe('blocks.html.twig');
    expect([...parsed.uses[0]!.aliases.entries()]).toEqual([
      ['sidebar', 'base_sidebar'],
      ['header', 'base_header'],
    ]);
    expect(twigUseClauses(`{% use dynamic_template %}`).dynamic).toBe(true);
  });

  it('tracks blocks inside {% component %} tags separately from layout blocks', () => {
    const tpl = `{% extends 'base.html.twig' %}
{% block body %}
  {% component 'Card' with { title: 'Hi' } %}
    {% block header %}Custom{% endblock %}
  {% endcomponent %}
{% endblock %}`;
    expect(twigBlocks(tpl).map((b) => [b.name, b.depth, b.component ?? null])).toEqual([
      ['body', 0, null],
      ['header', 1, 'Card'],
    ]);
    expect(twigComponentTags(tpl).map((c) => c.component)).toEqual(['Card']);
  });
});
