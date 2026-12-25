import test from 'node:test';
import assert from 'node:assert/strict';

import {
	getAbility,
	groupAbilitiesByCategory,
} from '../../src/editor/utils.js';
import {
	buildGraphIndex,
	getCycleBlockingNodeIds,
	resolveStepNodeIds,
	wouldCreateCycle,
} from '../../src/editor/graph.js';
import {
	buildWorkflowGraphIndex,
	extractRunLoopFailureDiagnostics,
	findLoopMismatchedDownstreamRefs,
	findLoopMismatchesForStep,
	getIncomingWires,
	getTemplateTokenCatalog,
	validateStepInputs,
} from '../../src/editor/schema-form-utils.js';

const ABILITIES = [
	{
		slug: 'test/source',
		label: 'Source',
		category: 'Data',
		input_is_scalar: false,
		source_selectable: true,
		target_selectable: true,
		output_paths: [
			{ value: 'id', label: 'id', type: 'integer' },
			{ value: 'items.*.email', label: 'items.*.email', type: 'string' },
		],
		input_schema: {
			type: 'object',
			required: [ 'query' ],
			properties: {
				query: { type: 'string' },
				tags: { type: 'array', items: { type: 'string' } },
			},
		},
		output_schema: {
			type: 'object',
			properties: {
				id: { type: 'integer' },
				items: { type: 'array', items: { type: 'object' } },
			},
		},
	},
	{
		slug: 'test/consumer',
		label: 'Consumer',
		category: 'Actions',
		input_is_scalar: false,
		source_selectable: true,
		target_selectable: true,
		output_paths: [ { value: 'ok', label: 'ok', type: 'boolean' } ],
		input_schema: {
			type: 'object',
			required: [ 'title', 'target_id' ],
			properties: {
				title: { type: 'string' },
				target_id: { type: 'string' },
			},
		},
		output_schema: {
			type: 'object',
			properties: { ok: { type: 'boolean' } },
		},
	},
];

test( 'getAbility WeakMap cache returns exact matches and isolates distinct arrays', () => {
	assert.equal( getAbility( ABILITIES, 'test/source' )?.label, 'Source' );
	assert.equal( getAbility( ABILITIES, 'test/consumer' )?.label, 'Consumer' );
	assert.equal( getAbility( ABILITIES, 'test/missing' ), null );
	assert.equal( getAbility( [], 'test/source' ), null );
	assert.equal( getAbility( null, 'test/source' ), null );

	const alt = [ { slug: 'test/source', label: 'Alt Source' } ];
	assert.equal( getAbility( alt, 'test/source' )?.label, 'Alt Source' );
	assert.equal( getAbility( ABILITIES, 'test/source' )?.label, 'Source' );
} );

test( 'groupAbilitiesByCategory caches by array and label', () => {
	const g1 = groupAbilitiesByCategory( ABILITIES, 'Other' );
	const g2 = groupAbilitiesByCategory( ABILITIES, 'Other' );
	assert.equal( g1, g2 );
	assert.deepEqual(
		g1.map( ( g ) => g.label ),
		[ 'Actions', 'Data' ]
	);
} );

test( 'getCycleBlockingNodeIds matches wouldCreateCycle for every node pair in a diamond DAG', () => {
	const nodeIds = [ 's-a', 's-b', 's-c', 's-d', 's-e' ];
	const edges = [
		{ source: 'input', target: 's-a' },
		{ source: 's-a', target: 's-b' },
		{ source: 's-a', target: 's-c' },
		{ source: 's-b', target: 's-d' },
		{ source: 's-c', target: 's-d' },
		// s-e is disconnected
	];

	for ( const fromId of nodeIds ) {
		const blockedOut = getCycleBlockingNodeIds( edges, fromId, 'out' );
		const blockedIn = getCycleBlockingNodeIds( edges, fromId, 'in' );

		for ( const otherId of nodeIds ) {
			assert.equal(
				blockedOut.has( otherId ),
				wouldCreateCycle( edges, fromId, otherId ),
				`out ${ fromId } -> ${ otherId }`
			);
			assert.equal(
				blockedIn.has( otherId ),
				wouldCreateCycle( edges, otherId, fromId ),
				`in ${ otherId } -> ${ fromId }`
			);
		}
	}

	assert.equal( getCycleBlockingNodeIds( edges, 'input', 'out' ).size, 0 );
} );

