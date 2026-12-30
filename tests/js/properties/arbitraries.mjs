/**
 * Shared fast-check arbitraries for Baton property-based test suites.
 *
 * Kept separate from `.prop.test.mjs` files so suites can compose DAG/ID
 * generators without re-registering tests, and so future PR #5 (Loop
 * Containers) invariants can reuse the same DAG generators directly.
 */

import * as fc from 'fast-check';

export const DANGEROUS_IDS = new Set( [
	'__proto__',
	'constructor',
	'prototype',
] );

export const RESERVED_NODE_IDS = new Set( [ 'input', 'loop', 'loop_output' ] );

/** Valid sanitized step node ID (never reserved or prototype-hazard). */
export const cleanStepIdArb = fc
	.stringMatching( /^s-[a-z0-9][-_a-z0-9]{0,12}$/ )
	.filter(
		( id ) => ! RESERVED_NODE_IDS.has( id ) && ! DANGEROUS_IDS.has( id )
	);

/** Raw/adversarial step ID strings including collisions, punctuation, hazards. */
export const rawStepIdArb = fc.oneof(
	cleanStepIdArb,
	fc.constantFrom(
		'',
		'input',
		'INPUT',
		'loop',
		'LOOP',
		'loop_output',
		'__proto__',
		'constructor',
		'prototype',
		'toString',
		'valueOf',
		'step-0',
		'step-1',
		'My Step!@# 123',
		'a'.repeat( 60 )
	),
	fc.string( { maxLength: 55 } )
);

/** Arbitrary unique step node ID list. */
export const stepNodeIdsArb = ( minLength = 0, maxLength = 10 ) =>
	fc.uniqueArray( cleanStepIdArb, { minLength, maxLength } );

/**
 * Generate a guaranteed-acyclic DAG `{ stepNodeIds, edges }` by choosing a
 * random hidden topological order and only emitting forward edges, then
 * shuffling edge order.
 *
 * @param {Object} [opts]
 * @param {number} [opts.minNodes=1]
 * @param {number} [opts.maxNodes=10]
 */
export function dagArb( { minNodes = 1, maxNodes = 10 } = {} ) {
	return stepNodeIdsArb( minNodes, maxNodes ).chain( ( stepNodeIds ) => {
		const n = stepNodeIds.length;
		if ( n === 0 ) {
			return fc.constant( { stepNodeIds: [], edges: [] } );
		}

		// Random permutation defines an acyclic ordering.
		const permArb = fc
			.array( fc.integer( { min: 0, max: 10000 } ), {
				minLength: n,
				maxLength: n,
			} )
			.map( ( weights ) =>
				stepNodeIds
					.map( ( id, idx ) => ( { id, w: weights[ idx ] } ) )
					.sort( ( a, b ) => a.w - b.w )
					.map( ( item ) => item.id )
			);

		return permArb.chain( ( topoOrder ) => {
			const candidatePairs = [];
			for ( let i = 0; i < n; i++ ) {
				candidatePairs.push( {
					source: 'input',
					target: topoOrder[ i ],
				} );
				for ( let j = i + 1; j < n; j++ ) {
					candidatePairs.push( {
						source: topoOrder[ i ],
						target: topoOrder[ j ],
					} );
				}
			}

			return fc
				.subarray( candidatePairs )
				.chain( ( chosen ) =>
					fc.shuffledSubarray( chosen, {
						minLength: chosen.length,
						maxLength: chosen.length,
					} )
				)
				.map( ( shuffled ) => ( {
					stepNodeIds,
					edges: shuffled.map( ( { source, target } ) => ( {
						id: `edge-${ source }-to-${ target }`,
						source,
						target,
					} ) ),
				} ) );
		} );
	} );
}

/**
 * Generate an arbitrary directed graph `{ stepNodeIds, edges }` that MAY
 * contain cycles, duplicate edges, self-loops, or input edges.
 *
 * @param {Object} [opts]
 * @param {number} [opts.minNodes=0]
 * @param {number} [opts.maxNodes=8]
 */
export function arbitraryDirectedGraphArb( {
	minNodes = 0,
	maxNodes = 8,
} = {} ) {
	return stepNodeIdsArb( minNodes, maxNodes ).chain( ( stepNodeIds ) => {
		if ( stepNodeIds.length === 0 ) {
			return fc.constant( { stepNodeIds: [], edges: [] } );
		}
		const sourceArb = fc.constantFrom( 'input', ...stepNodeIds );
		const targetArb = fc.constantFrom( ...stepNodeIds );
		const edgeArb = fc.record( {
			source: sourceArb,
			target: targetArb,
		} );
		return fc
			.array( edgeArb, { maxLength: stepNodeIds.length * 3 } )
			.map( ( edges ) => ( { stepNodeIds, edges } ) );
	} );
}

/**
 * Generate a guaranteed-acyclic Loop Container inner DAG `{ stepNodeIds, edges }`
 * with entry `'loop'`, optional explicit edges to `'loop_output'`, and step IDs
 * strictly disjoint from `reservedIds`.
 *
 * @param {Object}   [opts]
 * @param {number}   [opts.minNodes=0]
 * @param {number}   [opts.maxNodes=6]
 * @param {string[]} [opts.reservedIds=[]]
 */
