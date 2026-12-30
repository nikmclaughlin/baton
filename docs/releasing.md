# Releasing Baton

This guide defines Baton's versioning scheme, pre-release rules, and step-by-step process for cutting GitHub releases (and preparing WordPress.org SVN builds).

## Versioning & tag conventions

Baton uses **bare [Semantic Versioning](https://semver.org/) without a `v` prefix** everywhere — git tags, GitHub Release titles, plugin headers, `readme.txt`, and npm metadata:

| Channel | Format | Example | GitHub Pre-release | Telemetry default (`Baton_Telemetry::DEFAULT_ENABLED`) |
|---|---|---|---|---|
| Alpha | `X.Y.Z-alpha` or `X.Y.Z-alpha.N` | `0.6.0-alpha` | Yes | `true` (opt-out card on **Tools → Baton**) |
| Beta / RC | `X.Y.Z-beta.N` / `X.Y.Z-rc.N` | `0.7.0-beta.1` | Yes | **`false`** (explicit opt-in required) |
| Stable | `X.Y.Z` | `1.0.0` | No (except `0.x`) | **`false`** (explicit opt-in required) |

### Why no `v` prefix?

- WordPress.org SVN expects `tags/{version}/` to match `readme.txt` `Stable tag:` and `baton.php` `Version:` verbatim (e.g., `0.6.0`, not `v0.6.0`).
- [`scripts/build-wordpress-org-release.sh`](../scripts/build-wordpress-org-release.sh), [`.github/workflows/release.yml`](../.github/workflows/release.yml), and [`.github/workflows/deploy.yml.example`](../.github/workflows/deploy.yml.example) (`10up/action-wordpress-plugin-deploy`) all use bare version strings.
- `.github/workflows/release.yml` enforces that the pushed git tag matches `baton.php`'s `Version:` header and automatically marks `0.*` tags and any tag containing `-` as GitHub pre-releases.

> **Historical note:** Release `0.5.0` had a manually edited GitHub Release title (`v0.5.0-alpha`) on tag `0.5.0`. All releases from `0.5.1-alpha` onward use bare semver for both the git tag and the GitHub Release title.

### Development versions between releases

Between releases on `main`, `baton.php` (`Version:` and `BATON_VERSION`) may use a `-dev` suffix (e.g. `0.6.1-dev`) so development checkouts are clearly distinguished from released zips. Note that `npm run release:org` requires `baton.php` `Version:` to match `readme.txt` `Stable tag:`, so a `-dev` marker is only for unreleased work on `main`.

## Version & metadata checklist

Every release updates these locations in lock-step:

| File | What to update |
|---|---|
| [`baton.php`](../baton.php) | Plugin header `Version:` **and** `define( 'BATON_VERSION', '...' );` |
| [`readme.txt`](../readme.txt) | `Stable tag:`, `Tested up to:` (when verified against a newer WP release), `== Changelog ==` (promote `= Unreleased =` into `= {version} =`), and `== Upgrade Notice ==` |
| [`package.json`](../package.json) | Top-level `"version"` |
| [`package-lock.json`](../package-lock.json) | Top-level `"version"` and `packages[""].version` (edit only those two version lines unless regenerating inside the CI-matching `node:24` container — see [AGENTS.md](../AGENTS.md#nodenpm-environment-localci-parity)) |
| [`build/`](../build/) | Confirm compiled editor assets are current (`npm run build` if any `src/` files changed) |
| [`includes/class-telemetry.php`](../includes/class-telemetry.php) | Confirm `Baton_Telemetry::DEFAULT_ENABLED` matches the channel (`true` for Alpha; **must be `false` for Open Beta and WordPress.org**) |
| [`.distignore`](../.distignore) | Confirm no newly added dev/config files leak into the release zip |

## Step-by-step release process

Replace `{version}` with the bare semver target (for example, `0.6.0-alpha`).

### 1. Start from a clean, green `main`

```bash
git checkout main
git pull --ff-only origin main
git status
```

Confirm all CI checks (`php-lint`, `js`, `phpunit` matrix) are passing on `main`.

### 2. Update version numbers and changelog

1. Update `baton.php` (`Version:` header and `BATON_VERSION`), `readme.txt` (`Stable tag:`, `Tested up to:` if applicable, `== Changelog ==`, `== Upgrade Notice ==`), `package.json`, and `package-lock.json`.
2. Review every PR merged since the previous tag so nothing is missed in `readme.txt`:
   ```bash
   git log <previous-tag>..HEAD --merges --oneline
   ```
3. If moving from Alpha to Beta or WordPress.org, flip `Baton_Telemetry::DEFAULT_ENABLED` to `false` in `includes/class-telemetry.php` and update the `readme.txt` External Services copy if needed.

#### Changelog style rules

Keep `readme.txt` changelogs crisp and user-scannable (use `0.8.0-alpha` and `0.10.0-alpha` as style references):

- **One short, single-beat sentence per bullet** (roughly 8–15 words) stating *what* was added, changed, or fixed — not a recap of every PR detail.
- **Give major features their own focused line** instead of tacking smaller additions onto the end with "and ...".
- **Cut lists, examples, and explanations** — avoid parenthetical enumerations (e.g., listing every badge or option name), trailing "so that..." justifications, and comma-separated inventories of sub-features or edge cases.
- **Use plain product terminology** — say "workflow editor" (not "Studio" or internal class/component names).
- **Omit internal plumbing** (asset cache-busting, internal helper extractions, refactors, CI/test-only tweaks) unless it fixes a user-visible bug.
- **Keep `== Upgrade Notice ==` to 1–2 sentences** summarizing the release highlights.
- **Good examples:**
  - `Replace per-step loops with visual Loop Containers.`
  - `Align Baton's UI accents with WordPress Admin Color Schemes.`
  - `Add dynamic string templating across all freeform string inputs.`
  - `Harden external REST dispatch tracking against mid-request exceptions.`
- **Avoid:** long single bullets listing syntax variants, parenthetical examples, explanatory clauses, component names, or every UI micro-change from a PR description.

### 3. Verify locally

Run the static checks and build a local release package to inspect the zip contents:

```bash
npm run check
npm run release:org -- --check
unzip -l release/baton-{version}.zip
```

Verify that:
- `npm run check` (PHP syntax, PHPCS, PHPStan, ESLint) passes cleanly.
- `npm run test:php` passes if PHP code changed in the release prep commit (CI also runs the full WP matrix on `main`).
- `release/baton-{version}.zip` unpacks to a single `baton/` root folder, includes `build/` and `src/`, and excludes dev files (`.git`, `tests`, `docs`, `vendor`, `node_modules`, `phpstan-stubs`, config files).

Remove the local `release/` directory if you do not need it (it is gitignored).

#### Pre-release performance eval (recommended for minor/feature releases)

Run [`.github/workflows/perf.yml`](../.github/workflows/perf.yml) via **Actions → Performance Evals → Run workflow** with `baseline_ref` set to the previous release tag (or run `npm run perf` locally against `wp-env` and compare via `npm run perf:compare`).

- **Block release on Tier A breaches:** 128M PHP memory OOMs, idle `wp-admin` Baton REST fetches > `0`, uncaught browser page errors, or >25% JS bundle bloat.
- **Investigate (don't auto-block) Tier B timing warnings (>2x slower):** re-run once on the same runner to rule out CI noise before deciding whether to hold the release.
- Pushing a release tag also triggers `perf.yml` automatically and archives the `perf-eval-{version}` artifact for 90 days.
- Update `tests/perf/baselines/latest.json` on minor/major releases (and after major performance sweeps) only after verifying the candidate against the previous tag via `baseline_ref`; skip baseline updates on patch releases. See [`tests/perf/README.md`](../tests/perf/README.md#baseline-maintenance-policy) for full baseline rules.

### 4. Commit and push to `main`

```bash
git add baton.php readme.txt package.json package-lock.json
git commit -m "Release {version}"
git push origin main
```

Wait for `main` CI to stay green before tagging (or tag immediately if only docs/metadata changed and `npm run check` passed).

### 5. Create and push the annotated tag

```bash
git tag -a {version} -m "Release {version}"
git push origin {version}
```

Pushing the tag triggers [`.github/workflows/release.yml`](../.github/workflows/release.yml), which:
1. Verifies the pushed tag matches `baton.php` `Version:` (catching accidental `v` prefixes or version drift).
2. Runs `composer install`, `npm ci`, `npm run build`, `npm run check`, and `npm run release:org -- --check`.
3. Creates the GitHub Release titled `{version}`, attaches `baton-{version}.zip`, generates release notes, and sets the pre-release flag automatically for `0.*` or `-*` versions.

### 6. Verify the GitHub Release

```bash
gh run list --workflow=release.yml --limit 3
gh release view {version}
```

Check that:
- The **Release** workflow succeeded.
- The GitHub Release title matches `{version}` (no `v` prefix) and has the expected pre-release status.
- `baton-{version}.zip` is attached.
- Optionally polish the GitHub Release body (for example, adding a summary from `readme.txt` above the auto-generated PR list).

## WordPress.org SVN deployment

WordPress.org submission is tracked separately:

- Guideline pre-flight checklist: [docs/wordpress-org-review.md](wordpress-org-review.md)
- SVN setup and `10up/action-wordpress-plugin-deploy`: [docs/TODO-wordpress-org-svn-deploy.md](TODO-wordpress-org-svn-deploy.md)
- Reminder: flip `Baton_Telemetry::DEFAULT_ENABLED` to `false` before Open Beta or WordPress.org submission.
