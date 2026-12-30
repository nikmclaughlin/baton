<?php
/**
 * Workflow custom post type.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Registers the baton_workflow post type.
 */
final class Baton_Workflow_CPT {

	public const POST_TYPE = 'baton_workflow';

	public const META_DEFINITION = '_baton_workflow_definition';

	public const META_LAYOUT = '_baton_editor_layout';

	public const META_SURFACES = '_baton_external_surfaces';

	/**
	 * External run surface: core Abilities REST API (`wp-abilities/v1`).
	 */
	public const SURFACE_REST = 'rest';

	/**
	 * External run surface: WP-CLI (`wp baton` commands, admin context).
	 */
	public const SURFACE_CLI = 'cli';

	/**
	 * External run surface: WordPress MCP Adapter exposure (see
	 * Baton_Mcp_Integration — requires the canonical MCP Adapter plugin).
	 */
	public const SURFACE_MCP = 'mcp';

	/**
	 * Known surface slugs for the exposure map; unknown values are dropped.
	 */
	public const AVAILABLE_SURFACES = array( self::SURFACE_REST, self::SURFACE_CLI, self::SURFACE_MCP );

	/**
	 * Step type: regular ability step (default when omitted).
	 */
	public const STEP_TYPE_ABILITY = 'ability';

	/**
	 * Step type: Loop Container wrapping an inner sub-DAG of steps.
	 */
	public const STEP_TYPE_LOOP = 'loop';

	/**
	 * Built-in loop source kinds (in addition to outer upstream step IDs).
	 */
	public const LOOP_BUILTIN_SOURCES = array( 'previous', 'initial', 'static' );

	/**
	 * Maximum length of a sanitized Loop Container label.
	 */
	public const MAX_LOOP_LABEL_LENGTH = 120;

	/**
	 * Maximum number of steps allowed in a single workflow definition.
	 */
	public const MAX_STEPS = 200;

	/**
	 * Maximum number of edges allowed in a single workflow definition.
	 */
	public const MAX_EDGES = 1000;

	/**
	 * Maximum number of input mappings allowed per step.
	 */
	public const MAX_MAPPINGS_PER_STEP = 200;

	/**
	 * Maximum byte length accepted for a raw JSON surfaces payload.
	 */
	private const MAX_SURFACES_JSON_BYTES = 512;

	/**
	 * Register post type.
	 */
	public static function register(): void {
		add_action( 'init', array( self::class, 'register_post_type' ) );
		add_action( 'init', array( self::class, 'register_editor_meta' ), 20 );
		add_action( 'deleted_post', array( self::class, 'on_workflow_permanently_deleted' ), 10, 2 );
	}

	/**
	 * Remove saved-value rows when a workflow post is permanently deleted so
	 * orphaned rows do not accumulate in `{prefix}baton_saved_values`.
	 *
	 * @param int          $post_id Deleted post ID.
	 * @param WP_Post|null $post    Deleted post object.
	 */
	public static function on_workflow_permanently_deleted( int $post_id, $post = null ): void {
		if ( $post instanceof WP_Post && self::POST_TYPE !== $post->post_type ) {
			return;
		}

		if ( $post_id > 0 && class_exists( 'Baton_Saved_Values' ) ) {
			Baton_Saved_Values::delete_for_workflow( $post_id );
		}
	}

	/**
	 * Meta authorization callback: only administrators may read/write Baton meta.
	 *
	 * @return bool
	 */
	public static function meta_auth_callback(): bool {
		return current_user_can( 'manage_options' );
	}

	/**
	 * Register editor meta keys so their sanitize callbacks apply on save.
	 */
	public static function register_editor_meta(): void {
		register_post_meta(
			self::POST_TYPE,
			self::META_DEFINITION,
			array(
				'type'              => 'object',
				'single'            => true,
				'show_in_rest'      => false,
				'auth_callback'     => array( self::class, 'meta_auth_callback' ),
				'sanitize_callback' => array( self::class, 'sanitize_definition' ),
			)
		);
		register_post_meta(
			self::POST_TYPE,
			self::META_LAYOUT,
			array(
				'type'              => 'object',
				'single'            => true,
				'show_in_rest'      => false,
				'auth_callback'     => array( self::class, 'meta_auth_callback' ),
				'sanitize_callback' => array( self::class, 'sanitize_layout' ),
			)
		);
		register_post_meta(
			self::POST_TYPE,
			self::META_SURFACES,
			array(
				'type'              => 'array',
				'single'            => true,
				'show_in_rest'      => false,
				'auth_callback'     => array( self::class, 'meta_auth_callback' ),
				'sanitize_callback' => array( self::class, 'sanitize_surfaces' ),
			)
		);
	}

