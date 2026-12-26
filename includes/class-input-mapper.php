<?php
/**
 * Resolves field-level mappings from workflow / previous-step data.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Dot-path extraction and input mapping for workflow steps.
 */
final class Baton_Input_Mapper {

	/**
	 * JSON Schema types treated as scalar ability input (whole value, not an object).
	 *
	 * @var array<int, string>
	 */
	private static $scalar_types = array( 'integer', 'number', 'string', 'boolean' );

	/**
	 * Maximum recursion depth when interpolating template tokens in nested inputs.
	 */
	private const MAX_INTERPOLATE_DEPTH = 10;

	/**
	 * Default maximum byte length of an interpolated template string (256 KiB).
	 */
	public const MAX_INTERPOLATED_BYTES = 262144;

	/**
	 * Maximum number of dot-path segments permitted in read/write operations.
	 */
	public const MAX_PATH_SEGMENTS = 16;

	/**
	 * Maximum nested wildcard `*` recursion depth in get_value_at_path().
	 */
	public const MAX_WILDCARD_DEPTH = 5;

	/**
	 * Matches prefix-scoped Baton template tokens (`{{previous.<path>}}`,
	 * `{{initial.<path>}}`, `{{loop.<path>}}`, `{{steps.<step_id>.<path>}}`,
	 * or `{{steps.<step_id>}}`) with an optional leading backslash escape (`\{{...}}`).
	 *
	 * Arbitrary non-Baton braces (e.g. `{{customer_name}}`) do not match and
	 * are left untouched.
	 */
	public const TEMPLATE_TOKEN_PATTERN = '/(\\\\)?\{\{\s*(previous|initial|steps|loop)\.([a-zA-Z0-9_*-]+(?:\.[a-zA-Z0-9_*-]+)*)\s*\}\}/';

	/**
	 * Whether the ability input schema is a single scalar value.
	 *
	 * @param array<string, mixed> $schema Input schema.
	 * @return bool
	 */
	public static function is_scalar_input_schema( array $schema ): bool {
		if ( empty( $schema ) ) {
			return false;
		}

		if ( isset( $schema['properties'] ) && is_array( $schema['properties'] ) && ! empty( $schema['properties'] ) ) {
			return false;
		}

		$type = $schema['type'] ?? null;

		if ( is_array( $type ) ) {
			$has_scalar = false;
			foreach ( $type as $t ) {
				if ( 'null' === $t ) {
					continue;
				}
				if ( ! is_string( $t ) || ! in_array( $t, self::$scalar_types, true ) ) {
					return false;
				}
				$has_scalar = true;
			}
			return $has_scalar;
		}

		return is_string( $type ) && in_array( $type, self::$scalar_types, true );
	}

	/**
	 * Primary scalar type from an input schema.
	 *
	 * @param array<string, mixed> $schema Input schema.
	 * @return string
	 */
	public static function get_scalar_type( array $schema ): string {
		$type = $schema['type'] ?? 'string';

		if ( is_array( $type ) ) {
			foreach ( self::$scalar_types as $scalar ) {
				if ( in_array( $scalar, $type, true ) ) {
					return $scalar;
				}
			}
			return 'string';
		}

		return in_array( $type, self::$scalar_types, true ) ? $type : 'string';
	}

	/**
	 * Convert a resolved value into a predictable string representation for
	 * template interpolation and string-schema coercion.
	 *
	 * @param mixed $value Resolved value.
	 * @return string
	 */
	public static function stringify_value( $value ): string {
		if ( is_string( $value ) ) {
			return $value;
		}

		if ( is_bool( $value ) ) {
			return $value ? 'true' : 'false';
		}

		if ( is_int( $value ) || is_float( $value ) ) {
			return (string) $value;
		}

		if ( is_array( $value ) || is_object( $value ) ) {
			$encoded = wp_json_encode( $value );
			return false !== $encoded ? $encoded : '';
		}

		return '';
	}

