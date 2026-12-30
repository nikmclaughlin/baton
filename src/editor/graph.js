/**
 * Definition ↔ structural DAG graph helpers for Baton Studio.
 *
 * Pure functions (zero React / WordPress runtime globals) so they can be
 * unit-tested directly in Node as well as bundled into Canvas, Inspector,
 * Stack View, and Schema validation.
 */

/** Max chars for a stable step id (mirrors PHP sanitize_definition cap). */
export const STEP_ID_MAX = 40;

const DANGEROUS_STEP_IDS = new Set( [
	'__proto__',
	'constructor',
	'prototype',
] );

/**
 * Normalize a stable step id: lowercase, [-_a-z0-9], capped at 40 chars,
 * rejecting JavaScript prototype-chain hazard names.
 *
 * @param {string} raw Raw id string.
 * @return {string} Empty string if unusable.
 */
export function sanitizeStepId( raw ) {
	if ( typeof raw !== 'string' ) {
		return '';
	}
	const clean = raw
		.toLowerCase()
		.replace( /[^-_a-z0-9]/g, '' )
		.slice( 0, STEP_ID_MAX );
	return DANGEROUS_STEP_IDS.has( clean ) ? '' : clean;
}

/**
 * Derive stable, unique node ids for the current steps array.
 * Mirrors PHP `Baton_Workflow_Graph::resolve_step_ids()`.
 *
 * @param {Object[]} steps         Definition steps.
 * @param {string[]} [reservedIds] Node ids reserved by enclosing/sibling scopes.
 * @return {string[]} Ordered node ids matching each step index.
 */
export function resolveStepNodeIds( steps, reservedIds = [] ) {
	const safeSteps = Array.isArray( steps ) ? steps : [];
	const used = new Set( [ 'input', 'loop', 'loop_output' ] );
	( Array.isArray( reservedIds ) ? reservedIds : [] ).forEach( ( r ) => {
		if ( typeof r === 'string' && r ) {
			used.add( r );
		}
	} );
	return safeSteps.map( ( step, index ) => {
		const stable = sanitizeStepId( step?.id );
		let id;
		if ( stable && ! used.has( stable ) ) {
			id = stable;
		} else {
			id = `step-${ index }`;
			let suffix = 1;
			while ( used.has( id ) ) {
				id = `step-${ index }-${ suffix }`;
				suffix += 1;
			}
		}
		used.add( id );
		return id;
	} );
}

/**
 * Derive default linear edges from a list of step node ids (<entry> -> step0 -> step1...).
 *
 * @param {string[]} stepNodeIds           Ordered step node ids.
 * @param {string}   [entryNodeId='input'] Entry node id ('input' or 'loop').
 * @return {Array<{ id: string, source: string, target: string }>}
 */
export function defaultLinearEdges( stepNodeIds, entryNodeId = 'input' ) {
	const safeIds = Array.isArray( stepNodeIds ) ? stepNodeIds : [];
	const edges = [];
	let prev = entryNodeId;
	safeIds.forEach( ( nodeId ) => {
		edges.push( {
			id: `edge-${ prev }-to-${ nodeId }`,
			source: prev,
			target: nodeId,
		} );
		prev = nodeId;
	} );
	return edges;
}

/**
 * Normalize a definition's `edges` array against valid step node ids.
 *
 * If `rawEdges` is an array (persisted DAG), sanitizes and deduplicates it
 * (preserving an explicit empty array for disconnected nodes). If absent,
 * infers the legacy linear chain for 100% backward compatibility.
 *
 * @param {Array|null|undefined} rawEdges              Persisted edges or undefined.
 * @param {string[]}             stepNodeIds           Resolved step node ids.
 * @param {string}               [entryNodeId='input'] Entry node id ('input' or 'loop').
 * @return {Array<{ id: string, source: string, target: string }>}
 */
