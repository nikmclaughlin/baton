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
	 * Default maximum iterations permitted for a single looped step.
	 */
	public const MAX_LOOP_ITERATIONS = 500;

	/**
	 * Default maximum nested workflow depth.
	 */
	public const MAX_NESTING_DEPTH = 10;

	/**
	 * Default maximum total step executions across a root run (including loops
	 * and nested workflows).
	 */
	public const MAX_TOTAL_STEP_EXECUTIONS = 1000;

	/**
	 * Default maximum per-iteration detail entries retained in a Loop Container's
	 * admin run report (prevents oversized JSON responses on 500-item loops;
	 * a failing iteration is always retained).
	 */
	public const MAX_REPORTED_ITERATIONS = 50;

	/**
	 * Process-level active workflow stack for re-entrant cycle detection
	 * (catches cycles through third-party abilities that invoke a workflow
	 * ability internally).
	 *
	 * @var array<int, int>
	 */
	private static $active_workflow_stack = array();

	/**
	 * Active run nesting depth in the current PHP request.
	 *
	 * @var int
	 */
	private static $active_run_depth = 0;

	/**
	 * Cumulative step/iteration executions in the active root run.
	 *
	 * @var int
	 */
	private static $active_step_executions = 0;

	/**
	 * Per-root-run cache of nested workflow definitions and analyzed graphs
	 * keyed by nested workflow post ID. Cleared when the root run finishes.
	 *
	 * @var array<int, array{definition: array<string, mixed>, graph: array<string, mixed>}>
	 */
	private static $nested_workflow_cache = array();

	/**
	 * Bounded cache of terminal (sink) step IDs keyed by run_id so
	 * extract_workflow_output() can avoid re-analyzing the workflow graph.
	 *
	 * @var array<string, array<int, string>>
	 */
	private static $run_sinks_by_id = array();

	/**
	 * Maximum entries retained in $run_sinks_by_id.
	 */
	private const MAX_RUN_SINKS_CACHE = 16;

	/**
	 * Register lifecycle guards.
	 */
	public static function register(): void {
		add_action( 'shutdown', array( self::class, 'reset_runtime_state' ) );
	}

	/**
	 * Reset process-level runtime execution guards (belt-and-braces shutdown
	 * cleanup and test seam).
	 */
	public static function reset_runtime_state(): void {
		self::$active_workflow_stack  = array();
		self::$active_run_depth       = 0;
		self::$active_step_executions = 0;
		self::$nested_workflow_cache  = array();
		self::$run_sinks_by_id        = array();
	}

	/**
	 * Record a run's sink step IDs in a bounded cache for extract_workflow_output().
	 *
	 * @param string             $run_id Run UUID.
	 * @param array<int, string> $sinks  Terminal sink step IDs.
	 */
	private static function remember_run_sinks( string $run_id, array $sinks ): void {
		if ( count( self::$run_sinks_by_id ) >= self::MAX_RUN_SINKS_CACHE ) {
			array_shift( self::$run_sinks_by_id );
		}
		self::$run_sinks_by_id[ $run_id ] = $sinks;
	}

	/**
	 * Run a workflow definition.
	 *
	 * @param array<string, mixed> $definition      Workflow definition.
	 * @param int                  $workflow_id     Optional workflow post ID for hooks.
	 * @param array<int, int>      $workflow_stack  Post IDs in the current nested workflow chain.
	 * @param array<string, mixed> $options         Optional runner options (`include_step_payloads`, `graph`).
	 * @return array<string, mixed>
	 */
	public static function run( array $definition, int $workflow_id = 0, array $workflow_stack = array(), array $options = array() ): array {
		$definition = wp_parse_args( $definition, Baton_Workflow_CPT::default_definition() );
		$definition = Baton_Workflow_CPT::migrate_legacy_loops( $definition );

		$run_id = wp_generate_uuid4();

		if (
			$workflow_id > 0
			&& (
				in_array( $workflow_id, $workflow_stack, true )
				|| in_array( $workflow_id, self::$active_workflow_stack, true )
			)
		) {
			return array(
				'success' => false,
				'error'   => __( 'Workflow cycle detected: a workflow cannot call itself directly or indirectly. Remove the recursive nested workflow step in Tools → Baton.', 'baton' ),
				'steps'   => array(),
				'run_id'  => $run_id,
			);
		}

		$max_depth     = max( 1, (int) apply_filters( 'baton_max_nesting_depth', self::MAX_NESTING_DEPTH ) );
		$current_depth = max( count( $workflow_stack ), self::$active_run_depth );
		if ( $current_depth >= $max_depth ) {
			return array(
				'success' => false,
				'error'   => sprintf(
					/* translators: %d: maximum nesting depth */
					__( 'Workflow nesting depth limit exceeded (max %d). Flatten nested workflow calls or adjust the baton_max_nesting_depth filter.', 'baton' ),
					$max_depth
				),
				'steps'   => array(),
				'run_id'  => $run_id,
			);
		}

		$pushed_active = false;
		if ( $workflow_id > 0 ) {
			$workflow_stack[]              = $workflow_id;
			self::$active_workflow_stack[] = $workflow_id;
			$pushed_active                 = true;
		}

		++self::$active_run_depth;

		try {
			return self::run_internal( $definition, $workflow_id, $workflow_stack, $run_id, $options );
		} finally {
			if ( $pushed_active ) {
				array_pop( self::$active_workflow_stack );
			}
			--self::$active_run_depth;
			if ( self::$active_run_depth <= 0 ) {
				self::$active_workflow_stack  = array();
				self::$active_run_depth       = 0;
				self::$active_step_executions = 0;
				self::$nested_workflow_cache  = array();
			}
		}
	}

	/**
	 * Internal runner implementation executed inside run()'s try/finally guard.
	 *
	 * @param array<string, mixed> $definition     Normalized workflow definition.
	 * @param int                  $workflow_id    Workflow post ID.
	 * @param array<int, int>      $workflow_stack Active workflow stack.
	 * @param string               $run_id         Generated run UUID.
	 * @param array<string, mixed> $options        Optional runner options (`include_step_payloads`, `graph`).
	 * @return array<string, mixed>
	 */
	private static function run_internal( array $definition, int $workflow_id, array $workflow_stack, string $run_id, array $options = array() ): array {
		$steps                 = $definition['steps'] ?? array();
		$initial_input         = is_array( $definition['initial_input'] ?? null ) ? $definition['initial_input'] : array();
		$include_step_payloads = ! array_key_exists( 'include_step_payloads', $options ) || (bool) $options['include_step_payloads'];

		$report = array(
			'success' => true,
			'steps'   => array(),
			'run_id'  => $run_id,
		);

		if ( ! is_array( $steps ) || empty( $steps ) ) {
			$report['success'] = false;
			$report['error']   = __( 'Workflow has no steps. Add at least one ability step in Tools → Baton and save the workflow.', 'baton' );
			return $report;
		}

		if (
			isset( $options['graph'] )
			&& is_array( $options['graph'] )
			&& isset( $options['graph']['order'], $options['graph']['sinks'], $options['graph']['has_cycle'] )
		) {
			$graph = $options['graph'];
		} else {
			$graph = Baton_Workflow_Graph::analyze( $definition );
		}

		if ( $graph['has_cycle'] ) {
			$report['success'] = false;
			$report['error']   = __( 'Workflow graph contains a cycle: steps cannot depend on themselves directly or indirectly. Remove the cyclic connection in Tools → Baton before running.', 'baton' );
			return $report;
		}

		self::remember_run_sinks( $run_id, $graph['sinks'] );

		$all_step_ids     = array_values( $graph['ids_by_index'] );
		$all_step_ids_map = array_fill_keys( $all_step_ids, true );
		$sink_set         = array_fill_keys( $graph['sinks'], true );
		$outputs_by_step  = array();
		$looped_step_ids  = array();
		$topo_pos         = array();
		foreach ( $graph['order'] as $pos => $ordered_id ) {
			$topo_pos[ $ordered_id ] = $pos;
		}

		// Pre-sanitize step mappings once and compute static downstream-consumer
		// reference counts so intermediate step outputs can be freed as soon as
		// their last consumer finishes.
		$mappings_by_step    = array();
		$deps_by_step        = array();
		$remaining_consumers = array();

		foreach ( $graph['order'] as $step_id ) {
			$index = $graph['index_by_id'][ $step_id ];
			$step  = $steps[ $index ] ?? null;
			if ( ! is_array( $step ) ) {
				$mappings_by_step[ $step_id ] = array();
				$deps_by_step[ $step_id ]     = array();
				continue;
			}

			$parent_ids  = $graph['parents'][ $step_id ] ?? array();
			$last_parent = ! empty( $parent_ids ) ? $parent_ids[ count( $parent_ids ) - 1 ] : '';
			$step_pos    = $topo_pos[ $step_id ];
			$dep_set     = array();

			if ( '' !== $last_parent && isset( $topo_pos[ $last_parent ] ) && $topo_pos[ $last_parent ] < $step_pos ) {
				$dep_set[ $last_parent ] = true;
			}

			if ( Baton_Workflow_CPT::is_loop_container( $step ) ) {
				$mappings_by_step[ $step_id ] = array();

				$loop_cfg = isset( $step['loop'] ) && is_array( $step['loop'] ) ? $step['loop'] : array();
				$loop_src = isset( $loop_cfg['source'] ) && is_string( $loop_cfg['source'] ) ? $loop_cfg['source'] : 'previous';
				if ( 'previous' === $loop_src || '' === $loop_src ) {
					$src_dep = $last_parent;
				} elseif ( 'initial' === $loop_src || 'static' === $loop_src ) {
					$src_dep = '';
				} else {
					$src_dep = $loop_src;
				}
				if ( '' !== $src_dep && isset( $topo_pos[ $src_dep ] ) && $topo_pos[ $src_dep ] < $step_pos ) {
					$dep_set[ $src_dep ] = true;
				}

				// Keep any outer upstream outputs referenced by inner steps alive
				// for the full duration of the Loop Container.
				$inner_steps = isset( $step['steps'] ) && is_array( $step['steps'] ) ? $step['steps'] : array();
				foreach ( $inner_steps as $inner_step ) {
					if ( ! is_array( $inner_step ) ) {
						continue;
					}
					if ( isset( $inner_step['input_mappings'] ) && is_array( $inner_step['input_mappings'] ) ) {
						foreach ( $inner_step['input_mappings'] as $mapping ) {
							if ( ! is_array( $mapping ) ) {
								continue;
							}
							$src = isset( $mapping['source'] ) && is_string( $mapping['source'] ) ? $mapping['source'] : '';
							if ( '' !== $src && isset( $topo_pos[ $src ] ) && $topo_pos[ $src ] < $step_pos ) {
								$dep_set[ $src ] = true;
							}
						}
					}
					$inner_static = $inner_step['input'] ?? null;
					if ( null !== $inner_static && array() !== $inner_static ) {
						$inner_tokens = self::collect_template_tokens( $inner_static );
						foreach ( $inner_tokens as $token ) {
							if ( 'steps' !== $token['root'] ) {
								continue;
							}
							$raw_path = $token['raw_path'];
							$dot_pos  = strpos( $raw_path, '.' );
							$dep_id   = false !== $dot_pos ? substr( $raw_path, 0, $dot_pos ) : $raw_path;
							if ( '' !== $dep_id && isset( $topo_pos[ $dep_id ] ) && $topo_pos[ $dep_id ] < $step_pos ) {
								$dep_set[ $dep_id ] = true;
							}
						}
					}
				}
			} else {
				$mappings = Baton_Input_Mapper::sanitize_mappings( $step['input_mappings'] ?? array(), array(), $all_step_ids_map );
				$mappings = self::sort_mappings_for_step( $mappings, $parent_ids, $topo_pos );

				$mappings_by_step[ $step_id ] = $mappings;

				foreach ( $mappings as $mapping ) {
					$source = $mapping['source'] ?? 'previous';
					if ( 'initial' === $source ) {
						continue;
					}
					$dep_id = ( 'previous' === $source || '' === $source ) ? $last_parent : $source;
					if ( '' !== $dep_id && isset( $topo_pos[ $dep_id ] ) && $topo_pos[ $dep_id ] < $step_pos ) {
						$dep_set[ $dep_id ] = true;
					}
				}

				$static_for_liveness = $step['input'] ?? null;
				if ( null !== $static_for_liveness && array() !== $static_for_liveness ) {
					$tokens = self::collect_template_tokens( $static_for_liveness );
					foreach ( $tokens as $token ) {
						$root = $token['root'];
						if ( 'previous' === $root ) {
							$dep_id = $last_parent;
						} elseif ( 'steps' === $root ) {
							$raw_path = $token['raw_path'];
							$dot_pos  = strpos( $raw_path, '.' );
							$dep_id   = false !== $dot_pos ? substr( $raw_path, 0, $dot_pos ) : $raw_path;
						} else {
							continue;
						}

						if ( '' !== $dep_id && isset( $topo_pos[ $dep_id ] ) && $topo_pos[ $dep_id ] < $step_pos ) {
							$dep_set[ $dep_id ] = true;
						}
					}
				}
			}

			$deps_by_step[ $step_id ] = array_keys( $dep_set );
			foreach ( $deps_by_step[ $step_id ] as $dep_id ) {
				if ( ! isset( $remaining_consumers[ $dep_id ] ) ) {
					$remaining_consumers[ $dep_id ] = 0;
				}
				++$remaining_consumers[ $dep_id ];
			}
		}

		$max_iterations          = max( 1, (int) apply_filters( 'baton_max_loop_iterations', self::MAX_LOOP_ITERATIONS ) );
		$max_total_executions    = max( 1, (int) apply_filters( 'baton_max_total_step_executions', self::MAX_TOTAL_STEP_EXECUTIONS ) );
		$max_reported_iterations = max( 1, (int) apply_filters( 'baton_max_reported_loop_iterations', self::MAX_REPORTED_ITERATIONS ) );

		$total_steps = count( $graph['order'] );
		$step_number = 0;

		foreach ( $graph['order'] as $step_id ) {
			++$step_number;
			$index = $graph['index_by_id'][ $step_id ];
			$step  = $steps[ $index ] ?? null;

			if ( ! is_array( $step ) ) {
				continue;
			}

			$parent_ids = $graph['parents'][ $step_id ] ?? array();
			$is_sink    = isset( $sink_set[ $step_id ] );

			$previous_output = null;
			if ( ! empty( $parent_ids ) ) {
				$last_parent     = $parent_ids[ count( $parent_ids ) - 1 ];
				$previous_output = array_key_exists( $last_parent, $outputs_by_step )
					? $outputs_by_step[ $last_parent ]
					: null;
			}

			// --- Loop Container execution ----------------------------------
			if ( Baton_Workflow_CPT::is_loop_container( $step ) ) {
				$looped_step_ids[ $step_id ] = true;

				$container_result = self::execute_loop_container(
					$step,
					(int) $index,
					$step_id,
					$workflow_id,
					$workflow_stack,
					$run_id,
					$previous_output,
					$initial_input,
					$outputs_by_step,
					$all_step_ids_map,
					$include_step_payloads,
					$is_sink,
					$max_iterations,
					$max_total_executions,
					$max_reported_iterations
				);

				$report['steps'][] = $container_result['step_report'];

				if ( ! $container_result['success'] ) {
					$report['success'] = false;
					$report['error']   = self::format_step_failure_error(
						$container_result['step_report'],
						$step_number,
						$total_steps
					);
					break;
				}

				self::store_step_output( $step_id, $container_result['output'], $remaining_consumers, $sink_set, $outputs_by_step );
				self::release_upstream_outputs( $deps_by_step[ $step_id ], $remaining_consumers, $sink_set, $outputs_by_step );
				unset( $previous_output, $container_result );
				continue;
			}

			$ability_slug = isset( $step['ability'] ) ? sanitize_text_field( (string) $step['ability'] ) : '';
			$static_input = $step['input'] ?? array();
			$use_previous = ! empty( $step['use_previous_output'] );
			$mappings     = $mappings_by_step[ $step_id ];

			$step_report = array(
				'index'   => (int) $index,
				'step_id' => $step_id,
				'ability' => $ability_slug,
				'success' => false,
			);

			if ( '' === $ability_slug ) {
				$step_report['error'] = __( 'Step is missing an ability. Assign a registered ability to this step in Tools → Baton and save the workflow.', 'baton' );
				$report['steps'][]    = $step_report;
				$report['success']    = false;
				$report['error']      = self::format_step_failure_error( $step_report, $step_number, $total_steps );
				break;
			}

			$ability = wp_get_ability( $ability_slug );
			if ( ! $ability ) {
				$step_report['error'] = sprintf(
					/* translators: %s: ability slug */
					__( 'Ability "%s" not found. Verify the plugin providing this ability is active and registers it on wp_abilities_api_init.', 'baton' ),
					$ability_slug
				);
				$report['steps'][] = $step_report;
				$report['success'] = false;
				$report['error']   = self::format_step_failure_error( $step_report, $step_number, $total_steps );
				break;
			}

			$input_schema = $ability->get_input_schema();

			$step_initial_input = ! empty( $graph['has_input_edge'][ $step_id ] )
				? $initial_input
				: array();

			$unresolved_paths = array(
				'mappings'  => array(),
				'templates' => array(),
			);

			$resolved = self::resolve_step_input(
				$static_input,
				$use_previous,
				$previous_output,
				$step_initial_input,
				$mappings,
				$input_schema,
				$outputs_by_step,
				$initial_input,
				$unresolved_paths
			);

			// Runner-filled execution context (run_id, workflow_id, step_id)
			// for abilities whose input schema declares the fields. Only
			// explicitly authored static step.input keys may override them —
			// runtime initial_input / previous_output / mappings cannot.
			$author_static_input = is_array( $static_input ) ? $static_input : array();
			$resolved['input']   = self::inject_step_context( $ability, $resolved['input'], $run_id, $workflow_id, $step_id, $author_static_input );

			if ( $include_step_payloads ) {
				$step_report['input'] = $resolved['input'];
			}
			$step_report['warnings'] = $resolved['warnings'];

			if ( ! empty( $unresolved_paths['mappings'] ) || ! empty( $unresolved_paths['templates'] ) ) {
				$loop_mismatches = self::detect_loop_path_mismatches(
					$unresolved_paths['templates'],
					$unresolved_paths['mappings'],
					$parent_ids,
					$looped_step_ids,
					$outputs_by_step,
					$graph['index_by_id'],
					Baton_Input_Mapper::is_scalar_input_schema( $input_schema )
				);

				if ( ! empty( $loop_mismatches ) ) {
					$step_report['loop_mismatches'] = $loop_mismatches;
					$seen_loop_hints                = array();
					foreach ( $loop_mismatches as $mismatch ) {
						$hint_key = $mismatch['upstream_step_id'] . ':' . $mismatch['reason'];
						if ( isset( $seen_loop_hints[ $hint_key ] ) ) {
							continue;
						}
						$seen_loop_hints[ $hint_key ] = true;
						$upstream_num                 = (int) $mismatch['upstream_step_index'] + 1;

						if ( 'missing_loop_prefix' === $mismatch['reason'] ) {
							$step_report['warnings'][] = sprintf(
								/* translators: %d: 1-based upstream step number */
								__( 'Step %d is a Loop Container; select from its results (results.0 or results.*) or count fields (input_count, iteration_count, results_count).', 'baton' ),
								$upstream_num
							);
						} else {
							$step_report['warnings'][] = sprintf(
								/* translators: %d: 1-based upstream step number */
								__( 'Step %d does not loop, so this step should use its single result instead.', 'baton' ),
								$upstream_num
							);
						}
					}
				}
			}

			// --- Single execution ------------------------------------------
			if ( self::$active_step_executions >= $max_total_executions ) {
				$step_report['error'] = sprintf(
					/* translators: %d: maximum total step executions */
					__( 'Workflow execution limit exceeded (max %d total step executions). Reduce loop sizes or raise the limit via the baton_max_total_step_executions filter.', 'baton' ),
					$max_total_executions
				);
				$report['steps'][] = $step_report;
				$report['success'] = false;
				$report['error']   = self::format_step_failure_error( $step_report, $step_number, $total_steps );
				break;
			}
			++self::$active_step_executions;
			do_action( 'baton_before_step', $workflow_id, (int) $index, $resolved['input'], $step );

			$result = self::execute_step( $ability_slug, $ability, $resolved['input'], $workflow_stack, $input_schema );

			if ( is_wp_error( $result ) ) {
				$step_report['error'] = $result->get_error_message();
				$report['steps'][]    = $step_report;
				$report['success']    = false;
				$report['error']      = self::format_step_failure_error( $step_report, $step_number, $total_steps );
				break;
			}

			$step_report['success'] = true;
			if ( $include_step_payloads || $is_sink ) {
				$step_report['output'] = $result;
			}
			$report['steps'][] = $step_report;
			self::store_step_output( $step_id, $result, $remaining_consumers, $sink_set, $outputs_by_step );

			do_action( 'baton_after_step', $workflow_id, (int) $index, $resolved['input'], $result, $step );

			self::release_upstream_outputs( $deps_by_step[ $step_id ], $remaining_consumers, $sink_set, $outputs_by_step );
			unset( $previous_output, $resolved, $result );
		}

		return $report;
	}

	/**
	 * Execute a Loop Container node (`type === 'loop'`) across its resolved
	 * input array, running its inner sub-DAG once per element and collecting a
	 * standard output object (`{ results, input_count, iteration_count, results_count }`).
	 *
	 * @param array<string, mixed> $container               Loop Container definition.
	 * @param int                  $index                   Outer step index.
	 * @param string               $container_id            Container node ID.
	 * @param int                  $workflow_id             Workflow post ID.
	 * @param array<int, int>      $workflow_stack          Active workflow stack.
	 * @param string               $run_id                  Current run UUID.
	 * @param mixed                $previous_output         Last outer parent output.
	 * @param array<string, mixed> $initial_input           Workflow initial input.
	 * @param array<string, mixed> $outer_outputs_by_step   Live outer step outputs keyed by step ID.
	 * @param array<string, bool>  $outer_ids_map           Valid outer step/container IDs.
	 * @param bool                 $include_step_payloads   Whether to include inputs/outputs/iterations in report.
	 * @param bool                 $is_sink                 Whether this container is a workflow terminal sink.
	 * @param int                  $max_iterations          Maximum iterations allowed for this container.
	 * @param int                  $max_total_executions    Maximum total step executions across root run.
	 * @param int                  $max_reported_iterations Maximum per-iteration detail entries retained in report.
	 * @return array{success: bool, error: string, output: array<string, mixed>, step_report: array<string, mixed>}
	 */
	private static function execute_loop_container(
		array $container,
		int $index,
		string $container_id,
		int $workflow_id,
		array $workflow_stack,
		string $run_id,
		$previous_output,
		array $initial_input,
		array $outer_outputs_by_step,
		array $outer_ids_map,
		bool $include_step_payloads,
		bool $is_sink,
		int $max_iterations,
		int $max_total_executions,
		int $max_reported_iterations
	): array {
		$label       = isset( $container['label'] ) && is_string( $container['label'] ) ? $container['label'] : '';
		$loop_cfg    = isset( $container['loop'] ) && is_array( $container['loop'] ) ? $container['loop'] : array();
		$loop_source = isset( $loop_cfg['source'] ) && is_string( $loop_cfg['source'] ) && '' !== $loop_cfg['source']
			? $loop_cfg['source']
			: 'previous';
		$loop_path   = 'static' === $loop_source
			? ''
			: ( isset( $loop_cfg['path'] ) ? Baton_Input_Mapper::sanitize_path( (string) $loop_cfg['path'] ) : '$' );
		if ( 'static' !== $loop_source && '' === $loop_path ) {
			$loop_path = '$';
		}

		$step_report = array(
			'index'    => $index,
			'step_id'  => $container_id,
			'type'     => Baton_Workflow_CPT::STEP_TYPE_LOOP,
			'ability'  => '',
			'label'    => $label,
			'success'  => false,
			'warnings' => array(),
		);

		// Resolve the iterable array from static, initial, previous, or an outer upstream step.
		$resolved_array = null;
		if ( 'static' === $loop_source ) {
			$resolved_array = isset( $loop_cfg['static'] ) ? $loop_cfg['static'] : array();
		} elseif ( 'initial' === $loop_source ) {
			$resolved_array = Baton_Input_Mapper::get_value_at_path( $initial_input, $loop_path );
		} elseif ( 'previous' === $loop_source ) {
			$resolved_array = null !== $previous_output
				? Baton_Input_Mapper::get_value_at_path( $previous_output, $loop_path )
				: null;
		} elseif ( array_key_exists( $loop_source, $outer_outputs_by_step ) ) {
			$resolved_array = Baton_Input_Mapper::get_value_at_path( $outer_outputs_by_step[ $loop_source ], $loop_path );
		}

		// Empty or null input array -> succeed with 0 iterations + warning.
		if ( null === $resolved_array || ( is_array( $resolved_array ) && array() === $resolved_array ) ) {
			$empty_output              = array(
				'results'         => array(),
				'input_count'     => 0,
				'iteration_count' => 0,
				'results_count'   => 0,
			);
			$step_report['warnings'][] = __( 'Loop input is empty; container skipped.', 'baton' );
			$step_report['success']    = true;
			if ( $include_step_payloads || $is_sink ) {
				$step_report['output'] = $empty_output;
			}
			$step_report['loop'] = array(
				'source'          => $loop_source,
				'path'            => $loop_path,
				'input_count'     => 0,
				'iteration_count' => 0,
				'results_count'   => 0,
			);
			if ( $include_step_payloads ) {
				$step_report['loop']['iterations']           = array();
				$step_report['loop']['iterations_truncated'] = false;
			}

			return array(
				'success'     => true,
				'error'       => '',
				'output'      => $empty_output,
				'step_report' => $step_report,
			);
		}

		if ( ! is_array( $resolved_array ) || ! self::is_sequential_list( $resolved_array ) ) {
			$source_ref = 'static' === $loop_source
				? 'static'
				: ( '$' === $loop_path ? $loop_source : $loop_source . '.' . $loop_path );
			$error      = sprintf(
				/* translators: %s: loop source reference (e.g. initial.orders) */
				__( 'Loop source "%s" did not resolve to a list (array). Pass a JSON array for this field or verify the upstream step returns a list.', 'baton' ),
				$source_ref
			);
			$step_report['error'] = $error;
			$step_report['loop']  = array(
				'source'          => $loop_source,
				'path'            => $loop_path,
				'input_count'     => 0,
				'iteration_count' => 0,
				'results_count'   => 0,
			);

			return array(
				'success'     => false,
				'error'       => $error,
				'output'      => array(),
				'step_report' => $step_report,
			);
		}

		$input_count = count( $resolved_array );
		if ( $input_count > $max_iterations ) {
			$error = sprintf(
				/* translators: 1: maximum allowed iterations, 2: received item count */
				__( 'Loop exceeds the maximum allowed iterations (%1$d; received %2$d items). Reduce the input list size or raise the limit via the baton_max_loop_iterations filter.', 'baton' ),
				$max_iterations,
				$input_count
			);
			$step_report['error'] = $error;
			$step_report['loop']  = array(
				'source'          => $loop_source,
				'path'            => $loop_path,
				'input_count'     => $input_count,
				'iteration_count' => 0,
				'results_count'   => 0,
			);

			return array(
				'success'     => false,
				'error'       => $error,
				'output'      => array(),
				'step_report' => $step_report,
			);
		}

		$inner_steps = isset( $container['steps'] ) && is_array( $container['steps'] ) ? $container['steps'] : array();
		if ( empty( $inner_steps ) ) {
			$empty_body_output         = array(
				'results'         => array(),
				'input_count'     => $input_count,
				'iteration_count' => 0,
				'results_count'   => 0,
			);
			$step_report['warnings'][] = __( 'Loop container has no inner steps; skipped.', 'baton' );
			$step_report['success']    = true;
			if ( $include_step_payloads || $is_sink ) {
				$step_report['output'] = $empty_body_output;
			}
			$step_report['loop'] = array(
				'source'          => $loop_source,
				'path'            => $loop_path,
				'input_count'     => $input_count,
				'iteration_count' => 0,
				'results_count'   => 0,
			);
			if ( $include_step_payloads ) {
				$step_report['loop']['iterations']           = array();
				$step_report['loop']['iterations_truncated'] = false;
			}

			return array(
				'success'     => true,
				'error'       => '',
				'output'      => $empty_body_output,
				'step_report' => $step_report,
			);
		}

		$inner_def = array( 'steps' => $inner_steps );
		if ( array_key_exists( 'edges', $container ) && is_array( $container['edges'] ) ) {
			$inner_def['edges'] = $container['edges'];
		}
		$inner_graph = Baton_Workflow_Graph::analyze( $inner_def, Baton_Workflow_Graph::LOOP_NODE_ID );

		if ( $inner_graph['has_cycle'] ) {
			$error                = __( 'Loop container graph contains a cycle: inner steps cannot depend on themselves directly or indirectly.', 'baton' );
			$step_report['error'] = $error;
			$step_report['loop']  = array(
				'source'          => $loop_source,
				'path'            => $loop_path,
				'input_count'     => $input_count,
				'iteration_count' => 0,
				'results_count'   => 0,
			);

			return array(
				'success'     => false,
				'error'       => $error,
				'output'      => array(),
				'step_report' => $step_report,
			);
		}

		// Pre-resolve inner abilities, schemas, and sanitized mappings once before iterating.
		$allowed_inner_map = $outer_ids_map;
		unset( $allowed_inner_map[ $container_id ] );
		foreach ( $inner_graph['ids_by_index'] as $inner_id ) {
			$allowed_inner_map[ $inner_id ] = true;
		}

		$inner_topo_pos = array();
		foreach ( $inner_graph['order'] as $pos => $ordered_inner_id ) {
			$inner_topo_pos[ $ordered_inner_id ] = $pos;
		}

		$prepared_inner = array();
		foreach ( $inner_graph['order'] as $inner_id ) {
			$inner_idx  = $inner_graph['index_by_id'][ $inner_id ];
			$inner_step = $inner_steps[ $inner_idx ] ?? null;
			if ( ! is_array( $inner_step ) ) {
				continue;
			}

			if ( Baton_Workflow_CPT::is_loop_container( $inner_step ) ) {
				$error                = __( 'Nested Loop Containers are not supported.', 'baton' );
				$step_report['error'] = $error;
				return array(
					'success'     => false,
					'error'       => $error,
					'output'      => array(),
					'step_report' => $step_report,
				);
			}

			$inner_slug    = isset( $inner_step['ability'] ) ? sanitize_text_field( (string) $inner_step['ability'] ) : '';
			$inner_ability = '' !== $inner_slug ? wp_get_ability( $inner_slug ) : null;
			$inner_parents = $inner_graph['parents'][ $inner_id ] ?? array();
			$inner_maps    = Baton_Input_Mapper::sanitize_mappings(
				$inner_step['input_mappings'] ?? array(),
				array(),
				$allowed_inner_map,
				$inner_id,
				true
			);
			$inner_maps    = self::sort_mappings_for_step( $inner_maps, $inner_parents, $inner_topo_pos );

			$prepared_inner[ $inner_id ] = array(
				'index'        => (int) $inner_idx,
				'step'         => $inner_step,
				'ability_slug' => $inner_slug,
				'ability'      => $inner_ability,
				'input_schema' => $inner_ability ? $inner_ability->get_input_schema() : array(),
				'static_input' => $inner_step['input'] ?? array(),
				'use_previous' => ! empty( $inner_step['use_previous_output'] ),
				'parents'      => $inner_parents,
				'mappings'     => $inner_maps,
			);
		}

		$inner_sinks          = ! empty( $inner_graph['output_sources'] )
			? $inner_graph['output_sources']
			: $inner_graph['sinks'];
		$results              = array();
		$iterations_report    = array();
		$iterations_truncated = false;
		$iteration_count      = 0;
		$failed               = false;
		$failure_error        = '';
		$failed_iteration     = 0;
		$failed_step_id       = '';
		$failed_ability       = '';
		$failed_warnings      = array();

		foreach ( $resolved_array as $raw_idx => $item ) {
			$iteration_num = (int) $raw_idx + 1;
			++$iteration_count;

			$loop_context      = array(
				'item'        => $item,
				'iteration'   => $iteration_num,
				'input_count' => $input_count,
			);
			$inner_outputs     = array();
			$iter_step_reports = array();
			$iter_failed       = false;
			$iter_error        = '';
			$iter_fail_step_id = '';
			$iter_fail_ability = '';
			$iter_fail_warns   = array();
			$record_iter       = $include_step_payloads && count( $iterations_report ) < $max_reported_iterations;

			foreach ( $inner_graph['order'] as $inner_id ) {
				if ( ! isset( $prepared_inner[ $inner_id ] ) ) {
					continue;
				}
				$meta       = $prepared_inner[ $inner_id ];
				$inner_slug = $meta['ability_slug'];
				$inner_rep  = array(
					'index'   => $meta['index'],
					'step_id' => $inner_id,
					'ability' => $inner_slug,
					'success' => false,
				);

				if ( '' === $inner_slug ) {
					$inner_rep['error']  = __( 'Step is missing an ability. Assign a registered ability to this step in Tools → Baton and save the workflow.', 'baton' );
					$iter_step_reports[] = $inner_rep;
					$iter_failed         = true;
					$iter_error          = $inner_rep['error'];
					$iter_fail_step_id   = $inner_id;
					$iter_fail_ability   = '';
					break;
				}

				$inner_ability = $meta['ability'];
				if ( ! $inner_ability instanceof WP_Ability ) {
					$inner_rep['error'] = sprintf(
						/* translators: %s: ability slug */
						__( 'Ability "%s" not found. Verify the plugin providing this ability is active and registers it on wp_abilities_api_init.', 'baton' ),
						$inner_slug
					);
					$iter_step_reports[] = $inner_rep;
					$iter_failed         = true;
					$iter_error          = $inner_rep['error'];
					$iter_fail_step_id   = $inner_id;
					$iter_fail_ability   = $inner_slug;
					break;
				}

				if ( self::$active_step_executions >= $max_total_executions ) {
					$inner_rep['error'] = sprintf(
						/* translators: %d: maximum total step executions */
						__( 'Workflow execution limit exceeded (max %d total step executions). Reduce loop sizes or raise the limit via the baton_max_total_step_executions filter.', 'baton' ),
						$max_total_executions
					);
					$iter_step_reports[] = $inner_rep;
					$iter_failed         = true;
					$iter_error          = $inner_rep['error'];
					$iter_fail_step_id   = $inner_id;
					$iter_fail_ability   = $inner_slug;
					break;
				}
				++self::$active_step_executions;

				$inner_parents = $meta['parents'];
				if ( ! empty( $inner_parents ) ) {
					$last_inner_parent = $inner_parents[ count( $inner_parents ) - 1 ];
					$inner_previous    = array_key_exists( $last_inner_parent, $inner_outputs )
						? $inner_outputs[ $last_inner_parent ]
						: null;
				} else {
					// Inner root steps see the current loop item as `previous`.
					$inner_previous = $item;
				}

				$scoped_outputs = $outer_outputs_by_step + $inner_outputs;
				$resolved       = self::resolve_step_input(
					$meta['static_input'],
					$meta['use_previous'],
					$inner_previous,
					$initial_input,
					$meta['mappings'],
					$meta['input_schema'],
					$scoped_outputs,
					$initial_input,
					$unused_unresolved,
					$loop_context,
					false
				);

				$author_static     = is_array( $meta['static_input'] ) ? $meta['static_input'] : array();
				$resolved['input'] = self::inject_step_context(
					$inner_ability,
					$resolved['input'],
					$run_id,
					$workflow_id,
					$inner_id,
					$author_static
				);

				if ( $include_step_payloads ) {
					$inner_rep['input'] = $resolved['input'];
				}
				$inner_rep['warnings'] = $resolved['warnings'];

				do_action( 'baton_before_step', $workflow_id, $meta['index'], $resolved['input'], $meta['step'] );

				$iter_result = self::execute_step(
					$inner_slug,
					$inner_ability,
					$resolved['input'],
					$workflow_stack,
					$meta['input_schema']
				);

				if ( is_wp_error( $iter_result ) ) {
					$inner_rep['error']  = $iter_result->get_error_message();
					$iter_step_reports[] = $inner_rep;
					$iter_failed         = true;
					$iter_error          = $inner_rep['error'];
					$iter_fail_step_id   = $inner_id;
					$iter_fail_ability   = $inner_slug;
					$iter_fail_warns     = $inner_rep['warnings'];
					break;
				}

				$inner_rep['success'] = true;
				if ( $include_step_payloads ) {
					$inner_rep['output'] = $iter_result;
				}
				$iter_step_reports[]        = $inner_rep;
				$inner_outputs[ $inner_id ] = $iter_result;

				do_action( 'baton_after_step', $workflow_id, $meta['index'], $resolved['input'], $iter_result, $meta['step'] );
			}

			if ( $include_step_payloads ) {
				if ( $record_iter || $iter_failed ) {
					$iterations_report[] = array(
						'iteration' => $iteration_num,
						'item'      => $item,
						'success'   => ! $iter_failed,
						'steps'     => $iter_step_reports,
					);
				} else {
					$iterations_truncated = true;
				}
			}

			if ( $iter_failed ) {
				$failed           = true;
				$failure_error    = $iter_error;
				$failed_iteration = $iteration_num;
				$failed_step_id   = $iter_fail_step_id;
				$failed_ability   = $iter_fail_ability;
				$failed_warnings  = $iter_fail_warns;
				break;
			}

			// Collect iteration output from inner sink(s) — mirrors top-level extract_workflow_output().
			if ( 1 === count( $inner_sinks ) ) {
				$results[] = $inner_outputs[ $inner_sinks[0] ] ?? null;
			} elseif ( count( $inner_sinks ) > 1 ) {
				$combined = array();
				foreach ( $inner_sinks as $sink_id ) {
					$combined[ $sink_id ] = $inner_outputs[ $sink_id ] ?? null;
				}
				$results[] = $combined;
			} else {
				$results[] = null;
			}
		}

		$loop_meta = array(
			'source'          => $loop_source,
			'path'            => $loop_path,
			'input_count'     => $input_count,
			'iteration_count' => $iteration_count,
			'results_count'   => count( $results ),
		);
		if ( $failed ) {
			$loop_meta['failed_iteration'] = $failed_iteration;
			$loop_meta['failed_step_id']   = $failed_step_id;
			$loop_meta['failed_ability']   = $failed_ability;
			if ( ! empty( $failed_warnings ) ) {
				$loop_meta['failed_warnings'] = $failed_warnings;
			}
		}
		if ( $include_step_payloads ) {
			$loop_meta['iterations']           = $iterations_report;
			$loop_meta['iterations_truncated'] = $iterations_truncated;
		}
		$step_report['loop'] = $loop_meta;

		if ( $failed ) {
			$step_report['error'] = $failure_error;
			return array(
				'success'     => false,
				'error'       => $failure_error,
				'output'      => array(),
				'step_report' => $step_report,
			);
		}

		$container_output = array(
			'results'         => $results,
			'input_count'     => $input_count,
			'iteration_count' => $iteration_count,
			'results_count'   => count( $results ),
		);

		$step_report['success'] = true;
		if ( $include_step_payloads || $is_sink ) {
			$step_report['output'] = $container_output;
		}

		return array(
			'success'     => true,
			'error'       => '',
			'output'      => $container_output,
			'step_report' => $step_report,
		);
	}

	/**
	 * Retain a step's output in $outputs_by_step only if it is a sink or still
	 * has downstream consumer steps.
	 *
	 * @param string               $step_id             Completed step ID.
	 * @param mixed                $output              Step output.
	 * @param array<string, int>   $remaining_consumers Downstream consumer counts.
	 * @param array<string, bool>  $sink_set            Set of terminal sink step IDs.
	 * @param array<string, mixed> $outputs_by_step     Live step outputs map (by reference).
	 */
	private static function store_step_output(
		string $step_id,
		$output,
		array $remaining_consumers,
		array $sink_set,
		array &$outputs_by_step
	): void {
		if ( isset( $sink_set[ $step_id ] ) || ( $remaining_consumers[ $step_id ] ?? 0 ) > 0 ) {
			$outputs_by_step[ $step_id ] = $output;
		}
	}

	/**
	 * Decrement downstream consumer reference counts for a completed step's
	 * upstream dependencies and free any non-sink outputs whose count hits 0.
	 *
	 * @param array<int, string>   $dep_ids             Upstream step IDs consumed by the completed step.
	 * @param array<string, int>   $remaining_consumers Downstream consumer counts (by reference).
	 * @param array<string, bool>  $sink_set            Set of terminal sink step IDs.
	 * @param array<string, mixed> $outputs_by_step     Live step outputs map (by reference).
	 */
	private static function release_upstream_outputs(
		array $dep_ids,
		array &$remaining_consumers,
		array $sink_set,
		array &$outputs_by_step
	): void {
		foreach ( $dep_ids as $dep_id ) {
			if ( ! isset( $remaining_consumers[ $dep_id ] ) ) {
				continue;
			}
			--$remaining_consumers[ $dep_id ];
			if ( $remaining_consumers[ $dep_id ] <= 0 && ! isset( $sink_set[ $dep_id ] ) ) {
				unset( $outputs_by_step[ $dep_id ] );
			}
		}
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

		$run_id = isset( $report['run_id'] ) && is_string( $report['run_id'] ) ? $report['run_id'] : '';
		if ( '' !== $run_id && isset( self::$run_sinks_by_id[ $run_id ] ) ) {
			$sinks = self::$run_sinks_by_id[ $run_id ];
		} else {
			$graph = Baton_Workflow_Graph::analyze( $definition );
			$sinks = $graph['sinks'];
		}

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
	 * ability's input schema declares the field (`x-baton: context`).
	 *
	 * Runtime initial_input, previous_output, and input_mappings are never
	 * allowed to override context keys; only keys explicitly present in the
	 * workflow author's static step input (`$author_static_input`) are preserved.
	 *
	 * @param WP_Ability|null           $ability             Ability for the step.
	 * @param mixed                     $input               Resolved step input.
	 * @param string                    $run_id              Execution run ID.
	 * @param int                       $workflow_id         Workflow post ID.
	 * @param string                    $step_id             Editor node id.
	 * @param array<string, mixed>|null $author_static_input Author-written static step input (null = legacy preserve-existing behavior).
	 * @return mixed
	 */
	private static function inject_step_context(
		?WP_Ability $ability,
		$input,
		string $run_id,
		int $workflow_id,
		string $step_id,
		?array $author_static_input = null
	) {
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
				! isset( $props[ $key ] ) ||
				! is_array( $props[ $key ] ) ||
				! Baton_Schema_Paths::is_context_property( $props[ $key ] )
			) {
				continue;
			}

			$author_set = null !== $author_static_input
				? array_key_exists( $key, $author_static_input )
				: array_key_exists( $key, $input );

			if ( ! $author_set ) {
				$input[ $key ] = $value;
			}
		}

		return $input;
	}

	/**
	 * Resolve input for a step.
	 *
	 * @param mixed                                                                                                                                $static_input           Static step input.
	 * @param bool                                                                                                                                 $use_previous           Whether to merge previous output.
	 * @param mixed                                                                                                                                $previous_output        Previous step output.
	 * @param array<string, mixed>                                                                                                                 $initial_input          Workflow initial input (for steps wired from input or `initial` mappings).
	 * @param array<int, array<string, string>>                                                                                                    $mappings               Field-level input mappings.
	 * @param array<string, mixed>                                                                                                                 $input_schema           Ability input schema.
	 * @param array<string, mixed>                                                                                                                 $outputs_by_step        Upstream step outputs keyed by step ID.
	 * @param array<string, mixed>|null                                                                                                            $template_initial_input Optional workflow-level initial input for `{{initial.*}}` template tokens.
	 * @param array{mappings: array<int, array<string, string>>, templates: array<int, array{field: string, root: string, raw_path: string}>}|null $unresolved_paths       Optional collector for unresolved/empty-array upstream paths.
	 * @param array<string, mixed>|null                                                                                                            $loop_context           Optional active Loop Container iteration context.
	 * @param bool                                                                                                                                 $merge_initial_input    Whether to auto-merge `$initial_input` when no mappings exist.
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
		?array $template_initial_input = null,
		?array &$unresolved_paths = null,
		?array $loop_context = null,
		bool $merge_initial_input = true
	): array {
		$warnings             = array();
		$has_mappings         = ! empty( $mappings );
		$template_initial     = null !== $template_initial_input ? $template_initial_input : $initial_input;
		$unresolved_templates = null !== $unresolved_paths ? array() : null;
		$unresolved_mappings  = null !== $unresolved_paths ? array() : null;

		// Interpolate Baton template tokens in author-written static step.input
		// values before merging Data Filters or upstream payloads so runtime data
		// from upstream steps is never double-interpolated.
		$interpolated = Baton_Input_Mapper::interpolate_input(
			$static_input,
			$previous_output,
			$template_initial,
			$outputs_by_step,
			0,
			$unresolved_templates,
			$loop_context
		);
		$static_input = $interpolated['input'];
		$warnings     = array_merge( $warnings, $interpolated['warnings'] );

		if ( null !== $unresolved_paths && null !== $unresolved_templates ) {
			$unresolved_paths['templates'] = $unresolved_templates;
		}

		if ( Baton_Input_Mapper::is_scalar_input_schema( $input_schema ) ) {
			$resolved = Baton_Input_Mapper::resolve_scalar_input(
				$static_input,
				$mappings,
				$previous_output,
				$initial_input,
				$outputs_by_step,
				$unresolved_mappings,
				$loop_context
			);

			if ( null !== $unresolved_paths && null !== $unresolved_mappings ) {
				$unresolved_paths['mappings'] = $unresolved_mappings;
			}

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
				$outputs_by_step,
				$unresolved_mappings,
				$loop_context
			);

			if ( null !== $unresolved_paths && null !== $unresolved_mappings ) {
				$unresolved_paths['mappings'] = $unresolved_mappings;
			}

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

		if ( $merge_initial_input && ! $has_mappings && ! empty( $initial_input ) && is_array( $input ) ) {
			$input = array_merge( $initial_input, $input );
		} elseif ( $merge_initial_input && ! $has_mappings && ! empty( $initial_input ) && null === $input ) {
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
	 * @param string                    $ability_slug   Ability name.
	 * @param WP_Ability|null           $ability        Ability instance when already resolved.
	 * @param mixed                     $input          Resolved input.
	 * @param array<int, int>           $workflow_stack Active workflow stack for cycle detection.
	 * @param array<string, mixed>|null $input_schema   Optional pre-fetched ability input schema.
	 * @return mixed|WP_Error
	 */
	private static function execute_step( string $ability_slug, ?WP_Ability $ability, $input, array $workflow_stack, ?array $input_schema = null ) {
		$nested_id = Baton_Workflow_Abilities::parse_workflow_ability_id( $ability_slug );
		if ( null !== $nested_id ) {
			return self::execute_nested_workflow( $nested_id, $ability, $input, $workflow_stack );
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

		return self::execute_ability( $ability, $input, false, $input_schema );
	}

	/**
	 * Run a nested workflow registered as baton/workflow-{id}.
	 *
	 * @param int             $nested_id      Nested workflow post ID.
	 * @param WP_Ability|null $ability        Nested workflow ability instance.
	 * @param mixed           $input          Caller input (workflow initial_input).
	 * @param array<int, int> $workflow_stack Parent workflow stack.
	 * @return mixed|WP_Error
	 */
	private static function execute_nested_workflow( int $nested_id, ?WP_Ability $ability, $input, array $workflow_stack ) {
		$post = get_post( $nested_id );
		if ( ! $post || Baton_Workflow_CPT::POST_TYPE !== $post->post_type || 'publish' !== $post->post_status ) {
			return new WP_Error(
				'baton_workflow_not_found',
				sprintf(
					/* translators: %s: nested workflow ability slug */
					__( 'Nested workflow "%s" not found or not published. Verify the nested workflow exists and is published in Tools → Baton.', 'baton' ),
					Baton_Workflow_Abilities::get_ability_name( $nested_id )
				)
			);
		}

		$sanitized_input = is_array( $input ) ? Baton_Input_Sanitizer::sanitize_input_array( $input ) : array();

		if ( $ability instanceof WP_Ability ) {
			$perm = $ability->check_permissions( empty( $sanitized_input ) ? new stdClass() : $sanitized_input );
			if ( is_wp_error( $perm ) ) {
				return $perm;
			}
			if ( true !== $perm ) {
				return new WP_Error(
					'baton_nested_workflow_forbidden',
					__( 'Insufficient permissions to execute nested workflow.', 'baton' )
				);
			}
		} elseif ( ! current_user_can( 'manage_options' ) ) {
			return new WP_Error(
				'baton_nested_workflow_forbidden',
				__( 'Insufficient permissions to execute nested workflow.', 'baton' )
			);
		}

		if ( ! isset( self::$nested_workflow_cache[ $nested_id ] ) ) {
			$base_definition                           = Baton_Workflow_CPT::get_definition( $nested_id );
			self::$nested_workflow_cache[ $nested_id ] = array(
				'definition' => $base_definition,
				'graph'      => Baton_Workflow_Graph::analyze( $base_definition ),
			);
		}

		$cached     = self::$nested_workflow_cache[ $nested_id ];
		$definition = $cached['definition'];
		if ( ! empty( $sanitized_input ) ) {
			$definition['initial_input'] = $sanitized_input;
		}

		$report = self::run(
			$definition,
			$nested_id,
			$workflow_stack,
			array(
				'include_step_payloads' => false,
				'graph'                 => $cached['graph'],
			)
		);
		if ( ! $report['success'] ) {
			return new WP_Error(
				'baton_nested_workflow_failed',
				sprintf(
					/* translators: 1: nested workflow ability slug, 2: inner failure message */
					__( 'Nested workflow "%1$s" failed: %2$s', 'baton' ),
					Baton_Workflow_Abilities::get_ability_name( $nested_id ),
					(string) ( $report['error'] ?? __( 'Nested workflow failed.', 'baton' ) )
				)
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
	 * Wraps WP_Ability::execute() in try/catch (Throwable) so unexpected
	 * exceptions on WP 6.9–7.0 degrade into a structured step failure rather
	 * than crashing the workflow mid-run.
	 *
	 * @param WP_Ability                $ability       Ability instance.
	 * @param mixed                     $input         Resolved input.
	 * @param bool                      $skip_coercion Whether input was already schema-coerced by the caller.
	 * @param array<string, mixed>|null $input_schema  Optional pre-fetched ability input schema.
	 * @return mixed|WP_Error
	 */
	private static function execute_ability( WP_Ability $ability, $input, bool $skip_coercion = false, ?array $input_schema = null ) {
		if ( null === $input_schema ) {
			$input_schema = $ability->get_input_schema();
		}

		try {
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

			if ( ! $skip_coercion ) {
				$input = self::coerce_input_for_schema( $input, $input_schema );
			}

			return $ability->execute( $input );
		} catch ( Throwable $e ) {
			if ( defined( 'WP_DEBUG_LOG' ) && WP_DEBUG_LOG ) {
				// phpcs:ignore WordPress.PHP.DevelopmentFunctions.error_log_error_log -- server-side diagnostic only when WP_DEBUG_LOG is enabled.
				error_log( sprintf( 'Baton: ability "%s" threw %s: %s', $ability->get_name(), get_class( $e ), $e->getMessage() ) );
			}

			return new WP_Error(
				'baton_ability_exception',
				__( 'Ability execution failed with an unexpected error.', 'baton' )
			);
		}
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

		$non_null_types = Baton_Schema_Paths::extract_non_null_types( $schema );

		if ( array( 'string' ) === $non_null_types ) {
			return Baton_Input_Mapper::stringify_value( $value );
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
	 * Detect runtime-verified loop path mismatches on a step's Data Filter
	 * mappings and static-input template tokens.
	 *
	 * Only reports paths that actually failed to resolve (`null`) against an
	 * upstream step's runtime output and either:
	 * - lacked a leading `*` / numeric index when that upstream step looped
	 *   (`missing_loop_prefix`), or
	 * - carried a stale leading `*` / numeric index when that upstream step did
	 *   not loop and its output is not a sequential list (or stripping the
	 *   leading segment resolves on the output) (`stale_loop_prefix`).
	 *
	 * @param array<int, array{field: string, root: string, raw_path: string}> $tokens          Unresolved/empty-array template tokens from resolve_step_input().
	 * @param array<int, array<string, string>>                                $mappings        Unresolved/empty-array mappings from resolve_step_input().
	 * @param array<int, string>                                               $parent_ids      Direct parent step IDs in topological order.
	 * @param array<string, bool>                                              $looped_step_ids Upstream step IDs that executed as a loop.
	 * @param array<string, mixed>                                             $outputs_by_step Upstream runtime outputs keyed by step ID.
	 * @param array<string, int>                                               $index_by_id     Definition step index keyed by step ID.
	 * @param bool                                                             $is_scalar_input Whether the step ability expects scalar input.
	 * @return array<int, array{kind: string, reason: string, upstream_step_id: string, upstream_step_index: int, path: string, field: string}>
	 */
	private static function detect_loop_path_mismatches(
		array $tokens,
		array $mappings,
		array $parent_ids,
		array $looped_step_ids,
		array $outputs_by_step,
		array $index_by_id,
		bool $is_scalar_input
	): array {
		$mismatches  = array();
		$last_parent = ! empty( $parent_ids ) ? $parent_ids[ count( $parent_ids ) - 1 ] : '';

		foreach ( $mappings as $mapping ) {
			if ( ! is_array( $mapping ) ) {
				continue;
			}
			$path = isset( $mapping['path'] ) ? trim( (string) $mapping['path'] ) : '';
			if ( '' === $path || '$' === $path ) {
				continue;
			}
			$source = isset( $mapping['source'] ) ? (string) $mapping['source'] : 'previous';
			if ( 'initial' === $source ) {
				continue;
			}
			$source_step_id = ( 'previous' === $source || '' === $source ) ? $last_parent : $source;
			if ( '' === $source_step_id || ! array_key_exists( $source_step_id, $outputs_by_step ) ) {
				continue;
			}

			$reason = self::classify_runtime_loop_mismatch(
				$outputs_by_step[ $source_step_id ],
				$path,
				! empty( $looped_step_ids[ $source_step_id ] )
			);
			if ( null === $reason ) {
				continue;
			}

			$mismatches[] = array(
				'kind'                => 'mapping',
				'reason'              => $reason,
				'upstream_step_id'    => $source_step_id,
				'upstream_step_index' => (int) ( $index_by_id[ $source_step_id ] ?? -1 ),
				'path'                => $path,
				'field'               => $is_scalar_input ? '' : trim( (string) ( $mapping['target'] ?? '' ) ),
			);
		}

		foreach ( $tokens as $entry ) {
			$root     = $entry['root'];
			$raw_path = $entry['raw_path'];
			if ( 'initial' === $root ) {
				continue;
			}

			if ( 'previous' === $root ) {
				$source_step_id = $last_parent;
				$dot_path       = $raw_path;
			} elseif ( 'steps' === $root ) {
				$dot_pos = strpos( $raw_path, '.' );
				if ( false === $dot_pos ) {
					continue;
				}
				$source_step_id = substr( $raw_path, 0, $dot_pos );
				$dot_path       = substr( $raw_path, $dot_pos + 1 );
			} else {
				continue;
			}

			if ( '' === $source_step_id || '' === $dot_path || ! array_key_exists( $source_step_id, $outputs_by_step ) ) {
				continue;
			}

			$reason = self::classify_runtime_loop_mismatch(
				$outputs_by_step[ $source_step_id ],
				$dot_path,
				! empty( $looped_step_ids[ $source_step_id ] )
			);
			if ( null === $reason ) {
				continue;
			}

			$mismatches[] = array(
				'kind'                => 'template',
				'reason'              => $reason,
				'upstream_step_id'    => $source_step_id,
				'upstream_step_index' => (int) ( $index_by_id[ $source_step_id ] ?? -1 ),
				'path'                => $dot_path,
				'field'               => $entry['field'],
			);
		}

		return $mismatches;
	}

	/**
	 * Classify whether an unresolved dot path missed due to an upstream step's
	 * loop state at runtime.
	 *
	 * @param mixed  $source_data    Runtime output of the upstream step.
	 * @param string $dot_path       Dot path that was queried.
	 * @param bool   $upstream_loops Whether the upstream step ran in loop mode.
	 * @return string|null 'missing_loop_prefix', 'stale_loop_prefix', or null.
	 */
	private static function classify_runtime_loop_mismatch( $source_data, string $dot_path, bool $upstream_loops ): ?string {
		$segments = array_values(
			array_filter(
				explode( '.', $dot_path ),
				static function ( string $seg ): bool {
					return '' !== $seg;
				}
			)
		);
		if ( empty( $segments ) ) {
			return null;
		}

		$first           = $segments[0];
		$is_array_prefix = ( '*' === $first || 1 === preg_match( '/^\d+$/', $first ) );

		if ( $upstream_loops ) {
			// Loop Container output is `{ results: [...], input_count, iteration_count, results_count }`.
			$valid_meta_keys = array( 'input_count', 'iteration_count', 'results_count' );
			if ( in_array( $first, $valid_meta_keys, true ) ) {
				return null;
			}
			if ( 'results' === $first ) {
				if ( count( $segments ) === 1 ) {
					return null;
				}
				$second = $segments[1];
				if ( '*' === $second || 1 === preg_match( '/^\d+$/', $second ) ) {
					return null;
				}
				return null === Baton_Input_Mapper::get_value_at_path( $source_data, $dot_path )
					? 'missing_loop_prefix'
					: null;
			}
			return null === Baton_Input_Mapper::get_value_at_path( $source_data, $dot_path )
				? 'missing_loop_prefix'
				: null;
		}

		if ( ! $is_array_prefix ) {
			return null;
		}

		$resolved_value = Baton_Input_Mapper::get_value_at_path( $source_data, $dot_path );

		// When an unlooped step returns an associative object (not a sequential
		// list), a leading `*` collects nothing (`array()`) instead of `null`;
		// treat an empty wildcard result on a non-list object as stale too.
		if ( '*' === $first && is_array( $source_data ) && ! self::is_sequential_list( $source_data ) ) {
			if ( null === $resolved_value || array() === $resolved_value ) {
				return 'stale_loop_prefix';
			}
		}

		if ( null !== $resolved_value ) {
			return null;
		}

		$remainder = implode( '.', array_slice( $segments, 1 ) );
		if ( '' !== $remainder && null !== Baton_Input_Mapper::get_value_at_path( $source_data, $remainder ) ) {
			return 'stale_loop_prefix';
		}

		if ( ! is_array( $source_data ) || ! self::is_sequential_list( $source_data ) ) {
			return 'stale_loop_prefix';
		}

		return null;
	}

	/**
	 * PHP 7.4-compatible sequential list check (0..n-1 keys).
	 *
	 * @param array<mixed> $value Array to check.
	 * @return bool
	 */
	private static function is_sequential_list( array $value ): bool {
		if ( function_exists( 'array_is_list' ) ) {
			return array_is_list( $value );
		}

		$expected = 0;
		foreach ( $value as $key => $_unused ) {
			if ( $key !== $expected ) {
				return false;
			}
			++$expected;
		}
		return true;
	}

	/**
	 * Recursively collect unescaped Baton template tokens from a step's static
	 * input for liveness analysis and loop-mismatch diagnosis.
	 *
	 * @param mixed  $input  Static input value.
	 * @param string $prefix Current field dot path.
	 * @param int    $depth  Current recursion depth.
	 * @return array<int, array{field: string, root: string, raw_path: string}>
	 */
	private static function collect_template_tokens( $input, string $prefix = '', int $depth = 0 ): array {
		$found = array();
		self::collect_template_tokens_into( $input, $prefix, $depth, $found );
		return $found;
	}

	/**
	 * Internal by-reference accumulator for collect_template_tokens() to
	 * guarantee O(N) performance on deeply nested or wide static inputs.
	 *
	 * @param mixed                                                            $input  Static input value.
	 * @param string                                                           $prefix Current field dot path.
	 * @param int                                                              $depth  Current recursion depth.
	 * @param array<int, array{field: string, root: string, raw_path: string}> $found  Collected tokens (by reference).
	 */
	private static function collect_template_tokens_into( $input, string $prefix, int $depth, array &$found ): void {
		if ( $depth >= 10 || null === $input ) {
			return;
		}

		if ( is_string( $input ) ) {
			if ( false === strpos( $input, '{{' ) ) {
				return;
			}
			if ( preg_match_all( Baton_Input_Mapper::TEMPLATE_TOKEN_PATTERN, $input, $matches, PREG_SET_ORDER ) ) {
				foreach ( $matches as $match ) {
					if ( '' !== $match[1] ) {
						continue;
					}
					$found[] = array(
						'field'    => $prefix,
						'root'     => $match[2],
						'raw_path' => $match[3],
					);
				}
			}
			return;
		}

		if ( is_array( $input ) ) {
			foreach ( $input as $key => $item ) {
				$child_prefix = '' !== $prefix ? $prefix . '.' . (string) $key : (string) $key;
				self::collect_template_tokens_into( $item, $child_prefix, $depth + 1, $found );
			}
		}
	}

	/**
	 * Build a contextual top-level workflow failure message from a failed step
	 * report, including step position, ability or Loop Container iteration
	 * context, underlying error, and relevant mapping/template warnings.
	 *
	 * @param array<string, mixed> $step_report   Failed step report entry.
	 * @param int                  $step_position 1-based execution position in the workflow.
	 * @param int                  $total_steps   Total outer steps in the workflow.
	 * @return string
	 */
	private static function format_step_failure_error( array $step_report, int $step_position, int $total_steps ): string {
		$raw_error = trim( (string) ( $step_report['error'] ?? __( 'Step failed.', 'baton' ) ) );
		$is_loop   = Baton_Workflow_CPT::STEP_TYPE_LOOP === ( $step_report['type'] ?? '' );
		$warnings  = array();

		if ( $is_loop ) {
			$loop_meta  = is_array( $step_report['loop'] ?? null ) ? $step_report['loop'] : array();
			$loop_label = trim( (string) ( $step_report['label'] ?? '' ) );
			$loop_name  = '' !== $loop_label
				? sprintf(
					/* translators: %s: loop container label */
					__( 'Loop "%s"', 'baton' ),
					$loop_label
				)
				: __( 'Loop', 'baton' );

			$failed_iter    = isset( $loop_meta['failed_iteration'] ) ? (int) $loop_meta['failed_iteration'] : 0;
			$input_count    = isset( $loop_meta['input_count'] ) ? (int) $loop_meta['input_count'] : 0;
			$failed_ability = isset( $loop_meta['failed_ability'] ) && is_string( $loop_meta['failed_ability'] )
				? trim( $loop_meta['failed_ability'] )
				: '';
			$failed_step_id = isset( $loop_meta['failed_step_id'] ) && is_string( $loop_meta['failed_step_id'] )
				? trim( $loop_meta['failed_step_id'] )
				: '';

			$context_parts = array( $loop_name );
			if ( $failed_iter > 0 ) {
				if ( $input_count > 0 ) {
					$context_parts[] = sprintf(
						/* translators: 1: 1-based failing iteration number, 2: total input items */
						__( 'iteration %1$d of %2$d', 'baton' ),
						$failed_iter,
						$input_count
					);
				} else {
					$context_parts[] = sprintf(
						/* translators: %d: 1-based failing iteration number */
						__( 'iteration %d', 'baton' ),
						$failed_iter
					);
				}
			}
			if ( '' !== $failed_ability ) {
				$context_parts[] = sprintf(
					/* translators: %s: failing inner ability slug */
					__( 'inner step %s', 'baton' ),
					$failed_ability
				);
			} elseif ( '' !== $failed_step_id ) {
				$context_parts[] = sprintf(
					/* translators: %s: failing inner step ID */
					__( 'inner step %s', 'baton' ),
					$failed_step_id
				);
			}

			$message = sprintf(
				/* translators: 1: 1-based step position, 2: total steps, 3: loop context details, 4: error message */
				__( 'Step %1$d of %2$d (%3$s) failed: %4$s', 'baton' ),
				$step_position,
				$total_steps,
				implode( ', ', $context_parts ),
				$raw_error
			);

			if ( isset( $loop_meta['failed_warnings'] ) && is_array( $loop_meta['failed_warnings'] ) ) {
				$warnings = $loop_meta['failed_warnings'];
			}
		} else {
			$ability_slug = trim( (string) ( $step_report['ability'] ?? '' ) );
			if ( '' !== $ability_slug ) {
				$message = sprintf(
					/* translators: 1: 1-based step position, 2: total steps, 3: ability slug, 4: error message */
					__( 'Step %1$d of %2$d (%3$s) failed: %4$s', 'baton' ),
					$step_position,
					$total_steps,
					$ability_slug,
					$raw_error
				);
			} else {
				$message = sprintf(
					/* translators: 1: 1-based step position, 2: total steps, 3: error message */
					__( 'Step %1$d of %2$d failed: %3$s', 'baton' ),
					$step_position,
					$total_steps,
					$raw_error
				);
			}

			if ( isset( $step_report['warnings'] ) && is_array( $step_report['warnings'] ) ) {
				$warnings = $step_report['warnings'];
			}
		}

		$clean_warnings = array();
		foreach ( $warnings as $warning ) {
			if ( ! is_string( $warning ) ) {
				continue;
			}
			$trimmed = trim( $warning );
			if ( '' !== $trimmed && ! in_array( $trimmed, $clean_warnings, true ) ) {
				$clean_warnings[] = $trimmed;
			}
			if ( count( $clean_warnings ) >= 2 ) {
				break;
			}
		}

		if ( ! empty( $clean_warnings ) ) {
			$message .= ' ' . sprintf(
				/* translators: %s: warning details */
				__( 'Input warnings: %s', 'baton' ),
				implode( ' ', $clean_warnings )
			);
		}

		return $message;
	}
}
