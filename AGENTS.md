# Baton — agent guide

Baton is a WordPress plugin that chains [Abilities API](https://developer.wordpress.org/apis/abilities/) abilities into saved workflows. Admins compose workflows in **Tools → Baton** in a node canvas or a stack view, run them from the admin, and each published workflow is also registered as its own ability (`baton/workflow-{post_id}`) for nesting and external tooling.

## Requirements

- WordPress **6.9+** (Abilities API: `wp_get_abilities`, `wp_get_ability`, `wp_register_ability`)
- PHP **7.4+**
- Node/npm only when changing the React editor (`src/`)

## What we built

### Core concepts

| Concept | Implementation |
|--------|----------------|
| Workflow storage | CPT `baton_workflow` (no public UI); definition in meta `_baton_workflow_definition`, editor layout in `_baton_editor_layout`, external-surface map in `_baton_external_surfaces` |
| Step execution | `Baton_Workflow_Runner` — sequential steps via `WP_Ability::execute()` |
| Data between steps | **Data filters** (`input_mappings`) on edges between nodes; dot-path extraction via `Baton_Input_Mapper` |
| Workflow-as-ability | `Baton_Workflow_Abilities` registers `baton/workflow-{id}` under category `baton-workflows` at `wp_abilities_api_init` only (see WP 6.9 note below) |
| Nested workflows | Runner passes a `workflow_stack` and rejects cycles |
| Admin catalog | `Baton_Ability_Catalog` + `Baton_Schema_Paths` expose schemas, I/O summaries, and mappable paths to JS |
| Saved values | `Baton_Saved_Values` — one custom table `{prefix}baton_saved_values` for save/state/log rows (dbDelta on activation, dropped on uninstall; static-cached `table_exists()`); append/upsert, newest-wins `find()`, ~1MB byte-capped values with `truncated` flag |
| Utility abilities | `Baton_Utility_Abilities` + the four ability classes register `baton/save-output`, `baton/save-state`, `baton/load-output`, `baton/log` under category `baton-utility` ("Baton Utilities") |
| Run identity | `Baton_Workflow_Runner` generates a UUID `run_id` per execution (additive report key) and injects `run_id`/`workflow_id`/`step_id` into step inputs **only when the ability's input schema declares the property** (marked `'x-baton' => 'context'`) — never overriding user values |
| External execution (B2/B3/B4) | Per-workflow opt-in surface map meta `_baton_external_surfaces` (`['rest']`, `['cli']`, `['mcp']`, or combined), toggled by the editor's per-surface "Expose externally" checkboxes; `Baton_Workflow_Abilities` flips the ability's `show_in_rest` meta only when `rest` is mapped (core's abilities REST routes 404 anything else), permission callback stays `manage_options`; `Baton_External_Execution` appends a `log` row ("External run", value `{trigger, input, success, error?}`) for REST runs arriving through core's `wp-abilities/v1/abilities/{name}/run` routes AND for CLI runs (`Baton_CLI::log_cli_run()` path — `wp baton run` calls the runner directly) AND MCP tool-call runs ("MCP run", `Baton_Mcp_Integration::run_workflow_tool_call()` path — the Baton-registered tool handler calls the runner directly); WP-CLI surface is strictly gated (not listed/not runnable without the `cli` slug) and the MCP surface is gated on the canonical WordPress MCP Adapter plugin being active |
| Admin viewer | `Baton_Run_Viewer` — per-workflow saved-values panel below the editor: newest-first runs, unified save/state/log timeline (kind chips, expandable values), delete row/run via nonced admin row actions |
| Command Palette | `assets/baton-palette.js` — always-on admin bridge (enqueued on every admin screen for admins; deps `wp-data` + `wp-api-fetch`; NOT part of the React build), runtime-gated on `window.wp.commands` (silent no-op where the palette is absent). Fetches `GET /baton/v1/workflows` once and registers `baton/run-workflow-{id}` commands ("Run workflow: {title}", category `action`, no context property); the callback closes the palette and navigates to Baton's own admin edit screen (`admin_url('tools.php')` with `page=baton&action=edit&workflow_id={id}&baton_run=palette`, localized from `Baton_Admin::get_palette_edit_url()` — the workflow CPT is `show_ui:false` and has **no core `post.php` screen**), where `admin-run.js` auto-runs the saved definition with `trigger:"palette"` |

### Workflow definition (meta JSON)

```json
{
  "initial_input": {},
  "steps": [
    {
      "ability": "plugin/ability-slug",
      "input": {},
      "use_previous_output": false,
      "input_mappings": [
        { "source": "previous", "path": "0.plan_id", "target": "plan_id" }
      ]
    }
  ]
}
```

- **`input`**: static JSON merged into the step (edited per step in the editor).
- **`use_previous_output`**: legacy flag; runner still honors it when no mappings exist.
- **`input_mappings`**: maps from `initial` (step 1 only) or `previous` step output via dot paths into ability input fields. Scalar abilities use an empty `target` and path-only rows.
- Sanitization: `Baton_Workflow_CPT::sanitize_definition()` + `Baton_Input_Mapper::sanitize_mappings()`.

### External REST execution (B2)

`Baton_Workflow_Abilities::register_workflow_ability()` sets the ability's `show_in_rest` meta true only when the workflow's surface map (`_baton_external_surfaces`) contains `rest` — i.e. the editor's "Expose externally (REST)" checkbox. Exposed abilities are served and executable through core's `wp-abilities/v1` REST routes (visible in the abilities list to users who can `read`; execution still requires the ability permission callback → `manage_options`, e.g. application-password machine callers). External callers POST `{ "input": {…} }` to `/wp-json/wp-abilities/v1/abilities/baton/workflow-{id}/run`; the success body is the raw last-step output. Baton never touches the core controller: `Baton_External_Execution` watches the before/after-callbacks dispatch filters (per-request keyed) to (a) distinguish external runs from the `baton/v1` admin-run endpoint and nested execution and (b) append a `kind = log` row (label "External run", value: trigger/input/success/error) via `Baton_Saved_Values`.

### WP-CLI channel (B3) — `wp baton` commands

`includes/class-cli.php` (`Baton_CLI`) registers at `cli_init` from `Baton_Plugin::init()` (and is gated to no-op without `defined( 'WP_CLI' ) && WP_CLI`). Three subcommands:

- `wp baton list [--format=table|json|csv]` — published workflows whose surface map contains `cli` (ID, title, surfaces, step count).
- `wp baton info <id>` — title/status/surfaces/steps with ability names/newest saved run summary. Strictly gated exactly like `run`: missing / unpublished / non-`cli`-surface IDs all get the same one generic "not exposed" error (exit 1; the surface map decides whether a workflow exists in the CLI channel at all, not just whether it runs).
- `wp baton run <id> [--input=<json>] [--input-file=<path>] [--format=table|json]` — strict gating (`Baton_CLI::is_cli_runnable()`: exists + published + `cli` surface; anything else gets one generic "not exposed" error that never reveals which check failed — mirrors REST's 404 invisibility). Runs `Baton_Workflow_Runner::run()` directly, prints the FULL runner report; a present `--input`/`--input-file` (JSON object; `{}` clears) replaces the saved `initial_input` like the admin run endpoint; `--format=json` prints the raw report (BEFORE the exit decision) so scripts can capture it; failed run ⇒ `WP_CLI::error` (exit 1). Every CLI run logs an "External run" row (value `{trigger:'cli', …}`) through `Baton_External_Execution::log_cli_run()`.

WP-CLI is absent from the PHPUnit harness, so tests drive the command methods directly against a shim: `tests/php/wp-cli-stub.php` (constant-checked guard — NOT `class_exists`, which self-triggers because PHP pre-binds the shim's own top-level class before its statements run; captured I/O; `WP_CLI\ExitException` on error; simplified `WP_CLI\Utils\format_items`). See `tests/php/Test_CLI_Execution.php`. For static analysis, `phpstan-stubs/wp-cli-stubs.php` is added to phpstan's `bootstrapFiles` (WP-CLI's class/functions; `stubFiles` alone does not register symbols).

### MCP channel (B4) — tools through the WordPress MCP Adapter

`Baton_Mcp_Integration` (`includes/class-mcp-integration.php`) exposes each published workflow's "mcp" surface as a dedicated MCP tool **through the canonical WordPress MCP Adapter plugin** (WordPress/mcp-adapter on GitHub; plugin slug `mcp-adapter`). Design rules (non-negotiable for this slice):

- **Baton never owns MCP infra.** No `baton/v1/mcp` endpoint, no JSON-RPC handling, no transport/session/handshake code — the adapter owns all of that, including tool invocation and per-tool permission plumbing. Baton is a *client* of the adapter's documented extension points only.
- **Runtime gate.** `Baton_Mcp_Integration::is_adapter_active()` = `class_exists( 'WP\MCP\Core\McpAdapter' )`, registered via `plugins_loaded` priority `20` from `Baton_Plugin::init()` (catches both the standalone adapter plugin, which loads at plugin-file execution time, and Composer-bundled copies loaded at `plugins_loaded` priority `10`), overridable with the `baton_mcp_adapter_active` filter (site opt-out; also the test seam). Adapter absent ⇒ `register()` is a silent no-op — no hooks, no notices. Deliberately unlike the abilities-first convention: this is adapter-specific integration by design.
- **Tool registration & listing visibility are request-scoped through the adapter's default server.** Baton hooks `mcp_adapter_default_server_config` and appends one `McpTool` (built with the adapter's own `McpTool::fromArray()` factory) per published `mcp`-surfaced workflow to `$config['tools']`; the adapter's component registry accepts ability names or prebuilt `McpTool` instances, and re-builds the default server every request that initializes it, so workflow un-publish/surface changes de-register tools with no Baton-side state. Because upstream `HttpTransport` defaults to `read` and `ToolsHandler::list_tools()` does not call per-tool permission callbacks, Baton also hooks `mcp_adapter_tools_list` (`Baton_Mcp_Integration::filter_tools_list()`) to strip `baton_run_workflow_*` entries whenever `! current_user_can( 'manage_options' )`.
- **Editor feedback.** `Baton_Admin` passes `mcpAdapterActive` and `mcpToolPrefix` in `window.BatonEditor`; `Shell.js` notes in the MCP checkbox help text when the adapter plugin is inactive and displays the workflow's exact tool name (`baton_run_workflow_{id}`) when active and saved.
- **Tool contract.** Name: `baton_run_workflow_{post_id}` — MCP restricts tool names to `^[a-zA-Z0-9_-]{1,64}$` (no dots/slashes), so the *ability* name (`baton/workflow-{id}`, which contains a slash) cannot be the tool name; instead it is cross-referenced in the tool description (with the workflow title/excerpt summary). The composed name is plain ASCII prefix + integer ID (≤ 38 characters even for `PHP_INT_MAX`) so no runtime sanitization is needed. The tool carries the workflow ability's input schema (object, `additionalProperties: true` + the empty `properties` object the adapter projects), `manage_options` as its tool permission callback (mirroring the ability permission callback; the adapter separately applies its own transport-level permission), and non-mutating annotations (`readOnlyHint`/`destructiveHint`/`idempotentHint` all false).
- **Run semantics.** The tool handler (`Baton_Mcp_Integration::run_workflow_tool_call()`) is Baton's own code — invoked by the adapter — so the MCP channel logs through the *explicit* path like the CLI channel: every invocation appends a saved-values log row via `Baton_External_Execution::log_mcp_run()` (trigger `mcp`, label **"MCP run"**). It reuses `Baton_Workflow_Abilities::run_workflow()` (the shared input-override → runner → last-step-output helper extracted from the ability execute callback) so the tool returns the same contract as the core REST run route: raw last-step output on success, `WP_Error( 'baton_workflow_failed', … )` on failure (the adapter turns WP_Error into an `isError` tool result). The handler re-checks `is_workflow_exposed()` defensively and answers `WP_Error( 'baton_workflow_not_exposed', … )` for anything unexposed.
- **No meta-tool double exposure.** The workflow ability's `meta.mcp.public` stays unset: the workflow is not fed into the adapter's `discover-abilities`/`execute-ability` meta-tools; the dedicated tool *is* the MCP surface. This maps exactly one opt-in surface to one adapter mechanism.
- **Testing/analysis.** The adapter cannot easily be installed into the wp-env test stack, so tests use a shim: `tests/mcp-adapter-stub.php` (bail-guard on `WP_MCP_VERSION`, the constant the canonical adapter defines — the same constant-not-`class_exists` pattern as `tests/php/wp-cli-stub.php`; records `fromArray` configs; mirrors `execute()`/`check_permission()` semantics). It lives **outside `tests/php/`** because PHPUnit's suite directory (suffix `".php"`) executes every file there during discovery and PHP pre-binds unconditional namespaced class declarations past an early `return` — under `tests/php/` the shim would flip Baton's class-existence gate (and attach the config filter) before any test runs; in `tests/` it is only loaded by `Test_Mcp_Integration::ensure_adapter_stub()` via `require_once`. See `tests/php/Test_Mcp_Integration.php` — the adapter-absent no-op test must stay the file's first declared test (the shim, once loaded, classes persist in the process). For static analysis, `phpstan-stubs/mcp-adapter-stubs.php` is added to phpstan's `bootstrapFiles` (only `McpTool::fromArray()` and the `WP\MCP\Core\McpAdapter` class name; signatures mirror MCP Adapter 0.7.x).

### WP 7.1 delta check on the abilities REST surface (no Baton change needed)

Re-verified the B2 core-REST contract against WP 7.1 (WordPress/WordPress ref `7.1`) by diffing the abilities REST surface against the 6.9 baseline, per element:

- **Route registration — no delta.** `register_routes()` is byte-identical (same namespace, `(?P<name>[a-zA-Z0-9\-\/]+?)/run` pattern, `ALLMETHODS`, callback/permission wiring). `rest_api_init` in 7.1 only adds unrelated controllers (Icons / Icon Collections / View Config) beside the same abilities controllers.
- **Permission enforcement — no functional delta.** Same order and codes: 404 `rest_ability_not_found` (missing ability or falsy `show_in_rest`), 405 method mismatch, 400 `ability_invalid_input`, then the ability permission callback → `rest_ability_cannot_execute` at `rest_authorization_required_code()` (401 anonymous / 403 logged in). 7.1 routes normalize/validate errors through a new `ensure_error_status()` (identical 400s for Baton: our errors carry no status data, and execution errors still map missing status data → 500 via `rest_convert_error_to_response`). Its `wp_has_ability()` pre-check is not 7.x-only — the function exists in 6.9 too.
- **Input validation — one additive delta, a verified no-op for Baton.** 7.1 registers a `sanitize_callback` on the `input` arg (`sanitize_input_for_ability()` → `coerce_input_to_schema()`) which runs during the dispatch sanitize phase, before the permission callback, and coerces already-validating input to the ability input schema via `rest_sanitize_value_from_schema()`. With Baton's `baton/workflow-{id}` input schema (`{type: 'object', additionalProperties: true}`, no declared properties) the sanitizer returns the input unchanged; invalid input skips coercion and is rejected 400 exactly as in 6.9. New `WP_Ability` layers (`wp_ability_invoked` action, `wp_pre_execute_ability` short-circuit, `wp_ability_normalize_input` / `wp_ability_validate_input` / `wp_ability_permission_result` / `wp_ability_execute_result` filters) and the 7.1 `Throwable`→`ability_callback_exception` wrapper in `invoke_callback()` are pass-through/defensive and a no-op unless a plugin registers them (Baton doesn't).
- **Response shape — no delta.** `execute_ability()` still returns `rest_ensure_response()` of the raw execute value (Baton: last-step output). The abilities list still filters `show_in_rest` under `read` permission and 404s unexposed single items; 7.1 adds `namespace`/`meta` collection params, the `rest_abilities_collection_params` filter, `wp_prepare_json_schema_for_client()`, and a `public` key in listed meta — all additive.

7.1 also adds ability meta `public` (default false) as a seed for per-channel flags like `show_in_rest`. Baton deliberately doesn't use it: workflow abilities always pass an explicit `show_in_rest` bool (explicit value wins in both versions), and `public = true` would seed defaults for future channel flags (MCP/CLI), contradicting per-surface opt-in. Nothing Baton ships calls a 7.x-only API; the 6.9 floor stands and all tests still pass against 6.9.

### Execution flow

```mermaid
flowchart TD
  Admin[Tools → Baton] --> Editor[React editor saves meta]
  Editor & RunPanel[admin-run.js] --> REST["Baton_Rest_Controller<br/>POST /baton/v1/workflows<br/>POST /baton/v1/workflows/{id}/run"]
  REST --> SaveHelper[Baton_Admin::save_workflow_post]
  REST --> Runner[Baton_Workflow_Runner]
  SaveHelper --> Meta["_baton_workflow_definition"]
  Runner --> Map[Baton_Input_Mapper]
  Runner --> Ability[wp_get_ability → execute]
  Meta --> Reg[Baton_Workflow_Abilities]
  Reg --> Ability
```
Hooks: `baton_before_step`, `baton_after_step` (see `class-workflow-runner.php`).

### WP 6.9 ability-registration note (important)

`wp_register_ability()` **only works while `wp_abilities_api_init` is firing** — outside that action it is a `_doing_it_wrong` no-op (verified in WP 6.9 core: `doing_action( 'wp_abilities_api_init' )` gate). Consequences:

- `Baton_Workflow_Abilities::register_workflow_ability()` (called at save time from `persist_workflow()` and the `save_post` hook) is intentionally **deferred-ish**: under 6.9 the new `baton/workflow-{id}` ability only appears after the **next request's** registry init, not immediately after save.
- Tests touching workflow saves must expect these notices via `$this->setExpectedIncorrectUsage( 'wp_register_ability' )` / `'WP_Abilities_Registry::unregister'` — see `tests/php/Test_Rest_Save_Workflow.php` (the REST tests follow the same pattern).
- Do not "fix" this by calling `wp_register_ability` directly against the registry mid-request; the gate is core policy.

### Admin UI

- **List** (`includes/admin/class-workflow-list-table.php`): hero banner (`assets/images/baton-banner.png`), search, `WP_List_Table` (DataViews deferred until core default).
- **Edit** (`includes/admin/class-admin.php`): title/excerpt form (`#baton-form`) + hidden fields `workflow_definition` and `baton_editor_layout` synced from React; abilities/definition/layout bootstrapped as JSON in script tags plus a `window.BatonEditor` config (REST save URL, wp_rest nonce, post ID, strings).
- **Run** (`assets/admin-run.js`): POSTs to `Baton_Rest_Controller::run_url()`, displays step-by-step report. Auto-runs when arriving with `?baton_run=palette` (the Command Palette flow): runs the saved definition with `trigger:"palette"` (payload carries only the trigger — the saved initial input applies, no client preflight alerts), then strips the flag from the URL so refreshes don't re-run.
- **Save paths**: the classic form POST (`handle_save_post`) and the REST endpoint (`Baton_Rest_Controller::handle_save`) both funnel into `Baton_Admin::save_workflow_post()` → `persist_workflow()`, which writes definition + pruned layout and re-registers the ability when published.
- **REST endpoints** (`includes/class-rest-controller.php`, namespace `baton/v1`): `POST /baton/v1/workflows` (save; JSON body, same fields as the form POST, returns `{post_id, edit_url, message}`), `GET /baton/v1/workflows` (Command Palette listing: published workflows as `{id, title}` pairs — no schemas/definitions disclosed), and `POST /baton/v1/workflows/{id}/run` (JSON body `{initial_input, trigger?}`; returns the full runner report `{success, steps, error}` — step failures stay HTTP 200 in-band, request-level failures use 400/403/404). An optional `trigger` tag on the run body records the run origin: `palette` logs a "Palette run" row via `Baton_External_Execution::log_palette_run()`, plain admin runs stay unlogged (same as before), any other value is ignored and cannot spoof channel rows. `check_permissions()` requires `manage_options`, plus a valid `X-WP-Nonce` (`wp_rest`) for cookie-authenticated requests, matching core's `rest_cookie_check_errors()` semantics.
- **REST save UX** (`src/editor/Shell.js`): modal Done/Close buttons become **Save** when the modal is dirty; a modal save persists the *whole* workflow over `POST /baton/v1/workflows` (JSON body + `X-WP-Nonce`, no page reload), closes the modal only on success, and reports via a `@wordpress/components` `Snackbar`. The DOM submit fallback stays wired for non-JS.
- **Saved-values viewer** (`includes/admin/class-run-viewer.php`): server-rendered below the run panel on the edit screen; `Baton_Run_Viewer::maybe_handle_action()` handles `baton_delete_value` / `baton_delete_run` GET row actions (core list-table convention) with per-target nonces and `manage_options` on `admin_init`; deletes are workflow-scoped (`delete_run_for_workflow`). Values are JSON-decoded by storage and escaped/truncated at render.
- **Migration notice** (`includes/admin/class-migration-notice.php`): `Baton_Migration_Notice` — when `Baton_Saved_Values::table_exists()` is false (e.g. after a database restore), admins get a dismissible `admin_notices` warning on every admin page with a one-click "Run database migration" button; it rides the `baton_run_migration` GET row action (wp_verify_nonce + `manage_options` on `admin_init`) that runs `Baton_Saved_Values::install()` (dbDelta) and redirects back with a success notice. Separately, the four utility abilities append `$wpdb->last_error` as `Storage error: …` context (`Baton_Utility_Abilities::storage_error_suffix()`) on write/read failures so pre-migration runs stay diagnosable; error codes, report keys, and schemas are unchanged.
- **Context-field hiding**: runner-filled `run_id`/`workflow_id`/`step_id` properties stay in the registered schemas (runner injection depends on them) but `Baton_Schema_Paths::is_context_property()` strips them from mappable paths, and `Baton_Ability_Catalog::format_ability()` hides them from `input_fields`, `input_targets`, `example_input`, and input summaries — so all step input UIs stay user-only.

### Editor views (Phase 0–3)

The editor ships two synced views behind a `ToggleGroupControl`; the chosen view persists per browser via localStorage over the `baton_editor_mode` filter default (node):

- **Node canvas** (`src/editor/NodeView.js`): `@xyflow/react`; ability nodes with I/O chips + loop panel, a data-filter connector node, and an `inputNode` for `initial_input`. Run reports from the run panel badge each step node (success / warnings / failure): `admin-run.js` re-dispatches results as a window `baton:run-report` event, the shell holds the report so badges survive view toggles, and any step edit clears them (the endpoint runs the saved definition). Drag from the library or drop onto an edge to insert between steps; Remove re-links neighbors; linearity enforced by `isValidConnection` (single chain — DAG is a future, separate design).
- **Stack view** (`src/editor/App.js`): vertical step cards with data-filter slots; permanent, first-class fallback. Mirrors the canvas' workflow-level input affordances: an input anchor card with an "Edit initial input" button (shared `InitialInputPanel` modal) and the initial → step 1 data-filter slot ahead of the first step.
- **Shell** (`src/editor/Shell.js`): owns saving, modal routing, snackbar, the view toggle, and the hidden-field contract (`BatonEditorSync` serializes definition/layout into the DOM fields from whichever view is active). View choice is persisted to `localStorage` (`batonEditorView`) on toggle and read back on load (falls back to the filter default when unset or storage is unavailable).
- **Layout**: node positions persist in `_baton_editor_layout`, pruned to definition ids; the hidden field is seeded server-side from stored layout so stack-view saves keep positions.

## Project layout

```
baton.php                 # Bootstrap, constants, requires
includes/
  class-plugin.php        # Singleton, abilities gate, activation
  class-workflow-cpt.php  # CPT + meta get/save/sanitize (definition + layout)
  class-workflow-runner.php
  class-workflow-abilities.php
  class-external-execution.php  # external (REST) run context + run logging
  class-saved-values.php  # Custom-table storage for save/state/log rows
  class-utility-abilities.php  # baton-utility category + shared schema helpers
  class-save-output-ability.php  # baton/save-output "Save output"
  class-save-state-ability.php   # baton/save-state "Keep latest"
  class-load-output-ability.php  # baton/load-output "Load saved value"
  class-log-ability.php          # baton/log "Log entry"
  class-input-mapper.php  # Dot paths, scalar vs object input
  class-schema-paths.php  # I/O summaries, path catalogs for UI
  class-ability-catalog.php
  class-rest-controller.php  # POST save, POST run, GET viewer, GET list (palette)
  class-cli.php  # wp baton CLI commands (list/info/run)
  class-mcp-integration.php  # MCP surface: tools through the WordPress MCP Adapter
  admin/
    class-admin.php       # Menu, edit/list, enqueue, save (form POST + shared helper), run panel
    class-run-viewer.php  # Saved values & logs viewer + delete actions
    class-migration-notice.php  # Missing-table notice + one-click dbDelta migration
    class-workflow-list-table.php
phpstan-stubs/
  wp-cli-stubs.php        # PHPStan bootstrap stubs for the WP-CLI surface
  mcp-adapter-stubs.php   # PHPStan bootstrap stubs for the MCP Adapter surface
src/
  index.js
  editor/Shell.js         # Editor shell: saving, modals, view toggle, exposure surfaces
  editor/NodeView.js      # Node canvas (@xyflow/react)
  editor/components.js    # Shared modals (data filter, I/O detail, loop)
  editor/App.js           # Stack view UI
  editor/utils.js         # Steps, mappings, grouping helpers
build/                    # Compiled editor (run npm run build after src changes)
assets/
  baton-editor.css        # Editor + snackbar styles (lint: npm run lint:css)
  admin.css               # List/run/viewer styles
  admin-run.js
  baton-palette.js        # Admin Command Palette bridge (runs workflows)
  images/baton-banner.png
tests/
  bootstrap.php           # wp-env phpunit bootstrap
  mcp-adapter-stub.php    # MCP Adapter test shim (adapter classes not installable in wp-env; outside tests/php — see AGENTS)
  php/                    # Test_* classes (incl. Test_Saved_Values, Test_Run_Viewer)
  php/wp-cli-stub.php     # WP-CLI test shim
  php/fixtures/           # Registered test abilities for integration tests
```

## Development commands

```bash
cd wp-content/plugins/baton   # or clone path
npm install
npm run build                  # after any src/ change
npm start                      # watch mode while editing UI
npm run lint:js
npm run lint:css               # stylelint via wp-scripts lint-style
composer install
npm run check                  # static only (matches php-lint + js CI jobs)
npx wp-env start               # Docker required
npm run test:php               # wp-env phpunit
```

### Node/npm environment (local/CI parity)

CI runs on **Node 24** with its bundled npm; the same spec lives in `.nvmrc` and `package.json` → `engines` for local use (`nvm use` and fnm/mise honor `.nvmrc`; npm warns on unsupported versions rather than failing). Node 24 is the authoritative environment — it validates PRs and builds releases — so future bumps change `.nvmrc` (the single source CI reads) and `engines` together.

**Lockfile rule (hard-learned):** never trust a lockfile generated or validated with an npm version different from CI's. A local `npm install` can write a lock CI's `npm ci` rejects, and a local `npm ci --dry-run` under that npm can still pass on it. For any dependency or lock change, regenerate **and validate** inside the CI-matching environment:

```bash
docker run --rm -v "$PWD":/app -w /app node:24 sh -c "npm install --package-lock-only --no-audit && npm ci --dry-run >/dev/null 2>&1 && echo DOCKER-CI-OK"
```

`DOCKER-CI-OK` is the only trustworthy pre-push lockfile check.

PHP: no separate build step. Use strict types (`declare(strict_types=1);`) and match existing `Baton_*` class style.

## Conventions for agents

1. **Minimize scope** — Baton is a thin orchestration layer; avoid reimplementing ability logic that belongs in other plugins.
2. **Abilities API first** — Gate features on `function_exists( 'wp_get_abilities' )`; do not assume abilities from specific plugins except in docs/examples.
3. **Editor changes** — Always run `npm run build` and commit updated `build/` if the repo ships prebuilt assets.
4. **Select controls** — Use native `<select>` + `<optgroup>` for grouped ability lists; use `SelectControl` only for flat option lists (e.g. mapping source/target).
5. **Secrets** — Never commit API keys; workflow definitions may contain site-specific static input.
6. **Tests** — `composer test` via wp-env (`npm run test:php`); manual smoke: save workflow, run from edit screen, nest `baton/workflow-{id}` in another workflow. Test DDL on `baton_saved_values` must go through the shared `Baton_Test_Table_State_Trait::drop_baton_table()` (the PHPUnit harness rewrites `DROP TABLE` to `DROP TEMPORARY TABLE`, which cannot remove the real table wp-env's tests-environment plugin activation creates).
7. **WP 6.9 registration gate** — Save-time ability registration is a `_doing_it_wrong` no-op outside `wp_abilities_api_init` (see the note above); when writing tests around workflow saves, expect those notices and don't assert the ability exists immediately after save.
8. **CSS** — `npm run lint:css` uses `wp-scripts lint-style`; stylelint fixes are safe (`lint-style --fix`). Dead selectors: verify against `src/`, `includes/`, `admin-run.js`, *and* `build/index.js` before removing (modifiers can be built dynamically).
9. **Runner-filled context fields** — utility abilities mark `run_id`/`workflow_id`/`step_id` input properties with `'x-baton' => 'context'`; the runner injects them when the schema declares them, and `Baton_Schema_Paths::is_context_property()` hides them from mappable paths and editor input UIs. Never ask users to set these fields, and never remove them from the schemas.

## Known gaps / roadmap

- **Canvas overhaul** (planned next phase — see [docs/canvas-overhaul-plan.md](docs/canvas-overhaul-plan.md)): persisted chain reordering from node drags and other advanced drag-and-drop workflow building, plus mapping auto-suggest from schema paths.
- **CLI & MCP external surfaces** — **Done (B2/B3/B4):** per-workflow opt-in REST + WP-CLI + MCP exposure (`_baton_external_surfaces` = `['rest']`, `['cli']`, and/or `['mcp']`). MCP is implemented through the canonical WordPress MCP Adapter plugin (default-server tool nomination via its documented config filter, `baton_run_workflow_{id}` tool names) and stays a silent no-op while the adapter is inactive.
- ActionScheduler integration for scheduling step/workflow execution.
- Retention controls for saved values (automatic pruning; log rows are the first justified candidate).
- Code snippet nodes for fully custom data processing.
- Replace list table with DataViews when appropriate in core.
- User-facing copy pass on mapper warning strings.

## Related docs

- [README.md](README.md) — install, usage, build instructions
- [CONTRIBUTING.md](CONTRIBUTING.md) — PR checks, `npm run check`, build/test commands
- [readme.txt](readme.txt) — WordPress.org plugin directory format
- [docs/wordpress-org-review.md](docs/wordpress-org-review.md) — directory guideline pre-flight
- [LICENSE](LICENSE) — GPL-2.0-or-later