	/**
	 * Resolve prefix-scoped Baton template tokens inside a single string value.
	 *
	 * Supported roots:
	 * - `{{previous.<dot.path>}}` (last upstream parent output)
	 * - `{{initial.<dot.path>}}` (workflow-level initial input)
	 * - `{{loop.<dot.path>}}` (active Loop Container iteration context: `item`, `iteration`, `input_count`)
	 * - `{{steps.<step_id>.<dot.path>}}` / `{{steps.<step_id>}}` (any upstream step output)
	 *
	 * Escaped tokens (`\{{previous.foo}}`) unescape to literal `{{previous.foo}}`.
	 * Non-Baton braces (e.g. `{{customer_name}}`) are left untouched.
	 * Unresolved paths degrade cleanly to an empty string and append a warning.
	 *
	 * @param string                                                                $template        Raw template string.
	 * @param mixed                                                                 $previous_output Previous step output.
	 * @param array<string, mixed>                                                  $initial_input   Workflow-level input.
	 * @param array<string, mixed>                                                  $outputs_by_step Upstream step outputs keyed by step ID.
	 * @param array<int, array{field: string, root: string, raw_path: string}>|null $unresolved     Optional collector for unresolved/empty-array upstream template tokens.
	 * @param string                                                                $field_prefix    Optional field dot path for unresolved token diagnostics.
	 * @param array<string, mixed>|null                                             $loop_context    Optional active Loop Container iteration context.
	 * @return array{value: string, warnings: array<int, string>}
	 */
	public static function interpolate_string(
		string $template,
		$previous_output,
		array $initial_input = array(),
		array $outputs_by_step = array(),
		?array &$unresolved = null,
		string $field_prefix = '',
		?array $loop_context = null
	): array {
		if ( false === strpos( $template, '{{' ) ) {
			return array(
				'value'    => $template,
				'warnings' => array(),
			);
		}

		$warnings         = array();
		$max_bytes        = max( 1024, (int) apply_filters( 'baton_max_interpolated_bytes', self::MAX_INTERPOLATED_BYTES ) );
		$exceeded         = false;
		$accum            = strlen( $template );
		$track_unresolved = null !== $unresolved;

		$resolved = preg_replace_callback(
			self::TEMPLATE_TOKEN_PATTERN,
			static function ( array $matches ) use ( $previous_output, $initial_input, $outputs_by_step, $loop_context, &$warnings, $max_bytes, &$exceeded, &$accum, $track_unresolved, &$unresolved, $field_prefix ): string {
				if ( '' !== $matches[1] ) {
					return substr( $matches[0], 1 );
				}

				if ( $exceeded ) {
					return '';
				}

				$full_token = $matches[0];
				$root       = $matches[2];
				$raw_path   = $matches[3];

				if ( 'steps' === $root ) {
					if ( false !== strpos( $raw_path, '.' ) ) {
						list( $source_key, $dot_path ) = explode( '.', $raw_path, 2 );
					} else {
						$source_key = $raw_path;
						$dot_path   = '';
					}
				} else {
					$source_key = $root;
					$dot_path   = $raw_path;
				}

				$source_data = self::resolve_source_data( $source_key, $previous_output, $initial_input, $outputs_by_step, $loop_context );

				if ( null === $source_data ) {
					if ( $track_unresolved && 'initial' !== $root && 'loop' !== $root ) {
						$unresolved[] = array(
							'field'    => $field_prefix,
							'root'     => $root,
							'raw_path' => $raw_path,
						);
					}
					$warnings[] = sprintf(
						/* translators: 1: template token, 2: source label */
						__( 'Template token "%1$s" could not be resolved: no %2$s data available.', 'baton' ),
						$full_token,
						self::source_label( $source_key )
					);
					return '';
				}

				$value = self::get_value_at_path( $source_data, $dot_path );

				if ( null === $value ) {
					if ( $track_unresolved && 'initial' !== $root && 'loop' !== $root ) {
						$unresolved[] = array(
							'field'    => $field_prefix,
							'root'     => $root,
							'raw_path' => $raw_path,
						);
					}
					$warnings[] = sprintf(
						/* translators: 1: template token, 2: dot path, 3: source label */
						__( 'Template token "%1$s" could not be resolved: path "%2$s" not found in %3$s.', 'baton' ),
						$full_token,
						'' !== $dot_path ? $dot_path : $raw_path,
						self::source_label( $source_key )
					);
					return '';
				}

				if ( $track_unresolved && array() === $value && 'initial' !== $root && 'loop' !== $root ) {
					$unresolved[] = array(
						'field'    => $field_prefix,
						'root'     => $root,
						'raw_path' => $raw_path,
					);
				}

				$replacement = self::stringify_value( $value );
				$next_size   = $accum - strlen( $full_token ) + strlen( $replacement );

				if ( $next_size > $max_bytes ) {
					$exceeded   = true;
					$remaining  = max( 0, $max_bytes - ( $accum - strlen( $full_token ) ) );
					$accum      = $max_bytes;
					$warnings[] = sprintf(
						/* translators: %d: maximum byte length */
						__( 'Template interpolation truncated: output exceeded the %d-byte safety limit.', 'baton' ),
						$max_bytes
					);
					return substr( $replacement, 0, $remaining );
				}

				$accum = $next_size;

				return $replacement;
			},
			$template
		);

		$final_value = is_string( $resolved ) ? $resolved : $template;
		if ( strlen( $final_value ) > $max_bytes ) {
			$final_value = substr( $final_value, 0, $max_bytes );
		}

		return array(
			'value'    => $final_value,
			'warnings' => $warnings,
		);
	}

