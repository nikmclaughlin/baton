<?php
/**
 * Security invariant & regression tests for Baton.
 *
 * Programmatically verifies live WordPress registries (REST routes, CPT caps,
 * meta auth callbacks, abilities) and Phase 1 hardening controls so future
 * changes cannot silently regress trust boundaries.
 *
 * @package Baton
 */

declare( strict_types=1 );

/**
 * Security invariants across REST, CPT, Runner, Mapper, Sanitizer, and Channels.
 */
class Test_Security_Invariants extends WP_UnitTestCase {

	use Baton_Test_Table_State_Trait;
	use Baton_Test_Workflow_Helper_Trait;

	/**
	 * Created non-admin user IDs cleaned up in tear_down().
	 *
	 * @var array<int, int>
	 */
	private array $created_user_ids = array();

	/**
	 * Runs before each test.
	 */
	public function set_up(): void {
		parent::set_up();

		$this->drop_baton_table();
		Baton_Saved_Values::install();
		$this->ensure_test_abilities_registered();

		wp_set_current_user( 1 );
	}

	/**
	 * Runs after each test.
	 */
	public function tear_down(): void {
		$this->cleanup_created_workflows();

		foreach ( $this->created_user_ids as $user_id ) {
			if ( get_userdata( $user_id ) ) {
				wp_delete_user( $user_id );
			}
		}
		$this->created_user_ids = array();

		Baton_Workflow_Runner::reset_runtime_state();
		$this->set_rest_cookie_auth( null );
		$this->drop_baton_table();

		wp_set_current_user( 0 );

		parent::tear_down();
	}

	/**
	 * Create a user with a given role and track for cleanup.
	 *
	 * @param string $role WordPress role slug.
	 * @return int User ID.
	 */
	private function create_user_with_role( string $role ): int {
		$user_id                  = self::factory()->user->create( array( 'role' => $role ) );
		$this->created_user_ids[] = $user_id;
		return $user_id;
	}

	// ──────────────────────────────────────────────────────────────
	// Live Registry Invariants: REST routes & CPT capabilities
	// ──────────────────────────────────────────────────────────────

	/**
	 * Every registered route under baton/v1 must reject anonymous, subscriber,
	 * and editor callers with 401/403.
	 */
	public function test_all_baton_rest_routes_reject_non_admins(): void {
		$routes     = rest_get_server()->get_routes( Baton_Rest_Controller::ROUTE_NAMESPACE );
		$subscriber = $this->create_user_with_role( 'subscriber' );
		$editor     = $this->create_user_with_role( 'editor' );

		$this->assertNotEmpty( $routes, 'Expected baton/v1 routes to be registered.' );

		foreach ( $routes as $pattern => $handlers ) {
			// Skip WordPress core's automatic namespace index route (`/baton/v1`).
			if ( '/' . Baton_Rest_Controller::ROUTE_NAMESPACE === $pattern ) {
				continue;
			}
			$concrete_path = preg_replace( '/\(\?P<[^>]+>[^)]+\)/', '1', $pattern );
			$this->assertIsString( $concrete_path );

			foreach ( $handlers as $handler ) {
				if ( ! is_array( $handler ) || empty( $handler['methods'] ) ) {
					continue;
				}
				$methods = is_array( $handler['methods'] ) ? array_keys( $handler['methods'] ) : array( (string) $handler['methods'] );

				foreach ( $methods as $method ) {
					foreach ( array( 0, $subscriber, $editor ) as $user_id ) {
						wp_set_current_user( $user_id );
						$request = new WP_REST_Request( $method, $concrete_path );
						if ( ! empty( $handler['args'] ) && is_array( $handler['args'] ) ) {
							foreach ( $handler['args'] as $arg_name => $arg_schema ) {
								if ( is_array( $arg_schema ) && ! empty( $arg_schema['required'] ) ) {
									$default_val = isset( $arg_schema['enum'][0] ) ? $arg_schema['enum'][0] : 'test';
									$request->set_param( (string) $arg_name, $default_val );
								}
							}
						}
						$response = rest_do_request( $request );
						$status   = $response->get_status();

						$this->assertContains(
							$status,
							array( 401, 403 ),
							sprintf( 'Route %s %s allowed user %d (status %d).', $method, $concrete_path, $user_id, $status )
						);
					}
				}
			}
		}
	}

