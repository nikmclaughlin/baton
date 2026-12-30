import test from 'node:test';
import assert from 'node:assert/strict';

import {
	defaultLoopContainer,
	definitionFromSteps,
	isLoopContainer,
	normalizeStepsWithIds,
} from '../../src/editor/utils.js';
import {
	defaultLinearEdges,
	findStepLocation,
	mappingSourceForEdge,
	normalizeEdges,
	pruneOrphanedMappings,
	resolveLayout,
	topologicalSortSteps,
	wouldCreateCycle,
} from '../../src/editor/graph.js';
import {
	buildDataFilterSourceTree,
	buildLoopContainerOutputItems,
	buildLoopContextItems,
	getTemplateTokenCatalog,
	hasTemplateTokens,
} from '../../src/editor/schema-form-utils.js';
import { pushDownBelowLoopContainers } from '../../src/editor/canvas-engine.js';

const fetchOrdersAbility = {
	slug: 'shop/fetch-orders',
	label: 'Fetch Orders',
	source_selectable: true,
	output_paths: [
		{ value: 'orders', label: 'orders', type: 'array' },
		{ value: 'orders.*', label: 'orders.*', type: 'object' },
		{ value: 'orders.*.id', label: 'orders.*.id', type: 'integer' },
		{ value: 'orders.*.total', label: 'orders.*.total', type: 'number' },
	],
};

const sendEmailAbility = {
	slug: 'mail/send',
	label: 'Send Email',
	source_selectable: true,
	output_paths: [
		{ value: 'message_id', label: 'message_id', type: 'string' },
		{ value: 'sent', label: 'sent', type: 'boolean' },
	],
};

const auditLogAbility = {
	slug: 'audit/record',
	label: 'Record Audit',
	source_selectable: true,
	output_paths: [
		{ value: 'entry_id', label: 'entry_id', type: 'integer' },
	],
};

// ---------------------------------------------------------------------------
// src/editor/utils.js
// ---------------------------------------------------------------------------

test( 'defaultLoopContainer and isLoopContainer create and identify loop containers', () => {
	const prevContainer = defaultLoopContainer();
	assert.match( prevContainer.id, /^loop-[a-z0-9]+$/ );
	assert.equal( prevContainer.type, 'loop' );
	assert.equal( prevContainer.label, '' );
	assert.deepEqual( prevContainer.loop, { source: 'previous', path: '$' } );
	assert.deepEqual( prevContainer.steps, [] );
	assert.deepEqual( prevContainer.edges, [] );
	assert.equal( isLoopContainer( prevContainer ), true );

	const initialContainer = defaultLoopContainer( 'initial', 'orders' );
	assert.deepEqual( initialContainer.loop, {
		source: 'initial',
		path: 'orders',
	} );
	assert.equal( isLoopContainer( initialContainer ), true );

	const staticContainer = defaultLoopContainer( 'static' );
	assert.deepEqual( staticContainer.loop, {
		source: 'static',
		path: '',
		static: [],
	} );
	assert.equal( isLoopContainer( staticContainer ), true );

	assert.equal( isLoopContainer( null ), false );
	assert.equal( isLoopContainer( undefined ), false );
	assert.equal( isLoopContainer( 'loop' ), false );
	assert.equal( isLoopContainer( {} ), false );
	assert.equal(
		isLoopContainer( { id: 's-1', ability: 'a/b', input: {} } ),
		false
	);
} );

