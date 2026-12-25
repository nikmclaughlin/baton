<?php
/**
 * Integration tests for the telemetry wiring in existing Baton code paths.
 *
 * @package Baton
 */

declare( strict_types=1 );

/**
 * Covers the handoff's promised wiring: persist_workflow() fires
 * first_workflow_saved (including the stored-surfaces pass-through when the
 * caller sends null), the baton/v1 run endpoint counts palette vs admin
 * runs, the external execution channel methods count their own channels
 * while log_palette_run() stays out of telemetry, the editor-mode route is
 * manage_options-gated and normalizes node → canvas, and opted-out consent
 * keeps every wired path fully inert.
 *
 * Outbound requests are captured with the pre_http_request filter — no real
 * network traffic. The endpoint is supplied via the baton_telemetry_endpoint
 * filter (see tests/php/Test_Telemetry.php for the established pattern).
 */
class Test_Telemetry_Integration extends WP_UnitTestCase {

	use Baton_Test_Table_State_Trait;

	/**
	 * Fake ingest endpoint URL used with the baton_telemetry_endpoint filter.
	 *
	 * @var string
	 */
	private const FAKE_ENDPOINT = 'https://telemetry.example.com/telemetry';

	/**
	 * Captured outbound requests: URL, raw body, and decoded payload.
	 *
	 * @var array<int, array<string, mixed>>
	 */
	private $requests = array();

	/**
	 * Requests flushed by the most recent flush_events() call.
	 *
	 * @var array<int, array<string, mixed>>
	 */
	private $flushed_requests = array();

	/**
	 * Runs before each test: clean telemetry state, enable the endpoint,
	 * and simulate a cookie-authenticated admin.
	 */
	public function set_up(): void {
		parent::set_up();

		if ( ! function_exists( 'wp_get_abilities' ) ) {
			$this->markTestSkipped( 'Abilities API is not available in this WordPress version.' );
		}

		wp_set_current_user( self::factory()->user->create( array( 'role' => 'administrator' ) ) );

		// Channel log methods append saved-values rows; keep the table
		// available regardless of what earlier test classes did to it.
		$this->drop_baton_table();
		Baton_Saved_Values::install();

		if ( ! function_exists( 'baton_tests_ensure_abilities_registered' ) ) {
			require_once dirname( __DIR__ ) . '/fixtures/test-abilities.php';
		}

		$registration_error = baton_tests_ensure_abilities_registered();
		if ( '' !== $registration_error ) {
			$this->fail( $registration_error );
		}

		$this->requests         = array();
		$this->flushed_requests = array();

		$this->delete_telemetry_state();
		Baton_Telemetry::reset_for_tests();

		remove_all_filters( 'baton_telemetry_endpoint' );
		remove_all_filters( 'baton_telemetry_disabled' );
		remove_all_filters( 'baton_telemetry_default_enabled' );
		remove_all_filters( 'pre_http_request' );

		$this->enable_endpoint();
		$this->capture_requests();

		// Simulate the browser auth handshake for REST dispatches.
		$GLOBALS['wp_rest_auth_cookie'] = true;
	}

	/**
	 * Runs after each test: clean telemetry state and the auth-cookie flag.
	 */
	public function tear_down(): void {
		$this->drop_baton_table();

		$this->delete_telemetry_state();
		Baton_Telemetry::reset_for_tests();

		remove_all_filters( 'baton_telemetry_endpoint' );
		remove_all_filters( 'baton_telemetry_disabled' );
		remove_all_filters( 'baton_telemetry_default_enabled' );
		remove_all_filters( 'pre_http_request' );

		$GLOBALS['wp_rest_auth_cookie'] = null;

		parent::tear_down();
	}

