<?php
/**
 * Comprehensive tests for Loop Containers (`type: 'loop'`), runtime execution,
 * schema inference, edge cases, and legacy loop migration.
 *
 * @package Baton
 */

declare( strict_types=1 );

/**
 * Loop Container unit and integration tests.
 */
class Test_Loop_Containers extends WP_UnitTestCase {

	use Baton_Test_Table_State_Trait;
	use Baton_Test_Workflow_Helper_Trait;

	/**
	 * Temporary ability slugs registered during a test for cleanup.
	 *
	 * @var array<int, string>
	 */
	private array $temp_abilities = array();

	/**
	 * Set up test environment before each test.
	 */
	public function set_up(): void {
		parent::set_up();

		$this->drop_baton_table();
		Baton_Saved_Values::install();

		wp_set_current_user( self::factory()->user->create( array( 'role' => 'administrator' ) ) );

		$this->ensure_test_abilities_registered();

		foreach ( array( 'baton/save-output', 'baton/save-state', 'baton/load-output', 'baton/log' ) as $slug ) {
			if ( ! wp_get_ability( $slug ) ) {
				$this->fail( 'Utility ability ' . $slug . ' is not registered.' );
			}
		}
	}

	/**
	 * Tear down test environment after each test.
	 */
	public function tear_down(): void {
		$this->unregister_temp_abilities();
		$this->cleanup_created_workflows();
		Baton_Workflow_Runner::reset_runtime_state();
		$this->drop_baton_table();

		parent::tear_down();
	}

	/**
	 * Register a temporary test ability via the Abilities Registry without
	 * triggering wp_register_ability()'s outside-hook notice.
	 *
	 * @param string               $slug Ability slug.
	 * @param array<string, mixed> $args Ability args.
	 */
	private function register_temp_ability( string $slug, array $args ): void {
		$registry = WP_Abilities_Registry::get_instance();
		$this->assertNotNull( $registry );

		if ( $registry->is_registered( $slug ) ) {
			$registry->unregister( $slug );
		}

		$ability = $registry->register( $slug, $args );
		$this->assertInstanceOf( WP_Ability::class, $ability );
		$this->temp_abilities[] = $slug;
	}

	/**
	 * Unregister any temporary test abilities registered during the test.
	 */
	private function unregister_temp_abilities(): void {
		if ( empty( $this->temp_abilities ) || ! class_exists( 'WP_Abilities_Registry' ) ) {
			$this->temp_abilities = array();
			return;
		}

		$registry = WP_Abilities_Registry::get_instance();
		if ( $registry ) {
			foreach ( $this->temp_abilities as $slug ) {
				if ( $registry->is_registered( $slug ) ) {
					$registry->unregister( $slug );
				}
			}
		}
		$this->temp_abilities = array();
	}

	/**
	 * Register a `baton-test/fail-on-value` ability that returns WP_Error when
	 * `value === fail_on`, and echoes `{ value }` otherwise.
	 */
	private function register_fail_on_value_ability(): void {
		$this->register_temp_ability(
			'baton-test/fail-on-value',
			array(
				'label'               => 'Fail On Value',
				'description'         => 'Fails with WP_Error when value matches fail_on.',
				'category'            => 'baton-test',
				'input_schema'        => array(
					'type'       => 'object',
					'properties' => array(
						'value'   => array( 'type' => 'integer' ),
						'fail_on' => array( 'type' => 'integer' ),
					),
				),
				'output_schema'       => array(
					'type'       => 'object',
					'properties' => array(
						'value' => array( 'type' => 'integer' ),
					),
				),
				'execute_callback'    => static function ( $input = null ) {
					$val     = is_array( $input ) && isset( $input['value'] ) ? (int) $input['value'] : 0;
					$fail_on = is_array( $input ) && isset( $input['fail_on'] ) ? (int) $input['fail_on'] : -1;
					if ( $val === $fail_on ) {
						return new WP_Error( 'forced_loop_failure', sprintf( 'Failed on value %d.', $val ) );
					}
					return array( 'value' => $val );
				},
				'permission_callback' => static function (): bool {
					return true;
				},
				'meta'                => array( 'show_in_rest' => false ),
			)
		);
	}

	// ──────────────────────────────────────────────────────────────
	// End-to-end Issue #5 (Part A & Part B)
	// ──────────────────────────────────────────────────────────────