	/**
	 * Register baton_workflow CPT.
	 */
	public static function register_post_type(): void {
		register_post_type(
			self::POST_TYPE,
			array(
				'labels'           => array(
					'name'          => __( 'Baton', 'baton' ),
					'singular_name' => __( 'Ability Workflow', 'baton' ),
					'add_new'       => __( 'Add Workflow', 'baton' ),
					'add_new_item'  => __( 'Add New Workflow', 'baton' ),
					'edit_item'     => __( 'Edit Workflow', 'baton' ),
					'view_item'     => __( 'View Workflow', 'baton' ),
					'search_items'  => __( 'Search Workflows', 'baton' ),
					'not_found'     => __( 'No workflows found.', 'baton' ),
				),
				'public'           => false,
				'show_ui'          => false,
				'show_in_menu'     => false,
				'show_in_rest'     => false,
				'supports'         => array( 'title', 'excerpt' ),
				'map_meta_cap'     => false,
				'capabilities'     => array(
					'edit_post'              => 'manage_options',
					'read_post'              => 'manage_options',
					'delete_post'            => 'manage_options',
					'edit_posts'             => 'manage_options',
					'edit_others_posts'      => 'manage_options',
					'edit_published_posts'   => 'manage_options',
					'edit_private_posts'     => 'manage_options',
					'publish_posts'          => 'manage_options',
					'read_private_posts'     => 'manage_options',
					'delete_posts'           => 'manage_options',
					'delete_private_posts'   => 'manage_options',
					'delete_published_posts' => 'manage_options',
					'delete_others_posts'    => 'manage_options',
					'create_posts'           => 'manage_options',
				),
				'delete_with_user' => false,
			)
		);
	}

	/**
	 * Default workflow definition.
	 *
	 * @return array<string, mixed>
	 */
	public static function default_definition(): array {
		return array(
			'initial_input' => array(),
			'steps'         => array(),
		);
	}

	/**
	 * Whether a workflow step entry is a Loop Container (`type === 'loop'`).
	 *
	 * @param mixed $step Candidate step entry.
	 * @return bool
	 */
	public static function is_loop_container( $step ): bool {
		return is_array( $step ) && self::STEP_TYPE_LOOP === ( $step['type'] ?? '' );
	}

	/**
	 * Get workflow definition for a post.
	 *
	 * Automatically migrates legacy per-step `step.loop = { field }` entries
	 * into Loop Containers so callers always see the canonical container format.
	 *
	 * @param int $post_id Post ID.
	 * @return array<string, mixed>
	 */
	public static function get_definition( int $post_id ): array {
		$stored = get_post_meta( $post_id, self::META_DEFINITION, true );

		if ( ! is_array( $stored ) ) {
			return self::default_definition();
		}

		$definition = wp_parse_args(
			$stored,
			self::default_definition()
		);

		return self::migrate_legacy_loops( $definition );
	}

	/**
	 * Save workflow definition.
	 *
	 * @param int                  $post_id Post ID.
	 * @param array<string, mixed> $definition Definition array.
	 */
	public static function save_definition( int $post_id, array $definition ): void {
		// update_post_meta() expects slashed input and immediately runs wp_unslash(),
		// so slash the array to preserve backslashes (e.g. `\{{previous.foo}}`).
		update_post_meta( $post_id, self::META_DEFINITION, wp_slash( $definition ) );
	}

	/**
	 * Get editor layout for a post.
	 *
	 * @param int $post_id Post ID.
	 * @return array<string, array<string, float>> Map of node id to { x, y }.
	 */
	public static function get_layout( int $post_id ): array {
		$stored = get_post_meta( $post_id, self::META_LAYOUT, true );

		if ( ! is_array( $stored ) ) {
			return array();
		}

		return $stored;
	}

	/**
	 * Save editor layout for a post.
	 *
	 * @param int                                 $post_id Post ID.
	 * @param array<string, array<string, float>> $layout  Map of node id to { x, y }.
	 */
	public static function save_layout( int $post_id, array $layout ): void {
		update_post_meta( $post_id, self::META_LAYOUT, $layout );
	}

	/**
	 * Get the enabled external-execution surfaces for a workflow.
	 *
	 * Unknown or corrupt stored values are stripped; the default is empty
	 * (not exposed).
	 *
	 * @param int $post_id Post ID.
	 * @return array<int, string> Enabled surface slugs.
	 */
	public static function get_surfaces( int $post_id ): array {
		$stored = get_post_meta( $post_id, self::META_SURFACES, true );

		if ( ! is_array( $stored ) ) {
			return array();
		}

		return self::sanitize_surfaces( $stored );
	}

	/**
	 * Whether one workflow enables an external-execution surface.
	 *
	 * @param int    $post_id Workflow post ID.
	 * @param string $surface Surface slug (self::SURFACE_*).
	 * @return bool
	 */
	public static function has_surface( int $post_id, string $surface ): bool {
		return in_array( $surface, self::get_surfaces( $post_id ), true );
	}

	/**
	 * Whether a workflow exists, is published, and exposes the given surface.
	 *
	 * @param int    $post_id Workflow post ID.
	 * @param string $surface Surface slug (self::SURFACE_*).
	 * @return bool
	 */
	public static function is_exposed_on_surface( int $post_id, string $surface ): bool {
		$post = get_post( $post_id );

		return $post
			&& self::POST_TYPE === $post->post_type
			&& 'publish' === $post->post_status
			&& self::has_surface( $post_id, $surface );
	}

	/**
	 * Published workflow posts (ascending by ID) exposed on a given surface.
	 *
	 * Loads full WP_Post objects so WordPress primes post and postmeta caches
	 * in bulk rather than issuing N+1 queries per workflow.
	 *
	 * @param string $surface Surface slug (self::SURFACE_*).
	 * @return array<int, WP_Post>
	 */
	public static function get_exposed_workflows( string $surface ): array {
		$posts = get_posts(
			array(
				'post_type'              => self::POST_TYPE,
				'post_status'            => 'publish',
				'posts_per_page'         => -1,
				'orderby'                => 'ID',
				'order'                  => 'ASC',
				'no_found_rows'          => true,
				'update_post_term_cache' => false,
				// phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_query -- Narrow EXIST check avoids loading unexposed workflow definitions into memory.
				'meta_query'             => array(
					array(
						'key'     => self::META_SURFACES,
						'compare' => 'EXISTS',
					),
				),
			)
		);

		$exposed = array();
		foreach ( $posts as $post ) {
			if ( ! $post instanceof WP_Post ) {
				continue;
			}
			if ( self::has_surface( (int) $post->ID, $surface ) ) {
				$exposed[] = $post;
			}
		}

		return $exposed;
	}

