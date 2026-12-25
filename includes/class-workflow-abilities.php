<?php
/**
 * Registers saved workflows as Abilities API abilities.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Exposes each baton_workflow as baton/workflow-{post_id}.
 */
final class Baton_Workflow_Abilities {

	public const ABILITY_PREFIX = 'baton/workflow-';

	public const CATEGORY = 'baton-workflows';

	/**
	 * Maximum nested workflow recursion depth during output schema inference.
	 */
	private const MAX_SCHEMA_DEPTH = 10;

	/**
	 * Register hooks.
	 */
	public static function register(): void {
		add_action( 'wp_abilities_api_categories_init', array( self::class, 'register_category' ) );
		add_action( 'wp_abilities_api_init', array( self::class, 'register_all_workflows' ), 20 );
		add_action( 'save_post_' . Baton_Workflow_CPT::POST_TYPE, array( self::class, 'on_workflow_saved' ), 20, 2 );
		add_action( 'trashed_post', array( self::class, 'on_workflow_deleted' ) );
		add_action( 'before_delete_post', array( self::class, 'on_workflow_deleted' ) );
	}

	/**
	 * Register the Baton workflows category.
	 */
	public static function register_category(): void {
		wp_register_ability_category(
			self::CATEGORY,
			array(
				'label'       => __( 'Baton Workflows', 'baton' ),
				'description' => __( 'Composed workflows built from other abilities.', 'baton' ),
			)
		);
	}

	/**
	 * Register abilities for all published workflows.
	 */
	public static function register_all_workflows(): void {
		$posts = get_posts(
			array(
				'post_type'              => Baton_Workflow_CPT::POST_TYPE,
				'post_status'            => 'publish',
				'posts_per_page'         => -1,
				'no_found_rows'          => true,
				'update_post_term_cache' => false,
				'update_post_meta_cache' => true,
			)
		);

		foreach ( $posts as $post ) {
			if ( $post instanceof WP_Post ) {
				self::register_workflow_ability_for_post( $post );
			}
		}
	}

	/**
	 * Re-register when a workflow is saved.
	 *
	 * @param int     $post_id Post ID.
	 * @param WP_Post $post    Post object.
	 */
	public static function on_workflow_saved( int $post_id, WP_Post $post ): void {
		if ( 'publish' !== $post->post_status ) {
			self::unregister_workflow_ability( $post_id );
			return;
		}

		self::register_workflow_ability_for_post( $post );
	}

	/**
	 * Unregister when a workflow is deleted or trashed.
	 *
	 * @param int $post_id Post ID.
	 */
	public static function on_workflow_deleted( int $post_id ): void {
		$post = get_post( $post_id );
		if ( ! $post || Baton_Workflow_CPT::POST_TYPE !== $post->post_type ) {
			return;
		}

		self::unregister_workflow_ability( $post_id );
	}

	/**
	 * Ability name for a workflow post.
	 *
	 * @param int $post_id Workflow post ID.
	 * @return string
	 */
	public static function get_ability_name( int $post_id ): string {
		return self::ABILITY_PREFIX . $post_id;
	}

	/**
	 * Parse workflow post ID from a baton/workflow-{id} ability name.
	 *
	 * @param string $ability_name Ability name.
	 * @return int|null Post ID or null.
	 */
	public static function parse_workflow_ability_id( string $ability_name ): ?int {
		if ( 0 !== strpos( $ability_name, self::ABILITY_PREFIX ) ) {
			return null;
		}

		$suffix = substr( $ability_name, strlen( self::ABILITY_PREFIX ) );
		if ( 1 !== preg_match( '/^[1-9]\d*$/', $suffix ) ) {
			return null;
		}

		return (int) $suffix;
	}

	/**
	 * Register one workflow as an ability.
	 *
	 * @param int $post_id Workflow post ID.
	 */
	public static function register_workflow_ability( int $post_id ): void {
		$post = get_post( $post_id );
		if ( ! $post instanceof WP_Post ) {
			return;
		}

		self::register_workflow_ability_for_post( $post );
	}

