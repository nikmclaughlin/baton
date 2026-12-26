<?php
/**
 * Server-side user-journey performance probe for Baton.
 *
 * Designed to run inside `wp-env run tests-cli` as standalone PHP subprocesses
 * under an explicit `memory_limit=128M` (matching common WordPress shared/VPS
 * hosts) so memory survival, SQL query counts, and server latency are measured
 * honestly and deterministically.
 *
 * Usage:
 *   php -d memory_limit=128M tests/perf/php-journeys.php <action> [args...]
 *
 * Actions:
 *   frontend-boot <active|inactive>   Measure unauthenticated wp-load.php boot.
 *   editor-render <workflow_id>       Measure Tools -> Baton edit page HTML render.
 *   runner-chain <steps> <pad_bytes>  Measure headless run_workflow() on a payload chain.
 *   runner-loop <iterations>          Measure workflow execution with a batch loop.
 *   viewer-request <workflow_id>      Measure GET /baton/v1/workflows/{id}/viewer dispatch.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( PHP_SAPI !== 'cli' ) {
	exit( 1 );
}

$baton_perf_argv   = $argv;
$baton_perf_action = $baton_perf_argv[1] ?? '';
if ( '' === $baton_perf_action ) {
	fwrite( STDERR, "Missing action.\n" );
	exit( 2 );
}

// Always measure SQL queries inside the probe.
if ( ! defined( 'SAVEQUERIES' ) ) {
	define( 'SAVEQUERIES', true );
}

// Suppress WP_DEBUG HTML output from polluting JSON stdout.
ini_set( 'display_errors', '0' );

$wp_load = '/var/www/html/wp-load.php';
if ( ! file_exists( $wp_load ) ) {
	fwrite( STDERR, "Cannot find {$wp_load}\n" );
	exit( 2 );
}

/**
 * Emit a single-line JSON payload wrapped in unambiguous markers so stray PHP
 * notices never break parsing.
 *
 * @param array<string, mixed> $data Result payload.
 */
function baton_perf_emit( array $data ): void {
	echo "\n__BATON_PERF_JSON__" . json_encode( $data, JSON_UNESCAPED_SLASHES ) . "__END_BATON_PERF_JSON__\n";
}

// Action 1: Unauthenticated front-end WordPress boot.
if ( 'frontend-boot' === $baton_perf_action ) {
	$mode = $baton_perf_argv[2] ?? 'active';

	// Provide minimal front-end server globals so WP treats this as a public page.
	$_SERVER['REQUEST_METHOD'] = 'GET';
	$_SERVER['REQUEST_URI']    = '/';
	$_SERVER['HTTP_HOST']      = 'localhost:8889';

	$t0 = hrtime( true );
	require_once $wp_load;
	$boot_ms = ( hrtime( true ) - $t0 ) / 1e6;

	global $wpdb;
	$queries     = is_array( $wpdb->queries ) ? count( $wpdb->queries ) : 0;
	$sql_ms      = 0.0;
	if ( is_array( $wpdb->queries ) ) {
		foreach ( $wpdb->queries as $q ) {
			$sql_ms += isset( $q[1] ) ? ( (float) $q[1] * 1000.0 ) : 0.0;
		}
	}

	$included    = get_included_files();
	$baton_files = 0;
	foreach ( $included as $path ) {
		if ( false !== strpos( $path, '/plugins/baton/' ) && false === strpos( $path, '/plugins/baton/tests/' ) ) {
			++$baton_files;
		}
	}

	baton_perf_emit(
		array(
			'mode'             => $mode,
			'boot_ms'          => round( $boot_ms, 2 ),
			'sql_queries'      => $queries,
			'sql_ms'           => round( $sql_ms, 2 ),
			'included_files'   => count( $included ),
			'baton_files'      => $baton_files,
			'peak_memory_mb'   => round( memory_get_peak_usage( true ) / 1048576, 2 ),
			'alloc_memory_mb'  => round( memory_get_peak_usage( false ) / 1048576, 2 ),
			'baton_is_active'  => defined( 'BATON_VERSION' ),
		)
	);
	exit( 0 );
}

// Load WordPress as an authenticated admin for the remaining journeys.
if ( 'editor-render' === $baton_perf_action && ! defined( 'WP_ADMIN' ) ) {
	define( 'WP_ADMIN', true );
}
$_SERVER['REQUEST_METHOD'] = 'GET';
$_SERVER['HTTP_HOST']      = 'localhost:8889';
require_once $wp_load;

$admins = get_users(
	array(
		'role'   => 'administrator',
		'number' => 1,
		'fields' => 'ID',
	)
);
if ( ! empty( $admins ) ) {
	wp_set_current_user( (int) $admins[0] );
}