	/**
	 * Save the external-execution surface map for a post.
	 *
	 * An empty map removes the meta key entirely (default state = not
	 * exposed).
	 *
	 * @param int               $post_id  Post ID.
	 * @param array<int, mixed> $surfaces Raw surface slugs (sanitized here).
	 */
	public static function save_surfaces( int $post_id, array $surfaces ): void {
		$clean = self::sanitize_surfaces( $surfaces );

		if ( empty( $clean ) ) {
			delete_post_meta( $post_id, self::META_SURFACES );
			return;
		}

		update_post_meta( $post_id, self::META_SURFACES, $clean );
	}

	/**
	 * Sanitize the external-surface map: list of enabled surface slugs.
	 *
	 * Accepts a string-keyed array, a JSON string (the editor's hidden
	 * field), or anything else (no surfaces). Unknown slugs are dropped;
	 * duplicates collapse. Example input: [ 'rest' ].
	 *
	 * @param mixed $raw Raw surfaces payload.
	 * @return array<int, string> Sanitized surface slugs.
	 */
	public static function sanitize_surfaces( $raw ): array {
		if ( is_string( $raw ) ) {
			if ( strlen( $raw ) > self::MAX_SURFACES_JSON_BYTES ) {
				return array();
			}
			$decoded = json_decode( $raw, true, 4 );
			$raw     = is_array( $decoded ) ? $decoded : array();
		}

		if ( ! is_array( $raw ) ) {
			return array();
		}

		$clean = array();
		foreach ( $raw as $slug ) {
			$key = is_string( $slug ) ? sanitize_key( $slug ) : '';
			if (
				'' === $key
				|| ! in_array( $key, self::AVAILABLE_SURFACES, true )
				|| in_array( $key, $clean, true )
			) {
				continue;
			}
			$clean[] = $key;
		}

		return $clean;
	}

	/**
	 * Sanitize editor layout: node id => { x, y } floats. Node ids must be
	 * sanitize_key-shaped (<=40 chars); ids that don't belong to the
	 * definition are pruned later via prune_layout().
	 *
	 * @param mixed $raw Raw layout (array of node id to position).
	 * @return array<string, array<string, float>>
	 */
	public static function sanitize_layout( $raw ): array {
		if ( ! is_array( $raw ) ) {
			return array();
		}

		$clean = array();
		$limit = self::MAX_STEPS + 1;
		foreach ( $raw as $node_id => $pos ) {
			if ( count( $clean ) >= $limit ) {
				break;
			}
			$id = is_string( $node_id ) ? Baton_Workflow_Graph::sanitize_node_id( $node_id ) : '';
			if ( '' === $id ) {
				continue;
			}
			if ( ! is_array( $pos ) || ! isset( $pos['x'], $pos['y'] ) ) {
				continue;
			}
			$x = (float) $pos['x'];
			$y = (float) $pos['y'];
			if ( ! is_finite( $x ) || ! is_finite( $y ) ) {
				continue;
			}
			$clean[ $id ] = array(
				'x' => $x,
				'y' => $y,
			);
		}

		return $clean;
	}

	/**
	 * Drop layout entries whose node id is not part of the definition
	 * ('input' plus each step's node id).
	 *
	 * @param array<string, mixed> $layout     Sanitized layout.
	 * @param array<string, mixed> $definition Sanitized definition.
	 * @return array<string, mixed>
	 */
	public static function prune_layout( array $layout, array $definition ): array {
		$valid = array( 'input' => true );
		$steps = is_array( $definition['steps'] ?? null ) ? $definition['steps'] : array();

		$resolved = Baton_Workflow_Graph::resolve_step_ids( $steps );
		foreach ( $resolved['ids_by_index'] as $index => $node_id ) {
			$valid[ $node_id ]         = true;
			$valid[ 'step-' . $index ] = true;

			$step = $steps[ $index ] ?? null;
			if ( self::is_loop_container( $step ) && isset( $step['steps'] ) && is_array( $step['steps'] ) ) {
				$inner_resolved = Baton_Workflow_Graph::resolve_step_ids( $step['steps'], array_keys( $valid ) );
				foreach ( $inner_resolved['ids_by_index'] as $inner_id ) {
					$valid[ $inner_id ] = true;
				}
			}
		}

		return array_intersect_key( $layout, $valid );
	}

