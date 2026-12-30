import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';

import {
	STEP_ID_MAX,
	buildGraphIndex,
	defaultLinearEdges,
	findMappingTargetCollisions,
	findStepLocation,
	getCycleBlockingNodeIds,
	isNonLinearGraph,
	mappingsForEdge,
	normalizeEdges,
	pruneOrphanedMappings,
	replaceMappingsForEdge,
	resolveLayout,
	resolveStepNodeIds,
	runStepForNode,
	sanitizeStepId,
	topologicalSortSteps,
	wouldCreateCycle,
} from '../../../src/editor/graph.js';
import {
	definitionFromSteps,
	normalizeStepsWithIds,
	safeJsonParse,
} from '../../../src/editor/utils.js';
import { pushDownBelowLoopContainers } from '../../../src/editor/canvas-engine.js';
import {
	DANGEROUS_IDS,
	RESERVED_NODE_IDS,
	arbitraryDirectedGraphArb,
	cleanStepIdArb,
	dagArb,
	innerDagArb,
	loopContainerArb,
	rawStepIdArb,
	stepNodeIdsArb,
} from './arbitraries.mjs';
import { fcOptions } from './config.mjs';

// ---------------------------------------------------------------------------
// Independent Reference Oracles
// ---------------------------------------------------------------------------

/** Independent BFS reachability oracle from `start` to `goal` over step edges. */
function oracleCanReach( edges, start, goal ) {
	if ( start === goal ) {
		return true;
	}
	const adj = new Map();
	for ( const edge of edges ) {
		if ( ! edge?.source || ! edge?.target || edge.source === 'input' ) {
			continue;
		}
		if ( ! adj.has( edge.source ) ) {
			adj.set( edge.source, [] );
		}
		adj.get( edge.source ).push( edge.target );
	}
	const visited = new Set( [ start ] );
	const queue = [ start ];
	while ( queue.length > 0 ) {
		const cur = queue.shift();
		for ( const next of adj.get( cur ) || [] ) {
			if ( next === goal ) {
				return true;
			}
			if ( ! visited.has( next ) ) {
				visited.add( next );
				queue.push( next );
			}
		}
	}
	return false;
}

/** Independent 3-color DFS cycle oracle on non-self-loop step-to-step edges. */
function oracleHasCycle( stepNodeIds, edges ) {
	const valid = new Set( stepNodeIds );
	const adj = new Map( stepNodeIds.map( ( id ) => [ id, new Set() ] ) );
	for ( const edge of edges ) {
		if (
			! edge?.source ||
			! edge?.target ||
			edge.source === 'input' ||
			edge.source === edge.target ||
			! valid.has( edge.source ) ||
			! valid.has( edge.target )
		) {
			continue;
		}
		adj.get( edge.source ).add( edge.target );
	}

	// 0 = unvisited, 1 = visiting, 2 = done
	const color = new Map( stepNodeIds.map( ( id ) => [ id, 0 ] ) );
	const dfs = ( u ) => {
		color.set( u, 1 );
		for ( const v of adj.get( u ) ) {
			const c = color.get( v );
			if ( c === 1 ) {
				return true;
			}
			if ( c === 0 && dfs( v ) ) {
				return true;
			}
		}
		color.set( u, 2 );
		return false;
	};

	for ( const id of stepNodeIds ) {
		if ( color.get( id ) === 0 && dfs( id ) ) {
			return true;
		}
	}
	return false;
}

// ---------------------------------------------------------------------------
// Stateful Graph Editor Model (fc.commands / fc.modelRun)
// ---------------------------------------------------------------------------

function makeStep( id, ability = 'test/ability' ) {
	return {
		id,
		ability,
		input: {},
		use_previous_output: false,
		input_mappings: [],
	};
}

function assertGraphStateInvariants( state ) {
	const ids = resolveStepNodeIds( state.steps );
	const idSet = new Set( ids );

	// 1. Unique, sanitized step IDs.
	assert.equal( ids.length, state.steps.length );
	assert.equal( idSet.size, ids.length );
	assert.equal( idSet.has( 'input' ), false );

	// 2. Normalized edges fixed-point: zero dangling, duplicate, self-loop, or target==='input'.
	const normalized = normalizeEdges( state.edges, ids );
	assert.deepEqual( state.edges, normalized );
	for ( const edge of state.edges ) {
		assert.ok( edge.source === 'input' || idSet.has( edge.source ) );
		assert.ok( idSet.has( edge.target ) );
		assert.notEqual( edge.source, edge.target );
		assert.notEqual( edge.target, 'input' );
	}

	// 3. Zero undetected cycles.
	const topo = topologicalSortSteps( ids, state.edges );
	assert.equal( topo.hasCycle, false );
	assert.equal( topo.order.length, ids.length );
	assert.equal( oracleHasCycle( ids, state.edges ), false );

	// 4. Zero orphaned mappings after graph operations.
	const pruned = pruneOrphanedMappings( state.steps, ids, state.edges );
	assert.equal(
		pruned,
		state.steps,
		'Graph state should have zero orphaned mappings'
	);

	// 5. Layout resolution covers exactly {'input', ...ids} with finite coords.
	const resolvedLayout = resolveLayout( state.steps, state.layout );
	assert.deepEqual(
		Object.keys( resolvedLayout ).sort(),
		[ 'input', ...ids ].sort()
	);
	for ( const pos of Object.values( resolvedLayout ) ) {
		assert.equal( Number.isFinite( pos.x ), true );
		assert.equal( Number.isFinite( pos.y ), true );
	}
}

class AddStepCommand {
	constructor( wireFromIdx, x, y ) {
		this.wireFromIdx = wireFromIdx; // -1 = none, 0 = input, >0 = step index
		this.x = x;
		this.y = y;
	}
	check( model ) {
		return model.steps.length < 12;
	}
	run( model, real ) {
		const id = `s-op${ model.nextSeq++ }`;
		const step = makeStep( id );
		const prevIds = resolveStepNodeIds( real.steps );
		const nextSteps = [ ...real.steps, step ];
		let nextEdges = [ ...real.edges ];

		if ( this.wireFromIdx === 0 ) {
			nextEdges.push( {
				id: `edge-input-to-${ id }`,
				source: 'input',
				target: id,
			} );
		} else if ( this.wireFromIdx > 0 && prevIds.length > 0 ) {
			const src = prevIds[ ( this.wireFromIdx - 1 ) % prevIds.length ];
			nextEdges.push( {
				id: `edge-${ src }-to-${ id }`,
				source: src,
				target: id,
			} );
		}

		const nextIds = resolveStepNodeIds( nextSteps );
		nextEdges = normalizeEdges( nextEdges, nextIds );
		const nextLayout = { ...real.layout, [ id ]: { x: this.x, y: this.y } };

		real.steps = nextSteps;
		real.edges = nextEdges;
		real.layout = nextLayout;
		model.steps = nextSteps;

		assertGraphStateInvariants( real );
	}
	toString() {
		return `AddStep(wireFrom=${ this.wireFromIdx })`;
	}
}

class ConnectEdgeCommand {
	constructor( srcPick, tgtPick ) {
		this.srcPick = srcPick;
		this.tgtPick = tgtPick;
	}
	check( model ) {
		return model.steps.length >= 1;
	}
	run( model, real ) {
		const ids = resolveStepNodeIds( real.steps );
		const sources = [ 'input', ...ids ];
		const source = sources[ this.srcPick % sources.length ];
		const target = ids[ this.tgtPick % ids.length ];

		const createsCycle = wouldCreateCycle( real.edges, source, target );
		if ( source !== 'input' ) {
			const blockedOut = getCycleBlockingNodeIds(
				real.edges,
				source,
				'out'
			);
			const blockedIn = getCycleBlockingNodeIds(
				real.edges,
				target,
				'in'
			);
			assert.equal( blockedOut.has( target ), createsCycle );
			assert.equal( blockedIn.has( source ), createsCycle );
		}

		if ( createsCycle ) {
			// Guard rejected: verify adding it really would be a self-loop or cycle.
			if ( source !== target ) {
				const withCandidate = [ ...real.edges, { source, target } ];
				assert.equal(
					topologicalSortSteps( ids, withCandidate ).hasCycle,
					true
				);
			}
			assertGraphStateInvariants( real );
			return;
		}

		const nextEdges = normalizeEdges(
			[
				...real.edges,
				{
					id: `edge-${ source }-to-${ target }`,
					source,
					target,
				},
			],
			ids
		);
		real.edges = nextEdges;
		assertGraphStateInvariants( real );
	}
	toString() {
		return `ConnectEdge(${ this.srcPick }, ${ this.tgtPick })`;
	}
}

