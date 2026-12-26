# Loop Containers — Architecture & Design Plan (`0.10.0-alpha`)

Supersedes the per-step `step.loop = { field }` model ([loop-step-design.md](loop-step-design.md)) and resolves [issue #5](https://github.com/nikmclaughlin/baton/issues/5) (both Part A: per-item downstream execution and Part B: run-once summary counts).

## Problem

The v0.9 per-step loop setting (`step.loop = { field }`) couples iteration to a single array-typed input property on one ability:

1. **Multi-step per-item flows are impossible.** Running `wc/order-add-note` and then `baton/log` once per order cannot be expressed without chaining a second loop—and `baton/log` has no array-typed input field to loop over.
2. **Mappings and templates evaluate once before iteration.** Per-item template interpolation (e.g., `"Added note to #{{loop.item.id}}"`) cannot happen inside a step loop.
3. **Implicit output-shape flips cause author friction.** Toggling a hidden inspector switch silently changes a step's output from `T` to `T[]`, requiring mismatch warnings on downstream filters and templates.
4. **No run-once iteration counts.** Downstream summary steps cannot easily report how many items were received or processed.

## Core Design Principle

> A **Loop Container** is a structural sub-DAG node that wraps one or more steps, iterates over an input array, exposes the current item and iteration metadata inside the container, and emits a standardized output object to downstream steps outside the container.

Loop Containers are a **Free-tier core primitive** (Compose & Run Anywhere). Future Pro features (conditional branching inside loops, per-item retries / continue-on-error, and ActionScheduler async batching) snap directly onto this container model.

---

## 1. Workflow Definition Schema (`_baton_workflow_definition`)

Outer `steps[]` entries are either standard **ability steps** (`type` omitted or `'ability'`, no `loop` key) or **Loop Containers** (`type: 'loop'`):

```json
{
  "initial_input": {},
  "steps": [
    {
      "id": "s-fetch",
      "ability": "wc/list-orders",
      "input": {}
    },
    {
      "id": "loop-abc123",
      "type": "loop",
      "label": "For each order",
      "loop": {
        "source": "s-fetch",
        "path": "orders"
      },
      "steps": [
        {
          "id": "s-note",
          "ability": "wc/order-add-note",
          "input": {},
          "use_previous_output": false,
          "input_mappings": [
            { "source": "loop", "path": "item.id", "target": "order_id" }
          ]
        },
        {
          "id": "s-log",
          "ability": "baton/log",
          "input": {
            "message": "Added note to #{{loop.item.id}} (item {{loop.iteration}} of {{loop.input_count}})"
          },
          "use_previous_output": false,
          "input_mappings": []
        }
      ],
      "edges": [
        { "source": "loop", "target": "s-note" },
        { "source": "s-note", "target": "s-log" }
      ]
    },
    {
      "id": "s-summary",
      "ability": "baton/log",
      "input": {
        "message": "Processed {{steps.loop-abc123.results_count}} of {{steps.loop-abc123.input_count}} orders."
      },
      "use_previous_output": false,
      "input_mappings": []
    }
  ],
  "edges": [
    { "source": "input", "target": "s-fetch" },
    { "source": "s-fetch", "target": "loop-abc123" },
    { "source": "loop-abc123", "target": "s-summary" }
  ]
}
```

### Container fields

| Field | Type | Description |
|---|---|---|
| `id` | string | Globally unique node ID (not `'input'` or `'loop'`). |
| `type` | `'loop'` | Distinguishes a Loop Container from an ability step. |
| `label` | string (optional) | Human-readable label shown in Canvas/Stack headers and Console (defaults to `"Loop"`). |
| `loop` | object | Array source configuration: `{ source, path, static? }`. |
| `loop.source` | string | `'previous'`, `'initial'`, `'static'`, or an outer upstream `<step_id>`. |
| `loop.path` | string | Dot path inside `source` (`'$'` for the whole value, or `'orders'`, `'orders.*.id'`, etc.). Omitted/empty when `source === 'static'`. |
| `loop.static` | array (optional) | Static sequential JSON array iterated directly when `source === 'static'` (useful for standalone tests and lossless legacy migration). |
| `steps` | array | Inner ability steps (no inline nested `type: 'loop'` containers in v1; nesting a `baton/workflow-{id}` ability remains supported and guarded by `MAX_NESTING_DEPTH` and `MAX_TOTAL_STEP_EXECUTIONS`). |
| `edges` | array (optional) | Inner directed edges referencing `'loop'` (entry node) and inner step IDs. When omitted, inferred linearly (`loop → inner_0 → inner_1 → …`); explicit `[]` is preserved. |

### Structural invariants

- **No cross-boundary wires:** Outer `edges` connect only `'input'` and outer step/container IDs. Inner `edges` connect only `'loop'` and inner step IDs of that container.
- **Globally unique IDs:** Step IDs are unique across outer and all inner steps so `baton_saved_values` attribution, `steps.<id>` references, and layout maps never collide.
- **Global step budget:** `Baton_Workflow_CPT::MAX_STEPS` counts outer steps/containers plus all inner steps combined.

---

## 2. Runtime Scope, Data Flow & Container Output

### Inside-the-loop scope (`loop` source)

During iteration `k` (1-based: `1 .. N`) over an input array of length `N`, the runner builds a per-iteration context object:

```json
{
  "item": "<current element>",
  "iteration": 1,
  "input_count": 12
}
```

Inner steps access this via:
- **Data Filter mappings:** `{ "source": "loop", "path": "item" | "item.id" | "iteration" | "input_count" | "$", "target": "..." }`
- **Template strings:** `{{loop.item}}`, `{{loop.item.id}}`, `{{loop.iteration}}`, `{{loop.input_count}}`

Additional data rules inside a container:
- **Inner `previous`:** Resolves to the last inner parent's output (same as outer DAGs). For an inner root step connected to `'loop'` (or with no inner parents), `previous` resolves to the current `loop.item`.
- **Read-only outer access:** Inner steps can also read `initial` (`{{initial.*}}`) and any outer upstream step (`source: '<outer_id>'` / `{{steps.<outer_id>.*}}`). Outer liveness pruning retains any outer output referenced by an inner step until the Loop Container completes.
- **No outer-to-inner reach:** Steps outside the container cannot reference inner step IDs directly; they consume the container's output.

### Container output object

Every Loop Container produces a standardized object:

```json
{
  "results": [ /* one entry per completed iteration */ ],
  "input_count": 12,
  "iteration_count": 12,
  "results_count": 12
}
```

- `results`: Always a sequential array.
  - **1 inner sink:** each iteration appends that sink's output directly.
  - **Multiple inner sinks:** each iteration appends one object keyed by inner sink ID (`{ [inner_step_id]: output }`), matching top-level `Baton_Workflow_Runner::extract_workflow_output()`.
  - **`results_count`** is always `count($results)` (at most 1 per iteration, never multiplied by sink count).
- `input_count`: Length of the resolved input array.
- `iteration_count`: Number of iterations executed.

### Edge cases

| Condition | Runtime behavior |
|---|---|
| Input source resolves to `[]` or `null` | Container succeeds with warning; `output = { results: [], input_count: 0, iteration_count: 0, results_count: 0 }`. |
| Input source resolves to non-list (scalar or associative map) | Container fails with descriptive error (`Loop source did not resolve to a list (array).`). |
| Inner `steps` is empty | Container succeeds with warning; `output = { results: [], input_count: N, iteration_count: 0, results_count: 0 }`. |
| Inner graph contains a cycle | Rejected before execution (same cycle error as top-level). |
| `input_count > MAX_LOOP_ITERATIONS` | Fails before iterating (respects `baton_max_loop_iterations` filter). |
| Total executions exceed `MAX_TOTAL_STEP_EXECUTIONS` | Fails immediately on the offending inner step (respects `baton_max_total_step_executions`). |
| Inner step returns `WP_Error` | Fail-fast (Free behavior): stops iterating, marks container `success: false` with the inner error, preserves partial `iteration_count` and failed iteration detail in report. |

---

## 3. Output Schema Inference (`Baton_Workflow_Abilities`)

For a `type: 'loop'` node, `infer_step_output_schema()` infers the inner sub-DAG's terminal sink schema (via `infer_output_schema()` on the container's `steps` + `edges`) and returns:

