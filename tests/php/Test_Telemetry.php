<?php
/**
 * Tests for Baton_Telemetry: kill-switch chain, milestones, heartbeat
 * throttling, editor-mode normalization, counters, and the strict privacy
 * shape of the outbound payload.
 *
 * Outbound requests are captured with the pre_http_request filter — no
 * real network traffic. The endpoint is supplied via the
 * baton_telemetry_endpoint filter; flush() is called directly.
 *
 * @package Baton
 */

declare( strict_types=1 );

/**
 * Telemetry tests.
 */
class Test_Telemetry extends WP_UnitTestCase {

	/**
	 * Fake ingest endpoint URL used with the baton_telemetry_endpoint filter.
	 *
	 * @var string
	 */
	private const FAKE_ENDPOINT = 'https://telemetry.example.com/telemetry';

	/**
	 * Captured outbound requests: array of url/raw body/decoded payload.
	 *
	 * @var array<int, array<string, mixed>>
	 */
	private $requests = array();

	/**
	 * Flushed request list: URLs/raw/decoded bodies sent during the most
	 * recent flush_events() call.
	 *
	 * @var array<int, array<string, mixed>>
	 */
	private $flushed_requests = array();

	/**
	 * Saved admin email (restored in tear_down).
	 *
	 * @var string|null
	 */
	private $original_admin_email = null;

	/**
	 * Runs before each test: clean telemetry state and filters.
	 */
	public function set_up(): void {
		parent::set_up();

		$this->requests            = array();
		$this->flushed_requests    = array();
		$this->original_admin_email = null;

		$this->delete_telemetry_state();
		Baton_Telemetry::reset_for_tests();

		remove_all_filters( 'baton_telemetry_endpoint' );
		remove_all_filters( 'baton_telemetry_disabled' );
		remove_all_filters( 'baton_telemetry_default_enabled' );
		remove_all_filters( 'pre_http_request' );
	}

	/**
	 * Runs after each test: clean telemetry state, filters, and cron hook.
	 */
	public function tear_down(): void {
		$this->delete_telemetry_state();
		Baton_Telemetry::reset_for_tests();

		if ( null !== $this->original_admin_email ) {
			update_option( 'admin_email', $this->original_admin_email );
		}

		remove_all_filters( 'baton_telemetry_endpoint' );
		remove_all_filters( 'baton_telemetry_disabled' );
		remove_all_filters( 'baton_telemetry_default_enabled' );
		remove_all_filters( 'pre_http_request' );

		parent::tear_down();
	}

	/**
	 * Delete every telemetry option, transient, and scheduled cron event.
	 */
	private function delete_telemetry_state(): void {
		delete_option( Baton_Telemetry::OPTION_CONSENT );
		delete_option( Baton_Telemetry::OPTION_SITE_ID );
		delete_option( Baton_Telemetry::OPTION_MILESTONES );
		delete_option( Baton_Telemetry::OPTION_COUNTERS );
		delete_transient( Baton_Telemetry::TRANSIENT_LAST_PING );
		wp_clear_scheduled_hook( Baton_Telemetry::CRON_HOOK );
	}

	/**
	 * Enable telemetry by supplying an endpoint through the filter seam.
	 */
	private function enable_endpoint(): void {
		add_filter(
			'baton_telemetry_endpoint',
			function () {
				return self::FAKE_ENDPOINT;
			}
		);
	}

	/**
	 * Install the pre_http_request capture. Every captured request stores
	 * the URL, raw body, and decoded JSON payload (null on decode failure).
	 */
	private function capture_requests(): void {
		add_filter(
			'pre_http_request',
			function ( $preempt, $parsed_args, $url ) {
				$raw = ( isset( $parsed_args['body'] ) && is_scalar( $parsed_args['body'] ) )
					? (string) $parsed_args['body']
					: '';

				$this->requests[] = array(
					'url'    => (string) $url,
					'raw'    => $raw,
					'body'   => '' !== $raw ? json_decode( $raw, true ) : null,
					'args'   => is_array( $parsed_args ) ? $parsed_args : array(),
				);

				return array(
					'headers'  => array(),
					'body'     => '',
					'response' => array(
						'code'    => 204,
						'message' => 'No Content',
					),
				);
			},
			10,
			3
		);
	}

	/**
	 * Flush the telemetry queue and return the event names that were sent.
	 * The request payloads stay available through flushed_requests() until
	 * the next flush.
	 *
	 * @return array<int, string> Sent event names in order.
	 */
	private function flush_events(): array {
		Baton_Telemetry::flush();

		$this->flushed_requests = $this->requests;
		$this->requests         = array();

		$events = array();
		foreach ( $this->flushed_requests as $request ) {
			$body     = $request['body'];
			$events[] = ( is_array( $body ) && isset( $body['event'] ) && is_string( $body['event'] ) )
				? $body['event']
				: 'unknown-event';
		}

		return $events;
	}

