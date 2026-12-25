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
	 * Get workflow definition for a post.
	 *
	 * @param int $post_id Post ID.
	 * @return array<string, mixed>
	 */
	public static function get_definition( int $post_id ): array {
		$stored = get_post_meta( $post_id, self::META_DEFINITION, true );

		if ( ! is_array( $stored ) ) {
			return self::default_definition();
		}

		return wp_parse_args(
			$stored,
			self::default_definition()
		);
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
	 * Lightweight published workflow headers (ascending by ID) exposed on a given surface.
	 *
	 * Queries only `ID`, `post_title`, `post_excerpt`, and the `_baton_external_surfaces`
	 * meta value so heavy `_baton_workflow_definition` and `_baton_editor_layout` blobs
	 * are never hydrated into memory or postmeta caches.
	 *
	 * @param string $surface Surface slug (self::SURFACE_*).
	 * @return array<int, array{ID: int, post_title: string, post_excerpt: string}>
	 */
	public static function get_exposed_workflow_headers( string $surface ): array {
		global $wpdb;

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Lightweight single-join query avoids hydrating postmeta blobs.
		$rows = $wpdb->get_results(
			$wpdb->prepare(
				"SELECT p.ID, p.post_title, p.post_excerpt, pm.meta_value
				 FROM {$wpdb->posts} AS p
				 INNER JOIN {$wpdb->postmeta} AS pm
				     ON pm.post_id = p.ID AND pm.meta_key = %s
				 WHERE p.post_type = %s
				     AND p.post_status = 'publish'
				 ORDER BY p.ID ASC",
				self::META_SURFACES,
				self::POST_TYPE
			)
		);

		if ( ! is_array( $rows ) || empty( $rows ) ) {
			return array();
		}

		$exposed = array();
		$seen    = array();
		foreach ( $rows as $row ) {
			$post_id = (int) $row->ID;
			if ( isset( $seen[ $post_id ] ) ) {
				continue;
			}
			$surfaces = self::parse_raw_surfaces_meta( (string) $row->meta_value );
			if ( in_array( $surface, $surfaces, true ) ) {
				$seen[ $post_id ] = true;
				$exposed[]        = array(
					'ID'           => $post_id,
					'post_title'   => (string) $row->post_title,
					'post_excerpt' => (string) $row->post_excerpt,
				);
			}
		}

		return $exposed;
	}

	/**
	 * Safely parse a raw `_baton_external_surfaces` meta_value string without
	 * invoking PHP `unserialize()` (avoiding object-injection sinks).
	 *
	 * Handles both WordPress-serialized string arrays (`a:N:{...;s:L:"slug";}`)
	 * and JSON-encoded surface arrays.
	 *
	 * @param string $raw Raw `wp_postmeta.meta_value` string.
	 * @return array<int, string> Sanitized surface slugs.
	 */
	private static function parse_raw_surfaces_meta( string $raw ): array {
		$trimmed = trim( $raw );
		if ( '' === $trimmed ) {
			return array();
		}

		if ( is_serialized( $trimmed ) ) {
			$values = array();
			if ( preg_match_all( '/(?:i:\d+|s:\d+:"[^"]*");s:(\d+):"([a-z0-9_-]+)";/', $trimmed, $matches, PREG_SET_ORDER ) ) {
				foreach ( $matches as $match ) {
					if ( strlen( $match[2] ) === (int) $match[1] ) {
						$values[] = $match[2];
					}
				}
			}
			return self::sanitize_surfaces( $values );
		}

		return self::sanitize_surfaces( $trimmed );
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
		}

		return array_intersect_key( $layout, $valid );
	}

	/**
	 * Sanitize definition from request/JSON.
	 *
	 * @param mixed $raw Raw definition (may be a non-array from corrupt meta).
	 * @return array<string, mixed>
	 */
	public static function sanitize_definition( $raw ) {
		if ( ! is_array( $raw ) ) {
			return self::default_definition();
		}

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
		foreach ( $raw['steps'] as $step ) {
			if ( count( $kept_raw_steps ) >= $max_steps ) {
				break;
			}
			if ( ! is_array( $step ) ) {
				continue;
			}

			$ability = isset( $step['ability'] ) ? sanitize_text_field( (string) $step['ability'] ) : '';
			if ( '' === $ability ) {
				continue;
			}

			$kept_raw_steps[] = $step;
		}

		$resolved_ids     = Baton_Workflow_Graph::resolve_step_ids( $kept_raw_steps );
		$all_step_ids     = array_values( $resolved_ids['ids_by_index'] );
		$all_step_ids_map = array_fill_keys( $all_step_ids, true );

		foreach ( $kept_raw_steps as $idx => $step ) {
			$ability     = sanitize_text_field( (string) $step['ability'] );
			$input       = Baton_Input_Sanitizer::sanitize_json_value( $step['input'] ?? array() );
			$own_step_id = $resolved_ids['ids_by_index'][ $idx ];

			$raw_mappings = $step['input_mappings'] ?? array();
			if ( is_array( $raw_mappings ) && count( $raw_mappings ) > self::MAX_MAPPINGS_PER_STEP ) {
				$raw_mappings = array_slice( $raw_mappings, 0, self::MAX_MAPPINGS_PER_STEP );
			}

			$sanitized_mappings = Baton_Input_Mapper::sanitize_mappings( $raw_mappings, $all_step_ids, $all_step_ids_map, $own_step_id );

			$clean_step = array(
				'ability'             => $ability,
				'input'               => $input,
				'use_previous_output' => ! empty( $step['use_previous_output'] ),
				'input_mappings'      => $sanitized_mappings,
			);

			// Stable editor/graph node id (optional on legacy definitions).
			// Store the deduplicated resolved ID so persisted step IDs always
			// agree with sanitized edges and input_mappings.
			if ( isset( $step['id'] ) && is_string( $step['id'] ) ) {
				$raw_step_id = Baton_Workflow_Graph::sanitize_node_id( $step['id'] );
				if ( '' !== $raw_step_id && Baton_Workflow_Graph::INPUT_NODE_ID !== $raw_step_id && '' !== $own_step_id ) {
					$clean_step['id'] = $own_step_id;
				}
			}

			// Sanitize optional loop config.
			if ( isset( $step['loop'] ) && is_array( $step['loop'] ) ) {
				$loop_field = isset( $step['loop']['field'] )
					? Baton_Input_Mapper::sanitize_field_name( (string) $step['loop']['field'] )
					: '';

				if ( '' !== $loop_field ) {
					$clean_step['loop'] = array(
						'field' => $loop_field,
					);
				}
			}

			$definition['steps'][] = $clean_step;
		}

		// Optional persisted DAG edges. Omit when absent so legacy linear
		// definitions stay untouched and infer linear edges at runtime.
		if ( array_key_exists( 'edges', $raw ) && is_array( $raw['edges'] ) ) {
			$raw_edges           = count( $raw['edges'] ) > self::MAX_EDGES
				? array_slice( $raw['edges'], 0, self::MAX_EDGES )
				: $raw['edges'];
			$definition['edges'] = Baton_Workflow_Graph::sanitize_edges( $raw_edges, $all_step_ids );
		}

		return $definition;
	}
}