export function normalizeEdges( rawEdges, stepNodeIds, entryNodeId = 'input' ) {
	if ( ! Array.isArray( rawEdges ) ) {
		return defaultLinearEdges( stepNodeIds, entryNodeId );
	}

	const validTargets = new Set( stepNodeIds );
	if ( 'loop' === entryNodeId ) {
		validTargets.add( 'loop_output' );
	}
	const validSources = new Set( [ entryNodeId, ...stepNodeIds ] );
	const seen = new Set();
	const clean = [];

	rawEdges.forEach( ( edge ) => {
		if ( ! edge || typeof edge !== 'object' ) {
			return;
		}
		const source = sanitizeStepId( edge.source );
		const target = sanitizeStepId( edge.target );
		if (
			! source ||
			! target ||
			source === target ||
			! validSources.has( source ) ||
			! validTargets.has( target )
		) {
			return;
		}
		const pair = `${ source }->${ target }`;
		if ( seen.has( pair ) ) {
			return;
		}
		seen.add( pair );
		clean.push( {
			id: `edge-${ source }-to-${ target }`,
			source,
			target,
		} );
	} );

	return clean;
}

/**
 * Determine whether adding directed edge (source -> target) to `edges`
 * would introduce a cycle.
 *
 * @param {Array<{ source: string, target: string }>} edges                 Existing edges.
 * @param {string}                                    source                Candidate source node id.
 * @param {string}                                    target                Candidate target node id.
 * @param {string}                                    [entryNodeId='input'] Entry node id.
 * @return {boolean}
 */
export function wouldCreateCycle(
	edges,
	source,
	target,
	entryNodeId = 'input'
) {
	if ( ! source || ! target ) {
		return false;
	}
	if ( source === target ) {
		return true;
	}
	if (
		entryNodeId === source ||
		entryNodeId === target ||
		'loop_output' === source ||
		'loop_output' === target
	) {
		return false;
	}

	const adjacency = new Map();
	( Array.isArray( edges ) ? edges : [] ).forEach( ( edge ) => {
		if (
			! edge?.source ||
			! edge?.target ||
			entryNodeId === edge.source ||
			'loop_output' === edge.target
		) {
			return;
		}
		if ( ! adjacency.has( edge.source ) ) {
			adjacency.set( edge.source, [] );
		}
		adjacency.get( edge.source ).push( edge.target );
	} );

	const visited = new Set( [ target ] );
	const stack = [ target ];

	while ( stack.length > 0 ) {
		const current = stack.pop();
		const nexts = adjacency.get( current ) || [];
		for ( let i = 0; i < nexts.length; i++ ) {
			const next = nexts[ i ];
			if ( next === source ) {
				return true;
			}
			if ( ! visited.has( next ) ) {
				visited.add( next );
				stack.push( next );
			}
		}
	}

	return false;
}

/**
 * Compute the set of node ids that would create a cycle if connected to
 * `(fromNodeId, fromSide)` in a single O(N + E) traversal, enabling O(1)
 * per-port cycle checks during wire-connect drags.
 *
 * @param {Array<{ source: string, target: string }>} edges                 Existing edges.
 * @param {string}                                    fromNodeId            Drag origin node id.
 * @param {'in' | 'out'}                              fromSide              Drag origin port side.
 * @param {string}                                    [entryNodeId='input'] Entry node id.
 * @return {Set<string>} Node ids whose connection would form a cycle.
 */
export function getCycleBlockingNodeIds(
	edges,
	fromNodeId,
	fromSide,
	entryNodeId = 'input'
) {
	const blocked = new Set();
	if (
		! fromNodeId ||
		entryNodeId === fromNodeId ||
		'loop_output' === fromNodeId
	) {
		return blocked;
	}

	blocked.add( fromNodeId );

	const adjacency = new Map();
	( Array.isArray( edges ) ? edges : [] ).forEach( ( edge ) => {
		if (
			! edge?.source ||
			! edge?.target ||
			entryNodeId === edge.source ||
			'loop_output' === edge.target
		) {
			return;
		}
		const key = 'out' === fromSide ? edge.target : edge.source;
		const val = 'out' === fromSide ? edge.source : edge.target;
		if ( ! adjacency.has( key ) ) {
			adjacency.set( key, [] );
		}
		adjacency.get( key ).push( val );
	} );

	const stack = [ fromNodeId ];
	while ( stack.length > 0 ) {
		const current = stack.pop();
		const nexts = adjacency.get( current ) || [];
		for ( let i = 0; i < nexts.length; i += 1 ) {
			const next = nexts[ i ];
			if ( ! blocked.has( next ) ) {
				blocked.add( next );
				stack.push( next );
			}
		}
	}

	return blocked;
}