	/**
	 * Automatically migrate legacy per-step `step.loop = { field }` entries
	 * into Loop Containers (`type: 'loop'`).
	 *
	 * Idempotent and fast no-op when no step carries a legacy `loop.field` key.
	 * Rewires outer edges to the new container node and rewrites downstream
	 * mappings/templates referencing the migrated step into `results.*` paths
	 * on the container node.
	 *
	 * @param array<string, mixed> $definition Raw or stored workflow definition.
	 * @return array<string, mixed>
	 */
	public static function migrate_legacy_loops( array $definition ): array {
		$steps = isset( $definition['steps'] ) && is_array( $definition['steps'] )
			? $definition['steps']
			: array();

		if ( empty( $steps ) ) {
			return $definition;
		}

		$has_legacy = false;
		foreach ( $steps as $step ) {
			if ( ! is_array( $step ) || self::is_loop_container( $step ) ) {
				continue;
			}
			if (
				isset( $step['loop'] )
				&& is_array( $step['loop'] )
				&& isset( $step['loop']['field'] )
				&& '' !== Baton_Input_Mapper::sanitize_field_name( (string) $step['loop']['field'] )
			) {
				$has_legacy = true;
				break;
			}
		}

		if ( ! $has_legacy ) {
			return $definition;
		}

		$graph        = Baton_Workflow_Graph::analyze( $definition );
		$ids_by_index = $graph['ids_by_index'];
		$used_ids     = array_fill_keys( array_values( $ids_by_index ), true );
		$used_ids[ Baton_Workflow_Graph::INPUT_NODE_ID ] = true;
		$used_ids[ Baton_Workflow_Graph::LOOP_NODE_ID ]  = true;

		// Reserve any existing inner step IDs so generated container IDs never collide.
		foreach ( $steps as $step ) {
			if ( self::is_loop_container( $step ) && isset( $step['steps'] ) && is_array( $step['steps'] ) ) {
				foreach ( $step['steps'] as $inner ) {
					if ( is_array( $inner ) && isset( $inner['id'] ) && is_string( $inner['id'] ) ) {
						$clean_inner = Baton_Workflow_Graph::sanitize_node_id( $inner['id'] );
						if ( '' !== $clean_inner ) {
							$used_ids[ $clean_inner ] = true;
						}
					}
				}
			}
		}

		$migrated_map = array(); // old_step_id => container_id.
		$new_steps    = array();

		foreach ( $steps as $idx => $step ) {
			if ( ! is_array( $step ) || self::is_loop_container( $step ) ) {
				$new_steps[] = $step;
				continue;
			}

			$loop_field = '';
			if ( isset( $step['loop'] ) && is_array( $step['loop'] ) && isset( $step['loop']['field'] ) ) {
				$loop_field = Baton_Input_Mapper::sanitize_field_name( (string) $step['loop']['field'] );
			}

			if ( '' === $loop_field ) {
				unset( $step['loop'] );
				$new_steps[] = $step;
				continue;
			}

			$old_step_id                  = $ids_by_index[ (int) $idx ] ?? ( 'step-' . (int) $idx );
			$container_id                 = self::allocate_migrated_container_id( $old_step_id, $used_ids );
			$used_ids[ $container_id ]    = true;
			$migrated_map[ $old_step_id ] = $container_id;

			$parent_ids  = $graph['parents'][ $old_step_id ] ?? array();
			$last_parent = ! empty( $parent_ids ) ? $parent_ids[ count( $parent_ids ) - 1 ] : '';

			$raw_mappings = isset( $step['input_mappings'] ) && is_array( $step['input_mappings'] )
				? array_values( $step['input_mappings'] )
				: array();

			// Find the last mapping row whose target matches $loop_field (matches runtime precedence).
			$matched_mapping_idx = null;
			foreach ( $raw_mappings as $m_idx => $mapping ) {
				if ( ! is_array( $mapping ) ) {
					continue;
				}
				$target = isset( $mapping['target'] )
					? Baton_Input_Mapper::sanitize_field_name( (string) $mapping['target'] )
					: '';
				if ( $target === $loop_field ) {
					$matched_mapping_idx = $m_idx;
				}
			}

			$inner_step       = $step;
			$inner_step['id'] = $old_step_id;
			unset( $inner_step['loop'] );

			if ( null !== $matched_mapping_idx ) {
				$matched     = $raw_mappings[ $matched_mapping_idx ];
				$src         = isset( $matched['source'] ) && is_string( $matched['source'] ) && '' !== $matched['source']
					? $matched['source']
					: 'previous';
				$path        = isset( $matched['path'] ) ? Baton_Input_Mapper::sanitize_path( (string) $matched['path'] ) : '$';
				$loop_config = array(
					'source' => $src,
					'path'   => '' !== $path ? $path : '$',
				);

				$raw_mappings[ $matched_mapping_idx ] = array(
					'source' => Baton_Workflow_Graph::LOOP_NODE_ID,
					'path'   => 'item',
					'target' => $loop_field,
				);
				$inner_step['input_mappings']         = $raw_mappings;
			} else {
				$static_input = $inner_step['input'] ?? array();
				$static_val   = is_array( $static_input )
					? Baton_Input_Mapper::get_value_at_path( $static_input, $loop_field )
					: null;

				if ( is_array( $static_val ) && self::is_sequential_list( $static_val ) ) {
					$loop_config = array(
						'source' => 'static',
						'path'   => '',
						'static' => array_values( $static_val ),
					);
					if ( is_array( $static_input ) ) {
						self::unset_value_at_path( $static_input, $loop_field );
						$inner_step['input'] = $static_input;
					}
				} else {
					$fallback_source = '' !== $last_parent ? $last_parent : 'initial';
					$loop_config     = array(
						'source' => $fallback_source,
						'path'   => $loop_field,
					);
				}

				$raw_mappings[]               = array(
					'source' => Baton_Workflow_Graph::LOOP_NODE_ID,
					'path'   => 'item',
					'target' => $loop_field,
				);
				$inner_step['input_mappings'] = $raw_mappings;
			}

			$new_steps[] = array(
				'id'    => $container_id,
				'type'  => self::STEP_TYPE_LOOP,
				'label' => '',
				'loop'  => $loop_config,
				'steps' => array( $inner_step ),
				'edges' => array(
					array(
						'source' => Baton_Workflow_Graph::LOOP_NODE_ID,
						'target' => $old_step_id,
					),
				),
			);
		}

		// Rewire outer edges (when explicit) from old step ID to container ID.
		if ( array_key_exists( 'edges', $definition ) && is_array( $definition['edges'] ) ) {
			$rewired_edges = array();
			foreach ( $definition['edges'] as $edge ) {
				if ( ! is_array( $edge ) ) {
					continue;
				}
				$src = isset( $edge['source'] ) && is_string( $edge['source'] ) ? $edge['source'] : '';
				$tgt = isset( $edge['target'] ) && is_string( $edge['target'] ) ? $edge['target'] : '';
				if ( isset( $migrated_map[ $src ] ) ) {
					$src = $migrated_map[ $src ];
				}
				if ( isset( $migrated_map[ $tgt ] ) ) {
					$tgt = $migrated_map[ $tgt ];
				}
				$rewired_edges[] = array(
					'source' => $src,
					'target' => $tgt,
				);
			}
			$definition['edges'] = $rewired_edges;
		}

		// Rewrite downstream references on outer steps (and migrated containers'
		// own loop.source when chaining a legacy loop after another legacy loop).
		foreach ( $new_steps as $idx => $step ) {
			if ( ! is_array( $step ) ) {
				continue;
			}

			$old_id      = $ids_by_index[ (int) $idx ] ?? '';
			$parent_ids  = $graph['parents'][ $old_id ] ?? array();
			$last_parent = ! empty( $parent_ids ) ? $parent_ids[ count( $parent_ids ) - 1 ] : '';
			$prev_is_mig = '' !== $last_parent && isset( $migrated_map[ $last_parent ] );

			if ( self::is_loop_container( $step ) ) {
				if ( isset( $step['loop'] ) && is_array( $step['loop'] ) ) {
					$loop_src = isset( $step['loop']['source'] ) && is_string( $step['loop']['source'] )
						? $step['loop']['source']
						: 'previous';
					if ( isset( $migrated_map[ $loop_src ] ) ) {
						$step['loop']['source'] = $migrated_map[ $loop_src ];
						$step['loop']['path']   = self::rewrite_migrated_loop_path( (string) ( $step['loop']['path'] ?? '$' ) );
					} elseif ( 'previous' === $loop_src && $prev_is_mig ) {
						$step['loop']['path'] = self::rewrite_migrated_loop_path( (string) ( $step['loop']['path'] ?? '$' ) );
					}
				}

				if ( isset( $step['steps'] ) && is_array( $step['steps'] ) ) {
					foreach ( $step['steps'] as $inner_idx => $inner_step ) {
						if ( ! is_array( $inner_step ) ) {
							continue;
						}
						$step['steps'][ $inner_idx ] = self::rewrite_step_references_for_migrated_loops(
							$inner_step,
							$migrated_map,
							$prev_is_mig
						);
					}
				}

				$new_steps[ $idx ] = $step;
				continue;
			}

			$new_steps[ $idx ] = self::rewrite_step_references_for_migrated_loops(
				$step,
				$migrated_map,
				$prev_is_mig
			);
		}

		$definition['steps'] = $new_steps;

		return $definition;
	}

