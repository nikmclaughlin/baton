# Baton — UI Materials & Studio Patterns Guide

This guide documents Baton's **visual materials** (semantic CSS tokens) and **repeatable Studio UI patterns**. Follow it whenever adding or modifying UI across `src/editor/*` and `assets/*.css`, alongside [docs/design-principles.md](design-principles.md) and the Visual Self-QA protocol in [AGENTS.md](../AGENTS.md).

---

## 1. Semantic CSS Tokens (`assets/tokens.css`)

**Single source of truth:** All `--baton-*` design tokens live in [assets/tokens.css](../assets/tokens.css), registered as `baton-tokens` and enqueued as a dependency of `baton-admin` (`includes/admin/class-admin.php`). Because `baton-editor` depends on `baton-admin` and `baton-editor-build` (`build/style-index.css`) depends on `baton-editor`, every Baton screen — **Tools → Baton** list, Run Viewer, Edit Workflow Studio, and WordPress portals (`Modal`, `Popover`, `Snackbar`) — receives the full token set automatically.

### Non-Negotiable Rules

1. **No raw hex colors outside `assets/tokens.css`.**
   Enforced by [`.stylelintrc.json`](../.stylelintrc.json) (`"color-no-hex": true` with an override scoped strictly to `assets/tokens.css`) and [`tests/js/css-tokens.test.mjs`](../tests/js/css-tokens.test.mjs).
2. **Every `var(--baton-...)` must resolve; zero orphan tokens.**
   `npm run test:js` (`tests/js/css-tokens.test.mjs`) statically scans `src/`, `assets/`, and `includes/` to reject undefined `var(--baton-...)` references and unused declarations in `assets/tokens.css`.
3. **Interactive accents anchor to WordPress admin theme colors.**
   `--baton-accent`, `--baton-accent-hover`, `--baton-accent-wash`, and `--baton-accent-ring` read from `--wp-admin-theme-color`, `--wp-admin-theme-color-darker-10`, and `--wp-admin-theme-color--rgb` on both `:root` and `body` (so `body.admin-color-*` schemes and `:root` overrides both propagate). Use `--baton-accent*` for focus rings, active tabs, selected borders, links, and interactive hover states; use `--baton-info*` for semantic blue badges/chips (`Idempotent`, `Wired`, `Templated`, `Save`, `Running`) so status semantics remain stable across color schemes.
4. **Translucent tints use `color-mix()` or token washes.**
   Prefer `var(--baton-accent-wash)` / `var(--baton-accent-ring)` or `color-mix(in srgb, var(--baton-...) XX%, transparent)` instead of hardcoded `rgba(...)` literals in consumer CSS.

### Token Categories

| Category | Core Tokens | Typical Usage |
|----------|-------------|---------------|
| **Surfaces** | `--baton-surface`, `--baton-surface-subtle`, `--baton-surface-muted`, `--baton-surface-alt`, `--baton-surface-hover`, `--baton-surface-inverse`, `--baton-surface-inverse-hover` | Cards, panels, inset code/form panes, pressed icon toggles |
| **Borders** | `--baton-border-subtle`, `--baton-border-soft`, `--baton-border`, `--baton-border-strong`, `--baton-border-control` | Hairlines, panel dividers, cards, form controls |
| **Text** | `--baton-text`, `--baton-text-secondary`, `--baton-text-muted`, `--baton-text-subtle`, `--baton-text-disabled`, `--baton-text-inverse` | Headings, body copy, help text, placeholders, drag grips |
| **Interactive Accent** | `--baton-accent`, `--baton-accent-hover`, `--baton-accent-surface`, `--baton-accent-surface-hover`, `--baton-accent-wash`, `--baton-accent-ring` | Focus rings, active tabs, selected nodes/wires, links, hover fills |
| **Status: Success** | `--baton-success`, `--baton-success-text`, `--baton-success-surface`, `--baton-success-surface-hover`, `--baton-success-border` | Passed runs, active channel pills, inline resolved messages |
| **Status: Warning** | `--baton-warning`, `--baton-warning-strong`, `--baton-warning-text`, `--baton-warning-surface`, `--baton-warning-surface-hover`, `--baton-warning-border` | Dirty dot, pre-run missing inputs, loop mismatches, warning banners |
| **Status: Error** | `--baton-error`, `--baton-error-text`, `--baton-error-text-strong`, `--baton-error-surface`, `--baton-error-border` | Failed steps/wires, missing required fields, destructive actions |
| **Status: Info** | `--baton-info`, `--baton-info-text`, `--baton-info-surface`, `--baton-info-surface-hover`, `--baton-info-border` | Wired/templated badges, running status pills, saved-output chips |
| **Safety Annotations** | `--baton-badge-readonly-*`, `--baton-badge-destructive-*`, `--baton-badge-idempotent-*`, `--baton-badge-open-world-*` | Ability safety pills (`#19`) on Canvas, Stack, Inserter, and Inspector |
| **Loop Containers** | `--baton-loop-accent`, `--baton-loop-accent-strong`, `--baton-loop-bg`, `--baton-loop-surface`, `--baton-loop-border`, `--baton-loop-border-soft` | Loop frames, badges, breadcrumbs, and iteration trace cards (`#5`) |
| **Canvas, Edges & Ports** | `--baton-canvas-bg`, `--baton-canvas-dot`, `--baton-canvas-drop-bg`, `--baton-edge-stroke*`, `--baton-port-*` | Freeform canvas backdrop, dot grid, wires, connection ports |
| **Dev Console** | `--baton-console-bg`, `--baton-console-bar-bg`, `--baton-console-bar-hover`, `--baton-console-input-bg`, `--baton-console-code-bg` | Bottom console chrome, tab bar, input pane, JSON `<pre>` blocks |
| **Elevation Shadows** | `--baton-shadow-sm`, `--baton-shadow-md`, `--baton-shadow-lg` | Resting nodes, selected nodes, drag previews |

