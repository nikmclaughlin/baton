<?php
/**
 * Sanitizes workflow JSON input (initial_input, per-step static input).
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Recursively sanitizes admin-scoped JSON while preserving structure for abilities.
 */
final class Baton_Input_Sanitizer {

	public const MAX_DEPTH = 10;

	/**
	 * Maximum total nodes visited during a single recursive sanitization pass.
	 */
	public const MAX_NODES = 5000;

	/**
	 * Object keys rejected to prevent JavaScript prototype-chain hazards.
	 *
	 * @var array<int, string>
	 */
	private const DISALLOWED_KEYS = array( '__proto__', 'constructor', 'prototype' );

	/**
	 * Sanitize a value intended as ability input (object/array root).
	 *
	 * @param mixed $value Raw value.
	 * @return array<string, mixed>
	 */
	public static function sanitize_input_array( $value ): array {
		if ( ! is_array( $value ) ) {
			return array();
		}

		$result = self::sanitize_json_value( $value );

		return is_array( $result ) ? $result : array();
	}

	/**
	 * Recursively sanitize JSON-compatible data.
	 *
	 * @param mixed $value   Raw value.
	 * @param int   $depth   Current recursion depth.
	 * @param int   $visited Internal visited-node counter (passed by reference).
	 * @return mixed Sanitized value (array, scalar, or null).
	 */
	public static function sanitize_json_value( $value, int $depth = 0, int &$visited = 0 ) {
		++$visited;
		if ( $visited > self::MAX_NODES ) {
			return is_array( $value ) ? array() : null;
		}

		if ( is_array( $value ) ) {
			if ( $depth >= self::MAX_DEPTH ) {
				return array();
			}

			$sanitized = array();

			foreach ( $value as $key => $item ) {
				if ( $visited >= self::MAX_NODES ) {
					break;
				}

				if ( is_string( $key ) ) {
					$key = self::sanitize_object_key( $key );
					if ( '' === $key ) {
						continue;
					}
				}

				$sanitized[ $key ] = self::sanitize_json_value( $item, $depth + 1, $visited );
			}

			return $sanitized;
		}

		if ( is_float( $value ) ) {
			return is_finite( $value ) ? $value : null;
		}

		if ( is_bool( $value ) || is_int( $value ) ) {
			return $value;
		}

		if ( is_string( $value ) ) {
			return sanitize_textarea_field( $value );
		}

		if ( null === $value ) {
			return null;
		}

		return array();
	}

	/**
	 * Sanitize an associative array key.
	 *
	 * @param string $key Raw key.
	 * @return string
	 */
	public static function sanitize_object_key( string $key ): string {
		$clean = preg_replace( '/[^a-zA-Z0-9_-]/', '', $key ) ?? '';

		if ( in_array( $clean, self::DISALLOWED_KEYS, true ) ) {
			return '';
		}

		return $clean;
	}
}