test( 'definitionFromSteps serializes loop containers with upstream paths, static arrays, and strips nested loops', () => {
	const steps = [
		{
			id: 's-fetch',
			ability: 'shop/fetch-orders',
			input: {},
			use_previous_output: false,
			input_mappings: [],
		},
		{
			id: 'loop-orders',
			type: 'loop',
			label: 'Process Orders',
			loop: { source: 's-fetch', path: ' orders ' },
			steps: [
				{
					id: 's-mail',
					ability: 'mail/send',
					input: { to: '{{loop.item.email}}' },
					use_previous_output: false,
					input_mappings: [],
				},
				{
					id: 'nested-loop',
					type: 'loop',
					label: 'Should be stripped',
					loop: { source: 'previous', path: '$' },
					steps: [],
					edges: [],
				},
			],
			edges: [ { id: 'e1', source: 'loop', target: 's-mail' } ],
		},
		{
			id: 'loop-static',
			type: 'loop',
			label: 'Static Items',
			loop: {
				source: 'static',
				path: 'ignored',
				static: [ { id: 1 }, { id: 2 } ],
			},
			steps: [
				{
					id: 's-audit',
					ability: 'audit/record',
					input: {},
					use_previous_output: false,
					input_mappings: [],
				},
			],
			edges: [ { id: 'e2', source: 'loop', target: 's-audit' } ],
		},
	];
	const outerEdges = [
		{ id: 'o1', source: 'input', target: 's-fetch' },
		{ id: 'o2', source: 's-fetch', target: 'loop-orders' },
		{ id: 'o3', source: 'loop-orders', target: 'loop-static' },
	];

	const def = definitionFromSteps( steps, { env: 'prod' }, outerEdges );
	assert.deepEqual( def.initial_input, { env: 'prod' } );
	assert.equal( def.steps.length, 3 );

	const upstreamLoopDef = def.steps[ 1 ];
	assert.equal( upstreamLoopDef.id, 'loop-orders' );
	assert.equal( upstreamLoopDef.type, 'loop' );
	assert.equal( upstreamLoopDef.label, 'Process Orders' );
	assert.deepEqual( upstreamLoopDef.loop, {
		source: 's-fetch',
		path: 'orders',
	} );
	assert.equal( upstreamLoopDef.steps.length, 1 );
	assert.equal( upstreamLoopDef.steps[ 0 ].id, 's-mail' );
	assert.deepEqual( upstreamLoopDef.edges, [
		{ source: 'loop', target: 's-mail' },
	] );

	const staticLoopDef = def.steps[ 2 ];
	assert.equal( staticLoopDef.id, 'loop-static' );
	assert.deepEqual( staticLoopDef.loop, {
		source: 'static',
		path: '',
		static: [ { id: 1 }, { id: 2 } ],
	} );
	assert.deepEqual( def.edges, [
		{ source: 'input', target: 's-fetch' },
		{ source: 's-fetch', target: 'loop-orders' },
		{ source: 'loop-orders', target: 'loop-static' },
	] );
} );

test( 'normalizeStepsWithIds assigns globally unique IDs across outer and inner loop steps', () => {
	const raw = [
		{ id: 'shared-id', ability: 'shop/fetch-orders', input: {} },
		{
			id: 'shared-id',
			type: 'loop',
			loop: { source: 'previous', path: '  ' },
			steps: [
				{ id: 'shared-id', ability: 'mail/send', input: {} },
				{ id: 'loop', ability: 'audit/record', input: {} },
				{
					id: 'nested',
					type: 'loop',
					loop: { source: 'previous', path: '$' },
					steps: [],
				},
			],
		},
		{
			id: 'loop-2',
			type: 'loop',
			loop: { source: 'static', static: 'not-an-array' },
			steps: [ { id: 'inner-a', ability: 'mail/send', input: {} } ],
		},
	];

	const normalized = normalizeStepsWithIds( raw );
	const allIds = [];
	normalized.forEach( ( step ) => {
		allIds.push( step.id );
		if ( isLoopContainer( step ) ) {
			step.steps.forEach( ( inner ) => allIds.push( inner.id ) );
		}
	} );

	assert.equal( allIds.length, 6 );
	assert.equal( new Set( allIds ).size, 6 );
	assert.equal( allIds.includes( 'loop' ), false );
	assert.equal( allIds.includes( 'input' ), false );

	// Nested loop inside raw[1].steps was stripped, and blank path normalized to '$'.
	assert.equal( normalized[ 1 ].steps.length, 2 );
	assert.deepEqual( normalized[ 1 ].loop, { source: 'previous', path: '$' } );

	// Non-array static array falls back to [].
	assert.deepEqual( normalized[ 2 ].loop, {
		source: 'static',
		path: '',
		static: [],
	} );
} );