```php
array(
    'type'       => 'object',
    'properties' => array(
        'results'         => array(
            'type'  => 'array',
            'items' => $inner_sink_schema,
        ),
        'input_count'     => array( 'type' => 'integer' ),
        'iteration_count' => array( 'type' => 'integer' ),
        'results_count'   => array( 'type' => 'integer' ),
    ),
)
```

This makes `results`, `results.*.<field>`, `results.0.<field>`, `input_count`, `iteration_count`, and `results_count` automatically discoverable in the Field Path Picker, Template Token Picker, REST/MCP ability schemas, and nested workflows.

---

## 4. Clean-Cut Legacy Auto-Migration (`0.10.0-alpha`)

Baton is pre-1.0, so we avoid carrying two loop models forward. `Baton_Workflow_CPT::migrate_legacy_loops( array $definition )` is a pure, idempotent normalizer invoked automatically in `get_definition()`, `sanitize_definition()`, and `Baton_Workflow_Runner::run()` (fast no-op when no step carries `loop.field`):

For each legacy ability step `B` with `step.loop.field = F`:

1. **Create Loop Container** with unique ID `loop-<B>` (avoiding any collision) wrapping `B` (with `B.loop` removed) and inner edge `loop → B`.
2. **Determine container array source:**
   - **Mapped field:** If `B.input_mappings` contains a mapping targeting `F` (last matching mapping wins, matching runtime precedence), move `{ source, path }` onto the container's `loop` config, and rewrite that mapping on `B` to `{ source: 'loop', path: 'item', target: F }`.
   - **Static sequential list:** Else if `B.input` contains a sequential array at path `F`, move it to `loop: { source: 'static', path: '', static: $array }`, remove `F` from `B.input`, and add `{ source: 'loop', path: 'item', target: F }`.
   - **Pass-through fallback:** Else (`use_previous_output` or `initial_input` pass-through), set container `loop` to `{ source: $last_parent ?: 'initial', path: F }` and add `{ source: 'loop', path: 'item', target: F }`.
