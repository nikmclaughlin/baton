<?php
/**
 * Anonymous, zero-PII usage telemetry for Baton.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Queues and sends anonymous, allow-listed usage snapshots to the telemetry
 * ingest endpoint (a Convex HTTP action, deployed separately from the plugin).
 *
 * Design per docs/telemetry-handoff.md §2 and §3a:
 *
 * - Consent is a three-state option (`baton_telemetry_consent`): opted-in,
 *   opted-out, or unset. While unset, `DEFAULT_ENABLED` decides (Alpha:
 *   true behind a transparent opt-out notice; WordPress.org/Open Beta: the
 *   constant is flipped to false and the plugin stays fully inert until an
 *   explicit opt-in). Runtime kill-switches: the BATON_DISABLE_TELEMETRY
 *   constant, the `baton_telemetry_disabled` filter, and an empty endpoint.
 * - Triggers: one-time activation milestones, a 24h-throttled activity
 *   heartbeat, and a weekly WP-Cron heartbeat for unattended sites.
 * - At most one payload is queued per request (a milestone beats a
 *   heartbeat) and it is sent non-blocking on shutdown via flush().
 * - Strict privacy: the payload is a fixed allow-listed shape — never site
 *   URLs, admin email, workflow titles, step inputs/outputs, or raw error
 *   text. Version fields are major.minor only and ability names are
 *   reduced to their namespace prefixes.
 */
final class Baton_Telemetry {

	/**
	 * Whether unset consent behaves as telemetry-on (Alpha). Flipped to
	 * false for Open Beta / WordPress.org so the plugin is inert until an
	 * explicit opt-in. Overridable at runtime via the
	 * `baton_telemetry_default_enabled` filter (test seam).
	 */
	public const DEFAULT_ENABLED = true;

	/**
	 * Telemetry ingest endpoint: the production Convex HTTP action of the
	 * baton-telemetry backend. An empty endpoint keeps the whole class
	 * inert — the BATON_TELEMETRY_ENDPOINT constant or the
	 * `baton_telemetry_endpoint` filter overrides it (the test bootstrap
	 * forces '' so tests and CI never send real pings; Test_Telemetry
	 * opts in per test via the filter).
	 */
	public const ENDPOINT = 'https://determined-guineapig-379.convex.site/telemetry';

	/**
	 * Consent option: 'opted_in' | 'opted_out' | 'unset'.
	 */
	public const OPTION_CONSENT = 'baton_telemetry_consent';

	/**
	 * Random site identifier option (lazy-generated UUID, autoload off).
	 */
	public const OPTION_SITE_ID = 'baton_telemetry_id';

	/**
	 * Milestones already recorded (once-only activation funnel events).
	 */
	public const OPTION_MILESTONES = 'baton_telemetry_milestones';

	/**
	 * Mutable counters: runs_by_channel counts and last known editor_mode.
	 */
	public const OPTION_COUNTERS = 'baton_telemetry_counters';

	/**
	 * Pending telemetry event queued for asynchronous WP-Cron dispatch
	 * (autoload off).
	 */
	public const OPTION_PENDING_EVENT = 'baton_telemetry_pending_event';

	/**
	 * Heartbeat throttle transient (24h TTL): only one activity-driven ping
	 * per site per day, plus the weekly cron heartbeat.
	 */
	public const TRANSIENT_LAST_PING = 'baton_telemetry_last_ping';

	/**
	 * Weekly WP-Cron hook that calls maybe_send_heartbeat() for unattended
	 * CLI/REST/MCP-driven sites.
	 */
	public const CRON_HOOK = 'baton_telemetry_heartbeat';

	/**
	 * Single-event WP-Cron hook that builds and dispatches a pending
	 * telemetry snapshot off the interactive request path.
	 */
	public const CRON_DISPATCH_HOOK = 'baton_telemetry_dispatch';

	/**
	 * Consent value: telemetry explicitly on.
	 */
	public const CONSENT_OPTED_IN = 'opted_in';

	/**
	 * Consent value: telemetry explicitly off.
	 */
	public const CONSENT_OPTED_OUT = 'opted_out';

	/**
	 * Consent value: no explicit choice (DEFAULT_ENABLED decides).
	 */
	public const CONSENT_UNSET = 'unset';

	/**
	 * Snapshot schema version sent with every payload.
	 */
	private const SCHEMA_VERSION = 1;

	/**
	 * Allow-listed event names; anything else is dropped silently.
	 */
	private const EVENTS = array(
		'activated',
		'opted_in',
		'first_workflow_saved',
		'first_run_completed',
		'first_external_exposed',
		'first_external_run',
		'editor_mode_switched',
		'heartbeat',
	);