	/**
	 * Deleting telemetry state between tests (options, transient, cron).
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
	 * Install the pre_http_request capture.
	 */
	private function capture_requests(): void {
		add_filter(
			'pre_http_request',
			function ( $preempt, $parsed_args, $url ) {
				$raw = ( isset( $parsed_args['body'] ) && is_scalar( $parsed_args['body'] ) )
					? (string) $parsed_args['body']
					: '';

				$this->requests[] = array(
					'url'  => (string) $url,
					'raw'  => $raw,
					'body' => '' !== $raw ? json_decode( $raw, true ) : null,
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
	 * Count outbound requests without flushing.
	 *
	 * @return int
	 */
	private function request_count(): int {
		return count( $this->requests );
	}

	/**
	 * Count outbound requests after a flush (requests sent during it).
	 *
	 * @return int
	 */
	private function flushed_request_count(): int {
		return count( $this->flushed_requests );
	}

	/**
	 * The WP 6.9 registration-gate notices a published-workflow save fires
	 * outside wp_abilities_api_init (unregister on every save; the
	 * wp_register_ability no-op on publishing).
	 */
	private function expect_publish_save_notices(): void {
		$this->setExpectedIncorrectUsage( 'WP_Abilities_Registry::unregister' );
		$this->setExpectedIncorrectUsage( 'wp_register_ability' );
	}

	/**
	 * Create a published workflow post (expects the save_post notices).
	 *
	 * @param string $title Workflow title.
	 * @return int Post ID.
	 */
	private function create_workflow( string $title = 'Telemetry workflow' ): int {
		$this->expect_publish_save_notices();

		$post_id = (int) wp_insert_post(
			array(
				'post_type'   => Baton_Workflow_CPT::POST_TYPE,
				'post_status' => 'publish',
				'post_title'  => $title,
			)
		);

		$this->assertGreaterThan( 0, $post_id );

		return $post_id;
	}

	/**
	 * A minimal one-step workflow definition (echo fixture ability).
	 *
	 * @return array<string, mixed>
	 */
	private function one_step_definition(): array {
		return array(
			'steps'         => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array( 'text' => 'hello' ),
				),
			),
			'initial_input' => array(),
		);
	}

	/**
	 * Publish a workflow through Baton_Admin::persist_workflow().
	 *
	 * @param int                     $post_id  Workflow post ID.
	 * @param array<string, mixed>    $definition Definition to persist.
	 * @param array<int, string>|null $surfaces Surfaces param (null = stored map).
	 */
	private function persist_published( int $post_id, array $definition, ?array $surfaces = null ): void {
		$this->expect_publish_save_notices();

		Baton_Admin::persist_workflow( $post_id, $definition, '{}', $surfaces );
	}

	/**
	 * A synthetic runner report for the channel log methods.
	 *
	 * @param string $run_id Report run_id.
	 * @return array<string, mixed>
	 */
	private function channel_report( string $run_id ): array {
		return array(
			'run_id'  => $run_id,
			'success' => true,
			'steps'   => array(
				array(
					'ability' => 'baton-test/echo',
					'success' => true,
				),
			),
		);
	}

	/**
	 * Dispatch a run request to the baton/v1 run endpoint.
	 *
	 * @param int                   $workflow_id Workflow post ID.
	 * @param array<string, string> $body        Body params (trigger…).
	 * @return WP_REST_Response
	 */
	private function dispatch_run( int $workflow_id, array $body = array() ): WP_REST_Response {
		$request = new WP_REST_Request( 'POST', '/baton/v1/workflows/' . $workflow_id . '/run' );
		$request->set_header( 'X-WP-Nonce', wp_create_nonce( 'wp_rest' ) );

		foreach ( $body as $key => $value ) {
			$request->set_param( $key, $value );
		}

		return rest_do_request( $request );
	}

	/**
	 * Dispatch the editor-mode telemetry endpoint.
	 *
	 * @param string $mode Mode body param.
	 * @return WP_REST_Response
	 */
	private function dispatch_editor_mode( string $mode ): WP_REST_Response {
		$request = new WP_REST_Request( 'POST', '/baton/v1/telemetry/editor-mode' );
		$request->set_header( 'X-WP-Nonce', wp_create_nonce( 'wp_rest' ) );
		$request->set_param( 'mode', $mode );

		return rest_do_request( $request );
	}

	/**
	 * The runs_by_channel map stored in the counters option.
	 *
	 * @return array<string, int>
	 */
	private function stored_run_counters(): array {
		$stored = get_option( Baton_Telemetry::OPTION_COUNTERS );

		if ( ! is_array( $stored ) || ! isset( $stored['runs_by_channel'] ) || ! is_array( $stored['runs_by_channel'] ) ) {
			return array();
		}

		return $stored['runs_by_channel'];
	}

	/**
	 * The stored editor_mode counter value ('' when the option is unset).
	 *
	 * @return string
	 */
	private function stored_editor_mode(): string {
		$stored = get_option( Baton_Telemetry::OPTION_COUNTERS );

		if ( ! is_array( $stored ) || ! isset( $stored['editor_mode'] ) || ! is_string( $stored['editor_mode'] ) ) {
			return '';
		}

		return $stored['editor_mode'];
	}

	/**
	 * A persist_workflow save fires the once-only first_workflow_saved
	 * milestone.
	 */
	public function test_persist_workflow_fires_first_workflow_saved(): void {
		$post_id     = $this->create_workflow();
		$definition  = $this->one_step_definition();
		$definition['steps'][0]['input']['query'] = 'SELECT * FROM wp_users';

		$this->persist_published( $post_id, $definition );

		$this->assertSame( array( 'first_workflow_saved' ), $this->flush_events() );
		$this->assertSame( array( 'first_workflow_saved' => 1 ), get_option( Baton_Telemetry::OPTION_MILESTONES ) );

		// Never includes workflow step input or the workflow title in the
		// payload.
		$payload = $this->flushed_requests[0]['body'];
		$this->assertIsArray( $payload );
		$raw_payload = (string) wp_json_encode( $payload );
		$this->assertStringNotContainsString( 'SELECT * FROM wp_users', $raw_payload );
		$this->assertStringNotContainsString( 'Telemetry workflow', $raw_payload );
	}

	/**
	 * A null surfaces param makes telemetry see the stored surface map: the
	 * first save (1 step, no sent surfaces) fires first_workflow_saved and
	 * the next save fires first_external_exposed from the stored map.
	 */
	public function test_persist_workflow_passes_stored_surfaces_when_surfaces_param_is_null(): void {
		$post_id = $this->create_workflow();
		Baton_Workflow_CPT::save_surfaces( $post_id, array( 'rest' ) );

		$definition = $this->one_step_definition();

		// First save: fires first_workflow_saved (1 step).
		$this->persist_published( $post_id, $definition );
		$this->assertSame( array( 'first_workflow_saved' ), $this->flush_events() );

		// Second save (simulating a later request with an empty queue):
		// first_workflow_saved is once-only; the stored surface map passed
		// by persist_workflow() fires first_external_exposed with the
		// surfaces it actually saw.
		$this->persist_published( $post_id, $definition );
		$events = $this->flush_events();

		$this->assertSame( array( 'first_external_exposed' ), $events );
		$this->assertSame( 1, $this->flushed_request_count() );

		$payload = $this->flushed_requests[0]['body'];
		$this->assertIsArray( $payload );
		$this->assertSame( 'first_external_exposed', $payload['event'] );
		$this->assertSame( array( 'rest' ), $payload['event_meta']['surfaces'] );
	}

	/**
	 * The REST run endpoint counts palette and admin runs in their own
	 * channels, and only the first run's milestone is queued per request
	 * budget (the palette external-run milestone stays unseen, not lost).
	 */
	public function test_rest_run_endpoint_counts_admin_and_palette_channels(): void {
		$post_id    = $this->create_workflow();
		$definition = $this->one_step_definition();

		Baton_Workflow_CPT::save_definition( $post_id, $definition );

		// Plain admin run.
		$plain = $this->dispatch_run( $post_id );
		$this->assertSame( 200, $plain->get_status() );

		$report = $plain->get_data();
		$this->assertTrue( (bool) $report['success'] );

		$this->assertSame(
			array(
				'admin'   => 1,
				'palette' => 0,
				'rest'    => 0,
				'cli'     => 0,
				'mcp'     => 0,
			),
			$this->stored_run_counters()
		);

		// Palette auto-run.
		$palette = $this->dispatch_run( $post_id, array( 'trigger' => 'palette' ) );
		$this->assertSame( 200, $palette->get_status() );

		$this->assertSame(
			array(
				'admin'   => 1,
				'palette' => 1,
				'rest'    => 0,
				'cli'     => 0,
				'mcp'     => 0,
			),
			$this->stored_run_counters()
		);

		// One queued payload (the admin run's first_run_completed) reaches
		// the endpoint; the palette run's milestones stay unseen for a
		// later request without being lost or double-counted.
		$this->assertSame( array( 'first_run_completed' ), $this->flush_events() );

		$payload = $this->flushed_requests[0]['body'];
		$this->assertIsArray( $payload );
		$this->assertSame( 'admin', $payload['event_meta']['channel'] );
		$this->assertSame( 'success', $payload['event_meta']['status'] );
		$this->assertSame( 1, $payload['event_meta']['step_count'] );
		$this->assertSame( 1, $payload['runs_by_channel']['admin'] );
	}

	/**
	 * Baton_External_Execution::log_cli_run() counts the cli channel.
	 */
	public function test_log_cli_run_counts_cli_channel(): void {
		$post_id = $this->create_workflow();

		Baton_External_Execution::log_cli_run( $post_id, array(), $this->channel_report( 'run-cli-1' ) );

		$this->assertSame(
			array(
				'admin'   => 0,
				'palette' => 0,
				'rest'    => 0,
				'cli'     => 1,
				'mcp'     => 0,
			),
			$this->stored_run_counters()
		);

		$this->assertSame( array( 'first_run_completed' ), $this->flush_events() );

		$payload = $this->flushed_requests[0]['body'];
		$this->assertIsArray( $payload );
		$this->assertSame( 'cli', $payload['event_meta']['channel'] );
	}

	/**
	 * log_rest_run() and log_mcp_run() count their own channels.
	 */
	public function test_log_rest_and_mcp_runs_count_their_channels(): void {
		$post_id = $this->create_workflow();

		Baton_External_Execution::log_rest_run( $post_id, array(), $this->channel_report( 'run-rest-1' ) );
		Baton_External_Execution::log_mcp_run( $post_id, array(), $this->channel_report( 'run-mcp-1' ) );

		$this->assertSame(
			array(
				'admin'   => 0,
				'palette' => 0,
				'rest'    => 1,
				'cli'     => 0,
				'mcp'     => 1,
			),
			$this->stored_run_counters()
		);

		$this->assertSame( array( 'first_run_completed' ), $this->flush_events() );
	}

	/**
	 * log_palette_run() deliberately does not touch telemetry (the palette
	 * channel is counted by the run endpoint to avoid double counting).
	 */
	public function test_log_palette_run_does_not_increment(): void {
		$post_id = $this->create_workflow();

		Baton_External_Execution::log_palette_run( $post_id, array(), $this->channel_report( 'run-palette-1' ) );

		$this->assertSame( false, get_option( Baton_Telemetry::OPTION_COUNTERS ) );
		$this->assertSame( false, get_option( Baton_Telemetry::OPTION_MILESTONES ) );

		$this->assertSame( array(), $this->flush_events() );
		$this->assertSame( 0, $this->request_count() );
		$this->assertSame( 0, $this->flushed_request_count() );
	}

	/**
	 * The editor-mode endpoint is manage_options-gated: a subscriber gets
	 * the shared permission error and telemetry writes nothing.
	 */
	public function test_editor_mode_route_requires_manage_options(): void {
		wp_set_current_user( self::factory()->user->create( array( 'role' => 'subscriber' ) ) );

		$response = $this->dispatch_editor_mode( 'node' );

		$this->assertSame( 403, $response->get_status() );
		$this->assertSame( 'baton_rest_forbidden', $response->get_data()['code'] );

		$this->assertSame( false, get_option( Baton_Telemetry::OPTION_COUNTERS ) );
		$this->assertSame( false, get_option( Baton_Telemetry::OPTION_MILESTONES ) );
	}

	/**
	 * The editor-mode endpoint normalizes the editor's 'node' to telemetry's
	 * 'canvas' and stores the switches in the counters option.
	 */
	public function test_editor_mode_route_normalizes_node_to_canvas(): void {
		// Switch to Stack (stored default is canvas: an actual change).
		$response = $this->dispatch_editor_mode( 'stack' );
		$this->assertSame( 200, $response->get_status() );
		$this->assertSame( array( 'ok' => true ), $response->get_data() );
		$this->assertSame( 'stack', $this->stored_editor_mode() );

		$this->assertSame( array( 'editor_mode_switched' ), $this->flush_events() );
		$payload = $this->flushed_requests[0]['body'];
		$this->assertIsArray( $payload );
		$this->assertSame( 'stack', $payload['event_meta']['to'] );

		// Switch back with the editor's vocabulary: 'node' is stored as
		// telemetry's 'canvas'.
		$response = $this->dispatch_editor_mode( 'node' );
		$this->assertSame( 200, $response->get_status() );
		$this->assertSame( array( 'ok' => true ), $response->get_data() );
		$this->assertSame( 'canvas', $this->stored_editor_mode() );

		// The editor_mode_switched milestone is once-only by design; the
		// counter still moved.
		$this->assertSame( array(), $this->flush_events() );
		$this->assertSame( array( 'editor_mode_switched' => 1 ), get_option( Baton_Telemetry::OPTION_MILESTONES ) );
	}

	/**
	 * opted_out consent keeps every wired path fully inert: save, run
	 * endpoint, the channel log methods, the editor-mode event, and the
	 * flush produce zero outbound requests and zero telemetry writes.
	 */
	public function test_opted_out_consent_sends_nothing_across_save_and_run(): void {
		$this->assertTrue( Baton_Telemetry::set_consent( 'opted_out' ) );

		$post_id     = $this->create_workflow();
		$definition  = $this->one_step_definition();
		$definition['steps'][0]['input']['secret'] = 'super-secret-value';

		// Save through persist_workflow.
		$this->expect_publish_save_notices();
		Baton_Admin::persist_workflow( $post_id, $definition, '{}' );

		// Run through the REST endpoint.
		$response = $this->dispatch_run( $post_id );
		$this->assertSame( 200, $response->get_status() );

		// Channel log methods.
		Baton_External_Execution::log_rest_run( $post_id, array(), $this->channel_report( 'run-rest-2' ) );
		Baton_External_Execution::log_cli_run( $post_id, array(), $this->channel_report( 'run-cli-2' ) );
		Baton_External_Execution::log_mcp_run( $post_id, array(), $this->channel_report( 'run-mcp-2' ) );

		// Editor-mode event and the weekly cron hook.
		Baton_Telemetry::on_editor_mode( 'stack' );
		do_action( Baton_Telemetry::CRON_HOOK );

		$this->assertSame( array(), $this->flush_events() );
		$this->assertSame( 0, $this->request_count() );
		$this->assertSame( 0, $this->flushed_request_count() );

		// Nothing was written while opted out.
		$this->assertSame( 'opted_out', Baton_Telemetry::get_consent() );
		$this->assertFalse( get_option( Baton_Telemetry::OPTION_SITE_ID ), 'Site ID must never be generated while opted out.' );
		$this->assertFalse( get_option( Baton_Telemetry::OPTION_MILESTONES ) );
		$this->assertFalse( get_option( Baton_Telemetry::OPTION_COUNTERS ) );
		$this->assertFalse( get_transient( Baton_Telemetry::TRANSIENT_LAST_PING ) );
		$this->assertFalse( wp_next_scheduled( Baton_Telemetry::CRON_HOOK ) );
	}
}
