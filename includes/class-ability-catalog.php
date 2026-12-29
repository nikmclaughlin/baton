<?php
/**
 * Ability catalog for admin UI.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Formats registered abilities for JavaScript.
 */
final class Baton_Ability_Catalog {

	/**
	 * Default maximum number of registered abilities to eagerly hydrate in
	 * the editor's inline bootstrap JSON. Sites above this threshold embed
	 * thin summaries for unused abilities and hydrate full schemas on demand.
	 */
	public const DEFAULT_EAGER_HYDRATE_LIMIT = 50;

	/**
	 * Get all abilities formatted for admin.
	 *
	 * On WP 7.2+, filters via `required_capabilities` so abilities requiring
	 * capabilities the current user lacks (e.g. Multisite Super Admin
	 * abilities for a subsite Administrator) are excluded from the editor.
	 *
	 * @return array<int, array<string, mixed>>
	 */
	public static function get_all(): array {
		$visible        = self::collect_visible_abilities();
		$category_cache = array();
		$formatted      = array();

		foreach ( $visible as $ability ) {
			try {
				self::warm_category_cache( $ability, $category_cache );
				$formatted[] = self::format_ability( $ability, $category_cache );
			} catch ( Throwable $e ) {
				if ( defined( 'WP_DEBUG_LOG' ) && WP_DEBUG_LOG ) {
					// phpcs:ignore WordPress.PHP.DevelopmentFunctions.error_log_error_log -- server-side diagnostic only when WP_DEBUG_LOG is enabled.
					error_log( sprintf( 'Baton: failed to format ability "%s": %s', $ability->get_name(), $e->getMessage() ) );
				}
			}
		}

		usort(
			$formatted,
			static function ( array $a, array $b ): int {
				return strcmp( $a['label'], $b['label'] );
			}
		);

		return $formatted;
	}

	/**
	 * Build the editor bootstrap catalog payload.
	 *
	 * When the total visible registered abilities count is at or below the
	 * eager threshold (filterable via `baton_catalog_eager_hydrate_limit`,
	 * default 50), every ability is fully hydrated inline for zero extra HTTP
	 * round-trips on small sites.
	 *
	 * Above the threshold, only abilities referenced in `$hydrate_slugs`
	 * (steps already present in the current workflow) are fully hydrated; all
	 * other abilities are emitted as thin summaries (`hydrated => false`) and
	 * hydrated on demand via `GET /baton/v1/ability-detail`.
	 *
	 * @param array<int, string> $hydrate_slugs Ability slugs to eagerly hydrate regardless of threshold.
	 * @param int|null           $eager_limit   Optional explicit threshold override (null uses filtered default).
	 * @return array<int, array<string, mixed>>
	 */
	public static function get_editor_bootstrap( array $hydrate_slugs = array(), ?int $eager_limit = null ): array {
		if ( null === $eager_limit ) {
			/**
			 * Filters the maximum number of registered abilities to eagerly
			 * hydrate in the editor's inline bootstrap payload.
			 *
			 * @param int $limit Default 50.
			 */
			$filtered    = apply_filters( 'baton_catalog_eager_hydrate_limit', self::DEFAULT_EAGER_HYDRATE_LIMIT );
			$eager_limit = is_numeric( $filtered ) ? max( 0, (int) $filtered ) : self::DEFAULT_EAGER_HYDRATE_LIMIT;
		} else {
			$eager_limit = max( 0, $eager_limit );
		}

		$visible        = self::collect_visible_abilities();
		$eager_all      = count( $visible ) <= $eager_limit;
		$hydrate_lookup = array();

		if ( ! $eager_all ) {
			foreach ( $hydrate_slugs as $slug ) {
				if ( is_string( $slug ) && '' !== $slug ) {
					$hydrate_lookup[ $slug ] = true;
				}
			}
		}

		$category_cache = array();
		$formatted      = array();

		foreach ( $visible as $ability ) {
			try {
				self::warm_category_cache( $ability, $category_cache );
				if ( $eager_all || isset( $hydrate_lookup[ $ability->get_name() ] ) ) {
					$formatted[] = self::format_ability( $ability, $category_cache );
				} else {
					$formatted[] = self::format_summary( $ability, $category_cache );
				}
			} catch ( Throwable $e ) {
				if ( defined( 'WP_DEBUG_LOG' ) && WP_DEBUG_LOG ) {
					// phpcs:ignore WordPress.PHP.DevelopmentFunctions.error_log_error_log -- server-side diagnostic only when WP_DEBUG_LOG is enabled.
					error_log( sprintf( 'Baton: failed to format ability "%s": %s', $ability->get_name(), $e->getMessage() ) );
				}
			}
		}

		usort(
			$formatted,
			static function ( array $a, array $b ): int {
				return strcmp( $a['label'], $b['label'] );
			}
		);

		return $formatted;
	}

