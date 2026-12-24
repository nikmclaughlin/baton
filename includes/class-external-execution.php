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
 * try/finally block while tagging the WP_REST_Request object's attributes and
 * tracking it via WeakReference (with a shutdown reset as belt-and-braces).
 * That guarantees immediate cleanup even if an exception or Error escapes
 * mid-dispatch, avoids spl_object_id() reuse hazards, and keeps concurrent or
 * nested internal dispatches isolated.
 *
 * Baton-owned channels that call the runner directly (B3: WP-CLI's
 * `wp baton run`, B4: MCP tool calls whose tool handler Baton itself
 * registered with the WordPress MCP Adapter) log through the public
 * log_*_run() methods instead — no dispatch observation needed because the
 * executing code is Baton's own. The admin-scope Command Palette trigger
 * (trigger "palette" on the baton/v1 run endpoint) rides the same
 * explicit-log path with its own label.
 */
final class Baton_External_Execution {

	/**
	 * Core REST route for the Abilities run endpoint. The ability name may
	 * itself contain slashes (baton/workflow-{post_id}).
	 */
	private const RUN_ROUTE_PATTERN = '#^wp-abilities/v1/abilities/(?P<name>[a-zA-Z0-9\-\/]+?)/run$#';

	/**
	 * WP_REST_Request attribute key storing the matched workflow ability name
	 * while the request is executing under the core Abilities run route.
	 */
	public const REQUEST_ATTRIBUTE = '_baton_external_rest_ability';

	/**
	 * Weak references to WP_REST_Request objects currently executing under
	 * the core Abilities run route, keyed by monotonic dispatch token.
	 *
	 * The marker itself lives on each WP_REST_Request's attributes; holding
	 * only WeakReferences avoids spl_object_id() reuse hazards and ensures
	 * markers die automatically with their request object.
	 *
	 * @var array<int, WeakReference<WP_REST_Request>>
	 */
	private static $active_requests = array();

	/**
	 * Monotonic dispatch token counter so concurrent or nested dispatches
	 * never collide on array keys.
	 *
	 * @var int
	 */
	private static $next_token = 0;

	/**
	 * Register hooks.
	 */
	public static function register(): void {
		add_filter( 'rest_dispatch_request', array( self::class, 'dispatch_rest_ability' ), PHP_INT_MAX, 4 );
		add_action( 'shutdown', array( self::class, 'reset' ) );
	}