// ---------------------------------------------------------------------------
// src/editor/graph.js
// ---------------------------------------------------------------------------

test( 'defaultLinearEdges and normalizeEdges support entryNodeId = loop', () => {
	const ids = [ 'inner-a', 'inner-b' ];

	assert.deepEqual( defaultLinearEdges( ids, 'loop' ), [
		{ id: 'edge-loop-to-inner-a', source: 'loop', target: 'inner-a' },
		{
			id: 'edge-inner-a-to-inner-b',
			source: 'inner-a',
			target: 'inner-b',
		},
	] );

	// Omitted edges infer linear chain from 'loop'.
	const inferred = normalizeEdges( undefined, ids, 'loop' );
	assert.deepEqual(
		inferred.map( ( { source, target } ) => ( { source, target } ) ),
		[
			{ source: 'loop', target: 'inner-a' },
			{ source: 'inner-a', target: 'inner-b' },
		]
	);

	// Explicit empty array stays empty.
	assert.deepEqual( normalizeEdges( [], ids, 'loop' ), [] );

	// Rejects 'input' as source, 'loop' as target, self-loops, duplicates, and unknown IDs.
	const cleaned = normalizeEdges(
		[
			{ source: 'loop', target: 'inner-a' },
			{ source: 'loop', target: 'inner-a' },
			{ source: 'input', target: 'inner-b' },
			{ source: 'inner-a', target: 'loop' },
			{ source: 'inner-a', target: 'inner-a' },
			{ source: 'missing', target: 'inner-b' },
			{ source: 'inner-a', target: 'inner-b' },
		],
		ids,
		'loop'
	);
	assert.deepEqual(
		cleaned.map( ( { source, target } ) => ( { source, target } ) ),
		[
			{ source: 'loop', target: 'inner-a' },
			{ source: 'inner-a', target: 'inner-b' },
		]
	);
} );

test( 'topologicalSortSteps and wouldCreateCycle handle entryNodeId = loop', () => {
	const ids = [ 'join', 'right', 'left', 'first' ];
	const edges = [
		{ source: 'loop', target: 'first' },
		{ source: 'first', target: 'left' },
		{ source: 'first', target: 'right' },
		{ source: 'left', target: 'join' },
		{ source: 'right', target: 'join' },
	];

	const info = topologicalSortSteps( ids, edges, 'loop' );
	assert.equal( info.hasCycle, false );
	assert.equal( info.isLinear, false );
	assert.deepEqual( info.order, [ 'first', 'right', 'left', 'join' ] );
	assert.deepEqual( info.roots, [ 'first' ] );
	assert.deepEqual( info.disconnected, [] );
	assert.deepEqual( info.sinks, [ 'join' ] );
	assert.equal( info.hasInputEdge.first, true );
	assert.equal( info.hasInputEdge.left, false );

	// Cycle checks with entryNodeId = 'loop'.
	assert.equal( wouldCreateCycle( edges, 'loop', 'join', 'loop' ), false );
	assert.equal( wouldCreateCycle( edges, 'first', 'first', 'loop' ), true );
	assert.equal( wouldCreateCycle( edges, 'left', 'first', 'loop' ), true );
	assert.equal( wouldCreateCycle( edges, 'join', 'first', 'loop' ), true );
	assert.equal( wouldCreateCycle( edges, 'right', 'left', 'loop' ), false );
} );

test( 'mappingSourceForEdge maps loop entry node to loop and input to initial', () => {
	assert.equal( mappingSourceForEdge( 'loop' ), 'loop' );
	assert.equal( mappingSourceForEdge( 'input' ), 'initial' );
	assert.equal( mappingSourceForEdge( 's-step1' ), 's-step1' );
} );

