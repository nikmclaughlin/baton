# Baton User-Journey Performance Evaluations

This suite measures **end-to-end user experiences** rather than isolated internal helper functions. It runs against the live `wp-env` tests instance (`http://localhost:8889`) using real WordPress requests, `php -d memory_limit=128M` server probes, and real Chromium interactions via Playwright.

## The 6 Core User Journeys

1. **Public site visitor** — Unauthenticated front-end `GET /` TTFB, PHP boot delta (Baton active vs. inactive), SQL query delta, and Baton files loaded.
2. **Everyday `wp-admin` navigation & Command Palette** — Baton REST calls and bytes transferred across 4 idle admin screens with 50 published workflows, plus time from pressing `Cmd/Ctrl+K` to workflow commands appearing.
3. **Opening the Workflow Editor** — Typical site and a heavy ecosystem site (250 realistic third-party plugin abilities under a 128 MB PHP memory limit): 128M survival, server render time, HTML gzip size, and browser time-to-interactive.
4. **Authoring in the Studio** — Real Playwright interactions on an 80-step workflow at both `1x` CPU and `6x` CPU ("older laptop"): canvas zoom/pan, node drag, form typing, field picker search + DOM count, Canvas → Stack View switch, and Save (normal + Slow 3G).
5. **Running a workflow** — Admin UI run (100-item loop + save/load output), headless 80 × 1 MB payload chain under 128M PHP memory, and a 500-item batch loop.
6. **Reviewing Saved Values & Logs** — Established multi-workflow table (5,000 rows, 100 runs / 200 × 150 KB target rows) under 128M PHP memory: 128M survival, REST gzip bytes, UI tab ready time, and entry expand latency.

## Two-Tier Evaluation Policy

- **Tier A — Deterministic Structural Budgets (hard-gatable):** `memory_limit=128M` survival, `0` idle admin Baton REST calls, `0` front-end SQL delta, `0` uncaught browser page errors, DOM/payload/bundle size bounds.
- **Tier B — Timed UX Metrics (trend-tracked, warn at >2x):** TTFB, time-to-interactive, interaction/script latencies, and run wall times. Shared CI runners have ±25% timing noise, so Tier B warns for human review rather than auto-failing.

## Local Usage

```bash
# Ensure wp-env is running
npx wp-env start

# Run all 6 journeys (writes tests/perf/results/latest.json)
npm run perf

# Capture a named baseline
node tests/perf/run.mjs --label pre-10wh --out tests/perf/baselines/pre-10wh.json

# Compare two snapshots
npm run perf:compare -- tests/perf/baselines/pre-10wh.json tests/perf/results/latest.json

# Compare and enforce Tier A budgets (exits non-zero on breach)
npm run perf:compare -- tests/perf/baselines/pre-10wh.json tests/perf/results/latest.json --enforce-budgets
```

## Baseline Maintenance Policy

`tests/perf/baselines/latest.json` anchors the checked-in Tier A structural floor and provides a fast local reference snapshot. Update it sparingly so gradual regressions cannot hide behind frequent refreshes:

- **Update after major performance sweeps:** Lock in the new floor once a multi-PR perf push lands so future work cannot silently give back those gains.
- **Update on minor/major releases (`X.Y.0`), not patch releases (`X.Y.Z`):** Refresh `latest.json` only after comparing the release candidate against the previous tag via `baseline_ref` and confirming no regressions.
- **Update when the benchmark environment or harness changes:** Refresh when bumping the WordPress version in `.wp-env.json`, changing the default theme, or adding/changing journeys so comparisons stay apples-to-apples.
- **Do not update on routine PRs or a fixed calendar schedule:** Repeated small refreshes mask cumulative drift.
- **Avoid accumulating named baseline files:** Rely on git history and GitHub Actions' 90-day release artifacts for past snapshots; keep only `latest.json` plus rare milestone references (such as `pre-10wh.json`).
- **Use `baseline_ref` in CI for Tier B timing comparisons:** Wall-clock timings depend on runner hardware and WP version, so compare release candidates against the previous tag on the same runner VM rather than trusting cross-machine Tier B diffs against `latest.json`.

## CI Usage

`.github/workflows/perf.yml` does **not** run on pull requests. Trigger it manually via **Actions → Performance Evals → Run workflow** (optionally supplying `baseline_ref` to benchmark both refs on the same runner VM) or automatically when pushing a release tag.