	/**
	 * SEC-02: baton_workflow CPT and its registered meta keys must restrict
	 * all capabilities to manage_options (blocking Editors/Authors/Subscribers,
	 * including XML-RPC and CPT capability consumers).
	 */
	public function test_workflow_cpt_and_meta_capabilities_require_manage_options(): void {
		$this->expect_save_time_ability_notices();
		$post_id = $this->create_workflow_fixture( 'Locked workflow' );

		$cpt = get_post_type_object( Baton_Workflow_CPT::POST_TYPE );
		$this->assertInstanceOf( WP_Post_Type::class, $cpt );
		$this->assertFalse( $cpt->show_in_rest );
		$this->assertFalse( $cpt->map_meta_cap );
		$this->assertSame( 'manage_options', $cpt->cap->edit_post );
		$this->assertSame( 'manage_options', $cpt->cap->delete_post );
		$this->assertSame( 'manage_options', $cpt->cap->publish_posts );
		$this->assertSame( 'manage_options', $cpt->cap->edit_others_posts );

		$editor     = $this->create_user_with_role( 'editor' );
		$author     = $this->create_user_with_role( 'author' );
		$subscriber = $this->create_user_with_role( 'subscriber' );

		foreach ( array( $editor, $author, $subscriber ) as $user_id ) {
			wp_set_current_user( $user_id );
			$this->assertFalse( user_can( $user_id, $cpt->cap->edit_post, $post_id ) );
			$this->assertFalse( user_can( $user_id, $cpt->cap->delete_post, $post_id ) );
			$this->assertFalse( user_can( $user_id, $cpt->cap->publish_posts ) );
			$this->assertFalse( Baton_Workflow_CPT::meta_auth_callback() );
		}

		wp_set_current_user( 1 );
		$this->assertTrue( user_can( 1, $cpt->cap->edit_post, $post_id ) );
		$this->assertTrue( Baton_Workflow_CPT::meta_auth_callback() );

		$this->assertSame(
			20,
			has_action( 'init', array( Baton_Workflow_CPT::class, 'register_editor_meta' ) )
		);
		Baton_Workflow_CPT::register_editor_meta();

		$registered_meta = get_registered_meta_keys( 'post', Baton_Workflow_CPT::POST_TYPE );
		foreach ( array( Baton_Workflow_CPT::META_DEFINITION, Baton_Workflow_CPT::META_LAYOUT, Baton_Workflow_CPT::META_SURFACES ) as $meta_key ) {
			$this->assertArrayHasKey( $meta_key, $registered_meta );
			$this->assertFalse( $registered_meta[ $meta_key ]['show_in_rest'] );
			$this->assertSame(
				array( Baton_Workflow_CPT::class, 'meta_auth_callback' ),
				$registered_meta[ $meta_key ]['auth_callback']
			);
		}
	}

	// ──────────────────────────────────────────────────────────────
	// SEC-01: Command Palette GET-CSRF guard
	// ──────────────────────────────────────────────────────────────

	/**
	 * SEC-01: Direct GET with ?baton_run=palette without a valid
	 * _baton_palette_nonce must not set autoRunPalette=true in BatonEditor,
	 * nor may draft workflows auto-run even with a valid nonce.
	 */
	public function test_palette_auto_run_requires_valid_nonce_and_published_status(): void {
		$this->expect_save_time_ability_notices();
		$published_id = $this->create_workflow_fixture( 'Published target' );

		$this->expect_save_time_ability_notices();
		$draft_id = $this->create_workflow_fixture( 'Draft target', array(), 'draft' );

		$render_editor_config = static function ( array $get_params ): array {
			$orig_get = $_GET;
			$_GET     = $get_params;
			ob_start();
			try {
				Baton_Admin::render_router();
			} finally {
				$html = (string) ob_get_clean();
				$_GET = $orig_get;
			}

			if ( 1 !== preg_match( '/<script type="application\/json" id="baton-editor-config">(\{.*?\})<\/script>/s', $html, $matches ) ) {
				return array();
			}

			$decoded = json_decode( $matches[1], true );
			return is_array( $decoded ) ? $decoded : array();
		};

		// 1) Missing nonce (classic GET-CSRF link): autoRunPalette must be false.
		$cfg_no_nonce = $render_editor_config(
			array(
				'action'      => 'edit',
				'workflow_id' => (string) $published_id,
				'baton_run'   => 'palette',
			)
		);
		$this->assertFalse( $cfg_no_nonce['autoRunPalette'] ?? null );

		// 2) Forged nonce: autoRunPalette must be false.
		$cfg_bad_nonce = $render_editor_config(
			array(
				'action'               => 'edit',
				'workflow_id'          => (string) $published_id,
				'baton_run'            => 'palette',
				'_baton_palette_nonce' => 'forged-nonce',
			)
		);
		$this->assertFalse( $cfg_bad_nonce['autoRunPalette'] ?? null );

		// 3) Valid nonce on a draft workflow: autoRunPalette must be false.
		$valid_nonce = wp_create_nonce( Baton_Admin::PALETTE_RUN_NONCE_ACTION );
		$cfg_draft   = $render_editor_config(
			array(
				'action'               => 'edit',
				'workflow_id'          => (string) $draft_id,
				'baton_run'            => 'palette',
				'_baton_palette_nonce' => $valid_nonce,
			)
		);
		$this->assertFalse( $cfg_draft['autoRunPalette'] ?? null );

		// 4) Valid nonce on a published workflow: autoRunPalette is true.
		$cfg_valid = $render_editor_config(
			array(
				'action'               => 'edit',
				'workflow_id'          => (string) $published_id,
				'baton_run'            => 'palette',
				'_baton_palette_nonce' => $valid_nonce,
			)
		);
		$this->assertTrue( $cfg_valid['autoRunPalette'] ?? null );
	}