	/**
	 * Allow-listed execution channels for run counting.
	 */
	private const CHANNELS = array(
		'admin',
		'palette',
		'rest',
		'cli',
		'mcp',
	);

	/**
	 * Maximum number of ability namespaces reported per snapshot.
	 */
	private const MAX_NAMESPACES = 50;

	/**
	 * The queued event for the current request (null when nothing is in
	 * flight) plus whether it is a milestone (milestones beat heartbeats).
	 * Snapshots are built lazily at dispatch time so interactive requests
	 * never invoke wp_get_abilities() or compute_workflow_shapes() eagerly.
	 *
	 * @var array{event: string, event_meta: array<string, mixed>, is_milestone: bool}|null
	 */
	private static $queued_event = null;

	/**
	 * Whether the queued event is a milestone event.
	 *
	 * @var bool
	 */
	private static $queued_is_milestone = false;

	/**
	 * In-memory run-counter deltas coalesced during a request and persisted
	 * once at shutdown (or via flush_counters()) to avoid per-run wp_options
	 * write contention.
	 *
	 * @var array<string, int>
	 */
	private static $pending_run_counts = array();

	/**
	 * Register hooks.
	 *
	 * Safe to call unconditionally: the flush hook and the cron callbacks
	 * no-op while telemetry is disabled.
	 */
	public static function register(): void {
		add_action( 'shutdown', array( self::class, 'flush' ) );
		add_action( self::CRON_HOOK, array( self::class, 'maybe_send_heartbeat' ) );
		add_action( self::CRON_DISPATCH_HOOK, array( self::class, 'dispatch_pending' ) );
	}

	/**
	 * Resolve the telemetry ingest endpoint.
	 *
	 * The BATON_TELEMETRY_ENDPOINT constant overrides the class default;
	 * the `baton_telemetry_endpoint` filter wins last. An empty result
	 * disables telemetry entirely.
	 *
	 * @return string Endpoint URL or '' when disabled.
	 */
	public static function get_endpoint(): string {
		$endpoint = self::ENDPOINT;

		if ( defined( 'BATON_TELEMETRY_ENDPOINT' ) ) {
			$endpoint = (string) constant( 'BATON_TELEMETRY_ENDPOINT' );
		}

		/**
		 * Filters the telemetry ingest endpoint.
		 *
		 * @param string $endpoint Endpoint URL ('' disables telemetry).
		 */
		$filtered = apply_filters( 'baton_telemetry_endpoint', $endpoint );

		return esc_url_raw( (string) $filtered, array( 'https' ) );
	}

	/**
	 * Default enabled state for unset consent (filter seam for tests and
	 * network-specific overrides).
	 *
	 * @return bool
	 */
	public static function get_default_enabled(): bool {
		/**
		 * Filters whether unset consent counts as telemetry-enabled.
		 *
		 * @param bool $enabled Default for 'unset' consent.
		 */
		return (bool) apply_filters( 'baton_telemetry_default_enabled', self::DEFAULT_ENABLED );
	}

	/**
	 * Whether telemetry may run for the current site and request.
	 *
	 * Kill-switch chain (first match wins):
	 * 1. BATON_DISABLE_TELEMETRY constant,
	 * 2. `baton_telemetry_disabled` filter,
	 * 3. empty endpoint,
	 * 4. consent (opted-out always off; unset falls back to
	 *    get_default_enabled()).
	 *
	 * @return bool
	 */
	public static function is_enabled(): bool {
		if ( defined( 'BATON_DISABLE_TELEMETRY' ) && (bool) constant( 'BATON_DISABLE_TELEMETRY' ) ) {
			return false;
		}

		/**
		 * Filters whether telemetry is disabled entirely.
		 *
		 * @param bool $disabled True to disable all telemetry.
		 */
		if ( (bool) apply_filters( 'baton_telemetry_disabled', false ) ) {
			return false;
		}

		if ( '' === self::get_endpoint() ) {
			return false;
		}

		switch ( self::get_consent() ) {
			case self::CONSENT_OPTED_IN:
				return true;
			case self::CONSENT_OPTED_OUT:
				return false;
			default:
				return self::get_default_enabled();
		}
	}

	/**
	 * Read the current consent state.
	 *
	 * @return string 'opted_in' | 'opted_out' | 'unset' (unknown stored
	 *                values normalize to 'unset').
	 */
	public static function get_consent(): string {
		$consent = get_option( self::OPTION_CONSENT, self::CONSENT_UNSET );

		if ( is_string( $consent ) && in_array( $consent, array( self::CONSENT_OPTED_IN, self::CONSENT_OPTED_OUT, self::CONSENT_UNSET ), true ) ) {
			return $consent;
		}

		return self::CONSENT_UNSET;
	}