// Ensure abilities are initialized where needed.
if ( function_exists( 'wp_get_abilities' ) && 'editor-render' !== $baton_perf_action ) {
	wp_get_abilities();
}

global $wpdb;

if ( 'editor-render' === $baton_perf_action ) {
	$workflow_id = isset( $baton_perf_argv[2] ) ? (int) $baton_perf_argv[2] : 0;
	if ( $workflow_id <= 0 ) {
		fwrite( STDERR, "Missing workflow_id.\n" );
		exit( 2 );
	}

	// Ensure admin screen functions exist for Baton_Admin::render_router().
	require_once ABSPATH . 'wp-admin/includes/admin.php';
	$_GET['page']        = 'baton';
	$_GET['action']      = 'edit';
	$_GET['workflow_id'] = (string) $workflow_id;

	$wpdb->queries = array();
	$mem_before    = memory_get_usage( false );
	$t0            = hrtime( true );

	ob_start();
	Baton_Admin::render_router();
	$html = (string) ob_get_clean();

	$render_ms = ( hrtime( true ) - $t0 ) / 1e6;
	$gzip_html = function_exists( 'gzencode' ) ? gzencode( $html, 6 ) : $html;

	$ability_count = function_exists( 'wp_get_abilities' ) ? count( wp_get_abilities() ) : 0;
	$queries       = is_array( $wpdb->queries ) ? count( $wpdb->queries ) : 0;

	baton_perf_emit(
		array(
			'workflow_id'      => $workflow_id,
			'ability_count'    => $ability_count,
			'render_ms'        => round( $render_ms, 2 ),
			'html_raw_kb'      => round( strlen( $html ) / 1024, 2 ),
			'html_gzip_kb'     => round( ( is_string( $gzip_html ) ? strlen( $gzip_html ) : strlen( $html ) ) / 1024, 2 ),
			'sql_queries'      => $queries,
			'heap_delta_mb'    => round( ( memory_get_usage( false ) - $mem_before ) / 1048576, 2 ),
			'peak_memory_mb'   => round( memory_get_peak_usage( true ) / 1048576, 2 ),
			'alloc_peak_mb'    => round( memory_get_peak_usage( false ) / 1048576, 2 ),
		)
	);
	exit( 0 );
}

if ( 'runner-chain' === $baton_perf_action ) {
	$step_count = isset( $baton_perf_argv[2] ) ? max( 2, (int) $baton_perf_argv[2] ) : 60;
	$pad_bytes  = isset( $baton_perf_argv[3] ) ? max( 1024, (int) $baton_perf_argv[3] ) : 524288;

	$steps = array();
	$edges = array();
	$prev  = 'input';
	for ( $i = 0; $i < $step_count; $i++ ) {
		$step_id = 's-chain-' . $i;
		$step    = array(
			'id'                  => $step_id,
			'ability'             => 'perf-eco/payload-relay',
			'input'               => array(
				'pad_bytes' => $pad_bytes,
				'step_tag'  => $step_id,
			),
			'use_previous_output' => false,
			'input_mappings'      => array(),
		);
		if ( $i > 0 ) {
			$step['input_mappings'][] = array(
				'source' => $prev,
				'path'   => 'payload',
				'target' => 'payload',
			);
		}
		$steps[] = $step;
		$edges[] = array(
			'source' => $prev,
			'target' => $step_id,
		);
		$prev    = $step_id;
	}

	$post_id = wp_insert_post(
		array(
			'post_type'   => Baton_Workflow_CPT::POST_TYPE,
			'post_status' => 'publish',
			'post_title'  => '[PERF] Headless Payload Chain',
		)
	);
	if ( is_wp_error( $post_id ) || $post_id <= 0 ) {
		fwrite( STDERR, "Failed to create temporary chain workflow.\n" );
		exit( 1 );
	}

	Baton_Workflow_CPT::save_definition(
		(int) $post_id,
		array(
			'initial_input' => array(),
			'steps'         => $steps,
			'edges'         => $edges,
		)
	);

	$mem_before = memory_get_usage( false );
	$t0         = hrtime( true );
	$result     = Baton_Workflow_Abilities::run_workflow( (int) $post_id );
	$wall_ms    = ( hrtime( true ) - $t0 ) / 1e6;

	$success = ! empty( $result['report']['success'] );
	$bytes   = is_array( $result['output'] ?? null ) ? (int) ( $result['output']['bytes'] ?? 0 ) : 0;

	wp_delete_post( (int) $post_id, true );

	baton_perf_emit(
		array(
			'steps'          => $step_count,
			'pad_bytes'      => $pad_bytes,
			'success'        => $success,
			'output_bytes'   => $bytes,
			'wall_ms'        => round( $wall_ms, 2 ),
			'heap_delta_mb'  => round( ( memory_get_usage( false ) - $mem_before ) / 1048576, 2 ),
			'peak_memory_mb' => round( memory_get_peak_usage( true ) / 1048576, 2 ),
			'alloc_peak_mb'  => round( memory_get_peak_usage( false ) / 1048576, 2 ),
		)
	);
	exit( 0 );
}

