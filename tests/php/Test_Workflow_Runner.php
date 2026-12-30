<?php
/**
 * @package Baton
 */

declare( strict_types=1 );

/**
 * Tests for Baton_Workflow_Runner.
 */
class Test_Workflow_Runner extends WP_UnitTestCase {

	use Baton_Test_Workflow_Helper_Trait;

	public function set_up(): void {
		parent::set_up();

		wp_set_current_user( 1 );

		$this->ensure_test_abilities_registered();
	}

	public function tear_down(): void {
		$this->cleanup_created_workflows();

		parent::tear_down();
	}

	/**
	 * Create and register a nested workflow post for runner nesting tests.
	 *
	 * @param array<string, mixed> $definition Inner workflow definition.
	 * @return int Inner workflow post ID.
	 */
	private function create_nested_workflow( array $definition ): int {
		$this->expect_save_time_ability_notices();

		$inner_id = $this->create_workflow_fixture( 'Inner Workflow', array(), 'publish', $definition );

		// Re-fire the registry init so the just-saved workflow ability registers (WP 6.9 gate).
		$this->setExpectedIncorrectUsage( 'WP_Abilities_Registry::register' );
		do_action( 'wp_abilities_api_init' );

		return $inner_id;
	}

	public function test_cycle_detection(): void {
		$definition = array(
			'steps' => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array(),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition, 42, array( 42 ) );

		$this->assertFalse( $report['success'] );
		$this->assertStringContainsString( 'cycle', strtolower( (string) ( $report['error'] ?? '' ) ) );
	}