	/**
	 * Recursively interpolate Baton template tokens across string values in a
	 * step's static input (scalar string, top-level fields, nested objects, and
	 * string array elements). Non-string primitives are returned untouched.
	 *
	 * @param mixed                                                                 $input           Static step input value.
	 * @param mixed                                                                 $previous_output Previous step output.
	 * @param array<string, mixed>                                                  $initial_input   Workflow-level input.
	 * @param array<string, mixed>                                                  $outputs_by_step Upstream step outputs keyed by step ID.
	 * @param int                                                                   $depth           Current recursion depth.
	 * @param array<int, array{field: string, root: string, raw_path: string}>|null $unresolved     Optional collector for unresolved/empty-array upstream template tokens.
	 * @param array<string, mixed>|null                                             $loop_context    Optional active Loop Container iteration context.
	 * @return array{input: mixed, warnings: array<int, string>}
	 */
	public static function interpolate_input(
		$input,
		$previous_output,
		array $initial_input = array(),
		array $outputs_by_step = array(),
		int $depth = 0,
		?array &$unresolved = null,
		?array $loop_context = null
	): array {
		$warnings = array();
		$result   = self::interpolate_input_into(
			$input,
			$previous_output,
			$initial_input,
			$outputs_by_step,
			$depth,
			$warnings,
			$unresolved,
			'',
			$loop_context
		);

		return array(
			'input'    => $result,
			'warnings' => $warnings,
		);
	}

