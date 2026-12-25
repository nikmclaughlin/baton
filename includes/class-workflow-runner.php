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
 * Runs workflow steps in deterministic topological order via the Abilities API.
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

		$graph = Baton_Workflow_Graph::analyze( $definition );

		if ( $graph['has_cycle'] ) {
			$report['success'] = false;
			$report['error']   = __( 'Workflow graph contains a cycle: steps cannot depend on themselves directly or indirectly.', 'baton' );
			return $report;
		}

		$all_step_ids    = array_values( $graph['ids_by_index'] );
		$outputs_by_step = array();
		$topo_pos        = array();
		foreach ( $graph['order'] as $pos => $ordered_id ) {
			$topo_pos[ $ordered_id ] = $pos;
		}

		foreach ( $graph['order'] as $step_id ) {
			$index = $graph['index_by_id'][ $step_id ];
			$step  = $steps[ $index ] ?? null;

			if ( ! is_array( $step ) ) {
				continue;
			}

			$ability_slug = isset( $step['ability'] ) ? sanitize_text_field( (string) $step['ability'] ) : '';
			$static_input = $step['input'] ?? array();
			$use_previous = ! empty( $step['use_previous_output'] );
			$parent_ids   = $graph['parents'][ $step_id ] ?? array();
			$mappings     = Baton_Input_Mapper::sanitize_mappings( $step['input_mappings'] ?? array(), $all_step_ids );
			$mappings     = self::sort_mappings_for_step( $mappings, $parent_ids, $topo_pos );

			$step_report = array(
				'index'   => (int) $index,
				'step_id' => $step_id,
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

			$previous_output = null;
			if ( ! empty( $parent_ids ) ) {
				$last_parent     = $parent_ids[ count( $parent_ids ) - 1 ];
				$previous_output = array_key_exists( $last_parent, $outputs_by_step )
					? $outputs_by_step[ $last_parent ]
					: null;
			}

			$step_initial_input = ! empty( $graph['has_input_edge'][ $step_id ] )
				? $initial_input
				: array();

			$resolved = self::resolve_step_input(
				$static_input,
				$use_previous,
				$previous_output,
				$step_initial_input,
				$mappings,
				$input_schema,
				$outputs_by_step,
				$initial_input
			);

			// Runner-filled execution context (run_id, workflow_id, step_id)
			// for abilities whose input schema declares the fields.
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
					$step_report['success']      = true;
					$step_report['output']       = array();
					$step_report['loop']         = array(
						'field'      => $loop_field,
						'iterations' => 0,
					);
					$report['steps'][]           = $step_report;
					$outputs_by_step[ $step_id ] = array();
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

				$step_report['success']      = true;
				$step_report['output']       = $outputs;
				$step_report['loop']         = array(
					'field'      => $loop_field,
					'iterations' => count( $outputs ),
				);
				$report['steps'][]           = $step_report;
				$outputs_by_step[ $step_id ] = $outputs;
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

			$step_report['success']      = true;
			$step_report['output']       = $result;
			$report['steps'][]           = $step_report;
			$outputs_by_step[ $step_id ] = $result;

			do_action( 'baton_after_step', $workflow_id, (int) $index, $resolved['input'], $result, $step );
		}

		return $report;
	}

	/**
	 * Extract the workflow's terminal return value from a completed runner report.
	 *
	 * - 1 terminal (sink) node: returns that node's output directly (100%
	 *   backward-compatible with linear workflows).
	 * - >1 terminal (sink) nodes: returns a map of terminal outputs keyed by
	 *   `step_id` in deterministic topological order.
	 *
	 * @param array<string, mixed> $report     Runner report from self::run().
	 * @param array<string, mixed> $definition Workflow definition.
	 * @return mixed
	 */
	public static function extract_workflow_output( array $report, array $definition ) {
		if ( empty( $report['success'] ) ) {
			return null;
		}

		$report_steps = is_array( $report['steps'] ?? null ) ? $report['steps'] : array();
		if ( empty( $report_steps ) ) {
			return null;
		}

		$outputs_by_step = array();
		foreach ( $report_steps as $entry ) {
			if ( is_array( $entry ) && isset( $entry['step_id'] ) && is_string( $entry['step_id'] ) ) {
				$outputs_by_step[ $entry['step_id'] ] = $entry['output'] ?? null;
			}
		}

		$graph = Baton_Workflow_Graph::analyze( $definition );
		$sinks = $graph['sinks'];

		if ( 1 === count( $sinks ) && array_key_exists( $sinks[0], $outputs_by_step ) ) {
			return $outputs_by_step[ $sinks[0] ];
		}

		if ( count( $sinks ) > 1 ) {
			$result = array();
			foreach ( $sinks as $sink_id ) {
				$result[ $sink_id ] = $outputs_by_step[ $sink_id ] ?? null;
			}
			return $result;
		}

		$last = end( $report_steps );
		return is_array( $last ) ? ( $last['output'] ?? null ) : null;
	}

	/**
	 * Deterministically sort a step's input mappings by upstream source order
	 * (`initial` first, then direct parents in topological order, then any
	 * other upstream step in topological order, preserving original row order
	 * within the same source).
	 *
	 * @param array<int, array<string, string>> $mappings   Sanitized mappings.
	 * @param array<int, string>                $parent_ids Direct parent step IDs (topological order).
	 * @param array<string, int>                $topo_pos   Topological index per step ID.
	 * @return array<int, array<string, string>>
	 */
	private static function sort_mappings_for_step( array $mappings, array $parent_ids, array $topo_pos ): array {
		if ( count( $mappings ) <= 1 ) {
			return $mappings;
		}

		$source_rank = array( 'initial' => 0 );
		foreach ( $parent_ids as $idx => $parent_id ) {
			$source_rank[ $parent_id ] = $idx + 1;
		}
		$source_rank['previous'] = max( 1, count( $parent_ids ) );

		$indexed = array();
		foreach ( $mappings as $pos => $mapping ) {
			$source = $mapping['source'] ?? 'previous';
			if ( isset( $source_rank[ $source ] ) ) {
				$rank = $source_rank[ $source ];
			} elseif ( isset( $topo_pos[ $source ] ) ) {
				$rank = 100000 + $topo_pos[ $source ];
			} else {
				$rank = 1000000;
			}

			$indexed[] = array(
				'rank'    => $rank,
				'pos'     => $pos,
				'mapping' => $mapping,
			);
		}

		usort(
			$indexed,
			static function ( array $a, array $b ): int {
				if ( $a['rank'] !== $b['rank'] ) {
					return $a['rank'] <=> $b['rank'];
				}
				return $a['pos'] <=> $b['pos'];
			}
		);

		return array_map(
			static function ( array $item ): array {
				return $item['mapping'];
			},
			$indexed
		);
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
			if (
				isset( $props[ $key ] ) &&
				is_array( $props[ $key ] ) &&
				Baton_Schema_Paths::is_context_property( $props[ $key ] ) &&
				! array_key_exists( $key, $input )
			) {
				$input[ $key ] = $value;
			}
		}

		return $input;
	}

	/**
	 * Resolve input for a step.
	 *
	 * @param mixed                             $static_input           Static step input.
	 * @param bool                              $use_previous           Whether to merge previous output.
	 * @param mixed                             $previous_output        Previous step output.
	 * @param array<string, mixed>              $initial_input          Workflow initial input (for steps wired from input).
	 * @param array<int, array<string, string>> $mappings               Field-level input mappings.
	 * @param array<string, mixed>              $input_schema           Ability input schema.
	 * @param array<string, mixed>              $outputs_by_step        Upstream step outputs keyed by step ID.
	 * @param array<string, mixed>|null         $template_initial_input Optional workflow-level initial input for `{{initial.*}}` template tokens.
	 * @return array{input: mixed, warnings: array<int, string>}
	 */
	public static function resolve_step_input(
		$static_input,
		bool $use_previous,
		$previous_output,
		array $initial_input = array(),
		array $mappings = array(),
		array $input_schema = array(),
		array $outputs_by_step = array(),
		?array $template_initial_input = null
	): array {
		$warnings         = array();
		$has_mappings     = ! empty( $mappings );
		$template_initial = null !== $template_initial_input ? $template_initial_input : $initial_input;

		// Interpolate Baton template tokens in author-written static step.input
		// values before merging Data Filters or upstream payloads so runtime data
		// from upstream steps is never double-interpolated.
		$interpolated = Baton_Input_Mapper::interpolate_input(
			$static_input,
			$previous_output,
			$template_initial,
			$outputs_by_step
		);
		$static_input = $interpolated['input'];
		$warnings     = array_merge( $warnings, $interpolated['warnings'] );

		if ( Baton_Input_Mapper::is_scalar_input_schema( $input_schema ) ) {
			$resolved = Baton_Input_Mapper::resolve_scalar_input(
				$static_input,
				$mappings,
				$previous_output,
				$initial_input,
				$outputs_by_step
			);

			$scalar_input = $resolved['input'];
			if ( 'string' === Baton_Input_Mapper::get_scalar_type( $input_schema ) && is_string( $static_input ) && '' !== $static_input ) {
				$scalar_input = $static_input;
			}

			return array(
				'input'    => $scalar_input,
				'warnings' => array_merge( $warnings, $resolved['warnings'] ),
			);
		}

		$static_array = is_array( $static_input ) ? $static_input : array();
		$input        = array();

		if ( $has_mappings ) {
			$mapped = Baton_Input_Mapper::apply_mappings(
				$static_array,
				$mappings,
				$previous_output,
				$initial_input,
				$outputs_by_step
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
		} elseif ( ! $has_mappings && ! empty( $initial_input ) && null === $input ) {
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

		return self::extract_workflow_output( $report, $definition );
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
			if ( is_string( $value ) || is_bool( $value ) || is_int( $value ) || is_float( $value ) || is_array( $value ) || is_object( $value ) ) {
				return Baton_Input_Mapper::stringify_value( $value );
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
