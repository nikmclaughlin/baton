# Baton — Editor Design Principles

Baton's workflow editor aims to feel like **WordPress core infrastructure**, even as it builds authoring primitives WordPress Core doesn't ship yet (such as a freeform 2D workflow canvas). These principles govern layout, architecture, and extension decisions on the Edit Workflow screen and surrounding admin UX.

---

## Core Values

1. **WordPress-native feel**
   Follow WordPress's own authoring-screen spatial grammar (Block / Site Editor: sticky top bar, collapsible left Inserter, center canvas, collapsible right `Workflow | Step` Inspector) using `@wordpress/element`, `@wordpress/components`, `@wordpress/i18n`, and WP admin color tokens (`--wp-admin-theme-color`). PHP remains the authority for menu registration, `manage_options` capability gates, CPT/meta persistence, REST routes, and initial payload bootstrap. Avoid foreign design systems, CSS resets that fight `wp-admin`, or hijacking admin notices.

2. **Visual space for large workflows**
   The canvas is the hero surface and owns the full viewport below the WordPress Admin bar (matching Gutenberg's fullscreen authoring workspace, with the top-left `←` returning to the workflows list). Both sidebars collapse cleanly and canvas step cards remain compact and scannable, with detailed editing in the right Inspector.

3. **Tools present when needed, organized logically**
   Use progressive disclosure rather than stacking every setting above the canvas. Global workflow metadata and channel exposure live in the **Workflow Inspector**; step config, data filters, and workflow input appear contextually when selected.

4. **One source of truth per concept**
   Never duplicate controls across the page. `initial_input` has one canonical editor; Save lives in one primary top-bar action; test runs and run history live together in the bottom **Dev Console** drawer rather than split between separate panels.

5. **Tight build → run → inspect loop**
   Running a workflow keeps the canvas visible so step status badges update in place, and selecting any step surfaces its actual run output/warnings alongside its schema and static input.

6. **Explicit saved vs. dirty trust**
   Because Baton's runner and external channels (`REST`, `WP-CLI`, `MCP`) execute the *saved* workflow definition, unsaved changes must always be clearly indicated — and triggering **Run** while dirty offers/performs **Save & Run** so authors never test stale steps unknowingly.

7. **Accessible & keyboard-first fallback**
   Preserve **Stack view** as a lossless peer inside the same Studio shell alongside the freeform canvas (honoring last-used view per browser and `?view=stack` / `?view=node`), and maintain full keyboard navigation, nudging, port wiring, shortcuts, and screen-reader announcements (`@ui-sdk/core` `announce`).

8. **Modular & extensible by default (Free / Pro ready)**
   Treat secondary editor capabilities as pluggable modules registered into named Studio extension points rather than hardcoding them into the shell. Core Free remains complete on its own for authoring, running, and inspecting workflows; Pro or third-party add-ons can cleanly register additional Inspector panels, Channels, Console tabs (e.g., persistent run history, saved values, observability), and Header actions.

9. **Absorb data-shaping complexity (no-code first, JSON as escape hatch)**
   Real-world workflow friction almost always lives in the glue between abilities: nested required fields, enum constraints, array-vs-scalar shapes, string interpolation/concatenation, and combining outputs from multiple upstream steps. The editor's job is to absorb that integration complexity with guided, schema-aware controls, token pickers, and pre-run validation—keeping Raw JSON available as an escape hatch, never the default requirement.

---

## Spatial Grammar (Edit Workflow Studio)

| Zone | Responsibility | Behavior |
|------|----------------|----------|
| **Top Studio Bar** | Back link (`←`), inline editable Title, active channel status pills, dirty indicator, `Run` / `Save & Run`, `Save`, Inspector toggle, and `⋮` View & canvas options menu | Always pinned at top of editor |
| **Left Ability Inserter** | Searchable, category-grouped Abilities catalog (drag onto canvas or click to add) | Collapsible (persisted; defaults open on brand-new workflows, collapsed on existing ones) |
| **Center Workspace** | Freeform `@ui-sdk/core` Node Canvas (compact cards) or Stack View (inline cards) | Full-viewport hero surface below `#wpadminbar` |
| **Right Contextual Inspector** | `Workflow` tab (Description, ability slug, Channels, Delete) + contextual selection tab (`Step`, `Data filter`, or `Workflow input`) | Collapsible; auto-switches on selection; large JSON/mapping tables offer an "Expand" modal escape hatch |
| **Bottom Dev Console** | Terminal-style drawer with `Run` tab (built-in) + registered tabs (e.g. `Saved Values & Logs`) | Collapsed by default to a slim status/zoom bar; toggles via click or `` Ctrl+` ``; resizable |

---

## Extension Seams

The Studio shell exposes WordPress-native extension seams (`src/editor/extensions.js`, using `@wordpress/components` `SlotFillProvider` / `createSlotFill` + lightweight JS registries on `window.BatonStudio`):

* **`WorkflowInspector`** — collapsible `PanelBody` sections in the Workflow tab (e.g. future Schedules, Webhooks, Retention).
* **`StepInspector`** — collapsible `PanelBody` sections in the Step tab (e.g. future Retries, Error Handling, Conditions).
* **`Channels`** — declarative channel descriptors (`slug`, `label`, `help`, `snippet`, `status`, `active`) rendered as unified toggle cards in the Workflow Inspector.
* **`ConsoleTabs`** — tabs in the bottom Dev Console (`run` is built-in; `saved-values` registers through the same API so persistence/o11y can be extracted or extended without touching the core shell).
* **`HeaderActions`** — optional actions in the top Studio bar (e.g. Versions, Export/Import).