	/**
	 * Register one workflow post as an ability without redundant post fetches.
	 *
	 * @param WP_Post $post Workflow post object.
	 */
	private static function register_workflow_ability_for_post( WP_Post $post ): void {
		if ( Baton_Workflow_CPT::POST_TYPE !== $post->post_type || 'publish' !== $post->post_status ) {
			return;
		}

		$post_id = (int) $post->ID;
		$name    = self::get_ability_name( $post_id );

		if ( wp_has_ability( $name ) ) {
			wp_unregister_ability( $name );
		}

		$args = array(
			'label'               => $post->post_title,
			'description'         => '' !== $post->post_excerpt ? $post->post_excerpt : sprintf(
				/* translators: %d: workflow post ID */
				__( 'Baton workflow #%d', 'baton' ),
				$post_id
			),
			'category'            => self::CATEGORY,
			'input_schema'        => self::get_input_schema(),
			'output_schema'       => self::get_output_schema( $post_id ),
			'execute_callback'    => static function ( $input = null ) use ( $post_id ) {
				return self::execute_workflow_ability( $post_id, $input );
			},
			'permission_callback' => static function (): bool {
				return current_user_can( 'manage_options' );
			},
			'meta'                => array(
				'annotations'  => array(
					'readonly'    => false,
					// Fail-safe default (mirrors MCP destructiveHint): workflows
					// can chain arbitrary mutating/deleting abilities; keeping
					// idempotent=false keeps core's REST run route POST-only.
					'destructive' => true,
					'idempotent'  => false,
				),
				// Per-workflow opt-in (B2): core's abilities REST routes
				// 404 anything without show_in_rest, so unexposed
				// workflows are invisible and unrunnable externally.
				'show_in_rest' => Baton_Workflow_CPT::has_surface(
					$post_id,
					Baton_Workflow_CPT::SURFACE_REST
				),
			),
		);

		// WP 7.2+: declare the static per-call capability so permission-aware
		// discovery (has_required_capabilities) can list or hide workflow
		// abilities without running callbacks. The permission_callback above
		// stays the enforced check on every supported version (WP 6.9 floor;
		// on 6.9–7.1 an unknown registration arg is a doing-it-wrong notice).
		if ( Baton_Utility_Abilities::supports_required_capabilities() ) {
			$args['required_capabilities'] = array( 'manage_options' );
		}

		wp_register_ability( $name, $args );
	}

	/**
	 * Unregister a workflow ability.
	 *
	 * @param int $post_id Workflow post ID.
	 */
	public static function unregister_workflow_ability( int $post_id ): void {
		$name = self::get_ability_name( $post_id );
		if ( wp_has_ability( $name ) ) {
			wp_unregister_ability( $name );
		}
	}

	/**
	 * Default input schema for workflow abilities.
	 *
	 * @return array<string, mixed>
	 */
	public static function get_input_schema(): array {
		return array(
			'type'                 => 'object',
			'additionalProperties' => true,
			'description'          => __( 'Optional workflow-level input merged into the first step.', 'baton' ),
		);
	}

	/**
	 * Output schema for a workflow ability: inferred from its terminal (sink)
	 * step(s).
	 *
	 * - 1 terminal (sink) step: inherits that step's output schema directly.
	 * - >1 terminal (sink) steps: object schema with per-sink properties keyed
	 *   by `step_id`.
	 *
	 * The same schema the registered ability advertises, exposed for
	 * serialization boundaries that need to honor it — e.g. the MCP tool
	 * handler prepares its JSON result against this schema on WP 7.2+
	 * (wp_prepare_json_value_for_client), matching what core's abilities
	 * REST run route serves.
	 *
	 * @param int $post_id Workflow post ID.
	 * @return array<string, mixed>
	 */
	public static function get_output_schema( int $post_id ): array {
		$cache = array();
		return self::infer_output_schema( Baton_Workflow_CPT::get_definition( $post_id ), array( $post_id ), $cache, 0 );
	}

