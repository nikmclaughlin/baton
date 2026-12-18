# Telemetry Implementation Handoff (Alpha → Beta → WordPress.org)

**Status:** Ready to implement on branch `telemetry` (branched from `main` at `d9c710a`)
**Owner:** Nik
**Related Notion Plan:** [Launch & Outreach Plan — Alpha → Beta → Pro](https://app.notion.com/p/4398bb1d1b4f81b28f2eee3c9db20df2)

---

## 1. Objective & Design Decisions

Add lightweight, anonymous, zero-PII product telemetry to **Baton Free** backed by a **Convex HTTP Action** so we get real usage data during Private Alpha and Open Beta without coupling Free to the Freemius SDK.

### Locked Decisions
1. **Custom telemetry in Free (not Freemius SDK):** Keeps the two-plugin Free/Pro boundary clean, avoids the heavy Freemius activation connect screen for WP dev testers, and captures Baton-specific product signals Freemius doesn't track (execution channels, ability namespaces, editor mode, workflow shapes).
2. **Backend: Convex (Free Starter tier):** Permanent `$0/mo` (1M function calls/mo, 0.5 GB DB storage, 1 GB/mo DB I/O), built-in HTTP Actions (`POST /telemetry`), and a live data dashboard without building an admin UI.
3. **Alpha default-on → Beta / `.org` strict opt-in (1-line flip):**
   - Store consent as a 3-state option `baton_telemetry_consent`: `'opted_in' | 'opted_out' | 'unset'`.
   - Controlled by a single constant `Baton_Telemetry::DEFAULT_ENABLED`:
     - **Private Alpha (`true`):** Active while `'unset'`, paired with a transparent, dismissible Tools → Baton notice and a 1-click opt-out toggle.
     - **Open Beta & WordPress.org (`false`):** Completely inert while `'unset'` (zero outbound requests until explicit opt-in), and the same UI card flips to an explicit opt-in prompt.
4. **Hybrid Milestone + Throttled Heartbeat triggers:** Weekly-only WP-Cron misses ephemeral Playground tabs and short-lived LocalWP/Studio dev sites. Firing once on key activation milestones + a 24h throttled activity ping + weekly WP-Cron covers both 15-minute local tests and long-lived production sites.
5. **WordPress.org Guideline 7 & 11 compliance from day 1:**
   - UI notice/toggle scoped strictly to **Tools → Baton** (`tools.php?page=baton`), never site-wide `admin_notices`.
   - Zero PII, zero site URLs, zero admin emails, zero workflow titles, zero step input/output values.
   - Clean `uninstall.php` teardown + `== External Services ==` disclosure in `readme.txt`.

---

## 2. Architecture Overview

### Part A — Convex Backend (`baton-telemetry`, separate tiny repo/project)

Keep the ingest backend outside the plugin repo (tiny standalone Convex project):

1. **`convex/schema.ts`** — Two tables:
   - `telemetryEvents`: append-only event log (`siteId`, `event`, `schemaVersion`, `env`, `batonVersion`, `wpVersion`, `phpVersion`, `payload`, `receivedAt`). Indexed by `by_site` (`siteId`), `by_event` (`event`), `by_received` (`receivedAt`).
   - `sites`: upserted latest snapshot per `siteId` (`siteId`, `env`, `batonVersion`, `wpVersion`, `phpVersion`, `abilitiesCount`, `abilityNamespaces`, `mcpAdapterActive`, `workflowCount`, `avgSteps`, `editorMode`, `runsByChannel`, `exposedByChannel`, `milestonesSeen`, `firstSeenAt`, `lastSeenAt`). Indexed by `by_siteId` (`siteId`).
   - *Why both tables:* `telemetryEvents` gives the Alpha activation funnel; `sites` gives an instant live dashboard of unique installs, active namespaces, and channel adoption in Convex's Data tab with zero custom frontend.

2. **`convex/http.ts`** — `httpRouter()` exposing `POST /telemetry` and `OPTIONS /telemetry`:
   - CORS headers (`Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: POST, OPTIONS`, `Access-Control-Allow-Headers: Content-Type`) so WordPress Playground can POST cleanly.
   - Guard payload size (`<= 8192` bytes) and `Content-Type: application/json`.
   - Validate required fields (`schema_version === 1`, UUID-like `site_id`, allow-listed `event` and `env`) and drop any unexpected keys before calling `ctx.runMutation(internal.telemetry.recordPing, ...)`.
   - Return `204 No Content` on success, `400` on invalid shape.

3. **`convex/telemetry.ts`** — `internalMutation('recordPing')`:
   - Inserts row into `telemetryEvents`.
   - Upserts `sites` record keyed by `siteId` (merging `milestonesSeen` set and updating `lastSeenAt`).

4. **Production endpoint:** Deploy Convex prod and capture `https://<deployment>.convex.site/telemetry`.

---

### Part B — WordPress Plugin (`baton`)

Follow existing `baton` conventions: `declare( strict_types=1 );`, PHP 7.4+ compatible, WordPress coding standards (`npm run check`), PHPStan clean, and PHPUnit coverage (`npm run test:php`).

#### 1. New Class: `includes/class-telemetry.php` (`Baton_Telemetry`)
Require in `baton.php` and register in `Baton_Plugin::init()`.

- **Constants:**
  - `public const DEFAULT_ENABLED = true;` *(flip to `false` for Open Beta / `.org`)*
  - `public const ENDPOINT = 'https://<deployment>.convex.site/telemetry';`
  - `public const OPTION_CONSENT = 'baton_telemetry_consent';` (`'opted_in' | 'opted_out' | 'unset'`)
  - `public const OPTION_SITE_ID = 'baton_telemetry_id';`
  - `public const OPTION_MILESTONES = 'baton_telemetry_milestones';`
  - `public const OPTION_COUNTERS = 'baton_telemetry_counters';` (`runs_by_channel` counts + last known `editor_mode`)
  - `public const TRANSIENT_LAST_PING = 'baton_telemetry_last_ping';` (24h TTL)
  - `public const CRON_HOOK = 'baton_telemetry_heartbeat';`

- **Consent & Kill-Switches (`is_enabled(): bool`):**
  1. `false` if `defined( 'BATON_DISABLE_TELEMETRY' ) && BATON_DISABLE_TELEMETRY`
  2. `false` if `(bool) apply_filters( 'baton_telemetry_disabled', false )`
  3. `false` if `'' === self::get_endpoint()` (filterable via `baton_telemetry_endpoint`, overridable via `BATON_TELEMETRY_ENDPOINT` constant)
  4. Consent option (`get_option( self::OPTION_CONSENT, 'unset' )`):
     - `'opted_in'` → `true`
     - `'opted_out'` → `false`
     - `'unset'` → `self::DEFAULT_ENABLED`

- **Environment Classification (`detect_environment(): string` — local only, never sends URL):**
  - `'playground'` if `defined( 'WP_PLAYGROUND' )` or host matches `playground.wordpress.net` (or SQLite + `127.0.0.1` Playground pattern).
  - Else check `wp_get_environment_type()`: `'local'` / `'development'` → `'local'`, `'staging'` → `'staging'`, `'production'` → check local host suffix (`.local`, `.test`, `localhost`, `127.0.0.1`) → `'local'`, else `'production'`.

- **Allow-Listed Payload (`build_snapshot( string $event, array $event_meta = array() ): array`):**
  ```json
  {
    "schema_version": 1,
    "site_id": "550e8400-e293-41d4-a716-446655440000",
    "event": "first_run_completed",
    "env": "local",
    "baton_version": "0.6.0-alpha",
    "wp_version": "6.9",
    "php_version": "8.3",
    "abilities_count": 18,
    "ability_namespaces": ["baton", "core", "woocommerce"],
    "mcp_adapter_active": true,
    "workflow_count": 3,
    "avg_steps": 2.3,
    "uses_loops": true,
    "uses_filters": true,
    "uses_utilities": ["baton/save-state", "baton/log"],
    "uses_nesting": false,
    "exposed_by_channel": { "rest": 1, "cli": 1, "mcp": 0 },
    "runs_by_channel": { "admin": 4, "palette": 1, "rest": 0, "cli": 2, "mcp": 0 },
    "editor_mode": "canvas",
    "event_meta": { "status": "success", "channel": "admin", "step_count": 3 }
  }
  ```
  - **Hard privacy rules:**
    - `php_version` and `wp_version`: major.minor only (`PHP_MAJOR_VERSION . '.' . PHP_MINOR_VERSION`).
    - `ability_namespaces`: substring before `/` only, sorted, deduplicated, capped at 50 entries.
    - Never include `home_url()`, `site_url()`, admin email, post titles, step inputs/outputs, or raw error messages (only short allow-listed `WP_Error` codes).

- **Triggers (3 Layers):**
  1. **Activation / Opt-in:**
     - `Baton_Plugin::activate()`: schedule weekly `baton_telemetry_heartbeat` cron; record `'activated'` milestone (only sends if `is_enabled()`).
     - Switching consent to `'opted_in'`: schedule cron if missing and fire `'opted_in'` milestone immediately.
     - Switching consent to `'opted_out'` or `Baton_Plugin::deactivate()`: unschedule cron.
  2. **One-Time Activation Milestones (`record_milestone( string $milestone, array $event_meta = array() )`):**
     - `first_workflow_saved`: workflow saved with `>= 1` step.
     - `first_run_completed`: first workflow run (`event_meta`: `status`, `channel`, `step_count`, optional `error_code`).
     - `first_external_exposed`: first time any workflow saves non-empty `_baton_external_surfaces` (`event_meta`: `surfaces`).
     - `first_external_run`: first run where channel is `'palette' | 'rest' | 'cli' | 'mcp'` (`event_meta`: `channel`).
     - `editor_mode_switched`: first time user toggles between `'canvas'` and `'stack'` (`event_meta`: `to`).
     - Skip silently if `$milestone` is already in `baton_telemetry_milestones` or `! is_enabled()`.
  3. **Throttled Activity Heartbeat (`maybe_send_heartbeat()`):**
     - Called on save/run when no milestone fired; checks `get_transient( self::TRANSIENT_LAST_PING )`. If expired, sets 24h transient and queues `'heartbeat'` snapshot.
     - Weekly WP-Cron hook (`baton_telemetry_heartbeat`) calls the same method for unattended CLI/REST/MCP sites.

- **Non-Blocking Transport:**
  - Queue at most one payload per request in memory (preferring a milestone event over `'heartbeat'`), and flush on WordPress `shutdown` hook via:
    ```php
    wp_remote_post(
        $endpoint,
        array(
            'timeout'     => 1,
            'blocking'    => false,
            'redirection' => 0,
            'headers'     => array( 'Content-Type' => 'application/json' ),
            'body'        => wp_json_encode( $payload ),
        )
    );
    ```
  - Never blocks workflow saves/runs; silently ignores offline/network failures.

#### 2. Hook Integration Points in Existing Classes
Keep telemetry decoupled via lightweight hooks (or direct static calls matching `Baton_External_Execution` style):
- `includes/class-plugin.php`:
  - `init()`: call `Baton_Telemetry::register()` and `Baton_Telemetry_Notice::register()`.
  - `activate()`: call `Baton_Telemetry::on_activate()`.
  - `deactivate()`: call `Baton_Telemetry::on_deactivate()`.
- `includes/admin/class-admin.php`:
  - `persist_workflow()`: call `Baton_Telemetry::on_workflow_saved( $post_id, $definition, $surfaces )`.
- `includes/class-rest-controller.php`:
  - `handle_run()`: call `Baton_Telemetry::on_workflow_run( $trigger, $report )` (`trigger` is `'admin'` or `'palette'`).
  - Add lightweight admin-only route `POST /baton/v1/telemetry/editor-mode` (`manage_options`) called when the React editor switches between `canvas` and `stack` (updates `editor_mode` counter + fires `editor_mode_switched` milestone).
- `includes/class-external-execution.php`:
  - `log_rest_run()`, `log_cli_run()`, `log_mcp_run()`: call `Baton_Telemetry::on_workflow_run( $trigger, $report_or_outcome )`.

#### 3. New Admin UI Class: `includes/admin/class-telemetry-notice.php` (`Baton_Telemetry_Notice`)
Model directly on `includes/admin/class-migration-notice.php` (`manage_options` + nonce-gated GET action + pure testable `handle_action()` method), **strictly scoped to Tools → Baton (`tools.php` + `page=baton`)**:
- **When `consent === 'unset'` and `DEFAULT_ENABLED === true` (Alpha):**
  - Subtle `notice-info` card on Tools → Baton:
    > **Alpha telemetry is active.** Baton sends anonymous usage snapshots (WP/PHP version, ability namespaces, workflow counts, and execution channels — never site URLs, emails, or workflow data) to help shape v1. `[Got it]` `[Turn off]`
  - `Got it` sets `opted_in`; `Turn off` sets `opted_out`.
- **When `consent === 'unset'` and `DEFAULT_ENABLED === false` (Beta / `.org`):**
  - Same card copy, switched to explicit opt-in:
    > **Help improve Baton?** Share anonymous usage snapshots (WP/PHP version, ability namespaces, workflow counts, and execution channels — never site URLs, emails, or workflow data). `[Allow]` `[No thanks]`
- **Persistent toggle:** Add a subtle inline footer control on Tools → Baton (`Anonymous telemetry: On [Turn off]` / `Off [Turn on]`) so admins can change their mind anytime.

#### 4. Cleanup, Playground & Docs Updates
- `uninstall.php`: delete options `baton_telemetry_consent`, `baton_telemetry_id`, `baton_telemetry_milestones`, `baton_telemetry_counters`; delete transient `baton_telemetry_last_ping`; call `wp_clear_scheduled_hook( 'baton_telemetry_heartbeat' )`.
- `blueprint.json`: add `"features": { "networking": true }` so Playground can send pings to Convex.
- `readme.txt`: add `== External Services ==` section disclosing the Convex endpoint URL, collected fields, trigger cadence, opt-out control, and privacy policy URL (`https://batonwp.com/privacy`).
- `docs/wordpress-org-review.md`: update Guideline 7 notes (and verify `DEFAULT_ENABLED = false` check is added to the pre-`.org` release checklist!).

---

## 3. Testing & Verification Plan

Create `tests/php/Test_Telemetry.php` using WordPress's `pre_http_request` filter to capture outbound payloads without hitting the network:

- [ ] `DEFAULT_ENABLED` behavior: `'unset'` sends when `true`, sends **zero requests** when `false` (test via filter or subclass seam).
- [ ] `opted_out` sends **zero requests** across activate, save, run, and cron.
- [ ] `BATON_DISABLE_TELEMETRY` / `baton_telemetry_disabled` filter blocks all sends.
- [ ] Each activation milestone (`first_workflow_saved`, `first_run_completed`, `first_external_exposed`, `first_external_run`, `editor_mode_switched`) fires at most once.
- [ ] 24h transient throttles repeated heartbeats; cron hook sends when expired.
- [ ] **Privacy assertion test:** Create a workflow with a sensitive title, URL-like step inputs, and admin email; assert serialized JSON payload contains **none** of `home_url()`, admin email, workflow title, or step input/output strings, and `ability_namespaces` contains prefixes only.
- [ ] `Baton_Telemetry_Notice::handle_action()` rejects missing `manage_options` and invalid nonces, and cleanly flips `opted_in` / `opted_out`.
- [ ] `uninstall.php` removes all telemetry options, transients, and scheduled cron events.
- [ ] `npm run check` (PHP lint, PHPCS, PHPStan, ESLint) passes cleanly.
- [ ] `npm run test:php` passes cleanly.
- [ ] Manual smoke test: verify real ping arrives in Convex dashboard from both local wp-env and WordPress Playground.

---

## 3a. Implementation Decisions (resolved before build-out — these override §2 where they differ)

- **Branch:** `telemetry` was rebased onto `main` at `d20f17e` (canvas-overhaul already merged), so the editor-mode wiring targets the new Studio `src/editor/Shell.js`.
- **Endpoint (deployed 2026-12-17):** `Baton_Telemetry::ENDPOINT` is the prod Convex HTTP action `https://determined-guineapig-379.convex.site/telemetry` (project `nik-mclaughlin:baton-telemetry`, dev deployment `neighborly-perch-471`; the ingest backend lives in the separate `baton-telemetry` repo). `BATON_TELEMETRY_ENDPOINT` / the `baton_telemetry_endpoint` filter still overrides it; the PHPUnit bootstrap defines `BATON_TELEMETRY_ENDPOINT` as `''` so tests and CI never send real pings, and `Test_Telemetry` opts in per test via the filter.
- **Default-enabled test seam:** `get_default_enabled()` returns `(bool) apply_filters( 'baton_telemetry_default_enabled', self::DEFAULT_ENABLED )`; `is_enabled()` uses that for `'unset'`.
- **Inert means inert:** while `! is_enabled()`, no outbound requests, no site-ID generation, and no counter, milestone, or transient writes.
- **Editor-mode vocabulary:** the code uses `'node' | 'stack'` (`baton_editor_mode`, `localStorage`, `?view=`). Telemetry reports `'canvas' | 'stack'`. The REST route accepts `node | canvas | stack` and normalizes `node` → `canvas`. Store the last-known mode in `OPTION_COUNTERS['editor_mode']`, defaulting to `'canvas'`.
- **Error codes:** runner reports carry only translated messages, never codes, so `event_meta` sends `status` (`success | error`), `channel`, and `step_count` (`count( $report['steps'] )`), and **never** `error` text or `error_code`.
- **Run channel counting:** `runs_by_channel` keys are exactly `admin, palette, rest, cli, mcp`. `Baton_Rest_Controller::handle_run()` calls `on_workflow_run( 'palette' === $trigger ? 'palette' : 'admin', $report )`. `Baton_External_Execution::log_rest_run/log_cli_run/log_mcp_run` call `on_workflow_run( 'rest'|'cli'|'mcp', $report )`. `log_palette_run()` does **not** call telemetry, to avoid double counting.
- **Workflow shape signals** (computed across published + draft `baton_workflow` posts from `Baton_Workflow_CPT::get_definition()`):
  - `uses_loops`: any step has a non-empty `loop.field`.
  - `uses_filters`: any step has non-empty `input_mappings`.
  - `uses_nesting`: any step ability starts with `baton/workflow-`.
  - `uses_utilities`: sorted, unique list of step abilities in `baton/save-output | baton/save-state | baton/load-output | baton/log`.
  - `exposed_by_channel`: counts of published workflows per surface from `_baton_external_surfaces`.
- **Version fields:** `baton_version` = `BATON_VERSION`; `wp_version` = major.minor of `get_bloginfo( 'version' )`; `php_version` = `PHP_MAJOR_VERSION . '.' . PHP_MINOR_VERSION`.
- **Transport seam:** `queue( array $payload )` keeps one payload per request (a milestone beats a heartbeat). The public `flush()` (hooked on `shutdown`) sends via `wp_remote_post` exactly as in §2, then clears the queue. Tests call `flush()` directly and capture with `pre_http_request`. Add a public static `reset_for_tests()` that clears the in-memory queue.
- **Notice scope:** render only on the Tools → Baton **list** screen (`tools.php?page=baton` without `action=edit`). The Studio edit screen is a full-viewport workspace, so no notices there. The persistent On/Off toggle also lives on the list screen. Action GET param: `baton_telemetry_action=opt_in|opt_out`, nonce action `baton_telemetry_consent`.
- **Consent setter:** `Baton_Telemetry::set_consent( string $consent )` validates against the 3 states, updates the option, and runs the schedule/unschedule + `opted_in` milestone side effects from §2.

## 4. Quick Decisions Before Starting Tomorrow Morning

1. **Branch order:** If `canvas-overhaul` merges to `main` first, rebase `telemetry` onto `main` before wiring the React editor-mode toggle (since `canvas-overhaul` refactors `src/editor/`).
2. **Convex project setup:** Spin up the `baton-telemetry` Convex project first so you have the live `https://<deployment>.convex.site/telemetry` URL ready to drop into `Baton_Telemetry::ENDPOINT`.
3. **Flip reminder for Open Beta / `.org`:** Change `Baton_Telemetry::DEFAULT_ENABLED` from `true` → `false` before announcing Open Beta publicly or submitting to WordPress.org.