	/**
	 * End-to-end Issue #5 Part A & B:
	 * upstream orders-producer -> Loop Container [process-order -> baton/log
	 * using {{loop.item.id}} / {{loop.iteration}} / {{loop.input_count}}] ->
	 * downstream summary baton/log using {{previous.results_count}} and
	 * {{previous.input_count}}.
	 */
	public function test_issue_5_per_item_flow_and_downstream_summary_counts(): void {
		$definition = array(
			'steps' => array(
				array(
					'id'      => 's_orders',
					'ability' => 'baton-test/orders-producer',
					'input'   => array(),
				),
				array(
					'id'    => 'loop_orders',
					'type'  => 'loop',
					'label' => 'Process each order',
					'loop'  => array(
						'source' => 's_orders',
						'path'   => 'orders',
					),
					'steps' => array(
						array(
							'id'             => 's_process',
							'ability'        => 'baton-test/process-order',
							'input'          => array( 'action' => 'ship' ),
							'input_mappings' => array(
								array(
									'source' => 'loop',
									'path'   => 'item.id',
									'target' => 'order_id',
								),
							),
						),
						array(
							'id'      => 's_item_log',
							'ability' => 'baton/log',
							'input'   => array(
								'message' => 'Order #{{loop.item.id}} ({{loop.iteration}} of {{loop.input_count}})',
							),
						),
					),
					'edges' => array(
						array( 'source' => 'loop', 'target' => 's_process' ),
						array( 'source' => 's_process', 'target' => 's_item_log' ),
					),
				),
				array(
					'id'      => 's_summary',
					'ability' => 'baton/log',
					'input'   => array(
						'message' => 'Processed {{previous.results_count}} of {{previous.input_count}} orders.',
					),
				),
			),
			'edges' => array(
				array( 'source' => 'input', 'target' => 's_orders' ),
				array( 'source' => 's_orders', 'target' => 'loop_orders' ),
				array( 'source' => 'loop_orders', 'target' => 's_summary' ),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition, 42 );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertCount( 3, $report['steps'] );

		$loop_step = $report['steps'][1];
		$this->assertSame( 'loop', $loop_step['type'] );
		$this->assertSame( 'Process each order', $loop_step['label'] );
		$this->assertSame( 3, $loop_step['loop']['input_count'] );
		$this->assertSame( 3, $loop_step['loop']['iteration_count'] );
		$this->assertSame( 3, $loop_step['loop']['results_count'] );
		$this->assertCount( 3, $loop_step['loop']['iterations'] );

		// Inner steps executed 3 times with per-item interpolation.
		$this->assertSame(
			101,
			$loop_step['loop']['iterations'][0]['steps'][0]['output']['processed_id'] ?? null
		);
		$this->assertSame(
			'Order #101 (1 of 3)',
			$loop_step['loop']['iterations'][0]['steps'][1]['input']['message'] ?? null
		);
		$this->assertSame(
			'Order #202 (2 of 3)',
			$loop_step['loop']['iterations'][1]['steps'][1]['input']['message'] ?? null
		);
		$this->assertSame(
			'Order #303 (3 of 3)',
			$loop_step['loop']['iterations'][2]['steps'][1]['input']['message'] ?? null
		);

		// Downstream summary ran once with container counts.
		$summary_step = $report['steps'][2];
		$this->assertTrue( $summary_step['success'] );
		$this->assertSame(
			'Processed 3 of 3 orders.',
			$summary_step['input']['message'] ?? null
		);

		// Verify saved log rows: 3 per-item rows + 1 summary row = 4 total.
		$rows = Baton_Saved_Values::rows_for_workflow( 42 );
		$this->assertCount( 4, $rows );
		$labels = array_column( $rows, 'label' );
		$this->assertContains( 'Order #101 (1 of 3)', $labels );
		$this->assertContains( 'Order #202 (2 of 3)', $labels );
		$this->assertContains( 'Order #303 (3 of 3)', $labels );
		$this->assertContains( 'Processed 3 of 3 orders.', $labels );
	}

	// ──────────────────────────────────────────────────────────────
	// Multi-sink inner sub-DAG & schema inference
	// ──────────────────────────────────────────────────────────────

	/**
	 * Multi-sink inner sub-DAG emits `{ sink_a: ..., sink_b: ... }` per
	 * iteration, keeps `results_count === iteration_count`, and infers
	 * `results.items.properties` containing both sinks.
	 */
	public function test_multi_sink_inner_sub_dag_output_and_schema_inference(): void {
		$this->expect_save_time_ability_notices();

		$definition = array(
			'steps' => array(
				array(
					'id'    => 'multi_loop',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'static',
						'static' => array( 2, 5 ),
					),
					'steps' => array(
						array(
							'id'             => 'sink_a',
							'ability'        => 'baton-test/multiply',
							'input'          => array( 'factor' => 10 ),
							'input_mappings' => array(
								array(
									'source' => 'loop',
									'path'   => 'item',
									'target' => 'number',
								),
							),
						),
						array(
							'id'             => 'sink_b',
							'ability'        => 'baton-test/append-tag',
							'input'          => array( 'tag' => 'ok' ),
							'input_mappings' => array(
								array(
									'source' => 'loop',
									'path'   => 'item',
									'target' => 'text',
								),
							),
						),
					),
					'edges' => array(
						array( 'source' => 'loop', 'target' => 'sink_a' ),
						array( 'source' => 'loop', 'target' => 'sink_b' ),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$output = $report['steps'][0]['output'];
		$this->assertSame( 2, $output['input_count'] );
		$this->assertSame( 2, $output['iteration_count'] );
		$this->assertSame( 2, $output['results_count'] );
		$this->assertSame(
			array(
				array(
					'sink_a' => array( 'result' => 20 ),
					'sink_b' => array( 'text' => '2 [ok]' ),
				),
				array(
					'sink_a' => array( 'result' => 50 ),
					'sink_b' => array( 'text' => '5 [ok]' ),
				),
			),
			$output['results']
		);

		$post_id = $this->create_workflow_fixture( 'Multi-sink Loop', array(), 'publish', $definition );
		$schema  = Baton_Workflow_Abilities::get_output_schema( $post_id );

		$this->assertSame( 'object', $schema['type'] ?? null );
		$this->assertSame( 'array', $schema['properties']['results']['type'] ?? null );
		$item_schema = $schema['properties']['results']['items'] ?? array();
		$this->assertSame( 'object', $item_schema['type'] ?? null );
		$this->assertArrayHasKey( 'sink_a', $item_schema['properties'] ?? array() );
		$this->assertArrayHasKey( 'sink_b', $item_schema['properties'] ?? array() );
		$this->assertArrayHasKey( 'result', $item_schema['properties']['sink_a']['properties'] ?? array() );
		$this->assertArrayHasKey( 'text', $item_schema['properties']['sink_b']['properties'] ?? array() );
		$this->assertSame( 'integer', $schema['properties']['input_count']['type'] ?? null );
		$this->assertSame( 'integer', $schema['properties']['iteration_count']['type'] ?? null );
		$this->assertSame( 'integer', $schema['properties']['results_count']['type'] ?? null );
	}

	// ──────────────────────────────────────────────────────────────
	// Read-only outer & initial access + outer liveness pruning
	// ──────────────────────────────────────────────────────────────

	/**
	 * Inner steps can read `initial` and outer upstream step outputs even
	 * when those outer outputs are not referenced by the Loop Container's
	 * `loop.source` or any step after the container; outer liveness pruning
	 * keeps the outer step's output alive across every iteration in headless mode.
	 */
	public function test_outer_and_initial_read_access_survives_liveness_pruning(): void {
		$definition = array(
			'initial_input' => array( 'env' => 'prod' ),
			'steps'         => array(
				array(
					'id'      => 'seed',
					'ability' => 'baton-test/echo',
					'input'   => array(
						'prefix' => 'ORD',
						'factor' => 10,
					),
				),
				array(
					'id'      => 'orders',
					'ability' => 'baton-test/orders-producer',
					'input'   => array(),
				),
				array(
					'id'    => 'loop_items',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'orders',
						'path'   => 'orders.*.id',
					),
					'steps' => array(
						array(
							'id'             => 'inner_echo',
							'ability'        => 'baton-test/echo',
							'input'          => array(
								'label' => '{{initial.env}}:{{steps.seed.prefix}}-{{loop.item}}',
							),
							'input_mappings' => array(
								array(
									'source' => 'seed',
									'path'   => 'factor',
									'target' => 'factor',
								),
								array(
									'source' => 'initial',
									'path'   => 'env',
									'target' => 'env_mapped',
								),
							),
						),
					),
				),
			),
			'edges'         => array(
				array( 'source' => 'input', 'target' => 'seed' ),
				array( 'source' => 'seed', 'target' => 'orders' ),
				array( 'source' => 'orders', 'target' => 'loop_items' ),
			),
		);

		$report = Baton_Workflow_Runner::run(
			$definition,
			0,
			array(),
			array( 'include_step_payloads' => false )
		);

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertCount( 3, $report['steps'] );

		// Non-sink outer steps omit `output` in headless mode.
		$this->assertArrayNotHasKey( 'output', $report['steps'][0] );
		$this->assertArrayNotHasKey( 'output', $report['steps'][1] );

		// All 3 iterations received `seed` and `initial` values without pruning.
		$sink_output = Baton_Workflow_Runner::extract_workflow_output( $report, $definition );
		$this->assertSame(
			array(
				'results'         => array(
					array(
						'label'      => 'prod:ORD-101',
						'env_mapped' => 'prod',
						'factor'     => 10,
					),
					array(
						'label'      => 'prod:ORD-202',
						'env_mapped' => 'prod',
						'factor'     => 10,
					),
					array(
						'label'      => 'prod:ORD-303',
						'env_mapped' => 'prod',
						'factor'     => 10,
					),
				),
				'input_count'     => 3,
				'iteration_count' => 3,
				'results_count'   => 3,
			),
			$sink_output
		);
	}

	// ──────────────────────────────────────────────────────────────
	// Static array source & sanitizer rules
	// ──────────────────────────────────────────────────────────────

	/**
	 * Static array source iterates directly and sanitizer preserves valid
	 * sequential lists while normalizing non-list `static` payloads.
	 */
	public function test_static_array_source_and_sanitization(): void {
		$raw = array(
			'steps' => array(
				array(
					'id'    => 'loop_static',
					'type'  => 'loop',
					'label' => 'Static items',
					'loop'  => array(
						'source' => 'static',
						'static' => array(
							array( 'id' => 11, 'name' => 'Alpha' ),
							array( 'id' => 22, 'name' => 'Beta' ),
						),
					),
					'steps' => array(
						array(
							'id'      => 'inner_echo',
							'ability' => 'baton-test/echo',
							'input'   => array(
								'summary' => '#{{loop.item.id}} {{loop.item.name}} ({{loop.iteration}}/{{loop.input_count}})',
							),
						),
					),
				),
			),
		);

		$sanitized = Baton_Workflow_CPT::sanitize_definition( $raw );
		$this->assertSame( 'static', $sanitized['steps'][0]['loop']['source'] );
		$this->assertSame( '', $sanitized['steps'][0]['loop']['path'] );
		$this->assertCount( 2, $sanitized['steps'][0]['loop']['static'] );

		$report = Baton_Workflow_Runner::run( $sanitized );
		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertSame(
			array(
				'results'         => array(
					array( 'summary' => '#11 Alpha (1/2)' ),
					array( 'summary' => '#22 Beta (2/2)' ),
				),
				'input_count'     => 2,
				'iteration_count' => 2,
				'results_count'   => 2,
			),
			$report['steps'][0]['output']
		);

		// Non-list static value is normalized to an empty array on sanitize.
		$bad_static = Baton_Workflow_CPT::sanitize_definition(
			array(
				'steps' => array(
					array(
						'id'    => 'loop_bad_static',
						'type'  => 'loop',
						'loop'  => array(
							'source' => 'static',
							'static' => array( 'a' => 1, 'b' => 2 ),
						),
						'steps' => array(),
					),
				),
			)
		);
		$this->assertSame( array(), $bad_static['steps'][0]['loop']['static'] );
	}

	// ──────────────────────────────────────────────────────────────
	// Edge cases: empty inputs, empty body, non-list, cycles, nesting, caps
	// ──────────────────────────────────────────────────────────────

	/**
	 * Empty array (`[]`) and `null` loop inputs succeed with a warning and
	 * emit zeroed counts.
	 */
	public function test_empty_and_null_input_arrays_succeed_with_warning(): void {
		foreach ( array( array(), null ) as $empty_value ) {
			$definition = array(
				'initial_input' => array( 'items' => $empty_value ),
				'steps'         => array(
					array(
						'id'    => 'loop_empty',
						'type'  => 'loop',
						'loop'  => array(
							'source' => 'initial',
							'path'   => 'items',
						),
						'steps' => array(
							array(
								'id'      => 'inner_echo',
								'ability' => 'baton-test/echo',
								'input'   => array(),
							),
						),
					),
				),
			);

			$report = Baton_Workflow_Runner::run( $definition );

			$this->assertTrue( $report['success'] );
			$this->assertTrue( $report['steps'][0]['success'] );
			$this->assertNotEmpty( $report['steps'][0]['warnings'] );
			$this->assertSame(
				array(
					'results'         => array(),
					'input_count'     => 0,
					'iteration_count' => 0,
					'results_count'   => 0,
				),
				$report['steps'][0]['output']
			);
			$this->assertSame( array(), $report['steps'][0]['loop']['iterations'] );
		}
	}

	/**
	 * A Loop Container with empty inner `steps` succeeds with a warning,
	 * preserving `input_count` while keeping `iteration_count === 0`.
	 */
	public function test_empty_inner_steps_succeeds_with_warning_and_zero_iterations(): void {
		$definition = array(
			'steps' => array(
				array(
					'id'    => 'loop_no_steps',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'static',
						'static' => array( 'a', 'b', 'c' ),
					),
					'steps' => array(),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'] );
		$this->assertTrue( $report['steps'][0]['success'] );
		$this->assertNotEmpty( $report['steps'][0]['warnings'] );
		$this->assertSame(
			array(
				'results'         => array(),
				'input_count'     => 3,
				'iteration_count' => 0,
				'results_count'   => 0,
			),
			$report['steps'][0]['output']
		);
		$this->assertSame( 3, $report['steps'][0]['loop']['input_count'] );
		$this->assertSame( 0, $report['steps'][0]['loop']['iteration_count'] );
		$this->assertSame( 0, $report['steps'][0]['loop']['results_count'] );
	}

	/**
	 * Non-list sources (associative array and scalar) fail cleanly without
	 * running inner steps.
	 */
	public function test_non_list_sources_fail_cleanly(): void {
		$non_lists = array(
			array( 'a' => 1, 'b' => 2 ),
			'not-an-array',
			123,
		);

		foreach ( $non_lists as $bad_source ) {
			$definition = array(
				'initial_input' => array( 'items' => $bad_source ),
				'steps'         => array(
					array(
						'id'    => 'loop_bad',
						'type'  => 'loop',
						'loop'  => array(
							'source' => 'initial',
							'path'   => 'items',
						),
						'steps' => array(
							array(
								'id'      => 'inner_echo',
								'ability' => 'baton-test/echo',
								'input'   => array(),
							),
						),
					),
				),
			);

			$report = Baton_Workflow_Runner::run( $definition );

			$this->assertFalse( $report['success'] );
			$this->assertFalse( $report['steps'][0]['success'] );
			$this->assertSame( 0, $report['steps'][0]['loop']['iteration_count'] ?? null );
			$this->assertStringContainsString( 'list', (string) ( $report['error'] ?? '' ) );
		}
	}

	/**
	 * Cycles inside a Loop Container's inner sub-DAG are rejected both at
	 * runtime and by `Baton_Workflow_Graph::get_save_warnings()`.
	 */
	public function test_inner_cycle_is_rejected_at_runtime_and_save_warnings(): void {
		$definition = array(
			'steps' => array(
				array(
					'id'    => 'loop_cycle',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'static',
						'static' => array( 1, 2 ),
					),
					'steps' => array(
						array(
							'id'      => 'inner_a',
							'ability' => 'baton-test/echo',
							'input'   => array(),
						),
						array(
							'id'      => 'inner_b',
							'ability' => 'baton-test/echo',
							'input'   => array(),
						),
					),
					'edges' => array(
						array( 'source' => 'loop', 'target' => 'inner_a' ),
						array( 'source' => 'inner_a', 'target' => 'inner_b' ),
						array( 'source' => 'inner_b', 'target' => 'inner_a' ),
					),
				),
			),
		);

		$warnings = Baton_Workflow_Graph::get_save_warnings( $definition );
		$this->assertCount( 1, $warnings );
		$this->assertStringContainsString( 'Loop Container', $warnings[0] );
		$this->assertStringContainsString( 'cycle', strtolower( $warnings[0] ) );

		$report = Baton_Workflow_Runner::run( $definition );
		$this->assertFalse( $report['success'] );
		$this->assertFalse( $report['steps'][0]['success'] );
		$this->assertStringContainsString( 'cycle', strtolower( (string) ( $report['error'] ?? '' ) ) );
	}

	/**
	 * Inline nested Loop Containers are stripped by `sanitize_definition()`
	 * and rejected at runtime if passed directly to `run()`.
	 */
	public function test_inline_nested_loop_container_is_stripped_and_rejected(): void {
		$raw_nested = array(
			'steps' => array(
				array(
					'id'    => 'outer_loop',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'static',
						'static' => array( 1 ),
					),
					'steps' => array(
						array(
							'id'      => 'valid_inner',
							'ability' => 'baton-test/echo',
							'input'   => array(),
						),
						array(
							'id'    => 'nested_loop',
							'type'  => 'loop',
							'loop'  => array(
								'source' => 'static',
								'static' => array( 2 ),
							),
							'steps' => array(
								array(
									'id'      => 'deep_inner',
									'ability' => 'baton-test/echo',
									'input'   => array(),
								),
							),
						),
					),
				),
			),
		);

		$sanitized = Baton_Workflow_CPT::sanitize_definition( $raw_nested );
		$this->assertCount( 1, $sanitized['steps'][0]['steps'] );
		$this->assertSame( 'valid_inner', $sanitized['steps'][0]['steps'][0]['id'] );

		$report = Baton_Workflow_Runner::run( $raw_nested );
		$this->assertFalse( $report['success'] );
		$this->assertFalse( $report['steps'][0]['success'] );
		$this->assertStringContainsString( 'Nested Loop Containers', (string) ( $report['error'] ?? '' ) );
	}

	/**
	 * `MAX_LOOP_ITERATIONS` (filterable via `baton_max_loop_iterations`) rejects
	 * oversized loop inputs before executing any iteration.
	 */
	public function test_max_loop_iterations_limit_fails_before_iterating(): void {
		$limit_filter = static function (): int {
			return 2;
		};
		add_filter( 'baton_max_loop_iterations', $limit_filter );

		try {
			$definition = array(
				'steps' => array(
					array(
						'id'    => 'loop_capped',
						'type'  => 'loop',
						'loop'  => array(
							'source' => 'static',
							'static' => array( 1, 2, 3 ),
						),
						'steps' => array(
							array(
								'id'      => 'inner_echo',
								'ability' => 'baton-test/echo',
								'input'   => array(),
							),
						),
					),
				),
			);

			$report = Baton_Workflow_Runner::run( $definition );

			$this->assertFalse( $report['success'] );
			$this->assertFalse( $report['steps'][0]['success'] );
			$this->assertSame( 3, $report['steps'][0]['loop']['input_count'] ?? null );
			$this->assertSame( 0, $report['steps'][0]['loop']['iteration_count'] ?? null );
			$this->assertStringContainsString( 'maximum allowed iterations', (string) ( $report['error'] ?? '' ) );
		} finally {
			remove_filter( 'baton_max_loop_iterations', $limit_filter );
		}
	}

	/**
	 * `MAX_TOTAL_STEP_EXECUTIONS` (filterable via `baton_max_total_step_executions`)
	 * halts execution immediately on the offending inner step.
	 */
	public function test_max_total_step_executions_limit_halts_mid_loop(): void {
		$limit_filter = static function (): int {
			return 3;
		};
		add_filter( 'baton_max_total_step_executions', $limit_filter );

		try {
			$definition = array(
				'steps' => array(
					array(
						'id'    => 'loop_exec_cap',
						'type'  => 'loop',
						'loop'  => array(
							'source' => 'static',
							'static' => array( 1, 2, 3 ),
						),
						'steps' => array(
							array(
								'id'      => 'inner_a',
								'ability' => 'baton-test/echo',
								'input'   => array( 'step' => 'a' ),
							),
							array(
								'id'      => 'inner_b',
								'ability' => 'baton-test/echo',
								'input'   => array( 'step' => 'b' ),
							),
						),
					),
				),
			);

			$report = Baton_Workflow_Runner::run( $definition );

			$this->assertFalse( $report['success'] );
			$this->assertFalse( $report['steps'][0]['success'] );
			// Iter 1 uses 2 executions (inner_a, inner_b); Iter 2 hits cap on inner_b (4th execution).
			$this->assertSame( 2, $report['steps'][0]['loop']['iteration_count'] ?? null );
			$this->assertStringContainsString( 'execution limit exceeded', strtolower( (string) ( $report['error'] ?? '' ) ) );
		} finally {
			remove_filter( 'baton_max_total_step_executions', $limit_filter );
		}
	}

	/**
	 * `MAX_REPORTED_ITERATIONS` (filterable via `baton_max_reported_loop_iterations`)
	 * truncates reported iteration details while keeping full counts on success
	 * and always retaining the failing iteration on failure past the cap.
	 */
	public function test_max_reported_iterations_truncation_and_failing_iteration_retention(): void {
		$this->register_fail_on_value_ability();

		$cap_filter = static function (): int {
			return 2;
		};
		add_filter( 'baton_max_reported_loop_iterations', $cap_filter );

		try {
			// Success path: 5 items, cap 2 -> 2 reported iterations, iterations_truncated = true.
			$success_def = array(
				'steps' => array(
					array(
						'id'    => 'loop_many',
						'type'  => 'loop',
						'loop'  => array(
							'source' => 'static',
							'static' => array( 1, 2, 3, 4, 5 ),
						),
						'steps' => array(
							array(
								'id'             => 'inner_step',
								'ability'        => 'baton-test/fail-on-value',
								'input'          => array( 'fail_on' => 999 ),
								'input_mappings' => array(
									array(
										'source' => 'loop',
										'path'   => 'item',
										'target' => 'value',
									),
								),
							),
						),
					),
				),
			);

			$success_report = Baton_Workflow_Runner::run( $success_def );
			$this->assertTrue( $success_report['success'], (string) ( $success_report['error'] ?? '' ) );
			$this->assertSame( 5, $success_report['steps'][0]['loop']['iteration_count'] );
			$this->assertSame( 5, $success_report['steps'][0]['loop']['results_count'] );
			$this->assertTrue( $success_report['steps'][0]['loop']['iterations_truncated'] );
			$this->assertCount( 2, $success_report['steps'][0]['loop']['iterations'] );
			$this->assertSame( 1, $success_report['steps'][0]['loop']['iterations'][0]['iteration'] );
			$this->assertSame( 2, $success_report['steps'][0]['loop']['iterations'][1]['iteration'] );

			// Failure past cap: fail on item 4 -> iterations [1, 2, 4] retained.
			$fail_def                                              = $success_def;
			$fail_def['steps'][0]['steps'][0]['input']['fail_on'] = 4;

			$fail_report = Baton_Workflow_Runner::run( $fail_def );
			$this->assertFalse( $fail_report['success'] );
			$this->assertFalse( $fail_report['steps'][0]['success'] );
			$this->assertSame( 4, $fail_report['steps'][0]['loop']['iteration_count'] );
			$this->assertTrue( $fail_report['steps'][0]['loop']['iterations_truncated'] );
			$reported_iters = $fail_report['steps'][0]['loop']['iterations'];
			$this->assertCount( 3, $reported_iters );
			$this->assertSame( 1, $reported_iters[0]['iteration'] );
			$this->assertSame( 2, $reported_iters[1]['iteration'] );
			$this->assertSame( 4, $reported_iters[2]['iteration'] );
			$this->assertFalse( $reported_iters[2]['success'] );
			$this->assertStringContainsString( 'Failed on value 4', (string) ( $fail_report['error'] ?? '' ) );
		} finally {
			remove_filter( 'baton_max_reported_loop_iterations', $cap_filter );
		}
	}

	/**
	 * Mid-loop inner step error fails fast: stops iterating immediately, marks
	 * the container failed, preserves partial `iteration_count`, and records
	 * the failed iteration detail.
	 */
	public function test_fail_fast_on_mid_loop_inner_step_error(): void {
		$this->register_fail_on_value_ability();

		$definition = array(
			'steps' => array(
				array(
					'id'    => 'loop_fail',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'static',
						'static' => array( 10, 20, 30, 40 ),
					),
					'steps' => array(
						array(
							'id'             => 'check_item',
							'ability'        => 'baton-test/fail-on-value',
							'input'          => array( 'fail_on' => 20 ),
							'input_mappings' => array(
								array(
									'source' => 'loop',
									'path'   => 'item',
									'target' => 'value',
								),
							),
						),
						array(
							'id'      => 'after_check',
							'ability' => 'baton-test/echo',
							'input'   => array( 'ok' => true ),
						),
					),
				),
				array(
					'id'      => 'downstream',
					'ability' => 'baton-test/echo',
					'input'   => array( 'reached' => true ),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertFalse( $report['success'] );
		$this->assertCount( 1, $report['steps'] );
		$this->assertFalse( $report['steps'][0]['success'] );
		$this->assertSame( 2, $report['steps'][0]['loop']['iteration_count'] );
		$this->assertSame( 1, $report['steps'][0]['loop']['results_count'] );
		$this->assertStringContainsString( 'Failed on value 20', (string) ( $report['error'] ?? '' ) );
		$this->assertCount( 2, $report['steps'][0]['loop']['iterations'] );
		$this->assertTrue( $report['steps'][0]['loop']['iterations'][0]['success'] );
		$this->assertFalse( $report['steps'][0]['loop']['iterations'][1]['success'] );
		$this->assertCount( 1, $report['steps'][0]['loop']['iterations'][1]['steps'] );
	}

	/**
	 * Headless `include_step_payloads => false` omits `loop.iterations` while
	 * keeping the container's output when it is a sink (and omitting it when a
	 * downstream step is the sink).
	 */
	public function test_include_step_payloads_false_omits_iterations_and_keeps_sink_output(): void {
		$sink_loop_def = array(
			'steps' => array(
				array(
					'id'    => 'loop_sink',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'static',
						'static' => array( 1, 2 ),
					),
					'steps' => array(
						array(
							'id'             => 'process',
							'ability'        => 'baton-test/process-order',
							'input'          => array(),
							'input_mappings' => array(
								array(
									'source' => 'loop',
									'path'   => 'item',
									'target' => 'order_id',
								),
							),
						),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run(
			$sink_loop_def,
			0,
			array(),
			array( 'include_step_payloads' => false )
		);

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertArrayNotHasKey( 'iterations', $report['steps'][0]['loop'] );
		$this->assertArrayNotHasKey( 'iterations_truncated', $report['steps'][0]['loop'] );
		$this->assertSame( 2, $report['steps'][0]['loop']['iteration_count'] );
		$this->assertSame( 2, $report['steps'][0]['loop']['results_count'] );
		$this->assertArrayHasKey( 'output', $report['steps'][0] );
		$this->assertSame(
			array(
				'results'         => array(
					array( 'processed_id' => 1, 'status' => 'processed' ),
					array( 'processed_id' => 2, 'status' => 'processed' ),
				),
				'input_count'     => 2,
				'iteration_count' => 2,
				'results_count'   => 2,
			),
			Baton_Workflow_Runner::extract_workflow_output( $report, $sink_loop_def )
		);

		// When a downstream step consumes the container, container output is omitted in headless mode.
		$non_sink_def            = $sink_loop_def;
		$non_sink_def['steps'][] = array(
			'id'      => 'summary',
			'ability' => 'baton-test/echo',
			'input'   => array( 'count' => '{{previous.results_count}}' ),
		);

		$non_sink_report = Baton_Workflow_Runner::run(
			$non_sink_def,
			0,
			array(),
			array( 'include_step_payloads' => false )
		);
		$this->assertTrue( $non_sink_report['success'], (string) ( $non_sink_report['error'] ?? '' ) );
		$this->assertArrayNotHasKey( 'output', $non_sink_report['steps'][0] );
		$this->assertArrayNotHasKey( 'iterations', $non_sink_report['steps'][0]['loop'] );
		$this->assertSame(
			array( 'count' => '2' ),
			Baton_Workflow_Runner::extract_workflow_output( $non_sink_report, $non_sink_def )
		);
	}

	// ──────────────────────────────────────────────────────────────
	// Legacy loop migration & layout pruning
	// ──────────────────────────────────────────────────────────────

	/**
	 * `Baton_Workflow_CPT::migrate_legacy_loops()` is idempotent and converts
	 * mapped fields (last matching mapping wins), static arrays, and dot-path
	 * fields into Loop Containers, rewires outer edges, and rewrites downstream
	 * mappings and template tokens into `results.*` paths.
	 */
	public function test_migrate_legacy_loops_covers_mappings_static_dot_paths_edges_templates_and_idempotency(): void {
		$legacy = array(
			'initial_input' => array(),
			'steps'         => array(
				array(
					'id'      => 'orders',
					'ability' => 'baton-test/orders-producer',
					'input'   => array(),
				),
				array(
					'id'             => 'proc',
					'ability'        => 'baton-test/process-order',
					'input'          => array( 'action' => 'ship' ),
					'input_mappings' => array(
						array(
							'source' => 'orders',
							'path'   => 'ignored',
							'target' => 'order_id',
						),
						array(
							'source' => 'orders',
							'path'   => 'orders.*.id',
							'target' => 'order_id',
						),
					),
					'loop'           => array( 'field' => 'order_id' ),
				),
				array(
					'id'      => 'dot_static',
					'ability' => 'baton-test/echo',
					'input'   => array(
						'filter' => array(
							'order_id' => array( 10, 20 ),
							'status'   => 'paid',
						),
					),
					'loop'    => array( 'field' => 'filter.order_id' ),
				),
				array(
					'id'             => 'summary',
					'ability'        => 'baton-test/echo',
					'input'          => array(
						'first'   => '{{steps.proc.0.processed_id}}',
						'all_dot' => '{{previous.*.filter.order_id}}',
						'escaped' => '\{{steps.proc.0.processed_id}}',
					),
					'input_mappings' => array(
						array(
							'source' => 'proc',
							'path'   => '*.processed_id',
							'target' => 'ids',
						),
						array(
							'source' => 'dot_static',
							'path'   => '$',
							'target' => 'all_echoes',
						),
						array(
							'source' => 'proc',
							'path'   => 'status',
							'target' => 'unprefixed_status',
						),
					),
				),
			),
			'edges'         => array(
				array( 'source' => 'input', 'target' => 'orders' ),
				array( 'source' => 'orders', 'target' => 'proc' ),
				array( 'source' => 'proc', 'target' => 'dot_static' ),
				array( 'source' => 'dot_static', 'target' => 'summary' ),
			),
		);

		$migrated = Baton_Workflow_CPT::migrate_legacy_loops( $legacy );

		// Idempotent: second migration yields identical array.
		$this->assertSame( $migrated, Baton_Workflow_CPT::migrate_legacy_loops( $migrated ) );

		// Mapped field migration (last matching mapping wins).
		$proc_container = $migrated['steps'][1];
		$this->assertSame( 'loop-proc', $proc_container['id'] );
		$this->assertSame( 'loop', $proc_container['type'] );
		$this->assertSame(
			array(
				'source' => 'orders',
				'path'   => 'orders.*.id',
			),
			$proc_container['loop']
		);
		$this->assertArrayNotHasKey( 'loop', $proc_container['steps'][0] );
		$this->assertSame( 'loop', $proc_container['steps'][0]['input_mappings'][1]['source'] );
		$this->assertSame( 'item', $proc_container['steps'][0]['input_mappings'][1]['path'] );
		$this->assertSame( 'order_id', $proc_container['steps'][0]['input_mappings'][1]['target'] );
		$this->assertSame(
			array(
				array( 'source' => 'loop', 'target' => 'proc' ),
			),
			$proc_container['edges']
		);

		// Dot-path static array migration preserves sibling keys (`filter.status`).
		$dot_container = $migrated['steps'][2];
		$this->assertSame( 'loop-dot_static', $dot_container['id'] );
		$this->assertSame(
			array(
				'source' => 'static',
				'path'   => '',
				'static' => array( 10, 20 ),
			),
			$dot_container['loop']
		);
		$this->assertSame(
			array(
				'filter' => array( 'status' => 'paid' ),
			),
			$dot_container['steps'][0]['input']
		);
		$this->assertSame(
			array(
				array(
					'source' => 'loop',
					'path'   => 'item',
					'target' => 'filter.order_id',
				),
			),
			$dot_container['steps'][0]['input_mappings']
		);

		// Outer edges rewired to container IDs.
		$this->assertSame(
			array(
				array( 'source' => 'input', 'target' => 'orders' ),
				array( 'source' => 'orders', 'target' => 'loop-proc' ),
				array( 'source' => 'loop-proc', 'target' => 'loop-dot_static' ),
				array( 'source' => 'loop-dot_static', 'target' => 'summary' ),
			),
			$migrated['edges']
		);

		// Downstream mappings and templates rewritten into `results.*` on container IDs.
		$summary = $migrated['steps'][3];
		$this->assertSame( '{{steps.loop-proc.results.0.processed_id}}', $summary['input']['first'] );
		$this->assertSame( '{{previous.results.*.filter.order_id}}', $summary['input']['all_dot'] );
		$this->assertSame( '\{{steps.proc.0.processed_id}}', $summary['input']['escaped'] );
		$this->assertSame(
			array(
				array(
					'source' => 'loop-proc',
					'path'   => 'results.*.processed_id',
					'target' => 'ids',
				),
				array(
					'source' => 'loop-dot_static',
					'path'   => 'results',
					'target' => 'all_echoes',
				),
				array(
					'source' => 'loop-proc',
					'path'   => 'results.status',
					'target' => 'unprefixed_status',
				),
			),
			$summary['input_mappings']
		);

		// Migrated workflow executes cleanly end-to-end.
		$report = Baton_Workflow_Runner::run( $migrated );
		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertSame( '101', $report['steps'][3]['output']['first'] );
		$this->assertSame( array( 101, 202, 303 ), $report['steps'][3]['output']['ids'] );
	}

	/**
	 * `Baton_Workflow_CPT::prune_layout()` retains `'input'`, container IDs,
	 * and inner step IDs while dropping stale node IDs.
	 */
	public function test_prune_layout_retains_container_and_inner_step_ids(): void {
		$definition = array(
			'steps' => array(
				array(
					'id'    => 'loop_1',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'static',
						'static' => array( 1 ),
					),
					'steps' => array(
						array(
							'id'      => 'inner_a',
							'ability' => 'baton-test/echo',
							'input'   => array(),
						),
						array(
							'id'      => 'inner_b',
							'ability' => 'baton-test/echo',
							'input'   => array(),
						),
					),
				),
			),
		);

		$layout = array(
			'input'      => array( 'x' => 10, 'y' => 10 ),
			'loop_1'     => array( 'x' => 200, 'y' => 10 ),
			'inner_a'    => array( 'x' => 220, 'y' => 60 ),
			'inner_b'    => array( 'x' => 220, 'y' => 140 ),
			'stale_node' => array( 'x' => 999, 'y' => 999 ),
		);

		$pruned = Baton_Workflow_CPT::prune_layout( $layout, $definition );

		$this->assertSame(
			array( 'input', 'loop_1', 'inner_a', 'inner_b' ),
			array_keys( $pruned )
		);
	}

	/**
	 * Wiring a specific inner step to `loop_output` returns that step's output
	 * directly in `results` even when a downstream side-effect step (e.g.
	 * `baton/log`) also runs inside the loop, and schema inference matches it.
	 */
	public function test_explicit_loop_output_edge_returns_selected_step_and_ignores_side_effects(): void {
		$definition = Baton_Workflow_CPT::sanitize_definition(
			array(
				'steps' => array(
					array(
						'id'    => 'loop_query',
						'type'  => 'loop',
						'loop'  => array(
							'source' => 'static',
							'static' => array( 101, 202 ),
						),
						'steps' => array(
							array(
								'id'             => 'inner_process',
								'ability'        => 'baton-test/process-order',
								'input'          => array(),
								'input_mappings' => array(
									array(
										'source' => 'loop',
										'path'   => 'item',
										'target' => 'order_id',
									),
								),
							),
							array(
								'id'      => 'inner_log',
								'ability' => 'baton/log',
								'input'   => array(
									'message' => 'Processed {{previous.processed_id}}',
								),
							),
						),
						'edges' => array(
							array(
								'source' => 'loop',
								'target' => 'inner_process',
							),
							array(
								'source' => 'inner_process',
								'target' => 'inner_log',
							),
							array(
								'source' => 'inner_process',
								'target' => 'loop_output',
							),
						),
					),
				),
			)
		);

		$report = Baton_Workflow_Runner::run( $definition, 55 );
		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );

		$output = $report['steps'][0]['output'];
		$this->assertSame( 2, $output['input_count'] );
		$this->assertSame( 2, $output['iteration_count'] );
		$this->assertSame( 2, $output['results_count'] );
		// Results come from `inner_process` (not `inner_log`), while `inner_log` still ran twice.
		$this->assertSame( 101, $output['results'][0]['processed_id'] );
		$this->assertSame( 202, $output['results'][1]['processed_id'] );
		$this->assertCount( 2, Baton_Saved_Values::rows_for_workflow( 55 ) );

		// Output schema inference mirrors the explicit `loop_output` source (`process-order`).
		$post_id = self::factory()->post->create(
			array(
				'post_type'   => Baton_Workflow_CPT::POST_TYPE,
				'post_status' => 'draft',
				'post_title'  => 'Explicit Loop Output Schema',
			)
		);
		Baton_Workflow_CPT::save_definition( $post_id, $definition );

		$schema = Baton_Workflow_Abilities::get_output_schema( $post_id );
		$this->assertArrayHasKey( 'processed_id', $schema['properties']['results']['items']['properties'] ?? array() );
		$this->assertArrayNotHasKey( 'logged', $schema['properties']['results']['items']['properties'] ?? array() );
		wp_delete_post( $post_id, true );
	}
}
