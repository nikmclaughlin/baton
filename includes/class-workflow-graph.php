<?php
/**
 * Structural DAG graph helpers for Baton workflows.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Resolves step IDs, sanitizes persisted edges, performs deterministic
 * topological sorting (Kahn's algorithm), detects cycles, and identifies
 * root/disconnected/sink nodes for structural DAG workflows.
 */
final class Baton_Workflow_Graph {

	/**
	 * Reserved node ID representing workflow-level initial input.
	 */
	public const INPUT_NODE_ID = 'input';

	/**
	 * Reserved node ID representing a Loop Container's per-iteration entry node.
	 */
	public const LOOP_NODE_ID = 'loop';

	/**
	 * Reserved node ID representing a Loop Container's explicit iteration output port.
	 *
	 * When one or more inner steps wire into `'loop_output'`, only those steps
	 * contribute to the container's `results` array; otherwise all terminal inner
	 * sinks contribute automatically.
	 */
	public const LOOP_OUTPUT_NODE_ID = 'loop_output';

	/**
	 * Maximum length of a sanitized step/node ID.
	 */
	public const MAX_ID_LENGTH = 40;

	/**
	 * Sanitize a single node or step ID (matching layout/definition conventions).
	 *
	 * @param mixed $raw Raw node ID.
	 * @return string Sanitized ID, or empty string when invalid.
	 */
	public static function sanitize_node_id( $raw ): string {
		if ( ! is_string( $raw ) ) {
			return '';
		}

		return substr( sanitize_key( $raw ), 0, self::MAX_ID_LENGTH );
	}

	/**
	 * Resolve unique, deterministic node IDs for every valid step array in a
	 * workflow definition.
	 *
	 * Mirrors JS `resolveStepNodeIds()` and layout persistence: uses the
	 * sanitized `step['id']` when present, unique, and not `'input'` or
	 * `'loop'`; otherwise falls back to `'step-' . $index`.
	 *
	 * @param array<int, mixed>  $steps        Workflow steps array.
	 * @param array<int, string> $reserved_ids Additional reserved IDs (e.g. outer step IDs when resolving inner loop steps).
	 * @return array{ids_by_index: array<int, string>, index_by_id: array<string, int>}
	 */
	public static function resolve_step_ids( array $steps, array $reserved_ids = array() ): array {
		$ids_by_index = array();
		$index_by_id  = array();
		$used         = array(
			self::INPUT_NODE_ID       => true,
			self::LOOP_NODE_ID        => true,
			self::LOOP_OUTPUT_NODE_ID => true,
		);
		foreach ( $reserved_ids as $reserved_id ) {
			if ( is_string( $reserved_id ) && '' !== $reserved_id ) {
				$used[ $reserved_id ] = true;
			}
		}

		foreach ( $steps as $index => $step ) {
			if ( ! is_array( $step ) ) {
				continue;
			}

			$int_index = (int) $index;
			$stable    = isset( $step['id'] ) ? self::sanitize_node_id( $step['id'] ) : '';

			if ( '' !== $stable && ! isset( $used[ $stable ] ) ) {
				$id = $stable;
			} else {
				$id     = 'step-' . $int_index;
				$suffix = 1;
				while ( isset( $used[ $id ] ) ) {
					$id = 'step-' . $int_index . '-' . $suffix;
					++$suffix;
				}
			}

			$used[ $id ]                = true;
			$ids_by_index[ $int_index ] = $id;
			$index_by_id[ $id ]         = $int_index;
		}

		return array(
			'ids_by_index' => $ids_by_index,
			'index_by_id'  => $index_by_id,
		);
	}

	/**
	 * Build the inferred legacy linear edge chain (`<entry> -> step_0 -> step_1 -> ...`).
	 *
	 * @param array<int, string> $step_ids      Ordered step node IDs.
	 * @param string             $entry_node_id Entry node ID (`'input'` for workflows, `'loop'` for loop containers).
	 * @return array<int, array{source: string, target: string}>
	 */
	public static function default_linear_edges( array $step_ids, string $entry_node_id = self::INPUT_NODE_ID ): array {
		$edges = array();
		$prev  = $entry_node_id;

		foreach ( $step_ids as $step_id ) {
			$edges[] = array(
				'source' => $prev,
				'target' => $step_id,
			);
			$prev    = $step_id;
		}

		return $edges;
	}

