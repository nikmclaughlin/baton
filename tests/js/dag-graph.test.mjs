import test from 'node:test';
import assert from 'node:assert/strict';

import {
	defaultLinearEdges,
	findMappingTargetCollisions,
	isNonLinearGraph,
	mappingsForEdge,
	normalizeEdges,
	pruneOrphanedMappings,
	replaceMappingsForEdge,
	resolveLayout,
	resolveStepNodeIds,
	runStepForNode,
	topologicalSortSteps,
	wouldCreateCycle,
} from '../../src/editor/graph.js';
import { validateStepInputs } from '../../src/editor/schema-form-utils.js';

test( 'normalizeEdges infers linear edges when absent and preserves explicit empty edges', () => {
	const ids = [ 'a', 'b', 'c' ];

	const inferred = normalizeEdges( undefined, ids );
	assert.deepEqual(
		inferred.map( ( { source, target } ) => ( { source, target } ) ),
		[
			{ source: 'input', target: 'a' },
			{ source: 'a', target: 'b' },
			{ source: 'b', target: 'c' },
		]
	);

	// Explicit empty edges = disconnected nodes (not legacy linear).
	assert.deepEqual( normalizeEdges( [], ids ), [] );

	// Drops invalid, self-loop, target=input, and duplicate edges.
	const cleaned = normalizeEdges(
		[
			{ source: 'input', target: 'a' },
			{ source: 'input', target: 'a' },
			{ source: 'a', target: 'a' },
			{ source: 'a', target: 'input' },
			{ source: 'missing', target: 'b' },
			{ source: 'a', target: 'c' },
		],
		ids
	);
	assert.deepEqual(
		cleaned.map( ( { source, target } ) => ( { source, target } ) ),
		[
			{ source: 'input', target: 'a' },
			{ source: 'a', target: 'c' },
		]
	);
} );

test( 'wouldCreateCycle blocks self-loops, direct cycles, and transitive cycles while allowing fan-in diamonds', () => {
	const edges = [
		{ source: 'input', target: 'a' },
		{ source: 'a', target: 'b' },
		{ source: 'a', target: 'c' },
		{ source: 'b', target: 'd' },
	];

	// Valid fan-in: c -> d completes the diamond (no cycle).
	assert.equal( wouldCreateCycle( edges, 'c', 'd' ), false );
	// Self-loop.
	assert.equal( wouldCreateCycle( edges, 'b', 'b' ), true );
	// Direct back-edge.
	assert.equal( wouldCreateCycle( edges, 'b', 'a' ), true );
	// Transitive cycle d -> a (via a -> b -> d).
	assert.equal( wouldCreateCycle( edges, 'd', 'a' ), true );
	// Wiring from input never creates a cycle.
	assert.equal( wouldCreateCycle( edges, 'input', 'd' ), false );
} );

test( 'topologicalSortSteps computes deterministic Kahn order, roots, disconnected, sinks, and cycles', () => {
	// Diamond with reordered step definitions: [join, right, left, root].
	const ids = [ 'join', 'right', 'left', 'root' ];
	const edges = [
		{ source: 'input', target: 'root' },
		{ source: 'root', target: 'left' },
		{ source: 'root', target: 'right' },
		{ source: 'left', target: 'join' },
		{ source: 'right', target: 'join' },
	];

	const info = topologicalSortSteps( ids, edges );
	assert.equal( info.hasCycle, false );
	assert.equal( info.isLinear, false );
	// Ready tie-breaker uses definition index: right (1) before left (2).
	assert.deepEqual( info.order, [ 'root', 'right', 'left', 'join' ] );
	assert.deepEqual( info.orderedIndices, [ 3, 1, 2, 0 ] );
	assert.deepEqual( info.roots, [ 'root' ] );
	assert.deepEqual( info.disconnected, [] );
	assert.deepEqual( info.sinks, [ 'join' ] );
	assert.deepEqual( info.parentsByStep.join, [ 'right', 'left' ] );

	// Multi-root + disconnected detection.
	const multiRootInfo = topologicalSortSteps(
		[ 'a', 'b', 'c' ],
		[
			{ source: 'input', target: 'a' },
			{ source: 'a', target: 'b' },
		]
	);
	assert.deepEqual( multiRootInfo.order, [ 'a', 'c', 'b' ] );
	assert.deepEqual( multiRootInfo.roots, [ 'a', 'c' ] );
	assert.deepEqual( multiRootInfo.disconnected, [ 'c' ] );
	assert.deepEqual( multiRootInfo.sinks, [ 'c', 'b' ] );

	// Cycle detection.
	const cyclicInfo = topologicalSortSteps(
		[ 'a', 'b' ],
		[
			{ source: 'a', target: 'b' },
			{ source: 'b', target: 'a' },
		]
	);
	assert.equal( cyclicInfo.hasCycle, true );
	assert.deepEqual( cyclicInfo.order, [] );

	// Wave-ordered (breadth-first) Kahn's: 1 -> (2, 5), 2 -> (3, 4) yields [1, 2, 5, 3, 4].
	const waveInfo = topologicalSortSteps(
		[ 's1', 's2', 's3', 's4', 's5' ],
		[
			{ source: 'input', target: 's1' },
			{ source: 's1', target: 's2' },
			{ source: 's1', target: 's5' },
			{ source: 's2', target: 's3' },
			{ source: 's2', target: 's4' },
		]
	);
	assert.deepEqual( waveInfo.order, [ 's1', 's2', 's5', 's3', 's4' ] );
	assert.deepEqual( waveInfo.orderedIndices, [ 0, 1, 4, 2, 3 ] );
} );

