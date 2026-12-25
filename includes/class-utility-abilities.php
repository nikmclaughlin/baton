<?php
/**
 * Registers Baton's built-in utility abilities.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Registers the baton-utility category and the four storage utilities at
 * wp_abilities_api_init (WP 6.9 gate — same pattern as Baton_Workflow_Abilities).
 */
final class Baton_Utility_Abilities {

	public const CATEGORY = 'baton-utility';

	public const PERMISSION = 'manage_options';

	/**
	 * Register hooks.
	 */
	public static function register(): void {
		add_action( 'wp_abilities_api_categories_init', array( self::class, 'register_category' ) );
		add_action( 'wp_abilities_api_init', array( self::class, 'register_abilities' ) );
	}

	/**
	 * Register the Baton utilities category.
	 */
	public static function register_category(): void {
		wp_register_ability_category(
			self::CATEGORY,
			array(
				'label'       => __( 'Baton Utilities', 'baton' ),
				'description' => __( 'Built-in value persistence utilities for workflows.', 'baton' ),
			)
		);
	}

	/**
	 * Register the built-in utility abilities.
	 */
	public static function register_abilities(): void {
		wp_register_ability( Baton_Save_Output_Ability::SLUG, Baton_Save_Output_Ability::args() );
		wp_register_ability( Baton_Save_State_Ability::SLUG, Baton_Save_State_Ability::args() );
		wp_register_ability( Baton_Load_Output_Ability::SLUG, Baton_Load_Output_Ability::args() );
		wp_register_ability( Baton_Log_Ability::SLUG, Baton_Log_Ability::args() );
	}

	/**
	 * Registration-args fragment: a property slot that accepts any JSON value.
	 *
	 * @param string $description Property description.
	 * @return array<string, mixed>
	 */
	public static function mixed_property( string $description ): array {
		return array(
			'type'        => array( 'string', 'integer', 'number', 'boolean', 'array', 'object', 'null' ),
			'description' => $description,
		);
	}

	/**
	 * Registration-args fragment: a runner-filled execution context property.
	 *
	 * The runner fills run_id/workflow_id/step_id when the ability's input
	 * schema declares them (never overwriting user-supplied values).
	 *
	 * @param string $type        JSON type of the value ('string' or 'integer').
	 * @param string $description Property description.
	 * @return array<string, mixed>
	 */
	public static function context_property( string $type, string $description ): array {
		$schema = array(
			'type'        => $type,
			'description' => $description,
			'x-baton'     => 'context',
		);

		if ( 'integer' === $type ) {
			$schema['minimum'] = 0;
		}

		return $schema;
	}

	/**
	 * Shared registration args builder for Baton's built-in utility abilities.
	 *
	 * @param string               $label            Human-readable ability label.
	 * @param string               $description      Human-readable description.
	 * @param array<string, mixed> $input_schema     JSON Schema for input.
	 * @param array<string, mixed> $output_schema    JSON Schema for output.
	 * @param callable             $execute_callback Execution callback.
	 * @param array<string, bool>  $annotations      Optional annotation overrides.
	 * @return array<string, mixed>
	 */
	public static function build_args(
		string $label,
		string $description,
		array $input_schema,
		array $output_schema,
		callable $execute_callback,
		array $annotations = array()
	): array {
		$args = array(
			'label'               => $label,
			'description'         => $description,
			'category'            => self::CATEGORY,
			'input_schema'        => $input_schema,
			'output_schema'       => $output_schema,
			'execute_callback'    => $execute_callback,
			'permission_callback' => static function (): bool {
				return self::can_manage_options();
			},
			'meta'                => array(
				'annotations'  => array_merge(
					array(
						'readonly'    => false,
						'destructive' => false,
						'idempotent'  => false,
					),
					$annotations
				),
				'show_in_rest' => false,
			),
		);

		// WP 7.2+: machine-readable capability declaration for permission-aware
		// discovery. The permission_callback stays the enforced check on every
		// supported version (WP 6.9 floor).
		if ( self::supports_required_capabilities() ) {
			$args['required_capabilities'] = array( self::PERMISSION );
		}

		return $args;
	}

	/**
	 * Runner-filled execution context schema properties shared by write utilities.
	 *
	 * @return array<string, array<string, mixed>>
	 */
	public static function write_context_properties(): array {
		return array(
			'run_id'      => self::context_property(
				'string',
				__( 'Execution run ID; filled automatically by the runner.', 'baton' )
			),
			'workflow_id' => self::context_property(
				'integer',
				__( 'Workflow post ID; filled automatically by the runner.', 'baton' )
			),
			'step_id'     => self::context_property(
				'string',
				__( 'Editor node ID of the writing step; filled automatically by the runner.', 'baton' )
			),
		);
	}

	/**
	 * Input schema shared by the write utilities (save-output, save-state).
	 *
	 * @param string $label_description Label property description.
	 * @param string $value_description Value property description.
	 * @return array<string, mixed>
	 */
	public static function save_input_schema( string $label_description, string $value_description ): array {
		return array(
			'type'                 => 'object',
			'properties'           => array_merge(
				array(
					'label' => array(
						'type'        => 'string',
						'description' => $label_description,
					),
					'value' => self::mixed_property( $value_description ),
				),
				self::write_context_properties()
			),
			'required'             => array( 'label' ),
			'additionalProperties' => true,
		);
	}

