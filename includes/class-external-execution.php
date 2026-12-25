<?php
/**
 * External workflow execution via core's Abilities REST route.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Distinguishes runs that arrive through core's Abilities run route
 * (wp-abilities/v1/abilities/{name}/run) from Baton's own admin surfaces
 * (the baton/v1 run endpoint and the runner's nested-workflow path, both of
 * which call Baton_Workflow_Runner::run() directly and never go through the
 * ability's execute callback), and writes a saved-values log row for every
 * such run.
 *
 * The REST channel is observed (core owns the run controller): a late
 * rest_dispatch_request filter executes core's matched run callback inside a
 * try/finally block while incrementing a ref-counted active-ability map (with
 * a shutdown reset as belt-and-braces). That guarantees immediate cleanup even
 * if an exception or Error escapes mid-dispatch and keeps nested internal
 * dispatches isolated.
 *
 * Baton-owned channels that call the runner directly (WP-CLI's `wp baton run`
 * and MCP tool calls registered with the WordPress MCP Adapter) log through
 * `log_run()` instead, as does the admin Command Palette (`trigger: "palette"`
 * on the `baton/v1` run endpoint).
 */
final class Baton_External_Execution {

	/**
	 * Core REST route for the Abilities run endpoint. The ability name may
	 * itself contain slashes (baton/workflow-{post_id}). Case-insensitive to
	 * match WP_REST_Server::match_request_to_handler().
	 */
	private const RUN_ROUTE_PATTERN = '#^wp-abilities/v1/abilities/(?P<name>[a-zA-Z0-9\-\/]+?)/run$#i';

	/**
	 * Reference counts of workflow abilities currently executing under core's
	 * Abilities REST run route, keyed by ability name.
	 *
	 * @var array<string, int>
	 */
	private static $active_abilities = array();

	/**
	 * Register hooks.
	 */
	public static function register(): void {
		add_filter( 'rest_dispatch_request', array( self::class, 'dispatch_rest_ability' ), PHP_INT_MAX, 4 );
		add_action( 'shutdown', array( self::class, 'reset' ) );
	}

	/**
	 * Execute a matched Baton workflow ability's core REST run handler while
	 * tracking the active ability in a try/finally block.
	 *
	 * Runs late on `rest_dispatch_request` so earlier filters (caching,
	 * halting, auth wrappers) can short-circuit first. Tracking inside
	 * try/finally guarantees immediate cleanup even if an exception or Error
	 * escapes mid-dispatch.
	 *
	 * @param mixed                $dispatch_result Prior dispatch result, or null to continue.
	 * @param WP_REST_Request      $request         Request being dispatched.
	 * @param string               $route           Matched route regex.
	 * @param array<string, mixed> $handler         Matched route handler.
	 * @return mixed Dispatch result.
	 */
	public static function dispatch_rest_ability( $dispatch_result, $request, $route, $handler ) {
		if ( null !== $dispatch_result || ! $request instanceof WP_REST_Request ) {
			return $dispatch_result;
		}

		$ability_name = self::workflow_ability_name_from_route( $request );
		if ( null === $ability_name ) {
			return $dispatch_result;
		}

		if ( ! is_array( $handler ) || empty( $handler['callback'] ) || ! is_callable( $handler['callback'] ) ) {
			return $dispatch_result;
		}

		self::$active_abilities[ $ability_name ] = ( self::$active_abilities[ $ability_name ] ?? 0 ) + 1;

		try {
			$result = call_user_func( $handler['callback'], $request );
		} finally {
			if ( isset( self::$active_abilities[ $ability_name ] ) && self::$active_abilities[ $ability_name ] > 1 ) {
				--self::$active_abilities[ $ability_name ];
			} else {
				unset( self::$active_abilities[ $ability_name ] );
			}
		}

		// A null return from rest_dispatch_request tells WP_REST_Server to
		// invoke $handler['callback'] a second time; normalize null to an
		// empty response to match WP_REST_Server::respond_to_request().
		return null === $result ? rest_ensure_response( null ) : $result;
	}

	/**
	 * Whether the given ability is currently executing under the core
	 * Abilities REST run route (Baton's admin run and nested-workflow paths
	 * are never flagged).
	 *
	 * @param string $ability_name Ability name (baton/workflow-{post_id}).
	 * @return bool
	 */
	public static function is_rest_triggered( string $ability_name ): bool {
		return ! empty( self::$active_abilities[ $ability_name ] );
	}

	/**
	 * Clear any active REST dispatch markers (belt-and-braces shutdown guard).
	 */
	public static function reset(): void {
		self::$active_abilities = array();
	}

	/**
	 * Workflow ability name executed by a matched core run route, if any.
	 *
	 * @param WP_REST_Request $request Request being dispatched.
	 * @return string|null Ability name or null for other routes/abilities.
	 */
	private static function workflow_ability_name_from_route( WP_REST_Request $request ): ?string {
		$route = trim( (string) $request->get_route(), '/' );

		if ( ! preg_match( self::RUN_ROUTE_PATTERN, $route, $matches ) ) {
			return null;
		}

		$post_id = Baton_Workflow_Abilities::parse_workflow_ability_id( (string) $matches['name'] );

		if ( null === $post_id ) {
			return null;
		}

		return Baton_Workflow_Abilities::get_ability_name( $post_id );
	}

	/**
	 * Log a channel-triggered run as a saved-values log row and record
	 * external-channel telemetry when applicable.
	 *
	 * Palette runs record their own telemetry in Baton_Rest_Controller::handle_run()
	 * alongside admin runs, so telemetry is skipped for 'palette' here.
	 *
	 * @param string               $trigger Channel/trigger slug ('rest', 'cli', 'mcp', 'palette').
	 * @param int                  $post_id Workflow post ID.
	 * @param mixed                $input   Caller input.
	 * @param array<string, mixed> $report  Runner report (run_id, success, error…).
	 */
	public static function log_run( string $trigger, int $post_id, $input, array $report ): void {
		$labels = array(
			Baton_Workflow_CPT::SURFACE_REST => __( 'External run', 'baton' ),
			Baton_Workflow_CPT::SURFACE_CLI  => __( 'External run', 'baton' ),
			Baton_Workflow_CPT::SURFACE_MCP  => __( 'MCP run', 'baton' ),
			'palette'                        => __( 'Palette run', 'baton' ),
		);

		$label = $labels[ $trigger ] ?? __( 'External run', 'baton' );

		$value = array(
			'trigger' => $trigger,
			'success' => ! empty( $report['success'] ),
			'input'   => is_array( $input ) ? Baton_Input_Sanitizer::sanitize_input_array( $input ) : $input,
		);

		if ( empty( $report['success'] ) && isset( $report['error'] ) ) {
			$value['error'] = (string) $report['error'];
		}

		Baton_Saved_Values::append(
			Baton_Saved_Values::KIND_LOG,
			$post_id,
			(string) ( $report['run_id'] ?? '' ),
			$label,
			$value
		);

		if ( in_array( $trigger, Baton_Workflow_CPT::AVAILABLE_SURFACES, true ) ) {
			Baton_Telemetry::on_workflow_run( $trigger, $report );
		}
	}
}
