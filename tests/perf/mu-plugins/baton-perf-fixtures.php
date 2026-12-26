<?php
/**
 * Temporary must-use fixture plugin used ONLY while `npm run perf` runs.
 *
 * Loaded via `baton-e2e-fixtures.php` when the `baton_perf_fixtures_enabled`
 * option is set at the start of a perf eval run and cleared in the runner's
 * `finally` block. All synthetic workload scaling is controlled by WP options
 * (default 0) so normal requests remain unaffected.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

if (
	defined( 'PHPUNIT_COMPOSER_INSTALL' ) ||
	class_exists( 'PHPUnit\Framework\TestCase', false ) ||
	class_exists( 'WP_UnitTestCase', false )
) {
	return;
}

/**
 * Register the perf evaluation ability category.
 */
function baton_perf_register_category(): void {
	if ( ! function_exists( 'wp_register_ability_category' ) ) {
		return;
	}

	wp_register_ability_category(
		'perf-ecosystem',
		array(
			'label'       => 'Perf Ecosystem',
			'description' => 'Synthetic ecosystem abilities for Baton user-journey performance evaluations.',
		)
	);
}
add_action( 'wp_abilities_api_categories_init', 'baton_perf_register_category', 5 );

/**
 * Build a realistic nested plugin-like JSON schema (~35 properties including
 * nested objects and arrays, similar to WooCommerce/ACF/REST entity schemas).
 *
 * @param int $index Ability index.
 * @return array<string, mixed>
 */
function baton_perf_build_realistic_schema( int $index ): array {
	$properties = array(
		'id'          => array(
			'type'        => 'integer',
			'description' => "Entity identifier for ecosystem ability {$index}.",
		),
		'title'       => array(
			'type'        => 'string',
			'description' => 'Primary display title.',
		),
		'status'      => array(
			'type'        => 'string',
			'enum'        => array( 'draft', 'pending', 'active', 'archived' ),
			'description' => 'Lifecycle status.',
		),
		'customer'    => array(
			'type'       => 'object',
			'properties' => array(
				'id'         => array( 'type' => 'integer' ),
				'email'      => array( 'type' => 'string' ),
				'first_name' => array( 'type' => 'string' ),
				'last_name'  => array( 'type' => 'string' ),
				'billing'    => array(
					'type'       => 'object',
					'properties' => array(
						'address_1' => array( 'type' => 'string' ),
						'city'      => array( 'type' => 'string' ),
						'state'     => array( 'type' => 'string' ),
						'postcode'  => array( 'type' => 'string' ),
						'country'   => array( 'type' => 'string' ),
					),
				),
			),
		),
		'line_items'  => array(
			'type'  => 'array',
			'items' => array(
				'type'       => 'object',
				'properties' => array(
					'sku'      => array( 'type' => 'string' ),
					'name'     => array( 'type' => 'string' ),
					'quantity' => array( 'type' => 'integer' ),
					'subtotal' => array( 'type' => 'number' ),
					'tax'      => array( 'type' => 'number' ),
				),
			),
		),
		'tags'        => array(
			'type'  => 'array',
			'items' => array( 'type' => 'string' ),
		),
		'meta_notes'  => array( 'type' => 'string' ),
		'priority'    => array( 'type' => 'integer' ),
		'is_featured' => array( 'type' => 'boolean' ),
	);

	for ( $f = 1; $f <= 20; $f++ ) {
		$properties[ "field_{$f}" ] = array(
			'type'        => ( 0 === $f % 3 ) ? 'integer' : ( ( 0 === $f % 5 ) ? 'boolean' : 'string' ),
			'description' => "Ecosystem metadata field {$f} on resource {$index}.",
		);
	}

	return array(
		'type'       => 'object',
		'required'   => array( 'title' ),
		'properties' => $properties,
	);
}

/**
 * Register deterministic workflow-eval abilities + optional N synthetic
 * ecosystem abilities (controlled by `baton_perf_synthetic_abilities`).
 */
