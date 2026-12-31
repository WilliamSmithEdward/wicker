import { describe, expect, it } from 'vitest';

import { importMapInsertEdit, parseImportMap } from './importMap.js';

/** The shape Symfony's own tooling writes, trimmed from the live application. */
const SOURCE = `<?php

/**
 * Returns the importmap for this application.
 */
return [
    'app' => ['path' => './assets/app.js', 'entrypoint' => true],
    '#app/dates' => ['path' => './assets/utils/dates.js'],
    '@hotwired/stimulus' => ['version' => '3.2.2'],
    '@symfony/stimulus-bundle' => ['path' => './vendor/symfony/stimulus-bundle/assets/dist/loader.js'],
    'shiki/core' => ['version' => '4.4.3'],
];
`;

describe('parseImportMap', () => {
  const entries = parseImportMap(SOURCE);

  it('reads every specifier in declaration order', () => {
    expect(entries.map((entry) => entry.specifier)).toEqual([
      'app', '#app/dates', '@hotwired/stimulus', '@symfony/stimulus-bundle', 'shiki/core',
    ]);
  });

  it('resolves a local path to a project-relative file', () => {
    expect(entries[1]).toMatchObject({ specifier: '#app/dates', projectPath: 'assets/utils/dates.js' });
    expect(entries[3]?.projectPath).toBe('vendor/symfony/stimulus-bundle/assets/dist/loader.js');
  });

  it('keeps a downloaded package as a version rather than inventing a path', () => {
    expect(entries[2]).toMatchObject({ specifier: '@hotwired/stimulus', version: '3.2.2' });
    expect(entries[2]?.projectPath).toBeUndefined();
  });

  it('marks only the declared entrypoints', () => {
    expect(entries.filter((entry) => entry.entrypoint).map((entry) => entry.specifier)).toEqual(['app']);
  });

  it('points at the specifier inside its quotes', () => {
    for (const entry of entries) {
      expect(SOURCE.slice(entry.range.start, entry.range.end)).toBe(entry.specifier);
    }
  });

  it('ignores the docblock rather than reading a specifier out of it', () => {
    expect(entries.some((entry) => entry.specifier.includes('importmap for'))).toBe(false);
  });

  it('reads nothing from a file that returns no array', () => {
    expect(parseImportMap('<?php // nothing here')).toEqual([]);
    expect(parseImportMap('')).toEqual([]);
  });

  it('skips an entry it cannot read literally and keeps the rest', () => {
    // The file is ordinary PHP and may compute an entry. Losing one is better
    // than mis-reading the entries around it.
    const computed = `<?php return [
      'app' => ['path' => './assets/app.js'],
      'generated' => $dynamic,
      'react' => ['version' => '19.3.0'],
    ];`;
    expect(parseImportMap(computed).map((entry) => entry.specifier)).toEqual(['app', 'react']);
  });
});

describe('importMapInsertEdit', () => {
  const apply = (source: string, specifier: string, projectPath: string): string | undefined => {
    const edit = importMapInsertEdit(source, specifier, projectPath);
    if (!edit) { return undefined; }
    return `${source.slice(0, edit.offset)}${edit.text}${source.slice(edit.end)}`;
  };

  it('inserts a new local entry before the closing bracket and stays parseable', () => {
    const updated = apply(SOURCE, '#app/format', 'assets/utils/format.js');
    expect(updated).toBeDefined();
    const parsed = parseImportMap(updated!);
    expect(parsed.find((e) => e.specifier === '#app/format')).toMatchObject({
      specifier: '#app/format',
      projectPath: 'assets/utils/format.js',
    });
  });

  it('adds a missing comma without blank lines and preserves inline comments', () => {
    const noTrailing = `<?php\nreturn [\n    'app' => ['path' => './assets/app.js']\n];\n`;
    const updated = apply(noTrailing, 'utils/date', 'assets/utils/date.js');
    expect(updated).toBeDefined();
    expect(updated).not.toContain('\n\n');
    expect(parseImportMap(updated!).map((e) => e.specifier)).toEqual(['app', 'utils/date']);

    const withComment = `<?php\nreturn [\n    'app' => ['path' => './assets/app.js'] // main\n];\n`;
    const updatedComment = apply(withComment, 'utils/date', 'assets/utils/date.js');
    expect(updatedComment).toBeDefined();
    expect(updatedComment).toContain("'app' => ['path' => './assets/app.js'], // main\n");
    expect(parseImportMap(updatedComment!).map((e) => e.specifier)).toEqual(['app', 'utils/date']);
  });

  it('handles single-line and multiline empty return arrays cleanly', () => {
    const empty = `<?php\nreturn [];\n`;
    const updated = apply(empty, 'app', 'assets/app.js');
    expect(updated).toBeDefined();
    expect(parseImportMap(updated!).map((e) => e.specifier)).toEqual(['app']);

    const multilineEmpty = `<?php\nreturn [\n];\n`;
    const updatedMulti = apply(multilineEmpty, 'app', 'assets/app.js');
    expect(updatedMulti).toBeDefined();
    expect(updatedMulti).not.toContain('[\n\n');
    expect(parseImportMap(updatedMulti!).map((e) => e.specifier)).toEqual(['app']);
  });

  it('declines an already-declared specifier or a file with no return array', () => {
    expect(importMapInsertEdit(SOURCE, '#app/dates', 'assets/utils/dates.js')).toBeUndefined();
    expect(importMapInsertEdit('<?php // empty', 'app', 'assets/app.js')).toBeUndefined();
  });
});