	/**
	 * Format a single ability by slug on demand.
	 *
	 * Enforces the same capability visibility checks as `get_all()`.
	 *
	 * @param string $slug Ability slug (e.g. `plugin/ability-name`).
	 * @return array<string, mixed>|null Full formatted ability, or null if missing/inaccessible.
	 */
	public static function get_one( string $slug ): ?array {
		if ( '' === $slug ) {
			return null;
		}

		if ( function_exists( 'wp_has_ability' ) && ! wp_has_ability( $slug ) ) {
			return null;
		}

		$ability = wp_get_ability( $slug );
		if ( ! $ability instanceof WP_Ability ) {
			return null;
		}

		$cap_cache = array();
		if ( ! self::is_ability_visible( $ability, $cap_cache ) ) {
			return null;
		}

		try {
			return self::format_ability( $ability );
		} catch ( Throwable $e ) {
			if ( defined( 'WP_DEBUG_LOG' ) && WP_DEBUG_LOG ) {
				// phpcs:ignore WordPress.PHP.DevelopmentFunctions.error_log_error_log -- server-side diagnostic only when WP_DEBUG_LOG is enabled.
				error_log( sprintf( 'Baton: failed to format ability "%s": %s', $ability->get_name(), $e->getMessage() ) );
			}
			return null;
		}
	}

	/**
	 * Format a thin summary for one ability (no raw schemas, path catalogs,
	 * or generated example input).
	 *
	 * Uses the 4-path early-stop `Baton_Schema_Paths::io_summary()` so large
	 * catalogs bootstrap in milliseconds without allocating full path trees.
	 *
	 * @param WP_Ability            $ability        Ability instance.
	 * @param array<string, string> $category_cache Optional pre-warmed category slug => label map.
	 * @return array<string, mixed>
	 */
	public static function format_summary( WP_Ability $ability, array $category_cache = array() ): array {
		$input_schema  = $ability->get_input_schema();
		$output_schema = $ability->get_output_schema();

		return array(
			'slug'            => $ability->get_name(),
			'label'           => $ability->get_label(),
			'description'     => $ability->get_description(),
			'category'        => self::get_category_label( $ability, $category_cache ),
			'annotations'     => self::get_ability_annotations( $ability ),
			'input_is_scalar' => Baton_Input_Mapper::is_scalar_input_schema( $input_schema ),
			'input_summary'   => Baton_Schema_Paths::io_summary( $input_schema ),
			'output_summary'  => Baton_Schema_Paths::io_summary( $output_schema ),
			'has_input'       => ! empty( $input_schema ),
			'has_output'      => ! empty( $output_schema ),
			'hydrated'        => false,
		);
	}

