# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

WordPress plugin (`avpvh-gallery`) that renders galleries on a WP site from images/videos stored in Google Drive. Supports PHP 8.4+ and WordPress 7.2+ (the latest release) — language features and APIs must respect those floors.

## Deploy

After `npm run build`, push `dist/` to the live server (excludes `vendor/` — already present server-side):

```bash
rsync -av --omit-dir-times --exclude='vendor/' dist/ "$AVPVH_DEPLOY_HOST":/opt/docker/volumes/html/wp-content-pvh/plugins/avpvh-gallery/
```

The server login comes from `$AVPVH_DEPLOY_HOST` or the ignored `deploy.local.env` (`AVPVH_DEPLOY_HOST=<user>@<server>`); never write it out in the repo. SSH key is auto-selected from `~/.ssh/` (no explicit `-i` needed). Directory-timestamp warnings can be ignored — the files themselves transfer correctly.

## Git workflow

Never commit directly to `main`. Always create a new branch first (e.g. `fix/short-description`, `feature/short-description`), commit there, and push that branch. This applies even to small fixes that would otherwise match the repo's older history of direct-to-`main` "deploy: bump version" commits — that historical pattern is no longer the convention to follow.

## Build / lint / test

`npm run build` is the single entry point — it composes Gulp (CSS, vendored npm/Composer deps, PHP file copy) with eight Vite bundles in parallel and writes everything to `dist/`. The plugin always runs out of `dist/`; `src/` is never loaded directly (see [tests/bootstrap.php](tests/bootstrap.php#L39) — even PHPUnit requires the dist).

Common commands:

- `npm run build` — full build into `dist/`. Required before `lint` (Phan reads `dist/vendor`) and before `test`.
- `npm run lint` — runs PHPCS, PHPMD, PHPStan, Phan, ESLint, `tsc --noEmit`, Stylelint in parallel. Individual linters via `npm run lint:php:phpcs`, `lint:ts:typecheck`, etc.
- `npm run test` — runs PHPUnit. Requires the WordPress test suite at `$WP_TESTS_DIR` (defaults to `/tmp/wordpress-tests-lib`); install via `./bin/install-wp-tests.sh <db-name> <db-user> <db-pass> [db-host] [wp-version]`.
- `npm run test:e2e` — Playwright browser tests in [tests/e2e/](tests/e2e/). They need no WordPress, Drive or build: each test bundles one `src/ts` module with Vite (`tests/e2e/bundle.mjs`) and drives it in Chromium with made-up data. First time: `npx playwright install chromium`, or set `E2E_BROWSER_CHANNEL=chrome` to use the installed Google Chrome.
- Single PHPUnit test: `vendor/bin/phpunit --filter <TestName>` (the `pretest`/`posttest` hooks around `npm run test:php:phpunit` rewrite the Composer autoloader — see "PHP-Scoper" below — so prefer running the binary directly when iterating on one test).

CI (`.github/workflows/CI.yml`: build, lint, plugin check, PHPUnit) is the authoritative gate — a PR isn't ready to merge until it's green. Things that pass a quick local check but fail there:

- **Static-analysis stubs.** PHPStan and Phan only know the WordPress, WP-CLI and avpvh-members APIs declared in `.phan/` — a hand-maintained subset (`.phan/wordpress-stubs/` is vendored from skaut/wordpress-stubs with local additions; `.phan/stubs/` covers WP-CLI, avpvh-members and wpdb constants). Using a WordPress function or constant that isn't there yet (e.g. `wp_mail`, `WEEK_IN_SECONDS`) fails with "function/constant not found": add its signature to the stubs rather than suppressing.
- **Plugin check: direct-access guard in the first 50 lines.** The WordPress.org plugin check finds the `if ( ! defined( 'ABSPATH' ) )` guard in namespaced files by regex over the first 50 lines only. `avpvh-gallery.php` has a long licence header, so its guard sits directly after `namespace` — keep it there, above the `use` lines.
- **PHP extensions differ.** CI's PHP has `intl`; a local PHP may not. Don't add Phan suppressions that only match one environment (they become `UnusedPluginSuppression` errors in the other) — guard with `function_exists()` instead.

## Architecture

### PHP entry & wiring

[src/php/avpvh-gallery.php](src/php/avpvh-gallery.php) is the WP plugin header and the only file with `require_once` chains — it loads everything explicitly (no Composer autoloading of plugin code) and instantiates [Main](src/php/class-main.php). `Main` wires the seven subsystems: `Shortcode`, `Block` (Gutenberg), `Page` (AJAX endpoint that paginates gallery contents), `Gallery` (AJAX endpoint for the initial gallery payload), `Video_Proxy`, `Settings_Pages`, `TinyMCE_Plugin`.

The Google API surface is wrapped by two layers: [API_Client](src/php/class-api-client.php) handles raw Google client setup, batching, and Guzzle promises; [API_Facade](src/php/class-api-facade.php) exposes the domain-specific calls (`get_directory_id`, list images/videos, etc.) returning `PromiseInterface`. Frontend code calls the facade, never the raw client.

[Options](src/php/class-options.php) is a static container of typed `*_Option` objects (one per WP option); `Options_Proxy` adapts these for shortcode/block attribute overrides per gallery instance.

### PHP-Scoper vendor isolation (critical)

All Composer dependencies are prefixed into the `Avpvh\Vendor\` namespace via [scoper.inc.php](config/scoper.inc.php) during `npm run build`, written to `dist/vendor/`. This avoids conflicts when other WP plugins ship different versions of Google's API client / Guzzle / Monolog.

Implications:
- Imports of vendor code use `Avpvh\Vendor\Google\Client`, `Avpvh\Vendor\GuzzleHttp\Promise\PromiseInterface`, etc. — never the upstream namespace.
- The autoloader is patched (see [config/gulpfile.js](config/gulpfile.js#L47) `build:deps:composer:autoloader`) so the classmap entries are also prefixed, and `$GLOBALS['__composer_autoload_files']` is renamed to `$GLOBALS['__composer_autoload_files_Avpvh_Vendor']`.
- `npm run test:php:phpunit` has a `pretest` hook that removes `vendor/google` and re-dumps the autoloader; `posttest` runs `composer install` to restore it. If a test run is interrupted, run `composer install` manually before further work.
- Static analysis (Phan, PHPStan) scans `dist/vendor`, not `vendor` — that's why `npm run build` must precede lint.

### Frontend bundles

Eight independent Vite configs in [config/vite/](config/vite/) build IIFE bundles (no shared chunks), each `src/ts/<part>/<name>.ts` → `dist/<part>/js/<name>.min.js`. Four use the shared [builder.config.ts](config/vite/builder.config.ts) helper:
- `block` → Gutenberg block editor UI (`src/ts/frontend/block.ts`)
- `shortcode` → runtime gallery rendering (`src/ts/frontend/shortcode.ts`)
- `root_selection` → admin Drive folder picker (`src/ts/admin/root_selection.ts`)
- `tinymce` → classic editor shortcode dialog (`src/ts/admin/tinymce.ts`)

The other four are standalone configs for the admin pages of the same names: `exif-inspector`, `camera-model-index`, `folder-authors`, `tag-tree` (`src/ts/admin/`).

WordPress globals (`@wordpress/*`, `jquery`, `tinymce`, `imagelightbox`) are declared as Rollup `external` so each bundle expects them on `window` rather than inlining them.

### Tests

Only one PHPUnit test currently lives in [tests/unit/](tests/unit/). Bootstrap loads the WordPress test framework, then loads the plugin from `dist/` — so tests exercise the scoped/built code, not `src/` directly.

## Conventions

- WordPress Coding Standards via PHPCS (`config/phpcs.xml`) — class files are `class-foo-bar.php`, classes are `Foo_Bar`. The `WordPress.NamingConventions.PrefixAllGlobals` prefix is `Avpvh`.
- `SlevomatCodingStandard.Complexity.Cognitive` caps cognitive complexity at 10.
- TypeScript runs `strict` plus `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`, `noUnusedLocals/Parameters`. ESLint adds `@typescript-eslint/strict-type-checked` + `stylistic-type-checked`.
- Browser support follows `@wordpress/browserslist-config` (enforced by `eslint-plugin-compat` and `stylelint-no-unsupported-browser-features`).