test( 'pruneOrphanedMappings preserves loop and allowedExternalSources while dropping disconnected mappings', () => {
	const innerIds = [ 'inner-1', 'inner-2' ];
	const innerSteps = [
		{
			id: 'inner-1',
			ability: 'mail/send',
			input_mappings: [
				{ source: 'loop', path: 'item.email', target: 'to' },
				{ source: 'previous', path: 'item.subject', target: 'subject' },
				{ source: 's-outer', path: 'sender', target: 'from' },
				{ source: 'initial', path: 'reply_to', target: 'reply_to' },
				{ source: 's-deleted', path: 'x', target: 'extra' },
			],
		},
		{
			id: 'inner-2',
			ability: 'audit/record',
			input_mappings: [
				{ source: 'inner-1', path: 'message_id', target: 'ref' },
				{ source: 'loop', path: 'iteration', target: 'iter' },
			],
		},
	];
	const innerEdges = [
		{ id: 'e1', source: 'loop', target: 'inner-1' },
		{ id: 'e2', source: 'inner-1', target: 'inner-2' },
	];

	const pruned = pruneOrphanedMappings(
		innerSteps,
		innerIds,
		innerEdges,
		'loop',
		new Set( [ 's-outer', 'input' ] )
	);

	// inner-1 keeps 'loop', legacy 'previous' (resolves to 'loop' at idx 0),
	// 's-outer' (allowed external), and 'initial' (resolves to 'input', allowed external).
	// 's-deleted' is pruned.
	assert.deepEqual(
		pruned[ 0 ].input_mappings.map( ( m ) => m.source ),
		[ 'loop', 'previous', 's-outer', 'initial' ]
	);

	// inner-2 keeps 'inner-1' (connected) and prunes 'loop' (no incoming edge from 'loop').
	assert.deepEqual( pruned[ 1 ].input_mappings, [
		{ source: 'inner-1', path: 'message_id', target: 'ref' },
	] );
} );

test( 'findStepLocation locates outer steps, loop containers, and inner steps', () => {
	const steps = [
		{ id: 's-outer', ability: 'shop/fetch-orders', input: {} },
		{
			id: 'loop-1',
			type: 'loop',
			loop: { source: 'previous', path: 'orders' },
			steps: [
				{ id: 'inner-a', ability: 'mail/send', input: {} },
				{ id: 'inner-b', ability: 'audit/record', input: {} },
			],
		},
	];

	const outerLoc = findStepLocation( steps, 's-outer' );
	assert.equal( outerLoc?.scope, 'outer' );
	assert.equal( outerLoc?.index, 0 );
	assert.equal( outerLoc?.id, 's-outer' );

	const containerLoc = findStepLocation( steps, 'loop-1' );
	assert.equal( containerLoc?.scope, 'outer' );
	assert.equal( containerLoc?.index, 1 );
	assert.equal( containerLoc?.id, 'loop-1' );

	const innerLoc = findStepLocation( steps, 'inner-b' );
	assert.equal( innerLoc?.scope, 'inner' );
	assert.equal( innerLoc?.containerIndex, 1 );
	assert.equal( innerLoc?.containerId, 'loop-1' );
	assert.equal( innerLoc?.innerIndex, 1 );
	assert.equal( innerLoc?.id, 'inner-b' );

	assert.equal( findStepLocation( steps, 'does-not-exist' ), null );
	assert.equal( findStepLocation( [], 's-outer' ), null );
} );

test( 'resolveLayout resolves saved and fallback coordinates for inner loop container steps', () => {
	const steps = [
		{
			id: 'loop-1',
			type: 'loop',
			steps: [
				{ id: 'inner-a', ability: 'mail/send' },
				{ id: 'inner-b', ability: 'audit/record' },
			],
		},
	];

	const layout = resolveLayout( steps, {
		'loop-1': { x: 200, y: 300 },
		'inner-a': { x: 240, y: 380 },
	} );

	assert.deepEqual( layout[ 'loop-1' ], { x: 200, y: 300 } );
	assert.deepEqual( layout[ 'inner-a' ], { x: 240, y: 380 } );
	// Unsaved inner-b falls back relative to parent container: x + 24 + 1*260, y + 56.
	assert.deepEqual( layout[ 'inner-b' ], { x: 484, y: 356 } );
} );

// ---------------------------------------------------------------------------
// src/editor/schema-form-utils.js
// ---------------------------------------------------------------------------

