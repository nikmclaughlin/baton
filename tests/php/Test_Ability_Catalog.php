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
}