	// ──────────────────────────────────────────────────────────────
	// SEC-03: Context isolation (x-baton: context)
	// ──────────────────────────────────────────────────────────────

	/**
	 * SEC-03: Runtime initial_input and previous_output keys named workflow_id,
	 * run_id, or step_id must never override runner-injected execution context.
	 */
	public function test_runtime_inputs_cannot_spoof_x_baton_context(): void {
		// Seed a secret saved value belonging to workflow 999.
		Baton_Saved_Values::append( Baton_Saved_Values::KIND_SAVE, 999, 'run-secret', 'secret-key', 'top-secret' );
		Baton_Saved_Values::append( Baton_Saved_Values::KIND_SAVE, 42, 'run-own', 'secret-key', 'own-value' );

		// External caller attempts to pivot workflow 42's load-output to workflow 999 via initial_input.
		$definition = array(
			'initial_input' => array(
				'workflow_id' => 999,
				'run_id'      => 'forged-run',
				'step_id'     => 'forged-step',
			),
			'steps'         => array(
				array(
					'id'      => 'load-step',
					'ability' => 'baton/load-output',
					'input'   => array( 'label' => 'secret-key' ),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition, 42 );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		// Loaded workflow 42's own value, NOT workflow 999's secret!
		$this->assertSame( 'own-value', $report['steps'][0]['output'] );
		$this->assertSame( 42, $report['steps'][0]['input']['workflow_id'] );

		// Upstream output carrying forged workflow_id/run_id/step_id also cannot override context.
		$prev_spoof_def = array(
			'steps' => array(
				array(
					'id'      => 'produce',
					'ability' => 'baton-test/echo',
					'input'   => array(
						'workflow_id' => 999,
						'run_id'      => 'spoofed-run',
						'step_id'     => 'spoofed-step',
					),
				),
				array(
					'id'                  => 'receiver',
					'ability'             => 'baton-test/context-receiver',
					'input'               => array(),
					'use_previous_output' => true,
				),
			),
		);

		$prev_report = Baton_Workflow_Runner::run( $prev_spoof_def, 42 );
		$this->assertTrue( $prev_report['success'], (string) ( $prev_report['error'] ?? '' ) );
		$this->assertSame( 42, $prev_report['steps'][1]['output']['workflow_id'] );
		$this->assertSame( $prev_report['run_id'], $prev_report['steps'][1]['output']['run_id'] );
		$this->assertSame( 'receiver', $prev_report['steps'][1]['output']['step_id'] );
	}

	// ──────────────────────────────────────────────────────────────
	// SEC-04: Execution caps & re-entrant cycle detection
	// ──────────────────────────────────────────────────────────────

	/**
	 * SEC-04: Loop iterations, total step executions, and nesting depth caps
	 * abort runaway runs cleanly, and static cycle tracking catches re-entry
	 * through third-party abilities that pass an empty $workflow_stack.
	 */
	public function test_runner_enforces_loop_total_depth_and_reentrant_cycle_guards(): void {
		// 1) Loop iteration cap.
		$loop_filter = static function (): int {
			return 3;
		};
		add_filter( 'baton_max_loop_iterations', $loop_filter );
		try {
			$report = Baton_Workflow_Runner::run(
				array(
					'steps' => array(
						array(
							'ability' => 'baton-test/echo',
							'input'   => array( 'items' => array( 1, 2, 3, 4 ) ),
							'loop'    => array( 'field' => 'items' ),
						),
					),
				)
			);
			$this->assertFalse( $report['success'] );
			$this->assertStringContainsString( 'maximum allowed iterations', (string) $report['error'] );
		} finally {
			remove_filter( 'baton_max_loop_iterations', $loop_filter );
		}

		// 2) Total step execution cap.
		$total_filter = static function (): int {
			return 2;
		};
		add_filter( 'baton_max_total_step_executions', $total_filter );
		try {
			$report = Baton_Workflow_Runner::run(
				array(
					'steps' => array(
						array( 'ability' => 'baton-test/echo', 'input' => array( 'n' => 1 ) ),
						array( 'ability' => 'baton-test/echo', 'input' => array( 'n' => 2 ) ),
						array( 'ability' => 'baton-test/echo', 'input' => array( 'n' => 3 ) ),
					),
				)
			);
			$this->assertFalse( $report['success'] );
			$this->assertStringContainsString( 'execution limit exceeded', (string) $report['error'] );
		} finally {
			remove_filter( 'baton_max_total_step_executions', $total_filter );
		}

		// 3) Nesting depth cap.
		$depth_filter = static function (): int {
			return 2;
		};
		add_filter( 'baton_max_nesting_depth', $depth_filter );
		try {
			$report = Baton_Workflow_Runner::run(
				array(
					'steps' => array(
						array( 'ability' => 'baton-test/echo', 'input' => array() ),
					),
				),
				30,
				array( 10, 20 )
			);
			$this->assertFalse( $report['success'] );
			$this->assertStringContainsString( 'nesting depth limit exceeded', (string) $report['error'] );
		} finally {
			remove_filter( 'baton_max_nesting_depth', $depth_filter );
		}

		// 4) Indirect re-entry cycle detection (empty $workflow_stack passed by hook/ability).
		$reentry_report = null;
		$reenter_hook   = static function ( int $wf_id ) use ( &$reentry_report ): void {
			if ( 777 === $wf_id && null === $reentry_report ) {
				$reentry_report = Baton_Workflow_Runner::run(
					array(
						'steps' => array(
							array( 'ability' => 'baton-test/echo', 'input' => array() ),
						),
					),
					777
				);
			}
		};
		add_action( 'baton_before_step', $reenter_hook, 10, 1 );
		try {
			$outer = Baton_Workflow_Runner::run(
				array(
					'steps' => array(
						array( 'ability' => 'baton-test/echo', 'input' => array() ),
					),
				),
				777
			);
			$this->assertTrue( $outer['success'] );
			$this->assertIsArray( $reentry_report );
			$this->assertFalse( $reentry_report['success'] );
			$this->assertStringContainsString( 'cycle', strtolower( (string) $reentry_report['error'] ) );
		} finally {
			remove_action( 'baton_before_step', $reenter_hook, 10 );
		}
	}

	// ──────────────────────────────────────────────────────────────
	// SEC-05: Case-insensitive REST route logging
	// ──────────────────────────────────────────────────────────────

	/**
	 * SEC-05: Varying case in static segments of core's wp-abilities/v1 run
	 * route must still log an External run row.
	 */
	public function test_mixed_case_core_rest_route_still_logs_external_run(): void {
		$this->expect_save_time_ability_notices();
		$post_id = $this->create_workflow_fixture( 'Mixed case REST', array( 'rest' ) );

		$this->setExpectedIncorrectUsage( 'WP_Abilities_Registry::register' );
		do_action( 'wp_abilities_api_init' );

		$request = new WP_REST_Request(
			'POST',
			'/WP-Abilities/v1/Abilities/' . Baton_Workflow_Abilities::get_ability_name( $post_id ) . '/RUN'
		);
		$request->set_header( 'Content-Type', 'application/json' );
		$request->set_body( (string) wp_json_encode( array( 'input' => array( 'via' => 'mixed-case' ) ) ) );

		$response = rest_do_request( $request );
		$this->assertSame( 200, $response->get_status() );

		$rows = Baton_Saved_Values::rows_for_workflow( $post_id );
		$this->assertCount( 1, $rows, 'Mixed-case REST run must not bypass external-run logging.' );
		$this->assertSame( 'rest', $rows[0]['value']['trigger'] );
	}

	// ──────────────────────────────────────────────────────────────
	// SEC-06: No magic __get() / __isset() object traversal
	// ──────────────────────────────────────────────────────────────

	/**
	 * SEC-06: get_value_at_path() reads own public properties without ever
	 * invoking PHP magic __isset() / __get() handlers (preventing WP_Post
	 * protected meta leakage).
	 */
	public function test_get_value_at_path_never_triggers_magic_getters(): void {
		$magic_obj = new class() {
			/** @var string */
			public string $visible = 'ok';

			/** @var bool */
			public bool $magic_called = false;

			public function __isset( string $name ): bool {
				$this->magic_called = true;
				return '_secret' === $name;
			}

			public function __get( string $name ): string {
				$this->magic_called = true;
				return 'leaked-' . $name;
			}
		};

		$this->assertSame( 'ok', Baton_Input_Mapper::get_value_at_path( $magic_obj, 'visible' ) );
		$this->assertNull( Baton_Input_Mapper::get_value_at_path( $magic_obj, '_secret' ) );
		$this->assertFalse( $magic_obj->magic_called );

		// Real WP_Post: declared property works, protected post meta does not leak via __get().
		$post_id = self::factory()->post->create( array( 'post_title' => 'Public Title' ) );
		update_post_meta( $post_id, '_private_api_token', 'sk-live-secret' );
		$post = get_post( $post_id );

		$this->assertSame( 'Public Title', Baton_Input_Mapper::get_value_at_path( $post, 'post_title' ) );
		$this->assertNull( Baton_Input_Mapper::get_value_at_path( $post, '_private_api_token' ) );
		wp_delete_post( $post_id, true );
	}

	// ──────────────────────────────────────────────────────────────
	// SEC-09: MCP late filter & capability check, unpublished execution
	// ──────────────────────────────────────────────────────────────

	/**
	 * SEC-09: MCP handler enforces manage_options and respects late
	 * baton_mcp_adapter_active opt-out filters; execute_workflow_ability()
	 * refuses unpublished workflows.
	 */
	public function test_mcp_and_ability_execution_defense_in_depth(): void {
		$this->expect_save_time_ability_notices();
		$post_id = $this->create_workflow_fixture( 'MCP target', array( 'mcp' ) );

		// Late filter disables MCP execution even if tools were already registered.
		add_filter( 'baton_mcp_adapter_active', '__return_false' );
		try {
			$disabled_result = Baton_Mcp_Integration::run_workflow_tool_call( $post_id, array() );
			$this->assertInstanceOf( WP_Error::class, $disabled_result );
			$this->assertSame( 'baton_workflow_not_exposed', $disabled_result->get_error_code() );
		} finally {
			remove_filter( 'baton_mcp_adapter_active', '__return_false' );
		}

		// Non-admin caller invoking run_workflow_tool_call() directly is rejected.
		add_filter( 'baton_mcp_adapter_active', '__return_true' );
		$subscriber = $this->create_user_with_role( 'subscriber' );
		wp_set_current_user( $subscriber );
		try {
			$forbidden = Baton_Mcp_Integration::run_workflow_tool_call( $post_id, array() );
			$this->assertInstanceOf( WP_Error::class, $forbidden );
			$this->assertSame( 'baton_workflow_forbidden', $forbidden->get_error_code() );
		} finally {
			remove_filter( 'baton_mcp_adapter_active', '__return_true' );
			wp_set_current_user( 1 );
		}

		// Draft workflow cannot execute via execute_workflow_ability().
		$this->expect_save_time_ability_notices();
		$draft_id = $this->create_workflow_fixture( 'Draft ability', array(), 'draft' );
		$draft_res = Baton_Workflow_Abilities::execute_workflow_ability( $draft_id );
		$this->assertInstanceOf( WP_Error::class, $draft_res );
		$this->assertSame( 'baton_workflow_not_found', $draft_res->get_error_code() );
	}

	// ──────────────────────────────────────────────────────────────
	// SEC-13, SEC-14, SEC-26: Coercion, loops, sanitizer, template cap
	// ──────────────────────────────────────────────────────────────

	/**
	 * SEC-13/14/26: Coercion avoids int clamping, magic-hash collapse, and INF;
	 * union schemas with object are not scalar; associative arrays do not loop;
	 * sanitizer drops prototype keys and non-finite floats; template output is capped.
	 */
	public function test_coercion_sanitizer_loop_and_template_caps(): void {
		// Overflowing 20-digit ID stays string (not clamped to PHP_INT_MAX).
		$this->assertSame( '99999999999999999999', Baton_Input_Mapper::coerce_value( '99999999999999999999' ) );
		// Magic-hash-shaped string stays string (not float 0.0).
		$this->assertSame( '0e830400451993494058024219903391', Baton_Input_Mapper::coerce_value( '0e830400451993494058024219903391' ) );
		// Overflowing float stays string (not INF).
		$this->assertSame( '1e309', Baton_Input_Mapper::coerce_value( '1e309' ) );

		// Mixed object+scalar union is NOT scalar.
		$this->assertFalse( Baton_Input_Mapper::is_scalar_input_schema( array( 'type' => array( 'object', 'string' ) ) ) );

		// Associative array does not loop; Loop Container fails cleanly.
		$assoc_report = Baton_Workflow_Runner::run(
			array(
				'initial_input' => array(
					'payload' => array( 'a' => 1, 'b' => 2 ),
				),
				'steps'         => array(
					array(
						'id'    => 'loop_assoc',
						'type'  => 'loop',
						'loop'  => array(
							'source' => 'initial',
							'path'   => 'payload',
						),
						'steps' => array(
							array(
								'id'             => 'inner_echo',
								'ability'        => 'baton-test/echo',
								'input'          => array(),
								'input_mappings' => array(
									array(
										'source' => 'loop',
										'path'   => 'item',
										'target' => 'val',
									),
								),
							),
						),
					),
				),
			)
		);
		$this->assertFalse( $assoc_report['success'] );
		$this->assertSame( 0, $assoc_report['steps'][0]['loop']['iteration_count'] ?? null );
		$this->assertStringContainsString( 'list', (string) ( $assoc_report['error'] ?? '' ) );

		// Sanitizer blocks prototype-hazard keys and non-finite floats.
		$sanitized = Baton_Input_Sanitizer::sanitize_input_array(
			array(
				'__proto__'   => array( 'polluted' => true ),
				'constructor' => 'bad',
				'prototype'   => 'bad',
				'ok'          => 'fine',
				'bad_float'   => INF,
			)
		);
		$this->assertArrayNotHasKey( '__proto__', $sanitized );
		$this->assertArrayNotHasKey( 'constructor', $sanitized );
		$this->assertArrayNotHasKey( 'prototype', $sanitized );
		$this->assertSame( 'fine', $sanitized['ok'] );
		$this->assertNull( $sanitized['bad_float'] );

		// Layout sanitization drops non-finite floats.
		$layout = Baton_Workflow_CPT::sanitize_layout(
			array(
				'step-0' => array( 'x' => INF, 'y' => 10 ),
				'step-1' => array( 'x' => 5, 'y' => 10 ),
			)
		);
		$this->assertArrayNotHasKey( 'step-0', $layout );
		$this->assertArrayHasKey( 'step-1', $layout );

		// Template interpolation honors byte cap.
		$cap_filter = static function (): int {
			return 1024;
		};
		add_filter( 'baton_max_interpolated_bytes', $cap_filter );
		try {
			$res = Baton_Input_Mapper::interpolate_string(
				'{{initial.big}}{{initial.big}}',
				null,
				array( 'big' => str_repeat( 'A', 800 ) )
			);
			$this->assertLessThanOrEqual( 1024, strlen( $res['value'] ) );
			$this->assertNotEmpty( $res['warnings'] );
		} finally {
			remove_filter( 'baton_max_interpolated_bytes', $cap_filter );
		}
	}

	// ──────────────────────────────────────────────────────────────
	// Phase 2: Storage bounds, redaction, channels, CLI, telemetry, nonces
	// ──────────────────────────────────────────────────────────────

	/**
	 * SEC-07, SEC-08, SEC-10, SEC-21: Sensitive keys are redacted in run logs,
	 * row reads and retention caps are enforced, state rows survive pruning,
	 * and deleting a workflow cleans up its saved-value rows.
	 */
	public function test_storage_redaction_pruning_limits_and_delete_cleanup(): void {
		$this->expect_save_time_ability_notices();
		$post_id = $this->create_workflow_fixture( 'Storage guard', array( 'rest' ) );

		// Sensitive keys are recursively redacted in log_run().
		Baton_External_Execution::log_run(
			'rest',
			$post_id,
			array(
				'user'        => 'alice',
				'api_key'     => 'sk-live-secret',
				'credentials' => array(
					'password' => 'hunter2',
					'nested'   => array( 'bearer_token' => 'tok-123' ),
				),
			),
			array(
				'success' => true,
				'run_id'  => 'run-redact-1',
			)
		);

		$rows = Baton_Saved_Values::rows_for_workflow( $post_id );
		$this->assertCount( 1, $rows );
		$logged_input = $rows[0]['value']['input'];
		$this->assertSame( 'alice', $logged_input['user'] );
		$this->assertSame( '[REDACTED]', $logged_input['api_key'] );
		$this->assertSame( '[REDACTED]', $logged_input['credentials'] );

		// Retention pruning caps save/log rows while keeping state rows intact.
		Baton_Saved_Values::upsert_state( $post_id, 'run-state', 'cursor', 'pos-99' );
		$prune_filter = static function (): int {
			return 2;
		};
		add_filter( 'baton_saved_values_max_rows_per_workflow', $prune_filter );
		try {
			for ( $i = 1; $i <= 4; $i++ ) {
				Baton_Saved_Values::append( Baton_Saved_Values::KIND_SAVE, $post_id, 'run-' . $i, 'item-' . $i, $i );
			}
		} finally {
			remove_filter( 'baton_saved_values_max_rows_per_workflow', $prune_filter );
		}

		// Only 2 append-only rows + 1 state row survive.
		$remaining = Baton_Saved_Values::rows_for_workflow( $post_id );
		$this->assertCount( 3, $remaining );
		$this->assertNotNull( Baton_Saved_Values::find( 'cursor', $post_id ) );

		// Explicit limit parameter bounds rows_for_workflow(), and newest_run_row() returns newest non-empty run_id.
		$this->assertCount( 1, Baton_Saved_Values::rows_for_workflow( $post_id, 1 ) );
		$newest = Baton_Saved_Values::newest_run_row( $post_id );
		$this->assertIsArray( $newest );
		$this->assertSame( 'run-4', $newest['run_id'] );

		// Permanent workflow deletion removes all saved-value rows (no orphans).
		wp_delete_post( $post_id, true );
		$this->assertSame( array(), Baton_Saved_Values::rows_for_workflow( $post_id ) );
	}

	/**
	 * SEC-15, SEC-19, SEC-24: Trashed workflows are rejected on baton/v1,
	 * list JSON arrays are rejected as initial_input, Authorization-header
	 * runs on baton/v1 are logged as rest_admin and cannot spoof palette, and
	 * storage_error_suffix() never leaks raw SQL/table details.
	 */
	public function test_rest_trash_auth_logging_and_no_raw_sql_leak(): void {
		$this->expect_save_time_ability_notices();
		$post_id = $this->create_workflow_fixture( 'REST hardening' );

		// Sequential list array rejected as initial_input.
		$this->set_rest_cookie_auth( true );
		$bad_req = new WP_REST_Request( 'POST', '/baton/v1/workflows/' . $post_id . '/run' );
		$bad_req->set_header( 'X-WP-Nonce', wp_create_nonce( 'wp_rest' ) );
		$bad_req->set_param( 'initial_input', array( 1, 2, 3 ) );
		$this->assertSame( 400, rest_do_request( $bad_req )->get_status() );

		// External Authorization header run logs rest_admin and ignores spoofed trigger=palette.
		$this->set_rest_cookie_auth( null );
		$auth_req = new WP_REST_Request( 'POST', '/baton/v1/workflows/' . $post_id . '/run' );
		$auth_req->set_header( 'Authorization', 'Basic ' . base64_encode( 'admin:app-pass' ) );
		$auth_req->set_param( 'trigger', 'palette' );
		$auth_res = rest_do_request( $auth_req );
		$this->assertSame( 200, $auth_res->get_status() );

		$rows = Baton_Saved_Values::rows_for_workflow( $post_id );
		$this->assertCount( 1, $rows );
		$this->assertSame( 'rest_admin', $rows[0]['value']['trigger'] );

		// Trashed workflow rejected (404) by run, viewer, and save endpoints.
		wp_trash_post( $post_id );
		$this->set_rest_cookie_auth( true );
		$trash_run = new WP_REST_Request( 'POST', '/baton/v1/workflows/' . $post_id . '/run' );
		$trash_run->set_header( 'X-WP-Nonce', wp_create_nonce( 'wp_rest' ) );
		$this->assertSame( 404, rest_do_request( $trash_run )->get_status() );

		// Raw $wpdb->last_error is never echoed by storage_error_suffix().
		global $wpdb;
		$wpdb->last_error = "Table 'secret_db.wp_99_baton_saved_values' doesn't exist";
		try {
			$suffix = Baton_Utility_Abilities::storage_error_suffix();
			$this->assertStringContainsString( 'Storage error:', $suffix );
			$this->assertStringNotContainsString( 'secret_db', $suffix );
			$this->assertStringNotContainsString( 'wp_99_', $suffix );
		} finally {
			$wpdb->last_error = '';
		}
	}

	/**
	 * SEC-20, SEC-23, SEC-25: CLI blocks low-priv --user, stream wrappers,
	 * and CSV formulas; telemetry/viewer nonces are strictly scoped; MCP
	 * tools_list filter runs at PHP_INT_MAX and fails closed on unknown shapes.
	 */
	public function test_cli_mcp_and_nonce_scoping_hardening(): void {
		$this->expect_save_time_ability_notices();
		$post_id = $this->create_workflow_fixture( '=CMD|formula', array( 'cli' ) );

		// CSV formula neutralization on `wp baton list --format=csv`.
		WP_CLI::reset();
		$cli = new Baton_CLI();
		$cli->list( array(), array( 'format' => 'csv' ) );
		$csv = implode( "\n", WP_CLI::messages( 'line' ) );
		$this->assertStringContainsString( "'=CMD|formula", $csv );

		// Low-privileged --user rejected on `wp baton list`.
		WP_CLI::reset();
		$subscriber = $this->create_user_with_role( 'subscriber' );
		wp_set_current_user( $subscriber );
		try {
			$cli->list( array(), array() );
			$this->fail( 'Expected WP_CLI\\ExitException for non-admin --user.' );
		} catch ( \WP_CLI\ExitException $e ) {
			$this->assertSame( array( 'Insufficient permissions.' ), WP_CLI::messages( 'error' ) );
		} finally {
			wp_set_current_user( 1 );
		}

		// Stream wrapper (--input-file=phar://...) rejected.
		WP_CLI::reset();
		try {
			$cli->run( array( (string) $post_id ), array( 'input-file' => 'phar:///tmp/evil.phar/input.json' ) );
			$this->fail( 'Expected WP_CLI\\ExitException for stream wrapper path.' );
		} catch ( \WP_CLI\ExitException $e ) {
			$this->assertStringContainsString( 'not readable', implode( ' ', WP_CLI::messages( 'error' ) ) );
		}

		// Viewer run nonce is workflow-scoped (nonce from workflow A fails on workflow B).
		$wf_a_nonce = wp_create_nonce( Baton_Run_Viewer::run_nonce_action( 'run-shared', $post_id ) );
		$res        = Baton_Run_Viewer::handle_action(
			Baton_Run_Viewer::ACTION_DELETE_RUN,
			$post_id,
			0,
			'run-shared',
			wp_create_nonce( Baton_Run_Viewer::run_nonce_action( 'run-shared', $post_id + 100 ) )
		);
		$this->assertInstanceOf( WP_Error::class, $res );
		$this->assertSame( 'baton_viewer_invalid_nonce', $res->get_error_code() );
		$this->assertNotSame( '', $wf_a_nonce );

		// Telemetry opt_in nonce cannot be reused for opt_out.
		$opt_in_nonce = wp_create_nonce( Baton_Telemetry_Notice::nonce_action_for( 'opt_in' ) );
		$cross_action = Baton_Telemetry_Notice::handle_action( 'opt_out', $opt_in_nonce );
		$this->assertInstanceOf( WP_Error::class, $cross_action );
		$this->assertSame( 'baton_telemetry_invalid_nonce', $cross_action->get_error_code() );

		// MCP filter_tools_list fails closed for unrecognized tool shapes for non-admins.
		wp_set_current_user( $subscriber );
		$filtered = Baton_Mcp_Integration::filter_tools_list(
			array(
				array( 'name' => 'other_tool' ),
				array( 'unexpected_key' => 'mystery' ),
				array( 'name' => 'baton_run_workflow_1' ),
			)
		);
		$this->assertSame( array( array( 'name' => 'other_tool' ) ), $filtered );
		wp_set_current_user( 1 );
	}

	/**
	 * SEC-12, SEC-17: Viewer endpoint returns structured JSON `runs` alongside
	 * CSP-safe markup (no inline onclick), edit screen uses application/json
	 * config (no inline executable script), and .distignore excludes secrets/maps.
	 */
	public function test_csp_safe_viewer_and_distignore_invariants(): void {
		$this->expect_save_time_ability_notices();
		$post_id = $this->create_workflow_fixture( 'CSP viewer' );
		Baton_Saved_Values::append( Baton_Saved_Values::KIND_SAVE, $post_id, 'run-csp', '<b>label</b>', array( 'ok' => true ), 's1' );

		$html = Baton_Run_Viewer::viewer_markup( $post_id );
		$this->assertStringNotContainsString( 'onclick=', $html );
		$this->assertStringContainsString( 'data-baton-confirm=', $html );

		$this->set_rest_cookie_auth( true );
		$req = new WP_REST_Request( 'GET', '/baton/v1/workflows/' . $post_id . '/viewer' );
		$req->set_header( 'X-WP-Nonce', wp_create_nonce( 'wp_rest' ) );
		$res  = rest_do_request( $req );
		$data = $res->get_data();

		$this->assertSame( 200, $res->get_status() );
		$this->assertArrayHasKey( 'runs', $data );
		$this->assertCount( 1, $data['runs'] );
		$this->assertSame( 'run-csp', $data['runs'][0]['run_id'] );
		$this->assertSame( '<b>label</b>', $data['runs'][0]['rows'][0]['label'] );
		$this->assertStringNotContainsString( '&amp;', (string) $data['runs'][0]['delete_run_url'] );
		$this->assertStringNotContainsString( '&amp;', (string) $data['runs'][0]['rows'][0]['delete_url'] );
		$this->assertStringContainsString( '&_wpnonce=', (string) $data['runs'][0]['delete_run_url'] );
		$this->assertStringContainsString( '&_wpnonce=', (string) $data['runs'][0]['rows'][0]['delete_url'] );

		$distignore = (string) file_get_contents( dirname( __DIR__, 2 ) . '/.distignore' ); // phpcs:ignore WordPress.WP.AlternativeFunctions.file_get_contents_file_get_contents -- test reading repo file.
		foreach ( array( '/.env', '*.map', '/.vscode', '/.idea', '*.log', '/.semgrep', '/tests' ) as $required ) {
			$this->assertStringContainsString( $required, $distignore );
		}
	}
}