3. **Rewire outer edges:** Any outer edge targeting `B` now targets `loop-<B>`; any outer edge sourced from `B` now sources from `loop-<B>`.
4. **Rewrite downstream references to `B`:**
   - Outer steps whose `input_mappings` or `{{...}}` templates reference `B` (via explicit `steps.<B>` / mapping source `<B>`, or via `previous` when `B` was their last direct parent) have source `<B>` updated to `loop-<B>` and paths rewritten into `results`:
     - `$` → `results`
     - `*`, `0`, `*.foo`, `0.foo` → `results.*`, `results.0`, `results.*.foo`, `results.0.foo`
     - Any other unprefixed path `foo` → `results.foo` (unless already prefixed with `results.` or equal to `results`).

Legacy per-step `loop.field` execution and UI controls are removed once migrated.

---

## 5. Run Report Contract (Additive-Only)

Top-level report keys (`success`, `steps`, `run_id`, `error`) remain unchanged. A Loop Container appends one entry to `report['steps']`:

```json
{
  "index": 1,
  "step_id": "loop-abc123",
  "type": "loop",
  "ability": "",
  "label": "For each order",
  "success": true,
  "output": {
    "results": [ ... ],
    "input_count": 3,
    "iteration_count": 3,
    "results_count": 3
  },
  "warnings": [],
  "loop": {
    "source": "s-fetch",
    "path": "orders",
    "input_count": 3,
    "iteration_count": 3,
    "results_count": 3,
    "iterations": [
      {
        "iteration": 1,
        "item": { "id": 101 },
        "success": true,
        "steps": [ /* inner step report entries */ ]
      }
    ],
    "iterations_truncated": false
  }
}
```

- When `include_step_payloads` is `false` (external REST/CLI/MCP), `loop.iterations` is omitted.
- When `include_step_payloads` is `true` (admin test runs), `loop.iterations` retains up to `MAX_REPORTED_ITERATIONS` (default `50`) plus the failing iteration (if failure occurs past the cap), setting `iterations_truncated: true` when truncated.

---

## 6. Editor UX

1. **Ability Inserter (`Shell.js`):** Add a **Control Flow → Loop Container** item above ability categories (click or drag to insert).
2. **Inspector (`Inspector.js`):**
   - Selecting a Loop Container opens its configuration panel: Label, Array Source (`Upstream step / Workflow input` with collapsible `FieldPathPicker`, or `Static JSON array`), output fields preview (`results`, `input_count`, `iteration_count`, `results_count`), inner step summary, and Delete button.
   - Selecting an inner step opens the standard Step Inspector with `Loop item` (`loop.item`, `loop.iteration`, `loop.input_count`) integrated into both Data Filter pickers and Template Token pickers.
   - Remove the legacy per-step `LoopPanel` toggle from the Step Inspector.
3. **Stack View (`App.js`):** Loop Containers render as a visually distinct bordered container card with an **indented inner body** showing inner steps, their Data Filters, reorder/delete controls, and an **"+ Add step to loop"** button.
4. **Canvas View (`NodeView.js` + `canvas-engine.js`):**
   - Loop Containers render as framed container nodes with a header (`↻ Loop · <source>`), outer `in`/`out` ports, an inner `Loop item` entry anchor, and auto-sized bounds enclosing inner step nodes and inner wires.
   - Dragging the container moves it and its inner nodes together; connecting wires is strictly scoped to outer-to-outer or inner-to-inner; clicking "+ Add step" inside the container or dropping from the Inserter adds steps directly inside.
5. **Console Drawer (`ConsoleDrawer.js`):** Loop Container rows show aggregate status/counts, full container output JSON, and an **iteration selector** (`Iteration 1 of N`, auto-focusing the failed iteration on error) to inspect every inner step's inputs, outputs, warnings, and errors.

---

## 7. Implementation Phases

1. **Phase 1 — PHP Engine & Tests:** `Baton_Workflow_Graph` (configurable entry node `'loop'`), `Baton_Input_Mapper` (`loop` source + `{{loop.*}}` tokens), `Baton_Workflow_CPT` (container sanitization + `migrate_legacy_loops()`), `Baton_Workflow_Runner` (container execution, outer liveness retention, additive report), `Baton_Workflow_Abilities` (container output schema), `Baton_Telemetry` (container-aware shape detection), and PHPUnit + PHPStan + PHPCS verification.
2. **Phase 2 — Editor Core, Inspector & Stack View:** Pure JS graph/schema helpers (`graph.js`, `schema-form-utils.js`, `utils.js`, `hooks.js`), JS unit tests, Inserter + Shell state mutations, Loop Container Inspector + inner-step `loop` pickers, and indented Stack View.
3. **Phase 3 — Canvas Containers, Console Drawer & Build:** Framed Loop Containers on the freeform canvas (`NodeView.js`, `canvas-engine.js`, `style.css`), Console Drawer iteration inspector, `npm run build`, full `npm run check`, `npm run test:js`, and `npm run test:php`.