	/**
	 * Internal recursive helper for interpolate_input() that accumulates
	 * warnings by reference in O(N) time instead of O(N^2) array_merge().
	 *
	 * @param mixed                                                                 $input           Static step input value.
	 * @param mixed                                                                 $previous_output Previous step output.
	 * @param array<string, mixed>                                                  $initial_input   Workflow-level input.
	 * @param array<string, mixed>                                                  $outputs_by_step Upstream step outputs keyed by step ID.
	 * @param int                                                                   $depth           Current recursion depth.
	 * @param array<int, string>                                                    $warnings        Accumulated warnings (by reference).
	 * @param array<int, array{field: string, root: string, raw_path: string}>|null $unresolved     Optional unresolved token collector (by reference).
	 * @param string                                                                $field_prefix    Current field dot path.
	 * @param array<string, mixed>|null                                             $loop_context    Optional active Loop Container iteration context.
	 * @return mixed
	 */
	private static function interpolate_input_into(
		$input,
		$previous_output,
		array $initial_input,
		array $outputs_by_step,
		int $depth,
		array &$warnings,
		?array &$unresolved,
		string $field_prefix,
		?array $loop_context = null
	) {
		if ( $depth >= self::MAX_INTERPOLATE_DEPTH ) {
			return $input;
		}

		if ( is_string( $input ) ) {
			if ( false === strpos( $input, '{{' ) ) {
				return $input;
			}

			$interpolated = self::interpolate_string(
				$input,
				$previous_output,
				$initial_input,
				$outputs_by_step,
				$unresolved,
				$field_prefix,
				$loop_context
			);
			foreach ( $interpolated['warnings'] as $warning ) {
				$warnings[] = $warning;
			}
			return $interpolated['value'];
		}

		if ( is_array( $input ) ) {
			$result           = array();
			$track_unresolved = null !== $unresolved;

			foreach ( $input as $key => $item ) {
				$child_prefix   = $track_unresolved
					? ( '' !== $field_prefix ? $field_prefix . '.' . (string) $key : (string) $key )
					: '';
				$result[ $key ] = self::interpolate_input_into(
					$item,
					$previous_output,
					$initial_input,
					$outputs_by_step,
					$depth + 1,
					$warnings,
					$unresolved,
					$child_prefix,
					$loop_context
				);
			}

			return $result;
		}

		return $input;
	}

	/**
	 * Resolve input when the ability expects a single scalar.
	 *
	 * @param mixed                                  $static_input    Static value or empty array.
	 * @param array<int, array<string, string>>      $mappings        Path mappings (target ignored).
	 * @param mixed                                  $previous_output Previous step output.
	 * @param array<string, mixed>                   $initial_input   Workflow-level input.
	 * @param array<string, mixed>                   $outputs_by_step Upstream step outputs keyed by step ID.
	 * @param array<int, array<string, string>>|null $unresolved      Optional collector for unresolved/empty-array upstream mappings.
	 * @param array<string, mixed>|null              $loop_context    Optional active Loop Container iteration context.
	 * @return array{input: mixed, warnings: array<int, string>}
	 */
	public static function resolve_scalar_input(
		$static_input,
		array $mappings,
		$previous_output,
		array $initial_input = array(),
		array $outputs_by_step = array(),
		?array &$unresolved = null,
		?array $loop_context = null
	): array {
		$warnings         = array();
		$input            = null;
		$track_unresolved = null !== $unresolved;

		foreach ( $mappings as $mapping ) {
			if ( ! is_array( $mapping ) ) {
				continue;
			}

			$path   = isset( $mapping['path'] ) ? self::sanitize_path( (string) $mapping['path'] ) : '';
			$source = $mapping['source'] ?? 'previous';

			if ( '' === $path ) {
				continue;
			}

			$source_data = self::resolve_source_data( (string) $source, $previous_output, $initial_input, $outputs_by_step, $loop_context );

			if ( null === $source_data ) {
				if ( $track_unresolved && 'initial' !== $source && 'loop' !== $source && '$' !== $path ) {
					$unresolved[] = $mapping;
				}
				$warnings[] = sprintf(
					/* translators: 1: path, 2: source label */
					__( 'Scalar mapping for path "%1$s" skipped: no %2$s data available.', 'baton' ),
					$path,
					self::source_label( (string) $source )
				);
				continue;
			}

			$resolved_val = self::get_value_at_path( $source_data, $path );

			if ( null === $resolved_val ) {
				if ( $track_unresolved && 'initial' !== $source && 'loop' !== $source && '$' !== $path ) {
					$unresolved[] = $mapping;
				}
				$warnings[] = sprintf(
					/* translators: %s: dot path */
					__( 'Scalar mapping skipped: path "%s" not found in source.', 'baton' ),
					$path
				);
				continue;
			}

			if ( $track_unresolved && array() === $resolved_val && 'initial' !== $source && 'loop' !== $source && '$' !== $path ) {
				$unresolved[] = $mapping;
			}

			$input = self::coerce_value( $resolved_val );
		}

		if ( self::has_static_scalar_value( $static_input ) ) {
			$input = self::coerce_value( $static_input );
		}

		return array(
			'input'    => $input,
			'warnings' => $warnings,
		);
	}