	/**
	 * Store an explicit consent choice.
	 *
	 * Side effects on 'opted_in' (only while telemetry is enabled):
	 * schedule the weekly heartbeat cron if missing and record the
	 * 'opted_in' milestone. Side effects on 'opted_out': unschedule the
	 * heartbeat cron unconditionally (cleanup, not a telemetry write).
	 *
	 * @param string $consent 'opted_in' | 'opted_out' | 'unset'.
	 * @return bool True when the value was a valid consent state and stored.
	 */
	public static function set_consent( string $consent ): bool {
		if ( ! in_array( $consent, array( self::CONSENT_OPTED_IN, self::CONSENT_OPTED_OUT, self::CONSENT_UNSET ), true ) ) {
			return false;
		}

		update_option( self::OPTION_CONSENT, $consent, false );

		if ( self::CONSENT_OPTED_OUT === $consent ) {
			self::$queued_event        = null;
			self::$queued_is_milestone = false;
			self::$pending_run_counts  = array();
			delete_option( self::OPTION_PENDING_EVENT );
			wp_clear_scheduled_hook( self::CRON_HOOK );
			wp_clear_scheduled_hook( self::CRON_DISPATCH_HOOK );
			return true;
		}

		if ( self::CONSENT_OPTED_IN === $consent && self::is_enabled() ) {
			self::schedule_cron();
			self::record_milestone( 'opted_in' );
		}

		return true;
	}

	/**
	 * Get (lazily generating) this site's anonymous telemetry identifier.
	 *
	 * The UUID is random per install, contains nothing site-identifying,
	 * and is stored with autoload off so it never loads on unrelated
	 * requests.
	 *
	 * @return string UUID string.
	 */
	public static function get_site_id(): string {
		$existing = get_option( self::OPTION_SITE_ID, '' );

		if ( is_string( $existing ) && '' !== $existing ) {
			return $existing;
		}

		$site_id = wp_generate_uuid4();
		if ( ! add_option( self::OPTION_SITE_ID, $site_id, '', false ) ) {
			$reread = get_option( self::OPTION_SITE_ID, '' );
			if ( is_string( $reread ) && '' !== $reread ) {
				return $reread;
			}
			update_option( self::OPTION_SITE_ID, $site_id, false );
		}

		return $site_id;
	}

	/**
	 * Classify the environment for the snapshot (never the URL itself).
	 *
	 * @return string 'playground', 'local', 'staging', or 'production'.
	 */
	public static function detect_environment(): string {
		if ( defined( 'WP_PLAYGROUND' ) && WP_PLAYGROUND ) {
			return 'playground';
		}

		$host = self::current_host();

		if ( '' !== $host && false !== strpos( $host, 'playground.wordpress.net' ) ) {
			return 'playground';
		}

		if ( class_exists( 'WP_SQLite_Translator' ) && in_array( $host, array( 'localhost', '127.0.0.1' ), true ) ) {
			return 'playground';
		}

		switch ( wp_get_environment_type() ) {
			case 'local':
			case 'development':
				return 'local';
			case 'staging':
				return 'staging';
			default:
				// Production: treat obvious local dev hosts as local.
				if ( in_array( $host, array( 'localhost', '127.0.0.1' ), true ) || '.local' === substr( $host, -6 ) || '.test' === substr( $host, -5 ) ) {
					return 'local';
				}

				return 'production';
		}
	}

