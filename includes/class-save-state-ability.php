<?php
/**
 * Save-state utility ability (baton/save-state).
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Keeps the latest value per (workflow, label) — the cursor pattern.
 */
final class Baton_Save_State_Ability {

	public const SLUG = 'baton/save-state';

	/**
	 * Registration args for wp_register_ability().
	 *
	 * @return array<string, mixed>
	 */
	public static function args(): array {
		return Baton_Utility_Abilities::build_args(
			__( 'Keep latest', 'baton' ),
			__( 'Keeps the latest value per label (one row, newest wins) — the cursor/counter pattern.', 'baton' ),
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
			__( 'Label to keep latest under.', 'baton' ),
			__( 'Latest value; typically mapped from a previous step.', 'baton' )
		);
	}

	/**
	 * Upsert the state row for the label; the newest value wins.
	 *
	 * @param mixed $input Ability input.
	 * @return array<string, mixed>|WP_Error Row summary on success.
	 */
	public static function execute( $input = null ) {
		return Baton_Utility_Abilities::execute_save(
			$input,
			Baton_Saved_Values::KIND_STATE,
			array( Baton_Saved_Values::class, 'upsert_state' ),
			'baton_save_state_label_required',
			__( 'Keeping the latest value requires a non-empty label.', 'baton' ),
			'baton_save_state_failed',
			__( 'The latest value could not be written.', 'baton' )
		);
	}
}
