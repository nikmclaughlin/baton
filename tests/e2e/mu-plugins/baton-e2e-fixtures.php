<?php
/**
 * Must-use fixture loader for Playwright E2E tests in wp-env's tests instance.
 *
 * Mounted only in `.wp-env.json` under `env.tests.mappings`. Keeps telemetry
 * hermetic and registers deterministic Baton test abilities alongside a rich
 * schema ability for exercising SchemaInputForm, templating, and loops.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

// Never interfere with PHPUnit runs (tests/bootstrap.php loads fixtures itself).
if (
	defined( 'PHPUNIT_COMPOSER_INSTALL' ) ||
	class_exists( 'PHPUnit\Framework\TestCase', false ) ||
	class_exists( 'WP_UnitTestCase', false )
) {
	return;
}

// Keep E2E hermetic: never transmit real telemetry payloads to external hosts.
if ( ! defined( 'BATON_TELEMETRY_ENDPOINT' ) ) {
	define( 'BATON_TELEMETRY_ENDPOINT', '' );
}

// Reuse Baton's existing deterministic test ability suite.
$baton_test_abilities = WP_PLUGIN_DIR . '/baton/tests/php/fixtures/test-abilities.php';
if ( file_exists( $baton_test_abilities ) && ! function_exists( 'baton_tests_register_abilities' ) ) {
	require_once $baton_test_abilities;
}

// Optional performance eval fixtures — inert unless `npm run perf` enables them.
if ( ! empty( get_option( 'baton_perf_fixtures_enabled', false ) ) ) {
	$baton_perf_fixtures = WP_PLUGIN_DIR . '/baton/tests/perf/mu-plugins/baton-perf-fixtures.php';
	if ( file_exists( $baton_perf_fixtures ) && ! function_exists( 'baton_perf_register_abilities' ) ) {
		require_once $baton_perf_fixtures;
	}
}

/**
 * Register an additional rich-schema ability for SchemaInputForm & templating E2E tests.
 */
function baton_e2e_register_rich_form_ability(): void {
	if ( ! function_exists( 'wp_register_ability' ) ) {
		return;
	}

	wp_register_ability(
		'baton-test/rich-form',
		array(
			'label'               => 'Rich Form Echo',
			'description'         => 'Accepts typed required and optional inputs and echoes them back for E2E testing.',
			'category'            => 'baton-test',
			'input_schema'        => array(
				'type'       => 'object',
				'required'   => array( 'title', 'priority' ),
				'properties' => array(
					'title'    => array(
						'type'        => 'string',
						'description' => 'Required summary title (supports string templating).',
					),
					'priority' => array(
						'type'        => 'integer',
						'minimum'     => 1,
						'maximum'     => 10,
						'description' => 'Priority score from 1 to 10.',
					),
					'channel'  => array(
						'type'        => 'string',
						'enum'        => array( 'email', 'slack', 'webhook' ),
						'description' => 'Delivery channel.',
					),
					'notify'   => array(
						'type'        => 'boolean',
						'description' => 'Whether to send a notification.',
					),
					'note'     => array(
						'type'        => 'string',
						'description' => 'Optional freeform note.',
					),
				),
			),
			'output_schema'       => array(
				'type'       => 'object',
				'properties' => array(
					'received_title'    => array( 'type' => 'string' ),
					'received_priority' => array( 'type' => 'integer' ),
					'received_channel'  => array( 'type' => 'string' ),
					'received_notify'   => array( 'type' => 'boolean' ),
					'received_note'     => array( 'type' => 'string' ),
				),
			),
			'execute_callback'    => static function ( $input = null ): array {
				$data = is_array( $input ) ? $input : array();
				return array(
					'received_title'    => isset( $data['title'] ) ? (string) $data['title'] : '',
					'received_priority' => isset( $data['priority'] ) ? (int) $data['priority'] : 0,
					'received_channel'  => isset( $data['channel'] ) ? (string) $data['channel'] : '',
					'received_notify'   => ! empty( $data['notify'] ),
					'received_note'     => isset( $data['note'] ) ? (string) $data['note'] : '',
				);
			},
			'permission_callback' => static function (): bool {
				return true;
			},
			'meta'                => array(
				'show_in_rest' => false,
			),
		)
	);
}

add_action( 'wp_abilities_api_init', 'baton_e2e_register_rich_form_ability', 5 );

/**
 * Register a complex-schema ability exercising nested objects, enum[] token fields,
 * repeatable integer[] arrays, and >6 optional fields (ComboboxControl).
 */
