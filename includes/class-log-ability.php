<?php
/**
 * Log utility ability (baton/log).
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Writes inspectable, per-run entries for the workflow timeline.
 */
final class Baton_Log_Ability {

	public const SLUG = 'baton/log';

	/**
	 * Registration args for wp_register_ability().
	 *
	 * @return array<string, mixed>
	 */
	public static function args(): array {
		return Baton_Utility_Abilities::build_args(
			__( 'Log entry', 'baton' ),
			__( 'Writes a message (with optional context) that is inspectable per run; no downstream output dependency.', 'baton' ),
			self::input_schema(),
			self::output_schema(),
			static function ( $input = null ) {
				return self::execute( $input );
			}
		);
	}

	/**
	 * Input schema.
	 *
	 * @return array<string, mixed>
	 */
	public static function input_schema(): array {
		return array(
			'type'                 => 'object',
			'properties'           => array_merge(
				array(
					'message' => array(
						'type'        => 'string',
						'description' => __( 'Message to log (headline for the timeline); first ~190 characters.', 'baton' ),
					),
					'context' => Baton_Utility_Abilities::mixed_property( __( 'Optional extra data stored alongside the message.', 'baton' ) ),
				),
				Baton_Utility_Abilities::write_context_properties()
			),
			'required'             => array( 'message' ),
			'additionalProperties' => true,
		);
	}

	/**
	 * Output schema: no output dependency expected downstream.
	 *
	 * @return array<string, mixed>
	 */
	public static function output_schema(): array {
		return array(
			'type'       => 'object',
			'properties' => array(
				'logged' => array( 'type' => 'boolean' ),
				'id'     => array( 'type' => 'integer' ),
			),
		);
	}

	/**
	 * Append a log row: label is the (truncated) message headline, value holds
	 * the full message + context.
	 *
	 * @param mixed $input Ability input.
	 * @return array<string, mixed>|WP_Error
	 */
	public static function execute( $input = null ) {
		$data    = Baton_Utility_Abilities::input_data( $input );
		$message = $data['message'] ?? '';

		if ( ! is_string( $message ) ) {
			$message = is_scalar( $message ) ? (string) $message : '';
		}

		$headline = sanitize_text_field( $message );
		if ( '' === $headline ) {
			return new WP_Error(
				'baton_log_message_required',
				__( 'Logging requires a non-empty message.', 'baton' )
			);
		}

		$stored = array(
			'message' => $message,
			'context' => $data['context'] ?? null,
		);

		$saved = Baton_Saved_Values::append(
			Baton_Saved_Values::KIND_LOG,
			Baton_Utility_Abilities::workflow_id_from( $data ),
			Baton_Utility_Abilities::context_from( $data, 'run_id' ),
			$headline,
			$stored,
			Baton_Utility_Abilities::context_from( $data, 'step_id' )
		);

		if ( null === $saved['id'] ) {
			return new WP_Error(
				'baton_log_failed',
				__( 'The log entry could not be written.', 'baton' ) . Baton_Utility_Abilities::storage_error_suffix()
			);
		}

		return array(
			'logged' => true,
			'id'     => $saved['id'],
		);
	}
}
