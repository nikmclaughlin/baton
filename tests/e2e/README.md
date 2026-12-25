# Baton E2E Test Suite (Playwright)

End-to-end browser and multi-surface tests for Baton, built with [`@playwright/test`](https://playwright.dev/) running against `@wordpress/env`'s isolated `tests` WordPress instance (`http://localhost:8889`).

## Why `@playwright/test` directly?

- **Matches Baton's existing `wp-env` stack:** runs against the same real Apache/PHP 8.2/MySQL/WP-CLI containers that `npm run test:php` and CI already boot (no separate server or SQLite approximation).
- **Zero Lighthouse/Gutenberg bloat:** using `@playwright/test` directly instead of `@wordpress/e2e-test-utils-playwright` avoids pulling `lighthouse` and hundreds of transitive block-editor dependencies Baton does not use, while still keeping auth state cached once in `global-setup.js`.
- **First-class interactive DX:** Playwright's `--ui` (interactive picker + live DOM/network/trace timeline), `--headed`, `--debug`, and HTML report make local validation effortless.
- **Full-stack multi-surface coverage:** combines browser Studio UI assertions, core WordPress REST `/wp-json/wp-abilities/v1/...` HTTP requests, and real `wp baton` WP-CLI invocations in a single suite.

## Prerequisites (one-time)

```bash
npm install
npx playwright install chromium
npx wp-env start
```

> **Note:** Tests run against the `tests` environment on `http://localhost:8889`, leaving your development site on `http://localhost:8888` untouched. An E2E mu-plugin (`tests/e2e/mu-plugins/baton-e2e-fixtures.php`, mounted only in `.wp-env.json` → `env.tests.mappings`) keeps telemetry hermetic and registers deterministic `baton-test/*` abilities.

## Running tests

| Goal | Command |
|------|---------|
| Run the full suite headless (same as CI) | `npm run test:e2e` |
| **Interactive UI mode** (pick individual flows, watch live, inspect time-travel snapshots) | `npm run test:e2e:ui` |
| **Headed mode** (watch Chromium execute in a visible window) | `npm run test:e2e:headed` |
| **Step-by-step debugger** (Playwright Inspector) | `npm run test:e2e:debug` |
| Run a single flow (headless or headed) | `npx playwright test 03-chaining --headed` |
| Open the last HTML report | `npm run test:e2e:report` |

## Covered core user flows

1. **`01-workflow-lifecycle.spec.js`** — Empty list → Add Workflow → missing-title validation → REST save + URL transition + registered ability slug → reload persistence → list search filtering → Danger Zone delete + confirmation notice.
2. **`02-canvas-and-stack-views.spec.js`** — Node canvas Ability Inserter search & click-to-add, Options menu blank step, Undo/Redo, Auto-arrange & Zoom controls, lossless sync to Stack view, step reordering, and persisted view preference.
3. **`03-chaining-and-data-filters.spec.js`** — Multi-step chaining (`order-producer` → `order-consumer`), Data Filter modal & `FieldPathPicker` nested path + custom path mapping, Workflow Initial Input, and Console per-run Test Input Override + Reset.
4. **`04-schema-forms-and-templating.spec.js`** — Schema-driven step input forms (`SchemaInputForm`), missing required field validation banner, string templating (`{{...}}`) via `{}` Insert field `FieldPathPicker`, optional field disclosure, lossless Form/Raw JSON toggle + invalid JSON guard, and runtime interpolation.
5. **`05-loops-and-mismatch-diagnostics.spec.js`** — Array looping (`orders-producer` → `process-order` with `orders.*.id` wildcard mapping), `Loop 3×` execution trace, live loop-mismatch warnings on downstream Data Filters, and guided `"First item"` quick-fix rewrite.
6. **`06-dag-branching-and-cycle-guard.spec.js`** — Diamond fan-out/fan-in DAG execution, client-side cycle-wiring guard + Snackbar warning on Canvas, and branched Stack view (`From:` edge-scoped Data Filter chips).
7. **`07-saved-values-and-logs-viewer.spec.js`** — Baton utility abilities (`baton/save-output`, `baton/save-state`, `baton/load-output`, `baton/log`), reading saved values mid-run, inspecting rows in **Saved Values & Logs**, and deleting individual rows + full run history.
8. **`08-error-handling-and-nested-workflows.spec.js`** — Failing-step Console diagnostics (auto-expanded error + downstream halt) and nested workflow execution (`baton/workflow-{childId}` registered across requests and invoked inside a parent workflow).
9. **`09-external-channels-rest-and-cli.spec.js`** — External execution opt-in gating (404 / CLI rejection by default), enabling REST API & WP-CLI toggles in Editor Inspector, executing via core `/wp-json/wp-abilities/v1/.../run` and real `wp baton list|info|run`, verifying `"External run"` audit logs in Saved Values & Logs, and re-gating on disable.
10. **`10-command-palette-and-telemetry-ui.spec.js`** — Launching and auto-running a workflow from WordPress's Command Palette (`Cmd/Ctrl+K` → redirect → auto-run → `"Palette run"` log), plus Telemetry consent banner scoping (list screen only) and persistent On/Off toggle.