	/**
	 * Decoded payloads flushed by the most recent flush_events() call.
	 *
	 * @return array<int, array<string, mixed>>
	 */
	private function flushed_requests(): array {
		return $this->flushed_requests;
	}

	/**
	 * Count outbound requests without flushing.
	 *
	 * @return int
	 */
	private function request_count(): int {
		return count( $this->requests );
	}

	/**
	 * Create a workflow post and optionally save definition/surfaces.
	 *
	 * Expects the WP 6.9 save_post registration-gate notices the CPT save
	 * hook emits outside wp_abilities_api_init.
	 *
	 * @param string                    $title     Post title.
	 * @param string                    $status    Post status.
	 * @param array<string, mixed>|null $definition Definition to save.
	 * @param array<int, string>        $surfaces  External surfaces to save.
	 * @return int Post ID.
	 */
	private function create_workflow( string $title, string $status, ?array $definition = null, array $surfaces = array() ): int {
		if ( 'publish' === $status ) {
			$this->setExpectedIncorrectUsage( 'wp_register_ability' );
			$this->setExpectedIncorrectUsage( 'WP_Abilities_Registry::unregister' );
		} else {
			$this->setExpectedIncorrectUsage( 'WP_Abilities_Registry::unregister' );
		}

		$post_id = (int) wp_insert_post(
			array(
				'post_type'   => Baton_Workflow_CPT::POST_TYPE,
				'post_status' => $status,
				'post_title'  => $title,
			)
		);

		$this->assertGreaterThan( 0, $post_id );

		if ( null !== $definition ) {
			Baton_Workflow_CPT::save_definition( $post_id, $definition );
		}

		if ( ! empty( $surfaces ) ) {
			Baton_Workflow_CPT::save_surfaces( $post_id, $surfaces );
		}

		return $post_id;
	}