	/**
	 * Format a single ability with full schemas, path catalogs, and example input.
	 *
	 * @param WP_Ability            $ability        Ability instance.
	 * @param array<string, string> $category_cache Optional pre-warmed category slug => label map.
	 * @return array<string, mixed>
	 */
	public static function format_ability( WP_Ability $ability, array $category_cache = array() ): array {
		$name = $ability->get_name();

		$input_schema  = $ability->get_input_schema();
		$output_schema = $ability->get_output_schema();

		$is_scalar      = Baton_Input_Mapper::is_scalar_input_schema( $input_schema );
		$input_catalog  = Baton_Schema_Paths::input_target_catalog( $input_schema );
		$output_catalog = Baton_Schema_Paths::output_path_catalog( $output_schema );

		return array(
			'slug'              => $name,
			'label'             => $ability->get_label(),
			'description'       => $ability->get_description(),
			'category'          => self::get_category_label( $ability, $category_cache ),
			'annotations'       => self::get_ability_annotations( $ability ),
			'input_schema'      => $input_schema,
			'output_schema'     => $output_schema,
			'input_is_scalar'   => $is_scalar,
			'scalar_input_type' => $is_scalar ? Baton_Input_Mapper::get_scalar_type( $input_schema ) : '',
			'input_summary'     => Baton_Schema_Paths::io_summary( $input_schema ),
			'output_summary'    => Baton_Schema_Paths::io_summary( $output_schema, $output_catalog['paths'] ),
			'input_targets'     => $input_catalog['targets'],
			'target_selectable' => $input_catalog['selectable'],
			'target_display'    => $input_catalog['display'],
			'output_paths'      => $output_catalog['paths'],
			'source_selectable' => $output_catalog['selectable'],
			'source_display'    => $output_catalog['display'],
			'example_input'     => self::generate_example_input( $input_schema ),
			'hydrated'          => true,
		);
	}

	/**
	 * Read and normalize declared annotations for a WP_Ability instance.
	 *
	 * @param WP_Ability $ability Ability instance.
	 * @return array{readonly: bool|null, destructive: bool|null, idempotent: bool|null, open_world: bool|null}
	 */
	public static function get_ability_annotations( WP_Ability $ability ): array {
		return self::normalize_annotations( $ability->get_meta_item( 'annotations' ) );
	}

	/**
	 * Normalize raw ability annotation metadata into canonical three-state flags.
	 *
	 * Preserves WordPress Core Abilities API three-state semantics (`true`,
	 * `false`, or `null` when undeclared/non-boolean) and accepts both WP core
	 * keys (`readonly`, `destructive`, `idempotent`, `open_world`) and MCP-style
	 * hint aliases (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
	 * `openWorldHint`) when the canonical key is absent or non-boolean.
	 *
	 * @param mixed $raw Raw annotations value (array, stdClass, or unknown shape).
	 * @return array{readonly: bool|null, destructive: bool|null, idempotent: bool|null, open_world: bool|null}
	 */
	public static function normalize_annotations( $raw ): array {
		if ( $raw instanceof stdClass ) {
			$raw = get_object_vars( $raw );
		}

		if ( ! is_array( $raw ) ) {
			return array(
				'readonly'    => null,
				'destructive' => null,
				'idempotent'  => null,
				'open_world'  => null,
			);
		}

		return array(
			'readonly'    => self::resolve_annotation_bool( $raw, array( 'readonly', 'read_only', 'readOnlyHint', 'readOnly' ) ),
			'destructive' => self::resolve_annotation_bool( $raw, array( 'destructive', 'destructiveHint' ) ),
			'idempotent'  => self::resolve_annotation_bool( $raw, array( 'idempotent', 'idempotentHint' ) ),
			'open_world'  => self::resolve_annotation_bool( $raw, array( 'open_world', 'openWorldHint', 'openWorld', 'open_world_hint' ) ),
		);
	}

	/**
	 * Resolve the first strict boolean value from a prioritized list of keys.
	 *
	 * @param array<string|int, mixed> $data Raw annotations map.
	 * @param array<int, string>       $keys Candidate keys in priority order.
	 * @return bool|null
	 */
	private static function resolve_annotation_bool( array $data, array $keys ): ?bool {
		foreach ( $keys as $key ) {
			if ( array_key_exists( $key, $data ) && is_bool( $data[ $key ] ) ) {
				return $data[ $key ];
			}
		}

		return null;
	}

	/**
	 * Collect all registered abilities visible to the current user, memoizing
	 * capability checks per pass.
	 *
	 * @return array<int, WP_Ability>
	 */
	private static function collect_visible_abilities(): array {
		$abilities = wp_get_abilities();
		$visible   = array();
		$cap_cache = array();

		foreach ( $abilities as $ability ) {
			if ( ! $ability instanceof WP_Ability ) {
				continue;
			}
			if ( ! self::is_ability_visible( $ability, $cap_cache ) ) {
				continue;
			}
			$visible[] = $ability;
		}

		return $visible;
	}

