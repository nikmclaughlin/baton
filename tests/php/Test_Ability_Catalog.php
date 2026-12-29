<?php
/**
 * Tests for Baton_Ability_Catalog.
 *
 * @package Baton
 */

declare( strict_types=1 );

/**
 * Tests for Baton_Ability_Catalog::generate_example_input().
 */
class Test_Ability_Catalog extends WP_UnitTestCase {

	public function test_generate_example_input_recurses_into_nested_required_objects(): void {
		$schema = array(
			'type'       => 'object',
			'required'   => array( 'where' ),
			'properties' => array(
				'where'    => array(
					'type'       => 'object',
					'required'   => array( 'type' ),
					'properties' => array(
						'type'   => array(
							'type' => 'string',
							'enum' => array( 'post', 'page' ),
						),
						'status' => array(
							'type' => 'string',
							'enum' => array( 'publish', 'draft' ),
						),
						'search' => array(
							'type' => 'string',
						),
					),
				),
				'per_page' => array(
					'type'    => 'integer',
					'default' => 10,
				),
			),
		);

		$example = Baton_Ability_Catalog::generate_example_input( $schema );

		$this->assertSame(
			array(
				'where' => array(
					'type' => 'post',
				),
			),
			$example
		);
	}

	public function test_generate_example_input_omits_optional_only_schema_properties(): void {
		// Mirrors query abilities like woocommerce/orders-query where every
		// filter is optional and format-constrained strings (email/date-time)
		// or minItems arrays would fail schema validation if seeded empty.
		$schema = array(
			'type'       => 'object',
			'properties' => array(
				'id'            => array(
					'type'    => 'integer',
					'minimum' => 1,
				),
				'billing_email' => array(
					'type'   => 'string',
					'format' => 'email',
				),
				'include'       => array(
					'type'     => 'array',
					'minItems' => 1,
					'items'    => array( 'type' => 'integer' ),
				),
			),
		);

		$this->assertSame( array(), Baton_Ability_Catalog::generate_example_input( $schema ) );
	}

	public function test_generate_example_input_recurses_multi_level_required_objects(): void {
		$schema = array(
			'type'       => 'object',
			'required'   => array( 'order' ),
			'properties' => array(
				'order'          => array(
					'type'       => 'object',
					'required'   => array( 'id', 'customer' ),
					'properties' => array(
						'id'       => array(
							'type'    => 'integer',
							'minimum' => 1,
						),
						'customer' => array(
							'type'       => 'object',
							'required'   => array( 'email' ),
							'properties' => array(
								'email' => array( 'type' => 'string' ),
								'notes' => array( 'type' => 'string' ),
							),
						),
					),
				),
				'customer_email' => array( 'type' => 'string' ),
			),
		);

		$example = Baton_Ability_Catalog::generate_example_input( $schema );

		$this->assertSame(
			array(
				'order' => array(
					'id'       => 1,
					'customer' => array(
						'email' => '',
					),
				),
			),
			$example
		);
	}

	public function test_generate_example_input_preserves_empty_freeform_nested_object(): void {
		$schema = array(
			'type'       => 'object',
			'required'   => array( 'meta' ),
			'properties' => array(
				'meta' => array(
					'type'                 => 'object',
					'additionalProperties' => true,
				),
			),
		);

		$example = Baton_Ability_Catalog::generate_example_input( $schema );

		$this->assertIsArray( $example );
		$this->assertArrayHasKey( 'meta', $example );
		$this->assertInstanceOf( stdClass::class, $example['meta'] );
	}

	public function test_generate_example_input_excludes_context_fields_at_any_depth(): void {
		$schema = array(
			'type'       => 'object',
			'required'   => array( 'label', 'run_id', 'nested' ),
			'properties' => array(
				'label'  => array( 'type' => 'string' ),
				'run_id' => array(
					'type'    => 'string',
					'x-baton' => 'context',
				),
				'nested' => array(
					'type'       => 'object',
					'required'   => array( 'step_id', 'title' ),
					'properties' => array(
						'step_id' => array(
							'type'    => 'string',
							'x-baton' => 'context',
						),
						'title'   => array(
							'type'    => 'string',
							'default' => 'Hello',
						),
					),
				),
			),
		);

		$example = Baton_Ability_Catalog::generate_example_input( $schema );

		$this->assertSame(
			array(
				'label'  => '',
				'nested' => array(
					'title' => 'Hello',
				),
			),
			$example
		);
	}

