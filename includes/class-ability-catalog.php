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
	 * Get all abilities formatted for admin.
	 *
	 * On WP 7.2+, filters via `has_required_capabilities => true` so abilities
	 * requiring capabilities the current user lacks (e.g. Multisite Super Admin
	 * abilities for a subsite Administrator) are excluded from the editor.
	 *
	 * @return array<int, array<string, mixed>>
	 */
	public static function get_all(): array {
		$abilities = wp_get_abilities();
		$formatted = array();

		foreach ( $abilities as $ability ) {
			if ( ! $ability instanceof WP_Ability ) {
				continue;
			}
			if ( method_exists( $ability, 'get_required_capabilities' ) ) {
				$required_caps = $ability->get_required_capabilities();
				if ( is_array( $required_caps ) ) {
					$allowed = true;
					foreach ( $required_caps as $cap ) {
						if ( is_string( $cap ) && '' !== $cap && ! current_user_can( $cap ) ) {
							$allowed = false;
							break;
						}
					}
					if ( ! $allowed ) {
						continue;
					}
				}
			}
			try {
				$formatted[] = self::format_ability( $ability );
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
	 * Format a single ability.
	 *
	 * @param WP_Ability $ability Ability instance.
	 * @return array<string, mixed>
	 */
	public static function format_ability( WP_Ability $ability ): array {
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
			'category'          => self::get_category_label( $ability ),
			'input_schema'      => $input_schema,
			'output_schema'     => $output_schema,
			'input_is_scalar'   => $is_scalar,
			'scalar_input_type' => $is_scalar ? Baton_Input_Mapper::get_scalar_type( $input_schema ) : '',
			'input_summary'     => Baton_Schema_Paths::io_summary( $input_schema ),
			'output_summary'    => Baton_Schema_Paths::io_summary( $output_schema ),
			'input_targets'     => $input_catalog['targets'],
			'target_selectable' => $input_catalog['selectable'],
			'target_display'    => $input_catalog['display'],
			'output_paths'      => $output_catalog['paths'],
			'source_selectable' => $output_catalog['selectable'],
			'source_display'    => $output_catalog['display'],
			'example_input'     => self::generate_example_input( $input_schema ),
		);
	}

	/**
	 * Get category label for an ability.
	 *
	 * @param WP_Ability $ability Ability instance.
	 * @return string
	 */
	private static function get_category_label( WP_Ability $ability ): string {
		$category_slug = $ability->get_category();

		if ( empty( $category_slug ) ) {
			return __( 'Other', 'baton' );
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

		$required = array();
		if ( isset( $schema['required'] ) && is_array( $schema['required'] ) ) {
			foreach ( $schema['required'] as $req_key ) {
				if ( is_string( $req_key ) && '' !== $req_key ) {
					$required[] = $req_key;
				}
			}
		}

		if ( empty( $required ) ) {
			return array();
		}

		$input = array();

		foreach ( $schema['properties'] as $prop_name => $prop_schema ) {
			if ( ! is_array( $prop_schema ) ) {
				continue;
			}

			// Runner-filled context fields never appear in user-editable input.
			if ( Baton_Schema_Paths::is_context_property( $prop_schema ) ) {
				continue;
			}

			$key = (string) $prop_name;
			if ( ! in_array( $key, $required, true ) ) {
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