test( 'hasTemplateTokens recognizes loop context tokens and ignores escaped tokens', () => {
	assert.equal( hasTemplateTokens( 'Order #{{loop.item.id}}' ), true );
	assert.equal( hasTemplateTokens( 'Pass {{loop.iteration}}' ), true );
	assert.equal(
		hasTemplateTokens( 'Total items: {{ loop.input_count }}' ),
		true
	);
	assert.equal( hasTemplateTokens( 'Escaped \\{{loop.item.id}}' ), false );
	assert.equal( hasTemplateTokens( 'Plain text {{not_baton}}' ), false );
} );

test( 'buildLoopContainerOutputItems builds schema paths for 1-sink and multi-sink containers', () => {
	const singleSink = {
		id: 'loop-1',
		type: 'loop',
		steps: [
			{ id: 'inner-1', ability: 'mail/send' },
			{ id: 'inner-2', ability: 'audit/record' },
		],
		edges: [
			{ source: 'loop', target: 'inner-1' },
			{ source: 'inner-1', target: 'inner-2' },
		],
	};

	const singleItems = buildLoopContainerOutputItems(
		singleSink,
		[ sendEmailAbility, auditLogAbility ],
		'previous'
	);
	const singlePaths = singleItems.map( ( i ) => i.path );
	assert.equal( singlePaths.includes( 'results' ), true );
	assert.equal( singlePaths.includes( 'results.*' ), true );
	assert.equal( singlePaths.includes( 'results.0' ), true );
	assert.equal( singlePaths.includes( 'results.0.entry_id' ), true );
	assert.equal( singlePaths.includes( 'results.*.entry_id' ), true );
	assert.equal( singlePaths.includes( 'input_count' ), true );
	assert.equal( singlePaths.includes( 'iteration_count' ), true );
	assert.equal( singlePaths.includes( 'results_count' ), true );
	assert.equal(
		singleItems.find( ( i ) => i.path === 'results.*.entry_id' )?.token,
		'{{previous.results.*.entry_id}}'
	);

	// Multi-sink container: both inner-1 and inner-2 are sinks.
	const multiSink = {
		id: 'loop-2',
		type: 'loop',
		steps: [
			{ id: 'inner-1', ability: 'mail/send' },
			{ id: 'inner-2', ability: 'audit/record' },
		],
		edges: [
			{ source: 'loop', target: 'inner-1' },
			{ source: 'loop', target: 'inner-2' },
		],
	};

	const multiItems = buildLoopContainerOutputItems(
		multiSink,
		[ sendEmailAbility, auditLogAbility ],
		'steps.loop-2'
	);
	const multiPaths = multiItems.map( ( i ) => i.path );
	assert.equal( multiPaths.includes( 'results.0.inner-1' ), true );
	assert.equal( multiPaths.includes( 'results.*.inner-1' ), true );
	assert.equal(
		multiPaths.includes( 'results.0.inner-1.message_id' ),
		true
	);
	assert.equal(
		multiPaths.includes( 'results.*.inner-2.entry_id' ),
		true
	);
	assert.equal(
		multiItems.find( ( i ) => i.path === 'results.*.inner-2.entry_id' )
			?.token,
		'{{steps.loop-2.results.*.inner-2.entry_id}}'
	);
} );