	public function test_generate_example_input_respects_max_depth(): void {
		$schema = array(
			'type'       => 'object',
			'required'   => array( 'l1' ),
			'properties' => array(
				'l1' => array(
					'type'       => 'object',
					'required'   => array( 'l2' ),
					'properties' => array(
						'l2' => array(
							'type'       => 'object',
							'required'   => array( 'l3' ),
							'properties' => array(
								'l3' => array(
									'type'       => 'object',
									'required'   => array( 'l4' ),
									'properties' => array(
										'l4' => array(
											'type'       => 'object',
											'required'   => array( 'l5' ),
											'properties' => array(
												'l5' => array(
													'type'       => 'object',
													'required'   => array( 'leaf' ),
													'properties' => array(
														'leaf' => array( 'type' => 'string' ),
													),
												),
											),
										),
									),
								),
							),
						),
					),
				),
			),
		);

		$example = Baton_Ability_Catalog::generate_example_input( $schema );

		$this->assertIsArray( $example['l1']['l2']['l3']['l4'] );
		$this->assertInstanceOf( stdClass::class, $example['l1']['l2']['l3']['l4']['l5'] );
	}

	public function test_generate_example_input_handles_scalar_enum_and_nullable_union(): void {
		$this->assertSame(
			'draft',
			Baton_Ability_Catalog::generate_example_input(
				array(
					'type' => 'string',
					'enum' => array( 'draft', 'publish' ),
				)
			)
		);

		$schema = array(
			'type'       => 'object',
			'required'   => array( 'filter', 'value' ),
			'properties' => array(
				'filter' => array(
					'type'       => array( 'object', 'null' ),
					'required'   => array( 'kind' ),
					'properties' => array(
						'kind' => array(
							'type'    => 'string',
							'default' => 'article',
						),
					),
				),
				'value'  => Baton_Utility_Abilities::mixed_property( 'Any value' ),
			),
		);

		$example = Baton_Ability_Catalog::generate_example_input( $schema );

		$this->assertSame(
			array(
				'filter' => array( 'kind' => 'article' ),
				'value'  => null,
			),
			$example
		);
	}

	public function test_schema_paths_max_paths_early_stop_and_precomputed_io_summary(): void {
		$properties = array();
		for ( $i = 1; $i <= 50; $i++ ) {
			$properties[ 'field_' . $i ] = array( 'type' => 'string' );
		}

		$array_schema = array(
			'type'  => 'array',
			'items' => array(
				'type'       => 'object',
				'properties' => $properties,
			),
		);

		$capped = Baton_Schema_Paths::get_paths( $array_schema, true, 4 );
		$this->assertCount( 4, $capped );

		$full = Baton_Schema_Paths::get_paths( $array_schema );
		$this->assertCount( 51, $full );

		$summary_early       = Baton_Schema_Paths::io_summary( $array_schema );
		$summary_precomputed = Baton_Schema_Paths::io_summary( $array_schema, $full );

		$this->assertSame( $summary_precomputed, $summary_early );
		$this->assertSame( 'array', $summary_early['kind'] );
		$this->assertStringContainsString( '…', $summary_early['summary'] );
	}