	/**
	 * Build the allow-listed snapshot payload for an event.
	 *
	 * Unknown events return an empty array (silently dropped by queue()).
	 * The shape is fixed: versions are major.minor, namespaces are
	 * prefixes only, and no workflow/user/site identifiers beyond the
	 * random site ID are ever included.
	 *
	 * @param string               $event      Event name (allow-listed).
	 * @param array<string, mixed> $event_meta Small, event-specific,
	 *                                          already-safe metadata
	 *                                          (status/channel/step_count,
	 *                                          surfaces, to).
	 * @return array<string, mixed> Snapshot payload (empty when invalid event).
	 */
	public static function build_snapshot( string $event, array $event_meta = array() ): array {
		if ( ! in_array( $event, self::EVENTS, true ) ) {
			return array();
		}

		$abilities = function_exists( 'wp_get_abilities' ) ? wp_get_abilities() : array();

		$namespaces = array();
		foreach ( $abilities as $ability ) {
			$name = '';
			if ( $ability instanceof WP_Ability ) {
				$name = $ability->get_name();
			} elseif ( is_array( $ability ) && isset( $ability['name'] ) && is_string( $ability['name'] ) ) {
				$name = $ability['name'];
			}

			$slash = strpos( $name, '/' );
			if ( ! is_int( $slash ) || 0 === $slash ) {
				continue;
			}

			$namespace = trim( substr( $name, 0, $slash ) );
			if ( '' === $namespace ) {
				continue;
			}

			$namespaces[ $namespace ] = true;
		}

		$namespaces = array_keys( $namespaces );
		sort( $namespaces, SORT_STRING );

		/**
		 * Optional allowlist of ability namespaces permitted in telemetry
		 * snapshots. Returning a non-empty array restricts reported namespaces
		 * to that allowlist (reducing private/agency plugin exposure).
		 *
		 * @param array<int, string>|null $allowed Null to keep all prefixes, or allowlist array.
		 */
		$allowed_namespaces = apply_filters( 'baton_telemetry_allowed_namespaces', null );
		if ( is_array( $allowed_namespaces ) ) {
			$namespaces = array_values( array_intersect( $namespaces, $allowed_namespaces ) );
		}

		$namespaces = array_slice( $namespaces, 0, self::MAX_NAMESPACES );

		$counters = self::get_counters();
		$shapes   = self::compute_workflow_shapes();

		$snapshot = array(
			'schema_version'     => self::SCHEMA_VERSION,
			'site_id'            => self::get_site_id(),
			'event'              => $event,
			'env'                => self::detect_environment(),
			'baton_version'      => defined( 'BATON_VERSION' ) ? (string) BATON_VERSION : '',
			'wp_version'         => self::major_minor_version( (string) get_bloginfo( 'version' ) ),
			'php_version'        => PHP_MAJOR_VERSION . '.' . PHP_MINOR_VERSION,
			'abilities_count'    => count( $abilities ),
			'ability_namespaces' => $namespaces,
			'mcp_adapter_active' => class_exists( 'Baton_Mcp_Integration' ) && Baton_Mcp_Integration::is_adapter_active(),
			'workflow_count'     => $shapes['workflow_count'],
			'avg_steps'          => $shapes['avg_steps'],
			'uses_loops'         => $shapes['uses_loops'],
			'uses_filters'       => $shapes['uses_filters'],
			'uses_utilities'     => $shapes['uses_utilities'],
			'uses_nesting'       => $shapes['uses_nesting'],
			'exposed_by_channel' => $shapes['exposed_by_channel'],
			'runs_by_channel'    => $counters['runs_by_channel'],
			'editor_mode'        => $counters['editor_mode'],
			'event_meta'         => $event_meta,
		);

		return $snapshot;
	}

	/**
	 * Record a one-time activation-funnel milestone.
	 *
	 * Skips silently (and writes nothing) when telemetry is disabled, the
	 * event is unknown, or the milestone was already recorded. Returns
	 * whether the milestone fired this call (used by on_workflow_* to
	 * decide whether the fallback heartbeat should attempt a send).
	 *
	 * @param string               $milestone Event name.
	 * @param array<string, mixed> $event_meta Event-specific safe metadata.
	 * @return bool True when the milestone was newly recorded this call.
	 */
	public static function record_milestone( string $milestone, array $event_meta = array() ): bool {
		if ( ! self::is_enabled() ) {
			return false;
		}

		if ( ! in_array( $milestone, self::EVENTS, true ) ) {
			return false;
		}

		// If the queue already holds a milestone for this request, leave
		// this one unseen so it can fire on a later request (a milestone
		// queued behind another milestone would otherwise be dropped and
		// lost forever).
		if ( null !== self::$queued_event && self::$queued_is_milestone ) {
			return false;
		}

		$seen = get_option( self::OPTION_MILESTONES, array() );

		if ( ! is_array( $seen ) ) {
			$seen = array();
		}

		if ( isset( $seen[ $milestone ] ) ) {
			return false;
		}

		$seen[ $milestone ] = 1;
		update_option( self::OPTION_MILESTONES, $seen, false );

		self::queue_event( $milestone, $event_meta, true );

		return true;
	}

	/**
	 * Maybe queue the throttled activity heartbeat.
	 *
	 * Sends at most one heartbeat per 24h (TRANSIENT_LAST_PING). Called by
	 * the on_workflow_* entry points when no milestone fired, and by the
	 * weekly CRON_HOOK for unattended sites.
	 */
	public static function maybe_send_heartbeat(): void {
		if ( ! self::is_enabled() ) {
			return;
		}

		if ( false !== get_transient( self::TRANSIENT_LAST_PING ) ) {
			return;
		}

		set_transient( self::TRANSIENT_LAST_PING, (string) time(), DAY_IN_SECONDS );

		self::queue_event( 'heartbeat', array(), false );
	}