test( 'buildLoopContextItems extracts item subpaths for static, initial, and upstream wildcard paths', () => {
	const staticItems = buildLoopContextItems( {
		container: {
			id: 'loop-s',
			type: 'loop',
			loop: {
				source: 'static',
				path: '',
				static: [ { id: 1, meta: { tag: 'vip' } } ],
			},
		},
		sourcePrefix: 'loop',
	} );
	assert.deepEqual(
		staticItems.map( ( i ) => i.path ),
		[ 'item', 'item.id', 'item.meta', 'item.meta.tag', 'iteration', 'input_count' ]
	);
	assert.equal(
		staticItems.find( ( i ) => i.path === 'item.meta.tag' )?.token,
		'{{loop.item.meta.tag}}'
	);

	const initialItems = buildLoopContextItems( {
		container: {
			id: 'loop-i',
			type: 'loop',
			loop: { source: 'initial', path: 'orders' },
		},
		initialInput: {
			orders: [ { id: 42, customer: 'Ada' } ],
		},
		sourcePrefix: 'loop',
	} );
	assert.deepEqual(
		initialItems.map( ( i ) => i.path ),
		[ 'item', 'item.id', 'item.customer', 'iteration', 'input_count' ]
	);

	const upstreamItems = buildLoopContextItems( {
		container: {
			id: 'loop-u',
			type: 'loop',
			loop: { source: 's-fetch', path: 'orders' },
		},
		containerIndex: 1,
		outerSteps: [
			{ id: 's-fetch', ability: 'shop/fetch-orders' },
			{ id: 'loop-u', type: 'loop' },
		],
		abilities: [ fetchOrdersAbility ],
		sourcePrefix: 'loop',
	} );
	assert.deepEqual(
		upstreamItems.map( ( i ) => i.path ),
		[ 'item', 'item.id', 'item.total', 'iteration', 'input_count' ]
	);
} );

test( 'buildDataFilterSourceTree supports loop context and loop container upstream output', () => {
	const loopContextTree = buildDataFilterSourceTree( {
		isLoopContext: true,
		loopContext: {
			container: {
				id: 'loop-1',
				type: 'loop',
				loop: { source: 's-fetch', path: 'orders' },
			},
			containerIndex: 1,
			outerSteps: [
				{ id: 's-fetch', ability: 'shop/fetch-orders' },
				{ id: 'loop-1', type: 'loop' },
			],
			outerEdges: [
				{ source: 'input', target: 's-fetch' },
				{ source: 's-fetch', target: 'loop-1' },
			],
		},
		abilities: [ fetchOrdersAbility ],
	} );
	assert.deepEqual(
		loopContextTree.items.map( ( i ) => i.path ),
		[ 'item', 'item.id', 'item.total', 'iteration', 'input_count' ]
	);
	assert.ok( loopContextTree.tree.length > 0 );

	const upstreamLoopTree = buildDataFilterSourceTree( {
		upstreamStep: {
			id: 'loop-1',
			type: 'loop',
			steps: [ { id: 'inner-1', ability: 'mail/send' } ],
			edges: [ { source: 'loop', target: 'inner-1' } ],
		},
		abilities: [ sendEmailAbility ],
	} );
	const paths = upstreamLoopTree.items.map( ( i ) => i.path );
	assert.equal( paths.includes( 'results' ), true );
	assert.equal( paths.includes( 'results.*.message_id' ), true );
	assert.equal( paths.includes( 'input_count' ), true );
	assert.equal( paths.includes( 'iteration_count' ), true );
	assert.equal( paths.includes( 'results_count' ), true );
} );

