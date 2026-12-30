<?php
/**
 * @package Baton
 */

declare( strict_types=1 );

/**
 * Tests for Baton_Workflow_Abilities.
 */
class Test_Workflow_Abilities extends WP_UnitTestCase {

	use Baton_Test_Workflow_Helper_Trait;

	public function set_up(): void {
		parent::set_up();

		wp_set_current_user( 1 );

		$this->ensure_test_abilities_registered();
	}

	// ──────────────────────────────────────────────────────────────
	// parse_workflow_ability_id()
	// ──────────────────────────────────────────────────────────────

	public function test_parse_workflow_ability_id_valid(): void {
		$this->assertSame( 42, Baton_Workflow_Abilities::parse_workflow_ability_id( 'baton/workflow-42' ) );
	}

	public function test_parse_workflow_ability_id_zero_returns_null(): void {
		$this->assertNull( Baton_Workflow_Abilities::parse_workflow_ability_id( 'baton/workflow-0' ) );
	}

	public function test_parse_workflow_ability_id_non_workflow_ability(): void {
		$this->assertNull( Baton_Workflow_Abilities::parse_workflow_ability_id( 'baton-test/echo' ) );
	}

	public function test_parse_workflow_ability_id_wrong_namespace(): void {
		$this->assertNull( Baton_Workflow_Abilities::parse_workflow_ability_id( 'other/workflow-42' ) );
	}

	public function test_parse_workflow_ability_id_empty_string(): void {
		$this->assertNull( Baton_Workflow_Abilities::parse_workflow_ability_id( '' ) );
	}

	public function test_parse_workflow_ability_id_non_numeric(): void {
		// Non-numeric suffix casts to 0, which returns null.
		$this->assertNull( Baton_Workflow_Abilities::parse_workflow_ability_id( 'baton/workflow-abc' ) );
	}

	// ──────────────────────────────────────────────────────────────
	// get_ability_name()
	// ──────────────────────────────────────────────────────────────

	public function test_get_ability_name(): void {
		$this->assertSame( 'baton/workflow-123', Baton_Workflow_Abilities::get_ability_name( 123 ) );
	}

	// ──────────────────────────────────────────────────────────────
	// get_input_schema()
	// ──────────────────────────────────────────────────────────────

	public function test_get_input_schema_is_object_with_additional_properties(): void {
		$schema = Baton_Workflow_Abilities::get_input_schema();

		$this->assertSame( 'object', $schema['type'] );
		$this->assertTrue( $schema['additionalProperties'] );
	}

	// ──────────────────────────────────────────────────────────────
	// get_output_schema()
	// ──────────────────────────────────────────────────────────────