/**
 * Precompute shared O(N + E) structural graph lookups for a workflow or loop body.
 *
 * @param {Object[]}             steps                 Workflow or loop steps array.
 * @param {Array|null|undefined} edges                 Edges array (or null/undefined for linear).
 * @param {string}               [entryNodeId='input'] Entry node id ('input' or 'loop').
 * @param {string[]}             [reservedIds=[]]      Additional reserved ids.
 * @return {Object} Precomputed structural graph index.
 */
export function buildGraphIndex(
	steps,
	edges,
	entryNodeId = 'input',
	reservedIds = []
) {
	const safeSteps = Array.isArray( steps ) ? steps : [];
	const stepNodeIds = resolveStepNodeIds( safeSteps, reservedIds );
	const stepIndexById = new Map();
	const incomingByTarget = new Map();
	const incomingSourceSets = new Map();
	const outgoingBySource = new Map();

	outgoingBySource.set( entryNodeId, [] );
	stepNodeIds.forEach( ( id, idx ) => {
		stepIndexById.set( id, idx );
		incomingByTarget.set( id, [] );
		incomingSourceSets.set( id, new Set() );
		outgoingBySource.set( id, [] );
	} );

	const normalizedEdges = normalizeEdges( edges, stepNodeIds, entryNodeId );
	const edgeSet = new Set();

	normalizedEdges.forEach( ( edge ) => {
		edgeSet.add( `${ edge.source }->${ edge.target }` );
		if ( incomingByTarget.has( edge.target ) ) {
			incomingByTarget.get( edge.target ).push( edge );
			incomingSourceSets.get( edge.target ).add( edge.source );
		}
		if ( outgoingBySource.has( edge.source ) ) {
			outgoingBySource.get( edge.source ).push( edge );
		}
	} );

	const graphInfo = topologicalSortSteps(
		stepNodeIds,
		normalizedEdges,
		entryNodeId
	);

	return {
		stepNodeIds,
		stepIndexById,
		normalizedEdges,
		graphInfo,
		incomingByTarget,
		incomingSourceSets,
		outgoingBySource,
		edgeSet,
	};
}

/**
 * Determine whether the current edge set differs from the sequential linear chain.
 *
 * @param {string[]} stepNodeIds           Ordered step node ids.
 * @param {Array}    edges                 Current edges.
 * @param {string}   [entryNodeId='input'] Entry node id.
 * @return {boolean}
 */
export function isNonLinearGraph( stepNodeIds, edges, entryNodeId = 'input' ) {
	const linear = defaultLinearEdges( stepNodeIds, entryNodeId );
	const expected = new Set(
		linear.map( ( e ) => `${ e.source }->${ e.target }` )
	);
	const actual = new Set();
	const list = Array.isArray( edges ) ? edges : [];

	for ( let i = 0; i < list.length; i += 1 ) {
		const e = list[ i ];
		if ( ! e || typeof e !== 'object' || ! e.source || ! e.target ) {
			return true;
		}
		const pair = `${ e.source }->${ e.target }`;
		if ( ! expected.has( pair ) ) {
			return true;
		}
		actual.add( pair );
	}

	return actual.size !== expected.size;
}

/**
 * Analyze a workflow DAG using Kahn's algorithm with definition-order
 * tie-breaking (mirrors PHP `Baton_Workflow_Graph::analyze()`).
 *
 * @param {string[]}                                  stepNodeIds           Resolved step node ids.
 * @param {Array<{ source: string, target: string }>} edges                 Current edges.
 * @param {string}                                    [entryNodeId='input'] Entry node id ('input' or 'loop').
 * @return {Object} Topological sort & structural metadata.
 */