test( 'getTemplateTokenCatalog exposes loop, inner parent, collapsed outer ancestor, and initial inside container; and loop outputs downstream', () => {
	const innerSteps = [
		{ id: 'inner-1', ability: 'mail/send' },
		{ id: 'inner-2', ability: 'audit/record' },
	];
	const innerEdges = [
		{ source: 'loop', target: 'inner-1' },
		{ source: 'inner-1', target: 'inner-2' },
	];
	const container = {
		id: 'loop-1',
		type: 'loop',
		label: 'Notify Orders',
		loop: { source: 's-fetch', path: 'orders' },
		steps: innerSteps,
		edges: innerEdges,
	};
	const outerSteps = [
		{ id: 's-fetch', ability: 'shop/fetch-orders' },
		container,
		{ id: 's-summary', ability: 'audit/record' },
	];
	const outerEdges = [
		{ source: 'input', target: 's-fetch' },
		{ source: 's-fetch', target: 'loop-1' },
		{ source: 'loop-1', target: 's-summary' },
	];
	const abilities = [ fetchOrdersAbility, sendEmailAbility, auditLogAbility ];

	// Inside Loop Container (editing inner-2).
	const innerCatalog = getTemplateTokenCatalog( {
		stepIndex: 1,
		steps: innerSteps,
		edges: innerEdges,
		abilities,
		initialInput: { site_name: 'My Shop' },
		loopContext: {
			container,
			containerId: 'loop-1',
			containerIndex: 1,
			outerSteps,
			outerEdges,
		},
	} );

	const loopGroup = innerCatalog.groups.find(
		( g ) => g.id === 'loop-context'
	);
	assert.ok( loopGroup );
	assert.equal( loopGroup.defaultOpen, true );
	assert.equal( loopGroup.sourcePrefix, 'loop' );
	assert.equal(
		loopGroup.items.some( ( i ) => i.token === '{{loop.item.id}}' ),
		true
	);
	assert.equal(
		loopGroup.items.some( ( i ) => i.token === '{{loop.iteration}}' ),
		true
	);
	assert.equal(
		loopGroup.items.some( ( i ) => i.token === '{{loop.input_count}}' ),
		true
	);

	const innerParentGroup = innerCatalog.groups.find(
		( g ) => g.id === 'step-inner-1'
	);
	assert.ok( innerParentGroup );
	assert.equal( innerParentGroup.defaultOpen, true );
	assert.equal( innerParentGroup.sourcePrefix, 'previous' );
	assert.equal(
		innerParentGroup.items.some(
			( i ) => i.token === '{{previous.message_id}}'
		),
		true
	);

	const outerAncestorGroup = innerCatalog.groups.find(
		( g ) => g.id === 'outer-step-s-fetch'
	);
	assert.ok( outerAncestorGroup );
	assert.equal( outerAncestorGroup.defaultOpen, false );
	assert.equal( outerAncestorGroup.sourcePrefix, 'steps.s-fetch' );
	assert.equal(
		outerAncestorGroup.items.some(
			( i ) => i.token === '{{steps.s-fetch.orders.*.id}}'
		),
		true
	);

	const initialGroup = innerCatalog.groups.find(
		( g ) => g.id === 'initial'
	);
	assert.ok( initialGroup );
	assert.equal( initialGroup.defaultOpen, false );
	assert.equal( initialGroup.sourcePrefix, 'initial' );
	assert.equal(
		initialGroup.items.some(
			( i ) => i.token === '{{initial.site_name}}'
		),
		true
	);

	// Downstream of Loop Container (editing s-summary).
	const downstreamCatalog = getTemplateTokenCatalog( {
		stepIndex: 2,
		steps: outerSteps,
		edges: outerEdges,
		abilities,
		initialInput: { site_name: 'My Shop' },
	} );

	const loopOutGroup = downstreamCatalog.groups.find(
		( g ) => g.id === 'step-loop-1'
	);
	assert.ok( loopOutGroup );
	assert.equal( loopOutGroup.defaultOpen, true );
	assert.equal( loopOutGroup.sourcePrefix, 'previous' );
	const outPaths = loopOutGroup.items.map( ( i ) => i.path );
	assert.equal( outPaths.includes( 'results' ), true );
	assert.equal( outPaths.includes( 'input_count' ), true );
	assert.equal( outPaths.includes( 'iteration_count' ), true );
	assert.equal( outPaths.includes( 'results_count' ), true );
	assert.equal(
		loopOutGroup.items.some(
			( i ) => i.token === '{{previous.results.*.entry_id}}'
		),
		true
	);
} );

test( 'explicit loop_output edges override automatic sinks in graph analysis and output paths', () => {
	const innerIds = [ 'inner-query', 'inner-log' ];
	const rawEdges = [
		{ source: 'loop', target: 'inner-query' },
		{ source: 'inner-query', target: 'inner-log' },
		{ source: 'inner-query', target: 'loop_output' },
	];

	const normalized = normalizeEdges( rawEdges, innerIds, 'loop' );
	assert.equal( normalized.length, 3 );
	assert.equal(
		normalized.some(
			( e ) => e.source === 'inner-query' && e.target === 'loop_output'
		),
		true
	);

	const sorted = topologicalSortSteps( innerIds, normalized, 'loop' );
	assert.equal( sorted.hasCycle, false );
	assert.deepEqual( sorted.sinks, [ 'inner-log' ] );
	assert.deepEqual( sorted.outputSources, [ 'inner-query' ] );
	assert.equal(
		wouldCreateCycle( normalized, 'inner-log', 'loop_output', 'loop' ),
		false
	);

	const container = {
		id: 'loop-explicit',
		type: 'loop',
		steps: [
			{ id: 'inner-query', ability: 'mail/send' },
			{ id: 'inner-log', ability: 'audit/record' },
		],
		edges: normalized,
	};

	const items = buildLoopContainerOutputItems(
		container,
		[ sendEmailAbility, auditLogAbility ],
		'previous'
	);
	const paths = items.map( ( i ) => i.path );
	// Output paths come from inner-query (mail/send -> message_id), NOT inner-log (entry_id).
	assert.equal( paths.includes( 'results.*.message_id' ), true );
	assert.equal( paths.includes( 'results.*.entry_id' ), false );
} );

