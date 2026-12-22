<?php
/**
 * Workflow execution engine.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Runs workflow steps sequentially via the Abilities API.
 */
final class Baton_Workflow_Runner {

	/**
	 * Run a workflow definition.
	 *
	 * @param array<string, mixed> $definition      Workflow definition.
	 * @param int                  $workflow_id     Optional workflow post ID for hooks.
	 * @param array<int, int>      $workflow_stack  Post IDs in the current nested workflow chain.
	 * @return array<string, mixed>
	 */
	public static function run( array $definition, int $workflow_id = 0, array $workflow_stack = array() ): array {
		$definition = wp_parse_args( $definition, Baton_Workflow_CPT::default_definition() );

		$run_id = wp_generate_uuid4();

		if ( $workflow_id > 0 && in_array( $workflow_id, $workflow_stack, true ) ) {
			return array(
				'success' => false,
				'error'   => __( 'Workflow cycle detected: a workflow cannot call itself directly or indirectly.', 'baton' ),
				'steps'   => array(),
				'run_id'  => $run_id,
			);
		}

		if ( $workflow_id > 0 ) {
			$workflow_stack[] = $workflow_id;
		}

		$steps         = $definition['steps'] ?? array();
		$initial_input = is_array( $definition['initial_input'] ?? null ) ? $definition['initial_input'] : array();

		$report = array(
			'success' => true,
			'steps'   => array(),
			'run_id'  => $run_id,
		);

		if ( empty( $steps ) ) {
			$report['success'] = false;
			$report['error']   = __( 'Workflow has no steps.', 'baton' );
			return $report;
		}

		$previous_output = null;

		foreach ( $steps as $index => $step ) {
			if ( ! is_array( $step ) ) {
				continue;
			}

			$ability_slug = isset( $step['ability'] ) ? sanitize_text_field( (string) $step['ability'] ) : '';
			$static_input = $step['input'] ?? array();
			$use_previous = ! empty( $step['use_previous_output'] );
			$mappings     = Baton_Input_Mapper::sanitize_mappings( $step['input_mappings'] ?? array() );

			$step_report = array(
				'index'   => (int) $index,
				'ability' => $ability_slug,
				'success' => false,
			);

			if ( '' === $ability_slug ) {
				$step_report['error'] = __( 'Step is missing an ability.', 'baton' );
				$report['steps'][]    = $step_report;
				$report['success']    = false;
				$report['error']      = $step_report['error'];
				break;
			}

			$ability = wp_get_ability( $ability_slug );
			if ( ! $ability ) {
				$step_report['error'] = sprintf(
					/* translators: %s: ability slug */
					__( 'Ability "%s" not found.', 'baton' ),
					$ability_slug
				);
				$report['steps'][] = $step_report;
				$report['success'] = false;
				$report['error']   = $step_report['error'];
				break;
			}

			$input_schema = $ability->get_input_schema();

			$resolved = self::resolve_step_input(
				$static_input,
				$use_previous,
				$previous_output,
				0 === (int) $index ? $initial_input : array(),
				$mappings,
				$input_schema
			);

			// Runner-filled execution context (run_id, workflow_id, step_id)
			// for abilities whose input schema declares the fields.
			$step_id           = self::resolve_step_id( $step, (int) $index );
			$resolved['input'] = self::inject_step_context( $ability, $resolved['input'], $run_id, $workflow_id, $step_id );

			$step_report['input']    = $resolved['input'];
			$step_report['warnings'] = $resolved['warnings'];

			// --- Loop over array field -------------------------------------
			$loop_field = '';
			if ( isset( $step['loop'] ) && is_array( $step['loop'] ) && isset( $step['loop']['field'] ) ) {
				$loop_field = Baton_Input_Mapper::sanitize_field_name( (string) $step['loop']['field'] );
			}

			$loop_array = null;
			if ( '' !== $loop_field && is_array( $resolved['input'] ) ) {
				$loop_array = Baton_Input_Mapper::get_value_at_path( $resolved['input'], $loop_field );
			}

			if ( '' !== $loop_field && is_array( $loop_array ) ) {
				if ( empty( $loop_array ) ) {
					$step_report['warnings'][] = sprintf(
						/* translators: %s: field name */
						__( 'Loop field "%s" is empty; step skipped.', 'baton' ),
						$loop_field
					);
					$step_report['success'] = true;
					$step_report['output']  = array();
					$step_report['loop']    = array(
						'field'      => $loop_field,
						'iterations' => 0,
					);
					$report['steps'][]      = $step_report;
					$previous_output        = array();
					continue;
				}

				// Iterate over each element in the loop array.
				$outputs = array();
				$failed  = false;

				foreach ( $loop_array as $element ) {
					$iteration_input = $resolved['input'];
					Baton_Input_Mapper::set_value_at_path( $iteration_input, $loop_field, $element );

					/**
					 * Fires before a workflow step executes.
					 *
					 * @param int                  $workflow_id Workflow post ID.
					 * @param int                  $step_index  Step index.
					 * @param mixed                $input       Resolved input for this iteration.
					 * @param array<string, mixed> $step        Step definition.
					 */
					do_action( 'baton_before_step', $workflow_id, (int) $index, $iteration_input, $step );

					$iter_result = self::execute_step( $ability_slug, $ability, $iteration_input, $workflow_id, $workflow_stack );

					if ( is_wp_error( $iter_result ) ) {
						$step_report['error'] = $iter_result->get_error_message();
						$step_report['loop']  = array(
							'field'      => $loop_field,
							'iterations' => count( $outputs ) + 1,
						);
						$report['steps'][]    = $step_report;
						$report['success']    = false;
						$report['error']      = $step_report['error'];
						$failed               = true;
						break;
					}

					$outputs[] = $iter_result;

					/**
					 * Fires after a workflow step executes successfully.
					 *
					 * @param int                  $workflow_id Workflow post ID.
					 * @param int                  $step_index  Step index.
					 * @param mixed                $input       Input passed to the ability.
					 * @param mixed                $output      Ability output.
					 * @param array<string, mixed> $step        Step definition.
					 */
					do_action( 'baton_after_step', $workflow_id, (int) $index, $iteration_input, $iter_result, $step );
				}

				if ( $failed ) {
					break;
				}

				$step_report['success'] = true;
				$step_report['output']  = $outputs;
				$step_report['loop']    = array(
					'field'      => $loop_field,
					'iterations' => count( $outputs ),
				);
				$report['steps'][]      = $step_report;
				$previous_output        = $outputs;
				continue;
			} elseif ( '' !== $loop_field ) {
				// Loop configured but field is not an array — fall back to single execution.
				$step_report['warnings'][] = sprintf(
					/* translators: %s: field name */
					__( 'Loop field "%s" is not an array; executing step once.', 'baton' ),
					$loop_field
				);
			}

			// --- Single execution (no loop) --------------------------------
			do_action( 'baton_before_step', $workflow_id, (int) $index, $resolved['input'], $step );

			$result = self::execute_step( $ability_slug, $ability, $resolved['input'], $workflow_id, $workflow_stack );

			if ( is_wp_error( $result ) ) {
				$step_report['error'] = $result->get_error_message();
				$report['steps'][]    = $step_report;
				$report['success']    = false;
				$report['error']      = $step_report['error'];
				break;
			}

			$step_report['success'] = true;
			$step_report['output']  = $result;
			$report['steps'][]      = $step_report;
			$previous_output        = $result;

			do_action( 'baton_after_step', $workflow_id, (int) $index, $resolved['input'], $result, $step );
		}

		return $report;
	}