	/**
	 * Check whether an ability's required capabilities (WP 7.2+) are satisfied
	 * by the current user, memoizing capability checks in `$cap_cache`.
	 *
	 * @param WP_Ability          $ability   Ability instance.
	 * @param array<string, bool> $cap_cache Capability check cache (by-reference).
	 * @return bool
	 */
	private static function is_ability_visible( WP_Ability $ability, array &$cap_cache ): bool {
		if ( ! method_exists( $ability, 'get_required_capabilities' ) ) {
			return true;
		}

		$required_caps = $ability->get_required_capabilities();
		if ( ! is_array( $required_caps ) ) {
			return true;
		}

		foreach ( $required_caps as $cap ) {
			if ( ! is_string( $cap ) || '' === $cap ) {
				continue;
			}
			if ( ! array_key_exists( $cap, $cap_cache ) ) {
				$cap_cache[ $cap ] = current_user_can( $cap );
			}
			if ( ! $cap_cache[ $cap ] ) {
				return false;
			}
		}

		return true;
	}

	/**
	 * Populate `$category_cache` for an ability's category slug if not yet cached.
	 *
	 * @param WP_Ability            $ability        Ability instance.
	 * @param array<string, string> $category_cache Category slug => label cache (by-reference).
	 */
	private static function warm_category_cache( WP_Ability $ability, array &$category_cache ): void {
		$category_slug = $ability->get_category();

		if ( empty( $category_slug ) || array_key_exists( $category_slug, $category_cache ) ) {
			return;
		}

		$category                         = wp_get_ability_category( $category_slug );
		$category_cache[ $category_slug ] = $category ? $category->get_label() : $category_slug;
	}

	/**
	 * Get category label for an ability.
	 *
	 * @param WP_Ability            $ability        Ability instance.
	 * @param array<string, string> $category_cache Optional pre-warmed category slug => label map.
	 * @return string
	 */
	private static function get_category_label( WP_Ability $ability, array $category_cache = array() ): string {
		$category_slug = $ability->get_category();

		if ( empty( $category_slug ) ) {
			return __( 'Other', 'baton' );
		}

		if ( array_key_exists( $category_slug, $category_cache ) ) {
			return $category_cache[ $category_slug ];
		}

		$category = wp_get_ability_category( $category_slug );
		if ( $category ) {
			return $category->get_label();
		}

		return $category_slug;
	}

	/**
	 * Maximum nesting depth when generating example input for nested objects.
	 */
	private const MAX_EXAMPLE_DEPTH = 5;

	/**
	 * Generate example input from JSON schema.
	 *
	 * Recurses into nested object schemas (depth-guarded) so required nested
	 * properties (such as `where.type`) start populated and Raw JSON mode
	 * begins with a valid structure. Runner-filled `x-baton: context` fields
	 * are always excluded at every nesting depth.
	 *
	 * @param array<string, mixed> $schema Input schema.
	 * @return mixed
	 */
	public static function generate_example_input( array $schema ) {
		if ( Baton_Input_Mapper::is_scalar_input_schema( $schema ) ) {
			return self::get_example_value( $schema, 0, true );
		}

		if ( empty( $schema ) || ! isset( $schema['properties'] ) || ! is_array( $schema['properties'] ) ) {
			return array();
		}

		return self::generate_object_example( $schema, 0 );
	}