	/**
	 * Plugin activation: schedule the weekly heartbeat cron and record the
	 * 'activated' milestone. No-ops while telemetry is disabled.
	 */
	public static function on_activate(): void {
		if ( ! self::is_enabled() ) {
			return;
		}

		self::schedule_cron();

		self::record_milestone( 'activated' );
	}

	/**
	 * Plugin deactivation: remove the heartbeat and dispatch crons regardless
	 * of other kill-switches (cleanup is always done, never a telemetry write).
	 */
	public static function on_deactivate(): void {
		delete_option( self::OPTION_PENDING_EVENT );
		wp_clear_scheduled_hook( self::CRON_HOOK );
		wp_clear_scheduled_hook( self::CRON_DISPATCH_HOOK );
	}

	/**
	 * Telemetry entry point for workflow saves (Baton_Admin::persist_workflow).
	 *
	 * Fires the once-only first_workflow_saved milestone for workflows
	 * with at least one step, the once-only first_external_exposed
	 * milestone when non-empty external surfaces are first saved, and
	 * otherwise attempts the throttled activity heartbeat. No-ops while
	 * telemetry is disabled.
	 *
	 * @param int                    $post_id    Workflow post ID (unused
	 *                                           in the payload; kept for
	 *                                           interface parity with the
	 *                                           save hook).
	 * @param array<string, mixed>   $definition Workflow definition.
	 * @param array<int, mixed>|null $surfaces   External surfaces just
	 *                                           saved (non-empty triggers
	 *                                           first_external_exposed).
	 */
	public static function on_workflow_saved( int $post_id, array $definition, ?array $surfaces ): void {
		if ( $post_id <= 0 || ! self::is_enabled() ) {
			return;
		}

		$fired = false;

		$steps = isset( $definition['steps'] ) && is_array( $definition['steps'] ) ? $definition['steps'] : array();

		if ( count( $steps ) >= 1 ) {
			$fired = self::record_milestone( 'first_workflow_saved' );
		}

		$clean_surfaces = is_array( $surfaces ) ? array_values( array_intersect( array_map( 'strval', $surfaces ), Baton_Workflow_CPT::AVAILABLE_SURFACES ) ) : array();

		if ( ! empty( $clean_surfaces ) ) {
			$fired = self::record_milestone(
				'first_external_exposed',
				array( 'surfaces' => $clean_surfaces )
			) || $fired;
		}

		if ( ! $fired ) {
			self::maybe_send_heartbeat();
		}
	}

	/**
	 * Telemetry entry point for workflow runs.
	 *
	 * Increment the runs_by_channel counter, fire the once-only
	 * first_run_completed milestone (event_meta: status/channel/step_count,
	 * never error text), fire the once-only first_external_run milestone
	 * for external channels (palette/rest/cli/mcp), and otherwise attempt
	 * the throttled heartbeat (admin runs). Unknown channels are ignored.
	 *
	 * @param string               $channel 'admin' | 'palette' | 'rest' |
	 *                                       'cli' | 'mcp'.
	 * @param array<string, mixed> $report  Runner report (success, steps…).
	 */
	public static function on_workflow_run( string $channel, array $report ): void {
		if ( ! in_array( $channel, self::CHANNELS, true ) || ! self::is_enabled() ) {
			return;
		}

		$steps = isset( $report['steps'] ) && is_array( $report['steps'] ) ? $report['steps'] : array();

		$event_meta = array(
			'status'     => ! empty( $report['success'] ) ? 'success' : 'error',
			'channel'    => $channel,
			'step_count' => count( $steps ),
		);

		self::increment_run_counter( $channel );

		$fired = self::record_milestone( 'first_run_completed', $event_meta );

		if ( 'admin' !== $channel ) {
			$fired = self::record_milestone( 'first_external_run', array( 'channel' => $channel ) ) || $fired;
		}

		if ( ! $fired ) {
			self::maybe_send_heartbeat();
		}
	}

	/**
	 * Telemetry entry point for editor-mode switches (Studio Canvas/Stack).
	 *
	 * 'node' normalizes to 'canvas'; only 'canvas' | 'stack' is stored.
	 * The editor_mode_switched milestone (event_meta: to) fires only when
	 * the mode actually changes from the stored value (default 'canvas').
	 *
	 * @param string $mode 'node' | 'canvas' | 'stack' (others ignored).
	 */
	public static function on_editor_mode( string $mode ): void {
		$mode = 'node' === $mode ? 'canvas' : $mode;

		if ( ! in_array( $mode, array( 'canvas', 'stack' ), true ) || ! self::is_enabled() ) {
			return;
		}

		$counters = self::get_counters();

		if ( $counters['editor_mode'] === $mode ) {
			return;
		}

		self::$pending_run_counts = array();
		update_option( self::OPTION_COUNTERS, array( 'editor_mode' => $mode ) + $counters, false );

		self::record_milestone( 'editor_mode_switched', array( 'to' => $mode ) );
	}