	/**
	 * Editor node id for a step: the stable definition id when present,
	 * otherwise the step-N index fallback (mirrors layout persistence).
	 *
	 * @param array<string, mixed> $step  Step definition.
	 * @param int                  $index Step index.
	 * @return string
	 */
	private static function resolve_step_id( array $step, int $index ): string {
		$id = isset( $step['id'] ) && is_string( $step['id'] ) && '' !== $step['id'] ? $step['id'] : '';

		return '' !== $id ? $id : 'step-' . $index;
	}

	/**
	 * Fill runner-known execution context into a step's input when the
	 * ability's input schema declares the field (never overwriting values
	 * resolved from mappings or static input).
	 *
	 * @param WP_Ability|null $ability     Ability for the step.
	 * @param mixed           $input       Resolved step input.
	 * @param string          $run_id      Execution run ID.
	 * @param int             $workflow_id Workflow post ID.
	 * @param string          $step_id     Editor node id.
	 * @return mixed
	 */
	private static function inject_step_context( ?WP_Ability $ability, $input, string $run_id, int $workflow_id, string $step_id ) {
		if ( ! $ability instanceof WP_Ability || ! is_array( $input ) ) {
			return $input;
		}

		$schema = $ability->get_input_schema();
		$props  = isset( $schema['properties'] ) && is_array( $schema['properties'] ) ? $schema['properties'] : array();

		if ( empty( $props ) ) {
			return $input;
		}

		$context = array(
			'run_id'      => $run_id,
			'workflow_id' => $workflow_id,
			'step_id'     => $step_id,
		);

		foreach ( $context as $key => $value ) {
			if ( isset( $props[ $key ] ) && ! array_key_exists( $key, $input ) ) {
				$input[ $key ] = $value;
			}
		}

		return $input;
	}