if ( 'runner-loop' === $baton_perf_action ) {
	$iterations = isset( $baton_perf_argv[2] ) ? max( 10, (int) $baton_perf_argv[2] ) : 500;

	$definition = array(
		'initial_input' => array(),
		'steps'         => array(
			array(
				'id'                  => 's-produce',
				'ability'             => 'perf-eco/item-batch',
				'input'               => array( 'count' => $iterations ),
				'use_previous_output' => false,
				'input_mappings'      => array(),
			),
			array(
				'id'                  => 's-loop',
				'ability'             => 'baton-test/rich-form',
				'input'               => array(
					'priority' => 5,
					'channel'  => 'email',
					'notify'   => true,
					'note'     => 'Batch run note',
				),
				'use_previous_output' => false,
				'loop'                => array( 'field' => 'title' ),
				'input_mappings'      => array(
					array(
						'source' => 's-produce',
						'path'   => 'items.*.title',
						'target' => 'title',
					),
				),
			),
		),
		'edges'         => array(
			array(
				'source' => 'input',
				'target' => 's-produce',
			),
			array(
				'source' => 's-produce',
				'target' => 's-loop',
			),
		),
	);

	$mem_before = memory_get_usage( false );
	$t0         = hrtime( true );
	$report     = Baton_Workflow_Runner::run( $definition, 0 );
	$wall_ms    = ( hrtime( true ) - $t0 ) / 1e6;

	$loop_count = 0;
	if ( ! empty( $report['steps'][1]['loop']['iterations'] ) ) {
		$loop_count = (int) $report['steps'][1]['loop']['iterations'];
	}

	baton_perf_emit(
		array(
			'iterations'     => $loop_count,
			'success'        => ! empty( $report['success'] ),
			'wall_ms'        => round( $wall_ms, 2 ),
			'heap_delta_mb'  => round( ( memory_get_usage( false ) - $mem_before ) / 1048576, 2 ),
			'peak_memory_mb' => round( memory_get_peak_usage( true ) / 1048576, 2 ),
			'alloc_peak_mb'  => round( memory_get_peak_usage( false ) / 1048576, 2 ),
		)
	);
	exit( 0 );
}

if ( 'viewer-request' === $baton_perf_action ) {
	$workflow_id = isset( $baton_perf_argv[2] ) ? (int) $baton_perf_argv[2] : 0;
	$format      = isset( $baton_perf_argv[3] ) ? (string) $baton_perf_argv[3] : '';
	if ( $workflow_id <= 0 ) {
		fwrite( STDERR, "Missing workflow_id.\n" );
		exit( 2 );
	}

	$request = new WP_REST_Request( 'GET', "/baton/v1/workflows/{$workflow_id}/viewer" );
	$request->set_param( 'id', $workflow_id );
	if ( '' !== $format ) {
		$request->set_param( 'format', $format );
	}

	$wpdb->queries = array();
	$mem_before    = memory_get_usage( false );
	$t0            = hrtime( true );

	$response = Baton_Rest_Controller::handle_viewer( $request );
	$data     = $response instanceof WP_REST_Response ? $response->get_data() : array();
	$json     = (string) wp_json_encode( $data );

	$wall_ms  = ( hrtime( true ) - $t0 ) / 1e6;
	$gzip     = function_exists( 'gzencode' ) ? gzencode( $json, 6 ) : $json;
	$queries  = is_array( $wpdb->queries ) ? count( $wpdb->queries ) : 0;
	$run_cnt  = is_array( $data['runs'] ?? null ) ? count( $data['runs'] ) : 0;

	baton_perf_emit(
		array(
			'workflow_id'      => $workflow_id,
			'runs_returned'    => $run_cnt,
			'wall_ms'          => round( $wall_ms, 2 ),
			'sql_queries'      => $queries,
			'response_raw_kb'  => round( strlen( $json ) / 1024, 2 ),
			'response_gzip_kb' => round( ( is_string( $gzip ) ? strlen( $gzip ) : strlen( $json ) ) / 1024, 2 ),
			'heap_delta_mb'    => round( ( memory_get_usage( false ) - $mem_before ) / 1048576, 2 ),
			'peak_memory_mb'   => round( memory_get_peak_usage( true ) / 1048576, 2 ),
			'alloc_peak_mb'    => round( memory_get_peak_usage( false ) / 1048576, 2 ),
		)
	);
	exit( 0 );
}

fwrite( STDERR, "Unknown action: {$baton_perf_action}\n" );
exit( 2 );
