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
| **Fast inner-loop smoke suite** (6 high-signal `@smoke` flows: CRUD, chaining/filters, schema forms/templating, loops/diagnostics, DAG/Stack view, saved values/logs) | `npm run test:e2e:smoke` |
| Run the full suite headless (pre-PR & CI; all 15 specs / 26 tests) | `npm run test:e2e` |
| **Interactive UI mode** (pick individual flows, watch live, inspect time-travel snapshots) | `npm run test:e2e:ui` |
| **Headed mode** (watch Chromium execute in a visible window) | `npm run test:e2e:headed` |
| **Step-by-step debugger** (Playwright Inspector) | `npm run test:e2e:debug` |
| Run a single flow (headless or headed) | `npx playwright test 03-chaining --headed` |
| Open the last HTML report | `npm run test:e2e:report` |
| **Ad-hoc browser probe** (for quick UI/agent checks) | `npm run e2e:probe -- --path "/wp-admin/tools.php?page=baton&action=new" --screenshot /tmp/studio.png --aria` |

## Covered core user flows (15 specs / 26 tests)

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
11. **`11-canvas-authoring-and-layout.spec.js`** — Real canvas authoring: Step Duplicate, pointer-drag forward wiring, Inspector `"Disconnect wire"` & edge hover `×` disconnect, keyboard `Shift+Alt+Arrow` node nudging + `_baton_editor_layout` reload persistence, indestructible `input` node, and deleting the last step resetting cleanly to a fresh blank step.
12. **`12-permissions-and-mcp-channel.spec.js`** — Non-admin (`subscriber`) lockout across admin screens, `/baton/v1/*`, exposed `/wp-abilities/v1/.../run`, and Command Palette; inactive-adapter MCP UI state; **and** real `WordPress/mcp-adapter` `v0.7.4` integration over `/wp-json/mcp/mcp-adapter-default-server` (`initialize` → `tools/list` → non-admin hiding → `tools/call` → `"MCP run"` audit log → disable cleanup).
13. **`13-loop-runtime-diagnostics-and-templates.spec.js`** — Runtime failed-run loop diagnostics in Console → jump to Data Filter → quick-fix → green re-run; plus string-template `{{...}}` loop mismatch (`StepLoopWarning` `"Each item"`) and turning a loop OFF (`"Use single result"`).
14. **`14-complex-schemas-and-scalars.spec.js`** — Nested object fieldsets, `enum[]` `FormTokenField`, repeatable `integer[]` arrays, `> 6` optional fields `ComboboxControl`, multi-ancestor + `\{{` escaped + untouched non-Baton braces templating, scalar ability chaining (`baton-test/uppercase`), and `"Overridden by filter"` precedence indicator.
15. **`15-migration-multisink-and-console-ux.spec.js`** — Missing-table recovery via `Baton_Migration_Notice` one-click migration + post-migration `baton/save-output`, multi-sink `{ [step_id]: output }` REST output + non-blocking disconnected-step save warnings, List table `"Run"` link (`#aw-run-panel`), and Console Copy/Clear UX.

## Anti-flake conventions

- Assert **user-observable contracts** (persisted DB state, HTTP status codes, executed step outputs, accessible labels/roles) rather than brittle internal CSS structure or exact transient copy.
- Never use `page.waitForTimeout()` — rely on Playwright's auto-waiting assertions (`expect(locator).toBeVisible()`, `toContainText()`, `toHaveCount()`).
- Seed prerequisite workflows via `saveWorkflowViaRest()` when testing downstream behavior so specs stay fast and focused on one user flow.
- CI runs the full suite against both **WordPress 6.9** and **WordPress 7.2** and uploads the HTML report (`playwright-report-wp-*`) on every run.
