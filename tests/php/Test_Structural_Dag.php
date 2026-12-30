<?php
/**
 * Tests for Structural DAG execution, persistence, multi-sink return shape,
 * cycle rejection, multi-root warnings, and REST round-trips.
 *
 * @package Baton
 */

declare( strict_types=1 );

/**
 * Structural DAG integration & unit tests.
 */
class Test_Structural_Dag extends WP_UnitTestCase {

	use Baton_Test_Workflow_Helper_Trait;

	public function set_up(): void {
		parent::set_up();

		wp_set_current_user( self::factory()->user->create( array( 'role' => 'administrator' ) ) );

		$this->ensure_test_abilities_registered();
	}

	public function tear_down(): void {
		$this->set_rest_cookie_auth( null );
		parent::tear_down();
	}

	// ──────────────────────────────────────────────────────────────
	// Backward compatibility & edge sanitization
	// ──────────────────────────────────────────────────────────────

	public function test_linear_workflow_without_edges_remains_backward_compatible(): void {
		$definition = array(
			'initial_input' => array( 'seed' => 'hello' ),
			'steps'         => array(
				array(
					'ability'        => 'baton-test/echo',
					'input'          => array(),
					'input_mappings' => array(
						array(
							'source' => 'initial',
							'path'   => 'seed',
							'target' => 'value',
						),
					),
				),
				array(
					'ability'        => 'baton-test/uppercase',
					'input'          => array(),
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

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertCount( 2, $report['steps'] );
		$this->assertSame( 'step-0', $report['steps'][0]['step_id'] );
		$this->assertSame( 'step-1', $report['steps'][1]['step_id'] );
		$this->assertSame( 'HELLO', $report['steps'][1]['output'] );
		$this->assertSame( 'HELLO', Baton_Workflow_Runner::extract_workflow_output( $report, $definition ) );
		$this->assertSame( array(), Baton_Workflow_Graph::get_save_warnings( $definition ) );
	}

	public function test_sanitize_definition_persists_valid_edges_and_step_id_mapping_sources(): void {
		$raw = array(
			'initial_input' => array(),
			'steps'         => array(
				array(
					'id'      => 'root_step',
					'ability' => 'baton-test/echo',
					'input'   => array( 'a' => 1 ),
				),
				array(
					'id'             => 'child_step',
					'ability'        => 'baton-test/echo',
					'input'          => array(),
					'input_mappings' => array(
						array(
							'source' => 'root_step',
							'path'   => 'a',
							'target' => 'from_root',
						),
						array(
							'source' => 'nonexistent_step',
							'path'   => 'b',
							'target' => 'fallback',
						),
					),
				),
			),
			'edges'         => array(
				array( 'source' => 'input', 'target' => 'root_step' ),
				array( 'source' => 'root_step', 'target' => 'child_step' ),
				// Duplicate edge — should collapse.
				array( 'source' => 'root_step', 'target' => 'child_step' ),
				// Self-loop — should drop.
				array( 'source' => 'root_step', 'target' => 'root_step' ),
				// Edge targeting 'input' — should drop.
				array( 'source' => 'child_step', 'target' => 'input' ),
				// Edge referencing unknown step — should drop.
				array( 'source' => 'ghost', 'target' => 'child_step' ),
			),
		);

		$clean = Baton_Workflow_CPT::sanitize_definition( $raw );

		$this->assertArrayHasKey( 'edges', $clean );
		$this->assertSame(
			array(
				array( 'source' => 'input', 'target' => 'root_step' ),
				array( 'source' => 'root_step', 'target' => 'child_step' ),
			),
			$clean['edges']
		);
		$this->assertSame( 'root_step', $clean['steps'][1]['input_mappings'][0]['source'] );
		$this->assertSame( 'previous', $clean['steps'][1]['input_mappings'][1]['source'] );
	}

	public function test_sanitize_definition_preserves_explicit_empty_edges(): void {
		$raw = array(
			'steps' => array(
				array(
					'id'      => 'solo',
					'ability' => 'baton-test/echo',
					'input'   => array( 'x' => 1 ),
				),
			),
			'edges' => array(),
		);

		$clean = Baton_Workflow_CPT::sanitize_definition( $raw );

		$this->assertArrayHasKey( 'edges', $clean );
		$this->assertSame( array(), $clean['edges'] );
	}

	// ──────────────────────────────────────────────────────────────
	// Topological execution, fan-out, fan-in & collision determinism
	// ──────────────────────────────────────────────────────────────

	public function test_reordered_edges_execute_in_topological_order_with_step_ids(): void {
		// Definition order is [second, first], but edges wire input -> first -> second.
		$definition = array(
			'initial_input' => array( 'n' => 7 ),
			'steps'         => array(
				array(
					'id'             => 'second',
					'ability'        => 'baton-test/multiply',
					'input'          => array( 'factor' => 10 ),
					'input_mappings' => array(
						array(
							'source' => 'first',
							'path'   => 'result',
							'target' => 'number',
						),
					),
				),
				array(
					'id'             => 'first',
					'ability'        => 'baton-test/multiply',
					'input'          => array( 'factor' => 2 ),
					'input_mappings' => array(
						array(
							'source' => 'initial',
							'path'   => 'n',
							'target' => 'number',
						),
					),
				),
			),
			'edges'         => array(
				array( 'source' => 'input', 'target' => 'first' ),
				array( 'source' => 'first', 'target' => 'second' ),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertCount( 2, $report['steps'] );

		// Execution order: first (index 1) then second (index 0).
		$this->assertSame( 'first', $report['steps'][0]['step_id'] );
		$this->assertSame( 1, $report['steps'][0]['index'] );
		$this->assertSame( 14, $report['steps'][0]['output']['result'] );

		$this->assertSame( 'second', $report['steps'][1]['step_id'] );
		$this->assertSame( 0, $report['steps'][1]['index'] );
		$this->assertSame( 140, $report['steps'][1]['output']['result'] );

		// Single sink ('second') returns its output directly.
		$this->assertSame(
			array( 'result' => 140 ),
			Baton_Workflow_Runner::extract_workflow_output( $report, $definition )
		);
	}

	public function test_wave_ordered_topological_sort_runs_sibling_branches_before_deeper_descendants(): void {
		// Step 1 -> Step 2 & Step 5; Step 2 -> Step 3 & Step 4.
		// Even though Steps 3 & 4 have smaller definition indices than Step 5,
		// wave-ordered Kahn's runs Wave 0 [s1], Wave 1 [s2, s5], Wave 2 [s3, s4].
		$definition = array(
			'steps' => array(
				array( 'id' => 's1', 'ability' => 'baton-test/echo', 'input' => array( 'n' => 1 ) ),
				array( 'id' => 's2', 'ability' => 'baton-test/echo', 'input' => array( 'n' => 2 ) ),
				array( 'id' => 's3', 'ability' => 'baton-test/echo', 'input' => array( 'n' => 3 ) ),
				array( 'id' => 's4', 'ability' => 'baton-test/echo', 'input' => array( 'n' => 4 ) ),
				array( 'id' => 's5', 'ability' => 'baton-test/echo', 'input' => array( 'n' => 5 ) ),
			),
			'edges' => array(
				array( 'source' => 'input', 'target' => 's1' ),
				array( 'source' => 's1', 'target' => 's2' ),
				array( 'source' => 's1', 'target' => 's5' ),
				array( 'source' => 's2', 'target' => 's3' ),
				array( 'source' => 's2', 'target' => 's4' ),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertSame(
			array( 's1', 's2', 's5', 's3', 's4' ),
			array_column( $report['steps'], 'step_id' )
		);
	}

	public function test_fan_out_and_diamond_fan_in_runs_join_once_with_multi_parent_mappings(): void {
		// input -> root -> left, root -> right, left -> join, right -> join.
		$definition = array(
			'initial_input' => array( 'base' => 3 ),
			'steps'         => array(
				array(
					'id'             => 'root',
					'ability'        => 'baton-test/multiply',
					'input'          => array( 'factor' => 2 ),
					'input_mappings' => array(
						array(
							'source' => 'initial',
							'path'   => 'base',
							'target' => 'number',
						),
					),
				),
				array(
					'id'             => 'left',
					'ability'        => 'baton-test/multiply',
					'input'          => array( 'factor' => 5 ),
					'input_mappings' => array(
						array(
							'source' => 'root',
							'path'   => 'result',
							'target' => 'number',
						),
					),
				),
				array(
					'id'             => 'right',
					'ability'        => 'baton-test/append-tag',
					'input'          => array( 'tag' => 'ok' ),
					'input_mappings' => array(
						array(
							'source' => 'root',
							'path'   => 'result',
							'target' => 'text',
						),
					),
				),
				array(
					'id'             => 'join',
					'ability'        => 'baton-test/echo',
					'input'          => array( 'static' => true ),
					'input_mappings' => array(
						array(
							'source' => 'left',
							'path'   => 'result',
							'target' => 'from_left',
						),
						array(
							'source' => 'right',
							'path'   => 'text',
							'target' => 'from_right',
						),
					),
				),
			),
			'edges'         => array(
				array( 'source' => 'input', 'target' => 'root' ),
				array( 'source' => 'root', 'target' => 'left' ),
				array( 'source' => 'root', 'target' => 'right' ),
				array( 'source' => 'left', 'target' => 'join' ),
				array( 'source' => 'right', 'target' => 'join' ),
			),
		);

		$executed_ids = array();
		$hook         = static function ( $workflow_id, $step_index, $input, $step ) use ( &$executed_ids ): void {
			$executed_ids[] = $step['id'] ?? '';
		};
		add_action( 'baton_before_step', $hook, 10, 4 );

		$report = Baton_Workflow_Runner::run( $definition );

		remove_action( 'baton_before_step', $hook, 10 );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertSame( array( 'root', 'left', 'right', 'join' ), $executed_ids );
		$this->assertCount( 4, $report['steps'] );

		$join_step = $report['steps'][3];
		$this->assertSame( 'join', $join_step['step_id'] );
		$this->assertSame( 30, $join_step['output']['from_left'] );
		$this->assertSame( '6 [ok]', $join_step['output']['from_right'] );
		$this->assertTrue( $join_step['output']['static'] );
	}

	public function test_fan_in_target_collision_applies_deterministically_by_parent_topological_order(): void {
		// Both branch_a (topological pos 0) and branch_b (topological pos 1) map into `shared`.
		// Even when branch_b's mapping row is listed BEFORE branch_a's row on the join step,
		// deterministic topological parent ordering applies branch_a first, then branch_b (branch_b wins).
		$definition = array(
			'steps' => array(
				array(
					'id'      => 'branch_a',
					'ability' => 'baton-test/echo',
					'input'   => array( 'val' => 'from-a', 'only_a' => 1 ),
				),
				array(
					'id'      => 'branch_b',
					'ability' => 'baton-test/echo',
					'input'   => array( 'val' => 'from-b', 'only_b' => 2 ),
				),
				array(
					'id'             => 'join',
					'ability'        => 'baton-test/echo',
					'input'          => array(),
					'input_mappings' => array(
						array(
							'source' => 'branch_b',
							'path'   => 'val',
							'target' => 'shared',
						),
						array(
							'source' => 'branch_a',
							'path'   => 'val',
							'target' => 'shared',
						),
						array(
							'source' => 'branch_a',
							'path'   => 'only_a',
							'target' => 'a',
						),
						array(
							'source' => 'branch_b',
							'path'   => 'only_b',
							'target' => 'b',
						),
					),
				),
			),
			'edges' => array(
				array( 'source' => 'input', 'target' => 'branch_a' ),
				array( 'source' => 'input', 'target' => 'branch_b' ),
				array( 'source' => 'branch_a', 'target' => 'join' ),
				array( 'source' => 'branch_b', 'target' => 'join' ),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$join_out = $report['steps'][2]['output'];
		$this->assertSame( 'from-b', $join_out['shared'] );
		$this->assertSame( 1, $join_out['a'] );
		$this->assertSame( 2, $join_out['b'] );
	}

	public function test_fan_in_fails_fast_when_upstream_branch_errors(): void {
		$definition = array(
			'steps' => array(
				array(
					'id'      => 'root',
					'ability' => 'baton-test/echo',
					'input'   => array( 'ok' => true ),
				),
				array(
					'id'      => 'failing_branch',
					'ability' => 'baton-test/fail',
					'input'   => array(),
				),
				array(
					'id'      => 'other_branch',
					'ability' => 'baton-test/echo',
					'input'   => array( 'ok' => true ),
				),
				array(
					'id'      => 'join',
					'ability' => 'baton-test/echo',
					'input'   => array( 'should_not' => 'run' ),
				),
			),
			'edges' => array(
				array( 'source' => 'input', 'target' => 'root' ),
				array( 'source' => 'root', 'target' => 'failing_branch' ),
				array( 'source' => 'root', 'target' => 'other_branch' ),
				array( 'source' => 'failing_branch', 'target' => 'join' ),
				array( 'source' => 'other_branch', 'target' => 'join' ),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertFalse( $report['success'] );
		$this->assertCount( 2, $report['steps'] );
		$this->assertSame( 'root', $report['steps'][0]['step_id'] );
		$this->assertSame( 'failing_branch', $report['steps'][1]['step_id'] );
	}

	// ──────────────────────────────────────────────────────────────
	// Multi-root & disconnected execution + warnings
	// ──────────────────────────────────────────────────────────────

	public function test_multi_root_and_disconnected_nodes_execute_at_start_and_warn_on_save(): void {
		$definition = array(
			'initial_input' => array( 'seed' => 'from-input' ),
			'steps'         => array(
				array(
					'id'             => 'root_wired',
					'ability'        => 'baton-test/echo',
					'input'          => array(),
					'input_mappings' => array(
						array(
							'source' => 'initial',
							'path'   => 'seed',
							'target' => 'got',
						),
					),
				),
				array(
					'id'      => 'root_disconnected',
					'ability' => 'baton-test/echo',
					'input'   => array( 'solo' => 'yes' ),
				),
			),
			'edges'         => array(
				array( 'source' => 'input', 'target' => 'root_wired' ),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertCount( 2, $report['steps'] );
		$this->assertSame( 'root_wired', $report['steps'][0]['step_id'] );
		$this->assertSame( 'from-input', $report['steps'][0]['output']['got'] );
		$this->assertSame( 'root_disconnected', $report['steps'][1]['step_id'] );
		$this->assertSame( 'yes', $report['steps'][1]['output']['solo'] );

		$warnings = Baton_Workflow_Graph::get_save_warnings( $definition );
		$this->assertNotEmpty( $warnings );
		$this->assertStringContainsString( 'disconnected', strtolower( $warnings[0] ) );
	}

	// ──────────────────────────────────────────────────────────────
	// Single-sink vs. multi-sink output & schema
	// ──────────────────────────────────────────────────────────────

	public function test_multi_sink_workflow_returns_step_id_map_and_object_output_schema(): void {
		$this->expect_save_time_ability_notices();

		$definition = array(
			'steps' => array(
				array(
					'id'      => 'root',
					'ability' => 'baton-test/multiply',
					'input'   => array( 'number' => 4, 'factor' => 2 ),
				),
				array(
					'id'             => 'sink_math',
					'ability'        => 'baton-test/multiply',
					'input'          => array( 'factor' => 3 ),
					'input_mappings' => array(
						array(
							'source' => 'root',
							'path'   => 'result',
							'target' => 'number',
						),
					),
				),
				array(
					'id'             => 'sink_tag',
					'ability'        => 'baton-test/append-tag',
					'input'          => array( 'tag' => 'done' ),
					'input_mappings' => array(
						array(
							'source' => 'root',
							'path'   => 'result',
							'target' => 'text',
						),
					),
				),
			),
			'edges' => array(
				array( 'source' => 'input', 'target' => 'root' ),
				array( 'source' => 'root', 'target' => 'sink_math' ),
				array( 'source' => 'root', 'target' => 'sink_tag' ),
			),
		);

		$post_id = self::factory()->post->create(
			array(
				'post_type'   => Baton_Workflow_CPT::POST_TYPE,
				'post_title'  => 'Multi-Sink Workflow',
				'post_status' => 'publish',
			)
		);
		Baton_Workflow_CPT::save_definition( $post_id, $definition );

		// execute_workflow_ability returns map keyed by sink step_id.
		$output = Baton_Workflow_Abilities::execute_workflow_ability( $post_id );
		$this->assertSame(
			array(
				'sink_math' => array( 'result' => 24 ),
				'sink_tag'  => array( 'text' => '8 [done]' ),
			),
			$output
		);

		// get_output_schema returns an object schema with per-sink properties.
		$schema = Baton_Workflow_Abilities::get_output_schema( $post_id );
		$this->assertSame( 'object', $schema['type'] );
		$this->assertArrayHasKey( 'properties', $schema );
		$this->assertSame( array( 'sink_math', 'sink_tag' ), array_keys( $schema['properties'] ) );
		$this->assertSame(
			wp_get_ability( 'baton-test/multiply' )->get_output_schema(),
			$schema['properties']['sink_math']
		);
		$this->assertSame(
			wp_get_ability( 'baton-test/append-tag' )->get_output_schema(),
			$schema['properties']['sink_tag']
		);

		// Register the newly saved inner workflow ability (WP 6.9 gate).
		$this->setExpectedIncorrectUsage( 'WP_Abilities_Registry::register' );
		do_action( 'wp_abilities_api_init' );

		// Nested workflow calling this multi-sink workflow receives the same map.
		$outer_def = array(
			'steps' => array(
				array(
					'id'      => 'call_inner',
					'ability' => Baton_Workflow_Abilities::get_ability_name( $post_id ),
					'input'   => array(),
				),
				array(
					'id'             => 'read_sink',
					'ability'        => 'baton-test/echo',
					'input'          => array(),
					'input_mappings' => array(
						array(
							'source' => 'call_inner',
							'path'   => 'sink_math.result',
							'target' => 'math_val',
						),
						array(
							'source' => 'call_inner',
							'path'   => 'sink_tag.text',
							'target' => 'tag_val',
						),
					),
				),
			),
			'edges' => array(
				array( 'source' => 'input', 'target' => 'call_inner' ),
				array( 'source' => 'call_inner', 'target' => 'read_sink' ),
			),
		);

		$outer_report = Baton_Workflow_Runner::run( $outer_def );
		$this->assertTrue( $outer_report['success'], (string) ( $outer_report['error'] ?? '' ) );
		$this->assertSame( 24, $outer_report['steps'][1]['output']['math_val'] );
		$this->assertSame( '8 [done]', $outer_report['steps'][1]['output']['tag_val'] );

		wp_delete_post( $post_id, true );
	}

	public function test_single_sink_reordered_dag_infers_output_schema_from_true_sink(): void {
		$this->expect_save_time_ability_notices();

		// Step 0 is the true sink (uppercase -> string), while step 1 is the root (echo -> object).
		$definition = array(
			'steps' => array(
				array(
					'id'      => 'sink_upper',
					'ability' => 'baton-test/uppercase',
					'input'   => array(),
				),
				array(
					'id'      => 'root_echo',
					'ability' => 'baton-test/echo',
					'input'   => array( 'val' => 'hi' ),
				),
			),
			'edges' => array(
				array( 'source' => 'input', 'target' => 'root_echo' ),
				array( 'source' => 'root_echo', 'target' => 'sink_upper' ),
			),
		);

		$post_id = self::factory()->post->create(
			array(
				'post_type'   => Baton_Workflow_CPT::POST_TYPE,
				'post_title'  => 'Reordered Single Sink Schema',
				'post_status' => 'publish',
			)
		);
		Baton_Workflow_CPT::save_definition( $post_id, $definition );

		$schema = Baton_Workflow_Abilities::get_output_schema( $post_id );
		$this->assertSame( array( 'type' => 'string' ), $schema );

		wp_delete_post( $post_id, true );
	}

	// ──────────────────────────────────────────────────────────────
	// Cycle rejection
	// ──────────────────────────────────────────────────────────────

	public function test_runner_rejects_direct_graph_cycle_without_running_any_steps(): void {
		$definition = array(
			'steps' => array(
				array(
					'id'      => 'a',
					'ability' => 'baton-test/echo',
					'input'   => array(),
				),
				array(
					'id'      => 'b',
					'ability' => 'baton-test/echo',
					'input'   => array(),
				),
			),
			'edges' => array(
				array( 'source' => 'a', 'target' => 'b' ),
				array( 'source' => 'b', 'target' => 'a' ),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertFalse( $report['success'] );
		$this->assertSame( array(), $report['steps'] );
		$this->assertStringContainsString( 'cycle', strtolower( (string) ( $report['error'] ?? '' ) ) );
	}

	public function test_runner_rejects_partial_graph_cycle_before_running_acyclic_prefix(): void {
		$definition = array(
			'steps' => array(
				array(
					'id'      => 'start',
					'ability' => 'baton-test/echo',
					'input'   => array( 'ran' => true ),
				),
				array(
					'id'      => 'loop_a',
					'ability' => 'baton-test/echo',
					'input'   => array(),
				),
				array(
					'id'      => 'loop_b',
					'ability' => 'baton-test/echo',
					'input'   => array(),
				),
			),
			'edges' => array(
				array( 'source' => 'input', 'target' => 'start' ),
				array( 'source' => 'start', 'target' => 'loop_a' ),
				array( 'source' => 'loop_a', 'target' => 'loop_b' ),
				array( 'source' => 'loop_b', 'target' => 'loop_a' ),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition );

		$this->assertFalse( $report['success'] );
		$this->assertSame( array(), $report['steps'] );
		$this->assertStringContainsString( 'cycle', strtolower( (string) ( $report['error'] ?? '' ) ) );
	}

	// ──────────────────────────────────────────────────────────────
	// Loops & context injection inside a DAG
	// ──────────────────────────────────────────────────────────────

	public function test_loop_step_and_context_injection_inside_fan_out_fan_in_dag(): void {
		// input -> orders -> process_each (Loop Container) -> summary
		// input -> orders -> ctx_branch                     -> summary
		$definition = array(
			'steps' => array(
				array(
					'id'      => 'orders',
					'ability' => 'baton-test/orders-producer',
					'input'   => array(),
				),
				array(
					'id'    => 'process_each',
					'type'  => 'loop',
					'loop'  => array(
						'source' => 'orders',
						'path'   => 'orders.*.id',
					),
					'steps' => array(
						array(
							'id'             => 'process_item',
							'ability'        => 'baton-test/process-order',
							'input'          => array( 'action' => 'ship' ),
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
					'id'      => 'ctx_branch',
					'ability' => 'baton-test/context-receiver',
					'input'   => array( 'marker' => 'dag-ctx' ),
				),
				array(
					'id'             => 'summary',
					'ability'        => 'baton-test/echo',
					'input'          => array(),
					'input_mappings' => array(
						array(
							'source' => 'process_each',
							'path'   => 'results.*.processed_id',
							'target' => 'processed_ids',
						),
						array(
							'source' => 'ctx_branch',
							'path'   => 'step_id',
							'target' => 'ctx_step_id',
						),
					),
				),
			),
			'edges' => array(
				array( 'source' => 'input', 'target' => 'orders' ),
				array( 'source' => 'orders', 'target' => 'process_each' ),
				array( 'source' => 'orders', 'target' => 'ctx_branch' ),
				array( 'source' => 'process_each', 'target' => 'summary' ),
				array( 'source' => 'ctx_branch', 'target' => 'summary' ),
			),
		);

		$report = Baton_Workflow_Runner::run( $definition, 99 );

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertCount( 4, $report['steps'] );
		$this->assertSame( 'loop', $report['steps'][1]['type'] );
		$this->assertSame( 3, $report['steps'][1]['loop']['iteration_count'] );
		$this->assertSame( 3, $report['steps'][1]['loop']['results_count'] );
		$this->assertCount( 3, $report['steps'][1]['loop']['iterations'] );
		$this->assertSame( 99, $report['steps'][2]['output']['workflow_id'] );
		$this->assertSame( 'ctx_branch', $report['steps'][2]['output']['step_id'] );
		$this->assertSame( $report['run_id'], $report['steps'][2]['output']['run_id'] );

		$summary_out = $report['steps'][3]['output'];
		$this->assertSame( array( 101, 202, 303 ), $summary_out['processed_ids'] );
		$this->assertSame( 'ctx_branch', $summary_out['ctx_step_id'] );
	}

	// ──────────────────────────────────────────────────────────────
	// REST save & run round-trip with persisted edges
	// ──────────────────────────────────────────────────────────────

	public function test_rest_save_and_run_round_trip_with_persisted_edges_and_warnings(): void {
		$this->expect_save_time_ability_notices();

		$this->set_rest_cookie_auth( true );

		$dag_def = array(
			'initial_input' => array( 'seed' => 5 ),
			'steps'         => array(
				array(
					'id'             => 'root_a',
					'ability'        => 'baton-test/multiply',
					'input'          => array( 'factor' => 2 ),
					'input_mappings' => array(
						array(
							'source' => 'initial',
							'path'   => 'seed',
							'target' => 'number',
						),
					),
				),
				array(
					'id'             => 'root_b',
					'ability'        => 'baton-test/multiply',
					'input'          => array( 'factor' => 4 ),
					'input_mappings' => array(
						array(
							'source' => 'initial',
							'path'   => 'seed',
							'target' => 'number',
						),
					),
				),
				array(
					'id'             => 'merge',
					'ability'        => 'baton-test/echo',
					'input'          => array(),
					'input_mappings' => array(
						array(
							'source' => 'root_a',
							'path'   => 'result',
							'target' => 'a',
						),
						array(
							'source' => 'root_b',
							'path'   => 'result',
							'target' => 'b',
						),
					),
				),
			),
			'edges'         => array(
				array( 'source' => 'input', 'target' => 'root_a' ),
				array( 'source' => 'input', 'target' => 'root_b' ),
				array( 'source' => 'root_a', 'target' => 'merge' ),
				array( 'source' => 'root_b', 'target' => 'merge' ),
			),
		);

		$save_req = new WP_REST_Request( 'POST', '/baton/v1/workflows' );
		$save_req->set_header( 'X-WP-Nonce', wp_create_nonce( 'wp_rest' ) );
		$save_req->set_param( 'workflow_title', 'REST DAG Workflow' );
		$save_req->set_param( 'workflow_excerpt', 'Multi-root fan-in over REST' );
		$save_req->set_param( 'workflow_definition', $dag_def );

		$save_res = rest_do_request( $save_req );
		$this->assertSame( 200, $save_res->get_status() );
		$save_data = $save_res->get_data();
		$post_id   = (int) $save_data['post_id'];

		// Save response surfaces non-blocking multi-root warning.
		$this->assertArrayHasKey( 'warnings', $save_data );
		$this->assertNotEmpty( $save_data['warnings'] );
		$this->assertStringContainsString( 'root', strtolower( (string) $save_data['warnings'][0] ) );

		// Persisted meta keeps exact sanitized edges and step-ID mapping sources.
		$stored = Baton_Workflow_CPT::get_definition( $post_id );
		$this->assertSame( $dag_def['edges'], $stored['edges'] );
		$this->assertSame( 'root_a', $stored['steps'][2]['input_mappings'][0]['source'] );
		$this->assertSame( 'root_b', $stored['steps'][2]['input_mappings'][1]['source'] );

		// Run saved DAG via REST.
		$run_req = new WP_REST_Request( 'POST', '/baton/v1/workflows/' . $post_id . '/run' );
		$run_req->set_header( 'X-WP-Nonce', wp_create_nonce( 'wp_rest' ) );

		$run_res = rest_do_request( $run_req );
		$this->assertSame( 200, $run_res->get_status() );
		$report = $run_res->get_data();

		$this->assertTrue( $report['success'], (string) ( $report['error'] ?? '' ) );
		$this->assertCount( 3, $report['steps'] );
		$this->assertSame( 'merge', $report['steps'][2]['step_id'] );
		$this->assertSame( 10, $report['steps'][2]['output']['a'] );
		$this->assertSame( 20, $report['steps'][2]['output']['b'] );

		wp_delete_post( $post_id, true );
	}

	public function test_sanitize_edges_fast_path_and_fallback_behavior(): void {
		$valid_ids = array( 's-1', 's-2', 's-3' );
		$raw_edges = array(
			array( 'source' => 'input', 'target' => 's-1' ),
			array( 'source' => 's-1', 'target' => 's-2' ),
			array( 'source' => 'S-2', 'target' => 'S-3' ), // Mixed case -> fallback sanitize_node_id().
			array( 'source' => 's-1', 'target' => 's-2' ), // Duplicate -> dropped.
			array( 'source' => 's-2', 'target' => 's-2' ), // Self-loop -> dropped.
			array( 'source' => 's-1', 'target' => 'input' ), // Target input -> dropped.
			array( 'source' => 'unknown', 'target' => 's-1' ), // Unknown source -> dropped.
		);

		$clean = Baton_Workflow_Graph::sanitize_edges( $raw_edges, $valid_ids );

		$this->assertSame(
			array(
				array( 'source' => 'input', 'target' => 's-1' ),
				array( 'source' => 's-1', 'target' => 's-2' ),
				array( 'source' => 's-2', 'target' => 's-3' ),
			),
			$clean
		);
		$this->assertSame( array(), Baton_Workflow_Graph::sanitize_edges( array(), $valid_ids ) );
	}
}
