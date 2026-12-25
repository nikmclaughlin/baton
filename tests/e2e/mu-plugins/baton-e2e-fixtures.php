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