export function topologicalSortSteps(
	stepNodeIds,
	edges,
	entryNodeId = 'input'
) {
	const safeIds = Array.isArray( stepNodeIds ) ? stepNodeIds : [];
	const safeEdges = Array.isArray( edges ) ? edges : [];
	const indexById = new Map();
	const parentsByStep = Object.create( null );
	const childrenByStep = Object.create( null );
	const inDegree = Object.create( null );
	const hasInputEdge = Object.create( null );
	const outputSourceSet = new Set();

	safeIds.forEach( ( id, idx ) => {
		indexById.set( id, idx );
		parentsByStep[ id ] = [];
		childrenByStep[ id ] = [];
		inDegree[ id ] = 0;
		hasInputEdge[ id ] = false;
	} );

	const seen = new Set();
	safeEdges.forEach( ( edge ) => {
		if ( ! edge?.source || ! edge?.target || edge.source === edge.target ) {
			return;
		}
		const pair = `${ edge.source }->${ edge.target }`;
		if ( seen.has( pair ) ) {
			return;
		}
		seen.add( pair );

		if ( 'loop' === entryNodeId && 'loop_output' === edge.target ) {
			if ( indexById.has( edge.source ) ) {
				outputSourceSet.add( edge.source );
			}
			return;
		}

		if ( ! indexById.has( edge.target ) ) {
			return;
		}

		if ( entryNodeId === edge.source ) {
			hasInputEdge[ edge.target ] = true;
			return;
		}

		if ( ! indexById.has( edge.source ) ) {
			return;
		}

		childrenByStep[ edge.source ].push( edge.target );
		parentsByStep[ edge.target ].push( edge.source );
		inDegree[ edge.target ] += 1;
	} );

	// Wave-ordered (breadth-first) Kahn's algorithm with smallest definition
	// index as deterministic tie-breaker within each wave, so sibling branches
	// at depth k execute together before depth k+1 (matching canvas layers & PHP).
	let wave = [];
	safeIds.forEach( ( id ) => {
		if ( inDegree[ id ] === 0 ) {
			wave.push( indexById.get( id ) );
		}
	} );

	const order = [];
	const orderedIndices = [];

	while ( wave.length > 0 ) {
		wave.sort( ( a, b ) => a - b );
		const nextWave = [];

		wave.forEach( ( nextIdx ) => {
			const currentId = safeIds[ nextIdx ];
			order.push( currentId );
			orderedIndices.push( nextIdx );

			childrenByStep[ currentId ].forEach( ( childId ) => {
				inDegree[ childId ] -= 1;
				if ( inDegree[ childId ] === 0 ) {
					nextWave.push( indexById.get( childId ) );
				}
			} );
		} );

		wave = nextWave;
	}

	const hasCycle = order.length !== safeIds.length;
	const topoPos = new Map();
	order.forEach( ( id, pos ) => topoPos.set( id, pos ) );

	// Sort each step's parents deterministically by topological order.
	Object.keys( parentsByStep ).forEach( ( id ) => {
		if ( parentsByStep[ id ].length > 1 ) {
			parentsByStep[ id ].sort( ( a, b ) => {
				const ra = topoPos.has( a )
					? topoPos.get( a )
					: 1000000 + ( indexById.get( a ) ?? 0 );
				const rb = topoPos.has( b )
					? topoPos.get( b )
					: 1000000 + ( indexById.get( b ) ?? 0 );
				return ra - rb;
			} );
		}
	} );

	const scanOrder = hasCycle ? safeIds : order;
	const roots = [];
	const disconnected = [];
	const sinks = [];
	const outputSources = [];

	scanOrder.forEach( ( id ) => {
		if ( parentsByStep[ id ].length === 0 ) {
			roots.push( id );
			if ( ! hasInputEdge[ id ] ) {
				disconnected.push( id );
			}
		}
		if ( childrenByStep[ id ].length === 0 ) {
			sinks.push( id );
		}
		if ( outputSourceSet.has( id ) ) {
			outputSources.push( id );
		}
	} );

	return {
		hasCycle,
		order: hasCycle ? [] : order,
		orderedIndices: hasCycle
			? safeIds.map( ( _, idx ) => idx )
			: orderedIndices,
		parentsByStep,
		childrenByStep,
		hasInputEdge,
		roots,
		disconnected,
		sinks,
		outputSources,
		isLinear: ! isNonLinearGraph( safeIds, safeEdges, entryNodeId ),
	};
}

