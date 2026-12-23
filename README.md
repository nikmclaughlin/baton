![Baton — orchestrate WordPress workflows with the Abilities API](assets/images/baton-banner.png)

# Baton

A conductor’s wand, properly called a baton, is a thin, lightweight stick used by music directors to amplify and guide physical gestures.

Baton is a WordPress plugin that adds a lightweight orchestration layer for chaining registered [Abilities API](https://developer.wordpress.org/apis/abilities/) abilities into visual, reusable workflows. Admins compose workflows in a WordPress-native Studio, map data between steps, and optionally expose published workflows via REST, WP-CLI, or MCP.

## Requirements

- WordPress **6.9+** (Abilities API; tested through WordPress 7.2)
- PHP **7.4+**

## Try it on Playground

[![Try Baton on WordPress Playground](https://img.shields.io/badge/Try%20it%20on-WordPress%20Playground-blue)](https://playground.wordpress.net/?blueprint-url=https%3A%2F%2Fraw.githubusercontent.com%2Fnikmclaughlin%2Fbaton%2Fmain%2Fblueprint.json)

Opens a disposable WordPress 7.2 site with Baton, the WordPress AI plugin, sample content, and a starter workflow ready to run under **Tools → Baton**.

## Installation

### From a Release (recommended for testers)

1. Download the latest `baton-*.zip` from [GitHub Releases](https://github.com/nikmclaughlin/baton/releases).
2. Upload and activate it in **Plugins → Add New → Upload Plugin**.
3. Open **Tools → Baton**.

### From Git

1. Clone this repository into `wp-content/plugins/baton`.
2. Activate **Baton** in the WordPress Plugins screen.

Prebuilt editor assets are shipped in `build/` — Node.js is only needed if you edit files under `src/`.

## What Baton Does

![Baton - Workflow list view](.wordpress-org/screenshot-1.jpg)

### Full-Viewport Workflow Studio

Open **Tools → Baton** to author and test workflows in a WordPress-native Studio with two synced views (switch anytime from the top-right `⋮` menu):

- **Node canvas** — freeform 2D canvas with a collapsible category-grouped Ability Inserter, persisted port-to-port DAG wiring (fan-out, fan-in, cycle prevention), marquee multi-select, snap guides, auto-arrange, undo/redo, and live per-step run badges.
- **Stack view** — keyboard-first step cards rendered in topological execution order for branched workflows with clickable `From:` upstream connection chips and inline data-filter slots as a first-class accessible peer.
- **Contextual Inspector & Dev Console** — configure workflow settings, external channels, step inputs, and data filters in the right Inspector, and run/inspect step-by-step traces and saved values in the bottom Dev Console drawer (`` Ctrl+` ``).

### Schema-Driven Step Inputs & Wire-Aware Validation

- **Native WordPress controls from JSON Schema** — abilities with declared input schemas render typed controls (`SelectControl` for enums, `ToggleControl` for booleans, numeric inputs with min/max bounds, token pickers with expand-on-focus suggestions for `enum[]` arrays, nested object fieldsets, and inline JSON fallbacks for complex properties).
- **Lossless Form | Raw JSON toggle** — switch freely between Form mode and Raw JSON at any time without losing custom keys.
- **Progressive disclosure** — required fields surface immediately while optional filters stay tucked under an **Optional fields** picker and can be removed cleanly without sending empty strings.
- **Wire-aware pre-run validation** — required fields satisfied by an incoming Data Filter show a quiet **Mapped from Step N** / **Mapped from Input** badge; fields missing from both static input and incoming wires highlight inline and surface subtle pre-run warning badges on step nodes and cards.

### Structural DAGs, Data Filters, Loops & Nesting

- **Structural DAG execution (fan-out & fan-in)** — wire steps into branched graphs with persisted `edges` (backward compatible with legacy linear workflows), wave-ordered topological execution, implicit AND-join fan-in (a step runs once after all upstream parents succeed), cycle prevention in both the Studio and runner, and non-blocking multi-root/disconnected warnings.
- **Field-level dot-path mapping** — edge-scoped Data Filters extract values from workflow `initial_input` or any connected upstream step's output (including nested paths like `order.customer.email` and wildcard `*` array plucking like `orders.*.id`), with deterministic multi-parent merge ordering and collision warnings.
- **Loop over array** — iterate a step once per element in a mapped array field and collect a flat output array for downstream steps.
- **Schema-aware string coercion** — mapped numbers, booleans, or objects/arrays coerce cleanly to strings when a target field expects `string` (e.g. logging counts or payloads with `baton/log`).
- **Workflows as Abilities** — every published workflow automatically registers as its own ability (`baton/workflow-{id}`) so workflows can be nested inside other workflows (with cycle detection) or invoked by external tools. Single-sink workflows return the terminal step's output directly; multi-sink workflows return a `step_id`-keyed output map with a matching object output schema.

### Built-In Persistence Utilities (`Baton Utilities`)

Baton includes four utility abilities for workflow memory and debugging:

| Ability | Purpose |
| --- | --- |
| `baton/save-output` | Append a permanent record under a label |
| `baton/save-state` | Keep the latest value per workflow + label (keyed upsert for the cursor pattern) |
| `baton/load-output` | Read the newest saved value for a label back into a step |
| `baton/log` | Record an inspectable `{message, context}` entry tagged with the run ID |

Saved outputs, state, and log entries are grouped by run in the Studio's **Saved Values & Logs** Dev Console tab, with per-row and per-run delete controls.

### Command Palette & Opt-In External Channels

- **Command Palette** — published workflows appear in the WordPress Command Palette (`Cmd+K` / `Ctrl+K`) as **Run workflow: {title}** and open the Studio to run with their saved input.
- **External Channels (opt-in per workflow)** — enable channels in the Workflow Inspector's **External Channels** panel (all off by default; every external run is logged in **Saved Values & Logs**):
  - **REST** — exposes `baton/workflow-{id}` through core's Abilities REST API (`POST /wp-json/wp-abilities/v1/abilities/baton/workflow-{id}/run`, admin auth / application passwords).
  - **WP-CLI** — lists and runs exposed workflows via `wp baton` (pass `--user=<admin>` for privileged abilities):

    ```bash
    wp baton list --format=table|json|csv
    wp baton info <id>
    wp baton run <id> --input='{"cursor":"a1"}' --format=json
    wp baton run <id> --input-file=/tmp/input.json
    ```

  - **MCP** — exposes each opted-in workflow as a dedicated MCP tool (`baton_run_workflow_{id}`) through the official [WordPress MCP Adapter](https://github.com/WordPress/mcp-adapter) plugin (admin-only listing and execution; silent no-op when the adapter plugin is inactive).

## Roadmap

Active feature work and ideas are tracked in [GitHub Issues](https://github.com/nikmclaughlin/baton/issues). Current focus areas:

- Workflow-level `initial_input` schema forms & Command Palette run prompts ([#18](https://github.com/nikmclaughlin/baton/issues/18))
- Dynamic site-data pickers & combobox suggestions for non-enum fields ([#29](https://github.com/nikmclaughlin/baton/issues/29))
- String interpolation / variable placeholders in step inputs
- Scheduled workflow execution (ActionScheduler) and saved-value retention controls
- Drag-to-reorder step chains and mapping auto-suggest on the canvas

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup details and PR guidelines, and [docs/releasing.md](docs/releasing.md) for the versioning and release checklist.

Quick command reference (Node **24** per `.nvmrc` when changing `src/`):

```bash
composer install
npm install
npm run build      # rebuild build/ after src/ changes
npm run check      # PHP syntax, PHPCS, PHPStan, ESLint
npm run lint:css   # Stylelint
npm run test:php   # PHPUnit via wp-env (Docker required)
```

## License

GPL-2.0-or-later — see [LICENSE](LICENSE).