test( 'edge-scoped mapping helpers preserve fan-in siblings, detect collisions, and prune orphans', () => {
	const steps = [
		{ id: 'left', ability: 'a/one', input_mappings: [] },
		{ id: 'right', ability: 'a/two', input_mappings: [] },
		{
			id: 'join',
			ability: 'a/join',
			input_mappings: [
				{ source: 'left', path: 'id', target: 'order_id' },
				{ source: 'right', path: 'email', target: 'customer_email' },
			],
		},
	];
	const ids = resolveStepNodeIds( steps );
	const edges = [
		{ id: 'e1', source: 'input', target: 'left' },
		{ id: 'e2', source: 'input', target: 'right' },
		{ id: 'e3', source: 'left', target: 'join' },
		{ id: 'e4', source: 'right', target: 'join' },
	];
	const incomingJoin = edges.filter( ( e ) => e.target === 'join' );

	// Scoped read returns only mappings from 'left'.
	const leftOnly = mappingsForEdge(
		steps[ 2 ].input_mappings,
		'left',
		2,
		ids,
		incomingJoin
	);
	assert.deepEqual( leftOnly, [
		{ source: 'left', path: 'id', target: 'order_id' },
	] );

	// Replacing 'left' mappings preserves 'right' mappings untouched.
	const updated = replaceMappingsForEdge(
		steps[ 2 ].input_mappings,
		[
			{ source: 'left', path: 'new_id', target: 'order_id' },
			{ source: 'left', path: 'alt_email', target: 'customer_email' },
		],
		'left',
		2,
		ids,
		incomingJoin
	);
	assert.equal( updated.length, 3 );
	assert.deepEqual(
		updated.find( ( r ) => r.source === 'right' ),
		{ source: 'right', path: 'email', target: 'customer_email' }
	);

	// Collision detected on 'customer_email' (both 'right' and 'left' target it).
	const collisions = findMappingTargetCollisions(
		updated,
		2,
		ids,
		incomingJoin,
		false
	);
	assert.equal( collisions.length, 1 );
	assert.equal( collisions[ 0 ].target, 'customer_email' );
	assert.deepEqual( collisions[ 0 ].sources.sort(), [ 'left', 'right' ] );

	// Disconnecting 'left -> join' prunes only 'left' mappings on join.
	const stepsWithUpdated = [
		steps[ 0 ],
		steps[ 1 ],
		{ ...steps[ 2 ], input_mappings: updated },
	];
	const remainingEdges = edges.filter( ( e ) => e.id !== 'e3' );
	const pruned = pruneOrphanedMappings(
		stepsWithUpdated,
		ids,
		remainingEdges
	);
	assert.deepEqual( pruned[ 2 ].input_mappings, [
		{ source: 'right', path: 'email', target: 'customer_email' },
	] );
} );