	/**
	 * Infer output schema from the workflow's terminal (sink) step(s).
	 *
	 * @param array<string, mixed>             $definition  Workflow definition.
	 * @param array<int, int>                  $visited_ids Workflow post IDs already visited (cycle guard).
	 * @param array<int, array<string, mixed>> $cache       Memoized output schemas keyed by workflow post ID.
	 * @param int                              $depth       Current nesting depth.
	 * @return array<string, mixed>
	 */
	private static function infer_output_schema( array $definition, array $visited_ids = array(), array &$cache = array(), int $depth = 0 ): array {
		$fallback = array(
			'type'                 => 'object',
			'additionalProperties' => true,
		);

		if ( $depth >= self::MAX_SCHEMA_DEPTH ) {
			return $fallback;
		}

		$steps = $definition['steps'] ?? array();
		if ( empty( $steps ) || ! is_array( $steps ) ) {
			return $fallback;
		}

		$graph = Baton_Workflow_Graph::analyze( $definition );
		if ( $graph['has_cycle'] ) {
			return $fallback;
		}

		$sinks = $graph['sinks'];
		if ( empty( $sinks ) ) {
			return $fallback;
		}

		if ( 1 === count( $sinks ) ) {
			$sink_index = $graph['index_by_id'][ $sinks[0] ] ?? null;
			$sink_step  = null !== $sink_index && is_array( $steps[ $sink_index ] ?? null )
				? $steps[ $sink_index ]
				: null;

			return self::infer_step_output_schema( $sink_step, $visited_ids, $cache, $depth );
		}

		$properties = array();
		foreach ( $sinks as $sink_id ) {
			$sink_index             = $graph['index_by_id'][ $sink_id ] ?? null;
			$sink_step              = null !== $sink_index && is_array( $steps[ $sink_index ] ?? null )
				? $steps[ $sink_index ]
				: null;
			$properties[ $sink_id ] = self::infer_step_output_schema( $sink_step, $visited_ids, $cache, $depth );
		}

		return array(
			'type'       => 'object',
			'properties' => $properties,
		);
	}

	/**
	 * Infer the output schema for a single step definition.
	 *
	 * @param array<string, mixed>|null        $step        Step definition.
	 * @param array<int, int>                  $visited_ids Visited nested workflow IDs.
	 * @param array<int, array<string, mixed>> $cache       Memoized output schemas keyed by workflow post ID.
	 * @param int                              $depth       Current nesting depth.
	 * @return array<string, mixed>
	 */
	private static function infer_step_output_schema( ?array $step, array $visited_ids, array &$cache, int $depth ): array {
		$fallback = array(
			'type'                 => 'object',
			'additionalProperties' => true,
		);

		$slug = is_array( $step ) && isset( $step['ability'] ) ? (string) $step['ability'] : '';
		if ( '' === $slug ) {
			return $fallback;
		}

		$step_schema = $fallback;
		$resolved    = false;
		$nested_id   = self::parse_workflow_ability_id( $slug );
		if ( null !== $nested_id ) {
			if ( in_array( $nested_id, $visited_ids, true ) || $depth + 1 >= self::MAX_SCHEMA_DEPTH ) {
				$resolved = true;
			} elseif ( isset( $cache[ $nested_id ] ) ) {
				$step_schema = $cache[ $nested_id ];
				$resolved    = true;
			} else {
				$nested_post = get_post( $nested_id );
				if ( $nested_post && Baton_Workflow_CPT::POST_TYPE === $nested_post->post_type && 'publish' === $nested_post->post_status ) {
					$nested_def          = Baton_Workflow_CPT::get_definition( $nested_id );
					$next_visited        = $visited_ids;
					$next_visited[]      = $nested_id;
					$nested_out          = self::infer_output_schema( $nested_def, $next_visited, $cache, $depth + 1 );
					$cache[ $nested_id ] = $nested_out;
					if ( ! empty( $nested_out ) ) {
						$step_schema = $nested_out;
						$resolved    = true;
					}
				} else {
					$resolved = true;
				}
			}
		}

		if ( ! $resolved ) {
			$ability = wp_get_ability( $slug );
			if ( $ability ) {
				$schema = $ability->get_output_schema();
				if ( ! empty( $schema ) ) {
					$step_schema = $schema;
				}
			}
		}

		$loop_field = '';
		if ( is_array( $step ) && isset( $step['loop'] ) && is_array( $step['loop'] ) && isset( $step['loop']['field'] ) ) {
			$loop_field = Baton_Input_Mapper::sanitize_field_name( (string) $step['loop']['field'] );
		}

		if ( '' !== $loop_field ) {
			return array(
				'type'  => 'array',
				'items' => $step_schema,
			);
		}

		return $step_schema;
	}