	/**
	 * Resolve input for a step.
	 *
	 * @param array<string, mixed>              $static_input     Static step input.
	 * @param bool                              $use_previous     Whether to merge previous output.
	 * @param mixed                             $previous_output  Previous step output.
	 * @param array<string, mixed>              $initial_input    Workflow initial input (first step only).
	 * @param array<int, array<string, string>> $mappings         Field-level input mappings.
	 * @param array<string, mixed>              $input_schema     Ability input schema.
	 * @return array{input: mixed, warnings: array<int, string>}
	 */
	public static function resolve_step_input(
		$static_input,
		bool $use_previous,
		$previous_output,
		array $initial_input = array(),
		array $mappings = array(),
		array $input_schema = array()
	): array {
		$warnings     = array();
		$has_mappings = ! empty( $mappings );

		if ( Baton_Input_Mapper::is_scalar_input_schema( $input_schema ) ) {
			$resolved = Baton_Input_Mapper::resolve_scalar_input(
				$static_input,
				$mappings,
				$previous_output,
				$initial_input
			);

			return array(
				'input'    => $resolved['input'],
				'warnings' => $resolved['warnings'],
			);
		}

		$static_array = is_array( $static_input ) ? $static_input : array();
		$input        = array();

		if ( $has_mappings ) {
			$mapped = Baton_Input_Mapper::apply_mappings(
				$static_array,
				$mappings,
				$previous_output,
				$initial_input
			);

			$input    = $mapped['input'];
			$warnings = array_merge( $warnings, $mapped['warnings'] );
		} else {
			$input = $static_array;
		}

		if ( ! $has_mappings && $use_previous && null !== $previous_output ) {
			if ( is_array( $previous_output ) ) {
				$input = array_merge( $previous_output, $static_array );
			} elseif ( empty( $static_array ) ) {
				$input = $previous_output;
			} else {
				$warnings[] = __(
					'Previous step output is not an array; static input was used instead.',
					'baton'
				);
			}
		}

		if ( ! $has_mappings && ! empty( $initial_input ) && is_array( $input ) ) {
			$input = array_merge( $initial_input, $input );
		} elseif ( ! $has_mappings && ! empty( $initial_input ) && empty( $input ) ) {
			$input = $initial_input;
		}

		return array(
			'input'    => $input,
			'warnings' => $warnings,
		);
	}

	/**
	 * Execute a step ability, including nested Baton workflows.
	 *
	 * @param string          $ability_slug   Ability name.
	 * @param WP_Ability|null $ability        Ability instance when already resolved.
	 * @param mixed           $input          Resolved input.
	 * @param int             $parent_id      Parent workflow post ID.
	 * @param array<int, int> $workflow_stack Active workflow stack for cycle detection.
	 * @return mixed|WP_Error
	 */
	private static function execute_step( string $ability_slug, ?WP_Ability $ability, $input, int $parent_id, array $workflow_stack ) {
		$nested_id = Baton_Workflow_Abilities::parse_workflow_ability_id( $ability_slug );
		if ( null !== $nested_id ) {
			return self::execute_nested_workflow( $nested_id, $input, $workflow_stack );
		}

		if ( ! $ability ) {
			return new WP_Error(
				'baton_ability_not_found',
				sprintf(
					/* translators: %s: ability slug */
					__( 'Ability "%s" not found.', 'baton' ),
					$ability_slug
				)
			);
		}

		return self::execute_ability( $ability, $input );
	}

	/**
	 * Run a nested workflow registered as baton/workflow-{id}.
	 *
	 * @param int             $nested_id      Nested workflow post ID.
	 * @param mixed           $input          Caller input (workflow initial_input).
	 * @param array<int, int> $workflow_stack Parent workflow stack.
	 * @return mixed|WP_Error
	 */
	private static function execute_nested_workflow( int $nested_id, $input, array $workflow_stack ) {
		$post = get_post( $nested_id );
		if ( ! $post || Baton_Workflow_CPT::POST_TYPE !== $post->post_type ) {
			return new WP_Error(
				'baton_workflow_not_found',
				__( 'Nested workflow not found.', 'baton' )
			);
		}

		$definition = Baton_Workflow_CPT::get_definition( $nested_id );
		if ( is_array( $input ) && ! empty( $input ) ) {
			$definition['initial_input'] = $input;
		}

		$report = self::run( $definition, $nested_id, $workflow_stack );
		if ( ! $report['success'] ) {
			return new WP_Error(
				'baton_nested_workflow_failed',
				$report['error'] ?? __( 'Nested workflow failed.', 'baton' )
			);
		}

		$steps = $report['steps'] ?? array();
		if ( empty( $steps ) ) {
			return null;
		}

		$last = end( $steps );
		return $last['output'] ?? null;
	}