/**
 * Mapping `source` value corresponding to an incoming edge's source node id.
 *
 * @param {string} edgeSource Edge source node id ('input', 'loop', or step node id).
 * @return {string} 'initial' for 'input', 'loop' for 'loop', otherwise the step node id.
 */
export function mappingSourceForEdge( edgeSource ) {
	if ( 'input' === edgeSource ) {
		return 'initial';
	}
	if ( 'loop' === edgeSource ) {
		return 'loop';
	}
	return edgeSource;
}

/**
 * Resolve which incoming edge source node id a mapping row corresponds to.
 *
 * Handles explicit `<step_id>`, `'initial'`, `'loop'`, and legacy `'previous'` sources.
 *
 * @param {Object}   mapping               Mapping row.
 * @param {number}   targetStepIndex       0-based index of target step.
 * @param {string[]} stepNodeIds           Resolved step node ids.
 * @param {Array}    incomingEdges         Edges whose target is the target step.
 * @param {string}   [entryNodeId='input'] Entry node id ('input' or 'loop').
 * @return {string|null} Node id ('input', 'loop', or step id) or null if unresolvable.
 */
export function resolveMappingSourceNodeId(
	mapping,
	targetStepIndex,
	stepNodeIds,
	incomingEdges,
	entryNodeId = 'input'
) {
	const rawSource = typeof mapping?.source === 'string' ? mapping.source : '';

	if ( 'initial' === rawSource ) {
		return 'input';
	}

	if ( 'loop' === rawSource ) {
		return 'loop';
	}

	if ( '' === rawSource && targetStepIndex === 0 ) {
		return entryNodeId;
	}

	if ( 'previous' !== rawSource && '' !== rawSource ) {
		return rawSource;
	}

	// Legacy 'previous' source: resolve to the incoming step edge when present,
	// preferring the sole parent or the immediately preceding step in linear order.
	const incomingStepSources = ( incomingEdges || [] )
		.map( ( e ) => e.source )
		.filter( ( src ) => src && entryNodeId !== src );

	if ( incomingStepSources.length === 1 ) {
		return incomingStepSources[ 0 ];
	}

	const prevIndexId =
		targetStepIndex > 0 ? stepNodeIds[ targetStepIndex - 1 ] : null;
	if ( prevIndexId && incomingStepSources.includes( prevIndexId ) ) {
		return prevIndexId;
	}

	if ( incomingStepSources.length > 0 ) {
		return incomingStepSources[ incomingStepSources.length - 1 ];
	}

	return prevIndexId || ( 'loop' === entryNodeId ? 'loop' : null );
}

/**
 * Check whether a mapping row on a target step belongs to the edge
 * `(edgeSource -> targetStep)`.
 *
 * @param {Object}   mapping               Mapping row.
 * @param {string}   edgeSource            Source node id of the edge ('input' or step id).
 * @param {number}   targetStepIndex       Target step index.
 * @param {string[]} stepNodeIds           Resolved step node ids.
 * @param {Array}    incomingEdges         All incoming edges into target step.
 * @param {string}   [entryNodeId='input'] Entry node id ('input' or 'loop').
 * @return {boolean}
 */
export function mappingBelongsToEdge(
	mapping,
	edgeSource,
	targetStepIndex,
	stepNodeIds,
	incomingEdges,
	entryNodeId = 'input'
) {
	const resolved = resolveMappingSourceNodeId(
		mapping,
		targetStepIndex,
		stepNodeIds,
		incomingEdges,
		entryNodeId
	);
	return resolved === edgeSource;
}