	/**
	 * Allocate a unique, sanitized container ID for a migrated legacy loop step.
	 *
	 * @param string              $old_step_id Legacy step ID.
	 * @param array<string, bool> $used_ids    Already-used IDs.
	 * @return string
	 */
	private static function allocate_migrated_container_id( string $old_step_id, array $used_ids ): string {
		$base = Baton_Workflow_Graph::sanitize_node_id( 'loop-' . $old_step_id );
		if ( '' === $base || Baton_Workflow_Graph::LOOP_NODE_ID === $base || Baton_Workflow_Graph::INPUT_NODE_ID === $base ) {
			$base = 'loop-step';
		}

		if ( ! isset( $used_ids[ $base ] ) ) {
			return $base;
		}

		$suffix = 1;
		while ( true ) {
			$suffix_str = '-' . $suffix;
			$prefix     = substr( $base, 0, Baton_Workflow_Graph::MAX_ID_LENGTH - strlen( $suffix_str ) );
			$candidate  = $prefix . $suffix_str;
			if ( ! isset( $used_ids[ $candidate ] ) ) {
				return $candidate;
			}
			++$suffix;
		}
	}

	/**
	 * Rewrite a dot path pointing at a migrated legacy loop step's raw array
	 * output so it reads from the Loop Container's `results` array.
	 *
	 * @param string $path Original dot path.
	 * @return string
	 */
	private static function rewrite_migrated_loop_path( string $path ): string {
		$trimmed = trim( $path );
		if ( '' === $trimmed || '$' === $trimmed ) {
			return 'results';
		}
		if ( 'results' === $trimmed || 0 === strpos( $trimmed, 'results.' ) ) {
			return $trimmed;
		}
		return 'results.' . $trimmed;
	}