class DisconnectEdgeCommand {
	constructor( edgePick ) {
		this.edgePick = edgePick;
	}
	check() {
		return true;
	}
	run( model, real ) {
		if ( real.edges.length === 0 ) {
			return;
		}
		const idx = this.edgePick % real.edges.length;
		const removed = real.edges[ idx ];
		const ids = resolveStepNodeIds( real.steps );
		const nextEdges = real.edges.filter( ( e ) => e.id !== removed.id );
		const nextSteps = pruneOrphanedMappings( real.steps, ids, nextEdges );

		real.edges = nextEdges;
		real.steps = nextSteps;
		model.steps = nextSteps;

		assertGraphStateInvariants( real );
	}
	toString() {
		return `DisconnectEdge(${ this.edgePick })`;
	}
}

class DeleteStepCommand {
	constructor( stepPick ) {
		this.stepPick = stepPick;
	}
	check( model ) {
		return model.steps.length >= 1;
	}
	run( model, real ) {
		const ids = resolveStepNodeIds( real.steps );
		const idx = this.stepPick % real.steps.length;
		const removedId = ids[ idx ];

		if ( real.steps.length === 1 ) {
			const freshId = `s-op${ model.nextSeq++ }`;
			const fresh = makeStep( freshId );
			real.steps = [ fresh ];
			real.edges = defaultLinearEdges( [ freshId ] );
			real.layout = { input: { x: 40, y: 20 } };
			model.steps = real.steps;
			assertGraphStateInvariants( real );
			return;
		}

		const keptSteps = real.steps.filter( ( _, i ) => i !== idx );
		const keptIds = resolveStepNodeIds( keptSteps );
		const keptEdges = normalizeEdges(
			real.edges.filter(
				( e ) => e.source !== removedId && e.target !== removedId
			),
			keptIds
		);
		const prunedSteps = pruneOrphanedMappings(
			keptSteps,
			keptIds,
			keptEdges
		);

		real.steps = prunedSteps;
		real.edges = keptEdges;
		model.steps = prunedSteps;

		assertGraphStateInvariants( real );
	}
	toString() {
		return `DeleteStep(${ this.stepPick })`;
	}
}

class ReorderStepsCommand {
	constructor( aPick, bPick ) {
		this.aPick = aPick;
		this.bPick = bPick;
	}
	check( model ) {
		return model.steps.length >= 2;
	}
	run( model, real ) {
		const n = real.steps.length;
		const a = this.aPick % n;
		const b = this.bPick % n;
		if ( a === b ) {
			return;
		}
		const wasLinear = ! isNonLinearGraph(
			resolveStepNodeIds( real.steps ),
			real.edges
		);
		const nextSteps = [ ...real.steps ];
		const tmp = nextSteps[ a ];
		nextSteps[ a ] = nextSteps[ b ];
		nextSteps[ b ] = tmp;

		const nextIds = resolveStepNodeIds( nextSteps );
		// Mirror App.js linear reorder vs DAG stable-id reorder.
		const nextEdges = wasLinear
			? defaultLinearEdges( nextIds )
			: normalizeEdges( real.edges, nextIds );
		const pruned = pruneOrphanedMappings( nextSteps, nextIds, nextEdges );

		real.steps = pruned;
		real.edges = nextEdges;
		model.steps = pruned;

		assertGraphStateInvariants( real );
	}
	toString() {
		return `ReorderSteps(${ this.aPick }, ${ this.bPick })`;
	}
}

class PasteSubgraphCommand {
	constructor( startPick, countPick, bridgePick ) {
		this.startPick = startPick;
		this.countPick = countPick;
		this.bridgePick = bridgePick;
	}
	check( model ) {
		return model.steps.length >= 1 && model.steps.length <= 8;
	}
	run( model, real ) {
		const ids = resolveStepNodeIds( real.steps );
		const start = this.startPick % ids.length;
		const count = Math.min(
			( this.countPick % 3 ) + 1,
			ids.length - start,
			12 - ids.length
		);
		if ( count <= 0 ) {
			return;
		}
		const selectedIds = ids.slice( start, start + count );
		const selectedSet = new Set( selectedIds );
		const idMap = new Map();
		const pastedSteps = selectedIds.map( ( oldId ) => {
			const newId = `s-paste${ model.nextSeq++ }`;
			idMap.set( oldId, newId );
			const orig = real.steps[ ids.indexOf( oldId ) ];
			return {
				...orig,
				id: newId,
				input_mappings: [],
			};
		} );

		// Clone internal edges between pasted nodes (preserves acyclicity).
		const internalEdges = real.edges
			.filter(
				( e ) => selectedSet.has( e.source ) && selectedSet.has( e.target )
			)
			.map( ( e ) => {
				const src = idMap.get( e.source );
				const tgt = idMap.get( e.target );
				return {
					id: `edge-${ src }-to-${ tgt }`,
					source: src,
					target: tgt,
				};
			} );

		// Optionally connect an existing node to the first pasted node.
		const bridgeEdges = [];
		const firstPasted = pastedSteps[ 0 ].id;
		if ( this.bridgePick > 0 ) {
			const src = ids[ ( this.bridgePick - 1 ) % ids.length ];
			bridgeEdges.push( {
				id: `edge-${ src }-to-${ firstPasted }`,
				source: src,
				target: firstPasted,
			} );
		}

		const nextSteps = [ ...real.steps, ...pastedSteps ];
		const nextIds = resolveStepNodeIds( nextSteps );
		const nextEdges = normalizeEdges(
			[ ...real.edges, ...internalEdges, ...bridgeEdges ],
			nextIds
		);

		real.steps = nextSteps;
		real.edges = nextEdges;
		model.steps = nextSteps;

		assertGraphStateInvariants( real );
	}
	toString() {
		return `PasteSubgraph(${ this.startPick }, ${ this.countPick }, ${ this.bridgePick })`;
	}
}

class UpdateEdgeMappingsCommand {
	constructor( edgePick, pathName, targetField ) {
		this.edgePick = edgePick;
		this.pathName = pathName;
		this.targetField = targetField;
	}
	check() {
		return true;
	}
	run( model, real ) {
		if ( real.edges.length === 0 ) {
			return;
		}
		const edge = real.edges[ this.edgePick % real.edges.length ];
		const ids = resolveStepNodeIds( real.steps );
		const targetIdx = ids.indexOf( edge.target );
		if ( targetIdx < 0 ) {
			return;
		}
		const incoming = real.edges.filter( ( e ) => e.target === edge.target );
		const step = real.steps[ targetIdx ];
		const nextMappings = replaceMappingsForEdge(
			step.input_mappings,
			[ { path: this.pathName, target: this.targetField } ],
			edge.source,
			targetIdx,
			ids,
			incoming
		);
		const readBack = mappingsForEdge(
			nextMappings,
			edge.source,
			targetIdx,
			ids,
			incoming
		);
		assert.equal( readBack.length, 1 );
		assert.equal( readBack[ 0 ].path, this.pathName );
		assert.equal( readBack[ 0 ].target, this.targetField );

		const nextSteps = real.steps.map( ( s, i ) =>
			i === targetIdx ? { ...s, input_mappings: nextMappings } : s
		);
		real.steps = nextSteps;
		model.steps = nextSteps;

		assertGraphStateInvariants( real );
	}
	toString() {
		return `UpdateEdgeMappings(${ this.edgePick }, ${ this.pathName } -> ${ this.targetField })`;
	}
}