---

## 2. Repeatable Studio UI Patterns

### 1. Status Pills & Safety Annotation Badges
* **Components:** `AbilityAnnotationBadges` (`src/editor/components.js`), `RunBadge` / `ValidationBadge` (`src/editor/NodeView.js`), status pills in `Shell.js` & `ConsoleDrawer.js`.
* **Classes:**
  * Safety pills: `.baton-annotation-badges` + `.baton-annotation-badge` with modifiers `--readonly`, `--destructive`, `--idempotent`, `--open-world`, plus `--mini` for compact Canvas/Inserter rows.
  * Run badges: `.baton-node__run-badge` with `--ok`, `--warn`, `--error`, `--prewarn`.
  * Header/Console pills: `.baton-studio__channel-pill`, `.baton-console__status-pill` (`is-ok`, `is-fail`, `is-running`), `.baton-console__warn-pill`, `.baton-console__loop-pill`.
  * Schema field state pills: `.baton-schema-badge` (`--wired`, `--missing`, `--templated`, `--overridden`).
* **Rule:** Always pair tinted surfaces (`-surface`) with matching `-border` and high-contrast `-text` tokens so pills stay legible on both white and muted backgrounds.

### 2. Diagnostic Banners & Guided Fixes
* **Components:** `MappingLoopWarning`, `StepLoopWarning` (`src/editor/components.js`), `StepLoopActionRow` (`src/editor/ConsoleDrawer.js`), pre-run missing banners in `App.js` and `SchemaInputForm.js`.
* **Classes:** `.baton-mapping-warning`, `.baton-filter-node__warning`, `.baton-step-card__missing-banner`, `.baton-schema-form__validation-banner`, `.baton-schema-form__collision-banner`, `.baton-console__inline-err`, `.baton-console__inline-warn`, `.baton-console__inline-resolved`.
* **Rule:** Follow *Diagnostics & Guided Fixes* in [docs/design-principles.md](design-principles.md): 3px left accent stripe (`--baton-warning` or `--baton-error`), plain-English copy, action buttons directly inside the destination/failed-step block (never duplicate banners), and swap to `.baton-console__inline-resolved` (`--baton-success-text`) once resolved.

### 3. Contextual Inspector Sections & Tabs
* **Components:** `Inspector` (`src/editor/Inspector.js`), `SchemaInputForm` (`src/editor/SchemaInputForm.js`), `FieldPathPicker` (`src/editor/FieldPathPicker.js`), extension slots `WorkflowInspector` & `StepInspector` (`src/editor/extensions.js`).
* **Classes:** `.baton-studio-inspector`, `.baton-studio-inspector__tabs`, `.baton-studio-inspector__tab` (`is-active`), `.baton-inspector__panels`, `.baton-inspector__field`, `.baton-inspector__label`, `.baton-inspector__help`, `.baton-inspector__copy-chip`.
* **Rule:** Wrap logical groups in WordPress `<PanelBody>` inside `.baton-inspector__panels`. Active tabs use `--baton-accent` text + 2px bottom border. Use `FieldPathPicker` for nested schema paths, `ComboboxControl` for long flat lists (`> 6`), and `SelectControl` for short enums.

