import { describe, expect, it } from 'vitest';

import { IGNORED_GLOB, inIgnoredDirectory, isRealPathContained } from './paths.js';

describe('inIgnoredDirectory', () => {
  it('excludes compiled output deployed anywhere under top-level public/', () => {
    expect(inIgnoredDirectory('public/assets/app.js')).toBe(true);
    expect(inIgnoredDirectory('public/build/app.js')).toBe(true);
    expect(inIgnoredDirectory('public/bundles/app/app.js')).toBe(true);
    expect(inIgnoredDirectory('public/dist/controllers/search_controller.js')).toBe(true);
    expect(inIgnoredDirectory('public/js/bundle.js')).toBe(true);
    expect(inIgnoredDirectory('public/index.php')).toBe(true);
    expect(IGNORED_GLOB).toContain('public/**');
  });

  it('keeps authored subdirectories named public under templates/, assets/, and src/', () => {
    expect(inIgnoredDirectory('templates/public/home.html.twig')).toBe(false);
    expect(inIgnoredDirectory('assets/controllers/public/menu_controller.js')).toBe(false);
    expect(inIgnoredDirectory('src/Controller/Public/HomeController.php')).toBe(false);
  });

  it('excludes vendor, var, node_modules, and .git anywhere, case-insensitively', () => {
    expect(inIgnoredDirectory('vendor/symfony/twig-bundle/foo.php')).toBe(true);
    expect(inIgnoredDirectory('Vendor/symfony/twig-bundle/foo.php')).toBe(true);
    expect(inIgnoredDirectory('var/cache/dev/foo.php')).toBe(true);
    expect(inIgnoredDirectory('VAR/cache/dev/foo.php')).toBe(true);
    expect(inIgnoredDirectory('node_modules/pkg/index.js')).toBe(true);
    expect(inIgnoredDirectory('Node_Modules/pkg/index.js')).toBe(true);
    expect(inIgnoredDirectory('.git/HEAD')).toBe(true);
    expect(inIgnoredDirectory('.GIT/config')).toBe(true);
    expect(inIgnoredDirectory('PUBLIC/assets/app.js')).toBe(true);
  });
});

describe('isRealPathContained', () => {
  it('accepts resolved paths strictly inside the project root and outside ignored trees', () => {
    expect(isRealPathContained('F:/projects/app', 'F:/projects/app/templates/home.html.twig')).toBe(true);
    expect(isRealPathContained('f:/Projects/App', 'F:/projects/app/src/Controller/HomeController.php')).toBe(true);
    expect(isRealPathContained('/workspace/app', '/workspace/app/assets/controllers/search_controller.js')).toBe(true);
  });

  it('rejects paths escaping the project root or targeting ignored directories via symlinks', () => {
    expect(isRealPathContained('/workspace/app', '/workspace/app')).toBe(false);
    expect(isRealPathContained('/workspace/app', '/workspace/app2/templates/home.html.twig')).toBe(false);
    expect(isRealPathContained('/workspace/app', '/etc/passwd')).toBe(false);
    expect(isRealPathContained('F:/projects/app', 'F:/projects/other/secret.php')).toBe(false);
    expect(isRealPathContained('/workspace/app', '/workspace/app/vendor/pkg/file.php')).toBe(false);
    expect(isRealPathContained('F:/projects/app', 'F:/projects/app/PUBLIC/assets/app.js')).toBe(false);
  });
});