/**
 * Filter a target step's `input_mappings` to only rows belonging to a single
 * incoming edge `(edgeSource -> targetStep)`.
 *
 * @param {Array}    mappings              Target step's full input_mappings array.
 * @param {string}   edgeSource            Edge source node id.
 * @param {number}   targetStepIndex       Target step index.
 * @param {string[]} stepNodeIds           Resolved step node ids.
 * @param {Array}    incomingEdges         Incoming edges into target step.
 * @param {string}   [entryNodeId='input'] Entry node id ('input' or 'loop').
 * @return {Array}
 */
export function mappingsForEdge(
	mappings,
	edgeSource,
	targetStepIndex,
	stepNodeIds,
	incomingEdges,
	entryNodeId = 'input'
) {
	return ( mappings || [] ).filter( ( row ) =>
		mappingBelongsToEdge(
			row,
			edgeSource,
			targetStepIndex,
			stepNodeIds,
			incomingEdges,
			entryNodeId
		)
	);
}

/**
 * Replace only the mapping rows belonging to edge `(edgeSource -> targetStep)`
 * while preserving mappings from all other incoming fan-in edges untouched.
 *
 * @param {Array}    allMappings           Target step's current full input_mappings.
 * @param {Array}    nextEdgeRows          Sanitized rows for this edge.
 * @param {string}   edgeSource            Edge source node id.
 * @param {number}   targetStepIndex       Target step index.
 * @param {string[]} stepNodeIds           Resolved step node ids.
 * @param {Array}    incomingEdges         Incoming edges into target step.
 * @param {string}   [entryNodeId='input'] Entry node id ('input' or 'loop').
 * @return {Array} Updated full input_mappings array for the target step.
 */
export function replaceMappingsForEdge(
	allMappings,
	nextEdgeRows,
	edgeSource,
	targetStepIndex,
	stepNodeIds,
	incomingEdges,
	entryNodeId = 'input'
) {
	const sourceTag = mappingSourceForEdge( edgeSource );
	const keptOther = ( allMappings || [] ).filter(
		( row ) =>
			! mappingBelongsToEdge(
				row,
				edgeSource,
				targetStepIndex,
				stepNodeIds,
				incomingEdges,
				entryNodeId
			)
	);
	const taggedNext = ( nextEdgeRows || [] ).map( ( row ) => ( {
		...row,
		source: sourceTag,
	} ) );
	return [ ...keptOther, ...taggedNext ];
}

/**
 * Detect target-property collisions across multiple incoming edges on a step
 * (e.g. two fan-in parents mapping into the same target field).
 *
 * @param {Array}    mappings        Step's full input_mappings array.
 * @param {number}   targetStepIndex Step index.
 * @param {string[]} stepNodeIds     Resolved step node ids.
 * @param {Array}    incomingEdges   Incoming edges into the step.
 * @param {boolean}  [isScalar]      Whether the target ability expects a scalar input.
 * @return {Array<{ target: string, sources: string[] }>}
 */
export function findMappingTargetCollisions(
	mappings,
	targetStepIndex,
	stepNodeIds,
	incomingEdges,
	isScalar = false
) {
	const sourcesByTarget = new Map();

	( mappings || [] ).forEach( ( row ) => {
		if ( ! row || ! row.path ) {
			return;
		}
		const target = isScalar ? '' : ( row.target || '' ).trim();
		if ( ! isScalar && ! target ) {
			return;
		}
		const sourceId = resolveMappingSourceNodeId(
			row,
			targetStepIndex,
			stepNodeIds,
			incomingEdges
		);
		if ( ! sourceId ) {
			return;
		}
		if ( ! sourcesByTarget.has( target ) ) {
			sourcesByTarget.set( target, new Set() );
		}
		sourcesByTarget.get( target ).add( sourceId );
	} );

	const collisions = [];
	sourcesByTarget.forEach( ( sourceSet, target ) => {
		if ( sourceSet.size > 1 ) {
			collisions.push( {
				target,
				sources: Array.from( sourceSet ),
			} );
		}
	} );

	return collisions;
}

