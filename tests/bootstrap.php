<?php
/**
 * PHPUnit bootstrap for wp-env tests-cli.
 *
 * @package Baton
 */

declare( strict_types=1 );

/**
 * Keep the test suite hermetic: never send real telemetry payloads from
 * tests or CI. An empty BATON_TELEMETRY_ENDPOINT overrides the
 * production ENDPOINT constant (an empty endpoint keeps telemetry fully
 * inert); individual tests opt back in via the
 * `baton_telemetry_endpoint` filter (see Test_Telemetry).
 */
if ( ! defined( 'BATON_TELEMETRY_ENDPOINT' ) ) {
	define( 'BATON_TELEMETRY_ENDPOINT', '' );
}

$_tests_dir = getenv( 'WP_TESTS_DIR' );
if ( ! $_tests_dir ) {
	$_tests_dir = rtrim( sys_get_temp_dir(), '/\\' ) . '/wordpress-tests-lib';
}

if ( ! file_exists( $_tests_dir . '/includes/functions.php' ) ) {
	echo "Could not find {$_tests_dir}/includes/functions.php. Run tests via wp-env (npm run test:php).\n"; // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped
	exit( 1 );
}

require $_tests_dir . '/includes/functions.php';

/**
 * Minimal WP-CLI shim so Baton's `wp baton` command methods are testable
 * outside the WP-CLI binary (I/O is captured, not printed).
 */
require dirname( __DIR__ ) . '/tests/php/wp-cli-stub.php';
require_once dirname( __DIR__ ) . '/tests/php/Baton_Test_Table_State_Trait.php';
require_once dirname( __DIR__ ) . '/tests/php/Baton_Test_Telemetry_Trait.php';
require_once dirname( __DIR__ ) . '/tests/php/Baton_Test_Workflow_Helper_Trait.php';

/**
 * Load test fixtures before Baton so ability hooks register in time.
 */
function baton_manually_load_test_fixtures(): void {
	require dirname( __DIR__ ) . '/tests/php/fixtures/test-abilities.php';
}

/**
 * Load Baton before the test suite runs.
 */
function baton_manually_load_plugin(): void {
	require dirname( __DIR__ ) . '/baton.php';
}

tests_add_filter( 'muplugins_loaded', 'baton_manually_load_test_fixtures', 0 );
tests_add_filter( 'muplugins_loaded', 'baton_manually_load_plugin', 1 );

require $_tests_dir . '/includes/bootstrap.php';