export function innerDagArb( {
	minNodes = 0,
	maxNodes = 6,
	reservedIds = [],
} = {} ) {
	const reservedSet = new Set( [
		...RESERVED_NODE_IDS,
		...DANGEROUS_IDS,
		...( Array.isArray( reservedIds ) ? reservedIds : [] ),
	] );
	const disjointIdArb = fc
		.stringMatching( /^i-[a-z0-9][-_a-z0-9]{0,10}$/ )
		.filter( ( id ) => ! reservedSet.has( id ) );

	return fc
		.uniqueArray( disjointIdArb, {
			minLength: minNodes,
			maxLength: maxNodes,
		} )
		.chain( ( stepNodeIds ) => {
			const n = stepNodeIds.length;
			if ( n === 0 ) {
				return fc.constant( { stepNodeIds: [], edges: [] } );
			}

			const permArb = fc
				.array( fc.integer( { min: 0, max: 10000 } ), {
					minLength: n,
					maxLength: n,
				} )
				.map( ( weights ) =>
					stepNodeIds
						.map( ( id, idx ) => ( { id, w: weights[ idx ] } ) )
						.sort( ( a, b ) => a.w - b.w )
						.map( ( item ) => item.id )
				);

			return permArb.chain( ( topoOrder ) => {
				const candidatePairs = [];
				for ( let i = 0; i < n; i++ ) {
					candidatePairs.push( {
						source: 'loop',
						target: topoOrder[ i ],
					} );
					candidatePairs.push( {
						source: topoOrder[ i ],
						target: 'loop_output',
					} );
					for ( let j = i + 1; j < n; j++ ) {
						candidatePairs.push( {
							source: topoOrder[ i ],
							target: topoOrder[ j ],
						} );
					}
				}

				return fc
					.subarray( candidatePairs )
					.chain( ( chosen ) =>
						fc.shuffledSubarray( chosen, {
							minLength: chosen.length,
							maxLength: chosen.length,
						} )
					)
					.map( ( shuffled ) => ( {
						stepNodeIds,
						edges: shuffled.map( ( { source, target } ) => ( {
							id: `edge-${ source }-to-${ target }`,
							source,
							target,
						} ) ),
					} ) );
			} );
		} );
}

/**
 * Generate a Loop Container step definition with a valid inner DAG, source config
 * (initial / upstream / static), and optional explicit inner edges.
 *
 * @param {Object}   [opts]
 * @param {string}   [opts.id='loop-0']
 * @param {string[]} [opts.availableSources=['initial','previous']]
 * @param {number}   [opts.minInner=0]
 * @param {number}   [opts.maxInner=4]
 * @param {string[]} [opts.reservedIds=[]]
 */
export function loopContainerArb( {
	id = 'loop-0',
	availableSources = [ 'initial', 'previous' ],
	minInner = 0,
	maxInner = 4,
	reservedIds = [],
} = {} ) {
	const sourceChoices =
		Array.isArray( availableSources ) && availableSources.length > 0
			? availableSources
			: [ 'initial', 'previous' ];

	const loopConfigArb = fc.oneof(
		fc.record( {
			source: fc.constantFrom( ...sourceChoices ),
			path: fc.constantFrom( '$', 'items', 'orders', 'data.rows' ),
		} ),
		fc.record( {
			source: fc.constant( 'static' ),
			path: fc.constant( '' ),
			static: fc.array(
				fc.oneof(
					fc.string( { maxLength: 12 } ),
					fc.integer( { min: 0, max: 100 } )
				),
				{ maxLength: 4 }
			),
		} )
	);

	return fc
		.tuple(
			fc.string( { maxLength: 20 } ),
			loopConfigArb,
			innerDagArb( {
				minNodes: minInner,
				maxNodes: maxInner,
				reservedIds: [ id, ...reservedIds ],
			} ),
			fc.boolean()
		)
		.map( ( [ label, loop, innerDag, explicitInnerEdges ] ) => {
			const innerSteps = innerDag.stepNodeIds.map( ( innerId, idx ) => {
				const incoming = innerDag.edges.filter(
					( e ) => e.target === innerId
				);
				const inputMappings = incoming.map( ( e, mIdx ) => ( {
					source: e.source === 'loop' ? 'loop' : e.source,
					path: e.source === 'loop' ? 'item' : `out_${ mIdx }`,
					target: `arg_${ mIdx }`,
				} ) );
				return {
					id: innerId,
					ability:
						idx % 2 === 0
							? 'baton/log'
							: 'core/content-query',
					input: { tag: `inner-${ idx }` },
					use_previous_output: false,
					input_mappings: inputMappings,
				};
			} );

			const container = {
				id,
				type: 'loop',
				label,
				loop,
				steps: innerSteps,
			};
			if ( explicitInnerEdges ) {
				container.edges = innerDag.edges.map(
					( { source, target } ) => ( { source, target } )
				);
			}
			return container;
		} );
}
