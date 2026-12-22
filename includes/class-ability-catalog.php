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
	 * @return array<int, array<string, mixed>>
	 */
	public static function get_all(): array {
		if ( ! function_exists( 'wp_get_abilities' ) ) {
			return array();
		}

		$abilities = wp_get_abilities();
		$formatted = array();

		foreach ( $abilities as $ability ) {
			$formatted[] = self::format_ability( $ability );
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
			'input_fields'      => Baton_Schema_Paths::visible_property_keys( $input_schema ),
			'output_fields'     => Baton_Input_Mapper::schema_property_keys( $output_schema ),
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

		if ( function_exists( 'wp_get_ability_category' ) ) {
			$category = wp_get_ability_category( $category_slug );
			if ( $category ) {
				return $category->get_label();
			}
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
			return self::get_scalar_example_value( $schema );
		}

		if ( empty( $schema ) || ! isset( $schema['properties'] ) || ! is_array( $schema['properties'] ) ) {
			return array();
		}

		return self::generate_object_example( $schema, 0 );
	}

	/**
	 * Generate an example scalar value from a scalar JSON schema.
	 *
	 * @param array<string, mixed> $schema Scalar schema.
	 * @return mixed
	 */
	private static function get_scalar_example_value( array $schema ) {
		if ( isset( $schema['default'] ) ) {
			return $schema['default'];
		}

		if ( isset( $schema['example'] ) ) {
			return $schema['example'];
		}

		if ( isset( $schema['enum'] ) && is_array( $schema['enum'] ) && ! empty( $schema['enum'] ) ) {
			return self::first_non_null_enum( $schema['enum'] );
		}

		$type = Baton_Input_Mapper::get_scalar_type( $schema );

		if ( 'integer' === $type || 'number' === $type ) {
			$min = isset( $schema['minimum'] ) && is_numeric( $schema['minimum'] ) ? $schema['minimum'] : 0;
			if ( 'integer' === $type ) {
				return max( 1, (int) $min );
			}
			return max( 1, (float) $min );
		}

		if ( 'boolean' === $type ) {
			return false;
		}

		return '';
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
	 * Example value for a schema property.
	 *
	 * @param array<string, mixed> $prop_schema Property schema.
	 * @param int                  $depth       Current recursion depth.
	 * @return mixed
	 */
	private static function get_example_value( array $prop_schema, int $depth = 1 ) {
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
		$type     = null;

		if ( is_string( $raw_type ) ) {
			$type = $raw_type;
		} elseif ( is_array( $raw_type ) ) {
			$non_null = array_values(
				array_filter(
					$raw_type,
					static function ( $t ): bool {
						return is_string( $t ) && 'null' !== $t;
					}
				)
			);
			// Mixed-value schemas (e.g. string|integer|boolean|array|object|null)
			// have no single canonical scalar default; keep null when nullable.
			if ( count( $non_null ) > 1 && in_array( 'null', $raw_type, true ) ) {
				return null;
			}
			$type = $non_null[0] ?? 'null';
		} elseif ( isset( $prop_schema['properties'] ) && is_array( $prop_schema['properties'] ) ) {
			$type = 'object';
		} else {
			$type = 'string';
		}

		switch ( $type ) {
			case 'string':
				return '';
			case 'integer':
				return isset( $prop_schema['minimum'] ) && is_numeric( $prop_schema['minimum'] )
					? (int) $prop_schema['minimum']
					: 0;
			case 'number':
				return isset( $prop_schema['minimum'] ) && is_numeric( $prop_schema['minimum'] )
					? (float) $prop_schema['minimum']
					: 0;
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