	/**
	 * Persist any coalesced in-memory run-counter deltas to wp_options once.
	 *
	 * Safe to call multiple times; no-ops when no increments are buffered.
	 */
	public static function flush_counters(): void {
		if ( empty( self::$pending_run_counts ) ) {
			return;
		}

		$counters                 = self::get_counters();
		self::$pending_run_counts = array();

		update_option( self::OPTION_COUNTERS, $counters, false );
	}

	/**
	 * Flush coalesced run counters and dispatch (or defer) the queued event.
	 *
	 * On interactive/REST/CLI `shutdown` hooks, persists the lightweight
	 * pending event and schedules a single WP-Cron job (`CRON_DISPATCH_HOOK`)
	 * so user-facing requests never block on DNS lookup, cURL timeouts, or
	 * synchronous `wp_get_abilities()` snapshot assembly.
	 *
	 * During WP-Cron or direct calls (including PHPUnit tests), builds the
	 * snapshot and dispatches immediately.
	 */
	public static function flush(): void {
		self::flush_counters();

		if ( null === self::$queued_event ) {
			return;
		}

		$queued                    = self::$queued_event;
		self::$queued_event        = null;
		self::$queued_is_milestone = false;

		if ( ! self::is_enabled() ) {
			return;
		}

		/**
		 * Filters whether telemetry HTTP dispatch should be deferred to a
		 * single WP-Cron event instead of executing synchronously on shutdown.
		 *
		 * Defaults to true during interactive/REST/CLI `shutdown` hooks and
		 * false inside WP-Cron or direct `flush()` calls.
		 *
		 * @param bool $defer Whether to defer dispatch to WP-Cron.
		 */
		$should_defer = (bool) apply_filters(
			'baton_telemetry_defer_dispatch',
			doing_action( 'shutdown' ) && ! wp_doing_cron()
		);

		if ( $should_defer ) {
			self::defer_to_cron( $queued );
			return;
		}

		$payload = self::build_snapshot( $queued['event'], $queued['event_meta'] );
		self::send_payload( $payload );
	}

	/**
	 * WP-Cron callback for CRON_DISPATCH_HOOK: build and send the deferred
	 * telemetry event off the interactive request path.
	 */
	public static function dispatch_pending(): void {
		$pending = get_option( self::OPTION_PENDING_EVENT, null );
		delete_option( self::OPTION_PENDING_EVENT );

		if ( ! self::is_enabled() || ! is_array( $pending ) ) {
			return;
		}

		$event      = isset( $pending['event'] ) && is_string( $pending['event'] ) ? $pending['event'] : '';
		$event_meta = isset( $pending['event_meta'] ) && is_array( $pending['event_meta'] ) ? $pending['event_meta'] : array();

		if ( '' === $event || ! in_array( $event, self::EVENTS, true ) ) {
			return;
		}

		$payload = self::build_snapshot( $event, $event_meta );
		self::send_payload( $payload );
	}

	/**
	 * Test seam: drop any queued event and buffered run counters from the
	 * current request's memory.
	 */
	public static function reset_for_tests(): void {
		self::$queued_event        = null;
		self::$queued_is_milestone = false;
		self::$pending_run_counts  = array();
	}

	/**
	 * Persist a lightweight pending event and schedule a single WP-Cron
	 * dispatch if one is not already scheduled.
	 *
	 * A milestone already stored in OPTION_PENDING_EVENT is not overwritten
	 * by a later heartbeat.
	 *
	 * @param array{event: string, event_meta: array<string, mixed>, is_milestone: bool} $queued Queued event descriptor.
	 */
	private static function defer_to_cron( array $queued ): void {
		$existing = get_option( self::OPTION_PENDING_EVENT, null );
		if ( is_array( $existing ) && ! empty( $existing['is_milestone'] ) && ! $queued['is_milestone'] ) {
			if ( false === wp_next_scheduled( self::CRON_DISPATCH_HOOK ) ) {
				wp_schedule_single_event( time(), self::CRON_DISPATCH_HOOK );
			}
			return;
		}

		update_option( self::OPTION_PENDING_EVENT, $queued, false );

		if ( false === wp_next_scheduled( self::CRON_DISPATCH_HOOK ) ) {
			wp_schedule_single_event( time(), self::CRON_DISPATCH_HOOK );
		}
	}

