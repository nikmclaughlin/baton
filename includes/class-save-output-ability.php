<?php
/**
 * Save-output utility ability (baton/save-output).
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Appends a permanent saved-value record keyed by a user label.
 */
final class Baton_Save_Output_Ability {

	public const SLUG = 'baton/save-output';

	/**
	 * Registration args for wp_register_ability().
	 *
	 * @return array<string, mixed>
	 */
	public static function args(): array {
		return Baton_Utility_Abilities::build_args(
			__( 'Save output', 'baton' ),
			__( 'Saves a value under a reusable label so later steps (or later runs) can load it.', 'baton' ),
			self::input_schema(),
			Baton_Utility_Abilities::save_output_schema(),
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
		return Baton_Utility_Abilities::save_input_schema(
			__( 'Label to store the value under.', 'baton' ),
			__( 'Value to save; typically mapped from a previous step.', 'baton' )
		);
	}

	/**
	 * Append a save row under the given label.
	 *
	 * @param mixed $input Ability input.
	 * @return array<string, mixed>|WP_Error Row summary on success.
	 */
	public static function execute( $input = null ) {
		return Baton_Utility_Abilities::execute_save(
			$input,
			Baton_Saved_Values::KIND_SAVE,
			static function ( int $workflow_id, string $run_id, string $label, $value, string $step_id ): array {
				return Baton_Saved_Values::append(
					Baton_Saved_Values::KIND_SAVE,
					$workflow_id,
					$run_id,
					$label,
					$value,
					$step_id
				);
			},
			'baton_save_output_label_required',
			__( 'Saving output requires a non-empty label.', 'baton' ),
			'baton_save_output_failed',
			__( 'The saved output could not be written.', 'baton' )
		);
	}
}