	/**
	 * Execute a saved workflow for a Baton-calling channel.
	 *
	 * Shared pre/post run semantics for every channel that funnels into the
	 * runner with a caller input override: sanitize the input into
	 * initial_input, run, and resolve the success payload (single-sink output
	 * directly, or `{ [step_id]: output }` map for multi-sink workflows).
	 * Callers handle channel-specific concerns around this (e.g. external-run
	 * log rows, WP_Error wrapping).
	 *
	 * @param int   $post_id Workflow post ID.
	 * @param mixed $input   Optional workflow input.
	 * @return array{report: array<string, mixed>, output: mixed} Runner report plus terminal workflow output (null when nothing ran).
	 */
	public static function run_workflow( int $post_id, $input = null ): array {
		$definition = Baton_Workflow_CPT::get_definition( $post_id );

		if ( $input instanceof stdClass ) {
			$input = get_object_vars( $input );
		}

		if ( is_array( $input ) && ! empty( $input ) ) {
			$definition['initial_input'] = Baton_Input_Sanitizer::sanitize_input_array( $input );
		}

		$report = Baton_Workflow_Runner::run(
			$definition,
			$post_id,
			array(),
			array( 'include_step_payloads' => false )
		);
		$output = Baton_Workflow_Runner::extract_workflow_output( $report, $definition );

		return array(
			'report' => $report,
			'output' => $output,
		);
	}

	/**
	 * Execute callback for a registered workflow ability.
	 *
	 * When the execution arrived through core's Abilities REST run route
	 * (the per-workflow "rest" exposure surface), a saved-values log row is
	 * appended for the run — additive only, the report/result is unchanged.
	 *
	 * @param int   $post_id Workflow post ID.
	 * @param mixed $input   Optional workflow input.
	 * @return mixed|WP_Error
	 */
	public static function execute_workflow_ability( int $post_id, $input = null ) {
		$is_rest = Baton_External_Execution::is_rest_triggered( self::get_ability_name( $post_id ) );
		$post    = get_post( $post_id );

		if (
			! $post
			|| Baton_Workflow_CPT::POST_TYPE !== $post->post_type
			|| 'publish' !== $post->post_status
			|| ( $is_rest && ! Baton_Workflow_CPT::has_surface( $post_id, Baton_Workflow_CPT::SURFACE_REST ) )
		) {
			return new WP_Error(
				'baton_workflow_not_found',
				__( 'Workflow not found.', 'baton' )
			);
		}

		$result = self::run_workflow( $post_id, $input );
		$report = $result['report'];

		if ( $is_rest ) {
			Baton_External_Execution::log_run( Baton_Workflow_CPT::SURFACE_REST, $post_id, $input, $report );
		}

		if ( ! $report['success'] ) {
			return new WP_Error(
				'baton_workflow_failed',
				$report['error'] ?? __( 'Workflow failed.', 'baton' )
			);
		}

		return $result['output'];
	}
}