### 4. External Channel Cards
* **Components:** `registerBuiltInChannels` (`src/editor/channels.js`), rendered in `WorkflowTab` (`src/editor/Inspector.js`) via the `Channels` extension seam.
* **Classes:** `.baton-channel-list`, `.baton-channel-card` (`is-enabled`), `.baton-channel-card__desc`, `.baton-channel-card__snippets`, `.baton-channel-card__snippet-label`, `.baton-channel-card__note` (`--warning`).
* **Rule:** Disabled cards sit on `--baton-surface-muted` with `--baton-border`; enabled cards lift to `--baton-surface` with `--baton-accent` border and expose copyable snippets via `CopyChip` (`.baton-inspector__copy-chip`).

### 5. Node & Loop Container Chrome (Canvas & Stack)
* **Components:** `CanvasInputNode`, `CanvasStepNode`, `CanvasLoopFrame`, `PortHandle`, `CanvasEdgePath`, `CanvasEdgeLabel` (`src/editor/NodeView.js`); `StepCard`, `DataFilterNode`, `LoopContainerCard` (`src/editor/App.js`).
* **Classes:**
  * Ability & Input nodes: `.baton-compact-node` (`--input`, `is-selected`, `is-dragging`, `has-missing-input`), `.baton-compact-node__top`, `.baton-compact-node__kicker`, `.baton-compact-node__title`, `.baton-compact-node__slug`, `.baton-compact-node__chip` (`--loop`, `--filter`, `--warn`).
  * Loop Containers: `.baton-loop-frame` (`is-selected`, `is-drop-target`), `.baton-loop-frame__header`, `.baton-loop-frame__entry-bar`, `.baton-loop-frame__footer`, `.baton-stack-loop-card`, `.baton-inspector__loop-breadcrumb`.
  * Edges & Ports: `.baton-freeform__edge` (`is-selected`, `is-loop-mismatch`, `is-loop-fail`), `.baton-edge-chip` (`--empty`, `--warn`, `--fail`), `.baton-canvas-port` (`--in`, `--out`, `data-connect="source|candidate|target"`).
* **Rule:** Standard step cards use a 3px `--baton-accent` top stripe (escalating to `--baton-warning` when required inputs are missing); Loop Containers use the `--baton-loop-*` purple family across Canvas, Stack, Inspector, and Console so iteration scope is recognizable at a glance.

### 6. Bottom Dev Console Drawer
* **Components:** `ConsoleDrawer`, `RunConsoleTab`, `RunOutputPane`, `ConsoleStepTraceItem` (`src/editor/ConsoleDrawer.js`), plus modular tabs via `ConsoleTabs` (`src/editor/modules/saved-values-tab.js`).
* **Classes:** `.baton-console` (`is-open`), `.baton-console__resize-handle`, `.baton-console__bar`, `.baton-console__tabs`, `.baton-console__tab` (`is-active`), `.baton-console__run-split`, `.baton-console__summary` (`is-ok`, `is-fail`), `.baton-console__step` (`is-ok`, `is-fail`, `--loop`), `.baton-console__loop-iterations`, `.baton-console__pre`.
* **Rule:** Keep the bar collapsed by default to 36px on `--baton-console-bar-bg`, with status pills and zoom/fit/arrange controls on the right. Step traces use 3px left status borders (`--baton-success`, `--baton-error`, or `--baton-loop-accent`) and scrollable `<pre>` blocks on `--baton-console-code-bg`.

### 7. Empty States, Toolbars & Primary / Secondary Actions
* **Components:** WordPress `@wordpress/components` `<Button>` (`variant="primary"`, `variant="secondary"`, `variant="tertiary"`, `isDestructive`), compact console/inspector utility buttons, and placeholder copy across `Shell.js`, `NodeView.js`, `ConsoleDrawer.js`, and `includes/admin/class-admin.php`.
* **Classes:** `.baton-studio__header`, `.baton-studio__icon-btn` (`is-pressed`), `.baton-console__pane-btn` (`is-destructive`), `.baton-console__link-btn`, `.baton-canvas-palette__empty`, `.baton-console__placeholder`, `.baton-loop-frame__empty`, `.baton-stack-loop__empty`, `.baton-list-toolbar`.
* **Rule:** Keep **one** primary action per region (`Save` in the top bar; `Add Workflow` on the List screen; `Run` in the Console input pane). Use WordPress `<Button>` variants for standard actions, reserve `.is-destructive` / `--baton-error-text` strictly for irreversible deletes/clears, and render empty-state messages in `--baton-text-muted` (11.5px–12.5px) rather than loud callout boxes.