	/**
	 * Whether static input provides an explicit scalar override.
	 *
	 * @param mixed $static_input Static input from definition.
	 * @return bool
	 */
	public static function has_static_scalar_value( $static_input ): bool {
		if ( is_array( $static_input ) ) {
			return false;
		}

		return null !== $static_input && '' !== $static_input;
	}

	/**
	 * Get a value from nested data using a dot path (e.g. "id", "user.email",
	 * "items.*.id").
	 *
	 * When a segment is the wildcard "*", the value from every element of the
	 * current array is collected and returned as a sequential array.
	 *
	 * Object traversal inspects own public properties via get_object_vars() so
	 * magic __isset() / __get() handlers (e.g. WP_Post meta lookups or WP_User
	 * internal properties) are never invoked.
	 *
	 * @param mixed  $data           Source data.
	 * @param string $path           Dot-separated path.
	 * @param int    $wildcard_depth Internal recursion depth for nested `*` wildcards.
	 * @return mixed|null Value or null when path cannot be resolved.
	 */
	public static function get_value_at_path( $data, string $path, int $wildcard_depth = 0 ) {
		$path = trim( $path );
		if ( '' === $path || '$' === $path ) {
			return $data;
		}

		if ( false === strpos( $path, '.' ) ) {
			if ( '*' === $path ) {
				if ( ! is_array( $data ) || $wildcard_depth >= self::MAX_WILDCARD_DEPTH ) {
					return null;
				}
				return array_values( $data );
			}

			if ( is_array( $data ) ) {
				return array_key_exists( $path, $data ) ? $data[ $path ] : null;
			}

			if ( is_object( $data ) ) {
				$vars = get_object_vars( $data );
				return array_key_exists( $path, $vars ) ? $vars[ $path ] : null;
			}

			return null;
		}

		$segments = array();
		foreach ( explode( '.', $path ) as $segment ) {
			if ( '' !== $segment ) {
				$segments[] = $segment;
			}
		}

		$count = count( $segments );
		if ( 0 === $count || $count > self::MAX_PATH_SEGMENTS ) {
			return null;
		}

		return self::get_value_at_segments( $data, $segments, 0, $count, $wildcard_depth );
	}

	/**
	 * Internal segment-indexed dot-path traversal so wildcard `*` expansion
	 * never re-implodes or re-parses the remaining path per element.
	 *
	 * @param mixed              $data           Source data.
	 * @param array<int, string> $segments       Pre-split non-empty path segments.
	 * @param int                $offset         Starting segment index.
	 * @param int                $count          Total segment count.
	 * @param int                $wildcard_depth Current nested wildcard depth.
	 * @return mixed|null
	 */
	private static function get_value_at_segments( $data, array $segments, int $offset, int $count, int $wildcard_depth ) {
		$current = $data;

		for ( $i = $offset; $i < $count; ++$i ) {
			$segment = $segments[ $i ];

			/*
			 * Wildcard: collect the remaining path from every element of the
			 * current array and return the aggregated result.
			 */
			if ( '*' === $segment ) {
				if ( ! is_array( $current ) || $wildcard_depth >= self::MAX_WILDCARD_DEPTH ) {
					return null;
				}

				$next_offset = $i + 1;
				if ( $next_offset >= $count ) {
					return array_values( $current );
				}

				$collected = array();
				foreach ( $current as $item ) {
					$value = self::get_value_at_segments( $item, $segments, $next_offset, $count, $wildcard_depth + 1 );
					if ( null !== $value ) {
						$collected[] = $value;
					}
				}

				return $collected;
			}

			if ( is_array( $current ) ) {
				if ( ! array_key_exists( $segment, $current ) ) {
					return null;
				}
				$current = $current[ $segment ];
				continue;
			}

			if ( is_object( $current ) ) {
				$vars = get_object_vars( $current );
				if ( ! array_key_exists( $segment, $vars ) ) {
					return null;
				}
				$current = $vars[ $segment ];
				continue;
			}

			return null;
		}

		return $current;
	}