	/**
	 * Sanitize a raw edges array against the valid step IDs.
	 *
	 * Drops malformed entries, self-loops, edges targeting the entry node,
	 * edges referencing unknown step IDs, and duplicate `(source, target)` pairs.
	 *
	 * @param mixed              $raw_edges      Raw edges payload.
	 * @param array<int, string> $valid_step_ids Valid step node IDs.
	 * @param string             $entry_node_id  Entry node ID (`'input'` for workflows, `'loop'` for loop containers).
	 * @return array<int, array{source: string, target: string}>
	 */
	public static function sanitize_edges( $raw_edges, array $valid_step_ids, string $entry_node_id = self::INPUT_NODE_ID ): array {
		if ( ! is_array( $raw_edges ) || empty( $raw_edges ) ) {
			return array();
		}

		$valid_targets                   = array_fill_keys( $valid_step_ids, true );
		$valid_sources                   = $valid_targets;
		$valid_sources[ $entry_node_id ] = true;
		if ( self::LOOP_NODE_ID === $entry_node_id ) {
			$valid_targets[ self::LOOP_OUTPUT_NODE_ID ] = true;
		}

		$clean = array();
		$seen  = array();

		foreach ( $raw_edges as $edge ) {
			if ( ! is_array( $edge ) ) {
				continue;
			}

			$raw_source = $edge['source'] ?? null;
			if ( is_string( $raw_source ) && isset( $valid_sources[ $raw_source ] ) ) {
				$source = $raw_source;
			} else {
				$source = self::sanitize_node_id( $raw_source );
				if ( '' === $source || ! isset( $valid_sources[ $source ] ) ) {
					continue;
				}
			}

			$raw_target = $edge['target'] ?? null;
			if ( is_string( $raw_target ) && isset( $valid_targets[ $raw_target ] ) ) {
				$target = $raw_target;
			} else {
				$target = self::sanitize_node_id( $raw_target );
				if ( '' === $target || ! isset( $valid_targets[ $target ] ) ) {
					continue;
				}
			}

			if ( $source === $target ) {
				continue;
			}

			$pair_key = $source . '->' . $target;
			if ( isset( $seen[ $pair_key ] ) ) {
				continue;
			}

			$seen[ $pair_key ] = true;
			$clean[]           = array(
				'source' => $source,
				'target' => $target,
			);
		}

		return $clean;
	}

	/**
	 * Analyze a workflow definition as a structural DAG.
	 *
	 * Computes topological execution order via Kahn's algorithm with
	 * definition-index tie-breaking, detects cycles, and classifies root,
	 * disconnected, and terminal (sink) steps.
	 *
	 * @param array<string, mixed> $definition    Workflow (or loop container) definition.
	 * @param string               $entry_node_id Entry node ID (`'input'` for workflows, `'loop'` for loop containers).
	 * @return array{
	 *     ids_by_index: array<int, string>,
	 *     index_by_id: array<string, int>,
	 *     edges: array<int, array{source: string, target: string}>,
	 *     has_cycle: bool,
	 *     order: array<int, string>,
	 *     parents: array<string, array<int, string>>,
	 *     children: array<string, array<int, string>>,
	 *     has_input_edge: array<string, bool>,
	 *     roots: array<int, string>,
	 *     disconnected: array<int, string>,
	 *     sinks: array<int, string>,
	 *     output_sources: array<int, string>
	 * }
	 */
	public static function analyze( array $definition, string $entry_node_id = self::INPUT_NODE_ID ): array {
		$steps        = is_array( $definition['steps'] ?? null ) ? $definition['steps'] : array();
		$resolved     = self::resolve_step_ids( $steps );
		$ids_by_index = $resolved['ids_by_index'];
		$index_by_id  = $resolved['index_by_id'];
		$step_ids     = array_values( $ids_by_index );

		$edges = ( array_key_exists( 'edges', $definition ) && is_array( $definition['edges'] ) )
			? self::sanitize_edges( $definition['edges'], $step_ids, $entry_node_id )
			: self::default_linear_edges( $step_ids, $entry_node_id );

		$parents           = array();
		$children          = array();
		$in_degree         = array();
		$has_input_edge    = array();
		$output_source_set = array();

		foreach ( $step_ids as $step_id ) {
			$parents[ $step_id ]        = array();
			$children[ $step_id ]       = array();
			$in_degree[ $step_id ]      = 0;
			$has_input_edge[ $step_id ] = false;
		}

		foreach ( $edges as $edge ) {
			$source = $edge['source'];
			$target = $edge['target'];

			if ( $entry_node_id === $source ) {
				if ( isset( $has_input_edge[ $target ] ) ) {
					$has_input_edge[ $target ] = true;
				}
				continue;
			}

			if ( self::LOOP_NODE_ID === $entry_node_id && self::LOOP_OUTPUT_NODE_ID === $target ) {
				$output_source_set[ $source ] = true;
				continue;
			}

			$children[ $source ][] = $target;
			$parents[ $target ][]  = $source;
			++$in_degree[ $target ];
		}

		// Wave-ordered (breadth-first) Kahn's algorithm with smallest
		// definition index as deterministic tie-breaker within each wave,
		// so sibling branches at depth k execute together before depth k+1
		// (matching canvas layers and Stack View order).
		$wave = array();
		foreach ( $step_ids as $step_id ) {
			if ( 0 === $in_degree[ $step_id ] ) {
				$wave[] = $index_by_id[ $step_id ];
			}
		}

		$order = array();
		while ( ! empty( $wave ) ) {
			sort( $wave, SORT_NUMERIC );
			$next_wave = array();

			foreach ( $wave as $next_index ) {
				$current_id = $ids_by_index[ $next_index ];
				$order[]    = $current_id;

				foreach ( $children[ $current_id ] as $child_id ) {
					--$in_degree[ $child_id ];
					if ( 0 === $in_degree[ $child_id ] ) {
						$next_wave[] = $index_by_id[ $child_id ];
					}
				}
			}

			$wave = $next_wave;
		}

		$has_cycle = count( $order ) !== count( $step_ids );

		// Order each step's parents deterministically by topological order
		// (falling back to definition index if a cycle prevented full ordering).
		$topo_pos = array();
		foreach ( $order as $pos => $step_id ) {
			$topo_pos[ $step_id ] = $pos;
		}

		foreach ( $parents as $step_id => $parent_list ) {
			if ( count( $parent_list ) > 1 ) {
				usort(
					$parent_list,
					static function ( string $a, string $b ) use ( $topo_pos, $index_by_id ): int {
						$rank_a = $topo_pos[ $a ] ?? ( 1000000 + ( $index_by_id[ $a ] ?? 0 ) );
						$rank_b = $topo_pos[ $b ] ?? ( 1000000 + ( $index_by_id[ $b ] ?? 0 ) );
						return $rank_a <=> $rank_b;
					}
				);
				$parents[ $step_id ] = $parent_list;
			}
		}

		$roots          = array();
		$disconnected   = array();
		$sinks          = array();
		$output_sources = array();
		$scan_order     = $has_cycle ? $step_ids : $order;

		foreach ( $scan_order as $step_id ) {
			if ( empty( $parents[ $step_id ] ) ) {
				$roots[] = $step_id;
				if ( ! $has_input_edge[ $step_id ] ) {
					$disconnected[] = $step_id;
				}
			}

			if ( empty( $children[ $step_id ] ) ) {
				$sinks[] = $step_id;
			}

			if ( isset( $output_source_set[ $step_id ] ) ) {
				$output_sources[] = $step_id;
			}
		}

		return array(
			'ids_by_index'   => $ids_by_index,
			'index_by_id'    => $index_by_id,
			'edges'          => $edges,
			'has_cycle'      => $has_cycle,
			'order'          => $has_cycle ? array() : $order,
			'parents'        => $parents,
			'children'       => $children,
			'has_input_edge' => $has_input_edge,
			'roots'          => $roots,
			'disconnected'   => $disconnected,
			'sinks'          => $sinks,
			'output_sources' => $output_sources,
		);
	}