test( 'buildWorkflowGraphIndex produces identical validation, wires, and loop mismatches to un-indexed helpers', () => {
	const steps = [
		{
			id: 's-1',
			ability: 'test/source',
			input: { query: 'hello', tags: [ 'a', 'b' ] },
			use_previous_output: false,
			input_mappings: [],
			loop: { field: 'tags' },
		},
		{
			id: 's-2',
			ability: 'test/consumer',
			input: { title: 'Hello {{previous.id}}' },
			use_previous_output: false,
			input_mappings: [
				{ source: 's-1', path: 'id', target: 'target_id' },
			],
			loop: null,
		},
		{
			id: 's-3',
			ability: 'test/consumer',
			input: { title: 'Stale {{steps.s-2.0.ok}}' },
			use_previous_output: false,
			input_mappings: [
				{ source: 's-2', path: '*.ok', target: 'target_id' },
			],
			loop: null,
		},
	];
	const edges = [
		{ id: 'e0', source: 'input', target: 's-1' },
		{ id: 'e1', source: 's-1', target: 's-2' },
		{ id: 'e2', source: 's-2', target: 's-3' },
	];

	const baseIdx = buildGraphIndex( steps, edges );
	assert.deepEqual( baseIdx.stepNodeIds, resolveStepNodeIds( steps ) );
	assert.equal( baseIdx.incomingByTarget.get( 's-2' ).length, 1 );
	assert.equal( baseIdx.outgoingBySource.get( 's-1' ).length, 1 );

	const precomputed = buildWorkflowGraphIndex( steps, edges, ABILITIES );
	const stepNodeIds = resolveStepNodeIds( steps );

	steps.forEach( ( step, idx ) => {
		const ability = getAbility( ABILITIES, step.ability );
		const rawCtx = { steps, stepNodeIds, edges, abilities: ABILITIES };
		const preCtx = { precomputed };

		assert.deepEqual(
			getIncomingWires( step, idx, ability, preCtx ),
			getIncomingWires( step, idx, ability, rawCtx )
		);
		assert.deepEqual(
			validateStepInputs( step, ability, idx, preCtx ),
			validateStepInputs( step, ability, idx, rawCtx )
		);
		assert.deepEqual(
			findLoopMismatchesForStep( step, idx, preCtx ),
			findLoopMismatchesForStep( step, idx, rawCtx )
		);
		assert.deepEqual(
			findLoopMismatchedDownstreamRefs( {
				stepIndex: idx,
				steps,
				edges,
				abilities: ABILITIES,
				precomputed,
			} ),
			findLoopMismatchedDownstreamRefs( {
				stepIndex: idx,
				steps,
				edges,
				abilities: ABILITIES,
			} )
		);
		assert.deepEqual(
			getTemplateTokenCatalog( {
				stepIndex: idx,
				steps,
				edges,
				abilities: ABILITIES,
				initialInput: { seed: 'x' },
				precomputed,
			} ),
			getTemplateTokenCatalog( {
				stepIndex: idx,
				steps,
				edges,
				abilities: ABILITIES,
				initialInput: { seed: 'x' },
			} )
		);
	} );

	const failedReport = {
		success: false,
		steps: [
			{ index: 0, step_id: 's-1', ability: 'test/source', success: true },
			{
				index: 1,
				step_id: 's-2',
				ability: 'test/consumer',
				success: false,
				error: 'Missing field',
			},
		],
	};
	assert.deepEqual(
		extractRunLoopFailureDiagnostics( {
			runReport: failedReport,
			steps,
			edges,
			abilities: ABILITIES,
			precomputed,
		} ),
		extractRunLoopFailureDiagnostics( {
			runReport: failedReport,
			steps,
			edges,
			abilities: ABILITIES,
		} )
	);
} );