function baton_e2e_register_complex_schema_ability(): void {
	if ( ! function_exists( 'wp_register_ability' ) ) {
		return;
	}

	wp_register_ability(
		'baton-test/complex-schema',
		array(
			'label'               => 'Complex Schema Echo',
			'description'         => 'Exercises nested objects, enum arrays, number arrays, and >6 optional fields.',
			'category'            => 'baton-test',
			'input_schema'        => array(
				'type'       => 'object',
				'required'   => array( 'summary' ),
				'properties' => array(
					'summary' => array(
						'type'        => 'string',
						'description' => 'Required summary string.',
					),
					'tags'    => array(
						'type'        => 'array',
						'items'       => array(
							'type' => 'string',
							'enum' => array( 'urgent', 'billing', 'vip', 'support' ),
						),
						'description' => 'Enum array rendered as FormTokenField.',
					),
					'scores'  => array(
						'type'        => 'array',
						'items'       => array( 'type' => 'integer' ),
						'description' => 'Repeatable integer array.',
					),
					'author'  => array(
						'type'       => 'object',
						'properties' => array(
							'name' => array( 'type' => 'string' ),
							'role' => array( 'type' => 'string' ),
						),
					),
					'opt_a'   => array( 'type' => 'string' ),
					'opt_b'   => array( 'type' => 'string' ),
					'opt_c'   => array( 'type' => 'string' ),
					'opt_d'   => array( 'type' => 'string' ),
					'opt_e'   => array( 'type' => 'string' ),
					'opt_f'   => array( 'type' => 'string' ),
					'opt_g'   => array( 'type' => 'string' ),
				),
			),
			'output_schema'       => array(
				'type'                 => 'object',
				'additionalProperties' => true,
			),
			'execute_callback'    => static function ( $input = null ): array {
				return is_array( $input ) ? $input : array();
			},
			'permission_callback' => static function (): bool {
				return true;
			},
			'meta'                => array(
				'show_in_rest' => false,
			),
		)
	);
}

add_action( 'wp_abilities_api_init', 'baton_e2e_register_complex_schema_ability', 5 );

/**
 * Register a destructive + open-world annotated ability with a typed schema
 * so E2E and Visual QA flows can exercise safety badges alongside SchemaInputForm.
 */
function baton_e2e_register_destructive_sync_ability(): void {
	if ( ! function_exists( 'wp_register_ability' ) ) {
		return;
	}

	wp_register_ability(
		'baton-test/destructive-sync',
		array(
			'label'               => 'Purge Remote Index',
			'description'         => 'Replaces records at an external webhook endpoint. Exercises Destructive and Open-world safety badges.',
			'category'            => 'baton-test',
			'input_schema'        => array(
				'type'       => 'object',
				'required'   => array( 'endpoint_url', 'scope' ),
				'properties' => array(
					'endpoint_url' => array(
						'type'        => 'string',
						'description' => 'External destination URL (supports {{...}} templates).',
					),
					'scope'        => array(
						'type'        => 'string',
						'enum'        => array( 'stale-only', 'full-rebuild', 'single-tenant' ),
						'description' => 'Index purge scope.',
					),
					'batch_limit'  => array(
						'type'        => 'integer',
						'minimum'     => 1,
						'maximum'     => 500,
						'description' => 'Maximum records purged per batch.',
					),
					'dry_run'      => array(
						'type'        => 'boolean',
						'description' => 'Preview purge counts without deleting remote entries.',
					),
					'audit_reason' => array(
						'type'        => 'string',
						'description' => 'Optional operator reason logged with the purge request.',
					),
				),
			),
			'output_schema'       => array(
				'type'       => 'object',
				'properties' => array(
					'purged'       => array( 'type' => 'boolean' ),
					'endpoint_url' => array( 'type' => 'string' ),
					'scope'        => array( 'type' => 'string' ),
				),
			),
			'execute_callback'    => static function ( $input = null ): array {
				$data = is_array( $input ) ? $input : array();
				return array(
					'purged'       => empty( $data['dry_run'] ),
					'endpoint_url' => isset( $data['endpoint_url'] ) ? (string) $data['endpoint_url'] : '',
					'scope'        => isset( $data['scope'] ) ? (string) $data['scope'] : 'stale-only',
				);
			},
			'permission_callback' => static function (): bool {
				return true;
			},
			'meta'                => array(
				'show_in_rest' => false,
				'annotations'  => array(
					'readonly'    => false,
					'destructive' => true,
					'idempotent'  => false,
					'open_world'  => true,
				),
			),
		)
	);
}

add_action( 'wp_abilities_api_init', 'baton_e2e_register_destructive_sync_ability', 5 );

/**
 * Optional E2E override for Baton_Ability_Catalog's eager hydration threshold.
 * Inactive unless `baton_e2e_catalog_eager_limit` option is explicitly set.
 *
 * @param int $limit Default eager hydration limit.
 * @return int
 */
function baton_e2e_filter_catalog_eager_limit( $limit ) {
	$override = get_option( 'baton_e2e_catalog_eager_limit', false );
	if ( false !== $override && is_numeric( $override ) ) {
		return max( 0, (int) $override );
	}
	return $limit;
}

add_filter( 'baton_catalog_eager_hydrate_limit', 'baton_e2e_filter_catalog_eager_limit' );
