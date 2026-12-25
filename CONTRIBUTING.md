# Contributing to Baton

Thank you for helping improve Baton. This project is a WordPress plugin; follow WordPress coding standards and the checks below before opening a pull request.

## Requirements

- WordPress **6.9+** (Abilities API)
- PHP **7.4+**
- [Composer](https://getcomposer.org/) for PHP tooling
- [Node.js](https://nodejs.org/) **24** — the version CI pins; the repo's `.nvmrc` covers `nvm use` (only needed when changing the React editor (`src/`))
- [Docker](https://www.docker.com/) for PHP integration tests (`@wordpress/env`)

## Quick checks (matches CI)

From the plugin root:

```bash
composer install
npm install
npm run check
```

Run these under Node 24 (`nvm use` — the repo's `.nvmrc` matches CI). A differently-versioned local npm can write a `package-lock.json` that CI's `npm ci` rejects at the PR stage; when touching dependencies, regenerate and validate the lock inside the CI-matching container (see [AGENTS.md](AGENTS.md)).

`npm run check` runs PHP syntax, PHPCS, PHPStan, and ESLint on `src/`. It does **not** run PHPUnit.

When you change PHP behavior (runner, mapper, CPT, admin AJAX, abilities registration):

```bash
npx wp-env start   # first time or after env changes
npm run test:php
```

## When you change the editor UI

Files under `src/` compile to `build/` via `@wordpress/scripts`:

```bash
npm run build
```

Commit updated `build/index.js` and `build/index.asset.php` (and any other generated files) so installs without npm still work. This matches [AGENTS.md](AGENTS.md) and WordPress.org Guideline 4 (human-readable / shipped build + source).

## Individual commands

| Task | Command |
|------|---------|
| PHPCS | `composer phpcs` |
| PHPStan | `composer phpstan` |
| PHPUnit | `composer test` or `npm run test:php` |
| Playwright E2E (headless) | `npm run test:e2e` |
| Playwright E2E (interactive UI) | `npm run test:e2e:ui` |
| Playwright E2E (headed browser) | `npm run test:e2e:headed` |
| ESLint | `npm run lint:js` |
| Editor build | `npm run build` |
| Editor watch | `npm start` |

See [`tests/e2e/README.md`](tests/e2e/README.md) for E2E setup (`npx playwright install chromium` + `npx wp-env start`) and running individual flows.

## Pull request checklist

- [ ] `npm run check` passes
- [ ] `npm run test:php` passes if PHP logic changed
- [ ] `npm run build` committed if `src/` changed
- [ ] User-facing strings use the `baton` text domain and are translatable
- [ ] New PHP files use `declare(strict_types=1);` and match existing `Baton_*` style
- [ ] Scope stays minimal — Baton orchestrates abilities; don't reimplement ability logic from other plugins

## Releasing & WordPress.org submission

See [docs/releasing.md](docs/releasing.md) for version/tag conventions and the release checklist, and [docs/wordpress-org-review.md](docs/wordpress-org-review.md) for the WordPress.org guideline pre-flight checklist. Directory assets: [`.wordpress-org/`](.wordpress-org/) (flat image files). Release build: `npm run release:org` (uses [`.distignore`](.distignore)). Future SVN deploy: [`.github/workflows/deploy.yml.example`](.github/workflows/deploy.yml.example).

## Agent / skill context

[AGENTS.md](AGENTS.md) describes architecture, hooks, and conventions for AI-assisted development in this repo.