	/**
	 * Rewrite a step's `input_mappings` and static template tokens that
	 * reference migrated legacy loop steps.
	 *
	 * @param array<string, mixed>  $step         Step definition.
	 * @param array<string, string> $migrated_map Map of old_step_id => container_id.
	 * @param bool                  $prev_is_mig  Whether this step's `previous` parent was migrated.
	 * @return array<string, mixed>
	 */
	private static function rewrite_step_references_for_migrated_loops(
		array $step,
		array $migrated_map,
		bool $prev_is_mig
	): array {
		if ( isset( $step['input_mappings'] ) && is_array( $step['input_mappings'] ) ) {
			foreach ( $step['input_mappings'] as $m_idx => $mapping ) {
				if ( ! is_array( $mapping ) ) {
					continue;
				}
				$source = isset( $mapping['source'] ) && is_string( $mapping['source'] ) ? $mapping['source'] : 'previous';
				$path   = isset( $mapping['path'] ) ? (string) $mapping['path'] : '';

				if ( isset( $migrated_map[ $source ] ) ) {
					$mapping['source']                = $migrated_map[ $source ];
					$mapping['path']                  = self::rewrite_migrated_loop_path( $path );
					$step['input_mappings'][ $m_idx ] = $mapping;
				} elseif ( ( 'previous' === $source || '' === $source ) && $prev_is_mig ) {
					$mapping['path']                  = self::rewrite_migrated_loop_path( $path );
					$step['input_mappings'][ $m_idx ] = $mapping;
				}
			}
		}

		if ( isset( $step['input'] ) ) {
			$step['input'] = self::rewrite_templates_for_migrated_loops(
				$step['input'],
				$migrated_map,
				$prev_is_mig
			);
		}

		return $step;
	}

	/**
	 * Recursively rewrite Baton template tokens in static step inputs to point
	 * at migrated Loop Container IDs and `results.*` paths.
	 *
	 * @param mixed                 $value        Input value.
	 * @param array<string, string> $migrated_map Map of old_step_id => container_id.
	 * @param bool                  $prev_is_mig  Whether `previous` points at a migrated loop step.
	 * @param int                   $depth        Current recursion depth.
	 * @return mixed
	 */
	private static function rewrite_templates_for_migrated_loops(
		$value,
		array $migrated_map,
		bool $prev_is_mig,
		int $depth = 0
	) {
		if ( $depth >= 10 ) {
			return $value;
		}

		if ( is_string( $value ) ) {
			if ( false === strpos( $value, '{{' ) ) {
				return $value;
			}
			$rewritten = preg_replace_callback(
				Baton_Input_Mapper::TEMPLATE_TOKEN_PATTERN,
				static function ( array $matches ) use ( $migrated_map, $prev_is_mig ): string {
					if ( '' !== $matches[1] ) {
						return $matches[0];
					}
					$root     = $matches[2];
					$raw_path = $matches[3];

					if ( 'previous' === $root && $prev_is_mig ) {
						return '{{previous.' . self::rewrite_migrated_loop_path( $raw_path ) . '}}';
					}

					if ( 'steps' === $root ) {
						$dot_pos = strpos( $raw_path, '.' );
						$step_id = false !== $dot_pos ? substr( $raw_path, 0, $dot_pos ) : $raw_path;
						$rest    = false !== $dot_pos ? substr( $raw_path, $dot_pos + 1 ) : '';

						if ( isset( $migrated_map[ $step_id ] ) ) {
							$new_id   = $migrated_map[ $step_id ];
							$new_rest = self::rewrite_migrated_loop_path( $rest );
							return '{{steps.' . $new_id . '.' . $new_rest . '}}';
						}
					}

					return $matches[0];
				},
				$value
			);
			return is_string( $rewritten ) ? $rewritten : $value;
		}

		if ( is_array( $value ) ) {
			foreach ( $value as $k => $item ) {
				$value[ $k ] = self::rewrite_templates_for_migrated_loops(
					$item,
					$migrated_map,
					$prev_is_mig,
					$depth + 1
				);
			}
		}

		return $value;
	}

	/**
	 * Remove a dotted key from an associative array (used during legacy static
	 * loop field migration).
	 *
	 * @param array<string, mixed> $data Target array (by reference).
	 * @param string               $path Dot-separated path.
	 */
	private static function unset_value_at_path( array &$data, string $path ): void {
		$segments = array_values(
			array_filter(
				explode( '.', trim( $path ) ),
				static function ( string $seg ): bool {
					return '' !== $seg;
				}
			)
		);
		$count    = count( $segments );
		if ( 0 === $count ) {
			return;
		}

		$current = &$data;
		$last    = $count - 1;
		for ( $i = 0; $i < $count; ++$i ) {
			$segment = $segments[ $i ];
			if ( ! is_array( $current ) || ! array_key_exists( $segment, $current ) ) {
				return;
			}
			if ( $i === $last ) {
				unset( $current[ $segment ] );
				return;
			}
			$current = &$current[ $segment ];
		}
	}