	/**
	 * Send a built telemetry snapshot via a non-blocking POST.
	 *
	 * @param array<string, mixed> $payload Snapshot payload.
	 */
	private static function send_payload( array $payload ): void {
		if ( empty( $payload ) ) {
			return;
		}

		$endpoint = self::get_endpoint();
		if ( '' === $endpoint ) {
			return;
		}

		$body = wp_json_encode( $payload );
		if ( ! is_string( $body ) || '' === $body ) {
			return;
		}

		wp_safe_remote_post(
			$endpoint,
			array(
				'timeout'     => 1,
				'blocking'    => false,
				'redirection' => 0,
				'headers'     => array( 'Content-Type' => 'application/json' ),
				'body'        => $body,
			)
		);
	}

	/**
	 * Schedule the weekly heartbeat cron if it is missing.
	 */
	private static function schedule_cron(): void {
		if ( false === wp_next_scheduled( self::CRON_HOOK ) ) {
			wp_schedule_event( time() + HOUR_IN_SECONDS, 'weekly', self::CRON_HOOK );
		}
	}

	/**
	 * Queue one event for the current request.
	 *
	 * A milestone event replaces a queued heartbeat; anything queued
	 * later than a milestone is dropped (one event per request).
	 *
	 * @param string               $event        Allow-listed event name.
	 * @param array<string, mixed> $event_meta   Small, event-specific safe metadata.
	 * @param bool                 $is_milestone Whether the event is a milestone.
	 */
	private static function queue_event( string $event, array $event_meta, bool $is_milestone ): void {
		if ( ! in_array( $event, self::EVENTS, true ) ) {
			return;
		}

		if ( null !== self::$queued_event && self::$queued_is_milestone ) {
			return;
		}

		self::$queued_event        = array(
			'event'        => $event,
			'event_meta'   => $event_meta,
			'is_milestone' => $is_milestone,
		);
		self::$queued_is_milestone = $is_milestone;
	}

	/**
	 * Read and validate the mutable counters, merging any in-memory
	 * pending run increments not yet flushed to wp_options.
	 *
	 * @return array{runs_by_channel: array<string, int>, editor_mode: string}
	 */
	private static function get_counters(): array {
		$stored = get_option( self::OPTION_COUNTERS, array() );

		if ( ! is_array( $stored ) ) {
			$stored = array();
		}

		$runs = array();
		foreach ( self::CHANNELS as $channel ) {
			$runs[ $channel ] = 0;
		}

		if ( isset( $stored['runs_by_channel'] ) && is_array( $stored['runs_by_channel'] ) ) {
			foreach ( self::CHANNELS as $channel ) {
				$raw              = isset( $stored['runs_by_channel'][ $channel ] ) ? $stored['runs_by_channel'][ $channel ] : 0;
				$runs[ $channel ] = is_numeric( $raw ) ? max( 0, (int) $raw ) : 0;
			}
		}

		foreach ( self::$pending_run_counts as $channel => $delta ) {
			if ( isset( $runs[ $channel ] ) ) {
				$runs[ $channel ] += $delta;
			}
		}

		$mode = isset( $stored['editor_mode'] ) && is_string( $stored['editor_mode'] ) && in_array( $stored['editor_mode'], array( 'canvas', 'stack' ), true )
			? $stored['editor_mode']
			: 'canvas';

		return array(
			'runs_by_channel' => $runs,
			'editor_mode'     => $mode,
		);
	}

	/**
	 * Buffer one channel's run counter increment in memory (persisted once
	 * at shutdown via flush_counters()).
	 *
	 * @param string $channel Valid run channel.
	 */
	private static function increment_run_counter( string $channel ): void {
		self::$pending_run_counts[ $channel ] = ( self::$pending_run_counts[ $channel ] ?? 0 ) + 1;
	}

	/**
	 * Utility ability slugs reported under uses_utilities (resolved lazily
	 * when building a snapshot so utility ability classes are not autoloaded
	 * on front-end requests).
	 *
	 * @return array<int, string>
	 */
	private static function utility_ability_slugs(): array {
		return array(
			Baton_Save_Output_Ability::SLUG,
			Baton_Save_State_Ability::SLUG,
			Baton_Load_Output_Ability::SLUG,
			Baton_Log_Ability::SLUG,
		);
	}