	public function test_get_output_schema_infers_from_last_step(): void {
		$this->expect_save_time_ability_notices();
		$definition = array(
			'steps' => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array(),
				),
			),
		);

		$post_id = self::factory()->post->create(
			array(
				'post_type'  => Baton_Workflow_CPT::POST_TYPE,
				'post_title' => 'Schema Workflow',
			)
		);
		Baton_Workflow_CPT::save_definition( $post_id, $definition );

		$echo = wp_get_ability( 'baton-test/echo' );
		$this->assertInstanceOf( WP_Ability::class, $echo );

		$this->assertSame(
			$echo->get_output_schema(),
			Baton_Workflow_Abilities::get_output_schema( $post_id )
		);

		wp_delete_post( $post_id, true );
	}

	public function test_get_output_schema_defaults_for_no_steps(): void {
		$this->expect_save_time_ability_notices();
		$post_id = self::factory()->post->create(
			array(
				'post_type'  => Baton_Workflow_CPT::POST_TYPE,
				'post_title' => 'Empty Schema Workflow',
			)
		);
		Baton_Workflow_CPT::save_definition( $post_id, array( 'steps' => array() ) );

		$this->assertSame(
			array(
				'type'                 => 'object',
				'additionalProperties' => true,
			),
			Baton_Workflow_Abilities::get_output_schema( $post_id )
		);

		wp_delete_post( $post_id, true );
	}

	// ──────────────────────────────────────────────────────────────
	// required_capabilities (WP 7.2+)
	// ──────────────────────────────────────────────────────────────

	public function test_registered_workflow_ability_declares_required_capabilities_on_wp_72(): void {
		if ( ! method_exists( 'WP_Ability', 'get_required_capabilities' ) ) {
			$this->markTestSkipped( 'required_capabilities requires WordPress 7.2+.' );
		}

		$this->expect_save_time_ability_notices();
		$definition = array(
			'steps' => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array(),
				),
			),
		);

		$post_id = self::factory()->post->create(
			array(
				'post_type'   => Baton_Workflow_CPT::POST_TYPE,
				'post_title'  => 'Capabilities Workflow',
				'post_status' => 'publish',
			)
		);
		Baton_Workflow_CPT::save_definition( $post_id, $definition );

		// Re-fire the registry init so the published workflow registers
		// (same pattern as Test_External_Execution). Re-registering
		// previously registered abilities emits notices.
		$this->setExpectedIncorrectUsage( 'WP_Abilities_Registry::register' );
		do_action( 'wp_abilities_api_init' );

		$ability = wp_get_ability( Baton_Workflow_Abilities::get_ability_name( $post_id ) );
		$this->assertInstanceOf( WP_Ability::class, $ability );

		$this->assertSame(
			array( 'manage_options' ),
			$ability->get_required_capabilities()
		);

		wp_delete_post( $post_id, true );
	}

	// ──────────────────────────────────────────────────────────────
	// execute_workflow_ability()
	// ──────────────────────────────────────────────────────────────

	public function test_execute_workflow_ability_returns_last_step_output(): void {
		$this->expect_save_time_ability_notices();
		$definition = array(
			'steps' => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array( 'hello' => 'world' ),
				),
			),
		);

		$post_id = self::factory()->post->create(
			array(
				'post_type'  => Baton_Workflow_CPT::POST_TYPE,
				'post_title' => 'Executable Workflow',
			)
		);
		Baton_Workflow_CPT::save_definition( $post_id, $definition );

		$result = Baton_Workflow_Abilities::execute_workflow_ability( $post_id );

		$this->assertIsArray( $result );
		$this->assertSame( 'world', $result['hello'] ?? null );

		wp_delete_post( $post_id, true );
	}

	public function test_execute_workflow_ability_passes_input_as_initial_input(): void {
		$this->expect_save_time_ability_notices();
		$definition = array(
			'initial_input' => array( 'existing' => 'val' ),
			'steps'         => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array(),
				),
			),
		);

		$post_id = self::factory()->post->create(
			array(
				'post_type'  => Baton_Workflow_CPT::POST_TYPE,
				'post_title' => 'Input Override Workflow',
			)
		);
		Baton_Workflow_CPT::save_definition( $post_id, $definition );

		// Pass caller input that overrides initial_input.
		$result = Baton_Workflow_Abilities::execute_workflow_ability(
			$post_id,
			array( 'caller_key' => 'caller_val' )
		);

		$this->assertIsArray( $result );
		$this->assertSame( 'caller_val', $result['caller_key'] ?? null );

		wp_delete_post( $post_id, true );
	}

	public function test_execute_workflow_ability_returns_wp_error_on_failure(): void {
		$this->expect_save_time_ability_notices();
		$this->setExpectedIncorrectUsage( 'WP_Abilities_Registry::get_registered' );
		$definition = array(
			'steps' => array(
				array(
					'ability' => 'baton-test/nonexistent',
					'input'   => array(),
				),
			),
		);

		$post_id = self::factory()->post->create(
			array(
				'post_type'  => Baton_Workflow_CPT::POST_TYPE,
				'post_title' => 'Failing Workflow',
			)
		);
		Baton_Workflow_CPT::save_definition( $post_id, $definition );

		$result = Baton_Workflow_Abilities::execute_workflow_ability( $post_id );

		$this->assertInstanceOf( WP_Error::class, $result );

		wp_delete_post( $post_id, true );
	}

	public function test_execute_workflow_ability_empty_steps_returns_wp_error(): void {
		$this->expect_save_time_ability_notices();
		$post_id = self::factory()->post->create(
			array(
				'post_type'  => Baton_Workflow_CPT::POST_TYPE,
				'post_title' => 'Empty Steps Workflow',
			)
		);
		Baton_Workflow_CPT::save_definition( $post_id, array( 'steps' => array() ) );

		$result = Baton_Workflow_Abilities::execute_workflow_ability( $post_id );

		$this->assertInstanceOf( WP_Error::class, $result );

		wp_delete_post( $post_id, true );
	}

	public function test_execute_workflow_ability_null_input_uses_stored_initial_input(): void {
		$this->expect_save_time_ability_notices();
		$definition = array(
			'initial_input' => array( 'stored' => 'value' ),
			'steps'         => array(
				array(
					'ability' => 'baton-test/echo',
					'input'   => array(),
				),
			),
		);

		$post_id = self::factory()->post->create(
			array(
				'post_type'  => Baton_Workflow_CPT::POST_TYPE,
				'post_title' => 'Null Input Workflow',
			)
		);
		Baton_Workflow_CPT::save_definition( $post_id, $definition );

		$result = Baton_Workflow_Abilities::execute_workflow_ability( $post_id, null );

		$this->assertIsArray( $result );
		$this->assertSame( 'value', $result['stored'] ?? null );

		wp_delete_post( $post_id, true );
	}

	public function test_get_output_schema_wraps_loop_container_sink_in_results_object(): void {
		$this->setExpectedIncorrectUsage( 'wp_register_ability' );

		$post_id = self::factory()->post->create(
			array(
				'post_type'   => Baton_Workflow_CPT::POST_TYPE,
				'post_title'  => 'Looped Sink Workflow',
				'post_status' => 'publish',
			)
		);
		Baton_Workflow_CPT::save_definition(
			$post_id,
			array(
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
								'id'             => 's-process',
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
			)
		);

		$schema = Baton_Workflow_Abilities::get_output_schema( $post_id );

		$this->assertSame( 'object', $schema['type'] ?? null );
		$this->assertSame( 'array', $schema['properties']['results']['type'] ?? null );
		$this->assertSame( 'object', $schema['properties']['results']['items']['type'] ?? null );
		$this->assertArrayHasKey( 'processed_id', $schema['properties']['results']['items']['properties'] ?? array() );
		$this->assertSame( 'integer', $schema['properties']['input_count']['type'] ?? null );
		$this->assertSame( 'integer', $schema['properties']['iteration_count']['type'] ?? null );
		$this->assertSame( 'integer', $schema['properties']['results_count']['type'] ?? null );

		wp_delete_post( $post_id, true );
	}

	public function test_workflow_abilities_hook_runs_after_utility_abilities(): void {
		$utility_priority  = has_action( 'wp_abilities_api_init', array( 'Baton_Utility_Abilities', 'register_abilities' ) );
		$workflow_priority = has_action( 'wp_abilities_api_init', array( 'Baton_Workflow_Abilities', 'register_all_workflows' ) );

		$this->assertIsInt( $utility_priority );
		$this->assertIsInt( $workflow_priority );
		$this->assertGreaterThan( $utility_priority, $workflow_priority );
	}

	// ──────────────────────────────────────────────────────────────
	// Derived input_schema (#24)
	// ──────────────────────────────────────────────────────────────

	public function test_get_input_schema_zero_input_self_contained_workflow_disallows_additional_properties(): void {
		$this->expect_save_time_ability_notices();

		$post_id = $this->create_workflow_fixture(
			'Zero-input self-contained',
			array(),
			'publish',
			array(
				'initial_input' => array(),
				'steps'         => array(
					array(
						'id'      => 's-orders',
						'ability' => 'baton-test/order-producer',
						'input'   => array( 'count' => 5 ),
					),
					array(
						'id'      => 's-log',
						'ability' => 'baton/log',
						'input'   => array( 'message' => '{{previous.message}}' ),
					),
				),
				'edges'         => array(
					array( 'source' => 'input', 'target' => 's-orders' ),
					array( 'source' => 's-orders', 'target' => 's-log' ),
				),
			)
		);

		$schema = Baton_Workflow_Abilities::get_input_schema( $post_id );

		$this->assertSame( 'object', $schema['type'] ?? null );
		$this->assertSame( array(), $schema['properties'] ?? null );
		$this->assertFalse( $schema['additionalProperties'] ?? null );
		$this->assertArrayNotHasKey( 'required', $schema );

		$this->cleanup_created_workflows();
	}

	public function test_get_input_schema_lifts_initial_mappings_nested_paths_and_templates(): void {
		$this->expect_save_time_ability_notices();

		$post_id = $this->create_workflow_fixture(
			'Mapped + templated inputs',
			array(),
			'publish',
			array(
				'initial_input' => array(),
				'steps'         => array(
					array(
						'id'             => 's-consume',
						'ability'        => 'baton-test/order-consumer',
						'input'          => array(),
						'input_mappings' => array(
							array(
								'source' => 'initial',
								'path'   => 'target_order.id',
								'target' => 'order.id',
							),
							array(
								'source' => 'initial',
								'path'   => 'email',
								'target' => 'customer_email',
							),
						),
					),
					array(
						'id'      => 's-log',
						'ability' => 'baton/log',
						'input'   => array(
							'message' => 'Email {{initial.email}} for {{initial.customer_name}} (escaped \{{initial.ignored}})',
						),
					),
				),
			)
		);

		$schema = Baton_Workflow_Abilities::get_input_schema( $post_id );

		$this->assertSame( 'object', $schema['type'] ?? null );
		$this->assertFalse( $schema['additionalProperties'] ?? null );
		$this->assertSame( 'object', $schema['properties']['target_order']['type'] ?? null );
		$this->assertSame( 'integer', $schema['properties']['target_order']['properties']['id']['type'] ?? null );
		$this->assertSame( 'string', $schema['properties']['email']['type'] ?? null );
		$this->assertSame( 'string', $schema['properties']['customer_name']['type'] ?? null );
		$this->assertArrayNotHasKey( 'ignored', $schema['properties'] ?? array() );

		$this->cleanup_created_workflows();
	}

	public function test_get_input_schema_priority_prefers_ability_mapping_over_template_fallback(): void {
		$this->expect_save_time_ability_notices();

		$post_id = $this->create_workflow_fixture(
			'Template + typed mapping',
			array(),
			'publish',
			array(
				'initial_input' => array(),
				'steps'         => array(
					array(
						'id'      => 's-log',
						'ability' => 'baton/log',
						'input'   => array( 'message' => 'Processing #{{initial.order_id}}' ),
					),
					array(
						'id'             => 's-proc',
						'ability'        => 'baton-test/process-order',
						'input'          => array( 'action' => 'ship' ),
						'input_mappings' => array(
							array(
								'source' => 'initial',
								'path'   => 'order_id',
								'target' => 'order_id',
							),
						),
					),
				),
				'edges'         => array(
					array( 'source' => 's-log', 'target' => 's-proc' ),
				),
			)
		);

		$schema = Baton_Workflow_Abilities::get_input_schema( $post_id );

		$this->assertSame( 'integer', $schema['properties']['order_id']['type'] ?? null );

		$this->cleanup_created_workflows();
	}

	public function test_get_input_schema_handles_loop_container_initial_array_and_inner_refs(): void {
		$this->expect_save_time_ability_notices();

		$post_id = $this->create_workflow_fixture(
			'Loop Container Initial Input',
			array(),
			'publish',
			array(
				'initial_input' => array(),
				'steps'         => array(
					array(
						'id'    => 'loop-orders',
						'type'  => 'loop',
						'loop'  => array(
							'source' => 'initial',
							'path'   => 'orders',
						),
						'steps' => array(
							array(
								'id'             => 's-proc',
								'ability'        => 'baton-test/process-order',
								'input'          => array(),
								'input_mappings' => array(
									array(
										'source' => 'loop',
										'path'   => 'item.id',
										'target' => 'order_id',
									),
									array(
										'source' => 'initial',
										'path'   => 'action_mode',
										'target' => 'action',
									),
								),
							),
							array(
								'id'      => 's-log',
								'ability' => 'baton/log',
								'input'   => array( 'message' => 'Note: {{initial.note}}' ),
							),
						),
					),
				),
			)
		);

		$schema = Baton_Workflow_Abilities::get_input_schema( $post_id );

		$this->assertFalse( $schema['additionalProperties'] ?? null );
		$this->assertSame( 'array', $schema['properties']['orders']['type'] ?? null );
		$this->assertSame( 'object', $schema['properties']['orders']['items']['type'] ?? null );
		$this->assertSame( 'integer', $schema['properties']['orders']['items']['properties']['id']['type'] ?? null );
		$this->assertSame( 'string', $schema['properties']['action_mode']['type'] ?? null );
		$this->assertSame( 'string', $schema['properties']['note']['type'] ?? null );

		$this->cleanup_created_workflows();
	}

	public function test_get_input_schema_root_passthrough_saved_defaults_and_nested_workflows(): void {
		$this->expect_save_time_ability_notices();

		// Root step hardcodes `factor`, leaving `number` exposed via root pass-through.
		$child_id = $this->create_workflow_fixture(
			'Child Multiply',
			array(),
			'publish',
			array(
				'initial_input' => array( 'number' => 7 ),
				'steps'         => array(
					array(
						'id'      => 's-mul',
						'ability' => 'baton-test/multiply',
						'input'   => array( 'factor' => 3 ),
					),
				),
			)
		);

		$child_schema = Baton_Workflow_Abilities::get_input_schema( $child_id );
		$this->assertFalse( $child_schema['additionalProperties'] ?? null );
		$this->assertSame( 'integer', $child_schema['properties']['number']['type'] ?? null );
		$this->assertSame( 7, $child_schema['properties']['number']['default'] ?? null );
		$this->assertArrayNotHasKey( 'factor', $child_schema['properties'] ?? array() );

		// Parent workflow nests child workflow via root pass-through.
		$this->expect_save_time_ability_notices();
		$parent_id = $this->create_workflow_fixture(
			'Parent Workflow',
			array(),
			'publish',
			array(
				'initial_input' => array(),
				'steps'         => array(
					array(
						'id'      => 's-nested',
						'ability' => Baton_Workflow_Abilities::get_ability_name( $child_id ),
						'input'   => array(),
					),
				),
			)
		);

		$parent_schema = Baton_Workflow_Abilities::get_input_schema( $parent_id );
		$this->assertFalse( $parent_schema['additionalProperties'] ?? null );
		$this->assertSame( 'integer', $parent_schema['properties']['number']['type'] ?? null );

		// Self-referencing nested workflow terminates safely with cycle guard.
		$this->expect_save_time_ability_notices();
		$cyclic_id = $this->create_workflow_fixture( 'Cyclic Nested', array(), 'publish', array( 'steps' => array() ) );
		Baton_Workflow_CPT::save_definition(
			$cyclic_id,
			array(
				'steps' => array(
					array(
						'id'      => 's-self',
						'ability' => Baton_Workflow_Abilities::get_ability_name( $cyclic_id ),
						'input'   => array(),
					),
				),
			)
		);
		$cyclic_schema = Baton_Workflow_Abilities::get_input_schema( $cyclic_id );
		$this->assertSame( 'object', $cyclic_schema['type'] ?? null );
		$this->assertTrue( $cyclic_schema['additionalProperties'] ?? null );

		$this->cleanup_created_workflows();
	}

	// ──────────────────────────────────────────────────────────────
	// Step-composed annotation derivation (#24)
	// ──────────────────────────────────────────────────────────────

	public function test_get_derived_annotations_composes_readonly_additive_destructive_loop_and_nested(): void {
		$registry = WP_Abilities_Registry::get_instance();
		$this->assertNotNull( $registry );

		$destructive_slug = 'baton-test/temp-destructive-24';
		$open_read_slug   = 'baton-test/temp-open-read-24';

		$registry->register(
			$destructive_slug,
			array(
				'label'               => 'Temp Destructive',
				'description'         => 'Destructive test ability.',
				'category'            => 'baton-test',
				'execute_callback'    => static function () {
					return array();
				},
				'permission_callback' => static function (): bool {
					return true;
				},
				'meta'                => array(
					'annotations' => array(
						'readonly'    => false,
						'destructive' => true,
						'idempotent'  => false,
					),
				),
			)
		);

		$registry->register(
			$open_read_slug,
			array(
				'label'               => 'Temp Open Read',
				'description'         => 'Read-only external fetch.',
				'category'            => 'baton-test',
				'execute_callback'    => static function () {
					return array();
				},
				'permission_callback' => static function (): bool {
					return true;
				},
				'meta'                => array(
					'annotations' => array(
						'readonly'    => true,
						'destructive' => false,
						'idempotent'  => true,
						'open_world'  => true,
					),
				),
			)
		);

		try {
			// 1. All read-only (+ empty no-op Loop Container).
			$this->expect_save_time_ability_notices();
			$ro_id = $this->create_workflow_fixture(
				'Read-only workflow',
				array(),
				'publish',
				array(
					'steps' => array(
						array(
							'id'      => 's-load',
							'ability' => 'baton/load-output',
							'input'   => array( 'label' => 'k' ),
						),
						array(
							'id'    => 's-empty-loop',
							'type'  => 'loop',
							'loop'  => array(
								'source' => 'static',
								'static' => array(),
							),
							'steps' => array(),
						),
					),
				)
			);
			$this->assertSame(
				array(
					'readOnlyHint'    => true,
					'destructiveHint' => false,
					'idempotentHint'  => true,
				),
				Baton_Workflow_Abilities::get_derived_annotations( $ro_id )
			);

			// 2. Read-only + additive write (`baton/log` has destructive=false, readonly=false, idempotent=false).
			$this->expect_save_time_ability_notices();
			$add_id = $this->create_workflow_fixture(
				'Additive workflow',
				array(),
				'publish',
				array(
					'steps' => array(
						array( 'id' => 's1', 'ability' => 'baton/load-output', 'input' => array( 'label' => 'k' ) ),
						array( 'id' => 's2', 'ability' => 'baton/log', 'input' => array( 'message' => 'ok' ) ),
					),
				)
			);
			$this->assertSame(
				array(
					'readOnlyHint'    => false,
					'destructiveHint' => false,
					'idempotentHint'  => false,
				),
				Baton_Workflow_Abilities::get_derived_annotations( $add_id )
			);

			// 3. Destructive step inside a Loop Container flips workflow destructiveHint=true.
			$this->expect_save_time_ability_notices();
			$loop_dest_id = $this->create_workflow_fixture(
				'Destructive loop workflow',
				array(),
				'publish',
				array(
					'steps' => array(
						array(
							'id'    => 'l1',
							'type'  => 'loop',
							'loop'  => array(
								'source' => 'static',
								'static' => array( 1 ),
							),
							'steps' => array(
								array(
									'id'      => 'i1',
									'ability' => $destructive_slug,
									'input'   => array(),
								),
							),
						),
					),
				)
			);
			$this->assertSame(
				array(
					'readOnlyHint'    => false,
					'destructiveHint' => true,
					'idempotentHint'  => false,
				),
				Baton_Workflow_Abilities::get_derived_annotations( $loop_dest_id )
			);

			// 4. Unannotated step (`baton-test/echo`) fails safe to destructiveHint=true.
			$this->expect_save_time_ability_notices();
			$unannotated_id = $this->create_workflow_fixture(
				'Unannotated workflow',
				array(),
				'publish',
				array(
					'steps' => array(
						array( 'id' => 's1', 'ability' => 'baton-test/echo', 'input' => array() ),
					),
				)
			);
			$this->assertSame(
				array(
					'readOnlyHint'    => false,
					'destructiveHint' => true,
					'idempotentHint'  => false,
				),
				Baton_Workflow_Abilities::get_derived_annotations( $unannotated_id )
			);

			// 5. Nested read-only workflow + open_world propagates accurately.
			$this->expect_save_time_ability_notices();
			$nested_ro_id = $this->create_workflow_fixture(
				'Nested RO + open world',
				array(),
				'publish',
				array(
					'steps' => array(
						array( 'id' => 's1', 'ability' => Baton_Workflow_Abilities::get_ability_name( $ro_id ), 'input' => array() ),
						array( 'id' => 's2', 'ability' => $open_read_slug, 'input' => array() ),
					),
				)
			);
			$this->assertSame(
				array(
					'readOnlyHint'    => true,
					'destructiveHint' => false,
					'idempotentHint'  => true,
					'openWorldHint'   => true,
				),
				Baton_Workflow_Abilities::get_derived_annotations( $nested_ro_id )
			);

			// 6. Nested destructive workflow propagates destructiveHint=true.
			$this->expect_save_time_ability_notices();
			$nested_dest_id = $this->create_workflow_fixture(
				'Nested destructive',
				array(),
				'publish',
				array(
					'steps' => array(
						array( 'id' => 's1', 'ability' => Baton_Workflow_Abilities::get_ability_name( $loop_dest_id ), 'input' => array() ),
					),
				)
			);
			$this->assertSame(
				array(
					'readOnlyHint'    => false,
					'destructiveHint' => true,
					'idempotentHint'  => false,
				),
				Baton_Workflow_Abilities::get_derived_annotations( $nested_dest_id )
			);
		} finally {
			if ( $registry->is_registered( $destructive_slug ) ) {
				$registry->unregister( $destructive_slug );
			}
			if ( $registry->is_registered( $open_read_slug ) ) {
				$registry->unregister( $open_read_slug );
			}
			$this->cleanup_created_workflows();
		}
	}
}