	/**
	 * PHP 7.4-compatible sequential list check (0..n-1 keys).
	 *
	 * @param array<mixed> $value Array to check.
	 * @return bool
	 */
	private static function is_sequential_list( array $value ): bool {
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
	 * Sanitize definition from request/JSON.
	 *
	 * Automatically migrates any legacy per-step `step.loop.field` entries into
	 * Loop Containers, enforces global ID uniqueness and the total step cap
	 * across outer + inner steps, and rejects inline nested Loop Containers.
	 *
	 * @param mixed $raw Raw definition (may be a non-array from corrupt meta).
	 * @return array<string, mixed>
	 */
	public static function sanitize_definition( $raw ) {
		if ( ! is_array( $raw ) ) {
			return self::default_definition();
		}

		$raw        = self::migrate_legacy_loops( $raw );
		$definition = self::default_definition();

		if ( isset( $raw['initial_input'] ) ) {
			$definition['initial_input'] = Baton_Input_Sanitizer::sanitize_input_array( $raw['initial_input'] );
		}

		if ( ! isset( $raw['steps'] ) || ! is_array( $raw['steps'] ) ) {
			if ( array_key_exists( 'edges', $raw ) && is_array( $raw['edges'] ) ) {
				$definition['edges'] = array();
			}
			return $definition;
		}

		$max_steps      = max( 1, (int) apply_filters( 'baton_max_workflow_steps', self::MAX_STEPS ) );
		$kept_raw_steps = array();
		$total_budget   = 0;

		foreach ( $raw['steps'] as $step ) {
			if ( $total_budget >= $max_steps ) {
				break;
			}
			if ( ! is_array( $step ) ) {
				continue;
			}

			if ( self::is_loop_container( $step ) ) {
				++$total_budget;
				$kept_raw_steps[] = $step;
				continue;
			}

			$ability = isset( $step['ability'] ) ? sanitize_text_field( (string) $step['ability'] ) : '';
			if ( '' === $ability ) {
				continue;
			}

			++$total_budget;
			$kept_raw_steps[] = $step;
		}

		$resolved_ids     = Baton_Workflow_Graph::resolve_step_ids( $kept_raw_steps );
		$all_outer_ids    = array_values( $resolved_ids['ids_by_index'] );
		$outer_ids_map    = array_fill_keys( $all_outer_ids, true );
		$reserved_all_ids = $all_outer_ids;

		foreach ( $kept_raw_steps as $idx => $step ) {
			$own_step_id = $resolved_ids['ids_by_index'][ $idx ];

			if ( self::is_loop_container( $step ) ) {
				$clean_container       = self::sanitize_loop_container(
					$step,
					$own_step_id,
					$outer_ids_map,
					$reserved_all_ids,
					$total_budget,
					$max_steps
				);
				$definition['steps'][] = $clean_container;
				continue;
			}

			$definition['steps'][] = self::sanitize_ability_step(
				$step,
				$own_step_id,
				$all_outer_ids,
				$outer_ids_map,
				false
			);
		}

		// Optional persisted DAG edges. Omit when absent so legacy linear
		// definitions stay untouched and infer linear edges at runtime.
		if ( array_key_exists( 'edges', $raw ) && is_array( $raw['edges'] ) ) {
			$raw_edges           = count( $raw['edges'] ) > self::MAX_EDGES
				? array_slice( $raw['edges'], 0, self::MAX_EDGES )
				: $raw['edges'];
			$definition['edges'] = Baton_Workflow_Graph::sanitize_edges( $raw_edges, $all_outer_ids );
		}

		return $definition;
	}

	/**
	 * Sanitize a single ability step (outer or inside a Loop Container).
	 *
	 * @param array<string, mixed> $step             Raw step array.
	 * @param string               $own_step_id      Resolved deduplicated step ID.
	 * @param array<int, string>   $allowed_step_ids Allowed step IDs for mappings.
	 * @param array<string, bool>  $allowed_ids_map  Pre-indexed allowed step IDs.
	 * @param bool                 $allow_loop_src   Whether `'loop'` is an allowed mapping source.
	 * @return array<string, mixed>
	 */
	private static function sanitize_ability_step(
		array $step,
		string $own_step_id,
		array $allowed_step_ids,
		array $allowed_ids_map,
		bool $allow_loop_src
	): array {
		$ability = sanitize_text_field( (string) $step['ability'] );
		$input   = Baton_Input_Sanitizer::sanitize_json_value( $step['input'] ?? array() );

		$raw_mappings = $step['input_mappings'] ?? array();
		if ( is_array( $raw_mappings ) && count( $raw_mappings ) > self::MAX_MAPPINGS_PER_STEP ) {
			$raw_mappings = array_slice( $raw_mappings, 0, self::MAX_MAPPINGS_PER_STEP );
		}

		$sanitized_mappings = Baton_Input_Mapper::sanitize_mappings(
			$raw_mappings,
			$allowed_step_ids,
			$allowed_ids_map,
			$own_step_id,
			$allow_loop_src
		);

		$clean_step = array(
			'ability'             => $ability,
			'input'               => $input,
			'use_previous_output' => ! empty( $step['use_previous_output'] ),
			'input_mappings'      => $sanitized_mappings,
		);

		// Stable editor/graph node id (optional on legacy outer definitions).
		if ( isset( $step['id'] ) && is_string( $step['id'] ) ) {
			$raw_step_id = Baton_Workflow_Graph::sanitize_node_id( $step['id'] );
			if (
				'' !== $raw_step_id
				&& Baton_Workflow_Graph::INPUT_NODE_ID !== $raw_step_id
				&& Baton_Workflow_Graph::LOOP_NODE_ID !== $raw_step_id
				&& Baton_Workflow_Graph::LOOP_OUTPUT_NODE_ID !== $raw_step_id
				&& '' !== $own_step_id
			) {
				$clean_step['id'] = $own_step_id;
			}
		}

		return $clean_step;
	}

	/**
	 * Sanitize a Loop Container node (`type === 'loop'`).
	 *
	 * Rejects inline nested Loop Containers, ensures inner step IDs are
	 * globally unique across the entire workflow, and counts inner steps
	 * against the global `$max_steps` budget.
	 *
	 * @param array<string, mixed> $step             Raw Loop Container array.
	 * @param string               $container_id     Resolved deduplicated container ID.
	 * @param array<string, bool>  $outer_ids_map    Valid outer step/container IDs.
	 * @param array<int, string>   $reserved_all_ids All IDs reserved so far across the workflow (by reference).
	 * @param int                  $total_budget     Current total step count across workflow (by reference).
	 * @param int                  $max_steps        Maximum total steps allowed.
	 * @return array<string, mixed>
	 */
	private static function sanitize_loop_container(
		array $step,
		string $container_id,
		array $outer_ids_map,
		array &$reserved_all_ids,
		int &$total_budget,
		int $max_steps
	): array {
		$raw_label = isset( $step['label'] ) && is_string( $step['label'] )
			? sanitize_text_field( $step['label'] )
			: '';
		if ( strlen( $raw_label ) > self::MAX_LOOP_LABEL_LENGTH ) {
			$raw_label = substr( $raw_label, 0, self::MAX_LOOP_LABEL_LENGTH );
		}

		$raw_loop     = isset( $step['loop'] ) && is_array( $step['loop'] ) ? $step['loop'] : array();
		$raw_source   = isset( $raw_loop['source'] ) && is_string( $raw_loop['source'] )
			? sanitize_text_field( $raw_loop['source'] )
			: 'previous';
		$clean_source = 'previous';

		if ( in_array( $raw_source, self::LOOP_BUILTIN_SOURCES, true ) ) {
			$clean_source = $raw_source;
		} else {
			$candidate_id = Baton_Workflow_Graph::sanitize_node_id( $raw_source );
			if (
				'' !== $candidate_id
				&& $candidate_id !== $container_id
				&& isset( $outer_ids_map[ $candidate_id ] )
			) {
				$clean_source = $candidate_id;
			}
		}

		$clean_loop = array(
			'source' => $clean_source,
			'path'   => '',
		);

		if ( 'static' === $clean_source ) {
			$raw_static = $raw_loop['static'] ?? array();
			if ( is_array( $raw_static ) && self::is_sequential_list( $raw_static ) ) {
				$sanitized_static     = Baton_Input_Sanitizer::sanitize_json_value( array_values( $raw_static ) );
				$clean_loop['static'] = is_array( $sanitized_static ) ? array_values( $sanitized_static ) : array();
			} else {
				$clean_loop['static'] = array();
			}
		} else {
			$raw_path           = isset( $raw_loop['path'] ) ? Baton_Input_Mapper::sanitize_path( (string) $raw_loop['path'] ) : '';
			$clean_loop['path'] = '' !== $raw_path ? $raw_path : '$';
		}

		// Collect valid inner ability steps (reject nested Loop Containers).
		$raw_inner_steps  = isset( $step['steps'] ) && is_array( $step['steps'] ) ? $step['steps'] : array();
		$kept_inner_steps = array();
		foreach ( $raw_inner_steps as $inner ) {
			if ( $total_budget >= $max_steps ) {
				break;
			}
			if ( ! is_array( $inner ) || self::is_loop_container( $inner ) ) {
				continue;
			}
			$ability = isset( $inner['ability'] ) ? sanitize_text_field( (string) $inner['ability'] ) : '';
			if ( '' === $ability ) {
				continue;
			}
			++$total_budget;
			$kept_inner_steps[] = $inner;
		}

		$inner_resolved = Baton_Workflow_Graph::resolve_step_ids( $kept_inner_steps, $reserved_all_ids );
		$inner_ids      = array_values( $inner_resolved['ids_by_index'] );
		foreach ( $inner_ids as $inner_id ) {
			$reserved_all_ids[] = $inner_id;
		}

		// Inner steps can map from `loop`, `initial`, `previous`, any outer
		// upstream step (excluding their own container), or any inner sibling.
		$allowed_inner_map = $outer_ids_map;
		unset( $allowed_inner_map[ $container_id ] );
		foreach ( $inner_ids as $inner_id ) {
			$allowed_inner_map[ $inner_id ] = true;
		}
		$allowed_inner_ids = array_keys( $allowed_inner_map );

		$clean_inner_steps = array();
		foreach ( $kept_inner_steps as $inner_idx => $inner ) {
			$inner_id            = $inner_resolved['ids_by_index'][ $inner_idx ];
			$clean_inner         = self::sanitize_ability_step(
				$inner,
				$inner_id,
				$allowed_inner_ids,
				$allowed_inner_map,
				true
			);
			$clean_inner['id']   = $inner_id;
			$clean_inner_steps[] = $clean_inner;
		}

		$clean_container = array(
			'id'    => $container_id,
			'type'  => self::STEP_TYPE_LOOP,
			'label' => $raw_label,
			'loop'  => $clean_loop,
			'steps' => $clean_inner_steps,
		);

		if ( array_key_exists( 'edges', $step ) && is_array( $step['edges'] ) ) {
			$raw_inner_edges          = count( $step['edges'] ) > self::MAX_EDGES
				? array_slice( $step['edges'], 0, self::MAX_EDGES )
				: $step['edges'];
			$clean_container['edges'] = Baton_Workflow_Graph::sanitize_edges(
				$raw_inner_edges,
				$inner_ids,
				Baton_Workflow_Graph::LOOP_NODE_ID
			);
		}

		return $clean_container;
	}
}