/**
 * Prune orphaned `input_mappings` across all steps after edges or steps are
 * removed. Keeps any mapping whose resolved source is still an incoming edge
 * into that step.
 *
 * @param {Object[]}         steps                    Current steps array.
 * @param {string[]}         stepNodeIds              Resolved step node ids.
 * @param {Array}            edges                    Current edges array.
 * @param {string}           [entryNodeId='input']    Entry node id ('input' or 'loop').
 * @param {Set<string>|null} [allowedExternalSources] Optional set of outer source node ids permitted in inner mappings.
 * @return {Object[]} Steps array (original reference if nothing changed).
 */
export function pruneOrphanedMappings(
	steps,
	stepNodeIds,
	edges,
	entryNodeId = 'input',
	allowedExternalSources = null
) {
	if ( ! Array.isArray( steps ) ) {
		return [];
	}
	const safeIds = Array.isArray( stepNodeIds ) ? stepNodeIds : [];
	const safeEdges = Array.isArray( edges ) ? edges : [];
	const incomingSourcesByTarget = new Map();
	safeIds.forEach( ( id ) => incomingSourcesByTarget.set( id, new Set() ) );

	safeEdges.forEach( ( edge ) => {
		if ( edge?.target && incomingSourcesByTarget.has( edge.target ) ) {
			incomingSourcesByTarget.get( edge.target ).add( edge.source );
		}
	} );

	let changed = false;
	const nextSteps = steps.map( ( step, idx ) => {
		const mappings = step?.input_mappings;
		if ( ! Array.isArray( mappings ) || mappings.length === 0 ) {
			return step;
		}

		const targetId = safeIds[ idx ];
		const incomingSet =
			incomingSourcesByTarget.get( targetId ) || new Set();
		const incomingEdges = safeEdges.filter(
			( e ) => e?.target === targetId
		);

		const kept = mappings.filter( ( row ) => {
			const resolved = resolveMappingSourceNodeId(
				row,
				idx,
				safeIds,
				incomingEdges,
				entryNodeId
			);
			if ( ! resolved ) {
				return false;
			}
			if ( incomingSet.has( resolved ) ) {
				return true;
			}
			if (
				allowedExternalSources &&
				allowedExternalSources.has( resolved )
			) {
				return true;
			}
			return false;
		} );

		if ( kept.length === mappings.length ) {
			return step;
		}

		changed = true;
		return {
			...step,
			input_mappings: kept,
		};
	} );

	return changed ? nextSteps : steps;
}

/**
 * Locate any outer step/container or inner loop step by its node id.
 *
 * @param {Array}  steps  Outer workflow steps array.
 * @param {string} stepId Target node id.
 * @return {Object|null} Location descriptor or null when not found.
 */
export function findStepLocation( steps, stepId ) {
	if ( ! Array.isArray( steps ) || ! stepId ) {
		return null;
	}
	const outerIds = resolveStepNodeIds( steps );
	const reserved = [ ...outerIds ];

	for ( let i = 0; i < steps.length; i += 1 ) {
		const step = steps[ i ];
		const id = outerIds[ i ];
		if ( id === stepId ) {
			return {
				scope: 'outer',
				index: i,
				id,
				step,
			};
		}
		if ( step && step.type === 'loop' && Array.isArray( step.steps ) ) {
			const innerIds = resolveStepNodeIds( step.steps, reserved );
			innerIds.forEach( ( iid ) => reserved.push( iid ) );
			for ( let j = 0; j < step.steps.length; j += 1 ) {
				if ( innerIds[ j ] === stepId ) {
					return {
						scope: 'inner',
						containerIndex: i,
						containerId: id,
						container: step,
						innerIndex: j,
						id: innerIds[ j ],
						step: step.steps[ j ],
					};
				}
			}
		}
	}
	return null;
}