	/**
	 * Apply field mappings onto a base input array.
	 *
	 * @param array<string, mixed>                   $input           Base input (typically static JSON).
	 * @param array<int, array<string, string>>      $mappings        Mapping definitions.
	 * @param mixed                                  $previous_output Previous step output.
	 * @param array<string, mixed>                   $initial_input   Workflow-level input.
	 * @param array<string, mixed>                   $outputs_by_step Upstream step outputs keyed by step ID.
	 * @param array<int, array<string, string>>|null $unresolved      Optional collector for unresolved/empty-array upstream mappings.
	 * @param array<string, mixed>|null              $loop_context    Optional active Loop Container iteration context.
	 * @return array{input: array<string, mixed>, warnings: array<int, string>}
	 */
	public static function apply_mappings(
		array $input,
		array $mappings,
		$previous_output,
		array $initial_input = array(),
		array $outputs_by_step = array(),
		?array &$unresolved = null,
		?array $loop_context = null
	): array {
		$warnings         = array();
		$track_unresolved = null !== $unresolved;

		foreach ( $mappings as $mapping ) {
			if ( ! is_array( $mapping ) ) {
				continue;
			}

			$target = isset( $mapping['target'] ) ? self::sanitize_field_name( (string) $mapping['target'] ) : '';
			$path   = isset( $mapping['path'] ) ? self::sanitize_path( (string) $mapping['path'] ) : '';
			$source = isset( $mapping['source'] ) ? (string) $mapping['source'] : 'previous';

			if ( '' === $path ) {
				continue;
			}

			if ( '' === $target ) {
				if ( $track_unresolved && 'initial' !== $source && 'loop' !== $source && '$' !== $path ) {
					$unresolved[] = $mapping;
				}
				continue;
			}

			$source_data = self::resolve_source_data( $source, $previous_output, $initial_input, $outputs_by_step, $loop_context );

			if ( null === $source_data ) {
				if ( $track_unresolved && 'initial' !== $source && 'loop' !== $source && '$' !== $path ) {
					$unresolved[] = $mapping;
				}
				$warnings[] = sprintf(
					/* translators: 1: target field, 2: source label */
					__( 'Mapping for "%1$s" skipped: no %2$s data available.', 'baton' ),
					$target,
					self::source_label( $source )
				);
				continue;
			}

			$value = self::get_value_at_path( $source_data, $path );

			if ( null === $value ) {
				if ( $track_unresolved && 'initial' !== $source && 'loop' !== $source && '$' !== $path ) {
					$unresolved[] = $mapping;
				}
				$warnings[] = sprintf(
					/* translators: 1: dot path, 2: target field */
					__( 'Mapping for "%2$s" skipped: path "%1$s" not found in source.', 'baton' ),
					$path,
					$target
				);
				continue;
			}

			if ( $track_unresolved && array() === $value && 'initial' !== $source && 'loop' !== $source && '$' !== $path ) {
				$unresolved[] = $mapping;
			}

			self::set_value_at_path( $input, $target, self::coerce_value( $value ) );
		}

		return array(
			'input'    => $input,
			'warnings' => $warnings,
		);
	}