	/**
	 * Shared execution helper for save-output and save-state abilities.
	 *
	 * @param mixed    $input               Ability input.
	 * @param string   $kind                Stored row kind (KIND_SAVE or KIND_STATE).
	 * @param callable $writer              Writer callback receiving ($workflow_id, $run_id, $label, $value, $step_id).
	 * @param string   $label_error_code    WP_Error code when label is empty.
	 * @param string   $label_error_message Error message when label is empty.
	 * @param string   $failed_error_code   WP_Error code when write fails.
	 * @param string   $failed_error_message Error message when write fails.
	 * @return array<string, mixed>|WP_Error Row summary on success.
	 */
	public static function execute_save(
		$input,
		string $kind,
		callable $writer,
		string $label_error_code,
		string $label_error_message,
		string $failed_error_code,
		string $failed_error_message
	) {
		$data  = self::input_data( $input );
		$label = self::label_from( $data );

		if ( '' === $label ) {
			return new WP_Error( $label_error_code, $label_error_message );
		}

		$run_id = self::context_from( $data, 'run_id' );
		$saved  = $writer(
			self::workflow_id_from( $data ),
			$run_id,
			$label,
			$data['value'] ?? null,
			self::context_from( $data, 'step_id' )
		);

		if ( null === $saved['id'] ) {
			return new WP_Error(
				$failed_error_code,
				$failed_error_message . self::storage_error_suffix()
			);
		}

		return array(
			'id'        => $saved['id'],
			'label'     => $label,
			'run_id'    => $run_id,
			'kind'      => $kind,
			'truncated' => $saved['truncated'],
		);
	}

	/**
	 * Output schema shared by the write utilities (save-output, save-state):
	 * row summary so downstream steps can chain, plus an additive `truncated`
	 * flag when the value exceeded the storage size cap.
	 *
	 * @return array<string, mixed>
	 */
	public static function save_output_schema(): array {
		return array(
			'type'       => 'object',
			'properties' => array(
				'id'        => array( 'type' => 'integer' ),
				'label'     => array( 'type' => 'string' ),
				'run_id'    => array( 'type' => 'string' ),
				'kind'      => array( 'type' => 'string' ),
				'truncated' => array( 'type' => 'boolean' ),
			),
		);
	}

	/**
	 * Normalize ability input for utility callbacks.
	 *
	 * The runner passes arrays; WP_Ability may pass a stdClass for an
	 * object-schema with an empty input object.
	 *
	 * @param mixed $input Ability input.
	 * @return array<string, mixed>
	 */
	public static function input_data( $input ): array {
		if ( is_array( $input ) ) {
			return $input;
		}

		if ( $input instanceof stdClass ) {
			return get_object_vars( $input );
		}

		return array();
	}

	/**
	 * Required string label field; empty (or whitespace-only) returns empty.
	 *
	 * @param array<string, mixed> $data Input data.
	 * @return string
	 */
	public static function label_from( array $data ): string {
		$value = $data['label'] ?? '';

		return is_string( $value ) ? trim( $value ) : '';
	}

	/**
	 * Optional string context field.
	 *
	 * @param array<string, mixed> $data Input data.
	 * @param string               $key  Field key.
	 * @return string
	 */
	public static function context_from( array $data, string $key ): string {
		$value = $data[ $key ] ?? '';

		return is_string( $value ) ? $value : '';
	}

	/**
	 * Workflow scope field (runner-injected when absent).
	 *
	 * @param array<string, mixed> $data Input data.
	 * @return int
	 */
	public static function workflow_id_from( array $data ): int {
		$workflow_id = $data['workflow_id'] ?? 0;

		return is_numeric( $workflow_id ) ? max( 0, (int) $workflow_id ) : 0;
	}

	/**
	 * Shared permission check: utility abilities run under the workflow
	 * permission context (manage_options today).
	 *
	 * @return bool
	 */
	public static function can_manage_options(): bool {
		return current_user_can( self::PERMISSION );
	}

	/**
	 * Whether the running WordPress supports the `required_capabilities`
	 * registration argument (WP 7.2+).
	 *
	 * Baton keeps `permission_callback` on every registration (the WP 6.9
	 * floor requires it, and it stays the enforced check on all versions);
	 * on 7.2+ the declared list additionally makes the manage_options
	 * requirement machine-readable for discovery —
	 * `wp_get_abilities( array( 'has_required_capabilities' => true ) )`
	 * and the REST collection's matching parameter can then list or hide
	 * Baton's abilities without running any callbacks.
	 *
	 * The declaration must stay gated: on WP 6.9–7.1 unknown registration
	 * arguments trigger a doing-it-wrong notice per property inside
	 * WP_Ability::__construct().
	 *
	 * @return bool
	 */
	public static function supports_required_capabilities(): bool {
		return method_exists( 'WP_Ability', 'get_required_capabilities' );
	}

	/**
	 * Storage-failure context appended to a utility ability's error message.
	 *
	 * Logs raw `$wpdb->last_error` server-side (when WP_DEBUG_LOG is enabled)
	 * and returns a sanitized, non-sensitive diagnostic hint so MySQL table
	 * names, prefixes, and SQL fragments are never disclosed to external
	 * REST/MCP callers.
	 *
	 * @return string Suffix ('' when the last storage query was clean).
	 */
	public static function storage_error_suffix(): string {
		global $wpdb;

		$last_error = trim( (string) $wpdb->last_error );

		if ( '' === $last_error ) {
			return '';
		}

		if ( defined( 'WP_DEBUG_LOG' ) && WP_DEBUG_LOG ) {
			// phpcs:ignore WordPress.PHP.DevelopmentFunctions.error_log_error_log -- server-side diagnostic only when WP_DEBUG_LOG is enabled.
			error_log( 'Baton storage error: ' . $last_error );
		}

		if ( ! Baton_Saved_Values::table_exists() ) {
			return ' ' . __( 'Storage error: the Baton saved-values table is missing; run the Baton database migration.', 'baton' );
		}

		return ' ' . __( 'Storage error: database operation failed.', 'baton' );
	}
}
