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
			'input_schema'        => self::get_input_schema( $post_id ),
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
	 * JSON Schema keywords safe to lift from a step ability's input schema
	 * into a derived workflow input schema.
	 *
	 * @var array<int, string>
	 */
	private const LIFTABLE_SCHEMA_KEYWORDS = array(
		'type',
		'enum',
		'const',
		'description',
		'default',
		'format',
		'minimum',
		'maximum',
		'exclusiveMinimum',
		'exclusiveMaximum',
		'multipleOf',
		'minLength',
		'maxLength',
		'pattern',
		'minItems',
		'maxItems',
		'uniqueItems',
		'items',
		'properties',
		'required',
		'additionalProperties',
	);

	/**
	 * Input schema for workflow abilities.
	 *
	 * When called without a workflow post ID (`null` or `<= 0`), returns the
	 * generic catch-all object schema for backward compatibility. When given a
	 * workflow post ID, derives the input schema from the workflow's
	 * `initial_input`, DAG root pass-through steps, `source: "initial"` input
	 * mappings, `{{initial.*}}` template tokens, and Loop Containers iterating
	 * over `initial` (recursing into nested workflows with cycle protection).
	 *
	 * @param int|null $post_id Optional workflow post ID.
	 * @return array<string, mixed>
	 */
	public static function get_input_schema( ?int $post_id = null ): array {
		if ( null === $post_id || $post_id <= 0 ) {
			return array(
				'type'                 => 'object',
				'additionalProperties' => true,
				'description'          => __( 'Optional workflow-level input merged into the first step.', 'baton' ),
			);
		}

		$cache = array();
		return self::infer_input_schema(
			Baton_Workflow_CPT::get_definition( $post_id ),
			array( $post_id ),
			$cache,
			0
		);
	}

	/**
	 * Derive step-composed safety annotations for a workflow by walking every
	 * step (including Loop Container inner steps and nested workflows).
	 *
	 * Used by MCP tool registration (`Baton_Mcp_Integration`) while keeping
	 * core REST ability annotations `POST`-safe in
	 * `register_workflow_ability_for_post()`.
	 *
	 * Rules:
	 * - `readOnlyHint`: `true` only when at least one ability step executes and
	 *   every step declares `readonly === true` (and not `destructive === true`).
	 * - `destructiveHint`: fail-safe `true` when empty, cyclic, depth-capped,
	 *   missing an ability, or any step declares `destructive === true` or lacks
	 *   explicit safety annotations (`destructive === null && readonly !== true`).
	 *   Always `false` when `readOnlyHint === true`.
	 * - `idempotentHint`: `true` only when at least one ability step executes
	 *   and every step declares `idempotent === true` (or `readonly === true`
	 *   without explicitly declaring `idempotent === false`).
	 * - `openWorldHint`: included when declared (`true` if any step declares
	 *   `open_world === true`; `false` if every step declares `open_world === false`).
	 *
	 * @param int $post_id Workflow post ID.
	 * @return array<string, bool>
	 */
	public static function get_derived_annotations( int $post_id ): array {
		$cache = array();
		return self::infer_annotations(
			Baton_Workflow_CPT::get_definition( $post_id ),
			array( $post_id ),
			$cache,
			0
		);
	}

	/**
	 * Infer workflow input schema from a normalized workflow definition.
	 *
	 * @param array<string, mixed>             $definition  Workflow definition.
	 * @param array<int, int>                  $visited_ids Workflow post IDs already visited (cycle guard).
	 * @param array<int, array<string, mixed>> $cache       Memoized input schemas keyed by workflow post ID.
	 * @param int                              $depth       Current recursion depth.
	 * @return array<string, mixed>
	 */
	private static function infer_input_schema(
		array $definition,
		array $visited_ids = array(),
		array &$cache = array(),
		int $depth = 0
	): array {
		$open_fallback = array(
			'type'                 => 'object',
			'properties'           => array(),
			'additionalProperties' => true,
		);

		if ( $depth >= self::MAX_SCHEMA_DEPTH ) {
			return $open_fallback;
		}

		$definition = Baton_Workflow_CPT::migrate_legacy_loops( $definition );
		$steps      = $definition['steps'] ?? array();
		if ( ! is_array( $steps ) || empty( $steps ) ) {
			return array(
				'type'                 => 'object',
				'properties'           => array(),
				'additionalProperties' => false,
				'description'          => __( 'This workflow does not accept input parameters.', 'baton' ),
			);
		}

		$graph = Baton_Workflow_Graph::analyze( $definition );
		if ( $graph['has_cycle'] ) {
			return $open_fallback;
		}

		$initial_input = is_array( $definition['initial_input'] ?? null ) ? $definition['initial_input'] : array();
		$properties    = array();
		$priorities    = array();
		$required_keys = array();
		$is_open       = false;

		foreach ( $graph['order'] as $step_id ) {
			$index = $graph['index_by_id'][ $step_id ] ?? null;
			$step  = null !== $index && is_array( $steps[ $index ] ?? null ) ? $steps[ $index ] : null;
			if ( null === $step ) {
				continue;
			}

			if ( Baton_Workflow_CPT::is_loop_container( $step ) ) {
				self::collect_loop_container_input_schema(
					$step,
					$initial_input,
					$visited_ids,
					$cache,
					$depth,
					$properties,
					$priorities,
					$is_open
				);
				continue;
			}

			$has_input_edge = ! empty( $graph['has_input_edge'][ $step_id ] );
			self::collect_ability_step_input_schema(
				$step,
				$has_input_edge,
				$initial_input,
				$visited_ids,
				$cache,
				$depth,
				$properties,
				$priorities,
				$required_keys,
				$is_open
			);
		}

		// Lift saved initial_input keys (priority 2) without overwriting
		// richer ability-derived schemas (priority 3); attach defaults where missing.
		if ( ! empty( $initial_input ) && ! self::is_sequential_array( $initial_input ) ) {
			foreach ( $initial_input as $key => $val ) {
				$key_str = (string) $key;
				if ( '' === $key_str ) {
					continue;
				}
				$inferred = self::infer_schema_from_value( $val, 0 );
				self::merge_property_at_path(
					$properties,
					$priorities,
					$key_str,
					$inferred,
					2,
					$val
				);
			}
		}

		if ( empty( $properties ) && ! $is_open ) {
			return array(
				'type'                 => 'object',
				'properties'           => array(),
				'additionalProperties' => false,
				'description'          => __( 'This workflow does not accept input parameters.', 'baton' ),
			);
		}

		$schema = array(
			'type'                 => 'object',
			'properties'           => $properties,
			'additionalProperties' => $is_open,
		);

		$clean_required = array();
		foreach ( array_keys( $required_keys ) as $req_key ) {
			if ( isset( $properties[ $req_key ] ) && ! array_key_exists( $req_key, $initial_input ) ) {
				$clean_required[] = $req_key;
			}
		}
		if ( ! empty( $clean_required ) ) {
			$schema['required'] = $clean_required;
		}

		return $schema;
	}

	/**
	 * Collect workflow-level input schema contributions from a Loop Container.
	 *
	 * @param array<string, mixed>             $container     Loop Container definition.
	 * @param array<string, mixed>             $initial_input Saved initial_input map.
	 * @param array<int, int>                  $visited_ids   Visited nested workflow IDs.
	 * @param array<int, array<string, mixed>> $cache         Memoized nested input schemas.
	 * @param int                              $depth         Current recursion depth.
	 * @param array<string, mixed>             $properties    Workflow properties accumulator (by-reference).
	 * @param array<string, int>               $priorities    Path priority map (by-reference).
	 * @param bool                             $is_open       Whether workflow accepts open additionalProperties (by-reference).
	 */
	private static function collect_loop_container_input_schema(
		array $container,
		array $initial_input,
		array $visited_ids,
		array &$cache,
		int $depth,
		array &$properties,
		array &$priorities,
		bool &$is_open
	): void {
		$inner_steps = isset( $container['steps'] ) && is_array( $container['steps'] ) ? $container['steps'] : array();
		$loop_cfg    = isset( $container['loop'] ) && is_array( $container['loop'] ) ? $container['loop'] : array();
		$loop_source = isset( $loop_cfg['source'] ) && is_string( $loop_cfg['source'] ) ? $loop_cfg['source'] : 'previous';

		if ( 'initial' === $loop_source ) {
			$loop_path = isset( $loop_cfg['path'] ) ? Baton_Input_Mapper::sanitize_path( (string) $loop_cfg['path'] ) : '$';
			if ( '' === $loop_path || '$' === $loop_path ) {
				$is_open = true;
			} else {
				$array_schema = array( 'type' => 'array' );
				$item_schema  = self::infer_loop_item_schema( $inner_steps, $visited_ids, $cache, $depth );
				if ( ! empty( $item_schema ) ) {
					$array_schema['items'] = $item_schema;
				}
				self::merge_property_at_path( $properties, $priorities, $loop_path, $array_schema, 3 );
			}
		}

		// Inner steps never auto-merge initial_input (`merge_initial_input: false`),
		// but they can explicitly reference `source: 'initial'` mappings or
		// `{{initial.*}}` templates.
		$unused_required = array();
		foreach ( $inner_steps as $inner_step ) {
			if ( ! is_array( $inner_step ) || Baton_Workflow_CPT::is_loop_container( $inner_step ) ) {
				continue;
			}
			self::collect_ability_step_input_schema(
				$inner_step,
				false,
				$initial_input,
				$visited_ids,
				$cache,
				$depth,
				$properties,
				$priorities,
				$unused_required,
				$is_open
			);
		}
	}

	/**
	 * Infer an optional JSON Schema for `loop.item` from a Loop Container's
	 * inner steps' `source: 'loop'` mappings and `{{loop.item*}}` templates.
	 *
	 * @param array<int, mixed>                $inner_steps Inner step definitions.
	 * @param array<int, int>                  $visited_ids Visited nested workflow IDs.
	 * @param array<int, array<string, mixed>> $cache       Memoized nested input schemas.
	 * @param int                              $depth       Current recursion depth.
	 * @return array<string, mixed> Inferred item schema, or empty array when unconstrained.
	 */
	private static function infer_loop_item_schema(
		array $inner_steps,
		array $visited_ids,
		array &$cache,
		int $depth
	): array {
		$whole_item_schema = array();
		$item_properties   = array();
		$item_priorities   = array();

		foreach ( $inner_steps as $inner_step ) {
			if ( ! is_array( $inner_step ) || Baton_Workflow_CPT::is_loop_container( $inner_step ) ) {
				continue;
			}

			$step_schema = self::resolve_step_ability_input_schema( $inner_step, $visited_ids, $cache, $depth );
			$is_scalar   = Baton_Input_Mapper::is_scalar_input_schema( $step_schema );
			$mappings    = isset( $inner_step['input_mappings'] ) && is_array( $inner_step['input_mappings'] )
				? $inner_step['input_mappings']
				: array();

			foreach ( $mappings as $mapping ) {
				if ( ! is_array( $mapping ) || 'loop' !== ( $mapping['source'] ?? '' ) ) {
					continue;
				}
				$path   = isset( $mapping['path'] ) ? Baton_Input_Mapper::sanitize_path( (string) $mapping['path'] ) : '';
				$target = isset( $mapping['target'] ) ? Baton_Input_Mapper::sanitize_field_name( (string) $mapping['target'] ) : '';

				$lifted = self::resolve_target_schema_fragment( $step_schema, $target, $is_scalar );
				if ( 'item' === $path ) {
					if ( empty( $whole_item_schema ) && ! empty( $lifted ) ) {
						$whole_item_schema = $lifted;
					}
				} elseif ( 0 === strpos( $path, 'item.' ) ) {
					$subpath = substr( $path, 5 );
					if ( '' !== $subpath ) {
						self::merge_property_at_path(
							$item_properties,
							$item_priorities,
							$subpath,
							! empty( $lifted ) ? $lifted : array( 'type' => 'string' ),
							! empty( $lifted ) ? 3 : 1
						);
					}
				}
			}

			// Scan static inputs for `{{loop.item.<path>}}` template tokens.
			$tokens = self::extract_template_paths_for_root( $inner_step['input'] ?? null, 'loop' );
			foreach ( $tokens as $loop_token_path ) {
				if ( 0 === strpos( $loop_token_path, 'item.' ) ) {
					$subpath = substr( $loop_token_path, 5 );
					if ( '' !== $subpath ) {
						self::merge_property_at_path(
							$item_properties,
							$item_priorities,
							$subpath,
							array( 'type' => 'string' ),
							1
						);
					}
				}
			}
		}

		if ( ! empty( $item_properties ) ) {
			return array(
				'type'       => 'object',
				'properties' => $item_properties,
			);
		}

		return $whole_item_schema;
	}

	/**
	 * Collect workflow-level input schema contributions from one ability step.
	 *
	 * @param array<string, mixed>             $step           Step definition.
	 * @param bool                             $has_input_edge Whether the step has a direct edge from `input`.
	 * @param array<string, mixed>             $initial_input  Saved initial_input map.
	 * @param array<int, int>                  $visited_ids    Visited nested workflow IDs.
	 * @param array<int, array<string, mixed>> $cache          Memoized nested input schemas.
	 * @param int                              $depth          Current recursion depth.
	 * @param array<string, mixed>             $properties     Workflow properties accumulator (by-reference).
	 * @param array<string, int>               $priorities     Path priority map (by-reference).
	 * @param array<string, bool>              $required_keys  Top-level required property set (by-reference).
	 * @param bool                             $is_open        Whether workflow accepts open additionalProperties (by-reference).
	 */
	private static function collect_ability_step_input_schema(
		array $step,
		bool $has_input_edge,
		array $initial_input,
		array $visited_ids,
		array &$cache,
		int $depth,
		array &$properties,
		array &$priorities,
		array &$required_keys,
		bool &$is_open
	): void {
		$step_schema  = self::resolve_step_ability_input_schema( $step, $visited_ids, $cache, $depth );
		$is_scalar    = Baton_Input_Mapper::is_scalar_input_schema( $step_schema );
		$static_input = $step['input'] ?? array();
		$static_array = is_array( $static_input ) ? $static_input : array();
		$mappings     = isset( $step['input_mappings'] ) && is_array( $step['input_mappings'] )
			? $step['input_mappings']
			: array();
		$has_mappings = ! empty( $mappings );

		$step_required_map = array();
		if ( isset( $step_schema['required'] ) && is_array( $step_schema['required'] ) ) {
			foreach ( $step_schema['required'] as $req_name ) {
				if ( is_string( $req_name ) && '' !== $req_name ) {
					$step_required_map[ $req_name ] = true;
				}
			}
		}

		// 1) Explicit `source: 'initial'` input mappings.
		$non_initial_targets = array();
		foreach ( $mappings as $mapping ) {
			if ( ! is_array( $mapping ) ) {
				continue;
			}
			$source = (string) ( $mapping['source'] ?? 'previous' );
			$target = isset( $mapping['target'] ) ? Baton_Input_Mapper::sanitize_field_name( (string) $mapping['target'] ) : '';
			if ( 'initial' !== $source && '' !== $target ) {
				$non_initial_targets[ $target ] = true;
			}
		}

		foreach ( $mappings as $mapping ) {
			if ( ! is_array( $mapping ) || 'initial' !== ( $mapping['source'] ?? '' ) ) {
				continue;
			}
			$source_path = isset( $mapping['path'] ) ? Baton_Input_Mapper::sanitize_path( (string) $mapping['path'] ) : '';
			$target_path = isset( $mapping['target'] ) ? Baton_Input_Mapper::sanitize_field_name( (string) $mapping['target'] ) : '';

			if ( '' === $source_path ) {
				continue;
			}

			if ( '$' === $source_path ) {
				$is_open = true;
				continue;
			}

			$lifted = self::resolve_target_schema_fragment( $step_schema, $target_path, $is_scalar );
			self::merge_property_at_path(
				$properties,
				$priorities,
				$source_path,
				! empty( $lifted ) ? $lifted : array( 'type' => 'string' ),
				! empty( $lifted ) ? 3 : 1
			);

			// Mark top-level source key required only when it directly feeds a
			// required target field that is neither statically populated nor
			// satisfied by a non-initial mapping.
			if (
				false === strpos( $source_path, '.' )
				&& '' !== $target_path
				&& false === strpos( $target_path, '.' )
				&& isset( $step_required_map[ $target_path ] )
				&& ! array_key_exists( $target_path, $static_array )
				&& ! isset( $non_initial_targets[ $target_path ] )
				&& ! array_key_exists( $source_path, $initial_input )
			) {
				$required_keys[ $source_path ] = true;
			}
		}

		// 2) `{{initial.<path>}}` template tokens inside author-written static step inputs.
		$initial_tokens = self::extract_template_paths_for_root( $static_input, 'initial' );
		foreach ( $initial_tokens as $token_path ) {
			if ( '' === $token_path || '$' === $token_path ) {
				continue;
			}
			self::merge_property_at_path(
				$properties,
				$priorities,
				$token_path,
				array( 'type' => 'string' ),
				1
			);
		}

		// 3) Root pass-through: steps connected from `input` with no explicit
		// input_mappings auto-merge `initial_input` under static step.input.
		if ( $has_input_edge && ! $has_mappings && ! $is_scalar && ! empty( $step_schema ) ) {
			$visible_props = array();
			if ( isset( $step_schema['properties'] ) && is_array( $step_schema['properties'] ) ) {
				foreach ( $step_schema['properties'] as $prop_key => $prop_schema ) {
					if ( ! is_array( $prop_schema ) || Baton_Schema_Paths::is_context_property( $prop_schema ) ) {
						continue;
					}
					$visible_props[ (string) $prop_key ] = $prop_schema;
				}
			}

			if ( ! empty( $visible_props ) ) {
				foreach ( $visible_props as $prop_key => $prop_schema ) {
					// Static step.input keys override initial_input at runtime
					// (`array_merge( $initial_input, $static )`), so statically
					// hardcoded fields are not caller-controlled workflow inputs.
					if ( array_key_exists( $prop_key, $static_array ) ) {
						continue;
					}
					$sanitized_prop = self::sanitize_lifted_schema( $prop_schema );
					self::merge_property_at_path(
						$properties,
						$priorities,
						$prop_key,
						! empty( $sanitized_prop ) ? $sanitized_prop : array( 'type' => 'string' ),
						3
					);
					if ( isset( $step_required_map[ $prop_key ] ) && ! array_key_exists( $prop_key, $initial_input ) ) {
						$required_keys[ $prop_key ] = true;
					}
				}
			} elseif ( true === ( $step_schema['additionalProperties'] ?? false ) ) {
				$is_open = true;
			}
		}
	}

	/**
	 * Resolve a step's effective input schema (recursing into nested workflows).
	 *
	 * @param array<string, mixed>             $step        Step definition.
	 * @param array<int, int>                  $visited_ids Visited nested workflow IDs.
	 * @param array<int, array<string, mixed>> $cache       Memoized nested input schemas.
	 * @param int                              $depth       Current recursion depth.
	 * @return array<string, mixed>
	 */
	private static function resolve_step_ability_input_schema(
		array $step,
		array $visited_ids,
		array &$cache,
		int $depth
	): array {
		$slug = isset( $step['ability'] ) && is_string( $step['ability'] ) ? $step['ability'] : '';
		if ( '' === $slug ) {
			return array();
		}

		$nested_id = self::parse_workflow_ability_id( $slug );
		if ( null !== $nested_id ) {
			if ( in_array( $nested_id, $visited_ids, true ) || $depth + 1 >= self::MAX_SCHEMA_DEPTH ) {
				return array(
					'type'                 => 'object',
					'additionalProperties' => true,
				);
			}
			if ( isset( $cache[ $nested_id ] ) ) {
				return $cache[ $nested_id ];
			}
			$nested_post = get_post( $nested_id );
			if ( ! $nested_post || Baton_Workflow_CPT::POST_TYPE !== $nested_post->post_type || 'publish' !== $nested_post->post_status ) {
				return array();
			}
			$nested_def          = Baton_Workflow_CPT::get_definition( $nested_id );
			$next_visited        = $visited_ids;
			$next_visited[]      = $nested_id;
			$nested_schema       = self::infer_input_schema( $nested_def, $next_visited, $cache, $depth + 1 );
			$cache[ $nested_id ] = $nested_schema;
			return $nested_schema;
		}

		$ability = wp_get_ability( $slug );
		if ( ! $ability instanceof WP_Ability ) {
			return array();
		}

		return $ability->get_input_schema();
	}

	/**
	 * Resolve a target field's sanitized schema fragment from an ability input schema.
	 *
	 * @param array<string, mixed> $step_schema Ability input schema.
	 * @param string               $target_path Dot-separated target path (or '' for scalar).
	 * @param bool                 $is_scalar   Whether the ability expects scalar input.
	 * @return array<string, mixed>
	 */
	private static function resolve_target_schema_fragment( array $step_schema, string $target_path, bool $is_scalar ): array {
		if ( empty( $step_schema ) ) {
			return array();
		}

		if ( $is_scalar || '' === $target_path ) {
			return self::sanitize_lifted_schema( $step_schema );
		}

		$segments = array_values(
			array_filter(
				explode( '.', $target_path ),
				static function ( string $seg ): bool {
					return '' !== $seg;
				}
			)
		);
		if ( empty( $segments ) ) {
			return array();
		}

		$current = $step_schema;
		foreach ( $segments as $segment ) {
			if (
				! isset( $current['properties'] )
				|| ! is_array( $current['properties'] )
				|| ! isset( $current['properties'][ $segment ] )
				|| ! is_array( $current['properties'][ $segment ] )
			) {
				return array();
			}
			$next = $current['properties'][ $segment ];
			if ( Baton_Schema_Paths::is_context_property( $next ) ) {
				return array();
			}
			$current = $next;
		}

		return self::sanitize_lifted_schema( $current );
	}

	/**
	 * Keep only standard JSON Schema keywords on a lifted schema fragment and
	 * recursively strip any `x-baton: context` sub-properties.
	 *
	 * @param array<string, mixed> $schema Raw schema fragment.
	 * @param int                  $depth  Current recursion depth.
	 * @return array<string, mixed>
	 */
	private static function sanitize_lifted_schema( array $schema, int $depth = 0 ): array {
		if ( $depth >= self::MAX_SCHEMA_DEPTH ) {
			return array();
		}

		$clean = array();
		foreach ( self::LIFTABLE_SCHEMA_KEYWORDS as $keyword ) {
			if ( ! array_key_exists( $keyword, $schema ) ) {
				continue;
			}
			$val = $schema[ $keyword ];
			if ( 'properties' === $keyword && is_array( $val ) ) {
				$clean_props = array();
				foreach ( $val as $prop_key => $prop_schema ) {
					if ( ! is_array( $prop_schema ) || Baton_Schema_Paths::is_context_property( $prop_schema ) ) {
						continue;
					}
					$clean_props[ (string) $prop_key ] = self::sanitize_lifted_schema( $prop_schema, $depth + 1 );
				}
				if ( ! empty( $clean_props ) ) {
					$clean['properties'] = $clean_props;
				}
				continue;
			}
			if ( 'items' === $keyword && is_array( $val ) ) {
				$clean['items'] = self::sanitize_lifted_schema( $val, $depth + 1 );
				continue;
			}
			if ( 'required' === $keyword && is_array( $val ) ) {
				$req = array();
				foreach ( $val as $req_item ) {
					if ( is_string( $req_item ) && '' !== $req_item ) {
						$req[] = $req_item;
					}
				}
				if ( ! empty( $req ) ) {
					$clean['required'] = $req;
				}
				continue;
			}
			$clean[ $keyword ] = $val;
		}

		if ( isset( $clean['required'], $clean['properties'] ) && is_array( $clean['required'] ) && is_array( $clean['properties'] ) ) {
			$clean['required'] = array_values(
				array_filter(
					$clean['required'],
					static function ( string $req_key ) use ( $clean ): bool {
						return isset( $clean['properties'][ $req_key ] );
					}
				)
			);
			if ( empty( $clean['required'] ) ) {
				unset( $clean['required'] );
			}
		}

		return $clean;
	}

	/**
	 * Merge a leaf schema fragment into `$properties` at a dot-separated path
	 * (supporting nested objects and `*`/numeric array wildcards) with priority
	 * conflict resolution (`3` = ability schema > `2` = saved initial_input > `1` = template fallback).
	 *
	 * @param array<string, mixed> $properties      Root properties map (by-reference).
	 * @param array<string, int>   $priorities      Path => priority map (by-reference).
	 * @param string               $dot_path        Dot-separated path (e.g. `order.id`, `items.*.sku`).
	 * @param array<string, mixed> $leaf_schema     Schema fragment to attach at the leaf.
	 * @param int                  $priority        Precedence rank (1, 2, or 3).
	 * @param mixed                $default_value   Optional default value from saved `initial_input`.
	 */
	private static function merge_property_at_path(
		array &$properties,
		array &$priorities,
		string $dot_path,
		array $leaf_schema,
		int $priority,
		$default_value = null
	): void {
		$segments = array_values(
			array_filter(
				explode( '.', $dot_path ),
				static function ( string $seg ): bool {
					return '' !== $seg;
				}
			)
		);
		if ( empty( $segments ) || count( $segments ) > Baton_Input_Mapper::MAX_PATH_SEGMENTS ) {
			return;
		}

		// Top-level property key cannot be a wildcard or numeric index.
		if ( '*' === $segments[0] || 1 === preg_match( '/^\d+$/', $segments[0] ) ) {
			return;
		}

		$has_default = func_num_args() >= 6;

		self::merge_segments_into_object_properties(
			$properties,
			$priorities,
			$segments,
			0,
			'',
			$leaf_schema,
			$priority,
			$has_default,
			$default_value
		);
	}

	/**
	 * Recursive segment merger for `merge_property_at_path()`.
	 *
	 * @param array<string, mixed> $props         Current object's `properties` map (by-reference).
	 * @param array<string, int>   $priorities    Path => priority map (by-reference).
	 * @param array<int, string>   $segments      Path segments.
	 * @param int                  $offset        Current segment index.
	 * @param string               $path_prefix   Dot-path prefix for priority lookup.
	 * @param array<string, mixed> $leaf_schema   Leaf schema fragment.
	 * @param int                  $priority      Priority rank.
	 * @param bool                 $has_default   Whether `$default_value` was provided.
	 * @param mixed                $default_value Default value to attach when missing.
	 */
	private static function merge_segments_into_object_properties(
		array &$props,
		array &$priorities,
		array $segments,
		int $offset,
		string $path_prefix,
		array $leaf_schema,
		int $priority,
		bool $has_default,
		$default_value
	): void {
		$seg       = $segments[ $offset ];
		$full_path = '' !== $path_prefix ? $path_prefix . '.' . $seg : $seg;
		$is_last   = ( count( $segments ) - 1 === $offset );

		if ( $is_last ) {
			$existing_priority = $priorities[ $full_path ] ?? 0;

			if ( ! isset( $props[ $seg ] ) || ! is_array( $props[ $seg ] ) ) {
				$props[ $seg ]            = $leaf_schema;
				$priorities[ $full_path ] = $priority;
				return;
			}

			// Preserve nested `properties` or `items` when upgrading a container node.
			$existing_props = ( isset( $props[ $seg ]['properties'] ) && is_array( $props[ $seg ]['properties'] ) )
				? $props[ $seg ]['properties']
				: null;
			$existing_items = ( isset( $props[ $seg ]['items'] ) && is_array( $props[ $seg ]['items'] ) )
				? $props[ $seg ]['items']
				: null;

			if ( $priority > $existing_priority ) {
				$merged = $leaf_schema;
				if ( null !== $existing_props ) {
					$merged['properties'] = isset( $merged['properties'] ) && is_array( $merged['properties'] )
						? array_merge( $existing_props, $merged['properties'] )
						: $existing_props;
				}
				if ( null !== $existing_items && ! isset( $merged['items'] ) && 'array' === ( $merged['type'] ?? '' ) ) {
					$merged['items'] = $existing_items;
				}
				$props[ $seg ]            = $merged;
				$priorities[ $full_path ] = $priority;
			} elseif ( $has_default && ! array_key_exists( 'default', $props[ $seg ] ) ) {
				$props[ $seg ]['default'] = $default_value;
			}

			// Deep-merge sub-properties from saved initial_input object when
			// existing node is also an object with properties.
			if (
				isset( $leaf_schema['properties'] )
				&& is_array( $leaf_schema['properties'] )
				&& isset( $props[ $seg ]['properties'] )
				&& is_array( $props[ $seg ]['properties'] )
			) {
				foreach ( $leaf_schema['properties'] as $sub_key => $sub_schema ) {
					if ( ! is_array( $sub_schema ) ) {
						continue;
					}
					$sub_key_str = (string) $sub_key;
					if ( ! isset( $props[ $seg ]['properties'][ $sub_key_str ] ) ) {
						$props[ $seg ]['properties'][ $sub_key_str ]   = $sub_schema;
						$priorities[ $full_path . '.' . $sub_key_str ] = $priority;
					} elseif (
						array_key_exists( 'default', $sub_schema )
						&& ! array_key_exists( 'default', $props[ $seg ]['properties'][ $sub_key_str ] )
					) {
						$props[ $seg ]['properties'][ $sub_key_str ]['default'] = $sub_schema['default'];
					}
				}
			}
			return;
		}

		$next_seg = $segments[ $offset + 1 ];
		$is_array = ( '*' === $next_seg || 1 === preg_match( '/^\d+$/', $next_seg ) );

		if ( $is_array ) {
			if ( ! isset( $props[ $seg ] ) || ! is_array( $props[ $seg ] ) || 'array' !== ( $props[ $seg ]['type'] ?? '' ) ) {
				$props[ $seg ] = array( 'type' => 'array' );
			}
			if ( ( $priorities[ $full_path ] ?? 0 ) < $priority ) {
				$priorities[ $full_path ] = $priority;
			}

			$after_array_offset = $offset + 2;
			if ( $after_array_offset >= count( $segments ) ) {
				// Path ended at `arr.*` or `arr.0`: leaf schema applies to `items`.
				$items_path = $full_path . '.*';
				if ( ! isset( $props[ $seg ]['items'] ) || ( $priorities[ $items_path ] ?? 0 ) < $priority ) {
					$props[ $seg ]['items']    = $leaf_schema;
					$priorities[ $items_path ] = $priority;
				}
				return;
			}

			if (
				! isset( $props[ $seg ]['items'] )
				|| ! is_array( $props[ $seg ]['items'] )
				|| ! isset( $props[ $seg ]['items']['properties'] )
				|| ! is_array( $props[ $seg ]['items']['properties'] )
			) {
				$props[ $seg ]['items'] = array(
					'type'       => 'object',
					'properties' => array(),
				);
			}

			self::merge_segments_into_object_properties(
				$props[ $seg ]['items']['properties'],
				$priorities,
				$segments,
				$after_array_offset,
				$full_path . '.*',
				$leaf_schema,
				$priority,
				$has_default,
				$default_value
			);
			return;
		}

		// Intermediate object segment.
		if (
			! isset( $props[ $seg ] )
			|| ! is_array( $props[ $seg ] )
			|| ! isset( $props[ $seg ]['properties'] )
			|| ! is_array( $props[ $seg ]['properties'] )
		) {
			$props[ $seg ] = array(
				'type'       => 'object',
				'properties' => array(),
			);
		}
		if ( ( $priorities[ $full_path ] ?? 0 ) < $priority ) {
			$priorities[ $full_path ] = $priority;
		}

		self::merge_segments_into_object_properties(
			$props[ $seg ]['properties'],
			$priorities,
			$segments,
			$offset + 1,
			$full_path,
			$leaf_schema,
			$priority,
			$has_default,
			$default_value
		);
	}

	/**
	 * Extract unescaped dot paths referenced by `{{<root>.<path>}}` template
	 * tokens anywhere inside a static input value.
	 *
	 * @param mixed  $input Static input value.
	 * @param string $root  Template root to match (`'initial'` or `'loop'`).
	 * @param int    $depth Current recursion depth.
	 * @return array<int, string>
	 */
	private static function extract_template_paths_for_root( $input, string $root, int $depth = 0 ): array {
		$paths = array();
		self::extract_template_paths_into( $input, $root, $depth, $paths );
		return $paths;
	}

	/**
	 * Internal recursive collector for `extract_template_paths_for_root()`.
	 *
	 * @param mixed              $input Static input value.
	 * @param string             $root  Template root to match.
	 * @param int                $depth Current recursion depth.
	 * @param array<int, string> $paths Collected paths (by-reference).
	 */
	private static function extract_template_paths_into( $input, string $root, int $depth, array &$paths ): void {
		if ( $depth >= self::MAX_SCHEMA_DEPTH || null === $input ) {
			return;
		}

		if ( is_string( $input ) ) {
			if ( false === strpos( $input, '{{' ) ) {
				return;
			}
			if ( preg_match_all( Baton_Input_Mapper::TEMPLATE_TOKEN_PATTERN, $input, $matches, PREG_SET_ORDER ) ) {
				foreach ( $matches as $match ) {
					if ( '' !== $match[1] || $root !== $match[2] ) {
						continue;
					}
					$paths[] = $match[3];
				}
			}
			return;
		}

		if ( is_array( $input ) ) {
			foreach ( $input as $item ) {
				self::extract_template_paths_into( $item, $root, $depth + 1, $paths );
			}
		}
	}

	/**
	 * Infer a basic JSON Schema fragment from a PHP value in saved `initial_input`.
	 *
	 * @param mixed $value Saved value.
	 * @param int   $depth Current recursion depth.
	 * @return array<string, mixed>
	 */
	private static function infer_schema_from_value( $value, int $depth = 0 ): array {
		if ( is_bool( $value ) ) {
			return array(
				'type'    => 'boolean',
				'default' => $value,
			);
		}
		if ( is_int( $value ) ) {
			return array(
				'type'    => 'integer',
				'default' => $value,
			);
		}
		if ( is_float( $value ) ) {
			return array(
				'type'    => 'number',
				'default' => $value,
			);
		}
		if ( is_string( $value ) ) {
			return array(
				'type'    => 'string',
				'default' => $value,
			);
		}
		if ( is_array( $value ) ) {
			if ( empty( $value ) ) {
				return array( 'type' => 'array' );
			}
			if ( self::is_sequential_array( $value ) ) {
				$schema = array(
					'type'    => 'array',
					'default' => $value,
				);
				if ( $depth < self::MAX_SCHEMA_DEPTH ) {
					$first = self::infer_schema_from_value( $value[0], $depth + 1 );
					unset( $first['default'] );
					if ( ! empty( $first ) ) {
						$schema['items'] = $first;
					}
				}
				return $schema;
			}
			if ( $depth >= self::MAX_SCHEMA_DEPTH ) {
				return array( 'type' => 'object' );
			}
			$nested_props = array();
			foreach ( $value as $k => $v ) {
				$nested_props[ (string) $k ] = self::infer_schema_from_value( $v, $depth + 1 );
			}
			return array(
				'type'       => 'object',
				'properties' => $nested_props,
			);
		}

		return array(
			'type' => array( 'string', 'integer', 'number', 'boolean', 'array', 'object', 'null' ),
		);
	}

	/**
	 * PHP 7.4-compatible sequential list check (`0..n-1`).
	 *
	 * @param array<mixed> $value Array to check.
	 * @return bool
	 */
	private static function is_sequential_array( array $value ): bool {
		if ( function_exists( 'array_is_list' ) ) {
			return array_is_list( $value );
		}

		$expected = 0;
		foreach ( $value as $key => $_unused ) {
			if ( $key !== $expected ) {
				return false;
			}
			++$expected;
		}
		return true;
	}

	/**
	 * Infer step-composed MCP safety annotations for a workflow definition.
	 *
	 * @param array<string, mixed>            $definition  Workflow definition.
	 * @param array<int, int>                 $visited_ids Visited workflow IDs (cycle guard).
	 * @param array<int, array<string, bool>> $cache       Memoized derived annotations keyed by workflow post ID.
	 * @param int                             $depth       Current recursion depth.
	 * @return array<string, bool>
	 */
	private static function infer_annotations(
		array $definition,
		array $visited_ids = array(),
		array &$cache = array(),
		int $depth = 0
	): array {
		$fail_safe = array(
			'readOnlyHint'    => false,
			'destructiveHint' => true,
			'idempotentHint'  => false,
		);

		if ( $depth >= self::MAX_SCHEMA_DEPTH ) {
			return $fail_safe;
		}

		$definition = Baton_Workflow_CPT::migrate_legacy_loops( $definition );
		$steps      = $definition['steps'] ?? array();
		if ( ! is_array( $steps ) || empty( $steps ) ) {
			return $fail_safe;
		}

		$graph = Baton_Workflow_Graph::analyze( $definition );
		if ( $graph['has_cycle'] ) {
			return $fail_safe;
		}

		$ability_step_count = 0;
		$all_readonly       = true;
		$any_destructive    = false;
		$all_idempotent     = true;
		$any_open_world     = false;
		$all_closed_world   = true;

		foreach ( $graph['order'] as $step_id ) {
			$index = $graph['index_by_id'][ $step_id ] ?? null;
			$step  = null !== $index && is_array( $steps[ $index ] ?? null ) ? $steps[ $index ] : null;
			if ( null === $step ) {
				continue;
			}

			if ( Baton_Workflow_CPT::is_loop_container( $step ) ) {
				$inner_steps = isset( $step['steps'] ) && is_array( $step['steps'] ) ? $step['steps'] : array();
				// An empty Loop Container (`steps: []`) is a no-op, not an unknown ability.
				if ( empty( $inner_steps ) ) {
					continue;
				}
				$inner_def = array( 'steps' => $inner_steps );
				if ( array_key_exists( 'edges', $step ) && is_array( $step['edges'] ) ) {
					$inner_def['edges'] = $step['edges'];
				}
				$inner_graph = Baton_Workflow_Graph::analyze( $inner_def, Baton_Workflow_Graph::LOOP_NODE_ID );
				if ( $inner_graph['has_cycle'] ) {
					return $fail_safe;
				}
				foreach ( $inner_graph['order'] as $inner_id ) {
					$inner_idx  = $inner_graph['index_by_id'][ $inner_id ] ?? null;
					$inner_step = null !== $inner_idx && is_array( $inner_steps[ $inner_idx ] ?? null )
						? $inner_steps[ $inner_idx ]
						: null;
					if ( null === $inner_step || Baton_Workflow_CPT::is_loop_container( $inner_step ) ) {
						continue;
					}
					self::fold_step_annotations(
						$inner_step,
						$visited_ids,
						$cache,
						$depth,
						$ability_step_count,
						$all_readonly,
						$any_destructive,
						$all_idempotent,
						$any_open_world,
						$all_closed_world
					);
				}
				continue;
			}

			self::fold_step_annotations(
				$step,
				$visited_ids,
				$cache,
				$depth,
				$ability_step_count,
				$all_readonly,
				$any_destructive,
				$all_idempotent,
				$any_open_world,
				$all_closed_world
			);
		}

		if ( 0 === $ability_step_count ) {
			return $fail_safe;
		}

		$read_only   = $all_readonly;
		$destructive = $read_only ? false : $any_destructive;
		$idempotent  = $all_idempotent;

		$result = array(
			'readOnlyHint'    => $read_only,
			'destructiveHint' => $destructive,
			'idempotentHint'  => $idempotent,
		);

		if ( $any_open_world ) {
			$result['openWorldHint'] = true;
		} elseif ( $all_closed_world ) {
			$result['openWorldHint'] = false;
		}

		return $result;
	}

	/**
	 * Fold one ability step's annotations (or a nested workflow's derived
	 * annotations) into the running composition accumulators.
	 *
	 * @param array<string, mixed>            $step               Ability step definition.
	 * @param array<int, int>                 $visited_ids        Visited nested workflow IDs.
	 * @param array<int, array<string, bool>> $cache              Memoized nested annotations.
	 * @param int                             $depth              Current recursion depth.
	 * @param int                             $ability_step_count Count of inspected ability steps (by-reference).
	 * @param bool                            $all_readonly       Running all-readonly flag (by-reference).
	 * @param bool                            $any_destructive    Running any-destructive flag (by-reference).
	 * @param bool                            $all_idempotent     Running all-idempotent flag (by-reference).
	 * @param bool                            $any_open_world     Running any-open-world flag (by-reference).
	 * @param bool                            $all_closed_world   Running all-closed-world flag (by-reference).
	 */
	private static function fold_step_annotations(
		array $step,
		array $visited_ids,
		array &$cache,
		int $depth,
		int &$ability_step_count,
		bool &$all_readonly,
		bool &$any_destructive,
		bool &$all_idempotent,
		bool &$any_open_world,
		bool &$all_closed_world
	): void {
		++$ability_step_count;

		$slug = isset( $step['ability'] ) && is_string( $step['ability'] ) ? $step['ability'] : '';
		if ( '' === $slug ) {
			$all_readonly     = false;
			$any_destructive  = true;
			$all_idempotent   = false;
			$all_closed_world = false;
			return;
		}

		$nested_id = self::parse_workflow_ability_id( $slug );
		if ( null !== $nested_id ) {
			if ( in_array( $nested_id, $visited_ids, true ) || $depth + 1 >= self::MAX_SCHEMA_DEPTH ) {
				$all_readonly     = false;
				$any_destructive  = true;
				$all_idempotent   = false;
				$all_closed_world = false;
				return;
			}

			if ( isset( $cache[ $nested_id ] ) ) {
				$nested_ann = $cache[ $nested_id ];
			} else {
				$nested_post = get_post( $nested_id );
				if ( ! $nested_post || Baton_Workflow_CPT::POST_TYPE !== $nested_post->post_type || 'publish' !== $nested_post->post_status ) {
					$all_readonly     = false;
					$any_destructive  = true;
					$all_idempotent   = false;
					$all_closed_world = false;
					return;
				}
				$next_visited        = $visited_ids;
				$next_visited[]      = $nested_id;
				$nested_ann          = self::infer_annotations(
					Baton_Workflow_CPT::get_definition( $nested_id ),
					$next_visited,
					$cache,
					$depth + 1
				);
				$cache[ $nested_id ] = $nested_ann;
			}

			if ( empty( $nested_ann['readOnlyHint'] ) ) {
				$all_readonly = false;
			}
			if ( ! empty( $nested_ann['destructiveHint'] ) ) {
				$any_destructive = true;
			}
			if ( empty( $nested_ann['idempotentHint'] ) ) {
				$all_idempotent = false;
			}
			if ( true === ( $nested_ann['openWorldHint'] ?? null ) ) {
				$any_open_world   = true;
				$all_closed_world = false;
			} elseif ( false !== ( $nested_ann['openWorldHint'] ?? null ) ) {
				$all_closed_world = false;
			}
			return;
		}

		$ability = wp_get_ability( $slug );
		if ( ! $ability instanceof WP_Ability ) {
			$all_readonly     = false;
			$any_destructive  = true;
			$all_idempotent   = false;
			$all_closed_world = false;
			return;
		}

		$ann = Baton_Ability_Catalog::get_ability_annotations( $ability );

		$step_readonly   = ( true === $ann['readonly'] && true !== $ann['destructive'] );
		$step_safe       = ( false === $ann['destructive'] ) || $step_readonly;
		$step_idempotent = ( true === $ann['idempotent'] ) || ( $step_readonly && false !== $ann['idempotent'] );

		if ( ! $step_readonly ) {
			$all_readonly = false;
		}
		if ( ! $step_safe ) {
			$any_destructive = true;
		}
		if ( ! $step_idempotent ) {
			$all_idempotent = false;
		}
		if ( true === $ann['open_world'] ) {
			$any_open_world   = true;
			$all_closed_world = false;
		} elseif ( false !== $ann['open_world'] ) {
			$all_closed_world = false;
		}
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
	 * Infer output schema from the workflow's (or loop container's) terminal (sink) step(s).
	 *
	 * @param array<string, mixed>             $definition    Workflow or loop container definition.
	 * @param array<int, int>                  $visited_ids   Workflow post IDs already visited (cycle guard).
	 * @param array<int, array<string, mixed>> $cache         Memoized output schemas keyed by workflow post ID.
	 * @param int                              $depth         Current nesting depth.
	 * @param string                           $entry_node_id Entry node ID (`'input'` or `'loop'`).
	 * @return array<string, mixed>
	 */
	private static function infer_output_schema(
		array $definition,
		array $visited_ids = array(),
		array &$cache = array(),
		int $depth = 0,
		string $entry_node_id = Baton_Workflow_Graph::INPUT_NODE_ID
	): array {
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

		$graph = Baton_Workflow_Graph::analyze( $definition, $entry_node_id );
		if ( $graph['has_cycle'] ) {
			return $fallback;
		}

		$sinks = ! empty( $graph['output_sources'] ) ? $graph['output_sources'] : $graph['sinks'];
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
	 * Infer the output schema for a single step (or Loop Container) definition.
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

		if ( Baton_Workflow_CPT::is_loop_container( $step ) ) {
			$inner_def = array(
				'steps' => is_array( $step['steps'] ?? null ) ? $step['steps'] : array(),
			);
			if ( array_key_exists( 'edges', $step ) && is_array( $step['edges'] ) ) {
				$inner_def['edges'] = $step['edges'];
			}

			$inner_schema = ! empty( $inner_def['steps'] )
				? self::infer_output_schema( $inner_def, $visited_ids, $cache, $depth + 1, Baton_Workflow_Graph::LOOP_NODE_ID )
				: $fallback;

			return array(
				'type'       => 'object',
				'properties' => array(
					'results'         => array(
						'type'  => 'array',
						'items' => $inner_schema,
					),
					'input_count'     => array( 'type' => 'integer' ),
					'iteration_count' => array( 'type' => 'integer' ),
					'results_count'   => array( 'type' => 'integer' ),
				),
			);
		}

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