// ---------------------------------------------------------------------------
// Property-Based Invariant Suites
// ---------------------------------------------------------------------------

describe( 'Graph engine property-based invariants (src/editor/graph.js)', () => {
	it( 'sanitizeStepId is total, idempotent, length-capped, and blocks prototype hazards', async () => {
		await fc.assert(
			fc.property(
				fc.oneof( rawStepIdArb, fc.anything() ),
				( raw ) => {
					const clean = sanitizeStepId( raw );
					assert.equal( typeof clean, 'string' );
					assert.ok( clean.length <= STEP_ID_MAX );
					assert.match( clean, /^[-_a-z0-9]*$/ );
					assert.equal( DANGEROUS_IDS.has( clean ), false );
					assert.equal( sanitizeStepId( clean ), clean );
				}
			),
			fcOptions()
		);
	} );

	it( 'resolveStepNodeIds produces unique, sanitized, non-input IDs and is idempotent', async () => {
		await fc.assert(
			fc.property(
				fc.array(
					fc.oneof(
						fc.record( { id: rawStepIdArb } ),
						fc.constant( {} ),
						fc.constant( null )
					),
					{ maxLength: 15 }
				),
				( steps ) => {
					const ids = resolveStepNodeIds( steps );
					assert.equal( ids.length, steps.length );
					assert.equal( new Set( ids ).size, ids.length );
					for ( const id of ids ) {
						assert.ok( id.length > 0 );
						assert.notEqual( id, 'input' );
						assert.equal( DANGEROUS_IDS.has( id ), false );
						assert.equal( sanitizeStepId( id ), id );
					}
					// Idempotent on already-resolved IDs.
					const roundTripped = resolveStepNodeIds(
						ids.map( ( id ) => ( { id } ) )
					);
					assert.deepEqual( roundTripped, ids );
				}
			),
			fcOptions()
		);
	} );

	it( 'normalizeEdges eliminates dangling, duplicate, self-loop, and target=input edges and is idempotent', async () => {
		await fc.assert(
			fc.property(
				stepNodeIdsArb( 0, 10 ),
				fc.oneof(
					fc.constant( undefined ),
					fc.constant( null ),
					fc.constant( [] ),
					fc.array(
						fc.oneof(
							fc.record( {
								source: rawStepIdArb,
								target: rawStepIdArb,
							} ),
							fc.constant( null ),
							fc.constant( {} ),
							fc.string()
						),
						{ maxLength: 25 }
					)
				),
				( ids, rawEdges ) => {
					const normalized = normalizeEdges( rawEdges, ids );
					const validTargets = new Set( ids );
					const validSources = new Set( [ 'input', ...ids ] );

					if ( ! Array.isArray( rawEdges ) ) {
						assert.deepEqual( normalized, defaultLinearEdges( ids ) );
						return;
					}
					if ( rawEdges.length === 0 ) {
						assert.deepEqual( normalized, [] );
						return;
					}

					const seen = new Set();
					for ( const edge of normalized ) {
						assert.ok( validSources.has( edge.source ) );
						assert.ok( validTargets.has( edge.target ) );
						assert.notEqual( edge.source, edge.target );
						assert.notEqual( edge.target, 'input' );
						assert.equal(
							edge.id,
							`edge-${ edge.source }-to-${ edge.target }`
						);
						const pair = `${ edge.source }->${ edge.target }`;
						assert.equal( seen.has( pair ), false );
						seen.add( pair );
					}

					// Strict idempotency.
					assert.deepEqual(
						normalizeEdges( normalized, ids ),
						normalized
					);
				}
			),
			fcOptions()
		);
	} );

	it( 'wouldCreateCycle accurately rejects every cycle-inducing edge and accepts every valid DAG edge', async () => {
		await fc.assert(
			fc.property( dagArb( { minNodes: 1, maxNodes: 10 } ), ( { stepNodeIds, edges } ) => {
				const sources = [ 'input', ...stepNodeIds ];
				for ( const source of sources ) {
					for ( const target of stepNodeIds ) {
						const guarded = wouldCreateCycle( edges, source, target );
						if ( source === target ) {
							assert.equal( guarded, true );
						} else if ( source === 'input' ) {
							assert.equal( guarded, false );
						} else {
							const oracle = oracleCanReach( edges, target, source );
							const topoWithEdge = topologicalSortSteps( stepNodeIds, [
								...edges,
								{ source, target },
							] );
							assert.equal( guarded, oracle );
							assert.equal( guarded, topoWithEdge.hasCycle );
						}
					}
				}
			} ),
			fcOptions()
		);
	} );

	it( 'getCycleBlockingNodeIds matches wouldCreateCycle for every node pair in both directions', async () => {
		await fc.assert(
			fc.property(
				arbitraryDirectedGraphArb( { minNodes: 1, maxNodes: 8 } ),
				( { stepNodeIds, edges } ) => {
					for ( const fromId of stepNodeIds ) {
						const blockedOut = getCycleBlockingNodeIds(
							edges,
							fromId,
							'out'
						);
						const blockedIn = getCycleBlockingNodeIds(
							edges,
							fromId,
							'in'
						);
						for ( const otherId of stepNodeIds ) {
							assert.equal(
								blockedOut.has( otherId ),
								wouldCreateCycle( edges, fromId, otherId ),
								`out: ${ fromId } -> ${ otherId }`
							);
							assert.equal(
								blockedIn.has( otherId ),
								wouldCreateCycle( edges, otherId, fromId ),
								`in: ${ otherId } -> ${ fromId }`
							);
						}
					}
					assert.equal(
						getCycleBlockingNodeIds( edges, 'input', 'out' ).size,
						0
					);
					assert.equal(
						getCycleBlockingNodeIds( edges, 'input', 'in' ).size,
						0
					);
				}
			),
			fcOptions()
		);
	} );

	it( 'topologicalSortSteps is deterministic, edge-order invariant, wave-depth ordered, and respects all dependencies', async () => {
		await fc.assert(
			fc.property(
				dagArb( { minNodes: 0, maxNodes: 12 } ),
				( { stepNodeIds, edges } ) => {
					const info = topologicalSortSteps( stepNodeIds, edges );
					assert.equal( info.hasCycle, false );
					assert.equal( info.order.length, stepNodeIds.length );
					assert.equal(
						new Set( info.order ).size,
						stepNodeIds.length
					);
					assert.deepEqual(
						info.orderedIndices.map( ( i ) => stepNodeIds[ i ] ),
						info.order
					);

					const pos = new Map(
						info.order.map( ( id, idx ) => [ id, idx ] )
					);
					const defIdx = new Map(
						stepNodeIds.map( ( id, idx ) => [ id, idx ] )
					);

					// Every step-to-step edge points forward in topological order.
					for ( const edge of edges ) {
						if ( edge.source !== 'input' ) {
							assert.ok(
								pos.get( edge.source ) < pos.get( edge.target ),
								`Expected ${ edge.source } before ${ edge.target }`
							);
						}
					}

					// Exact wave-ordered Kahn invariant: longest-path depth is
					// monotonically non-decreasing, ties broken by definition index.
					const depth = new Map();
					for ( const id of info.order ) {
						const parents = info.parentsByStep[ id ];
						const d =
							parents.length === 0
								? 0
								: 1 +
									Math.max(
										...parents.map( ( p ) => depth.get( p ) )
									);
						depth.set( id, d );
					}
					for ( let i = 1; i < info.order.length; i++ ) {
						const prev = info.order[ i - 1 ];
						const curr = info.order[ i ];
						const dp = depth.get( prev );
						const dc = depth.get( curr );
						assert.ok(
							dp < dc ||
								( dp === dc &&
									defIdx.get( prev ) < defIdx.get( curr ) ),
							`Wave tie-break violated: ${ prev }(d=${ dp }) before ${ curr }(d=${ dc })`
						);
					}

					// Parents sorted by topological position.
					for ( const id of info.order ) {
						const ps = info.parentsByStep[ id ];
						for ( let i = 1; i < ps.length; i++ ) {
							assert.ok( pos.get( ps[ i - 1 ] ) < pos.get( ps[ i ] ) );
						}
					}

					// Roots, disconnected, sinks classification.
					assert.deepEqual(
						info.roots,
						info.order.filter(
							( id ) => info.parentsByStep[ id ].length === 0
						)
					);
					assert.deepEqual(
						info.disconnected,
						info.roots.filter( ( id ) => ! info.hasInputEdge[ id ] )
					);
					assert.deepEqual(
						info.sinks,
						info.order.filter(
							( id ) => info.childrenByStep[ id ].length === 0
						)
					);

					// Reversing edge array yields identical topological & structural output.
					const reversedInfo = topologicalSortSteps(
						stepNodeIds,
						[ ...edges ].reverse()
					);
					assert.deepEqual( reversedInfo.order, info.order );
					assert.deepEqual(
						reversedInfo.orderedIndices,
						info.orderedIndices
					);
					assert.deepEqual(
						reversedInfo.parentsByStep,
						info.parentsByStep
					);
					assert.deepEqual( reversedInfo.roots, info.roots );
					assert.deepEqual(
						reversedInfo.disconnected,
						info.disconnected
					);
					assert.deepEqual( reversedInfo.sinks, info.sinks );
				}
			),
			fcOptions()
		);
	} );

	it( 'topologicalSortSteps cycle detection matches independent 3-color DFS oracle on arbitrary graphs', async () => {
		await fc.assert(
			fc.property(
				arbitraryDirectedGraphArb( { minNodes: 0, maxNodes: 8 } ),
				( { stepNodeIds, edges } ) => {
					const info = topologicalSortSteps( stepNodeIds, edges );
					const expectedCycle = oracleHasCycle( stepNodeIds, edges );
					assert.equal( info.hasCycle, expectedCycle );
					if ( expectedCycle ) {
						assert.deepEqual( info.order, [] );
						assert.deepEqual(
							info.orderedIndices,
							stepNodeIds.map( ( _, idx ) => idx )
						);
					} else {
						assert.equal( info.order.length, stepNodeIds.length );
					}
				}
			),
			fcOptions()
		);
	} );

	it( 'isNonLinearGraph accurately distinguishes exact linear chains from duplicate or altered edges', async () => {
		await fc.assert(
			fc.property(
				arbitraryDirectedGraphArb( { minNodes: 0, maxNodes: 8 } ),
				( { stepNodeIds, edges } ) => {
					const linear = defaultLinearEdges( stepNodeIds );
					const linearPairs = new Set(
						linear.map( ( e ) => `${ e.source }->${ e.target }` )
					);
					const actualPairs = new Set(
						edges
							.filter( ( e ) => e && e.source && e.target )
							.map( ( e ) => `${ e.source }->${ e.target }` )
					);
					const exactlyLinear =
						actualPairs.size === linearPairs.size &&
						[ ...linearPairs ].every( ( p ) => actualPairs.has( p ) );

					assert.equal(
						isNonLinearGraph( stepNodeIds, edges ),
						! exactlyLinear
					);
				}
			),
			fcOptions()
		);
	} );

	it( 'buildGraphIndex matches un-indexed graph helpers identically', async () => {
		await fc.assert(
			fc.property(
				dagArb( { minNodes: 0, maxNodes: 10 } ),
				( { stepNodeIds, edges } ) => {
					const steps = stepNodeIds.map( ( id ) => makeStep( id ) );
					const idx = buildGraphIndex( steps, edges );

					assert.deepEqual(
						idx.stepNodeIds,
						resolveStepNodeIds( steps )
					);
					assert.deepEqual(
						idx.normalizedEdges,
						normalizeEdges( edges, idx.stepNodeIds )
					);
					assert.deepEqual(
						idx.graphInfo,
						topologicalSortSteps(
							idx.stepNodeIds,
							idx.normalizedEdges
						)
					);
					assert.equal( idx.edgeSet.size, idx.normalizedEdges.length );
					for ( const id of idx.stepNodeIds ) {
						const expectedIn = idx.normalizedEdges.filter(
							( e ) => e.target === id
						);
						const expectedOut = idx.normalizedEdges.filter(
							( e ) => e.source === id
						);
						assert.deepEqual(
							idx.incomingByTarget.get( id ),
							expectedIn
						);
						assert.deepEqual(
							idx.outgoingBySource.get( id ),
							expectedOut
						);
					}
				}
			),
			fcOptions()
		);
	} );

	it( 'random sequences of graph editor operations never produce dangling edges, cycles, or orphan mappings', async () => {
		const pathArb = fc.constantFrom( 'id', 'email', 'items.0.id', 'total' );
		const targetArb = fc.constantFrom( 'post_id', 'to', 'title', 'amount' );

		const commandsArb = fc.commands(
			[
				fc
					.tuple(
						fc.integer( { min: -1, max: 12 } ),
						fc.integer( { min: 0, max: 2000 } ),
						fc.integer( { min: 0, max: 2000 } )
					)
					.map( ( [ w, x, y ] ) => new AddStepCommand( w, x, y ) ),
				fc
					.tuple(
						fc.integer( { min: 0, max: 20 } ),
						fc.integer( { min: 0, max: 20 } )
					)
					.map( ( [ s, t ] ) => new ConnectEdgeCommand( s, t ) ),
				fc
					.integer( { min: 0, max: 30 } )
					.map( ( e ) => new DisconnectEdgeCommand( e ) ),
				fc
					.integer( { min: 0, max: 20 } )
					.map( ( s ) => new DeleteStepCommand( s ) ),
				fc
					.tuple(
						fc.integer( { min: 0, max: 20 } ),
						fc.integer( { min: 0, max: 20 } )
					)
					.map( ( [ a, b ] ) => new ReorderStepsCommand( a, b ) ),
				fc
					.tuple(
						fc.integer( { min: 0, max: 20 } ),
						fc.integer( { min: 0, max: 5 } ),
						fc.integer( { min: 0, max: 15 } )
					)
					.map(
						( [ s, c, b ] ) => new PasteSubgraphCommand( s, c, b )
					),
				fc
					.tuple(
						fc.integer( { min: 0, max: 30 } ),
						pathArb,
						targetArb
					)
					.map(
						( [ e, p, t ] ) =>
							new UpdateEdgeMappingsCommand( e, p, t )
					),
			],
			{ maxCommands: 25 }
		);

		await fc.assert(
			fc.property( commandsArb, ( cmds ) => {
				const initialStep = makeStep( 's-init' );
				const model = { steps: [ initialStep ], nextSeq: 1 };
				const real = {
					steps: [ initialStep ],
					edges: defaultLinearEdges( [ 's-init' ] ),
					layout: {
						input: { x: 40, y: 20 },
						's-init': { x: 40, y: 140 },
					},
				};
				fc.modelRun( () => ( { model, real } ), cmds );
			} ),
			fcOptions()
		);
	} );

	it( 'workflow definition and layout serialization round-trips are lossless and idempotent', async () => {
		const simpleValueArb = fc.oneof(
			fc.string( { maxLength: 30 } ),
			fc.integer( { min: -1000, max: 1000 } ),
			fc.boolean(),
			fc.constant( null )
		);
		const safeObjArb = fc.dictionary(
			fc.stringMatching( /^[a-z][a-z0-9_]{0,10}$/ ),
			simpleValueArb,
			{ maxKeys: 5, noNullPrototype: true }
		);
		const abilitySlugArb = fc.constantFrom(
			'',
			'core/content-query',
			'baton/save-output',
			'plugin/send-email'
		);

		await fc.assert(
			fc.property(
				dagArb( { minNodes: 1, maxNodes: 8 } ),
				fc.boolean(),
				safeObjArb,
				fc.array(
					fc.record( {
						ability: abilitySlugArb,
						input: safeObjArb,
						use_previous_output: fc.boolean(),
					} ),
					{ minLength: 8, maxLength: 8 }
				),
				fc.dictionary(
					fc.oneof( cleanStepIdArb, fc.constantFrom( 'input', '__proto__', 'deleted-node' ) ),
					fc.oneof(
						fc.record( {
							x: fc.integer( { min: -2000, max: 2000 } ),
							y: fc.integer( { min: -2000, max: 2000 } ),
						} ),
						fc.constant( { x: Number.NaN, y: 10 } ),
						fc.constant( null )
					),
					{ maxKeys: 10 }
				),
				( { stepNodeIds, edges }, explicitEdges, initialInput, stepConfigs, rawLayout ) => {
					const steps = stepNodeIds.map( ( id, idx ) => {
						const cfg = stepConfigs[ idx ];
						const incoming = edges.filter(
							( e ) => e.target === id
						);
						const mappings = incoming.map( ( e, mIdx ) => ( {
							source: e.source === 'input' ? 'initial' : e.source,
							path: `field_${ mIdx }`,
							target: `target_${ mIdx }`,
						} ) );
						return {
							id,
							ability: cfg.ability,
							input: cfg.input,
							use_previous_output: cfg.use_previous_output,
							input_mappings: mappings,
						};
					} );

					const edgesArg = explicitEdges ? edges : null;
					const def1 = definitionFromSteps(
						steps,
						initialInput,
						edgesArg
					);
					const json1 = JSON.stringify( def1 );
					const parsed1 = safeJsonParse( json1 );

					const reloadedSteps = normalizeStepsWithIds(
						parsed1.steps
					);
					const reloadedIds = resolveStepNodeIds( reloadedSteps );
					const reloadedEdges = normalizeEdges(
						parsed1.edges,
						reloadedIds
					);

					assert.deepEqual( reloadedIds, stepNodeIds );
					assert.deepEqual( parsed1.initial_input, initialInput );

					reloadedSteps.forEach( ( reloaded, idx ) => {
						assert.equal( reloaded.ability, steps[ idx ].ability );
						assert.deepEqual( reloaded.input, steps[ idx ].input );
						assert.equal(
							reloaded.use_previous_output,
							steps[ idx ].use_previous_output
						);
						assert.deepEqual(
							reloaded.input_mappings,
							steps[ idx ].input_mappings
						);
					} );

					if ( explicitEdges ) {
						assert.deepEqual(
							reloadedEdges.map( ( { source, target } ) => ( {
								source,
								target,
							} ) ),
							edges.map( ( { source, target } ) => ( {
								source,
								target,
							} ) )
						);
					} else {
						assert.deepEqual(
							reloadedEdges,
							defaultLinearEdges( stepNodeIds )
						);
					}

					// Second serialization from reloaded state is byte-identical.
					const def2 = definitionFromSteps(
						reloadedSteps,
						parsed1.initial_input,
						explicitEdges ? reloadedEdges : null
					);
					assert.equal( JSON.stringify( def2 ), json1 );

					// Layout resolution preserves valid saved positions and stays prototype-safe.
					const layout1 = resolveLayout( reloadedSteps, rawLayout );
					assert.deepEqual(
						Object.keys( layout1 ).sort(),
						[ 'input', ...reloadedIds ].sort()
					);
					assert.deepEqual(
						resolveLayout( reloadedSteps, layout1 ),
						layout1
					);
				}
			),
			fcOptions()
		);
	} );

	it( 'edge-scoped mapping helpers isolate fan-in siblings, detect collisions accurately, and prune idempotently', async () => {
		const targetArb = fc.constantFrom( 'a', 'b', 'c', 'd' );
		const rowArb = fc.record( {
			path: fc.stringMatching( /^[a-z][a-z0-9_.]{0,10}$/ ),
			target: targetArb,
		} );

		await fc.assert(
			fc.property(
				stepNodeIdsArb( 2, 6 ),
				fc.array( rowArb, { maxLength: 4 } ),
				fc.array( rowArb, { maxLength: 4 } ),
				fc.array( rowArb, { maxLength: 4 } ),
				( ids, rowsA, rowsB, replacementA ) => {
					const targetIdx = ids.length - 1;
					const targetId = ids[ targetIdx ];
					const srcA = 'input';
					const srcB = ids[ 0 ];
					const incoming = [
						{ id: `edge-${ srcA }-to-${ targetId }`, source: srcA, target: targetId },
						{ id: `edge-${ srcB }-to-${ targetId }`, source: srcB, target: targetId },
					];

					let allMappings = [];
					allMappings = replaceMappingsForEdge(
						allMappings,
						rowsA,
						srcA,
						targetIdx,
						ids,
						incoming
					);
					allMappings = replaceMappingsForEdge(
						allMappings,
						rowsB,
						srcB,
						targetIdx,
						ids,
						incoming
					);

					// Replacing srcA leaves srcB rows untouched.
					const beforeB = mappingsForEdge(
						allMappings,
						srcB,
						targetIdx,
						ids,
						incoming
					);
					const updated = replaceMappingsForEdge(
						allMappings,
						replacementA,
						srcA,
						targetIdx,
						ids,
						incoming
					);
					const afterB = mappingsForEdge(
						updated,
						srcB,
						targetIdx,
						ids,
						incoming
					);
					const afterA = mappingsForEdge(
						updated,
						srcA,
						targetIdx,
						ids,
						incoming
					);

					assert.deepEqual( afterB, beforeB );
					assert.equal( afterA.length, replacementA.length );

					// Collision oracle: target collides iff both srcA and srcB map to it.
					const targetsA = new Set( replacementA.map( ( r ) => r.target ) );
					const targetsB = new Set( rowsB.map( ( r ) => r.target ) );
					const expectedCollisions = [ ...targetsA ]
						.filter( ( t ) => targetsB.has( t ) )
						.sort();
					const actualCollisions = findMappingTargetCollisions(
						updated,
						targetIdx,
						ids,
						incoming,
						false
					)
						.map( ( c ) => c.target )
						.sort();
					assert.deepEqual( actualCollisions, expectedCollisions );

					// Pruning after removing srcA drops srcA mappings and is idempotent.
					const steps = ids.map( ( id, i ) =>
						i === targetIdx
							? { ...makeStep( id ), input_mappings: updated }
							: makeStep( id )
					);
					const remainingEdges = [ incoming[ 1 ] ];
					const prunedOnce = pruneOrphanedMappings(
						steps,
						ids,
						remainingEdges
					);
					assert.deepEqual(
						prunedOnce[ targetIdx ].input_mappings,
						beforeB
					);
					const prunedTwice = pruneOrphanedMappings(
						prunedOnce,
						ids,
						remainingEdges
					);
					assert.equal( prunedTwice, prunedOnce );
				}
			),
			fcOptions()
		);
	} );

	it( 'all graph helpers never throw uncaught exceptions on malformed or adversarial inputs', async () => {
		const adversarialArb = fc.oneof(
			fc.anything(),
			fc.constantFrom(
				null,
				undefined,
				'',
				0,
				Number.NaN,
				[],
				{},
				[ null, undefined, { source: '__proto__', target: 'constructor' } ]
			)
		);

		await fc.assert(
			fc.property(
				adversarialArb,
				adversarialArb,
				adversarialArb,
				( a, b, c ) => {
					sanitizeStepId( a );
					resolveStepNodeIds( a );
					defaultLinearEdges( a );
					normalizeEdges( a, Array.isArray( b ) ? b.filter( ( x ) => typeof x === 'string' ) : [] );
					wouldCreateCycle( a, b, c );
					getCycleBlockingNodeIds( a, b, c === 'in' ? 'in' : 'out' );
					buildGraphIndex( a, b );
					isNonLinearGraph( Array.isArray( a ) ? a.filter( ( x ) => typeof x === 'string' ) : [], b );
					topologicalSortSteps(
						Array.isArray( a ) ? a.filter( ( x ) => typeof x === 'string' ) : a,
						b
					);
					pruneOrphanedMappings( a, b, c );
					resolveLayout( Array.isArray( a ) ? a : [], b );
					runStepForNode( a, typeof b === 'string' ? b : '', 0 );
					assert.equal( Object.prototype.polluted, undefined );
				}
			),
			fcOptions()
		);
	} );

	// -------------------------------------------------------------------------
	// Loop Container Invariants (PR #5)
	// -------------------------------------------------------------------------

	it( 'loop inner DAGs respect reserved IDs, loop_output sinks, and cycle-guard symmetry', async () => {
		await fc.assert(
			fc.property(
				stepNodeIdsArb( 1, 5 ),
				innerDagArb( { minNodes: 0, maxNodes: 6 } ),
				( outerIds, innerDag ) => {
					const innerSteps = innerDag.stepNodeIds.map( ( id ) =>
						makeStep( id )
					);
					const resolvedInnerIds = resolveStepNodeIds(
						innerSteps,
						outerIds
					);
					const outerSet = new Set( outerIds );

					// Disjoint from outer IDs and all reserved node IDs.
					for ( const id of resolvedInnerIds ) {
						assert.equal( outerSet.has( id ), false );
						assert.equal( RESERVED_NODE_IDS.has( id ), false );
						assert.equal( DANGEROUS_IDS.has( id ), false );
					}

					const normalized = normalizeEdges(
						innerDag.edges,
						resolvedInnerIds,
						'loop'
					);
					const topo = topologicalSortSteps(
						resolvedInnerIds,
						normalized,
						'loop'
					);

					assert.equal( topo.hasCycle, false );
					assert.equal( topo.order.length, resolvedInnerIds.length );

					// Explicit outputSources match edges targeting 'loop_output' in topological order.
					const expectedOutputSet = new Set(
						normalized
							.filter(
								( e ) =>
									e.target === 'loop_output' &&
									e.source !== 'loop'
							)
							.map( ( e ) => e.source )
					);
					assert.deepEqual(
						topo.outputSources,
						topo.order.filter( ( id ) =>
							expectedOutputSet.has( id )
						)
					);

					// Cycle guards never block 'loop' entry or 'loop_output' exit edges,
					// and agree with each other for every inner node pair.
					for ( const a of resolvedInnerIds ) {
						assert.equal(
							wouldCreateCycle( normalized, 'loop', a, 'loop' ),
							false
						);
						assert.equal(
							wouldCreateCycle(
								normalized,
								a,
								'loop_output',
								'loop'
							),
							false
						);
						const blockedOut = getCycleBlockingNodeIds(
							normalized,
							a,
							'out',
							'loop'
						);
						for ( const b of resolvedInnerIds ) {
							const creates = wouldCreateCycle(
								normalized,
								a,
								b,
								'loop'
							);
							assert.equal( blockedOut.has( b ), creates );
						}
					}
				}
			),
			fcOptions()
		);
	} );

	it( 'mixed outer + Loop Container definitions round-trip losslessly and resolve full layouts', async () => {
		const workflowWithLoopsArb = fc
			.tuple(
				dagArb( { minNodes: 1, maxNodes: 5 } ),
				fc.boolean(),
				fc.array( fc.boolean(), { minLength: 5, maxLength: 5 } )
			)
			.chain( ( [ outerDag, explicitOuterEdges, isLoopFlags ] ) => {
				const outerIds = outerDag.stepNodeIds;
				const stepArbs = outerIds.map( ( id, idx ) => {
					if ( isLoopFlags[ idx ] ) {
						const upstreamSources = [
							'initial',
							'previous',
							...outerIds.slice( 0, idx ),
						];
						return loopContainerArb( {
							id,
							availableSources: upstreamSources,
							minInner: 0,
							maxInner: 4,
							reservedIds: outerIds,
						} );
					}
					return fc.constant( {
						id,
						ability: 'baton/log',
						input: { message: `outer-${ idx }` },
						use_previous_output: false,
						input_mappings: [],
					} );
				} );
				return fc.tuple(
					fc.constant( outerDag ),
					fc.constant( explicitOuterEdges ),
					fc.tuple( ...stepArbs )
				);
			} );

		await fc.assert(
			fc.property(
				workflowWithLoopsArb,
				( [ outerDag, explicitOuterEdges, rawSteps ] ) => {
					const steps = normalizeStepsWithIds( rawSteps );
					const outerIds = resolveStepNodeIds( steps );
					const outerEdges = explicitOuterEdges
						? normalizeEdges( outerDag.edges, outerIds )
						: null;

					const def1 = definitionFromSteps(
						steps,
						{ tenant: 'acme' },
						outerEdges
					);
					const json1 = JSON.stringify( def1 );
					const parsed = safeJsonParse( json1 );
					const reloaded = normalizeStepsWithIds( parsed.steps );

					// Every outer step, Loop Container, and inner step is uniquely locatable.
					const seenAllIds = new Set();
					reloaded.forEach( ( step, oIdx ) => {
						assert.equal( seenAllIds.has( step.id ), false );
						seenAllIds.add( step.id );
						const outerLoc = findStepLocation( reloaded, step.id );
						assert.equal( outerLoc?.scope, 'outer' );
						assert.equal( outerLoc?.index, oIdx );

						if ( step.type === 'loop' ) {
							assert.ok( Array.isArray( step.steps ) );
							step.steps.forEach( ( inner, iIdx ) => {
								assert.notEqual( inner.type, 'loop' );
								assert.equal(
									seenAllIds.has( inner.id ),
									false
								);
								seenAllIds.add( inner.id );
								const innerLoc = findStepLocation(
									reloaded,
									inner.id
								);
								assert.equal( innerLoc?.scope, 'inner' );
								assert.equal( innerLoc?.containerIndex, oIdx );
								assert.equal( innerLoc?.innerIndex, iIdx );
							} );
						}
					} );

					// Second round-trip is byte-identical.
					const def2 = definitionFromSteps(
						reloaded,
						parsed.initial_input,
						explicitOuterEdges ? parsed.edges : null
					);
					assert.equal( JSON.stringify( def2 ), json1 );

					// resolveLayout covers 'input', every outer ID, and every inner ID, and is idempotent.
					const layout = resolveLayout( reloaded, {} );
					assert.deepEqual(
						Object.keys( layout ).sort(),
						[ 'input', ...seenAllIds ].sort()
					);
					for ( const pos of Object.values( layout ) ) {
						assert.equal( Number.isFinite( pos.x ), true );
						assert.equal( Number.isFinite( pos.y ), true );
					}
					assert.deepEqual(
						resolveLayout( reloaded, layout ),
						layout
					);
				}
			),
			fcOptions()
		);
	} );

	it( 'arbitrary sequences of Loop Container wrap, adopt, eject, and inner-graph edits preserve all invariants', async () => {
		function assertLoopWorkflowInvariants( state ) {
			const outerIds = resolveStepNodeIds( state.steps );
			const outerSet = new Set( outerIds );
			assert.equal( outerIds.length, state.steps.length );
			assert.equal( outerSet.size, outerIds.length );

			// Outer edges normalized & acyclic.
			const normOuter = normalizeEdges( state.edges, outerIds );
			assert.deepEqual( state.edges, normOuter );
			const outerTopo = topologicalSortSteps( outerIds, state.edges );
			assert.equal( outerTopo.hasCycle, false );

			// Outer mappings have zero orphans.
			assert.equal(
				pruneOrphanedMappings( state.steps, outerIds, state.edges ),
				state.steps
			);

			const allIds = new Set( outerIds );
			const reserved = [ ...outerIds ];

			state.steps.forEach( ( step ) => {
				if ( step.type !== 'loop' ) {
					return;
				}
				assert.ok( Array.isArray( step.steps ) );
				const innerIds = resolveStepNodeIds( step.steps, reserved );
				const innerSet = new Set( innerIds );
				assert.equal( innerSet.size, step.steps.length );

				step.steps.forEach( ( inner, idx ) => {
					assert.notEqual(
						inner.type,
						'loop',
						'Loop containers must never nest inline'
					);
					assert.equal(
						allIds.has( innerIds[ idx ] ),
						false,
						'Inner step IDs must be globally unique'
					);
					allIds.add( innerIds[ idx ] );
					reserved.push( innerIds[ idx ] );
				} );

				const innerEdges = normalizeEdges(
					step.edges,
					innerIds,
					'loop'
				);
				assert.deepEqual( step.edges, innerEdges );

				// No cross-boundary edges.
				for ( const edge of innerEdges ) {
					assert.ok(
						edge.source === 'loop' || innerSet.has( edge.source )
					);
					assert.ok(
						edge.target === 'loop_output' ||
							innerSet.has( edge.target )
					);
				}

				// Inner graph is acyclic.
				const innerTopo = topologicalSortSteps(
					innerIds,
					innerEdges,
					'loop'
				);
				assert.equal( innerTopo.hasCycle, false );

				// Inner mappings have zero orphans.
				const allowedExternal = new Set( [ 'input', ...outerIds ] );
				assert.equal(
					pruneOrphanedMappings(
						step.steps,
						innerIds,
						innerEdges,
						'loop',
						allowedExternal
					),
					step.steps
				);
			} );

			// Layout covers all outer + inner nodes cleanly.
			const layout = resolveLayout( state.steps, state.layout );
			assert.deepEqual(
				Object.keys( layout ).sort(),
				[ 'input', ...allIds ].sort()
			);
		}

		class WrapOuterStepCmd {
			constructor( pick ) {
				this.pick = pick;
			}
			check( m ) {
				return m.steps.some( ( s ) => s.type !== 'loop' );
			}
			run( m, real ) {
				const candidates = real.steps
					.map( ( s, idx ) => ( { s, idx } ) )
					.filter( ( { s } ) => s.type !== 'loop' );
				const { s: targetStep, idx } =
					candidates[ this.pick % candidates.length ];
				const loopId = `loop-op${ m.nextSeq++ }`;
				const innerStep = { ...targetStep, input_mappings: [] };
				const container = {
					id: loopId,
					type: 'loop',
					label: '',
					loop: { source: 'initial', path: 'items' },
					steps: [ innerStep ],
					edges: [
						{
							id: `edge-loop-to-${ innerStep.id }`,
							source: 'loop',
							target: innerStep.id,
						},
					],
				};

				const nextSteps = real.steps.map( ( s, i ) =>
					i === idx ? container : s
				);
				const nextOuterIds = resolveStepNodeIds( nextSteps );
				const rewiredEdges = real.edges.map( ( e ) => ( {
					source: e.source === targetStep.id ? loopId : e.source,
					target: e.target === targetStep.id ? loopId : e.target,
				} ) );
				const nextEdges = normalizeEdges( rewiredEdges, nextOuterIds );
				real.steps = pruneOrphanedMappings(
					nextSteps,
					nextOuterIds,
					nextEdges
				);
				real.edges = nextEdges;
				m.steps = real.steps;
				assertLoopWorkflowInvariants( real );
			}
			toString() {
				return `WrapOuterStep(${ this.pick })`;
			}
		}

		class AdoptOuterStepCmd {
			constructor( outerPick, loopPick ) {
				this.outerPick = outerPick;
				this.loopPick = loopPick;
			}
			check( m ) {
				return (
					m.steps.some( ( s ) => s.type !== 'loop' ) &&
					m.steps.some( ( s ) => s.type === 'loop' )
				);
			}
			run( m, real ) {
				const outerAbility = real.steps.filter(
					( s ) => s.type !== 'loop'
				);
				const loops = real.steps.filter( ( s ) => s.type === 'loop' );
				const moved = outerAbility[ this.outerPick % outerAbility.length ];
				const targetLoop = loops[ this.loopPick % loops.length ];

				const innerMoved = { ...moved, input_mappings: [] };
				const nextInnerSteps = [ ...targetLoop.steps, innerMoved ];
				const nextSteps = real.steps
					.filter( ( s ) => s.id !== moved.id )
					.map( ( s ) => {
						if ( s.id !== targetLoop.id ) {
							return s;
						}
						const innerIds = resolveStepNodeIds( nextInnerSteps );
						const nextInnerEdges = normalizeEdges(
							[
								...( s.edges || [] ),
								{
									source: 'loop',
									target: innerMoved.id,
								},
							],
							innerIds,
							'loop'
						);
						return {
							...s,
							steps: nextInnerSteps,
							edges: nextInnerEdges,
						};
					} );

				const nextOuterIds = resolveStepNodeIds( nextSteps );
				const nextEdges = normalizeEdges(
					real.edges.filter(
						( e ) => e.source !== moved.id && e.target !== moved.id
					),
					nextOuterIds
				);
				real.steps = pruneOrphanedMappings(
					nextSteps,
					nextOuterIds,
					nextEdges
				);
				real.edges = nextEdges;
				m.steps = real.steps;
				assertLoopWorkflowInvariants( real );
			}
			toString() {
				return `AdoptOuterStep(${ this.outerPick }, ${ this.loopPick })`;
			}
		}

		class EjectInnerStepCmd {
			constructor( loopPick, innerPick ) {
				this.loopPick = loopPick;
				this.innerPick = innerPick;
			}
			check( m ) {
				return m.steps.some(
					( s ) => s.type === 'loop' && s.steps.length > 0
				);
			}
			run( m, real ) {
				const loops = real.steps.filter(
					( s ) => s.type === 'loop' && s.steps.length > 0
				);
				const loop = loops[ this.loopPick % loops.length ];
				const ejected = loop.steps[ this.innerPick % loop.steps.length ];
				const remainingInner = loop.steps.filter(
					( s ) => s.id !== ejected.id
				);
				const outerIdsAfter = resolveStepNodeIds( [
					...real.steps,
					{ ...ejected, input_mappings: [] },
				] );
				const allowedExternal = new Set( [ 'input', ...outerIdsAfter ] );

				const nextSteps = [
					...real.steps.map( ( s ) => {
						if ( s.id !== loop.id ) {
							return s;
						}
						const remIds = resolveStepNodeIds(
							remainingInner,
							outerIdsAfter
						);
						const nextInnerEdges = normalizeEdges(
							( s.edges || [] ).filter(
								( e ) =>
									e.source !== ejected.id &&
									e.target !== ejected.id
							),
							remIds,
							'loop'
						);
						const prunedInner = pruneOrphanedMappings(
							remainingInner,
							remIds,
							nextInnerEdges,
							'loop',
							allowedExternal
						);
						return {
							...s,
							steps: prunedInner,
							edges: nextInnerEdges,
						};
					} ),
					{ ...ejected, input_mappings: [] },
				];

				const nextOuterIds = resolveStepNodeIds( nextSteps );
				const nextEdges = normalizeEdges( real.edges, nextOuterIds );
				real.steps = pruneOrphanedMappings(
					nextSteps,
					nextOuterIds,
					nextEdges
				);
				real.edges = nextEdges;
				m.steps = real.steps;
				assertLoopWorkflowInvariants( real );
			}
			toString() {
				return `EjectInnerStep(${ this.loopPick }, ${ this.innerPick })`;
			}
		}

		class EditInnerEdgeCmd {
			constructor( loopPick, srcPick, tgtPick, toggleOutput ) {
				this.loopPick = loopPick;
				this.srcPick = srcPick;
				this.tgtPick = tgtPick;
				this.toggleOutput = toggleOutput;
			}
			check( m ) {
				return m.steps.some(
					( s ) => s.type === 'loop' && s.steps.length > 0
				);
			}
			run( m, real ) {
				const loops = real.steps.filter(
					( s ) => s.type === 'loop' && s.steps.length > 0
				);
				const loop = loops[ this.loopPick % loops.length ];
				const outerIds = resolveStepNodeIds( real.steps );
				const innerIds = resolveStepNodeIds( loop.steps, outerIds );
				const srcId = innerIds[ this.srcPick % innerIds.length ];
				const tgtId = this.toggleOutput
					? 'loop_output'
					: innerIds[ this.tgtPick % innerIds.length ];

				if (
					wouldCreateCycle( loop.edges || [], srcId, tgtId, 'loop' )
				) {
					assertLoopWorkflowInvariants( real );
					return;
				}

				const exists = ( loop.edges || [] ).some(
					( e ) => e.source === srcId && e.target === tgtId
				);
				const rawNext = exists
					? ( loop.edges || [] ).filter(
							( e ) => ! ( e.source === srcId && e.target === tgtId )
						)
					: [ ...( loop.edges || [] ), { source: srcId, target: tgtId } ];

				const nextInnerEdges = normalizeEdges(
					rawNext,
					innerIds,
					'loop'
				);
				const allowedExternal = new Set( [ 'input', ...outerIds ] );
				const prunedInner = pruneOrphanedMappings(
					loop.steps,
					innerIds,
					nextInnerEdges,
					'loop',
					allowedExternal
				);

				real.steps = real.steps.map( ( s ) =>
					s.id === loop.id
						? { ...s, steps: prunedInner, edges: nextInnerEdges }
						: s
				);
				m.steps = real.steps;
				assertLoopWorkflowInvariants( real );
			}
			toString() {
				return `EditInnerEdge(${ this.loopPick }, out=${ this.toggleOutput })`;
			}
		}

		class AddOuterForLoopCmd {
			check( m ) {
				return m.steps.length < 8;
			}
			run( m, real ) {
				const id = `s-l${ m.nextSeq++ }`;
				const nextSteps = [ ...real.steps, makeStep( id ) ];
				const nextIds = resolveStepNodeIds( nextSteps );
				real.steps = nextSteps;
				real.edges = normalizeEdges( real.edges, nextIds );
				m.steps = real.steps;
				assertLoopWorkflowInvariants( real );
			}
			toString() {
				return 'AddOuterForLoop()';
			}
		}

		const loopCmdsArb = fc.commands(
			[
				fc.constant( new AddOuterForLoopCmd() ),
				fc
					.integer( { min: 0, max: 20 } )
					.map( ( p ) => new WrapOuterStepCmd( p ) ),
				fc
					.tuple(
						fc.integer( { min: 0, max: 20 } ),
						fc.integer( { min: 0, max: 20 } )
					)
					.map( ( [ a, b ] ) => new AdoptOuterStepCmd( a, b ) ),
				fc
					.tuple(
						fc.integer( { min: 0, max: 20 } ),
						fc.integer( { min: 0, max: 20 } )
					)
					.map( ( [ a, b ] ) => new EjectInnerStepCmd( a, b ) ),
				fc
					.tuple(
						fc.integer( { min: 0, max: 20 } ),
						fc.integer( { min: 0, max: 20 } ),
						fc.integer( { min: 0, max: 20 } ),
						fc.boolean()
					)
					.map(
						( [ l, s, t, out ] ) =>
							new EditInnerEdgeCmd( l, s, t, out )
					),
			],
			{ maxCommands: 25 }
		);

		await fc.assert(
			fc.property( loopCmdsArb, ( cmds ) => {
				const initSteps = [ makeStep( 's-0' ), makeStep( 's-1' ) ];
				const initEdges = defaultLinearEdges( [ 's-0', 's-1' ] );
				const model = { steps: initSteps, nextSeq: 2 };
				const real = {
					steps: initSteps,
					edges: initEdges,
					layout: { input: { x: 40, y: 20 } },
				};
				fc.modelRun( () => ( { model, real } ), cmds );
			} ),
			fcOptions()
		);
	} );

	it( 'pushDownBelowLoopContainers eliminates downstream overlaps, preserves upstream nodes, keeps inner offsets intact, and is idempotent', async () => {
		const nodeSpecArb = fc.record( {
			x: fc.integer( { min: 100, max: 600 } ),
			y: fc.integer( { min: 100, max: 1200 } ),
			height: fc.integer( { min: 70, max: 260 } ),
			isLoop: fc.boolean(),
		} );

		await fc.assert(
			fc.property(
				fc.array( nodeSpecArb, { minLength: 2, maxLength: 8 } ),
				fc.integer( { min: 0, max: 7 } ),
				fc.integer( { min: 80, max: 400 } ),
				( specs, growPick, extraHeight ) => {
					const grownIdx = growPick % specs.length;
					const outerIds = specs.map( ( _, idx ) =>
						specs[ idx ].isLoop || idx === grownIdx
							? `loop-${ idx }`
							: `s-${ idx }`
					);
					const positions = { input: { x: 300, y: 20 } };
					const sizes = {};
					const containerRects = new Map();
					const innerIdsByContainer = new Map();

					specs.forEach( ( spec, idx ) => {
						const id = outerIds[ idx ];
						const isLoop = spec.isLoop || idx === grownIdx;
						const height =
							idx === grownIdx
								? spec.height + extraHeight
								: spec.height;
						positions[ id ] = { x: spec.x, y: spec.y };
						if ( isLoop ) {
							const innerId = `inner-${ idx }`;
							positions[ innerId ] = {
								x: spec.x + 36,
								y: spec.y + 130,
							};
							innerIdsByContainer.set( id, [ innerId ] );
							containerRects.set( id, {
								x: spec.x,
								y: spec.y,
								width: 340,
								height,
							} );
						} else {
							sizes[ id ] = { width: 228, height };
						}
					} );

					const grownId = outerIds[ grownIdx ];
					const grownY = specs[ grownIdx ].y;
					const minGapY = 64;
					const padX = 24;

					const next = pushDownBelowLoopContainers( {
						positions,
						outerNodeIds: outerIds,
						grownContainerIds: [ grownId ],
						containerRects,
						innerIdsByContainer,
						sizes,
						minGapY,
						padX,
						snapStep: 16,
					} );

					// 1. Input, the grown container itself, and every strictly-upstream node never move.
					assert.deepEqual( next.input, positions.input );
					assert.deepEqual( next[ grownId ], positions[ grownId ] );
					specs.forEach( ( spec, idx ) => {
						const id = outerIds[ idx ];
						if ( spec.y < grownY ) {
							assert.deepEqual( next[ id ], positions[ id ] );
						}
						// No node ever moves upward.
						assert.ok( next[ id ].y >= positions[ id ].y );
						// Pushed Loop Containers preserve exact relative inner step offsets.
						const innerIds = innerIdsByContainer.get( id );
						if ( innerIds ) {
							const dy = next[ id ].y - positions[ id ].y;
							innerIds.forEach( ( iid ) => {
								assert.equal(
									next[ iid ].y,
									positions[ iid ].y + dy
								);
							} );
						}
					} );

					// 2. Zero vertical overlaps below the grown container in its horizontal column.
					const grownRect = containerRects.get( grownId );
					outerIds.forEach( ( otherId, idx ) => {
						if ( otherId === grownId ) {
							return;
						}
						if (
							specs[ idx ].y < grownY ||
							( specs[ idx ].y === grownY && idx <= grownIdx )
						) {
							return;
						}
						const otherW = containerRects.has( otherId )
							? containerRects.get( otherId ).width
							: sizes[ otherId ].width;
						const horizOverlap =
							next[ otherId ].x <
								grownRect.x + grownRect.width + padX &&
							next[ otherId ].x + otherW + padX > grownRect.x;
						if ( horizOverlap ) {
							assert.ok(
								next[ otherId ].y >=
									grownRect.y + grownRect.height + minGapY
							);
						}
					} );

					// 3. Idempotent on a second pass with updated container rects.
					const updatedRects = new Map();
					containerRects.forEach( ( r, cId ) => {
						updatedRects.set( cId, {
							...r,
							y: next[ cId ].y,
						} );
					} );
					const second = pushDownBelowLoopContainers( {
						positions: next,
						outerNodeIds: outerIds,
						grownContainerIds: [ grownId ],
						containerRects: updatedRects,
						innerIdsByContainer,
						sizes,
						minGapY,
						padX,
						snapStep: 16,
					} );
					assert.equal( second, next );
				}
			),
			fcOptions()
		);
	} );
} );