	/**
	 * Resolve source payload for a mapping row (`initial`, `previous`, `loop`,
	 * or an upstream `<step_id>`).
	 *
	 * @param string                    $source          Mapping source key.
	 * @param mixed                     $previous_output Previous step output.
	 * @param array<string, mixed>      $initial_input   Workflow-level input.
	 * @param array<string, mixed>      $outputs_by_step Upstream step outputs keyed by step ID.
	 * @param array<string, mixed>|null $loop_context    Optional active Loop Container iteration context.
	 * @return mixed|null
	 */
	private static function resolve_source_data(
		string $source,
		$previous_output,
		array $initial_input,
		array $outputs_by_step,
		?array $loop_context = null
	) {
		if ( 'initial' === $source ) {
			return $initial_input;
		}

		if ( 'loop' === $source ) {
			return $loop_context;
		}

		if ( 'previous' === $source || '' === $source ) {
			return $previous_output;
		}

		if ( array_key_exists( $source, $outputs_by_step ) ) {
			return $outputs_by_step[ $source ];
		}

		return null;
	}

	/**
	 * Human-readable source label for mapping warning messages.
	 *
	 * @param string $source Mapping source key.
	 * @return string
	 */
	private static function source_label( string $source ): string {
		if ( 'initial' === $source ) {
			return __( 'workflow input', 'baton' );
		}

		if ( 'loop' === $source ) {
			return __( 'loop context', 'baton' );
		}

		if ( 'previous' === $source || '' === $source ) {
			return __( 'previous step', 'baton' );
		}

		return sprintf(
			/* translators: %s: upstream step ID */
			__( 'step "%s"', 'baton' ),
			$source
		);
	}

	/**
	 * Set a value at a nested path in an array, creating intermediate arrays as needed.
	 *
	 * @param array<string, mixed> $input Target array (modified by-reference).
	 * @param string               $path  Dot-separated path (e.g. "order.id").
	 * @param mixed                $value Value to set.
	 */
	public static function set_value_at_path( array &$input, string $path, $value ): void {
		$path = trim( $path );
		if ( '' === $path ) {
			return;
		}

		$segments = array_values(
			array_filter(
				explode( '.', $path ),
				static function ( string $segment ): bool {
					return '' !== $segment;
				}
			)
		);

		if ( empty( $segments ) || count( $segments ) > self::MAX_PATH_SEGMENTS ) {
			return;
		}

		$current = &$input;
		$last    = count( $segments ) - 1;

		foreach ( $segments as $i => $segment ) {
			if ( $last === $i ) {
				$current[ $segment ] = $value;
				break;
			}

			if ( ! isset( $current[ $segment ] ) || ! is_array( $current[ $segment ] ) ) {
				$current[ $segment ] = array();
			}

			$current = &$current[ $segment ];
		}
	}

	/**
	 * Sanitize a mapping list from stored/POST data.
	 *
	 * Accepts `'initial'`, `'previous'`, optionally `'loop'` (inside a Loop
	 * Container), or any valid upstream step ID listed in `$valid_step_ids`
	 * (or pre-indexed `$allowed_step_ids_map`). Unknown sources fall back to
	 * `'previous'`.
	 *
	 * @param mixed                    $raw                  Raw mappings.
	 * @param array<int, string>       $valid_step_ids       Optional valid step IDs allowed as mapping sources.
	 * @param array<string, bool>|null $allowed_step_ids_map Optional pre-indexed map of valid step IDs.
	 * @param string                   $exclude_step_id      Optional step ID disallowed as its own source.
	 * @param bool                     $allow_loop_source    Whether `'loop'` is a valid mapping source (inner loop steps).
	 * @return array<int, array<string, string>>
	 */
	public static function sanitize_mappings(
		$raw,
		array $valid_step_ids = array(),
		?array $allowed_step_ids_map = null,
		string $exclude_step_id = '',
		bool $allow_loop_source = false
	): array {
		if ( ! is_array( $raw ) || empty( $raw ) ) {
			return array();
		}

		if ( null !== $allowed_step_ids_map ) {
			$allowed_step_ids = $allowed_step_ids_map;
		} else {
			$allowed_step_ids = ! empty( $valid_step_ids ) ? array_fill_keys( $valid_step_ids, true ) : array();
		}
		$sanitized = array();

		foreach ( $raw as $mapping ) {
			if ( ! is_array( $mapping ) ) {
				continue;
			}

			$target = isset( $mapping['target'] ) ? self::sanitize_field_name( (string) $mapping['target'] ) : '';
			$path   = isset( $mapping['path'] ) ? self::sanitize_path( (string) $mapping['path'] ) : '';
			$source = isset( $mapping['source'] ) ? sanitize_text_field( (string) $mapping['source'] ) : 'previous';

			if ( '' === $path ) {
				continue;
			}

			$is_builtin_source = in_array( $source, array( 'previous', 'initial' ), true )
				|| ( $allow_loop_source && 'loop' === $source );

			if ( ! $is_builtin_source ) {
				$clean_step_source = substr( sanitize_key( $source ), 0, 40 );
				if (
					'' !== $clean_step_source
					&& $clean_step_source !== $exclude_step_id
					&& isset( $allowed_step_ids[ $clean_step_source ] )
				) {
					$source = $clean_step_source;
				} else {
					$source = 'previous';
				}
			}

			$sanitized[] = array(
				'source' => $source,
				'path'   => $path,
				'target' => $target,
			);
		}

		return $sanitized;
	}

