=== Baton ===
Contributors: nikskyverge
Tags: workflow, abilities, automation, admin
Requires at least: 6.9
Tested up to: 7.2
Requires PHP: 7.4
Stable tag: 0.10.0-alpha
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Orchestrate WordPress Abilities into custom workflows with a no-code visual editor.

== Description ==

A conductor’s wand, properly called a baton, is a thin, lightweight stick used by music directors to amplify and guide physical gestures.

Baton is a WordPress plugin that adds a thin, lightweight layer used by admins to orchestrate site workflows based on the WP [Abilities API](https://developer.wordpress.org/apis/abilities/). 

It provides field-level input mapping to control data passing between registered Abilities, and each workflow is also registered as its own Ability (`baton/workflow-{id}`) for nesting or use in external tooling.

External execution is per-workflow and strictly opt-in: the editor's **Expose externally** checkboxes publish a workflow to the channels you choose — REST (the core Abilities REST API), WP-CLI, and/or MCP (via the [WordPress MCP Adapter](https://wordpress.org/plugins/mcp-adapter/) plugin). Exposed workflows are listed and runnable with `wp baton list`, `wp baton info`, and `wp baton run`, appear as MCP tools when the adapter is active, and every externally triggered run is logged in the workflow's saved values & logs viewer.

**Features:**

* Visual workflow Studio with synced Node canvas and Stack view, persisted DAG connections (fan-out, fan-in, cycle prevention), and edge-scoped data filters
* Run published workflows from the admin command palette (`cmd+K` → "Run workflow: …", wherever the palette is available); palette-triggered runs are logged in the saved values viewer
* Input mapping from static workflow input or any connected upstream step's output, dynamic string templating (`{{previous.*}}`, `{{initial.*}}`, `{{steps.<id>.*}}`) for any freeform string input, and visual Loop Containers for iterating over arrays
* Each published workflow registers as its own ability for nesting and tooling (returning the terminal step's output directly, or a `step_id`-keyed map for multi-sink workflows)
* Cycle detection when workflows call each other
* Baton Utilities: save-output, save-state ("Keep latest"), load-output, and log built-ins for persistence and the cursor pattern
* Per-workflow saved values & logs viewer with delete row / delete run controls
* Prebuilt editor assets in `build/` — no Node.js required to use the plugin

**Requirements:** WordPress 6.9 or later (Abilities API). PHP 7.4 or later.

== Installation ==

**From WordPress.org**
1. Install Baton through the WordPress plugin directory
2. Activate **Baton** through the ‘Plugins’ menu in WordPress
3. Go to **Tools > Baton** and queue the orchestra!


== Frequently Asked Questions ==

= Why does Baton require WordPress 6.9? =

Baton depends on the Abilities API (`wp_register_ability`, `wp_get_abilities`, and related APIs) introduced in WordPress 6.9. On older versions, the plugin shows an admin notice and does not load workflow features.

= Can I run workflows from the REST API, WP-CLI, or MCP? =

Yes, strictly opt-in per workflow. With **Expose externally (REST)** ticked, a workflow is served and executable through the core Abilities REST API (`POST /wp-json/wp-abilities/v1/abilities/baton/workflow-{id}/run`); execution still requires admin authentication, and application passwords are supported for machine callers. With **Expose externally (WP-CLI)** ticked, the workflow shows up in `wp baton list` and `wp baton info` and is runnable with `wp baton run`. With **Expose externally (MCP)** ticked, the workflow is registered as an MCP tool (`baton_run_workflow_{id}`) through the official [WordPress MCP Adapter](https://wordpress.org/plugins/mcp-adapter/) plugin (requires that plugin to be active; its default server provides the MCP endpoint, transport, and handshake), with both tool listing and execution restricted to admins (`manage_options`). Unexposed workflows are not listed and not runnable on external channels — REST requests 404, `wp baton` commands stop with a generic "not exposed" error, and no MCP tool is registered. Every externally triggered run is recorded as a log row in the workflow's saved values & logs viewer.

= How do workflows accumulate state between runs? =

Use the **cursor pattern** with the Baton Utilities: a `baton/load-output` step reads the saved `last_cursor` label, the workflow does its work, then `baton/save-state` ("Keep latest") writes the new `last_cursor` back. Everything a workflow saves appears under its edit screen in the saved values & logs viewer, where rows or whole runs can be deleted.

= What happens when I uninstall Baton? =

Baton deletes all `baton_workflow` posts (and their definition meta), drops the `baton_saved_values` table (saved values, state, and logs), and removes all telemetry state (consent, site identifier, milestones, counters, and the scheduled heartbeat) when the plugin is removed via the Plugins screen.

= Why does load-output only read Baton-saved values? =

Reads are deliberately scoped to Baton's own memory (values written by `baton/save-output` and `baton/save-state`). General site-data reads (options, post meta, arbitrary tables) are out of scope; they would ship as separate, security-reviewed abilities — never as a "source" mode on Load.

== Screenshots ==

1. Workflow list under Tools → Baton
2. Visual workflow editor with ability steps and data filters

== External Services ==

Baton includes anonymous usage telemetry that reports how the plugin is used. It is never on without consent, and it never collects personal data — see below.

Data is sent to Baton's own telemetry ingest service, a Convex-hosted HTTP endpoint (Convex, https://www.convex.dev). Endpoint: https://determined-guineapig-379.convex.site/telemetry

* Sent fields (strict allow-list): schema version, a random anonymous site identifier, event name, environment class (local / staging / production / playground), Baton version, WordPress and PHP versions (major.minor only), count of registered abilities, ability namespace prefixes (the part before “/” in each ability name), whether a configured MCP adapter is active, workflow count, average steps per workflow, flags for loop steps, data filters, and nesting, the list of Baton Utility abilities used, counts of workflows exposed per external channel (REST, WP-CLI, MCP), counts of runs per channel (admin, palette, REST, WP-CLI, MCP), and the editor view last used (canvas or stack).
* Never sent: site URLs, admin email addresses, workflow titles, workflow definitions, step inputs or outputs, or error messages.
* When: one-time activation milestones (e.g. first workflow saved, first run completed, first external exposure), at most one activity heartbeat per 24 hours, and a weekly heartbeat scheduled in WP-Cron while telemetry is on.
* Consent: in alpha builds telemetry is enabled by default with a notice on the Tools → Baton screen that includes a one-click opt-out. In beta and WordPress.org builds it is completely off until you explicitly opt in from that screen.
* How to disable: use the Anonymous telemetry toggle on Tools → Baton, `define( 'BATON_DISABLE_TELEMETRY', true );`, or filter the `baton_telemetry_disabled` hook.

This plugin's privacy policy is https://batonwp.com/privacy. Convex's own privacy policy is https://www.convex.dev/legal/privacy.

== Changelog ==

= 0.10.0-alpha =
* Replace per-step loops with visual Loop Containers supporting drag-to-adopt/eject, multi-step iteration, Stack and Console parity, and a Canvas Arrange button.
* Align Baton Studio and admin accents with WordPress Admin Color Schemes so Baton adapts seamlessly to custom admin themes.
* Surface ability safety annotations (Read-only, Destructive, Idempotent, Open-world) in the Ability Inserter, workflow cards, and Inspector.
* Automatically derive workflow input schemas and composed safety annotations for registered workflow abilities and MCP tools.
* Improve workflow runner and MCP error messages with actionable recovery guidance for agents.
* Polish Studio layout and controls across the top bar, Stack view filter buttons, fan-out target chips, and Inserter badges.
* Fix editor and graph edge-case bugs involving duplicate edges, nested input cleanup, malformed JSON, and third-party ability schemas.

= 0.9.0-alpha =
* Add loop-mismatch warnings when toggling a step loop affects downstream mappings or templates, and highlight loop failures in the Console, Inspector, and Canvas with direct links to fix them.
* Rebuild the Saved Values & Logs viewer as a CSP-safe React panel and add automatic secret redaction and per-workflow row retention limits.
* Harden workflow security across authorization, CSRF-protected Command Palette auto-runs, runner execution limits, WP-CLI input handling, and WordPress Multisite isolation.
* Optimize performance across the stack with lazy ability schema hydration, composite saved-values database indexes, runner memory pruning, lazy Command Palette loading, and smoother 60 FPS canvas and editor rendering.
* Fix PHP and React editor bugs covering execution, schema path extraction, CLI handling, persistence, and N+1 queries.

= 0.8.0-alpha =
* Add dynamic string templating across all freeform string inputs.
* Add a collapsible nested field tree picker for string templating, Data Filters, and Loop fields.
* Upgrade large optional-field lists to a searchable combobox and add an inline override indicator when a Data Filter takes priority.
* Add per-step and per-I/O copy actions in the Run console.
* Harden external REST dispatch tracking against mid-request exceptions.

= 0.7.0-alpha =
* Add structural DAG execution with persisted `edges` in workflow definitions (100% backward compatible with existing linear workflows without `edges`), supporting fan-out, implicit AND-join fan-in, multi-root execution with non-blocking warnings, and wave-ordered topological execution so sibling branches run together.
* Extend Data Filters (`input_mappings`) to map from any connected upstream `<step_id>` in addition to `initial` and `previous`, with edge-scoped editing in the Studio Inspector and Data Filter modal (preserving fan-in siblings and flagging target collisions) and inline source/target ability labels, slugs, and schemas in the Data Filter modal.
* Prevent cyclic wires in both the Node canvas (`createConnect`) and `Baton_Workflow_Runner::run()`.
* Return single-sink workflow outputs directly and multi-sink outputs as a `step_id`-keyed map (with matching inferred object output schema) across REST, MCP, and nested workflows.
* Update wire-aware input validation (`SchemaInputForm`) to inspect all incoming DAG edges, and render Stack view in wave-ordered topological execution order for branched workflows with clickable `From:` upstream connection chips.

= 0.6.1-alpha =
* Add schema-driven WordPress-native input forms for step Static Input (in both the Step Inspector and expanded input modal, across Node canvas and Stack view) with a lossless Form | Raw JSON toggle, progressive disclosure for optional fields, expand-on-focus suggestions for `enum[]` token arrays, and inline JSON fallbacks for complex sub-properties.
* Add wire-aware pre-run validation: required fields (including nested required fields such as `where.type`) satisfied by incoming Data Filter mappings display quiet "Mapped from Step N" / "Mapped from Input" indicators, while missing required inputs highlight inline and surface pre-run warning badges on step cards/nodes.
* Update `Baton_Ability_Catalog::generate_example_input()` to recurse into nested `required` object schemas while leaving optional-only query abilities cleanly empty (`{}`) instead of seeding invalid placeholder filters.
* Add schema-aware string coercion in `Baton_Workflow_Runner` right before ability execution so mapped integers, booleans, and arrays/objects coerce cleanly when a target ability expects `type: string` (e.g. logging values with `baton/log`).
* Fix clipboard copy buttons in the Studio Inspector on non-HTTPS local development sites by adding a fallback copy path.
* Update the WordPress Playground blueprint to WordPress 7.2 with starter content, the WordPress AI plugin, and a seeded sample workflow.

= 0.6.0-alpha =
* Redesign Edit Workflow as a full-viewport WordPress-native Studio with synced freeform Node Canvas (`@ui-sdk/core`: port-to-port wiring, marquee lasso selection, snap guides, auto-arrange, collapsible category-accordion Ability Inserter, and live run badges) and Stack view, collapsible right Inspector, and bottom Dev Console drawer.
* Migrate admin workflow save and run actions to the Baton REST API (`baton/v1`) and persist the selected editor view in `localStorage`.
* Add Baton Utilities (`baton-utility` category): `baton/save-output`, `baton/save-state` ("Keep latest"), `baton/load-output`, and `baton/log` built-in abilities for workflow persistence and the cursor pattern.
* Thread a per-execution `run_id` through every step and store it on saved rows; the run report gains `run_id` additively.
* Runner injects `run_id`/`workflow_id`/`step_id` into step inputs when an ability's input schema declares them; the editor hides those runner-filled fields from input UIs and mappable paths.
* Add a per-workflow saved values & logs viewer on the edit screen: newest-first runs, unified save/state/log timeline, click-to-expand values, and nonced delete row / delete run controls.
* Detect a missing `baton_saved_values` table (e.g. after a database restore) and offer admins a one-click "Run database migration" repair; utility storage failures now include the underlying MySQL error.
* Add per-workflow opt-in external execution surfaces (`_baton_external_surfaces`): REST (core Abilities REST API), WP-CLI (`wp baton list`, `info`, `run`), and MCP (`baton_run_workflow_{id}` tools via the official WordPress MCP Adapter plugin, admin-only listing and execution).
* Add admin Command Palette integration ("Run workflow: {title}") to jump to a workflow and run it with its saved input.
* Record REST, WP-CLI, MCP, and Command Palette runs as log rows in the workflow's saved values & logs viewer.
* Add anonymous, zero-PII usage telemetry (allow-listed snapshots only) with an Alpha opt-out consent card and On/Off toggle on Tools → Baton, kill-switches (`BATON_DISABLE_TELEMETRY`, `baton_telemetry_disabled`), and full uninstall cleanup.
* Declare the `manage_options` requirement on all Baton abilities on WordPress 7.2+ (`required_capabilities`), so permission-aware discovery (`has_required_capabilities`) lists workflow and utility abilities correctly for the current user without running callbacks.
* On WordPress 7.2+, MCP tool results keep the JSON shape the workflow's output schema declares (an empty object returns `{}`, matching core's Abilities REST run route).

= 0.5.1-alpha =
* Add subproperty selection in data filter UI (nested dot-path mapping for source and target).
* Add wildcard `*` array subproperty mapping (extract subproperty from all array elements).
* Add loop-over-array step execution (iterate a step once per array element, flat array output).
* Update @wordpress/scripts to v34 and @wordpress/env to v11.
* Update GitHub repo from nikolas4175-godaddy to nikmclaughlin.
* Patch npm dependencies via npm audit fix.
* Sync composer lock file.

= 0.5.0 =
* Pre-release beta — workflow builder, runner, and ability catalog are functional.
* Fix workflow step JSON input in the editor (local draft while typing; saves on blur without resetting the field).
* Add WordPress.org listing assets: banner, icon, and admin screenshots.
* Plugin Check compliance: prefixed uninstall variables, readme short description, and rely on core translation loading for wordpress.org installs.
* Add developer scripts for WordPress.org-compatible release packages.

= 0.4.0 =
* Abilities API workflow editor with data filters and input mapping
* Workflow-as-ability registration (`baton/workflow-{id}`)
* PHPUnit, PHPCS, PHPStan, and GitHub Actions CI
* Plugin lifecycle: deactivation hook, uninstall cleanup, recursive input sanitization
* Internationalization support

See the [GitHub releases](https://github.com/nikmclaughlin/baton/releases) page for the full history.

== Upgrade Notice ==

= 0.10.0-alpha =
Pre-release alpha. Replaces per-step loops with visual Loop Containers, adapts Baton's UI to WordPress Admin Color Schemes, and adds ability safety annotations, derived workflow schemas, and actionable agent error messages.

= 0.9.0-alpha =
Pre-release alpha. Adds loop-mismatch diagnostics and guided fixes, comprehensive security hardening with a CSP-safe React Saved Values viewer, and a major performance overhaul across startup, database queries, execution, and the 60 FPS canvas editor.

= 0.8.0-alpha =
Pre-release alpha. Adds dynamic string templating, a collapsible nested field tree picker across the editor, per-step copy actions in the Run console, and hardened external REST dispatch tracking.

= 0.7.0-alpha =
Pre-release alpha. Adds structural DAG execution (persisted edges, fan-out, implicit AND-join fan-in, multi-root warnings, cycle prevention, wave-ordered execution, multi-sink outputs/schemas) and Stack view DAG parity, while keeping existing linear workflows 100% backward compatible.

= 0.6.1-alpha =
Pre-release alpha. Adds schema-driven step input forms with Form/JSON toggle, wire-aware pre-run validation, schema-aware string coercion when mapping into string inputs (such as `baton/log`), and cleaner defaults for optional-only query abilities.

= 0.6.0-alpha =
Pre-release alpha. Major release: redesigned Workflow Studio canvas editor, Baton Utilities persistence & saved-values viewer, opt-in REST/WP-CLI/MCP external execution, Command Palette runs, WordPress 7.2 Abilities API support, and opt-out alpha telemetry.

= 0.5.1-alpha =
Pre-release alpha. New features: subproperty mapping, wildcard arrays, loop-over-array execution. Updated build tooling.

= 0.5.0 =
Pre-release beta. Requires WordPress 6.9+ for the Abilities API.

= 0.4.0 =
Initial public release. Requires WordPress 6.9+ for the Abilities API.