	public function test_format_summary_and_get_one(): void {
		$admin_id = self::factory()->user->create( array( 'role' => 'administrator' ) );
		wp_set_current_user( $admin_id );

		$ability = wp_get_ability( 'baton/log' );
		$this->assertInstanceOf( WP_Ability::class, $ability );

		$summary = Baton_Ability_Catalog::format_summary( $ability );
		$this->assertSame( 'baton/log', $summary['slug'] );
		$this->assertFalse( $summary['hydrated'] );
		$this->assertArrayHasKey( 'label', $summary );
		$this->assertArrayHasKey( 'description', $summary );
		$this->assertArrayHasKey( 'category', $summary );
		$this->assertArrayHasKey( 'input_summary', $summary );
		$this->assertArrayHasKey( 'output_summary', $summary );
		$this->assertArrayHasKey( 'has_input', $summary );
		$this->assertArrayHasKey( 'has_output', $summary );
		$this->assertArrayNotHasKey( 'input_schema', $summary );
		$this->assertArrayNotHasKey( 'output_schema', $summary );
		$this->assertArrayNotHasKey( 'input_targets', $summary );
		$this->assertArrayNotHasKey( 'output_paths', $summary );
		$this->assertArrayNotHasKey( 'example_input', $summary );

		$full = Baton_Ability_Catalog::get_one( 'baton/log' );
		$this->assertIsArray( $full );
		$this->assertSame( 'baton/log', $full['slug'] );
		$this->assertTrue( $full['hydrated'] );
		$this->assertArrayHasKey( 'input_schema', $full );
		$this->assertArrayHasKey( 'output_schema', $full );
		$this->assertArrayHasKey( 'input_targets', $full );
		$this->assertArrayHasKey( 'output_paths', $full );
		$this->assertArrayHasKey( 'example_input', $full );

		$this->assertNull( Baton_Ability_Catalog::get_one( '' ) );
		$this->assertNull( Baton_Ability_Catalog::get_one( 'nonexistent/ability-slug' ) );

		wp_set_current_user( 0 );
	}

	public function test_get_editor_bootstrap_eager_vs_lazy_threshold(): void {
		$admin_id = self::factory()->user->create( array( 'role' => 'administrator' ) );
		wp_set_current_user( $admin_id );

		// High limit => all abilities eagerly hydrated.
		$eager = Baton_Ability_Catalog::get_editor_bootstrap( array(), 500 );
		$this->assertNotEmpty( $eager );
		foreach ( $eager as $item ) {
			$this->assertTrue( $item['hydrated'], 'Expected eager bootstrap to hydrate ' . $item['slug'] );
			$this->assertArrayHasKey( 'input_schema', $item );
		}

		// Threshold 1 (below built-in abilities count) => only requested slugs hydrated.
		$lazy   = Baton_Ability_Catalog::get_editor_bootstrap( array( 'baton/log' ), 1 );
		$by_key = array();
		foreach ( $lazy as $item ) {
			$by_key[ $item['slug'] ] = $item;
		}

		$this->assertArrayHasKey( 'baton/log', $by_key );
		$this->assertTrue( $by_key['baton/log']['hydrated'] );
		$this->assertArrayHasKey( 'input_schema', $by_key['baton/log'] );

		$thin_count = 0;
		foreach ( $by_key as $slug => $item ) {
			if ( 'baton/log' === $slug ) {
				continue;
			}
			$this->assertFalse( $item['hydrated'], 'Expected unused ability to stay thin: ' . $slug );
			$this->assertArrayNotHasKey( 'input_schema', $item );
			++$thin_count;
		}
		$this->assertGreaterThan( 0, $thin_count );

		// Filter `baton_catalog_eager_hydrate_limit` controls default limit.
		$filter_cb = static function (): int {
			return 1;
		};
		add_filter( 'baton_catalog_eager_hydrate_limit', $filter_cb );
		try {
			$filtered = Baton_Ability_Catalog::get_editor_bootstrap( array( 'baton/save-output' ) );
			$found    = array();
			foreach ( $filtered as $item ) {
				$found[ $item['slug'] ] = $item;
			}
			$this->assertTrue( $found['baton/save-output']['hydrated'] );
			$this->assertFalse( $found['baton/log']['hydrated'] );
		} finally {
			remove_filter( 'baton_catalog_eager_hydrate_limit', $filter_cb );
			wp_set_current_user( 0 );
		}
	}