	/**
	 * Execute a matched Baton workflow ability's core REST run handler while
	 * marking the WP_REST_Request object in a try/finally block.
	 *
	 * Runs late on `rest_dispatch_request` so earlier filters (caching,
	 * halting, auth wrappers) can short-circuit first. Marking on the
	 * request's own attributes inside try/finally guarantees immediate
	 * cleanup even if an exception or Error escapes mid-dispatch (where
	 * WP_REST_Server::dispatch() skips both rest_request_after_callbacks
	 * and popping its internal $dispatching_requests reference).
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

		$attributes         = $request->get_attributes();
		$had_attribute      = array_key_exists( self::REQUEST_ATTRIBUTE, $attributes );
		$previous_attribute = $had_attribute ? $attributes[ self::REQUEST_ATTRIBUTE ] : null;

		$attributes[ self::REQUEST_ATTRIBUTE ] = $ability_name;
		$request->set_attributes( $attributes );

		$token                           = ++self::$next_token;
		self::$active_requests[ $token ] = WeakReference::create( $request );

		try {
			$result = call_user_func( $handler['callback'], $request );
		} finally {
			unset( self::$active_requests[ $token ] );

			$current_attributes = $request->get_attributes();
			if ( $had_attribute ) {
				$current_attributes[ self::REQUEST_ATTRIBUTE ] = $previous_attribute;
			} else {
				unset( $current_attributes[ self::REQUEST_ATTRIBUTE ] );
			}
			$request->set_attributes( $current_attributes );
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
		foreach ( self::$active_requests as $token => $ref ) {
			$request = $ref->get();

			if ( ! $request instanceof WP_REST_Request ) {
				unset( self::$active_requests[ $token ] );
				continue;
			}

			$attributes = $request->get_attributes();
			if ( isset( $attributes[ self::REQUEST_ATTRIBUTE ] ) && $ability_name === $attributes[ self::REQUEST_ATTRIBUTE ] ) {
				return true;
			}
		}

		return false;
	}

	/**
	 * Clear any active REST dispatch markers (belt-and-braces shutdown guard).
	 */
	public static function reset(): void {
		foreach ( self::$active_requests as $ref ) {
			$request = $ref->get();
			if ( ! $request instanceof WP_REST_Request ) {
				continue;
			}

			$attributes = $request->get_attributes();
			if ( array_key_exists( self::REQUEST_ATTRIBUTE, $attributes ) ) {
				unset( $attributes[ self::REQUEST_ATTRIBUTE ] );
				$request->set_attributes( $attributes );
			}
		}

		self::$active_requests = array();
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
	 * Log an externally triggered (core REST) run as a saved-values log row.
	 *
	 * Additive only: the run report the caller receives is not reshaped and
	 * write failures are ignored (the run result still reaches the caller).
	 * Admin-scoped input is stored sanitized like the run panel does.
	 *
	 * @param int                  $post_id Workflow post ID.
	 * @param mixed                $input   Caller input.
	 * @param array<string, mixed> $report  Runner report (run_id, success, error…).
	 */
	public static function log_rest_run( int $post_id, $input, array $report ): void {
		self::log_trigger_run( Baton_Workflow_CPT::SURFACE_REST, __( 'External run', 'baton' ), $post_id, $input, $report );

		Baton_Telemetry::on_workflow_run( 'rest', $report );
	}

	/**
	 * Log a WP-CLI (`wp baton run`) run as a saved-values log row.
	 *
	 * B3: the CLI command calls the runner directly (no REST dispatch), so
	 * the CLI channel logs through this explicit path using the same row
	 * shape as REST external runs — value = { trigger, success, input,
	 * error? }, label "External run". Write failures are silent, same as
	 * the REST path: the run result still reaches the CLI caller.
	 *
	 * @param int                  $post_id Workflow post ID.
	 * @param mixed                $input   Caller input.
	 * @param array<string, mixed> $report  Runner report (run_id, success, error…).
	 */
	public static function log_cli_run( int $post_id, $input, array $report ): void {
		self::log_trigger_run( Baton_Workflow_CPT::SURFACE_CLI, __( 'External run', 'baton' ), $post_id, $input, $report );

		Baton_Telemetry::on_workflow_run( 'cli', $report );
	}

	/**
	 * Log an MCP tool-call run as a saved-values log row.
	 *
	 * B4: runs arrive through the WordPress MCP Adapter as tools/call
	 * invocations of the per-workflow tools Baton registers on the
	 * adapter's default server. Baton's own tool handler executes the
	 * workflow, so this channel logs through the explicit path (same row
	 * shape as REST/CLI external runs; the adapter — not Baton — owns the
	 * JSON-RPC surface around it). Write failures are silent, same as the
	 * other channel paths: the run result still reaches the MCP caller.
	 *
	 * @param int                  $post_id Workflow post ID.
	 * @param mixed                $input   Caller input (tool call arguments).
	 * @param array<string, mixed> $report  Runner report (run_id, success, error…).
	 */
	public static function log_mcp_run( int $post_id, $input, array $report ): void {
		self::log_trigger_run( Baton_Workflow_CPT::SURFACE_MCP, __( 'MCP run', 'baton' ), $post_id, $input, $report );

		Baton_Telemetry::on_workflow_run( 'mcp', $report );
	}

	/**
	 * Log a Command Palette run as a saved-values log row.
	 *
	 * The palette is the admin user acting from the admin UI, not an
	 * external channel — no surface-map involvement. admin-run.js tags
	 * palette-triggered runs with `trigger: "palette"` on the baton/v1 run
	 * endpoint and Baton_Rest_Controller logs them here, using the same row
	 * shape as the channel logs but a distinct label so the viewer shows
	 * the origin ("Palette run"). Write failures are silent, same as the
	 * channel paths.
	 *
	 * @param int                  $post_id Workflow post ID.
	 * @param mixed                $input   Effective run input (the saved initial input).
	 * @param array<string, mixed> $report  Runner report (run_id, success, error…).
	 */
	public static function log_palette_run( int $post_id, $input, array $report ): void {
		self::log_trigger_run( 'palette', __( 'Palette run', 'baton' ), $post_id, $input, $report );
	}

	/**
	 * Shared trigger-run log-row writer (REST/CLI/MCP channels + palette today).
	 *
	 * @param string               $trigger Channel/trigger slug ('rest', 'cli', 'mcp', 'palette').
	 * @param string               $label   Row label ("External run", "Palette run", "MCP run").
	 * @param int                  $post_id Workflow post ID.
	 * @param mixed                $input   Caller input.
	 * @param array<string, mixed> $report  Runner report (run_id, success, error…).
	 */
	private static function log_trigger_run( string $trigger, string $label, int $post_id, $input, array $report ): void {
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
	}
}