	/**
	 * Recursively generate an associative array of example properties for an
	 * object schema.
	 *
	 * Only `required` properties are populated so optional fields (such as
	 * email/date filters with strict `format` rules or `minItems` arrays) stay
	 * cleanly omitted rather than emitting empty placeholder values that fail
	 * schema validation at run time.
	 *
	 * @param array<string, mixed> $schema Object schema.
	 * @param int                  $depth  Current recursion depth.
	 * @return array<string, mixed>
	 */
	private static function generate_object_example( array $schema, int $depth ): array {
		if ( $depth >= self::MAX_EXAMPLE_DEPTH ) {
			return array();
		}

		if ( ! isset( $schema['properties'] ) || ! is_array( $schema['properties'] ) ) {
			return array();
		}

		$required_keys = array();
		if ( isset( $schema['required'] ) && is_array( $schema['required'] ) ) {
			foreach ( $schema['required'] as $req_key ) {
				if ( is_string( $req_key ) && '' !== $req_key ) {
					$required_keys[] = $req_key;
				}
			}
		}

		if ( empty( $required_keys ) ) {
			return array();
		}

		$required_map = array_flip( $required_keys );
		$input        = array();

		foreach ( $schema['properties'] as $prop_name => $prop_schema ) {
			if ( ! is_array( $prop_schema ) ) {
				continue;
			}

			// Runner-filled context fields never appear in user-editable input.
			if ( Baton_Schema_Paths::is_context_property( $prop_schema ) ) {
				continue;
			}

			$key = (string) $prop_name;
			if ( ! isset( $required_map[ $key ] ) ) {
				continue;
			}

			$input[ $key ] = self::get_example_value( $prop_schema, $depth + 1 );
		}

		return $input;
	}

	/**
	 * Example value for a schema property or top-level scalar schema.
	 *
	 * @param array<string, mixed> $prop_schema  Property schema.
	 * @param int                  $depth        Current recursion depth.
	 * @param bool                 $min_positive Clamp integer/number defaults to at least 1 (top-level scalar input).
	 * @return mixed
	 */
	private static function get_example_value( array $prop_schema, int $depth = 1, bool $min_positive = false ) {
		if ( isset( $prop_schema['default'] ) ) {
			return $prop_schema['default'];
		}

		if ( isset( $prop_schema['example'] ) ) {
			return $prop_schema['example'];
		}

		if ( isset( $prop_schema['enum'] ) && is_array( $prop_schema['enum'] ) && ! empty( $prop_schema['enum'] ) ) {
			return self::first_non_null_enum( $prop_schema['enum'] );
		}

		$raw_type = $prop_schema['type'] ?? null;
		$non_null = Baton_Schema_Paths::extract_non_null_types( $prop_schema );

		if ( $min_positive ) {
			$type = Baton_Input_Mapper::get_scalar_type( $prop_schema );
		} elseif ( is_array( $raw_type ) && count( $non_null ) > 1 && in_array( 'null', $raw_type, true ) ) {
			// Mixed-value schemas (e.g. string|integer|boolean|array|object|null)
			// have no single canonical scalar default; keep null when nullable.
			return null;
		} elseif ( ! empty( $non_null ) ) {
			$type = $non_null[0];
		} elseif ( null !== $raw_type ) {
			$type = 'null';
		} else {
			$type = 'string';
		}

		switch ( $type ) {
			case 'string':
				return '';
			case 'integer':
				$min = isset( $prop_schema['minimum'] ) && is_numeric( $prop_schema['minimum'] )
					? (int) $prop_schema['minimum']
					: 0;
				return $min_positive ? max( 1, $min ) : $min;
			case 'number':
				$min = isset( $prop_schema['minimum'] ) && is_numeric( $prop_schema['minimum'] )
					? (float) $prop_schema['minimum']
					: 0;
				return $min_positive ? max( 1, $min ) : $min;
			case 'boolean':
				return false;
			case 'array':
				return array();
			case 'object':
				if (
					$depth < self::MAX_EXAMPLE_DEPTH
					&& isset( $prop_schema['properties'] )
					&& is_array( $prop_schema['properties'] )
					&& ! empty( $prop_schema['properties'] )
				) {
					$nested = self::generate_object_example( $prop_schema, $depth );
					if ( ! empty( $nested ) ) {
						return $nested;
					}
				}
				return new stdClass();
			default:
				return null;
		}
	}

	/**
	 * Pick the first non-null value from a JSON Schema enum list.
	 *
	 * @param array<int, mixed> $values Enum values.
	 * @return mixed
	 */
	private static function first_non_null_enum( array $values ) {
		foreach ( $values as $val ) {
			if ( null !== $val ) {
				return $val;
			}
		}

		return $values[0] ?? null;
	}
}
