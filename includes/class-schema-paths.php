<?php
/**
 * JSON Schema path helpers for the workflow editor UI.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Builds path catalogs and I/O summaries from ability schemas.
 */
final class Baton_Schema_Paths {

	/**
	 * Extract the primary non-null JSON Schema type from a schema fragment.
	 *
	 * @param array<string, mixed> $schema Schema fragment.
	 * @return string|null
	 */
	private static function primary_type( array $schema ): ?string {
		$type = $schema['type'] ?? null;

		if ( is_string( $type ) && '' !== $type ) {
			return $type;
		}

		if ( is_array( $type ) ) {
			$first = null;
			foreach ( $type as $candidate ) {
				if ( ! is_string( $candidate ) || '' === $candidate ) {
					continue;
				}
				if ( null === $first ) {
					$first = $candidate;
				}
				if ( 'null' !== $candidate ) {
					return $candidate;
				}
			}
			return $first;
		}

		return null;
	}

	/**
	 * Human-readable type label from a JSON schema type.
	 *
	 * @param array<string, mixed> $schema Schema fragment.
	 * @return string
	 */
	public static function type_label( array $schema ): string {
		$type = self::primary_type( $schema );
		if ( null === $type ) {
			if ( isset( $schema['items'] ) && is_array( $schema['items'] ) ) {
				$type = 'array';
			} elseif ( isset( $schema['properties'] ) && is_array( $schema['properties'] ) && ! empty( $schema['properties'] ) ) {
				$type = 'object';
			}
		}

		switch ( $type ) {
			case 'integer':
				return __( 'Integer', 'baton' );
			case 'number':
				return __( 'Number', 'baton' );
			case 'boolean':
				return __( 'Boolean', 'baton' );
			case 'string':
				return __( 'String', 'baton' );
			case 'array':
				return __( 'Array', 'baton' );
			case 'object':
				return __( 'Object', 'baton' );
			default:
				return __( 'Value', 'baton' );
		}
	}

	/**
	 * I/O kind for UI behavior.
	 *
	 * @param array<string, mixed> $schema Schema.
	 * @return string single_value|object|array|unknown
	 */
	public static function io_kind( array $schema ): string {
		if ( Baton_Input_Mapper::is_scalar_input_schema( $schema ) ) {
			return 'single_value';
		}

		$type = self::primary_type( $schema );

		if ( 'array' === $type || ( null === $type && isset( $schema['items'] ) && is_array( $schema['items'] ) ) ) {
			return 'array';
		}

		if ( isset( $schema['properties'] ) && is_array( $schema['properties'] ) && ! empty( $schema['properties'] ) ) {
			return 'object';
		}

		if ( 'object' === $type ) {
			return 'object';
		}

		return 'unknown';
	}

	/**
	 * Short summary for step node chips.
	 *
	 * @param array<string, mixed> $schema Input or output schema.
	 * @return array{kind: string, type_label: string, summary: string}
	 */
	public static function io_summary( array $schema ): array {
		$kind       = self::io_kind( $schema );
		$type_label = self::type_label( $schema );

		if ( 'single_value' === $kind ) {
			return array(
				'kind'       => $kind,
				'type_label' => $type_label,
				'summary'    => $type_label,
			);
		}

		if ( 'array' === $kind ) {
			$paths   = self::get_output_paths( $schema );
			$preview = self::preview_path_labels( $paths, 3 );

			return array(
				'kind'       => $kind,
				'type_label' => $type_label,
				'summary'    => $preview ? $type_label . ' · ' . $preview : $type_label,
			);
		}

		if ( 'object' === $kind ) {
			$keys    = self::visible_property_keys( $schema );
			$preview = self::preview_keys( $keys, 4 );

			return array(
				'kind'       => $kind,
				'type_label' => $type_label,
				'summary'    => $preview ? $type_label . ' · ' . $preview : $type_label,
			);
		}

		return array(
			'kind'       => 'unknown',
			'type_label' => $type_label,
			'summary'    => $type_label,
		);
	}