	/**
	 * Maximum nesting depth for schema-aware string coercion.
	 */
	private const MAX_COERCE_DEPTH = 5;

	/**
	 * Execute an ability with appropriate input.
	 *
	 * @param WP_Ability $ability Ability instance.
	 * @param mixed      $input   Resolved input.
	 * @return mixed|WP_Error
	 */
	private static function execute_ability( WP_Ability $ability, $input ) {
		$input_schema = $ability->get_input_schema();

		if ( empty( $input_schema ) ) {
			return $ability->execute();
		}

		if ( null === $input ) {
			return $ability->execute( null );
		}

		if ( is_array( $input ) && array() === $input ) {
			// If the schema expects an object, pass an empty object so the
			// Abilities API validation does not reject null. For scalar
			// schemas, null is the correct "no value" sentinel.
			if ( ! Baton_Input_Mapper::is_scalar_input_schema( $input_schema ) ) {
				return $ability->execute( new stdClass() );
			}
			return $ability->execute( null );
		}

		$input = self::coerce_input_for_schema( $input, $input_schema );

		return $ability->execute( $input );
	}

	/**
	 * Coerce resolved values to strings when the target ability's JSON Schema
	 * explicitly expects a `string` (e.g. mapping a numeric count, boolean, or
	 * array/object into `baton/log`'s `message` field).
	 *
	 * Runs right before `WP_Ability::execute()` — after loop unwrapping — so
	 * wildcard arrays intended for `step.loop` remain iterable arrays until
	 * each individual iteration executes.
	 *
	 * @param mixed                $value  Resolved input value.
	 * @param array<string, mixed> $schema Target JSON Schema fragment.
	 * @param int                  $depth  Current recursion depth.
	 * @return mixed
	 */
	private static function coerce_input_for_schema( $value, array $schema, int $depth = 0 ) {
		if ( $depth >= self::MAX_COERCE_DEPTH || null === $value || empty( $schema ) ) {
			return $value;
		}

		$non_null_types = self::extract_non_null_schema_types( $schema );

		if ( array( 'string' ) === $non_null_types ) {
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
			return $value;
		}

		if (
			in_array( 'object', $non_null_types, true )
			&& is_array( $value )
			&& isset( $schema['properties'] )
			&& is_array( $schema['properties'] )
		) {
			foreach ( $schema['properties'] as $key => $prop_schema ) {
				if ( array_key_exists( $key, $value ) && is_array( $prop_schema ) ) {
					$value[ $key ] = self::coerce_input_for_schema( $value[ $key ], $prop_schema, $depth + 1 );
				}
			}
			return $value;
		}

		if (
			in_array( 'array', $non_null_types, true )
			&& is_array( $value )
			&& isset( $schema['items'] )
			&& is_array( $schema['items'] )
		) {
			foreach ( $value as $idx => $item ) {
				$value[ $idx ] = self::coerce_input_for_schema( $item, $schema['items'], $depth + 1 );
			}
			return $value;
		}

		return $value;
	}

	/**
	 * Extract non-null JSON Schema type strings from a schema fragment.
	 *
	 * @param array<string, mixed> $schema Schema fragment.
	 * @return array<int, string>
	 */
	private static function extract_non_null_schema_types( array $schema ): array {
		$raw_type = $schema['type'] ?? null;

		if ( is_string( $raw_type ) ) {
			return 'null' === $raw_type ? array() : array( $raw_type );
		}

		if ( is_array( $raw_type ) ) {
			$types = array();
			foreach ( $raw_type as $t ) {
				if ( is_string( $t ) && 'null' !== $t ) {
					$types[] = $t;
				}
			}
			return $types;
		}

		if ( isset( $schema['properties'] ) && is_array( $schema['properties'] ) ) {
			return array( 'object' );
		}

		if ( isset( $schema['items'] ) && is_array( $schema['items'] ) ) {
			return array( 'array' );
		}

		return array();
	}
}