	public function test_run_echo_ability_step(): void {
		$definition = array(
			'initial_input' => array(),
			'steps'         => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array(
						'hello' => 'world',
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue(
			$report['success'],
			isset( $report['error'] ) ? (string) $report['error'] : wp_json_encode( $report )
		);
		$this->assertCount( 1, $report['steps'] );
		$this->assertTrue(
			$report['steps'][0]['success'],
			isset( $report['steps'][0]['error'] ) ? (string) $report['steps'][0]['error'] : wp_json_encode( $report['steps'][0] )
		);
		$this->assertSame( 'world', $report['steps'][0]['output']['hello'] ?? null );
	}

	public function test_nested_source_path_mapping(): void {
		$definition = array(
			'initial_input' => array(),
			'steps'         => array(
				array(
					'ability'       => 'baton-test/order-producer',
					'input'         => array(),
					'input_mappings' => array(),
				),
				array(
					'ability'       => 'baton-test/echo',
					'input'         => array(),
					'input_mappings' => array(
						array(
							'source' => 'previous',
							'path'   => 'order.id',
							'target' => 'order_id',
						),
						array(
							'source' => 'previous',
							'path'   => 'order.customer.email',
							'target' => 'customer_email',
						),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue(
			$report['success'],
			isset( $report['error'] ) ? (string) $report['error'] : wp_json_encode( $report )
		);
		$this->assertCount( 2, $report['steps'] );
		$this->assertTrue( $report['steps'][1]['success'] );
		$this->assertSame( 123, $report['steps'][1]['output']['order_id'] ?? null );
		$this->assertSame( 'buyer@example.com', $report['steps'][1]['output']['customer_email'] ?? null );
	}

	public function test_nested_target_path_mapping(): void {
		$definition = array(
			'initial_input' => array(),
			'steps'         => array(
				array(
					'ability'       => 'baton-test/order-producer',
					'input'         => array(),
					'input_mappings' => array(),
				),
				array(
					'ability'       => 'baton-test/order-consumer',
					'input'         => array(),
					'input_mappings' => array(
						array(
							'source' => 'previous',
							'path'   => 'order.id',
							'target' => 'order.id',
						),
						array(
							'source' => 'previous',
							'path'   => 'order.customer.email',
							'target' => 'customer_email',
						),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue(
			$report['success'],
			isset( $report['error'] ) ? (string) $report['error'] : wp_json_encode( $report )
		);
		$this->assertCount( 2, $report['steps'] );
		$this->assertTrue( $report['steps'][1]['success'] );

		$consumed = json_decode( $report['steps'][1]['output']['received'] ?? '', true );
		$this->assertSame( 123, $consumed['order']['id'] ?? null );
		$this->assertSame( 'buyer@example.com', $consumed['customer_email'] ?? null );
	}

	public function test_wildcard_array_mapping(): void {
		$definition = array(
			'initial_input' => array(),
			'steps'         => array(
				array(
					'ability'       => 'baton-test/orders-producer',
					'input'         => array(),
					'input_mappings' => array(),
				),
				array(
					'ability'       => 'baton-test/order-ids-consumer',
					'input'         => array(),
					'input_mappings' => array(
						array(
							'source' => 'previous',
							'path'   => 'orders.*.id',
							'target' => 'order_ids',
						),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue(
			$report['success'],
			isset( $report['error'] ) ? (string) $report['error'] : wp_json_encode( $report )
		);
		$this->assertCount( 2, $report['steps'] );
		$this->assertTrue( $report['steps'][1]['success'] );

		$consumed = json_decode( $report['steps'][1]['output']['received'] ?? '', true );
		$this->assertSame(
			array( 101, 202, 303 ),
			$consumed['order_ids'] ?? null
		);
	}

	public function test_loop_over_array_field(): void {
		$definition = array(
			'initial_input' => array(),
			'steps'         => array(
				array(
					'id'             => 'orders',
					'ability'        => 'baton-test/orders-producer',
					'input'          => array(),
					'input_mappings' => array(),
				),
				array(
					'id'    => 'loop_orders',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'previous',
						'path'   => 'orders.*.id',
					),
					'steps' => array(
						array(
							'id'             => 'process_one',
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

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue(
			$report['success'],
			isset( $report['error'] ) ? (string) $report['error'] : wp_json_encode( $report )
		);
		$this->assertCount( 2, $report['steps'] );

		// Step 1 (orders-producer) ran once and produced the array.
		$this->assertTrue( $report['steps'][0]['success'] );
		$this->assertArrayNotHasKey( 'loop', $report['steps'][0] );

		// Step 2 (Loop Container) looped 3 times.
		$this->assertTrue( $report['steps'][1]['success'] );
		$this->assertSame( 'loop', $report['steps'][1]['type'] );
		$this->assertArrayHasKey( 'loop', $report['steps'][1] );
		$this->assertSame( 'previous', $report['steps'][1]['loop']['source'] );
		$this->assertSame( 'orders.*.id', $report['steps'][1]['loop']['path'] );
		$this->assertSame( 3, $report['steps'][1]['loop']['input_count'] );
		$this->assertSame( 3, $report['steps'][1]['loop']['iteration_count'] );
		$this->assertSame( 3, $report['steps'][1]['loop']['results_count'] );
		$this->assertCount( 3, $report['steps'][1]['loop']['iterations'] );

		// Output is a standardized Loop Container object.
		$container_output = $report['steps'][1]['output'];
		$this->assertSame( 3, $container_output['input_count'] ?? null );
		$this->assertSame( 3, $container_output['iteration_count'] ?? null );
		$this->assertSame( 3, $container_output['results_count'] ?? null );
		$results = $container_output['results'];
		$this->assertCount( 3, $results );
		$this->assertSame( 101, $results[0]['processed_id'] ?? null );
		$this->assertSame( 'processed', $results[0]['status'] ?? null );
		$this->assertSame( 202, $results[1]['processed_id'] ?? null );
		$this->assertSame( 303, $results[2]['processed_id'] ?? null );
	}

	public function test_loop_with_static_input_array(): void {
		$definition = array(
			'initial_input' => array(),
			'steps'         => array(
				array(
					'id'    => 'loop_static',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'static',
						'static' => array( 10, 20, 30 ),
					),
					'steps' => array(
						array(
							'id'             => 'process_one',
							'ability'        => 'baton-test/process-order',
							'input'          => array(
								'action' => 'sync',
							),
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

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue(
			$report['success'],
			isset( $report['error'] ) ? (string) $report['error'] : wp_json_encode( $report )
		);
		$this->assertCount( 1, $report['steps'] );
		$this->assertTrue( $report['steps'][0]['success'] );
		$this->assertSame( 'static', $report['steps'][0]['loop']['source'] );
		$this->assertSame( 3, $report['steps'][0]['loop']['iteration_count'] );
		$this->assertSame( 3, $report['steps'][0]['loop']['results_count'] );

		$results = $report['steps'][0]['output']['results'];
		$this->assertSame( 10, $results[0]['processed_id'] ?? null );
		$this->assertSame( 'synced', $results[0]['status'] ?? null );
		$this->assertSame( 20, $results[1]['processed_id'] ?? null );
		$this->assertSame( 30, $results[2]['processed_id'] ?? null );
	}

	public function test_loop_empty_array_skips_step(): void {
		$definition = array(
			'initial_input' => array(),
			'steps'         => array(
				array(
					'id'    => 'loop_empty',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'static',
						'static' => array(),
					),
					'steps' => array(
						array(
							'id'             => 'process_one',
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

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'] );
		$this->assertCount( 1, $report['steps'] );
		$this->assertTrue( $report['steps'][0]['success'] );
		$this->assertSame( 0, $report['steps'][0]['loop']['input_count'] );
		$this->assertSame( 0, $report['steps'][0]['loop']['iteration_count'] );
		$this->assertSame( 0, $report['steps'][0]['loop']['results_count'] );
		$this->assertSame(
			array(
				'results'         => array(),
				'input_count'     => 0,
				'iteration_count' => 0,
				'results_count'   => 0,
			),
			$report['steps'][0]['output']
		);
		$this->assertNotEmpty( $report['steps'][0]['warnings'] );
	}

	public function test_loop_non_array_source_fails_cleanly(): void {
		$definition = array(
			'initial_input' => array(
				'order_id' => 42,
			),
			'steps'         => array(
				array(
					'id'    => 'loop_scalar',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'initial',
						'path'   => 'order_id',
					),
					'steps' => array(
						array(
							'id'             => 'process_one',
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

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertFalse( $report['success'] );
		$this->assertCount( 1, $report['steps'] );
		$this->assertFalse( $report['steps'][0]['success'] );
		$this->assertSame( 0, $report['steps'][0]['loop']['iteration_count'] ?? null );
		$this->assertStringContainsString( 'list', (string) ( $report['steps'][0]['error'] ?? '' ) );
	}

	public function test_loop_with_dot_path_field(): void {
		$definition = array(
			'initial_input' => array(
				'filter' => array(
					'order_id' => array( 10, 20, 30 ),
					'status'   => 'paid',
				),
			),
			'steps'         => array(
				array(
					'id'    => 'loop_dot',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'initial',
						'path'   => 'filter.order_id',
					),
					'steps' => array(
						array(
							'id'             => 'echo_one',
							'ability'        => 'baton-test/echo',
							'input'          => array(
								'filter' => array(
									'status' => 'paid',
								),
							),
							'input_mappings' => array(
								array(
									'source' => 'loop',
									'path'   => 'item',
									'target' => 'filter.order_id',
								),
							),
						),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'] );
		$this->assertSame( 'filter.order_id', $report['steps'][0]['loop']['path'] ?? null );
		$this->assertSame( 3, $report['steps'][0]['loop']['iteration_count'] ?? null );
		$this->assertSame(
			array(
				'results'         => array(
					array(
						'filter' => array(
							'status'   => 'paid',
							'order_id' => 10,
						),
					),
					array(
						'filter' => array(
							'status'   => 'paid',
							'order_id' => 20,
						),
					),
					array(
						'filter' => array(
							'status'   => 'paid',
							'order_id' => 30,
						),
					),
				),
				'input_count'     => 3,
				'iteration_count' => 3,
				'results_count'   => 3,
			),
			$report['steps'][0]['output']
		);

		// When a dot-path resolves to a non-array scalar, the Loop Container fails cleanly.
		$scalar_definition = array(
			'initial_input' => array(),
			'steps'         => array(
				array(
					'id'             => 'producer',
					'ability'        => 'baton-test/order-producer',
					'input'          => array(),
					'input_mappings' => array(),
				),
				array(
					'id'    => 'loop_scalar',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'producer',
						'path'   => 'order.id',
					),
					'steps' => array(
						array(
							'id'             => 'process_one',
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

		$scalar_report = Baton_Workflow_Runner::run( $scalar_definition );

		$this->assertFalse( $scalar_report['success'] );
		$this->assertFalse( $scalar_report['steps'][1]['success'] );
		$this->assertSame( 0, $scalar_report['steps'][1]['loop']['iteration_count'] ?? null );
		$this->assertStringContainsString( 'list', (string) ( $scalar_report['steps'][1]['error'] ?? '' ) );
	}

	public function test_loop_output_usable_by_wildcard_downstream(): void {
		$definition = array(
			'initial_input' => array(),
			'steps'         => array(
				array(
					'id'             => 'orders',
					'ability'        => 'baton-test/orders-producer',
					'input'          => array(),
					'input_mappings' => array(),
				),
				array(
					'id'    => 'loop_orders',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'previous',
						'path'   => 'orders.*.id',
					),
					'steps' => array(
						array(
							'id'             => 'process_one',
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
				array(
					'id'             => 'consumer',
					'ability'        => 'baton-test/order-ids-consumer',
					'input'          => array(),
					'input_mappings' => array(
						array(
							'source' => 'previous',
							'path'   => 'results.*.processed_id',
							'target' => 'order_ids',
						),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue(
			$report['success'],
			isset( $report['error'] ) ? (string) $report['error'] : wp_json_encode( $report )
		);
		$this->assertCount( 3, $report['steps'] );

		// Step 2 (Loop Container) looped 3 times.
		$this->assertSame( 3, $report['steps'][1]['loop']['iteration_count'] );
		$this->assertSame( 3, $report['steps'][1]['loop']['results_count'] );

		// Step 3 received [101, 202, 303] via wildcard on results.*.processed_id.
		$consumed = json_decode( $report['steps'][2]['output']['received'] ?? '', true );
		$this->assertSame(
			array( 101, 202, 303 ),
			$consumed['order_ids'] ?? null
		);
	}

	public function test_cycle_detection_indirect(): void {
		// Saving a workflow re-registers its ability outside wp_abilities_api_init (WP 6.9 gate).
		$this->setExpectedIncorrectUsage( 'wp_register_ability' );
		// Workflow 1 calls workflow 2 which calls workflow 1.
		$definition_2 = array(
			'steps' => array(
				array(
					'ability' => 'baton/workflow-1',
					'input'   => array(),
				),
			),
		);

		// Save workflow 2.
		$post_id_2 = self::factory()->post->create(
			array(
				'post_type'  => Baton_Workflow_CPT::POST_TYPE,
				'post_title' => 'Workflow 2',
			)
		);
		Baton_Workflow_CPT::save_definition( $post_id_2, $definition_2 );

		// Workflow 1 calls workflow 2.
		$definition_1 = array(
			'steps' => array(
				array(
					'ability' => 'baton/workflow-2',
					'input'   => array(),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition_1, 1, array( 1 ) );

		$this->assertFalse( $report['success'] );
		$this->assertStringContainsString( 'cycle', strtolower( (string) ( $report['error'] ?? '' ) ) );

		wp_delete_post( $post_id_2, true );
	}

	public function test_run_no_steps_returns_error(): void {
		$definition = array(
			'initial_input' => array(),
			'steps'         => array(),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertFalse( $report['success'] );
		$this->assertStringContainsString( 'no steps', strtolower( (string) ( $report['error'] ?? '' ) ) );
	}

	public function test_run_missing_ability_slug(): void {
		$definition = array(
			'steps' => array(
				array(
					'ability' => '',
					'input'   => array(),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertFalse( $report['success'] );
		$this->assertStringContainsString( 'missing', strtolower( (string) ( $report['error'] ?? '' ) ) );
	}

	public function test_run_unregistered_ability(): void {
		$this->setExpectedIncorrectUsage( 'WP_Abilities_Registry::get_registered' );
		$definition = array(
			'steps' => array(
				array(
					'ability' => 'baton-test/nonexistent',
					'input'   => array(),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertFalse( $report['success'] );
		$this->assertStringContainsString( 'not found', strtolower( (string) ( $report['error'] ?? '' ) ) );
	}

	public function test_multi_step_chain_static_input(): void {
		// Step 1: multiply 5 * 3 = {result: 15}.
		// Step 2: echo (static input only, no mapping).
		$definition = array(
			'steps' => array(
				array(
					'ability' => 'baton-test/multiply',
					'input'   => array(
						'number' => 5,
						'factor' => 3,
					),
				),
				array(
					'ability' => 'baton-test/echo',
					'input'   => array(
						'static' => 'value',
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertCount( 2, $report['steps'] );

		// Step 1 output.
		$this->assertTrue( $report['steps'][0]['success'] );
		$this->assertSame( 15, $report['steps'][0]['output']['result'] );

		// Step 2 output (static only, no mapping from previous).
		$this->assertTrue( $report['steps'][1]['success'] );
		$this->assertSame( 'value', $report['steps'][1]['output']['static'] );
	}

	public function test_multi_step_chain_with_input_mappings(): void {
		// Step 1: multiply 5 * 3 = {result: 15}.
		// Step 2: multiply with mapping: result → number, static factor = 2.
		$definition = array(
			'steps' => array(
				array(
					'ability' => 'baton-test/multiply',
					'input'   => array(
						'number' => 5,
						'factor' => 3,
					),
				),
				array(
					'ability'       => 'baton-test/multiply',
					'input'         => array(
						'factor' => 2,
					),
					'input_mappings' => array(
						array(
							'source' => 'previous',
							'path'   => 'result',
							'target' => 'number',
						),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertCount( 2, $report['steps'] );

		// Step 1: 5 * 3 = 15.
		$this->assertSame( 15, $report['steps'][0]['output']['result'] );

		// Step 2: 15 * 2 = 30.
		$this->assertSame( 30, $report['steps'][1]['output']['result'] );
	}

	public function test_use_previous_output_merges_array_output(): void {
		// Step 1: echo {a: 1, b: 2}.
		// Step 2: echo with use_previous_output=true, static {c: 3}.
		// Expected: previous output merged with static (static wins).
		$definition = array(
			'steps' => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array(
						'a' => 1,
						'b' => 2,
					),
				),
				array(
					'ability'             => 'baton-test/echo',
					'input'               => array( 'c' => 3 ),
					'use_previous_output' => true,
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'] );
		$this->assertCount( 2, $report['steps'] );

		// Step 2 should have a, b from previous + c from static.
		$this->assertSame( 1, $report['steps'][1]['output']['a'] );
		$this->assertSame( 2, $report['steps'][1]['output']['b'] );
		$this->assertSame( 3, $report['steps'][1]['output']['c'] );
	}

	public function test_use_previous_output_with_no_previous(): void {
		// First step with use_previous_output=true but no previous output.
		$definition = array(
			'steps' => array(
				array(
					'ability'             => 'baton-test/echo',
					'input'               => array( 'x' => 1 ),
					'use_previous_output' => true,
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'] );
		$this->assertSame( 1, $report['steps'][0]['output']['x'] );
	}

	public function test_initial_input_merged_into_first_step_without_mappings(): void {
		// Step 1: echo with no static input, but workflow has initial_input.
		// Without mappings, initial_input is merged into step 1.
		$definition = array(
			'initial_input' => array( 'seed' => 'initial-value' ),
			'steps'         => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array( 'static' => 'val' ),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'] );
		// initial_input merged, then static merged on top (static wins for same keys).
		$this->assertSame( 'initial-value', $report['steps'][0]['output']['seed'] );
		$this->assertSame( 'val', $report['steps'][0]['output']['static'] );
	}

	public function test_initial_input_available_via_mapping_on_step_1(): void {
		// Step 1: echo with a mapping from initial source.
		$definition = array(
			'initial_input' => array( 'api_key' => 'secret-123' ),
			'steps'         => array(
				array(
					'ability'       => 'baton-test/echo',
					'input'         => array(),
					'input_mappings' => array(
						array(
							'source' => 'initial',
							'path'   => 'api_key',
							'target' => 'key',
						),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'] );
		$this->assertSame( 'secret-123', $report['steps'][0]['output']['key'] );
	}

	public function test_initial_input_not_available_on_step_2(): void {
		// initial_input should only be available to step 1.
		$definition = array(
			'initial_input' => array( 'secret' => 'value' ),
			'steps'         => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array(),
				),
				array(
					'ability'       => 'baton-test/echo',
					'input'         => array(),
					'input_mappings' => array(
						array(
							'source' => 'initial',
							'path'   => 'secret',
							'target' => 'leaked',
						),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'] );
		// Step 2 maps from initial, but runner passes empty initial_input for step 2.
		// So 'leaked' should not be set (mapping produces a warning).
		$this->assertArrayNotHasKey( 'leaked', $report['steps'][1]['output'] );
	}

	public function test_scalar_ability_with_mapping(): void {
		// Step 1: echo {value: 'hello'}.
		// Step 2: uppercase (scalar input) with mapping from previous value.
		$definition = array(
			'steps' => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array( 'value' => 'hello' ),
				),
				array(
					'ability'       => 'baton-test/uppercase',
					'input'         => array(),
					'input_mappings' => array(
						array(
							'source' => 'previous',
							'path'   => 'value',
							'target' => '',
						),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'] );
		$this->assertCount( 2, $report['steps'] );
		$this->assertSame( 'HELLO', $report['steps'][1]['output'] );
	}

	public function test_step_error_short_circuits_chain(): void {
		// Step 1: fail (returns WP_Error).
		// Step 2: echo (should not execute).
		$definition = array(
			'steps' => array(
				array(
					'ability' => 'baton-test/fail',
					'input'   => array(),
				),
				array(
					'ability' => 'baton-test/echo',
					'input'   => array( 'should_not' => 'run' ),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertFalse( $report['success'] );
		$this->assertCount( 1, $report['steps'] );
		$this->assertFalse( $report['steps'][0]['success'] );
		$this->assertStringContainsString( 'intentionally failed', (string) ( $report['steps'][0]['error'] ?? '' ) );
	}

	public function test_nested_workflow_execution(): void {
		$inner_id = $this->create_nested_workflow(
			array(
				'steps' => array(
					array(
						'ability' => 'baton-test/echo',
						'input'   => array( 'inner' => 'data' ),
					),
				),
			)
		);

		// Outer workflow calls baton/workflow-{inner_id}.
		$outer_definition = array(
			'steps' => array(
				array(
					'ability' => 'baton/workflow-' . $inner_id,
					'input'   => array(),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $outer_definition );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertCount( 1, $report['steps'] );
		$this->assertTrue( $report['steps'][0]['success'] );

		// The nested workflow's last step output should be returned.
		$this->assertSame( 'data', $report['steps'][0]['output']['inner'] ?? null );
	}

	public function test_nested_workflow_passes_input_as_initial_input(): void {
		$inner_id = $this->create_nested_workflow(
			array(
				'steps' => array(
					array(
						'ability' => 'baton-test/echo',
						'input'   => array(),
					),
				),
			)
		);

		// Outer workflow passes input to nested workflow.
		$outer_definition = array(
			'steps' => array(
				array(
					'ability' => 'baton/workflow-' . $inner_id,
					'input'   => array( 'passed_through' => 'yes' ),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $outer_definition );

		$this->assertTrue( $report['success'] );
		// The input should be merged into the inner workflow's initial_input and echoed back.
		$this->assertSame( 'yes', $report['steps'][0]['output']['passed_through'] ?? null );
	}

	public function test_nested_workflow_not_found_returns_error(): void {
		$this->setExpectedIncorrectUsage( 'WP_Abilities_Registry::get_registered' );
		$definition = array(
			'steps' => array(
				array(
					'ability' => 'baton/workflow-999999',
					'input'   => array(),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertFalse( $report['success'] );
		$this->assertStringContainsString( 'not found', strtolower( (string) ( $report['error'] ?? '' ) ) );
	}

	public function test_baton_before_step_fires(): void {
		$captured = array();
		add_action(
			'baton_before_step',
			static function ( $workflow_id, $step_index, $input, $step ) use ( &$captured ): void {
				$captured[] = array(
					'workflow_id' => $workflow_id,
					'step_index' => $step_index,
					'ability'    => $step['ability'] ?? '',
				);
			},
			10,
			4
		);

		$definition = array(
			'steps' => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array( 'x' => 1 ),
				),
			),
		);

		Baton_Workflow_Runner::run( $definition, 99 );

		$this->assertCount( 1, $captured );
		$this->assertSame( 99, $captured[0]['workflow_id'] );
		$this->assertSame( 0, $captured[0]['step_index'] );
		$this->assertSame( 'baton-test/echo', $captured[0]['ability'] );

		remove_all_actions( 'baton_before_step' );
	}

	public function test_baton_after_step_fires(): void {
		$captured = array();
		add_action(
			'baton_after_step',
			static function ( $workflow_id, $step_index, $input, $output, $step ) use ( &$captured ): void {
				$captured[] = array(
					'workflow_id' => $workflow_id,
					'step_index'  => $step_index,
					'output'      => $output,
				);
			},
			10,
			5
		);

		$definition = array(
			'steps' => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array( 'x' => 1 ),
				),
			),
		);

		Baton_Workflow_Runner::run( $definition, 77 );

		$this->assertCount( 1, $captured );
		$this->assertSame( 77, $captured[0]['workflow_id'] );
		$this->assertSame( 0, $captured[0]['step_index'] );
		$this->assertSame( array( 'x' => 1 ), $captured[0]['output'] );

		remove_all_actions( 'baton_after_step' );
	}

	public function test_baton_after_step_does_not_fire_on_error(): void {
		$after_count = 0;
		add_action(
			'baton_after_step',
			static function () use ( &$after_count ): void {
				$after_count++;
			}
		);

		$definition = array(
			'steps' => array(
				array(
					'ability' => 'baton-test/fail',
					'input'   => array(),
				),
				array(
					'ability' => 'baton-test/echo',
					'input'   => array(),
				),
			),
		);

		Baton_Workflow_Runner::run( $definition );

		// After hook should not fire because the only step that ran failed.
		$this->assertSame( 0, $after_count );

		remove_all_actions( 'baton_after_step' );
	}

	public function test_resolve_step_input_mappings_override_static_placeholders(): void {
		$mappings = array(
			array(
				'source' => 'previous',
				'path'   => 'items.*.title.rendered',
				'target' => 'message',
			),
		);
		$previous = array(
			'items' => array(
				array( 'title' => array( 'rendered' => 'Hello world!' ) ),
				array( 'title' => array( 'rendered' => 'Second post' ) ),
			),
		);

		// Simulate editor auto-populated example_input placeholders alongside unmapped static fields.
		$resolved = Baton_Workflow_Runner::resolve_step_input(
			array(
				'message' => '',
				'context' => null,
			),
			false,
			$previous,
			array(),
			$mappings,
			array(
				'type'       => 'object',
				'properties' => array(
					'message' => array( 'type' => 'string' ),
					'context' => array( 'type' => array( 'string', 'null' ) ),
				),
			)
		);

		$this->assertSame( array( 'Hello world!', 'Second post' ), $resolved['input']['message'] );
		$this->assertArrayHasKey( 'context', $resolved['input'] );
		$this->assertNull( $resolved['input']['context'] );
	}

	public function test_coerces_mapped_integer_and_array_to_string_when_schema_expects_string(): void {
		Baton_Saved_Values::install();

		// Step 1 produces { orders: [...], total: 3 }; Step 2 logs total (int)
		// into baton/log.message (type: string) and Step 3 logs the whole
		// orders array into baton/log.message (JSON-encoded string).
		$definition = array(
			'initial_input' => array(),
			'steps'         => array(
				array(
					'ability' => 'baton-test/orders-producer',
					'input'   => array(),
				),
				array(
					'ability'        => 'baton/log',
					'input'          => array(),
					'input_mappings' => array(
						array(
							'source' => 'previous',
							'path'   => 'total',
							'target' => 'message',
						),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'], $report['error'] ?? '' );
		$this->assertCount( 2, $report['steps'] );
		$this->assertTrue( $report['steps'][1]['success'] );

		// Also verify non-looped array/object coercion into string input (append-tag).
		$array_def = array(
			'initial_input' => array(),
			'steps'         => array(
				array(
					'ability' => 'baton-test/orders-producer',
					'input'   => array(),
				),
				array(
					'ability'        => 'baton-test/append-tag',
					'input'          => array( 'tag' => 'json' ),
					'input_mappings' => array(
						array(
							'source' => 'previous',
							'path'   => 'orders',
							'target' => 'text',
						),
					),
				),
			),
		);

		$array_report = Baton_Workflow_Runner::run( $array_def );

		$this->assertTrue( $array_report['success'], $array_report['error'] ?? '' );
		$this->assertStringContainsString( '"id":101', $array_report['steps'][1]['output']['text'] );
		$this->assertStringEndsWith( ' [json]', $array_report['steps'][1]['output']['text'] );
	}

	public function test_loop_over_mapped_integers_coerces_each_iteration_to_string(): void {
		$definition = array(
			'initial_input' => array(),
			'steps'         => array(
				array(
					'id'      => 'orders',
					'ability' => 'baton-test/orders-producer',
					'input'   => array(),
				),
				array(
					'id'    => 'loop_tag',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'previous',
						'path'   => 'orders.*.id',
					),
					'steps' => array(
						array(
							'id'             => 'tag_one',
							'ability'        => 'baton-test/append-tag',
							'input'          => array( 'tag' => 'order' ),
							'input_mappings' => array(
								array(
									'source' => 'loop',
									'path'   => 'item',
									'target' => 'text',
								),
							),
						),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'], $report['error'] ?? '' );
		$this->assertSame(
			array(
				'results'         => array(
					array( 'text' => '101 [order]' ),
					array( 'text' => '202 [order]' ),
					array( 'text' => '303 [order]' ),
				),
				'input_count'     => 3,
				'iteration_count' => 3,
				'results_count'   => 3,
			),
			$report['steps'][1]['output']
		);
	}

	public function test_string_templating_resolves_top_level_nested_and_scalar_inputs(): void {
		$definition = array(
			'initial_input' => array(
				'env' => 'prod',
			),
			'steps'         => array(
				array(
					'id'      => 'order',
					'ability' => 'baton-test/order-producer',
					'input'   => array(),
				),
				array(
					'id'      => 'nested_echo',
					'ability' => 'baton-test/echo',
					'input'   => array(
						'headline' => 'Order #{{previous.order.id}} ({{previous.order.status}})',
						'nested'   => array(
							'to'      => '{{previous.order.customer.email}}',
							'subject' => '[{{initial.env}}] Thanks, {{previous.order.customer.name}}!',
							'literal' => 'Keep {{customer_name}} and \{{previous.order.id}}',
						),
					),
				),
				array(
					'id'      => 'scalar_upper',
					'ability' => 'baton-test/uppercase',
					'input'   => '{{previous.headline}} / {{initial.env}}',
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertCount( 3, $report['steps'] );

		$step2_out = $report['steps'][1]['output'];
		$this->assertSame( 'Order #123 (processing)', $step2_out['headline'] );
		$this->assertSame( 'buyer@example.com', $step2_out['nested']['to'] );
		$this->assertSame( '[prod] Thanks, Test Buyer!', $step2_out['nested']['subject'] );
		$this->assertSame( 'Keep {{customer_name}} and {{previous.order.id}}', $step2_out['nested']['literal'] );
		$this->assertSame( array(), $report['steps'][1]['warnings'] );

		$this->assertSame( 'ORDER #123 (PROCESSING) / PROD', $report['steps'][2]['output'] );
		$this->assertSame( array(), $report['steps'][2]['warnings'] );
	}

	public function test_string_templating_unresolved_tokens_warn_without_aborting(): void {
		$definition = array(
			'initial_input' => array(),
			'steps'         => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array(
						'greeting' => 'Hello {{previous.missing}} / {{initial.absent}}',
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertSame( 'Hello  / ', $report['steps'][0]['output']['greeting'] );
		$this->assertCount( 2, $report['steps'][0]['warnings'] );
		$this->assertStringContainsString( '{{previous.missing}}', $report['steps'][0]['warnings'][0] );
		$this->assertStringContainsString( '{{initial.absent}}', $report['steps'][0]['warnings'][1] );
	}

	public function test_string_templating_supports_steps_prefix_across_dag_fan_in(): void {
		$definition = array(
			'initial_input' => array( 'currency' => 'USD' ),
			'steps'         => array(
				array(
					'id'      => 'left',
					'ability' => 'baton-test/multiply',
					'input'   => array( 'number' => 5, 'factor' => 4 ),
				),
				array(
					'id'      => 'right',
					'ability' => 'baton-test/append-tag',
					'input'   => array( 'text' => 'Invoice', 'tag' => 'paid' ),
				),
				array(
					'id'      => 'join',
					'ability' => 'baton-test/echo',
					'input'   => array(
						'summary' => '{{steps.right.text}}: {{steps.left.result}} {{initial.currency}}',
					),
				),
			),
			'edges'         => array(
				array( 'source' => 'input', 'target' => 'left' ),
				array( 'source' => 'input', 'target' => 'right' ),
				array( 'source' => 'left', 'target' => 'join' ),
				array( 'source' => 'right', 'target' => 'join' ),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertSame( 'Invoice [paid]: 20 USD', $report['steps'][2]['output']['summary'] );
		$this->assertSame( array(), $report['steps'][2]['warnings'] );
	}

	public function test_save_definition_preserves_escaped_tokens_and_scalar_string_templates(): void {
		$this->setExpectedIncorrectUsage( 'wp_register_ability' );

		$post_id = self::factory()->post->create(
			array(
				'post_type'   => Baton_Workflow_CPT::POST_TYPE,
				'post_title'  => 'Template Persistence Test',
				'post_status' => 'publish',
			)
		);

		$definition = array(
			'initial_input' => array( 'name' => 'Baton' ),
			'steps'         => array(
				array(
					'id'      => 'step_obj',
					'ability' => 'baton-test/echo',
					'input'   => array(
						'text' => "Line 1: \\{{initial.name}}\nLine 2: {{initial.name}}",
					),
				),
				array(
					'id'      => 'step_scalar',
					'ability' => 'baton-test/uppercase',
					'input'   => 'hi {{initial.name}}',
				),
			),
		);

		Baton_Workflow_CPT::save_definition( $post_id, $definition );
		$reloaded = Baton_Workflow_CPT::get_definition( $post_id );

		$this->assertSame(
			"Line 1: \\{{initial.name}}\nLine 2: {{initial.name}}",
			$reloaded['steps'][0]['input']['text']
		);
		$this->assertSame( 'hi {{initial.name}}', $reloaded['steps'][1]['input'] );

		$report = Baton_Workflow_Runner::run( $reloaded );
		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertSame(
			"Line 1: {{initial.name}}\nLine 2: Baton",
			$report['steps'][0]['output']['text']
		);
		$this->assertSame( 'HI BATON', $report['steps'][1]['output'] );

		wp_delete_post( $post_id, true );
	}

	public function test_loop_mismatch_mapping_records_structured_hint_and_warning(): void {
		$definition = array(
			'steps' => array(
				array(
					'id'    => 's-loop',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'static',
						'static' => array( 1, 2 ),
					),
					'steps' => array(
						array(
							'id'             => 's-inner',
							'ability'        => 'baton-test/echo',
							'input'          => array( 'title' => 'Hello' ),
							'input_mappings' => array(
								array(
									'source' => 'loop',
									'path'   => 'item',
									'target' => 'user_id',
								),
							),
						),
					),
				),
				array(
					'id'             => 's-log',
					'ability'        => 'baton/log',
					'input'          => array( 'message' => '' ),
					'input_mappings' => array(
						array(
							'source' => 's-loop',
							'path'   => 'title',
							'target' => 'message',
						),
					),
				),
			),
			'edges' => array(
				array( 'source' => 'input', 'target' => 's-loop' ),
				array( 'source' => 's-loop', 'target' => 's-log' ),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertFalse( $report['success'] );
		$log_step = $report['steps'][1];
		$this->assertFalse( $log_step['success'] );
		$this->assertArrayHasKey( 'loop_mismatches', $log_step );
		$this->assertCount( 1, $log_step['loop_mismatches'] );
		$this->assertSame( 'mapping', $log_step['loop_mismatches'][0]['kind'] );
		$this->assertSame( 'missing_loop_prefix', $log_step['loop_mismatches'][0]['reason'] );
		$this->assertSame( 's-loop', $log_step['loop_mismatches'][0]['upstream_step_id'] );
		$this->assertSame( 0, $log_step['loop_mismatches'][0]['upstream_step_index'] );
		$this->assertSame( 'title', $log_step['loop_mismatches'][0]['path'] );
		$this->assertSame( 'message', $log_step['loop_mismatches'][0]['field'] );
		$this->assertStringContainsString( 'Step 1 is a Loop Container', implode( ' ', $log_step['warnings'] ) );
	}

	public function test_loop_mismatch_template_and_stale_prefix_are_diagnosed(): void {
		$looped_template_def = array(
			'steps' => array(
				array(
					'id'    => 's-loop',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'static',
						'static' => array( 'a', 'b' ),
					),
					'steps' => array(
						array(
							'id'             => 's-inner',
							'ability'        => 'baton-test/echo',
							'input'          => array(),
							'input_mappings' => array(
								array(
									'source' => 'loop',
									'path'   => 'item',
									'target' => 'item',
								),
							),
						),
					),
				),
				array(
					'id'      => 's-log',
					'ability' => 'baton/log',
					'input'   => array( 'message' => '{{previous.item}}' ),
				),
			),
			'edges' => array(
				array( 'source' => 'input', 'target' => 's-loop' ),
				array( 'source' => 's-loop', 'target' => 's-log' ),
			),
		);

		$looped_report = Baton_Workflow_Runner::run( $looped_template_def );
		$this->assertFalse( $looped_report['success'] );
		$this->assertSame( 'template', $looped_report['steps'][1]['loop_mismatches'][0]['kind'] );
		$this->assertSame( 'missing_loop_prefix', $looped_report['steps'][1]['loop_mismatches'][0]['reason'] );

		// Now disable the loop while keeping a stale `0.item` mapping (fails log).
		$stale_def = array(
			'steps' => array(
				array(
					'id'      => 's-plain',
					'ability' => 'baton-test/echo',
					'input'   => array( 'item' => 'only-one' ),
				),
				array(
					'id'             => 's-log',
					'ability'        => 'baton/log',
					'input'          => array( 'message' => '' ),
					'input_mappings' => array(
						array(
							'source' => 's-plain',
							'path'   => '0.item',
							'target' => 'message',
						),
					),
				),
			),
			'edges' => array(
				array( 'source' => 'input', 'target' => 's-plain' ),
				array( 'source' => 's-plain', 'target' => 's-log' ),
			),
		);

		$stale_report = Baton_Workflow_Runner::run( $stale_def );
		$this->assertFalse( $stale_report['success'] );
		$this->assertSame( 'stale_loop_prefix', $stale_report['steps'][1]['loop_mismatches'][0]['reason'] );
		$this->assertStringContainsString( 'Step 1 does not loop', implode( ' ', $stale_report['steps'][1]['warnings'] ) );

		// Also verify stale `*.item` on an unlooped associative object is diagnosed.
		$stale_wildcard_def                                       = $stale_def;
		$stale_wildcard_def['steps'][1]['input_mappings'][0]['path'] = '*.item';
		$stale_wildcard_report                                    = Baton_Workflow_Runner::run( $stale_wildcard_def );
		$this->assertArrayHasKey( 'loop_mismatches', $stale_wildcard_report['steps'][1] );
		$this->assertSame( 'stale_loop_prefix', $stale_wildcard_report['steps'][1]['loop_mismatches'][0]['reason'] );

		// Valid Loop Container mapping (`results.*.item`) should NOT attach `loop_mismatches`.
		$valid_def = array(
			'steps' => array(
				array(
					'id'    => 's-loop',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'static',
						'static' => array( 'a', 'b' ),
					),
					'steps' => array(
						array(
							'id'             => 's-inner',
							'ability'        => 'baton-test/echo',
							'input'          => array(),
							'input_mappings' => array(
								array(
									'source' => 'loop',
									'path'   => 'item',
									'target' => 'item',
								),
							),
						),
					),
				),
				array(
					'id'             => 's-log',
					'ability'        => 'baton/log',
					'input'          => array( 'message' => '' ),
					'input_mappings' => array(
						array(
							'source' => 's-loop',
							'path'   => 'results.*.item',
							'target' => 'message',
						),
					),
				),
			),
			'edges' => array(
				array( 'source' => 'input', 'target' => 's-loop' ),
				array( 'source' => 's-loop', 'target' => 's-log' ),
			),
		);

		$valid_report = Baton_Workflow_Runner::run( $valid_def );
		$this->assertTrue( $valid_report['success'], (string) ( $valid_report['error'] ?? '' ) );
		$this->assertArrayNotHasKey( 'loop_mismatches', $valid_report['steps'][1] );
	}

	public function test_headless_include_step_payloads_false_omits_intermediate_payloads_and_preserves_sink_output(): void {
		// Single-sink diamond DAG: root -> (left, right) -> sink.
		// Verifies liveness pruning keeps root alive until BOTH left & right finish,
		// omits non-sink input/output, and preserves sink output for extract_workflow_output().
		$definition = array(
			'steps' => array(
				array(
					'id'      => 'root',
					'ability' => 'baton-test/echo',
					'input'   => array(
						'a' => 'alpha',
						'b' => 'beta',
					),
				),
				array(
					'id'             => 'left',
					'ability'        => 'baton-test/echo',
					'input'          => array(),
					'input_mappings' => array(
						array(
							'source' => 'root',
							'path'   => 'a',
							'target' => 'val',
						),
					),
				),
				array(
					'id'      => 'right',
					'ability' => 'baton-test/echo',
					'input'   => array( 'val' => 'from-{{steps.root.b}}' ),
				),
				array(
					'id'             => 'sink',
					'ability'        => 'baton-test/echo',
					'input'          => array(),
					'input_mappings' => array(
						array(
							'source' => 'left',
							'path'   => 'val',
							'target' => 'l',
						),
						array(
							'source' => 'right',
							'path'   => 'val',
							'target' => 'r',
						),
					),
				),
			),
			'edges' => array(
				array( 'source' => 'input', 'target' => 'root' ),
				array( 'source' => 'root', 'target' => 'left' ),
				array( 'source' => 'root', 'target' => 'right' ),
				array( 'source' => 'left', 'target' => 'sink' ),
				array( 'source' => 'right', 'target' => 'sink' ),
			),
		);

		$full_report     = Baton_Workflow_Runner::run( $definition );
		$headless_report = Baton_Workflow_Runner::run(
			$definition,
			0,
			array(),
			array( 'include_step_payloads' => false )
		);

		$this->assertTrue( $headless_report['success'], (string) ( $headless_report['error'] ?? '' ) );
		$this->assertCount( 4, $headless_report['steps'] );

		// Non-sink steps omit both input and output; sink step omits input and keeps output.
		for ( $i = 0; $i < 3; ++$i ) {
			$this->assertArrayNotHasKey( 'input', $headless_report['steps'][ $i ] );
			$this->assertArrayNotHasKey( 'output', $headless_report['steps'][ $i ] );
		}
		$this->assertArrayNotHasKey( 'input', $headless_report['steps'][3] );
		$this->assertArrayHasKey( 'output', $headless_report['steps'][3] );

		$this->assertSame(
			Baton_Workflow_Runner::extract_workflow_output( $full_report, $definition ),
			Baton_Workflow_Runner::extract_workflow_output( $headless_report, $definition )
		);
		$this->assertSame(
			array(
				'l' => 'alpha',
				'r' => 'from-beta',
			),
			Baton_Workflow_Runner::extract_workflow_output( $headless_report, $definition )
		);
	}

	public function test_headless_multi_sink_preserves_all_sink_outputs(): void {
		$definition = array(
			'steps' => array(
				array(
					'id'      => 'seed',
					'ability' => 'baton-test/echo',
					'input'   => array( 'v' => 7 ),
				),
				array(
					'id'             => 'sink_a',
					'ability'        => 'baton-test/multiply',
					'input'          => array( 'factor' => 2 ),
					'input_mappings' => array(
						array(
							'source' => 'seed',
							'path'   => 'v',
							'target' => 'number',
						),
					),
				),
				array(
					'id'             => 'sink_b',
					'ability'        => 'baton-test/multiply',
					'input'          => array( 'factor' => 3 ),
					'input_mappings' => array(
						array(
							'source' => 'seed',
							'path'   => 'v',
							'target' => 'number',
						),
					),
				),
			),
			'edges' => array(
				array( 'source' => 'input', 'target' => 'seed' ),
				array( 'source' => 'seed', 'target' => 'sink_a' ),
				array( 'source' => 'seed', 'target' => 'sink_b' ),
			),
		);

		$report = Baton_Workflow_Runner::run(
			$definition,
			0,
			array(),
			array( 'include_step_payloads' => false )
		);

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertArrayNotHasKey( 'output', $report['steps'][0] );
		$this->assertArrayHasKey( 'output', $report['steps'][1] );
		$this->assertArrayHasKey( 'output', $report['steps'][2] );

		$output = Baton_Workflow_Runner::extract_workflow_output( $report, $definition );
		$this->assertSame(
			array(
				'sink_a' => array( 'result' => 14 ),
				'sink_b' => array( 'result' => 21 ),
			),
			$output
		);
	}

	public function test_workflow_abilities_run_workflow_uses_headless_mode(): void {
		$this->setExpectedIncorrectUsage( 'wp_register_ability' );

		$post_id = self::factory()->post->create(
			array(
				'post_type'   => Baton_Workflow_CPT::POST_TYPE,
				'post_title'  => 'Headless Ability Workflow',
				'post_status' => 'publish',
			)
		);

		Baton_Workflow_CPT::save_definition(
			$post_id,
			array(
				'steps' => array(
					array(
						'id'      => 's1',
						'ability' => 'baton-test/echo',
						'input'   => array( 'msg' => 'hi' ),
					),
					array(
						'id'             => 's2',
						'ability'        => 'baton-test/uppercase',
						'input'          => array(),
						'input_mappings' => array(
							array(
								'source' => 'previous',
								'path'   => 'msg',
								'target' => '',
							),
						),
					),
				),
			)
		);

		$res = Baton_Workflow_Abilities::run_workflow( $post_id );

		$this->assertTrue( $res['report']['success'] );
		$this->assertSame( 'HI', $res['output'] );
		$this->assertArrayNotHasKey( 'input', $res['report']['steps'][0] );
		$this->assertArrayNotHasKey( 'output', $res['report']['steps'][0] );
		$this->assertArrayNotHasKey( 'input', $res['report']['steps'][1] );
		$this->assertSame( 'HI', $res['report']['steps'][1]['output'] );

		wp_delete_post( $post_id, true );
	}

	public function test_liveness_pruning_keeps_memory_bounded_in_long_headless_chain(): void {
		$payload = str_repeat( 'A', 262144 ); // 256 KiB.
		$steps   = array(
			array(
				'id'      => 's0',
				'ability' => 'baton-test/echo',
				'input'   => array( 'blob' => $payload ),
			),
		);
		for ( $i = 1; $i < 25; ++$i ) {
			$steps[] = array(
				'id'                  => 's' . $i,
				'ability'             => 'baton-test/echo',
				'input'               => array( 'step' => $i ),
				'use_previous_output' => true,
			);
		}

		$definition = array( 'steps' => $steps );

		gc_collect_cycles();
		$before = memory_get_usage();
		$report = Baton_Workflow_Runner::run(
			$definition,
			0,
			array(),
			array( 'include_step_payloads' => false )
		);
		$after  = memory_get_usage();

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$output = Baton_Workflow_Runner::extract_workflow_output( $report, $definition );
		$this->assertSame( 24, $output['step'] );
		$this->assertSame( 262144, strlen( (string) $output['blob'] ) );
		// 25 steps * 256 KiB = 6.25 MiB if retained; with pruning, retained delta is ~< 2 MiB.
		$this->assertLessThan( 3 * 1024 * 1024, $after - $before );
	}

	public function test_loop_hoisted_coercion_handles_static_and_loop_fields_and_nested_workflow_loop(): void {
		// Static field `tag` (int 99 -> string "99") + loop item (ints -> strings).
		$definition = array(
			'steps' => array(
				array(
					'id'    => 'loop_coerce',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'static',
						'static' => array( 10, 20, 30 ),
					),
					'steps' => array(
						array(
							'id'             => 'inner_append',
							'ability'        => 'baton-test/append-tag',
							'input'          => array( 'tag' => 99 ),
							'input_mappings' => array(
								array(
									'source' => 'loop',
									'path'   => 'item',
									'target' => 'text',
								),
							),
						),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertSame(
			array(
				'results'         => array(
					array( 'text' => '10 [99]' ),
					array( 'text' => '20 [99]' ),
					array( 'text' => '30 [99]' ),
				),
				'input_count'     => 3,
				'iteration_count' => 3,
				'results_count'   => 3,
			),
			$report['steps'][0]['output']
		);

		// Looped nested workflow exercises per-run nested definition + graph cache.
		$inner_id = $this->create_nested_workflow(
			array(
				'steps' => array(
					array(
						'id'      => 'mul',
						'ability' => 'baton-test/multiply',
						'input'   => array( 'factor' => 5 ),
					),
				),
			)
		);

		$outer = array(
			'steps' => array(
				array(
					'id'    => 'call_nested',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'static',
						'static' => array( 2, 4, 6 ),
					),
					'steps' => array(
						array(
							'id'             => 'invoke_inner',
							'ability'        => 'baton/workflow-' . $inner_id,
							'input'          => array(),
							'input_mappings' => array(
								array(
									'source' => 'loop',
									'path'   => 'item',
									'target' => 'number',
								),
							),
						),
					),
				),
			),
		);

		$outer_report = Baton_Workflow_Runner::run( $outer );
		$this->assertTrue( $outer_report['success'], (string) ( $outer_report['error'] ?? '' ) );
		$this->assertSame(
			array(
				'results'         => array(
					array( 'result' => 10 ),
					array( 'result' => 20 ),
					array( 'result' => 30 ),
				),
				'input_count'     => 3,
				'iteration_count' => 3,
				'results_count'   => 3,
			),
			$outer_report['steps'][0]['output']
		);

		wp_delete_post( $inner_id, true );
	}

	// ──────────────────────────────────────────────────────────────
	// Actionable error messages (#21)
	// ──────────────────────────────────────────────────────────────

	public function test_step_failure_error_includes_step_position_ability_and_mapping_warnings(): void {
		$definition = array(
			'steps' => array(
				array(
					'id'      => 's_first',
					'ability' => 'baton-test/echo',
					'input'   => array( 'ok' => true ),
				),
				array(
					'id'             => 's_second',
					'ability'        => 'baton-test/fail',
					'input'          => array(),
					'input_mappings' => array(
						array(
							'source' => 'previous',
							'path'   => 'missing.field',
							'target' => 'target_key',
						),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertFalse( $report['success'] );
		$this->assertSame( array( 'success', 'steps', 'run_id', 'error' ), array_keys( $report ) );
		$error = (string) $report['error'];
		$this->assertStringContainsString( 'Step 2 of 2', $error );
		$this->assertStringContainsString( 'baton-test/fail', $error );
		$this->assertStringContainsString( 'Ability intentionally failed.', $error );
		$this->assertStringContainsString( 'Input warnings:', $error );
		$this->assertStringContainsString( 'missing.field', $error );
	}

	public function test_loop_container_failure_records_unconditional_scalar_context_without_step_payloads(): void {
		$definition = array(
			'steps' => array(
				array(
					'id'      => 's_prep',
					'ability' => 'baton-test/echo',
					'input'   => array( 'items' => array( 'first', '', 'third' ) ),
				),
				array(
					'id'    => 'l_batch',
					'type'  => 'loop',
					'label' => 'Process batch',
					'loop'  => array(
						'source' => 's_prep',
						'path'   => 'items',
					),
					'steps' => array(
						array(
							'id'             => 's_log',
							'ability'        => 'baton/log',
							'input'          => array(),
							'input_mappings' => array(
								array(
									'source' => 'loop',
									'path'   => 'item',
									'target' => 'message',
								),
							),
						),
					),
				),
			),
		);

		$report = Baton_Workflow_Runner::run(
			$definition,
			0,
			array(),
			array( 'include_step_payloads' => false )
		);

		$this->assertFalse( $report['success'] );
		$this->assertArrayNotHasKey( 'input', $report['steps'][1] );
		$this->assertArrayNotHasKey( 'output', $report['steps'][1] );
		$loop_meta = $report['steps'][1]['loop'] ?? array();
		$this->assertArrayNotHasKey( 'iterations', $loop_meta );
		$this->assertSame( 3, $loop_meta['input_count'] ?? null );
		$this->assertSame( 2, $loop_meta['failed_iteration'] ?? null );
		$this->assertSame( 's_log', $loop_meta['failed_step_id'] ?? null );
		$this->assertSame( 'baton/log', $loop_meta['failed_ability'] ?? null );

		$error = (string) $report['error'];
		$this->assertStringContainsString( 'Step 2 of 2', $error );
		$this->assertStringContainsString( 'Loop "Process batch"', $error );
		$this->assertStringContainsString( 'iteration 2 of 3', $error );
		$this->assertStringContainsString( 'inner step baton/log', $error );
		$this->assertStringContainsString( 'Logging requires a non-empty message.', $error );
	}

}
