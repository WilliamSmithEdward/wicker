import { describe, expect, it } from 'vitest';

import { IGNORED_GLOB, inIgnoredDirectory } from './paths.js';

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

  it('excludes vendor, var, node_modules, and .git anywhere', () => {
    expect(inIgnoredDirectory('vendor/symfony/twig-bundle/foo.php')).toBe(true);
    expect(inIgnoredDirectory('var/cache/dev/foo.php')).toBe(true);
    expect(inIgnoredDirectory('node_modules/pkg/index.js')).toBe(true);
    expect(inIgnoredDirectory('.git/HEAD')).toBe(true);
  });
});