	/**
	 * Sanitize an input field / target name.
	 *
	 * @param string $name Raw field name.
	 * @return string
	 */
	public static function sanitize_field_name( string $name ): string {
		return self::sanitize_dotted_segments( $name, false );
	}

	/**
	 * Sanitize a dot path segment chain.
	 *
	 * @param string $path Raw path.
	 * @return string
	 */
	public static function sanitize_path( string $path ): string {
		if ( '$' === trim( $path ) ) {
			return '$';
		}

		return self::sanitize_dotted_segments( $path, true );
	}

	/**
	 * Sanitize a dot-separated segment chain, optionally preserving `*` wildcards.
	 *
	 * @param string $value          Raw dotted string.
	 * @param bool   $allow_wildcard Whether to keep literal `*` segments.
	 * @return string
	 */
	private static function sanitize_dotted_segments( string $value, bool $allow_wildcard ): string {
		$value = trim( $value );
		if ( '' === $value ) {
			return '';
		}

		$clean = array();
		foreach ( explode( '.', $value ) as $segment ) {
			if ( count( $clean ) >= self::MAX_PATH_SEGMENTS ) {
				break;
			}
			if ( $allow_wildcard && '*' === $segment ) {
				$clean[] = '*';
				continue;
			}
			$segment = preg_replace( '/[^a-zA-Z0-9_-]/', '', $segment );
			if ( '' !== $segment ) {
				$clean[] = $segment;
			}
		}

		return implode( '.', $clean );
	}

	/**
	 * Coerce mapped values to sensible scalar types (e.g. numeric strings to int).
	 *
	 * @param mixed $value Raw mapped value.
	 * @return mixed
	 */
	public static function coerce_value( $value ) {
		if ( ! is_string( $value ) ) {
			return $value;
		}

		if ( 1 === preg_match( '/^-?(?:0|[1-9]\d*)$/', $value ) ) {
			$int_val = (int) $value;
			// Preserve strings that overflow PHP_INT_MAX / PHP_INT_MIN (e.g.
			// 20-digit external/Snowflake IDs) instead of clamping.
			if ( (string) $int_val === $value ) {
				return $int_val;
			}
			return $value;
		}

		// Do not collapse magic-hash-shaped strings (e.g. "0e83040045...") to 0.0.
		if ( 1 === preg_match( '/^-?0[eE][+-]?\d+$/', $value ) ) {
			return $value;
		}

		if ( 1 === preg_match( '/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/', $value ) ) {
			$float_val = (float) $value;
			return is_finite( $float_val ) ? $float_val : $value;
		}

		return $value;
	}
}