	public function test_rest_ability_detail_single_batch_errors_and_permissions(): void {
		$admin_id      = self::factory()->user->create( array( 'role' => 'administrator' ) );
		$subscriber_id = self::factory()->user->create( array( 'role' => 'subscriber' ) );

		// Ensure REST routes are registered.
		$server = rest_get_server();

		// 1. Subscriber is forbidden (403).
		wp_set_current_user( $subscriber_id );
		$req = new WP_REST_Request( 'GET', '/baton/v1/ability-detail' );
		$req->set_param( 'name', 'baton/log' );
		$res = $server->dispatch( $req );
		$this->assertSame( 403, $res->get_status() );

		// 2. Admin single lookup (200).
		wp_set_current_user( $admin_id );
		$req = new WP_REST_Request( 'GET', '/baton/v1/ability-detail' );
		$req->set_param( 'name', 'baton/log' );
		$res = $server->dispatch( $req );
		$this->assertSame( 200, $res->get_status() );
		$data = $res->get_data();
		$this->assertSame( 'baton/log', $data['slug'] );
		$this->assertTrue( $data['hydrated'] );
		$this->assertArrayHasKey( 'input_schema', $data );

		// 3. Single missing ability (404).
		$req = new WP_REST_Request( 'GET', '/baton/v1/ability-detail' );
		$req->set_param( 'name', 'baton/does-not-exist' );
		$res = $server->dispatch( $req );
		$this->assertSame( 404, $res->get_status() );

		// 4. Batch comma-separated lookup with one missing (200).
		$req = new WP_REST_Request( 'GET', '/baton/v1/ability-detail' );
		$req->set_param( 'names', 'baton/log,baton/save-output,baton/missing-slug' );
		$res = $server->dispatch( $req );
		$this->assertSame( 200, $res->get_status() );
		$batch_data = $res->get_data();
		$this->assertCount( 2, $batch_data['abilities'] );
		$this->assertSame( array( 'baton/missing-slug' ), $batch_data['missing'] );

		// 5. Batch over limit (> 50) returns 400.
		$too_many = array();
		for ( $i = 0; $i < 51; $i++ ) {
			$too_many[] = 'test/ability-' . $i;
		}
		$req = new WP_REST_Request( 'GET', '/baton/v1/ability-detail' );
		$req->set_param( 'names', $too_many );
		$res = $server->dispatch( $req );
		$this->assertSame( 400, $res->get_status() );

		// 6. Missing both `name` and `names` returns 400.
		$req = new WP_REST_Request( 'GET', '/baton/v1/ability-detail' );
		$res = $server->dispatch( $req );
		$this->assertSame( 400, $res->get_status() );

		wp_set_current_user( 0 );
	}