/**
 * Compute vertical auto-layout for a linear chain.
 *
 * @param {number} stepCount Number of ability steps.
 * @return {Object} Map of node id to { x, y }.
 */
export function autoLayout( stepCount ) {
	const layout = { input: { x: 40, y: 20 } };
	for ( let i = 0; i < stepCount; i++ ) {
		layout[ `step-${ i }` ] = { x: 40, y: 120 * ( i + 1 ) };
	}
	return layout;
}

/**
 * Resolve node positions: saved layout for ids present in the definition,
 * auto-layout fallback for the rest.
 *
 * @param {object[]} steps         Definition steps.
 * @param {Object}   [savedLayout] Saved _baton_editor_layout map.
 * @return {Object} Map of node id to { x, y }.
 */
export function resolveLayout( steps, savedLayout ) {
	const nodeIds = resolveStepNodeIds( steps );
	const positions = { input: { x: 40, y: 20 } };
	nodeIds.forEach( ( id, index ) => {
		positions[ id ] = { x: 40, y: 120 * ( index + 1 ) };
	} );

	if (
		! savedLayout ||
		typeof savedLayout !== 'object' ||
		Array.isArray( savedLayout )
	) {
		return positions;
	}

	const isValidPosition = ( position ) =>
		Boolean(
			position &&
			Number.isFinite( position.x ) &&
			Number.isFinite( position.y )
		);

	if ( isValidPosition( savedLayout.input ) ) {
		positions.input = {
			x: savedLayout.input.x,
			y: savedLayout.input.y,
		};
	}

	nodeIds.forEach( ( id, index ) => {
		if ( DANGEROUS_STEP_IDS.has( id ) ) {
			return;
		}
		const hasOwn = Object.prototype.hasOwnProperty;
		const fallbackKey = `step-${ index }`;
		let saved;
		if ( hasOwn.call( savedLayout, id ) ) {
			saved = savedLayout[ id ];
		} else if ( hasOwn.call( savedLayout, fallbackKey ) ) {
			saved = savedLayout[ fallbackKey ];
		}
		if ( isValidPosition( saved ) ) {
			positions[ id ] = { x: saved.x, y: saved.y };
		}

		const step = steps[ index ];
		if ( step && step.type === 'loop' && Array.isArray( step.steps ) ) {
			const innerIds = resolveStepNodeIds( step.steps, nodeIds );
			innerIds.forEach( ( innerId, innerIdx ) => {
				if ( DANGEROUS_STEP_IDS.has( innerId ) ) {
					return;
				}
				if (
					hasOwn.call( savedLayout, innerId ) &&
					isValidPosition( savedLayout[ innerId ] )
				) {
					positions[ innerId ] = {
						x: savedLayout[ innerId ].x,
						y: savedLayout[ innerId ].y,
					};
				} else {
					positions[ innerId ] = {
						x: positions[ id ].x + 24 + innerIdx * 260,
						y: positions[ id ].y + 56,
					};
				}
			} );
		}
	} );

	return positions;
}

/**
 * Find the runner report step for a node, preferring `step_id` match
 * (accurate regardless of topological execution order) with fallback to
 * numeric `index`.
 *
 * @param {Object|null} runReport Workflow_Runner report ({success, steps}).
 * @param {string}      stepId    Step node id.
 * @param {number}      stepIndex Definition step array index.
 * @return {Object|null} Matching report step, or null when it did not run.
 */
export function runStepForNode( runReport, stepId, stepIndex ) {
	if ( ! runReport ) {
		return null;
	}
	const reportSteps = runReport.steps || [];
	if ( stepId ) {
		for ( let i = 0; i < reportSteps.length; i++ ) {
			if ( reportSteps[ i ]?.step_id === stepId ) {
				return reportSteps[ i ];
			}
		}
	}
	for ( let i = 0; i < reportSteps.length; i++ ) {
		if ( Number( reportSteps[ i ]?.index ) === stepIndex ) {
			return reportSteps[ i ];
		}
	}
	return null;
}