test( 'validateStepInputs inspects all fan-in incoming edges and resolves upstream step labels', () => {
	const abilities = [
		{ slug: 'test/fetch-order', label: 'Fetch Order' },
		{ slug: 'test/fetch-user', label: 'Fetch User' },
		{
			slug: 'test/send-receipt',
			label: 'Send Receipt',
			input_is_scalar: false,
			input_schema: {
				type: 'object',
				required: [ 'order_id', 'email' ],
				properties: {
					order_id: { type: 'integer' },
					email: { type: 'string' },
				},
			},
		},
	];
	const steps = [
		{ id: 'order_step', ability: 'test/fetch-order', input: {} },
		{ id: 'user_step', ability: 'test/fetch-user', input: {} },
		{
			id: 'send_step',
			ability: 'test/send-receipt',
			input: {},
			input_mappings: [
				{ source: 'order_step', path: 'id', target: 'order_id' },
				{ source: 'user_step', path: 'email', target: 'email' },
			],
		},
	];
	const edges = [
		...defaultLinearEdges( [ 'order_step' ] ),
		{ id: 'e-in-u', source: 'input', target: 'user_step' },
		{ id: 'e-o-s', source: 'order_step', target: 'send_step' },
		{ id: 'e-u-s', source: 'user_step', target: 'send_step' },
	];

	const validation = validateStepInputs( steps[ 2 ], abilities[ 2 ], 2, {
		steps,
		edges,
		abilities,
	} );

	assert.equal( validation.isValid, true );
	assert.deepEqual( validation.missing, [] );
	assert.equal( validation.wired.order_id.upstreamLabel, 'Fetch Order' );
	assert.equal( validation.wired.email.upstreamLabel, 'Fetch User' );
	assert.deepEqual( validation.collisions, [] );
} );

test( 'runStepForNode matches step_id regardless of topological execution order', () => {
	const report = {
		success: true,
		steps: [
			{ step_id: 'second_in_def', index: 1, success: true, output: 'A' },
			{ step_id: 'first_in_def', index: 0, success: true, output: 'B' },
		],
	};

	assert.equal(
		runStepForNode( report, 'first_in_def', 0 )?.output,
		'B'
	);
	assert.equal(
		runStepForNode( report, 'second_in_def', 1 )?.output,
		'A'
	);
} );

test( 'resolveLayout keys fallback positions by stable step IDs without phantom step-N keys', () => {
	const steps = [ { id: 's-alpha' }, { id: 's-beta' } ];
	const layout = resolveLayout( steps, {
		'step-0': { x: 100, y: 150 },
		's-beta': { x: 250, y: 350 },
		'deleted-node': { x: 999, y: 999 },
	} );

	assert.deepEqual( Object.keys( layout ).sort(), [
		'input',
		's-alpha',
		's-beta',
	] );
	assert.deepEqual( layout[ 's-alpha' ], { x: 100, y: 150 } );
	assert.deepEqual( layout[ 's-beta' ], { x: 250, y: 350 } );

	// PHP-encoded empty array [] falls back cleanly.
	const emptyLayout = resolveLayout( steps, [] );
	assert.deepEqual( Object.keys( emptyLayout ).sort(), [
		'input',
		's-alpha',
		's-beta',
	] );
} );

test( 'regression: isNonLinearGraph flags duplicate edges with missing linear link and malformed entries', () => {
	// Duplicate `input -> s-a` matching linear.length (2) while `s-a -> s-b` is missing.
	assert.equal(
		isNonLinearGraph(
			[ 's-a', 's-b' ],
			[
				{ source: 'input', target: 's-a' },
				{ source: 'input', target: 's-a' },
			]
		),
		true
	);

	// Duplicate valid edge on a single-step chain deduplicates cleanly to linear.
	assert.equal(
		isNonLinearGraph(
			[ 's-a' ],
			[
				{ source: 'input', target: 's-a' },
				{ source: 'input', target: 's-a' },
			]
		),
		false
	);

	// Malformed null edge entry is non-linear without throwing.
	assert.equal( isNonLinearGraph( [ 's-a' ], [ null ] ), true );
} );

test( 'regression: topologicalSortSteps and pruneOrphanedMappings tolerate non-array and null inputs', () => {
	const fromObj = topologicalSortSteps( {}, '' );
	assert.equal( fromObj.hasCycle, false );
	assert.deepEqual( fromObj.order, [] );

	const fromNull = topologicalSortSteps( null, null );
	assert.equal( fromNull.hasCycle, false );
	assert.deepEqual( fromNull.order, [] );

	assert.deepEqual( pruneOrphanedMappings( null, null, null ), [] );
	const step = {
		id: 's-1',
		input_mappings: [ { source: 'input', path: 'x', target: 'y' } ],
	};
	const pruned = pruneOrphanedMappings( [ step ], [ 's-1' ], [ null ] );
	assert.deepEqual( pruned[ 0 ].input_mappings, [] );
} );
