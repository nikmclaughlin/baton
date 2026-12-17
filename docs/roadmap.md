# Baton roadmap

Re-sequenced 2026-10-13: **B-series (engine) first, E-series (editor polish) deferred.**
Rationale: keep momentum on functional capability (persistence, external execution, scheduling).
The editor is a fiddly time-sink; do it once there are functional backend pieces in hand to play with.

## Order

1. **H0 — merge `test-coverage` → `main`** *(done — PR #1)*
2. **B1 — workflow output persistence** *(done — PR #4)*
3. **B2 — external execution (REST)** *(done — PR #8; spec: `docs/b2-external-execution.md`)*
4. **B3 — WP-CLI + Command Palette** *(done — PR #12, PR #14)*
5. **B4 — MCP external execution** *(PR #15 — completes Free v1 execution surfaces)*
   - Per-workflow opt-in MCP tools (`baton_run_workflow_{id}`) via the canonical WordPress MCP Adapter (`WordPress/mcp-adapter`), admin-only listing and execution, silent no-op when inactive.
   - **Free vs. Pro boundary:** Baton Free = Compose & Run Anywhere (visual editor, saved values/logs, and on-demand execution via Admin, Command Palette, REST, WP-CLI, and MCP run). Everything that turns Baton into unattended automation or agentic workflow authoring (ActionScheduler scheduling, webhooks/event triggers, conditionals/retries, MCP authoring tools) belongs in Pro.
6. **Beta outreach & feedback** — put Free v1 in front of external users before locking the Pro wedge and billing funnel.
7. **Pro wedge — ActionScheduler scheduling + two-plugin boundary / billing** (needs B1 only; sequence with beta feedback).
8. **WordPress.org release** — pending slug/distribution decision (docs/TODO-wordpress-org-svn-deploy.md).
9. **E1+E2 — canvas overhaul** (docs/canvas-overhaul-plan.md) — deferred until B-side momentum pauses or the urge to fiddle returns.
   - E1 (#3): chain reordering via node drag. E2 (#4): mapping auto-suggest via ComboboxControl.
   - Editor changes → always `npm run build` + commit `build/`.

## Floaters

- **W1 code snippet nodes** — engine-side, anytime, gated on security review.
- **DAG** — deferred until designed as its own doc; linear chain = degenerate DAG, so boundary work survives a future engine.

## Locked principles

- Workflow definition is the single source of truth; the canvas is a view, not a format.
- Persistence keyed by step ID; boundary code speaks only in workflow IDs and step IDs — never hardcode `previous` as a mapping source.
- Grouped ability lists: native `<select>` + `<optgroup>`; `SelectControl` only for flat lists.
- WP 6.9 gate: `wp_register_ability` only during `wp_abilities_api_init`; ability appears on the NEXT request after save; tests use `setExpectedIncorrectUsage`.