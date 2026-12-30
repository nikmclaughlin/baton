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
| Step execution | `Baton_Workflow_Runner` + `Baton_Workflow_Graph` — wave-ordered (breadth-first) Kahn topological execution via `WP_Ability::execute()`, implicit AND-join fan-in, cycle rejection, and single-sink vs. multi-sink (`{ [step_id]: output }`) output extraction |
| Data between steps | **Data filters** (`input_mappings`) on persisted DAG `edges` (`source` → `target`) plus **string templating** (`{{previous.<path>}}`, `{{initial.<path>}}`, `{{steps.<step_id>.<path>}}`, `\{{` escaping, non-Baton braces untouched) on author-written static `step.input` strings; dot-path extraction and interpolation via `Baton_Input_Mapper` supporting `initial`, `previous` (legacy), and any upstream `<step_id>` |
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
      "id": "s-abc12345",
      "ability": "plugin/ability-slug",
      "input": {},
      "use_previous_output": false,
      "input_mappings": [
        { "source": "s-parent01", "path": "0.plan_id", "target": "plan_id" }
      ]
    }
  ],
  "edges": [
    { "source": "input", "target": "s-abc12345" }
  ]
}
```

- **`id`**: stable sanitized step ID (generated on creation; legacy steps without an `id` get deterministic fallback IDs `step-{index}` in `Baton_Workflow_Graph`).
- **`edges`** (optional): persisted directed edges (`{ source, target }`) referencing `'input'` or step IDs. When `edges` is omitted on a stored legacy workflow, `Baton_Workflow_Graph::resolve_edges()` infers the linear chain (`input → step_0 → step_1 → …`); an explicit `[]` is preserved.
- **`input`**: static JSON merged into the step (edited per step in the editor).
- **`use_previous_output`**: legacy flag; runner still honors it when no mappings exist.
- **`input_mappings`**: maps from `initial`, `previous` (legacy linear compatibility), or any upstream `<step_id>` via dot paths into ability input fields. Scalar abilities use an empty `target` and path-only rows. On fan-in steps, mappings are ordered deterministically by parent topological position.
- **Topological order, cycles & multi-sink output**: `Baton_Workflow_Graph::analyze()` runs wave-ordered (breadth-first) Kahn's topological sort with definition index as tie-breaker within each wave, rejects cycles defensively in `Baton_Workflow_Runner::run()`, records `step_id` on every step report entry, and classifies roots/disconnected/sinks (surfacing non-blocking `warnings` on save when multiple root or disconnected steps exist). `Baton_Workflow_Abilities::run_workflow()` returns the sole sink's output directly for 1-sink workflows, or `{ [step_id]: output }` (with matching object output schema from `get_output_schema()`) for multi-sink workflows.
- Sanitization: `Baton_Workflow_CPT::sanitize_definition()` + `Baton_Workflow_Graph::sanitize_edges()` + `Baton_Input_Mapper::sanitize_mappings()`.

### External REST execution (B2)

`Baton_Workflow_Abilities::register_workflow_ability()` sets the ability's `show_in_rest` meta true only when the workflow's surface map (`_baton_external_surfaces`) contains `rest` — i.e. the editor's "Expose externally (REST)" checkbox. Exposed abilities are served and executable through core's `wp-abilities/v1` REST routes (visible in the abilities list to users who can `read`; execution still requires the ability permission callback → `manage_options`, e.g. application-password machine callers). External callers POST `{ "input": {…} }` to `/wp-json/wp-abilities/v1/abilities/baton/workflow-{id}/run`; the success body is the raw last-step output. Baton never touches the core controller: `Baton_External_Execution` wraps core's run handler via a late `rest_dispatch_request` filter (`try`/`finally`), marking the `WP_REST_Request` object's attributes (`REQUEST_ATTRIBUTE`) and tracking active requests via `WeakReference` (plus a `shutdown` reset) to (a) distinguish external runs from the `baton/v1` admin-run endpoint and nested execution without leaking stale markers on escaped exceptions and (b) append a `kind = log` row (label "External run", value: trigger/input/success/error) via `Baton_Saved_Values`.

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
- **Tool contract.** Name: `baton_run_workflow_{post_id}` — MCP restricts tool names to `^[a-zA-Z0-9_-]{1,64}$` (no dots/slashes), so the *ability* name (`baton/workflow-{id}`, which contains a slash) cannot be the tool name; instead it is cross-referenced in the tool description (with the workflow title/excerpt summary). The composed name is plain ASCII prefix + integer ID (≤ 38 characters even for `PHP_INT_MAX`) so no runtime sanitization is needed. The tool carries the workflow ability's input schema (object, `additionalProperties: true` + the empty `properties` object the adapter projects), `manage_options` as its tool permission callback (mirroring the ability permission callback; the adapter separately applies its own transport-level permission), and fail-safe annotations (`readOnlyHint`/`idempotentHint` false, `destructiveHint` true until step-level derivation lands).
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

### WP 7.2 delta check (required_capabilities, prepare_input, JSON shape)

WP 7.2 ships three Abilities API changes (dev note: "Abilities API updates in WordPress 7.2"; tickets #66325/#66383/#66267), plus three new built-in abilities (`core/content-query`, `core/users-query`, `core/settings-get`) and a controller split (`class-wp-rest-abilities-controller.php` → `class-wp-rest-abilities-v1-{list,run}-controller.php` — Baton references route strings, not controller classes, so the split is invisible). Per-element verification against WordPress/WordPress ref `7.2`:

- **Route registration — no delta.** Same `wp-abilities/v1` namespace and `(?P<name>[a-zA-Z0-9\-\/]+?)/run` pattern; `data_processing => false` keeps `_fields`/`_embed` out of the raw result.
- **Permission enforcement — same order and codes.** 404 `rest_ability_not_found` (missing ability or falsy `show_in_rest`) → 405 method/annotation mismatch → 400 invalid input (now via `WP_Ability::prepare_input()` inside the dispatch window; same 400 semantics) → permission callback → 401/403. `Baton_External_Execution`'s late `rest_dispatch_request` wrapper still runs after permission checks and wraps only core's run handler in `try`/`finally`, so external-run logging is unaffected. 7.2's declared-capabilities check runs inside `WP_Ability::check_permissions()` before the callback — additive for Baton (see below).
- **Input preparation — `WP_Ability::prepare_input()` now sanitizes for every caller.** 6.9/7.1 only validated input on direct PHP calls; 7.2 runs `normalize_input()` → `validate_input()` → `sanitize_input()` (value-preserving `rest_sanitize_value_from_schema()`, re-validate when sanitization changed anything) inside `execute()`. Baton is a pure beneficiary — the runner only ever calls `execute()` (never `check_permissions()` directly, which would now need `prepare_input()` first): step inputs get coerced to schema types on 7.2 (string `'41'` → `41`), the runner's `new stdClass()` empty-object input sanitizes to an array (utility `input_data()` already accepts both), and Baton's own schemas are safe — `mixed_property` multi-type fields are value-preserving (multi-type sanitization picks the type the value already matches), `workflow_id` is declared `integer` (never `number`, so the 10→10.0 float trap doesn't apply), and no Baton schema uses `uniqueItems` (so no new sanitize-failure mode in Baton's own abilities). Cross-version behavior delta: a step whose mapped value was type-mismatched fails validation on 6.9 but coerces and succeeds on 7.2.
- **JSON shape — core now preserves empty objects.** The 7.2 run route applies `wp_prepare_json_value_for_client()` to the ability result before `rest_ensure_response()`, so rest-exposed workflows return `{}` (not `[]`) when the output schema declares an object — Baton's B2 surface gets this from core. Discovery payloads additionally include `required_capabilities` and accept `?has_required_capabilities=true` (additive; Baton's admin catalog calls `wp_get_abilities()` with no args → unchanged). `wp_prepare_json_schema_for_client()` (applied to discovery schemas since 7.1) strips non-allowlisted keywords — including `x-baton` — from REST discovery payloads; harmless, Baton's editor catalog reads the raw PHP schemas server-side.
- **Baton adoptions (both 7.2-gated on `Baton_Utility_Abilities::supports_required_capabilities()` = `method_exists( 'WP_Ability', 'get_required_capabilities' )`):**
  1. All five ability registrations (workflow abilities + four utilities) declare `required_capabilities => manage_options` on 7.2+, so `has_required_capabilities` discovery lists/hides them accurately without running callbacks. The `permission_callback` stays on every registration — the 6.9 floor requires it, it remains the enforced check on all versions, and on 6.9–7.1 an unknown registration arg is a `_doing_it_wrong` notice per property in `WP_Ability::__construct()`.
  2. `Baton_Mcp_Integration::run_workflow_tool_call()` prepares its successful result with `wp_prepare_json_value_for_client()` against `Baton_Workflow_Abilities::get_output_schema( $post_id )` (new public accessor over the existing private `infer_output_schema()`). The MCP tool handler is Baton's one serialization boundary for ability output — the adapter JSON-encodes whatever the handler returns, the "custom transport" case the dev note calls out.
- **Deliberate no-changes:** the runner report (`baton/v1` run endpoint, CLI `run`) keeps raw step outputs — the report is Baton's own artifact, and preparation is serialization-boundary-only (in-process values must stay raw: prepared stdClass would break nested-workflow merges and `Baton_Input_Mapper` paths). `baton_workflow` does not opt into `show_in_abilities` (`core/content-query` would expose nothing useful — the definition lives in meta). Baton registers no settings. The 6.9 floor stands; CI runs `phpunit` in a matrix across WordPress `6.9` and `7.2` (via `WP_ENV_CORE`), so the 7.2-only test assertions skip on the 6.9 leg and execute on 7.2.
- **7.3 watch:** the WordPress for the Agentic Web plan proposes native MCP support in 7.3 (merged into core or bundled as an adapter). When that lands, revisit the B4 gate (`class_exists( 'WP\MCP\Core\McpAdapter' )`) — the canonical adapter's namespace may survive the merge, but that must be verified against what actually ships.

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
- **Edit** (`includes/admin/class-admin.php`): full-viewport WordPress-native Studio workspace (`#baton-editor-root`) pinned below `#wpadminbar`; abilities/definition/layout/surfaces bootstrapped as JSON in script tags plus `window.BatonEditor` config (REST save/run/viewer URLs, wp_rest nonce, post ID, title/excerpt, ability slug, MCP adapter status & detected default endpoint URL, strings).
- **Run & Saved Values** (`src/editor/ConsoleDrawer.js`, `src/editor/modules/saved-values-tab.js`): collapsed-by-default bottom Dev Console drawer (`Ctrl+`` or click header). Built-in **Run** tab POSTs to `Baton_Rest_Controller::run_url()` (supports per-run test input override, pinned header with **Copy full trace** / **Clear**, per-step **Copy step** + per-I/O **Copy** buttons, focusable JSON blocks with scoped `Cmd/Ctrl+A`, resolved input + output trace, and auto-runs `?baton_run=palette` with `trigger:"palette"` before stripping the query flag). Registered **Saved Values & Logs** tab fetches `GET /baton/v1/workflows/{id}/viewer` and refreshes after runs.
- **Save paths**: the classic form POST (`handle_save_post`) and the REST endpoint (`Baton_Rest_Controller::handle_save`) both funnel into `Baton_Admin::save_workflow_post()` → `persist_workflow()`, which writes definition + pruned layout + external surfaces and re-registers the ability when published.
- **REST endpoints** (`includes/class-rest-controller.php`, namespace `baton/v1`): `POST /baton/v1/workflows` (save; JSON body, returns `{post_id, edit_url, run_url, viewer_url, delete_url, ability_slug, message}`), `GET /baton/v1/workflows` (Command Palette listing: published workflows as `{id, title}` pairs — no schemas/definitions disclosed), `GET /baton/v1/workflows/{id}/viewer` (server-escaped saved-values HTML partial), and `POST /baton/v1/workflows/{id}/run` (JSON body `{initial_input, trigger?}`; returns the full runner report `{success, steps, error}` — step failures stay HTTP 200 in-band, request-level failures use 400/403/404). An optional `trigger` tag on the run body records the run origin: `palette` logs a "Palette run" row via `Baton_External_Execution::log_palette_run()`, plain admin runs stay unlogged (same as before), any other value is ignored and cannot spoof channel rows. `check_permissions()` requires `manage_options`, plus a valid `X-WP-Nonce` (`wp_rest`) for cookie-authenticated requests, matching core's `rest_cookie_check_errors()` semantics. A separate `POST /baton/v1/telemetry/editor-mode` (`manage_options`; body `mode`: `node|canvas|stack`, normalized `node` → `canvas`) records editor view-mode switches for telemetry.
- **REST save UX** (`src/editor/Shell.js`): top-bar **Save** (`⌘S`) and **Save & Run** persist the whole workflow over `POST /baton/v1/workflows` (JSON body + `X-WP-Nonce`, no page reload) and report via a `@wordpress/components` `Snackbar`. Modal Done/Close buttons also save over REST when dirty.
- **Saved-values viewer** (`includes/admin/class-run-viewer.php`): collapsible `<details class="baton-run">` run cards (collapsed by default with run ID, row count, timestamp, and Expand/Collapse all in the Console tab); `Baton_Run_Viewer::maybe_handle_action()` handles `baton_delete_value` / `baton_delete_run` GET row actions with per-target nonces and `manage_options` on `admin_init`; deletes are workflow-scoped (`delete_run_for_workflow`). Values are JSON-decoded by storage and escaped/truncated at render.
- **Migration notice** (`includes/admin/class-migration-notice.php`): `Baton_Migration_Notice` — when `Baton_Saved_Values::table_exists()` is false (e.g. after a database restore), admins get a dismissible `admin_notices` warning on every admin page with a one-click "Run database migration" button; it rides the `baton_run_migration` GET row action (wp_verify_nonce + `manage_options` on `admin_init`) that runs `Baton_Saved_Values::install()` (dbDelta) and redirects back with a success notice. Separately, the four utility abilities append `$wpdb->last_error` as `Storage error: …` context (`Baton_Utility_Abilities::storage_error_suffix()`) on write/read failures so pre-migration runs stay diagnosable; error codes, report keys, and schemas are unchanged.
- **Context-field hiding**: runner-filled `run_id`/`workflow_id`/`step_id` properties stay in the registered schemas (runner injection depends on them) but `Baton_Schema_Paths::is_context_property()` strips them from mappable paths, and `Baton_Ability_Catalog::format_ability()` hides them from `input_fields`, `input_targets`, `example_input`, and input summaries — so all step input UIs stay user-only.

### Telemetry (anonymous usage snapshots)

`Baton_Telemetry` (`includes/class-telemetry.php`) sends anonymous, zero-PII usage snapshots (schema_version 1) to a Convex-hosted HTTP ingest endpoint. The **ingest backend lives in a separate repo (`baton-telemetry`, a standalone Convex project)** — the plugin only POSTs via non-blocking `wp_remote_post` on `shutdown` and has **no Convex npm dependency**. Constants: `DEFAULT_ENABLED` (currently `true` for Private Alpha; **must be flipped to `false` before Open Beta or WordPress.org submission**), `ENDPOINT` (the deployed Convex prod URL; an empty value keeps telemetry fully inert — the PHPUnit bootstrap defines `BATON_TELEMETRY_ENDPOINT` as `''` so tests/CI never send real pings), consent/milestones/counters options, a 24h throttle transient (`baton_telemetry_last_ping`), and the weekly WP-Cron `baton_telemetry_heartbeat`.

- **Consent model.** 3-state option `baton_telemetry_consent` (`opted_in` / `opted_out` / `unset`); `unset` falls back to `DEFAULT_ENABLED` (filterable via `baton_telemetry_default_enabled`, the test seam).
- **Kill-switch order in `is_enabled()`.** `BATON_DISABLE_TELEMETRY` constant → `baton_telemetry_disabled` filter → empty endpoint → consent state; first match wins.
- **Inert-while-disabled guarantee.** While `! is_enabled()`: no outbound requests, no site-ID generation, and no counter/milestone/transient writes — deactivate/uninstall cleanup is the only side effect that always runs.
- **Triggers.** One-time milestones (`activated`, `opted_in`, `first_workflow_saved`, `first_run_completed`, `first_external_exposed`, `first_external_run`, `editor_mode_switched`), a 24h-throttled activity heartbeat (on save/run), and the weekly WP-Cron hook. **At most ONE payload per request** (a milestone beats a heartbeat), flushed on `shutdown` via non-blocking `wp_remote_post`; network failures are silently ignored. Run channels count exactly `admin, palette, rest, cli, mcp` (`log_palette_run()` does not call telemetry, to avoid double counting).
- **Hard privacy invariants (never change without updating the backend allow-list, `readme.txt` External Services, and the privacy tests together).** No site URLs, admin emails, workflow titles, definitions, or step inputs/outputs — ever; wp/php versions are major.minor only; ability namespaces are the prefix before `/` only, sorted, deduped, capped at 50; no error text — `event_meta.status` is `success`/`error` only; editor views are reported as `canvas`/`stack` even though the code vocabulary is `node`/`stack`. The environment field reports `playground`/`local`/`staging`/`production` classifications, never the host.
- **Consent UI.** `Baton_Telemetry_Notice` (`includes/admin/class-telemetry-notice.php`): Alpha consent card ("Alpha telemetry is active.", Got it / Turn off) or Beta opt-in card ("Help improve Baton?", Allow / No thanks) plus a persistent Anonymous On/Off footer toggle — **strictly on the Tools → Baton list screen** (never the full-screen Studio editor, never site-wide `admin_notices`); actions ride `baton_telemetry_action=opt_in|opt_out` with a `baton_telemetry_consent` nonce via `baton_list_page_notices` / `baton_list_page_footer`.
- **Testing seams.** `pre_http_request` filter captures outbound payloads (tests call `flush()` directly), `Baton_Telemetry::reset_for_tests()` drops the in-memory queue, `baton_telemetry_endpoint` filter / `BATON_TELEMETRY_ENDPOINT` constant supply the URL, `baton_telemetry_default_enabled` filter flips the unset-consent default. See `tests/php/Test_Telemetry.php` + `Test_Telemetry_Uninstall.php` (uninstall deletes the four telemetry options, the transient, and `wp_clear_scheduled_hook( 'baton_telemetry_heartbeat' )`).
- **Editor-mode route.** `POST /baton/v1/telemetry/editor-mode` (`includes/class-rest-controller.php`): `manage_options` via the shared `check_permissions()`; body `mode` accepts `node | canvas | stack` (enum validated) and `Baton_Telemetry::on_editor_mode()` normalizes `node` → `canvas`, stores the last-known mode in `OPTION_COUNTERS`, and fires the `editor_mode_switched` milestone on an actual change (default `canvas`).

### Editor Studio & views

The Edit Workflow screen is a full-viewport Gutenberg-style Studio workspace (`docs/design-principles.md`) with two synced views (`Canvas | Stack` in the `⋮` Options menu, persisted per browser via `localStorage` over the `baton_editor_mode` filter default `node`, and overridable via `?view=stack` / `?view=node`):

- **Node canvas** (`src/editor/NodeView.js` + `src/editor/canvas-engine.js` + `src/editor/graph.js`): freeform 2D canvas built on `@ui-sdk/core` (`createViewport`, `createMove`, `createConnect`, `createLasso`, `bindDrag`, `bindDragPreview`, `createUndoStack`, `announce`) inside `@wordpress/element` (React 18 / WP 6.9 compatible). Compact scannable ability cards, persisted port-to-port DAG wiring (fan-out, fan-in, client-side cycle blocking with `announce()` feedback), marquee lasso selection, snap guides, auto-arrange, collapsible category-accordion Ability Inserter, edge-scoped Data Filters (clicking `(A → B)` edits only `source === A` mappings without clobbering fan-in siblings, with non-blocking target-collision warnings), and live run status badges matched by `step_id`.
- **Stack view** (`src/editor/App.js`): vertical step cards with data-filter slots; renders branched DAGs in wave-ordered topological execution order with clickable `From:` upstream connection chips (opening the edge-scoped Data Filter modal with inline source/target step names, ability slugs, and schemas) while preserving linear editing; permanent, first-class accessible fallback.
- **Studio Shell & Inspector** (`src/editor/Shell.js`, `src/editor/Inspector.js`, `src/editor/ConsoleDrawer.js`, `src/editor/extensions.js`, `src/editor/channels.js`): single sticky top bar, collapsible contextual right Inspector (`Workflow` tab + `Input` / `Step N` / `Data filter` selection tab with modal expand escape hatches), collapsed-by-default bottom Dev Console drawer (`Run` + registered `Saved Values & Logs` tab), and WordPress `SlotFill` + `window.BatonStudio` registries (`WorkflowInspector`, `StepInspector`, `Channels`, `ConsoleTabs`, `HeaderActions`) for Free/Pro modularity.
- **Schema-driven step input forms, string templating & wire-aware validation** (`src/editor/SchemaInputForm.js`, `src/editor/FieldPathPicker.js`, `src/editor/schema-form-utils.js`): renders WP-native `@wordpress/components` controls directly from each ability's `input_schema` (with Form | Raw JSON lossless toggle, progressive disclosure for optional fields with `ComboboxControl` for `> 6` optional properties, expand-on-focus `FormTokenField` suggestions for `enum[]`, inline JSON fallbacks for complex sub-properties, schema descriptions/range hints directly under field labels, and `x-baton: context` exclusion) in both the Step Inspector and shared `IoDetailPanel` modal. Every freeform string control (`type: "string"`, excluding `enum`, `const`, and `x-baton: context`) exposes `FieldPathPicker` (`mode="insert"`, `{}` **Insert field**) with collapsible multi-step ancestor sections and nested object/array trees; the same `FieldPathPicker` (`mode="select"`) powers Data Filter Source/Target pickers and the Loop "Iterate over" selector. `validateStepInputs()` evaluates top-level and nested required fields against `step.input` (treating valid template tokens as populated) + incoming Data Filter wires (showing `"Mapped from Step N"` / `"Mapped from Input"` pills, `"Templated"` badges, `"Overridden by filter ?"` indicators when a Data Filter overrides a non-empty static/templated value, and pre-run warning badges on Node canvas cards and Stack view cards when missing), and flags empty `format`-constrained strings or `minItems` arrays. `Baton_Ability_Catalog::generate_example_input()` recurses only into `required` nested objects (leaving optional-only query abilities cleanly empty), and `Baton_Workflow_Runner::execute_ability()` coerces mapped ints/floats/bools/arrays/objects to strings right before `WP_Ability::execute()` (post-loop) when a target schema explicitly expects `type: string`.
- **Layout**: node positions persist in `_baton_editor_layout`, pruned to definition ids.

## Project layout

```
baton.php                 # Bootstrap, constants, requires
includes/
  class-plugin.php        # Singleton, abilities gate, activation
  class-workflow-cpt.php  # CPT + meta get/save/sanitize (definition + edges + layout)
  class-workflow-graph.php  # Step ID resolution, edge sanitization, wave-ordered Kahn topo sort, cycle/root/sink analysis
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
  class-telemetry.php   # Anonymous usage snapshots (no Convex dependency; ingest backend in the baton-telemetry repo)
  admin/
    class-admin.php       # Menu, edit/list, enqueue, save (form POST + shared helper), run panel
    class-run-viewer.php  # Saved values & logs viewer + delete actions
    class-migration-notice.php  # Missing-table notice + one-click dbDelta migration
    class-telemetry-notice.php  # Telemetry consent card + On/Off toggle (list screen only)
    class-workflow-list-table.php
phpstan-stubs/
  wp-cli-stubs.php        # PHPStan bootstrap stubs for the WP-CLI surface
  mcp-adapter-stubs.php   # PHPStan bootstrap stubs for the MCP Adapter surface
src/
  index.js
  editor/Shell.js         # Full-viewport Studio shell: header, saving, running, modals, shortcuts
  editor/NodeView.js      # Freeform 2D node canvas (@ui-sdk/core) + Ability Inserter
  editor/canvas-engine.js # @ui-sdk/core viewport/move/connect/lasso/snap/auto-arrange engine
  editor/Inspector.js     # Collapsible right Inspector (Workflow | Input / Step / Data filter)
  editor/FieldPathPicker.js    # Shared collapsible nested field tree picker (Insert & Select modes)
  editor/SchemaInputForm.js    # WP-native schema-driven static input form + Form/JSON toggle
  editor/schema-form-utils.js  # Pure JSON Schema introspection, path helpers & wire-aware validation
  editor/ConsoleDrawer.js # Collapsible bottom Dev Console drawer (Run tab + registered tabs)
  editor/extensions.js    # SlotFill seams & window.BatonStudio registries (Free/Pro ready)
  editor/channels.js      # Built-in REST / WP-CLI / MCP channel descriptors
  editor/icons.js         # Pure filled 24x24 WP-style SVG icons
  editor/modules/
    saved-values-tab.js   # Modular Saved Values & Logs console tab
  editor/components.js    # Shared modals & form controls (data filter, I/O detail, loop)
  editor/App.js           # Stack view UI (linear + wave-ordered DAG view with From: chips)
  editor/graph.js         # Pure DAG helpers (edge normalization, cycle checks, wave topo sort, edge-scoped mappings)
  editor/utils.js         # Steps, mappings, grouping helpers
  editor/style.css        # Studio & canvas styles (bundled to build/style-index.css)
build/                    # Compiled editor (run npm run build after src changes)
assets/
  tokens.css              # Semantic CSS custom properties (single source of truth; raw hex allowed only here)
  baton-editor.css        # Editor + snackbar styles (lint: npm run lint:css)
  admin.css               # List/run/viewer styles
  admin-run.js
  baton-palette.js        # Admin Command Palette bridge (runs workflows)
  images/baton-banner.png
tests/
  bootstrap.php           # wp-env phpunit bootstrap
  mcp-adapter-stub.php    # MCP Adapter test shim (adapter classes not installable in wp-env; outside tests/php — see AGENTS)
  php/                    # Test_* classes (incl. Test_Structural_Dag, Test_Ability_Catalog, Test_Saved_Values, Test_Run_Viewer)
  php/Test_Telemetry.php            # Telemetry consent/kill-switch/milestone/privacy tests
  php/Test_Telemetry_Uninstall.php  # Uninstall telemetry cleanup assertions
  php/wp-cli-stub.php     # WP-CLI test shim
  php/fixtures/           # Registered test abilities for integration tests
  js/
    dag-graph.test.mjs              # Node unit tests for DAG graph, mappings, and wire validation
    schema-form-utils.test.mjs      # Node unit tests for schema-form-utils.js
  e2e/
    global-setup.js                 # Activates Baton, configures permalinks, caches admin auth storageState
    helpers/wp.js                   # wp-env WP-CLI, REST seed, cleanup, and Studio UI helpers
    mu-plugins/baton-e2e-fixtures.php # Mounted in env.tests only (hermetic telemetry + deterministic test abilities)
    specs/                          # 15 Playwright E2E user-flow specs (01..15)
    README.md                       # E2E tooling rationale, anti-flake rules, and run commands
  visual/
    scenarios.mjs                   # Declarative Visual QA Kitchen-Sink states (extensible)
    checks.mjs                      # Automated DOM, overflow, top-bar, landmark & console checks
    report.mjs                      # Self-contained Visual Contact Sheet + manifest generator
    out/                            # Gitignored PNGs, index.html contact sheet, manifest.json
scripts/
  e2e-probe.mjs                     # Ad-hoc authenticated browser probe for agents & devs (`npm run e2e:probe`)
  visual-qa.mjs                     # Visual QA Kitchen-Sink runner (`npm run qa:visual`)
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
npx playwright install chromium # one-time browser install for E2E
npm run test:e2e:smoke         # fast @smoke E2E inner loop (6 core flows, ~19s)
npm run test:e2e               # full Playwright E2E suite against wp-env :8889 (pre-PR & CI; or :headed / :ui)
npm run qa:visual              # Visual QA Kitchen-Sink: 7 Studio PNGs + DOM sanity checks + tests/visual/out/index.html
npm run e2e:probe -- --path "/wp-admin/tools.php?page=baton&action=new" --aria # ad-hoc agent browser check
```

### Verification & Testing Discipline

- **Fast cached static inner loop (`npm run check`):** Run `npm run check` (parallel `php-syntax`, cached/parallel `phpcs`, repo-cached `phpstan`, content-cached `lint:js` and `lint:css`, `check:security`, and `test:js`) continuously while iterating. Local cache artifacts live in `.phpcs.cache` and `.cache/` (`phpstan`, `eslint`, `stylelint`) — all gitignored, distignored, and content-hash validated so edits are never masked; wipe `.cache/` and `.phpcs.cache` if you ever want a forced cold check.
- **Two-tier E2E loop (`test:e2e:smoke` vs. `test:e2e`):** During development, iterate with `npm run test:e2e:smoke` (6 `@smoke`-tagged flows covering workflow CRUD, chaining/Data Filters, schema forms/templating, loops/diagnostics, diamond DAG/Stack sync, and saved values/logs in ~19s) or `npm run e2e:probe` for targeted checks. Run the full `npm run test:e2e` (15 specs / 26 tests) and `npm run test:php` before opening a PR; CI runs both against WP 6.9 and WP 7.2.
- **Why E2E stays `workers: 1` locally:** Every spec resets shared WordPress state via `resetBatonData()` (deleting all `baton_workflow` posts and truncating `baton_saved_values`), and specs 10/12/14/15 mutate global WP options, activate/deactivate `mcp-adapter`, or drop/recreate `baton_saved_values`. Keep `workers: 1` against a single `wp-env` instance so runs remain 100% deterministic.
- **Behavioral assertions over brittle mocks:** Keep `tests/js/` pure contract tests (zero snapshot bloat or React-internal mocks) and `tests/php/` real WordPress integration tests against public APIs (`WP_Ability`, `WP_REST_Request`, `Baton_Workflow_Runner`, `Baton_Saved_Values`). Avoid `ReflectionMethod` or private-method coupling unless WordPress core's lifecycle leaves no public seam (e.g., WP 6.9's `wp_abilities_api_init` registration gate).

### Visual Self-QA Protocol

- **When to run `npm run qa:visual`:** Mandatory before opening or updating any PR that touches `src/editor/*` or `assets/*.css` (and recommended whenever changing schema rendering, safety badges, channels, or console diagnostics). Run against `wp-env` (`npx wp-env start` if not running); `npm run qa:visual` seeds deterministic workflows, captures 7 labeled Studio states into gitignored `tests/visual/out/`, writes a self-contained filterable contact sheet (`tests/visual/out/index.html`) + `tests/visual/out/manifest.json`, and exits non-zero if any automated check fails (`console.error`, uncaught `pageerror`, HTTP 5xx, horizontal overflow, top-bar bounds/clipping/overlap, or zero-size Studio landmarks).
- **Mandatory vision inspection before PR:** Automated DOM checks do not catch aesthetics or subtle visual regressions. Open and inspect every generated PNG in `tests/visual/out/` with vision (e.g. `read_file` on `tests/visual/out/*.png`) and actively verify:
  - **Spacing & hierarchy:** balanced padding, no cramped or colliding controls, clean node/wire separation on Canvas and card rhythm in Stack view.
  - **Truncation & wrapping:** titles, slugs, schema labels, channel snippets, and top-bar buttons wrap or ellipsize gracefully (especially at `1024×768`) without broken clipping.
  - **Contrast & legibility:** text, muted help copy, borders, and dark/light pill badges remain clearly legible.
  - **WP-native alignment:** Gutenberg/Site Editor grammar — sticky top bar, collapsible panels, native `@wordpress/components` controls, no rogue styling.
  - **Safety & status badges:** `#19` safety annotations (`Read-only`, `Destructive`, `Idempotent`, `Open-world`), pre-run validation pills, and run status badges (`✓`, `!`, `✗`) render crisply and stay aligned.
- **Extending states:** Add new UI concepts (e.g., `#5` Loop Containers) by appending one ~10–15 line scenario entry to `tests/visual/scenarios.mjs`.
- **What to include in the PR description:** Every UI PR must include a short **Visual Self-QA** block listing: (1) the exact states inspected in `tests/visual/out/`, (2) the automated sanity-check summary (`X/Y states passed, A/B checks passed`), and (3) any visual polish applied or pre-existing issues noted during inspection.

### Node/npm environment (local/CI parity)

CI runs on **Node 24** with its bundled npm; the same spec lives in `.nvmrc` and `package.json` → `engines` for local use (`nvm use` and fnm/mise honor `.nvmrc`; npm warns on unsupported versions rather than failing). Node 24 is the authoritative environment — it validates PRs and builds releases — so future bumps change `.nvmrc` (the single source CI reads) and `engines` together.

**Lockfile rule (hard-learned):** never trust a lockfile generated or validated with an npm version different from CI's. A local `npm install` can write a lock CI's `npm ci` rejects, and a local `npm ci --dry-run` under that npm can still pass on it. For any dependency or lock change, regenerate **and validate** inside the CI-matching environment:

```bash
docker run --rm -v "$PWD":/app -w /app node:24 sh -c "npm install --package-lock-only --no-audit && npm ci --dry-run >/dev/null 2>&1 && echo DOCKER-CI-OK"
```

`DOCKER-CI-OK` is the only trustworthy pre-push lockfile check.

PHP: no separate build step. Use strict types (`declare(strict_types=1);`) and match existing `Baton_*` class style.

## Conventions for agents

- **Design principles (Edit Workflow Studio):** Follow [docs/design-principles.md](docs/design-principles.md) — WP-native Block/Site Editor spatial grammar (`Top Bar` / collapsible `Inserter` / `Canvas | Stack` / contextual `Inspector` / collapsed-by-default `Dev Console` drawer), PHP owns authority/bootstrap while React owns the studio UI, one source of truth per concept (no duplicate `initial_input` or stacked postboxes), explicit dirty/Save & Run trust, and modular extension points (`WorkflowInspector`, `StepInspector`, `Channels`, `ConsoleTabs`, `HeaderActions`) for Free/Pro boundaries.

1. **Minimize scope** — Baton is a thin orchestration layer; avoid reimplementing ability logic that belongs in other plugins.
2. **Abilities API first** — Gate features on `function_exists( 'wp_get_abilities' )`; do not assume abilities from specific plugins except in docs/examples.
3. **Editor changes** — Always run `npm run build` and commit updated `build/` if the repo ships prebuilt assets.
4. **Select & picker controls** — Use `FieldPathPicker` (`src/editor/FieldPathPicker.js`) for nested schema paths (string templating, Data Filter source/target, Loop "Iterate over"); use WP `ComboboxControl` for long flat lists (`> 6` optional fields); use `SelectControl` for short flat lists (e.g. schema enums); use native `<select>` + `<optgroup>` for grouped ability lists.
5. **Secrets** — Never commit API keys; workflow definitions may contain site-specific static input.
6. **Tests** — `composer test` via wp-env (`npm run test:php`); manual smoke: save workflow, run from edit screen, nest `baton/workflow-{id}` in another workflow. Test DDL on `baton_saved_values` must go through the shared `Baton_Test_Table_State_Trait::drop_baton_table()` (the PHPUnit harness rewrites `DROP TABLE` to `DROP TEMPORARY TABLE`, which cannot remove the real table wp-env's tests-environment plugin activation creates).
7. **WP 6.9 registration gate** — Save-time ability registration is a `_doing_it_wrong` no-op outside `wp_abilities_api_init` (see the note above); when writing tests around workflow saves, expect those notices and don't assert the ability exists immediately after save.
8. **CSS & UI tokens** — Follow [docs/ui-patterns.md](docs/ui-patterns.md): all `--baton-*` semantic tokens live in `assets/tokens.css` (enqueued before `assets/admin.css`, `assets/baton-editor.css`, and `build/style-index.css`), interactive accents anchor to `--wp-admin-theme-color*`, and raw hex colors are disallowed outside `assets/tokens.css` (enforced by `.stylelintrc.json` via `npm run lint:css` and `tests/js/css-tokens.test.mjs` via `npm run test:js`). Stylelint fixes are safe (`lint-style --fix`). Dead selectors: verify against `src/`, `includes/`, `admin-run.js`, *and* `build/index.js` before removing (modifiers can be built dynamically).
9. **Runner-filled context fields** — utility abilities mark `run_id`/`workflow_id`/`step_id` input properties with `'x-baton' => 'context'`; the runner injects them when the schema declares them, and `Baton_Schema_Paths::is_context_property()` hides them from mappable paths and editor input UIs. Never ask users to set these fields, and never remove them from the schemas.
10. **Telemetry lock-step** — any new telemetry payload field must be added in lock-step to the plugin's `build_snapshot()` allow-list, the `baton-telemetry` backend validation allow-list, and the `readme.txt` External Services disclosure — plus the privacy assertion test in `tests/php/Test_Telemetry.php`.
11. **Diagnostics & guided fixes** — follow the *Diagnostics & Guided Fixes* pattern in [docs/design-principles.md](docs/design-principles.md) (plain-English workflow copy over internal path syntax, link from cause and fix at destination, attach actions inside existing failed-step UI without duplicate banners; wait for a 2nd–3rd structured diagnostic before generalizing `step_report['loop_mismatches']` into a shared `step_report['diagnostics']` shape).
12. **E2E tests & ad-hoc verification** — Playwright specs live in `tests/e2e/specs/` and target `wp-env`'s `tests` site (`http://localhost:8889`) with deterministic abilities from `tests/e2e/mu-plugins/baton-e2e-fixtures.php`. Write contract-driven specs that fail on real regressions rather than UI copy/CSS tweaks: prefer semantic locators (`getByRole`, `getByLabel`, `data-node-id`, `data-port`), seed setup state with `saveWorkflowViaRest()`, assert observable outcomes (persisted data, HTTP status, executed output), and never use `waitForTimeout()`. For quick ad-hoc verification of UI changes without writing a spec, run `npm run e2e:probe -- --path "<wp-admin-path>" --screenshot /tmp/out.png --aria` (reuses cached admin auth and fails on uncaught `pageerror` / HTTP 5xx).

## Known gaps / roadmap

- **Canvas follow-ups** (core Studio & freeform canvas shipped in `0.6.0-alpha` — see [docs/canvas-overhaul-plan.md](docs/canvas-overhaul-plan.md)): persisted chain reordering from node drags and mapping auto-suggest from schema paths.
- **Workflow `initial_input` forms & Command Palette prompts** (#18): typed schema authoring for workflow-level `initial_input` and optional pre-run input modal when launched from the Command Palette.
- **Dynamic site-data pickers** (#29): combobox suggestion providers for non-enum fields (users, post types, terms, IDs) decoupled from `SchemaInputForm`.
- **Telemetry pre-beta gate**: ingest lives in the separate `baton-telemetry` Convex repo (dev `neighborly-perch-471`, prod `determined-guineapig-379`), wired into `Baton_Telemetry::ENDPOINT`. Alpha is default-on with the Tools → Baton consent card; **flip `DEFAULT_ENABLED` to `false` before Open Beta or WordPress.org submission**.
- ActionScheduler integration for scheduling step/workflow execution.
- Retention controls for saved values (automatic pruning; log rows are the first justified candidate).
- Code snippet nodes for fully custom data processing.
- Replace list table with DataViews when appropriate in core.
- User-facing copy pass on mapper warning strings.

## Related docs

- [README.md](README.md) — install, usage, build instructions
- [CONTRIBUTING.md](CONTRIBUTING.md) — PR checks, `npm run check`, build/test commands
- [docs/design-principles.md](docs/design-principles.md) — Edit Workflow Studio architecture, spatial grammar, and extension seams
- [docs/ui-patterns.md](docs/ui-patterns.md) — semantic CSS tokens (`assets/tokens.css`) and repeatable Studio UI patterns
- [docs/releasing.md](docs/releasing.md) — versioning, tagging, and release checklist
- [readme.txt](readme.txt) — WordPress.org plugin directory format
- [docs/wordpress-org-review.md](docs/wordpress-org-review.md) — directory guideline pre-flight
- [LICENSE](LICENSE) — GPL-2.0-or-later