	/**
	 * Output path options for source dropdowns.
	 *
	 * @param array<string, mixed> $schema Output schema.
	 * @return array{paths: array<int, array{value: string, label: string}>, selectable: bool, display: array{label: string}|null}
	 */
	public static function output_path_catalog( array $schema ): array {
		$kind = self::io_kind( $schema );

		if ( 'single_value' === $kind ) {
			return array(
				'paths'      => array(),
				'selectable' => false,
				'display'    => array(
					'label' => sprintf(
						/* translators: %s: type name e.g. Integer */
						__( 'Previous step output (%s)', 'baton' ),
						self::type_label( $schema )
					),
				),
			);
		}

		$paths = self::get_output_paths( $schema );

		return array(
			'paths'      => $paths,
			'selectable' => ! empty( $paths ),
			'display'    => null,
		);
	}

	/**
	 * Input target options for target dropdowns.
	 *
	 * @param array<string, mixed> $schema Input schema.
	 * @return array{targets: array<int, array{value: string, label: string}>, selectable: bool, display: array{label: string}|null}
	 */
	public static function input_target_catalog( array $schema ): array {
		if ( Baton_Input_Mapper::is_scalar_input_schema( $schema ) ) {
			return array(
				'targets'    => array(),
				'selectable' => false,
				'display'    => array(
					'label' => sprintf(
						/* translators: %s: type name e.g. Integer */
						__( '%s — entire input', 'baton' ),
						self::type_label( $schema )
					),
				),
			);
		}

		$targets = self::get_paths( $schema, false );

		return array(
			'targets'    => $targets,
			'selectable' => ! empty( $targets ),
			'display'    => null,
		);
	}

	/**
	 * Enumerate dot paths for an output schema.
	 *
	 * @param array<string, mixed> $schema Output schema.
	 * @return array<int, array{value: string, label: string}>
	 */
	public static function get_output_paths( array $schema ): array {
		return self::get_paths( $schema );
	}

	/**
	 * Whether a schema property is a runner-filled context field.
	 *
	 * Baton utility abilities declare `run_id`, `workflow_id`, and `step_id`
	 * input properties with an `x-baton: context` marker: the runner injects
	 * them at execution time, so they are hidden from editor input UIs and
	 * mappable-path catalogs (the schema keeps them for the runner).
	 *
	 * @param array<string, mixed> $prop_schema Property schema.
	 * @return bool
	 */
	public static function is_context_property( array $prop_schema ): bool {
		return isset( $prop_schema['x-baton'] ) && 'context' === $prop_schema['x-baton'];
	}

	/**
	 * Top-level property keys minus runner-filled context fields.
	 *
	 * @param array<string, mixed> $schema JSON Schema fragment.
	 * @return array<int, string>
	 */
	public static function visible_property_keys( array $schema ): array {
		if ( ! isset( $schema['properties'] ) || ! is_array( $schema['properties'] ) ) {
			return array();
		}

		$keys = array();
		foreach ( $schema['properties'] as $key => $prop_schema ) {
			if ( is_array( $prop_schema ) && self::is_context_property( $prop_schema ) ) {
				continue;
			}
			$keys[] = (string) $key;
		}

		return $keys;
	}

	/**
	 * Recursively enumerate dot paths for any JSON schema.
	 *
	 * Exposes both intermediate object/array paths (e.g. "order") and their
	 * leaf subproperties (e.g. "order.id", "order.customer.email") so the
	 * editor can offer subproperty selection in data filter dropdowns.
	 *
	 * @param array<string, mixed> $schema            JSON schema fragment.
	 * @param bool                 $include_wildcards Whether to descend into array items with `*` wildcards.
	 * @return array<int, array{value: string, label: string}>
	 */
	public static function get_paths( array $schema, bool $include_wildcards = true ): array {
		$paths = array();
		self::collect_paths( $schema, '', $paths, 0, $include_wildcards );
		return $paths;
	}