	/**
	 * A minimal one-step workflow definition.
	 *
	 * @return array<string, mixed>
	 */
	private function one_step_definition(): array {
		return array(
			'steps' => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array( 'text' => 'hello' ),
				),
			),
		);
	}

	/**
	 * A synthetic runner report for the run entry point.
	 *
	 * @param bool $success Whether the run succeeded.
	 * @param int  $steps   Number of steps in the report.
	 * @return array<string, mixed>
	 */
	private function run_report( bool $success, int $steps ): array {
		$report = array(
			'success' => $success,
			'steps'   => array(),
		);

		for ( $i = 0; $i < $steps; $i++ ) {
			$report['steps'][] = array( 'ability' => 'baton-test/echo', 'success' => true );
		}

		return $report;
	}

	/**
	 * Battery of every trigger; asserts zero outbound requests and zero
	 * telemetry writes (options, transient, site id, cron) while inert.
	 */
	private function assert_battery_sends_nothing_and_writes_nothing(): void {
		Baton_Telemetry::register();
		Baton_Telemetry::on_activate();
		Baton_Telemetry::on_deactivate();
		Baton_Telemetry::on_workflow_saved( 123, $this->one_step_definition(), array( 'rest' ) );
		Baton_Telemetry::on_workflow_run( 'mcp', $this->run_report( true, 2 ) );
		Baton_Telemetry::on_editor_mode( 'stack' );
		Baton_Telemetry::maybe_send_heartbeat();
		do_action( Baton_Telemetry::CRON_HOOK );
		Baton_Telemetry::flush();

		$this->assertSame( 0, $this->request_count() );
		$this->assertFalse( get_option( Baton_Telemetry::OPTION_SITE_ID ), 'Site ID must never be generated while disabled.' );
		$this->assertFalse( get_option( Baton_Telemetry::OPTION_MILESTONES ), 'Milestones must never be written while disabled.' );
		$this->assertFalse( get_option( Baton_Telemetry::OPTION_COUNTERS ), 'Counters must never be written while disabled.' );
		$this->assertFalse( get_transient( Baton_Telemetry::TRANSIENT_LAST_PING ), 'Heartbeat transient must never be set while disabled.' );
		$this->assertFalse( wp_next_scheduled( Baton_Telemetry::CRON_HOOK ), 'Cron must never be scheduled while disabled.' );
	}

	/**
	 * An explicitly opted-in consent state + endpoint is enabled.
	 */
	public function test_is_enabled_consents_and_killswitches(): void {
		$this->assertFalse( Baton_Telemetry::is_enabled(), 'Empty endpoint must keep telemetry off.' );

		$this->enable_endpoint();

		// Unset consent + DEFAULT_ENABLED true means active.
		$this->assertTrue( Baton_Telemetry::is_enabled() );

		Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_IN );
		$this->assertTrue( Baton_Telemetry::is_enabled() );

		Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_OUT );
		$this->assertFalse( Baton_Telemetry::is_enabled() );

		// The disabled filter wins even for an opted_in consent.
		Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_IN );
		add_filter(
			'baton_telemetry_disabled',
			function () {
				return true;
			}
		);
		$this->assertFalse( Baton_Telemetry::is_enabled() );

		// An empty-endpoint filter wins even for an opted_in consent.
		add_filter(
			'baton_telemetry_endpoint',
			function () {
				return '';
			}
		);
		$this->assertFalse( Baton_Telemetry::is_enabled() );
	}

	/**
	 * get_endpoint() resolves the constant then the filter seam ('' by
	 * default here because the test bootstrap defines
	 * BATON_TELEMETRY_ENDPOINT as '').
	 */
	public function test_get_endpoint_filter_roundtrip(): void {
		$this->assertSame( '', Baton_Telemetry::get_endpoint() );

		$this->enable_endpoint();

		$this->assertSame( self::FAKE_ENDPOINT, Baton_Telemetry::get_endpoint() );
	}

	/**
	 * DEFAULT_ENABLED seam: while consent is unset, the
	 * baton_telemetry_default_enabled filter decides.
	 */
	public function test_default_enabled_filter_enabled_sends_snapshot(): void {
		$this->enable_endpoint();
		$this->capture_requests();

		add_filter(
			'baton_telemetry_default_enabled',
			function () {
				return true;
			}
		);

		$this->assertTrue( Baton_Telemetry::is_enabled() );

		Baton_Telemetry::maybe_send_heartbeat();

		$this->assertSame( array( 'heartbeat' ), $this->flush_events() );
		$this->assertNotEmpty( get_transient( Baton_Telemetry::TRANSIENT_LAST_PING ) );
	}

	/**
	 * DEFAULT_ENABLED seam: false while unset sends zero requests and
	 * writes nothing (the whole plugin is inert until explicit opt-in).
	 */
	public function test_default_enabled_filter_disabled_sends_zero_requests(): void {
		$this->enable_endpoint();
		$this->capture_requests();

		add_filter(
			'baton_telemetry_default_enabled',
			function () {
				return false;
			}
		);

		$this->assertFalse( Baton_Telemetry::is_enabled() );
		$this->assert_battery_sends_nothing_and_writes_nothing();
	}

	/**
	 * opted_out sends zero requests across activate, save, run, editor
	 * mode, heartbeat, and cron, and writes no telemetry state.
	 */
	public function test_opted_out_sends_zero_requests(): void {
		$this->enable_endpoint();
		$this->capture_requests();

		$this->assertTrue( Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_OUT ) );
		$this->assertFalse( Baton_Telemetry::is_enabled() );

		$this->assert_battery_sends_nothing_and_writes_nothing();
	}

	/**
	 * The baton_telemetry_disabled filter blocks all sends (the
	 * BATON_DISABLE_TELEMETRY constant takes the same early-return path).
	 */
	public function test_disabled_filter_sends_zero_requests(): void {
		$this->enable_endpoint();
		$this->capture_requests();

		add_filter(
			'baton_telemetry_disabled',
			function () {
				return true;
			}
		);

		$this->assertFalse( Baton_Telemetry::is_enabled() );
		$this->assert_battery_sends_nothing_and_writes_nothing();
	}

	/**
	 * With an empty endpoint (the test bootstrap default), everything is
	 * inert even though consent is unset and DEFAULT_ENABLED is true.
	 */
	public function test_empty_endpoint_disables_telemetry(): void {
		$this->capture_requests();

		$this->assertFalse( Baton_Telemetry::is_enabled() );
		$this->assert_battery_sends_nothing_and_writes_nothing();
	}

	/**
	 * Each milestone fires at most once per site, and the fallback
	 * heartbeat takes over (still throttled by the 24h transient).
	 */
	public function test_milestones_fire_at_most_once(): void {
		$this->enable_endpoint();
		$this->capture_requests();

		$workflow_id = $this->create_workflow( 'Milestone workflow', 'publish', $this->one_step_definition() );

		// Activation milestone, then silence on repeat.
		Baton_Telemetry::on_activate();
		$this->assertSame( array( 'activated' ), $this->flush_events() );

		Baton_Telemetry::on_activate();
		$this->assertSame( array(), $this->flush_events() );

		// Workflow-save milestone, then the heartbeat fallback.
		Baton_Telemetry::on_workflow_saved( $workflow_id, $this->one_step_definition(), null );
		$this->assertSame( array( 'first_workflow_saved' ), $this->flush_events() );

		delete_transient( Baton_Telemetry::TRANSIENT_LAST_PING );
		Baton_Telemetry::on_workflow_saved( $workflow_id, $this->one_step_definition(), null );
		$this->assertSame( array( 'heartbeat' ), $this->flush_events() );

		// External exposure milestone on the first non-empty surface save.
		delete_transient( Baton_Telemetry::TRANSIENT_LAST_PING );
		Baton_Telemetry::on_workflow_saved( $workflow_id, $this->one_step_definition(), array( 'rest', 'cli' ) );
		$this->assertSame( array( 'first_external_exposed' ), $this->flush_events() );

		// Run milestones: first_run_completed first (queue keeps the first
		// milestone per request), then first_external_run, then heartbeat.
		delete_transient( Baton_Telemetry::TRANSIENT_LAST_PING );
		Baton_Telemetry::on_workflow_run( 'rest', $this->run_report( true, 2 ) );
		$this->assertSame( array( 'first_run_completed' ), $this->flush_events() );

		Baton_Telemetry::on_workflow_run( 'rest', $this->run_report( false, 1 ) );
		$this->assertSame( array( 'first_external_run' ), $this->flush_events() );

		Baton_Telemetry::on_workflow_run( 'rest', $this->run_report( true, 1 ) );
		$this->assertSame( array( 'heartbeat' ), $this->flush_events() );

		// Editor-mode milestone: change fires, same value does not.
		Baton_Telemetry::on_editor_mode( 'stack' );
		$this->assertSame( array( 'editor_mode_switched' ), $this->flush_events() );

		Baton_Telemetry::on_editor_mode( 'stack' );
		$this->assertSame( array(), $this->flush_events() );

		// Every milestone was recorded exactly once.
		$milestones = get_option( Baton_Telemetry::OPTION_MILESTONES );
		$this->assertIsArray( $milestones );
		foreach ( array( 'first_workflow_saved', 'first_run_completed', 'first_external_exposed', 'first_external_run', 'editor_mode_switched', 'activated' ) as $milestone ) {
			$this->assertArrayHasKey( $milestone, $milestones );
		}

		// Three REST runs were counted.
		$counters = get_option( Baton_Telemetry::OPTION_COUNTERS );
		$this->assertIsArray( $counters );
		$this->assertSame( 3, $counters['runs_by_channel']['rest'] );
	}

	/**
	 * The 24h transient throttles repeated heartbeats; deleting the
	 * transient lets the next heartbeat through.
	 */
	public function test_heartbeat_throttled_by_transient(): void {
		$this->enable_endpoint();
		$this->capture_requests();

		Baton_Telemetry::maybe_send_heartbeat();
		$this->assertSame( array( 'heartbeat' ), $this->flush_events() );

		Baton_Telemetry::maybe_send_heartbeat();
		$this->assertSame( array(), $this->flush_events() );

		delete_transient( Baton_Telemetry::TRANSIENT_LAST_PING );
		Baton_Telemetry::maybe_send_heartbeat();
		$this->assertSame( array( 'heartbeat' ), $this->flush_events() );
	}

	/**
	 * set_consent() schedules the weekly cron on opted_in (firing the
	 * once-only opted_in milestone), unschedules it on opted_out, and
	 * rejects unknown values.
	 */
	public function test_set_consent_schedules_and_unschedules_cron(): void {
		$this->enable_endpoint();
		$this->capture_requests();

		$this->assertTrue( Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_IN ) );
		$this->assertSame( Baton_Telemetry::CONSENT_OPTED_IN, Baton_Telemetry::get_consent() );
		$this->assertNotFalse( wp_next_scheduled( Baton_Telemetry::CRON_HOOK ) );
		$this->assertSame( array( 'opted_in' ), $this->flush_events() );

		$this->assertTrue( Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_OUT ) );
		$this->assertSame( Baton_Telemetry::CONSENT_OPTED_OUT, Baton_Telemetry::get_consent() );
		$this->assertFalse( wp_next_scheduled( Baton_Telemetry::CRON_HOOK ) );

		// Re-opting-in reschedules but never re-fires the milestone.
		$this->assertTrue( Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_IN ) );
		$this->assertNotFalse( wp_next_scheduled( Baton_Telemetry::CRON_HOOK ) );
		$this->assertSame( array(), $this->flush_events() );

		$this->assertTrue( Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_UNSET ) );
		$this->assertSame( Baton_Telemetry::CONSENT_UNSET, Baton_Telemetry::get_consent() );

		// Unknown consent values are rejected without side effects.
		$this->assertFalse( Baton_Telemetry::set_consent( 'maybe' ) );
		$this->assertSame( Baton_Telemetry::CONSENT_UNSET, Baton_Telemetry::get_consent() );
	}

	/**
	 * While telemetry is disabled (empty endpoint), opting in stores consent
	 * but schedules no cron and records no milestone (inert means inert).
	 */
	public function test_set_consent_opted_in_is_inert_when_disabled(): void {
		$this->capture_requests();

		$this->assertTrue( Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_IN ) );

		$this->assertFalse( wp_next_scheduled( Baton_Telemetry::CRON_HOOK ) );
		$this->assertFalse( get_option( Baton_Telemetry::OPTION_MILESTONES ) );
		$this->assertSame( array(), $this->flush_events() );
	}

	/**
	 * on_editor_mode() normalizes node → canvas, stores the last-known
	 * mode in counters, and only fires editor_mode_switched on change.
	 */
	public function test_editor_mode_normalizes_node_to_canvas(): void {
		$this->enable_endpoint();
		$this->capture_requests();

		// Default stored mode is canvas: same-value calls are silent.
		Baton_Telemetry::on_editor_mode( 'canvas' );
		$this->assertSame( array(), $this->flush_events() );

		// node normalizes to canvas: still the stored value, silent.
		Baton_Telemetry::on_editor_mode( 'node' );
		$this->assertSame( array(), $this->flush_events() );

		// A real change fires the switch with its destination.
		Baton_Telemetry::on_editor_mode( 'stack' );
		$events = $this->flush_events();
		$this->assertSame( array( 'editor_mode_switched' ), $events );

		$flushed = $this->flushed_requests();
		$this->assertSame( 1, count( $flushed ) );
		$body = $flushed[0]['body'];
		$this->assertIsArray( $body );
		$this->assertSame( array( 'to' => 'stack' ), $body['event_meta'] );

		// Back to node (→ canvas): the once-only switch milestone is
		// already recorded, but the last-known mode still updates.
		Baton_Telemetry::on_editor_mode( 'node' );
		$this->assertSame( array(), $this->flush_events() );

		$counters = get_option( Baton_Telemetry::OPTION_COUNTERS );
		$this->assertIsArray( $counters );
		$this->assertSame( 'canvas', $counters['editor_mode'] );

		// Unknown modes are ignored entirely.
		Baton_Telemetry::on_editor_mode( 'grid' );
		$this->assertSame( array(), $this->flush_events() );
		$counters = get_option( Baton_Telemetry::OPTION_COUNTERS );
		$this->assertIsArray( $counters );
		$this->assertSame( 'canvas', $counters['editor_mode'] );
	}

	/**
	 * on_workflow_run() counts only valid channels and falls back to the
	 * throttled heartbeat for admin runs once the run milestone is seen.
	 */
	public function test_run_counts_channels_and_ignores_unknown(): void {
		$this->enable_endpoint();
		$this->capture_requests();

		Baton_Telemetry::on_workflow_run( 'admin', $this->run_report( true, 2 ) );
		$events = $this->flush_events();
		$this->assertSame( array( 'first_run_completed' ), $events );

		$flushed = $this->flushed_requests();
		$this->assertSame( 1, count( $flushed ) );
		$body = $flushed[0]['body'];
		$this->assertIsArray( $body );
		$this->assertSame(
			array(
				'status'     => 'success',
				'channel'    => 'admin',
				'step_count' => 2,
			),
			$body['event_meta']
		);

		// Milestone already seen: admin run falls back to the heartbeat.
		delete_transient( Baton_Telemetry::TRANSIENT_LAST_PING );
		Baton_Telemetry::on_workflow_run( 'admin', $this->run_report( false, 3 ) );
		$this->assertSame( array( 'heartbeat' ), $this->flush_events() );

		$counters = get_option( Baton_Telemetry::OPTION_COUNTERS );
		$this->assertIsArray( $counters );
		$this->assertSame( 2, $counters['runs_by_channel']['admin'] );
		foreach ( array( 'palette', 'rest', 'cli', 'mcp' ) as $channel ) {
			$this->assertSame( 0, $counters['runs_by_channel'][ $channel ], 'Channel ' . $channel . ' must stay at zero.' );
		}

		// Unknown channels are ignored: no counter change, no request.
		Baton_Telemetry::on_workflow_run( 'bogus', $this->run_report( true, 1 ) );
		$this->assertSame( array(), $this->flush_events() );

		$counters = get_option( Baton_Telemetry::OPTION_COUNTERS );
		$this->assertIsArray( $counters );
		$this->assertSame( 2, $counters['runs_by_channel']['admin'] );
		foreach ( array( 'palette', 'rest', 'cli', 'mcp' ) as $channel ) {
			$this->assertSame( 0, $counters['runs_by_channel'][ $channel ] );
		}
	}

	/**
	 * first_run_completed event_meta carries status/channel/step_count and
	 * never error text from the runner report.
	 */
	public function test_first_run_event_meta_omits_error_text(): void {
		$this->enable_endpoint();
		$this->capture_requests();

		$report                   = $this->run_report( false, 4 );
		$report['error']          = 'Something sensitive exploded: /var/www/private-path';
		$report['steps'][0]['error'] = 'Step-level secret message';

		Baton_Telemetry::on_workflow_run( 'mcp', $report );
		$events = $this->flush_events();

		$this->assertSame( array( 'first_run_completed' ), $events );

		$flushed = $this->flushed_requests();
		$this->assertSame( 1, count( $flushed ) );
		$raw        = (string) $flushed[0]['raw'];
		$body       = $flushed[0]['body'];
		$this->assertIsArray( $body );
		$this->assertStringNotContainsString( 'exploded', $raw );
		$this->assertStringNotContainsString( 'secret', $raw );
		$this->assertSame(
			array(
				'status'     => 'error',
				'channel'    => 'mcp',
				'step_count' => 4,
			),
			$body['event_meta']
		);
	}

	/**
	 * A milestone queue beats a heartbeat attempt, only one payload leaves
	 * per request, and a second flush sends nothing (queue is cleared).
	 */
	public function test_queue_prefers_milestone_and_sends_once(): void {
		$this->enable_endpoint();
		$this->capture_requests();

		$this->assertTrue( Baton_Telemetry::record_milestone( 'first_workflow_saved' ) );
		Baton_Telemetry::maybe_send_heartbeat();

		$this->assertSame( array( 'first_workflow_saved' ), $this->flush_events() );

		// The queue was cleared by the flush: a second flush is a no-op.
		$this->assertSame( array(), $this->flush_events() );
	}

	/**
	 * reset_for_tests() drops the queued payload; the heartbeat transient
	 * throttle is left untouched.
	 */
	public function test_reset_for_tests_clears_queue(): void {
		$this->enable_endpoint();
		$this->capture_requests();

		Baton_Telemetry::maybe_send_heartbeat();
		Baton_Telemetry::reset_for_tests();

		$this->assertSame( array(), $this->flush_events() );
		$this->assertNotEmpty( get_transient( Baton_Telemetry::TRANSIENT_LAST_PING ) );
	}

	/**
	 * The site ID is lazy-generated once, is a UUID, and its option is
	 * stored with autoload off.
	 */
	public function test_site_id_lazy_and_off_autoload(): void {
		global $wpdb;

		$first  = Baton_Telemetry::get_site_id();
		$second = Baton_Telemetry::get_site_id();

		$this->assertSame( $first, $second );
		$this->assertSame( 1, preg_match( '/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i', $first ) );

		$fetches = (array) $wpdb->get_results(
			$wpdb->prepare( "SELECT autoload FROM {$wpdb->options} WHERE option_name = %s", Baton_Telemetry::OPTION_SITE_ID )
		);
		$this->assertCount( 1, $fetches );
		$this->assertContains(
			(string) $fetches[0]->autoload,
			array( 'no', 'off', 'auto-off' ),
			'Site ID option must not autoload.'
		);
	}

	/**
	 * build_snapshot() drops unknown events and produces the allow-listed
	 * payload shape (versions major.minor, fixed channel maps).
	 */
	public function test_snapshot_shape_and_allow_list(): void {
		$this->enable_endpoint();
		$this->capture_requests();

		$this->assertSame( array(), Baton_Telemetry::build_snapshot( 'not-an-event' ) );

		Baton_Telemetry::maybe_send_heartbeat();
		$this->assertSame( array( 'heartbeat' ), $this->flush_events() );

		$flushed = $this->flushed_requests();
		$this->assertSame( 1, count( $flushed ) );
		$body = $flushed[0]['body'];
		$this->assertIsArray( $body );

		$expected_keys = array(
			'schema_version',
			'site_id',
			'event',
			'env',
			'baton_version',
			'wp_version',
			'php_version',
			'abilities_count',
			'ability_namespaces',
			'mcp_adapter_active',
			'workflow_count',
			'avg_steps',
			'uses_loops',
			'uses_filters',
			'uses_utilities',
			'uses_nesting',
			'exposed_by_channel',
			'runs_by_channel',
			'editor_mode',
			'event_meta',
		);
		$this->assertSame( $expected_keys, array_keys( $body ), 'Payload keys must exactly match the allow-listed shape.' );

		$this->assertSame( 1, $body['schema_version'] );
		$this->assertSame( BATON_VERSION, $body['baton_version'] );
		$this->assertSame( 1, preg_match( '/^\d+\.\d+$/', (string) $body['wp_version'] ) );
		$this->assertSame( PHP_MAJOR_VERSION . '.' . PHP_MINOR_VERSION, $body['php_version'] );
		$this->assertContains( $body['env'], array( 'playground', 'local', 'staging', 'production' ) );
		$this->assertSame( array( 'admin' => 0, 'palette' => 0, 'rest' => 0, 'cli' => 0, 'mcp' => 0 ), $body['runs_by_channel'] );
		$this->assertSame( array( 'rest' => 0, 'cli' => 0, 'mcp' => 0 ), $body['exposed_by_channel'] );
		$this->assertSame( 'canvas', $body['editor_mode'] );
		$this->assertSame( array(), $body['event_meta'] );
	}

	/**
	 * Workflow shape signals are computed across published + draft
	 * workflows: steps, loops, filters, nesting, utilities, and published
	 * exposure counts.
	 */
	public function test_workflow_shape_signals(): void {
		$this->enable_endpoint();
		$this->capture_requests();

		$nested = $this->create_workflow(
			'Nested target',
			'draft',
			array(
				'steps' => array(
					array( 'ability' => 'baton-test/echo' ),
				),
			)
		);

		$this->create_workflow(
			'Shape workflow',
			'draft',
			array(
				'steps' => array(
					array( 'ability' => 'baton/save-state' ),
					array(
						'ability' => 'baton-test/echo',
						'loop'    => array( 'field' => 'orders' ),
					),
					array(
						'ability'        => 'baton-test/echo',
						'input_mappings' => array( array( 'source' => 'previous', 'path' => '0.id', 'target' => 'id' ) ),
					),
				),
			)
		);

		$published = $this->create_workflow(
			'Published exposed workflow',
			'publish',
			array(
				'steps' => array(
					array( 'ability' => 'baton/workflow-' . $nested ),
					array( 'ability' => 'baton-test/echo' ),
				),
			),
			array( 'rest', 'cli' )
		);

		// Draft surfaces do not count for exposure.
		$this->create_workflow(
			'Draft exposed workflow',
			'draft',
			$this->one_step_definition(),
			array( 'mcp' )
		);

		$this->assertGreaterThan( 0, $published );

		Baton_Telemetry::maybe_send_heartbeat();
		$this->assertSame( array( 'heartbeat' ), $this->flush_events() );

		$flushed = $this->flushed_requests();
		$this->assertSame( 1, count( $flushed ) );
		$body = $flushed[0]['body'];
		$this->assertIsArray( $body );

		$this->assertSame( 4, $body['workflow_count'] );
		$this->assertSame( 1.8, $body['avg_steps'] ); // round( (1 + 3 + 2 + 1) / 4, 1 ).
		$this->assertTrue( $body['uses_loops'] );
		$this->assertTrue( $body['uses_filters'] );
		$this->assertTrue( $body['uses_nesting'] );
		$this->assertSame( array( 'baton/save-state' ), $body['uses_utilities'] );
		$this->assertSame( array( 'rest' => 1, 'cli' => 1, 'mcp' => 0 ), $body['exposed_by_channel'] );
	}

	/**
	 * Privacy: a workflow with a sensitive title, URL-like inputs, and the
	 * admin email produces a payload that leaks none of it; ability names
	 * appear as namespace prefixes only.
	 */
	public function test_payload_privacy(): void {
		global $wpdb;

		$this->enable_endpoint();
		$this->capture_requests();

		$this->original_admin_email = (string) get_option( 'admin_email' );
		update_option( 'admin_email', 'sensitive-admin@private-corp.example' );

		$sensitive_title = 'Stratos Rocket Blueprints — Confidential';
		$url_input       = 'https://private-crm.example.org/v1/contacts?token=supersecret123';
		$admin_email     = 'sensitive-admin@private-corp.example';

		$post_id = $this->create_workflow(
			$sensitive_title,
			'publish',
			array(
				'initial_input' => array( 'email' => $admin_email ),
				'steps'         => array(
					array(
						'ability'        => 'baton-test/echo',
						'input'          => array( 'api_url' => $url_input ),
						'input_mappings' => array( array( 'source' => 'initial', 'path' => 'email', 'target' => '' ) ),
					),
				),
			),
			array( 'rest', 'mcp' )
		);

		Baton_Telemetry::on_workflow_saved( $post_id, Baton_Workflow_CPT::get_definition( $post_id ), array( 'rest', 'mcp' ) );

		$this->assertSame( array( 'first_workflow_saved' ), $this->flush_events() );

		$flushed = $this->flushed_requests();
		$this->assertSame( 1, count( $flushed ) );
		$raw    = (string) $flushed[0]['raw'];
		$body   = $flushed[0]['body'];
		$hidden = array(
			$sensitive_title,
			'Rocket Blueprints',
			$url_input,
			'private-crm.example.org',
			'private-corp.example',
			'sensitive-admin',
			home_url(),
			site_url(),
			'example.org',
			'baton-test/echo',
		);

		foreach ( $hidden as $needle ) {
			$this->assertStringNotContainsString( $needle, $raw, 'Payload leaked sensitive data: ' . $needle );
		}

		$this->assertIsArray( $body );
		$this->assertSame( array( 'first_workflow_saved' ), array( $body['event'] ) );
		$this->assertContains( 'baton-test', $body['ability_namespaces'], 'The test fixture namespace prefix must be included.' );

		foreach ( $body['ability_namespaces'] as $namespace ) {
			$this->assertIsString( $namespace );
			$this->assertStringNotContainsString( '/', $namespace, 'Namespaces must be prefixes only.' );
		}

		// The site identifier is a random UUID, not host- or email-based.
		$this->assertSame( 1, preg_match( '/^[0-9a-f-]{36}$/', (string) $body['site_id'] ) );
		$this->assertSame(
			(string) get_option( Baton_Telemetry::OPTION_SITE_ID ),
			(string) $body['site_id']
		);
	}

	/**
	 * register() hooks the shutdown flush and the weekly cron heartbeat;
	 * the cron callback sends (throttled) once enabled.
	 */
	public function test_register_hooks_and_cron_callback(): void {
		Baton_Telemetry::register();

		$this->assertSame(
			10,
			has_action( 'shutdown', array( 'Baton_Telemetry', 'flush' ) )
		);
		$this->assertSame(
			10,
			has_action( Baton_Telemetry::CRON_HOOK, array( 'Baton_Telemetry', 'maybe_send_heartbeat' ) )
		);

		$this->enable_endpoint();
		$this->capture_requests();

		do_action( Baton_Telemetry::CRON_HOOK );
		$this->assertSame( array( 'heartbeat' ), $this->flush_events() );

		// The transient throttles the cron path too.
		do_action( Baton_Telemetry::CRON_HOOK );
		$this->assertSame( array(), $this->flush_events() );
	}

	/**
	 * Environment classification: Playground host always wins, and local
	 * host suffixes report local for typical dev environments.
	 */
	public function test_detect_environment_playground_and_local_hosts(): void {
		$original = home_url();

		// Playground host short-circuits the whole classification.
		$playground_filter = static function () {
			return 'https://playground.wordpress.net';
		};
		add_filter( 'home_url', $playground_filter, 10, 0 );
		$this->assertSame( 'playground', Baton_Telemetry::detect_environment() );
		remove_filter( 'home_url', $playground_filter, 10 );

		// Local host suffix: local under local/development/production; the
		// staging branch is unaffected.
		$local_filter = static function () {
			return 'http://secret-dev-site.local';
		};
		add_filter( 'home_url', $local_filter, 10, 0 );

		$type     = wp_get_environment_type();
		$expected = in_array( $type, array( 'local', 'development', 'production' ), true ) ? 'local' : ( 'staging' === $type ? 'staging' : 'local' );
		$this->assertSame( $expected, Baton_Telemetry::detect_environment() );

		remove_filter( 'home_url', $local_filter, 10 );

		$this->assertSame( $original, home_url() );
	}

	/**
	 * Direct record_milestone() and flush() honor opt-out and disable kill-switches,
	 * and opting out clears any payload already queued in the same request.
	 */
	public function test_record_milestone_and_flush_honor_kill_switches(): void {
		$this->enable_endpoint();
		$this->capture_requests();

		// Opted out: direct record_milestone() writes nothing and sends nothing.
		Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_OUT );
		$this->assertFalse( Baton_Telemetry::record_milestone( 'first_workflow_saved' ) );
		$this->assertFalse( get_option( Baton_Telemetry::OPTION_MILESTONES ) );
		$this->assertFalse( get_option( Baton_Telemetry::OPTION_SITE_ID ) );
		$this->assertSame( array(), $this->flush_events() );

		// Queue a payload while opted in, then opt out before shutdown flush().
		Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_IN );
		$this->assertSame( array( 'opted_in' ), $this->flush_events() );
		$this->assertTrue( Baton_Telemetry::record_milestone( 'first_workflow_saved' ) );
		Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_OUT );
		$this->assertSame( array(), $this->flush_events() );

		// Queue while opted in, then kill-switch via filter before flush().
		Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_IN );
		$this->assertTrue( Baton_Telemetry::record_milestone( 'first_run_completed' ) );
		add_filter( 'baton_telemetry_disabled', '__return_true' );
		$this->assertSame( array(), $this->flush_events() );
		remove_filter( 'baton_telemetry_disabled', '__return_true' );
	}

	/**
	 * get_site_id() persists a valid UUID even when the option exists as empty.
	 */
	public function test_get_site_id_repairs_empty_option(): void {
		update_option( Baton_Telemetry::OPTION_SITE_ID, '', false );

		$first  = Baton_Telemetry::get_site_id();
		$second = Baton_Telemetry::get_site_id();

		$this->assertNotSame( '', $first );
		$this->assertSame( $first, $second );
	}
}
