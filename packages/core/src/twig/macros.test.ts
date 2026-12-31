import { describe, expect, it } from 'vitest';

import { scanTwigMacros, twigMacroContextAt } from './macros.js';

describe('Twig macros', () => {
  it('scans macro declarations, parameters, defaults, namespace imports, direct imports, and calls', () => {
    const source = [
      '{% import "forms.html.twig" as forms %}',
      '{% from "ui/macros.html.twig" import badge, alert as show_alert %}',
      '{% import _self as self_macros %}',
      '{% macro field(name, value = "", required = false) %}',
      '  <input name="{{ name }}" value="{{ value }}">',
      '{% endmacro %}',
      '{{ forms.input("email") }}',
      '{{ show_alert("Saved") }}',
      '{{ badge("New") }}',
      '{{ self_macros.field("title") }}',
    ].join('\n');

    const scanned = scanTwigMacros(source);
    expect(scanned.declarations).toHaveLength(1);
    expect(scanned.declarations[0]!.name).toBe('field');
    expect(scanned.declarations[0]!.signature).toBe('(name, value = "", required = false)');
    expect(scanned.declarations[0]!.params.map((p) => `${p.name}=${p.defaultValue ?? ''}`)).toEqual([
      'name=',
      'value=""',
      'required=false',
    ]);

    expect(scanned.namespaceImports).toHaveLength(2);
    expect(scanned.namespaceImports[0]).toMatchObject({ alias: 'forms', template: 'forms.html.twig', self: false });
    expect(scanned.namespaceImports[1]).toMatchObject({ alias: 'self_macros', self: true });

    expect(scanned.directImports).toHaveLength(2);
    expect(scanned.directImports[0]).toMatchObject({ importedName: 'badge', localName: 'badge', template: 'ui/macros.html.twig', self: false });
    expect(scanned.directImports[1]).toMatchObject({ importedName: 'alert', localName: 'show_alert', template: 'ui/macros.html.twig', self: false });

    expect(scanned.calls.map((c) => `${c.kind}:${c.alias ?? ''}.${c.name}`)).toEqual([
      'qualified:forms.input',
      'direct:.show_alert',
      'direct:.badge',
      'qualified:self_macros.field',
    ]);
  });

  it('resolves cursor contexts for completion, definition, hover, and references', () => {
    const source = [
      '{% import "forms.html.twig" as forms %}',
      '{% from "forms.html.twig" import input as text_input,  %}',
      '{{ forms. }}',
      '{{ forms.input("email") }}',
      '{{ text_input("name") }}',
    ].join('\n');

    const dotPos = source.indexOf('forms. ') + 'forms.'.length;
    expect(twigMacroContextAt(source, dotPos)).toMatchObject({
      kind: 'qualified-call',
      macroName: '',
      hasCallParens: false,
    });

    const callPos = source.indexOf('forms.input') + 'forms.in'.length;
    expect(twigMacroContextAt(source, callPos)).toMatchObject({
      kind: 'qualified-call',
      macroName: 'input',
      hasCallParens: true,
    });

    const directPos = source.indexOf('text_input(') + 3;
    expect(twigMacroContextAt(source, directPos)).toMatchObject({
      kind: 'direct-call',
      hasCallParens: true,
    });

    const fromCompletePos = source.indexOf('text_input, ') + 'text_input, '.length;
    expect(twigMacroContextAt(source, fromCompletePos)).toMatchObject({
      kind: 'from-complete',
      prefix: '',
    });

    const fromNamePos = source.indexOf('import input') + 'import in'.length;
    expect(twigMacroContextAt(source, fromNamePos)).toMatchObject({
      kind: 'from-name',
      onLocalAlias: false,
    });
  });

  it('ignores macro syntax inside verbatim blocks', () => {
    const source = '{% verbatim %}{% macro nope() %}{% endmacro %}{% import "a.twig" as f %}{{ f.nope() }}{% endverbatim %}';
    const scanned = scanTwigMacros(source);
    expect(scanned.declarations).toHaveLength(0);
    expect(scanned.namespaceImports).toHaveLength(0);
    expect(scanned.calls).toHaveLength(0);
  });
});