	/**
	 * Maximum nesting depth for path enumeration.
	 */
	private const MAX_PATH_DEPTH = 5;

	/**
	 * Recursive helper for get_paths().
	 *
	 * @param array<string, mixed>                            $schema            Schema fragment.
	 * @param string                                          $prefix            Dot-path prefix built so far.
	 * @param array<int, array{value: string, label: string}> $paths             Collected paths (by-reference).
	 * @param int                                             $depth             Current recursion depth.
	 * @param bool                                            $include_wildcards Whether to emit `*` array-item wildcard paths.
	 */
	private static function collect_paths( array $schema, string $prefix, array &$paths, int $depth, bool $include_wildcards = true ): void {
		if ( $depth >= self::MAX_PATH_DEPTH ) {
			return;
		}

		$type     = self::primary_type( $schema );
		$is_array = 'array' === $type || ( null === $type && isset( $schema['items'] ) && is_array( $schema['items'] ) );

		// Array: descend into items with a wildcard "*" so the runtime
		// can pluck a subproperty from every element.
		if ( $include_wildcards && $is_array && isset( $schema['items'] ) && is_array( $schema['items'] ) ) {
			$item_prefix = '' !== $prefix ? $prefix . '.*' : '*';

			// Emit the bare wildcard path (e.g. "orders.*") so the user can
			// map the entire array if desired.
			$paths[] = array(
				'value' => $item_prefix,
				'label' => $item_prefix,
				'type'  => 'array',
			);

			self::collect_paths( $schema['items'], $item_prefix, $paths, $depth + 1, $include_wildcards );
			return;
		}

		if ( ! isset( $schema['properties'] ) || ! is_array( $schema['properties'] ) ) {
			return;
		}

		foreach ( $schema['properties'] as $key => $prop_schema ) {
			if ( ! is_array( $prop_schema ) ) {
				continue;
			}

			// Runner-filled context fields are never user-mappable.
			if ( self::is_context_property( $prop_schema ) ) {
				continue;
			}

			$path      = '' !== $prefix ? $prefix . '.' . (string) $key : (string) $key;
			$prop_type = self::primary_type( $prop_schema );
			if ( null === $prop_type && isset( $prop_schema['items'] ) && is_array( $prop_schema['items'] ) ) {
				$prop_type = 'array';
			}

			$paths[] = array(
				'value' => $path,
				'label' => $path,
				'type'  => is_string( $prop_type ) ? $prop_type : 'string',
			);

			$has_properties = isset( $prop_schema['properties'] ) && is_array( $prop_schema['properties'] ) && ! empty( $prop_schema['properties'] );
			$has_items      = $include_wildcards && 'array' === $prop_type && isset( $prop_schema['items'] ) && is_array( $prop_schema['items'] );

			if ( 'object' === $prop_type || $has_properties || $has_items ) {
				self::collect_paths( $prop_schema, $path, $paths, $depth + 1, $include_wildcards );
			}
		}
	}

	/**
	 * Preview string from path option labels.
	 *
	 * @param array<int, array{value: string, label: string}> $paths Path options.
	 * @param int                                             $max   Max items.
	 * @return string
	 */
	private static function preview_path_labels( array $paths, int $max ): string {
		$labels = array();
		foreach ( array_slice( $paths, 0, $max ) as $path ) {
			$labels[] = $path['label'];
		}

		if ( count( $paths ) > $max ) {
			$labels[] = '…';
		}

		return implode( ', ', $labels );
	}

	/**
	 * Preview string from property keys.
	 *
	 * @param array<int, string> $keys Keys.
	 * @param int                $max  Max keys.
	 * @return string
	 */
	private static function preview_keys( array $keys, int $max ): string {
		$slice = array_slice( $keys, 0, $max );
		if ( count( $keys ) > $max ) {
			$slice[] = '…';
		}
		return implode( ', ', $slice );
	}
}