test( 'pushDownBelowLoopContainers cascades downward pushes, moves nested loop children together, and preserves upstream/side nodes', () => {
	const positions = {
		input: { x: 320, y: 32 },
		's-above': { x: 320, y: 144 },
		'loop-1': { x: 260, y: 288 },
		'inner-1a': { x: 320, y: 420 },
		'inner-1b': { x: 320, y: 580 },
		's-below': { x: 320, y: 620 },
		'loop-2': { x: 260, y: 760 },
		'inner-2a': { x: 320, y: 890 },
		's-side': { x: 960, y: 620 },
	};
	const outerNodeIds = [ 's-above', 'loop-1', 's-below', 'loop-2', 's-side' ];
	const containerRects = new Map( [
		[ 'loop-1', { x: 260, y: 288, width: 340, height: 420 } ], // bottom = 708
		[ 'loop-2', { x: 260, y: 760, width: 340, height: 240 } ], // bottom = 1000
	] );
	const innerIdsByContainer = new Map( [
		[ 'loop-1', [ 'inner-1a', 'inner-1b' ] ],
		[ 'loop-2', [ 'inner-2a' ] ],
	] );
	const sizes = {
		's-above': { width: 228, height: 80 },
		's-below': { width: 228, height: 80 },
		's-side': { width: 228, height: 80 },
	};

	const next = pushDownBelowLoopContainers( {
		positions,
		outerNodeIds,
		grownContainerIds: [ 'loop-1' ],
		containerRects,
		innerIdsByContainer,
		sizes,
		minGapY: 64,
		snapStep: 16,
	} );

	// Upstream and unrelated horizontal-column nodes never move.
	assert.deepEqual( next.input, positions.input );
	assert.deepEqual( next[ 's-above' ], positions[ 's-above' ] );
	assert.deepEqual( next[ 's-side' ], positions[ 's-side' ] );
	assert.deepEqual( next[ 'loop-1' ], positions[ 'loop-1' ] );
	assert.deepEqual( next[ 'inner-1a' ], positions[ 'inner-1a' ] );

	// s-below clears loop-1 bottom (708 + 64 = 772 -> snapped up to 784).
	assert.equal( next[ 's-below' ].y, 784 );

	// loop-2 cascades below s-below (784 + 80 + 64 = 928) AND inner-2a shifts by the exact same delta.
	const loop2Delta = next[ 'loop-2' ].y - positions[ 'loop-2' ].y;
	assert.equal( next[ 'loop-2' ].y, 928 );
	assert.equal( loop2Delta, 168 );
	assert.equal( next[ 'inner-2a' ].y, positions[ 'inner-2a' ].y + loop2Delta );

	// Re-running with updated rects is a strict no-op (returns original reference).
	const updatedRects = new Map( [
		[ 'loop-1', { x: 260, y: 288, width: 340, height: 420 } ],
		[
			'loop-2',
			{ x: 260, y: next[ 'loop-2' ].y, width: 340, height: 240 },
		],
	] );
	const secondPass = pushDownBelowLoopContainers( {
		positions: next,
		outerNodeIds,
		grownContainerIds: [ 'loop-1' ],
		containerRects: updatedRects,
		innerIdsByContainer,
		sizes,
		minGapY: 64,
		snapStep: 16,
	} );
	assert.equal( secondPass, next );
} );
