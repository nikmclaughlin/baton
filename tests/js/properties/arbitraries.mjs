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

/** Valid sanitized step node ID (never 'input' or prototype-hazard). */
export const cleanStepIdArb = fc
	.stringMatching( /^s-[a-z0-9][-_a-z0-9]{0,12}$/ )
	.filter( ( id ) => id !== 'input' && ! DANGEROUS_IDS.has( id ) );

/** Raw/adversarial step ID strings including collisions, punctuation, hazards. */
export const rawStepIdArb = fc.oneof(
	cleanStepIdArb,
	fc.constantFrom(
		'',
		'input',
		'INPUT',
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