	/**
	 * Compute workflow shape signals across published + draft workflows.
	 *
	 * Reads only counts, step ability prefixes, and surface slugs — never
	 * titles, inputs, or outputs.
	 *
	 * @return array{workflow_count: int, avg_steps: float, uses_loops: bool, uses_filters: bool, uses_nesting: bool, uses_utilities: array<int, string>, exposed_by_channel: array<string, int>}
	 */
	private static function compute_workflow_shapes(): array {
		$shapes = array(
			'workflow_count'     => 0,
			'avg_steps'          => 0.0,
			'uses_loops'         => false,
			'uses_filters'       => false,
			'uses_nesting'       => false,
			'uses_utilities'     => array(),
			'exposed_by_channel' => array(),
		);

		foreach ( Baton_Workflow_CPT::AVAILABLE_SURFACES as $surface ) {
			$shapes['exposed_by_channel'][ $surface ] = 0;
		}

		$has_cpt = class_exists( 'Baton_Workflow_CPT' ) && post_type_exists( Baton_Workflow_CPT::POST_TYPE );
		if ( ! $has_cpt ) {
			return $shapes;
		}

		$posts = get_posts(
			array(
				'post_type'              => Baton_Workflow_CPT::POST_TYPE,
				'post_status'            => array( 'publish', 'draft' ),
				'posts_per_page'         => 100,
				'no_found_rows'          => true,
				'suppress_filters'       => true,
				'update_post_term_cache' => false,
			)
		);

		$utility_slugs = self::utility_ability_slugs();
		$total_steps   = 0;

		foreach ( $posts as $post ) {
			if ( ! $post instanceof WP_Post ) {
				continue;
			}
			$post_id    = (int) $post->ID;
			$definition = Baton_Workflow_CPT::get_definition( $post_id );
			$steps      = isset( $definition['steps'] ) && is_array( $definition['steps'] ) ? $definition['steps'] : array();

			++$shapes['workflow_count'];

			$scan_steps = array();
			foreach ( $steps as $step ) {
				if ( ! is_array( $step ) ) {
					continue;
				}
				if ( Baton_Workflow_CPT::is_loop_container( $step ) ) {
					$shapes['uses_loops'] = true;
					$inner_steps          = isset( $step['steps'] ) && is_array( $step['steps'] ) ? $step['steps'] : array();
					foreach ( $inner_steps as $inner ) {
						if ( is_array( $inner ) ) {
							$scan_steps[] = $inner;
						}
					}
				} else {
					$scan_steps[] = $step;
				}
			}

			$total_steps += count( $scan_steps );

			foreach ( $scan_steps as $step ) {
				$ability = isset( $step['ability'] ) && is_string( $step['ability'] ) ? $step['ability'] : '';

				if ( '' !== $ability ) {
					if ( 0 === strpos( $ability, Baton_Workflow_Abilities::ABILITY_PREFIX ) ) {
						$shapes['uses_nesting'] = true;
					}

					if ( in_array( $ability, $utility_slugs, true ) ) {
						$shapes['uses_utilities'][ $ability ] = true;
					}
				}

				$loop = isset( $step['loop'] ) && is_array( $step['loop'] ) ? $step['loop'] : array();
				if ( isset( $loop['field'] ) && is_string( $loop['field'] ) && '' !== $loop['field'] ) {
					$shapes['uses_loops'] = true;
				}

				$mappings = isset( $step['input_mappings'] ) && is_array( $step['input_mappings'] ) ? $step['input_mappings'] : array();
				if ( ! empty( $mappings ) ) {
					$shapes['uses_filters'] = true;
				}
			}

			if ( 'publish' === $post->post_status ) {
				foreach ( Baton_Workflow_CPT::get_surfaces( $post_id ) as $surface ) {
					if ( isset( $shapes['exposed_by_channel'][ $surface ] ) ) {
						++$shapes['exposed_by_channel'][ $surface ];
					}
				}
			}
		}

		$utilities = array_keys( $shapes['uses_utilities'] );
		sort( $utilities, SORT_STRING );
		$shapes['uses_utilities'] = $utilities;

		$shapes['avg_steps'] = $shapes['workflow_count'] > 0 ? round( $total_steps / $shapes['workflow_count'], 1 ) : 0.0;

		return $shapes;
	}

	/**
	 * Lowercased host of the site home URL (or '' when unparseable).
	 *
	 * Used only for local environment detection; the host itself is never
	 * included in any payload.
	 *
	 * @return string
	 */
	private static function current_host(): string {
		$host = wp_parse_url( home_url(), PHP_URL_HOST );

		if ( ! is_string( $host ) ) {
			return '';
		}

		return strtolower( trim( $host ) );
	}

	/**
	 * Reduce a version string to major.minor (e.g. '6.9.1' → '6.9').
	 *
	 * @param string $version Raw version string.
	 * @return string
	 */
	private static function major_minor_version( string $version ): string {
		if ( 1 === preg_match( '/^\d+\.\d+/', $version, $matches ) ) {
			return $matches[0];
		}

		return 'unknown';
	}
}