function baton_perf_register_abilities(): void {
	if ( ! function_exists( 'wp_register_ability' ) ) {
		return;
	}

	// Ability 1: Payload relay used by realistic multi-step chain & memory evals.
	wp_register_ability(
		'perf-eco/payload-relay',
		array(
			'label'               => 'Perf Payload Relay',
			'description'         => 'Transforms and relays a payload with optional deterministic padding for workflow evals.',
			'category'            => 'perf-ecosystem',
			'input_schema'        => array(
				'type'       => 'object',
				'properties' => array(
					'payload'   => array( 'type' => 'string' ),
					'pad_bytes' => array( 'type' => 'integer' ),
					'step_tag'  => array( 'type' => 'string' ),
				),
			),
			'output_schema'       => array(
				'type'       => 'object',
				'properties' => array(
					'payload' => array( 'type' => 'string' ),
					'bytes'   => array( 'type' => 'integer' ),
					'tag'     => array( 'type' => 'string' ),
				),
			),
			'execute_callback'    => static function ( $input = null ): array {
				$data      = is_array( $input ) ? $input : array();
				$payload   = isset( $data['payload'] ) ? (string) $data['payload'] : '';
				$pad_bytes = isset( $data['pad_bytes'] ) ? (int) $data['pad_bytes'] : 0;
				$tag       = isset( $data['step_tag'] ) ? (string) $data['step_tag'] : 'step';

				if ( $pad_bytes > 0 && strlen( $payload ) < $pad_bytes ) {
					$payload = str_repeat( 'x', $pad_bytes );
				}

				// Mutate prefix each step so PHP allocates realistic distinct per-step
				// output strings rather than refcount-sharing one identical buffer.
				if ( '' !== $payload ) {
					$prefix  = $tag . ':';
					$payload = $prefix . substr( $payload, strlen( $prefix ) );
				}

				return array(
					'payload' => $payload,
					'bytes'   => strlen( $payload ),
					'tag'     => $tag,
				);
			},
			'permission_callback' => static function (): bool {
				return true;
			},
			'meta'                => array( 'show_in_rest' => false ),
		)
	);

	// Ability 2: Item batch producer for loop throughput evals.
	wp_register_ability(
		'perf-eco/item-batch',
		array(
			'label'               => 'Perf Item Batch Producer',
			'description'         => 'Produces a deterministic array of order-like items for loop workflow evals.',
			'category'            => 'perf-ecosystem',
			'input_schema'        => array(
				'type'       => 'object',
				'properties' => array(
					'count' => array( 'type' => 'integer' ),
				),
			),
			'output_schema'       => array(
				'type'       => 'object',
				'properties' => array(
					'items' => array(
						'type'  => 'array',
						'items' => array(
							'type'       => 'object',
							'properties' => array(
								'id'    => array( 'type' => 'integer' ),
								'title' => array( 'type' => 'string' ),
								'email' => array( 'type' => 'string' ),
							),
						),
					),
				),
			),
			'execute_callback'    => static function ( $input = null ): array {
				$data  = is_array( $input ) ? $input : array();
				$count = isset( $data['count'] ) ? max( 1, min( 2000, (int) $data['count'] ) ) : 100;
				$items = array();
				for ( $i = 1; $i <= $count; $i++ ) {
					$items[] = array(
						'id'    => $i,
						'title' => "Order #{$i}",
						'email' => "customer{$i}@example.test",
					);
				}
				return array( 'items' => $items );
			},
			'permission_callback' => static function (): bool {
				return true;
			},
			'meta'                => array( 'show_in_rest' => false ),
		)
	);

	// Ability 3: Rich-output producer for FieldPathPicker authoring evals.
	wp_register_ability(
		'perf-eco/rich-entity',
		array(
			'label'               => 'Perf Rich Entity Producer',
			'description'         => 'Outputs a wide nested schema representative of a real CMS/e-commerce record.',
			'category'            => 'perf-ecosystem',
			'input_schema'        => baton_perf_build_realistic_schema( 0 ),
			'output_schema'       => baton_perf_build_realistic_schema( 0 ),
			'execute_callback'    => static function ( $input = null ): array {
				$data = is_array( $input ) ? $input : array();
				return array(
					'id'     => 1001,
					'title'  => isset( $data['title'] ) ? (string) $data['title'] : 'Sample Record',
					'status' => 'active',
				);
			},
			'permission_callback' => static function (): bool {
				return true;
			},
			'meta'                => array( 'show_in_rest' => false ),
		)
	);

	// Optional heavy-ecosystem simulation: N realistic third-party abilities.
	$synthetic_count = (int) get_option( 'baton_perf_synthetic_abilities', 0 );
	if ( $synthetic_count <= 0 ) {
		return;
	}

	$synthetic_count = min( 500, $synthetic_count );
	for ( $i = 1; $i <= $synthetic_count; $i++ ) {
		$schema = baton_perf_build_realistic_schema( $i );
		wp_register_ability(
			"perf-eco/resource-{$i}",
			array(
				'label'               => "Ecosystem Resource {$i}",
				'description'         => "Simulated third-party plugin ability #{$i} for ecosystem-scale evals.",
				'category'            => 'perf-ecosystem',
				'input_schema'        => $schema,
				'output_schema'       => $schema,
				'execute_callback'    => static function ( $input = null ): array {
					return is_array( $input ) ? $input : array();
				},
				'permission_callback' => static function (): bool {
					return true;
				},
				'meta'                => array( 'show_in_rest' => false ),
			)
		);
	}
}
add_action( 'wp_abilities_api_init', 'baton_perf_register_abilities', 5 );