	/**
	 * Build non-blocking structural warnings for a workflow definition on save.
	 *
	 * Warns when a workflow has multiple root nodes or disconnected nodes
	 * (nodes with no incoming wire from Workflow Input or another step),
	 * explaining that all root/disconnected steps execute at the start of the
	 * workflow.
	 *
	 * @param array<string, mixed> $definition Workflow definition.
	 * @return array<int, string>
	 */
	public static function get_save_warnings( array $definition ): array {
		$analysis = self::analyze( $definition );
		$warnings = array();

		if ( $analysis['has_cycle'] ) {
			$warnings[] = __(
				'This workflow contains a cycle and cannot run until the cycle is removed.',
				'baton'
			);
			return $warnings;
		}

		// Also check Loop Container inner sub-DAGs for cycles.
		$steps = is_array( $definition['steps'] ?? null ) ? $definition['steps'] : array();
		foreach ( $steps as $step ) {
			if ( ! is_array( $step ) || 'loop' !== ( $step['type'] ?? '' ) ) {
				continue;
			}
			$inner_analysis = self::analyze(
				array(
					'steps' => is_array( $step['steps'] ?? null ) ? $step['steps'] : array(),
					'edges' => array_key_exists( 'edges', $step ) && is_array( $step['edges'] ) ? $step['edges'] : null,
				),
				self::LOOP_NODE_ID
			);
			if ( $inner_analysis['has_cycle'] ) {
				$warnings[] = __(
					'A Loop Container in this workflow contains a cycle and cannot run until the cycle is removed.',
					'baton'
				);
				return $warnings;
			}
		}

		$root_count         = count( $analysis['roots'] );
		$disconnected_count = count( $analysis['disconnected'] );

		if ( $root_count > 1 && $disconnected_count > 0 ) {
			$warnings[] = sprintf(
				/* translators: 1: total root step count, 2: disconnected step count */
				__(
					'This workflow has %1$d root steps (including %2$d disconnected). All root and disconnected steps will execute at the start of the workflow.',
					'baton'
				),
				$root_count,
				$disconnected_count
			);
		} elseif ( $root_count > 1 ) {
			$warnings[] = sprintf(
				/* translators: %d: root step count */
				__(
					'This workflow has %d root steps. All root steps will execute at the start of the workflow.',
					'baton'
				),
				$root_count
			);
		} elseif ( $disconnected_count > 0 ) {
			$warnings[] = __(
				'This workflow has a disconnected step with no incoming wire. Disconnected steps still execute at the start of the workflow.',
				'baton'
			);
		}

		return $warnings;
	}
}