	public function test_normalize_annotations_handles_explicit_partial_aliases_and_invalid_shapes(): void {
		$all_null = array(
			'readonly'    => null,
			'destructive' => null,
			'idempotent'  => null,
			'open_world'  => null,
		);

		// Missing / non-array shapes.
		$this->assertSame( $all_null, Baton_Ability_Catalog::normalize_annotations( null ) );
		$this->assertSame( $all_null, Baton_Ability_Catalog::normalize_annotations( 'readonly' ) );
		$this->assertSame( $all_null, Baton_Ability_Catalog::normalize_annotations( 42 ) );
		$this->assertSame( $all_null, Baton_Ability_Catalog::normalize_annotations( array() ) );

		// Explicit WP core booleans.
		$this->assertSame(
			array(
				'readonly'    => true,
				'destructive' => false,
				'idempotent'  => true,
				'open_world'  => false,
			),
			Baton_Ability_Catalog::normalize_annotations(
				array(
					'readonly'    => true,
					'destructive' => false,
					'idempotent'  => true,
					'open_world'  => false,
				)
			)
		);

		// Partial annotations preserve null for omitted keys.
		$this->assertSame(
			array(
				'readonly'    => null,
				'destructive' => true,
				'idempotent'  => null,
				'open_world'  => null,
			),
			Baton_Ability_Catalog::normalize_annotations(
				array( 'destructive' => true )
			)
		);

		// MCP-style hint aliases work when canonical WP core keys are absent or null.
		$this->assertSame(
			array(
				'readonly'    => true,
				'destructive' => false,
				'idempotent'  => true,
				'open_world'  => true,
			),
			Baton_Ability_Catalog::normalize_annotations(
				array(
					'readonly'        => null,
					'readOnlyHint'    => true,
					'destructiveHint' => false,
					'idempotentHint'  => true,
					'openWorldHint'   => true,
				)
			)
		);

		// Canonical keys win over MCP aliases when both carry booleans.
		$this->assertSame(
			array(
				'readonly'    => false,
				'destructive' => true,
				'idempotent'  => false,
				'open_world'  => false,
			),
			Baton_Ability_Catalog::normalize_annotations(
				array(
					'readonly'        => false,
					'readOnlyHint'    => true,
					'destructive'     => true,
					'destructiveHint' => false,
					'idempotent'      => false,
					'idempotentHint'  => true,
					'open_world'      => false,
					'openWorldHint'   => true,
				)
			)
		);

		// Non-boolean garbage values are rejected as null.
		$this->assertSame(
			$all_null,
			Baton_Ability_Catalog::normalize_annotations(
				array(
					'readonly'    => 'true',
					'destructive' => 1,
					'idempotent'  => 0,
					'open_world'  => array( true ),
				)
			)
		);

		// stdClass input is accepted.
		$obj                = new stdClass();
		$obj->readonly      = true;
		$obj->openWorldHint = true;
		$this->assertSame(
			array(
				'readonly'    => true,
				'destructive' => null,
				'idempotent'  => null,
				'open_world'  => true,
			),
			Baton_Ability_Catalog::normalize_annotations( $obj )
		);
	}

	public function test_catalog_exposes_annotations_in_summary_full_bootstrap_and_rest(): void {
		$admin_id = self::factory()->user->create( array( 'role' => 'administrator' ) );
		wp_set_current_user( $admin_id );

		$load = wp_get_ability( 'baton/load-output' );
		$this->assertInstanceOf( WP_Ability::class, $load );

		$expected_load = array(
			'readonly'    => true,
			'destructive' => false,
			'idempotent'  => true,
			'open_world'  => null,
		);

		$summary = Baton_Ability_Catalog::format_summary( $load );
		$full    = Baton_Ability_Catalog::format_ability( $load );
		$this->assertSame( $expected_load, $summary['annotations'] );
		$this->assertSame( $expected_load, $full['annotations'] );

		// Thin bootstrap summaries preserve annotations before lazy hydration.
		$lazy   = Baton_Ability_Catalog::get_editor_bootstrap( array( 'baton/log' ), 1 );
		$by_key = array();
		foreach ( $lazy as $item ) {
			$by_key[ $item['slug'] ] = $item;
		}
		$this->assertArrayHasKey( 'baton/load-output', $by_key );
		$this->assertFalse( $by_key['baton/load-output']['hydrated'] );
		$this->assertSame( $expected_load, $by_key['baton/load-output']['annotations'] );

		// Unannotated ability emits all-null flags.
		$echo = wp_get_ability( 'baton-test/echo' );
		$this->assertInstanceOf( WP_Ability::class, $echo );
		$this->assertSame(
			array(
				'readonly'    => null,
				'destructive' => null,
				'idempotent'  => null,
				'open_world'  => null,
			),
			Baton_Ability_Catalog::format_summary( $echo )['annotations']
		);

		// REST ability-detail includes normalized annotations.
		$server = rest_get_server();
		$req    = new WP_REST_Request( 'GET', '/baton/v1/ability-detail' );
		$req->set_param( 'name', 'baton/load-output' );
		$res = $server->dispatch( $req );
		$this->assertSame( 200, $res->get_status() );
		$this->assertSame( $expected_load, $res->get_data()['annotations'] );

		wp_set_current_user( 0 );
	}
}
