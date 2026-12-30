/**
 * Pure JSON Schema form introspection, immutable nested input updates, and
 * wire-aware pre-run validation for Baton step static inputs.
 *
 * Intentionally free of React / WordPress runtime globals so it can be unit
 * tested directly in Node as well as bundled into the Studio editor.
 */

import { DANGEROUS_KEYS, getAbility } from './utils.js';
import {
	buildGraphIndex,
	findMappingTargetCollisions,
	normalizeEdges,
	resolveMappingSourceNodeId,
	resolveStepNodeIds,
	topologicalSortSteps,
} from './graph.js';

export const MAX_SCHEMA_DEPTH = 5;

const MULTILINE_KEY_HINT =
	/(^|_|-)(content|body|message|description|summary|prompt|template|html|markdown|notes|text|bio)$/i;

/**
 * Matches prefix-scoped Baton template tokens (`{{previous.<path>}}`,
 * `{{initial.<path>}}`, `{{loop.<path>}}`, `{{steps.<step_id>.<path>}}`,
 * or `{{steps.<step_id>}}`) with an optional leading backslash escape (`\{{...}}`).
 * Mirrors PHP `Baton_Input_Mapper::TEMPLATE_TOKEN_PATTERN`.
 */
export const TEMPLATE_TOKEN_PATTERN =
	/(\\)?\{\{\s*(previous|initial|steps|loop)\.([a-zA-Z0-9_*-]+(?:\.[a-zA-Z0-9_*-]+)*)\s*\}\}/g;

/**
 * Check whether a string contains at least one unescaped valid Baton template
 * token (`{{previous.*}}`, `{{initial.*}}`, or `{{steps.*}}`).
 *
 * @param {*} value Candidate value.
 * @return {boolean}
 */
export function hasTemplateTokens( value ) {
	if ( typeof value !== 'string' || ! value.includes( '{{' ) ) {
		return false;
	}
	TEMPLATE_TOKEN_PATTERN.lastIndex = 0;
	let match = TEMPLATE_TOKEN_PATTERN.exec( value );
	while ( match ) {
		if ( ! match[ 1 ] ) {
			TEMPLATE_TOKEN_PATTERN.lastIndex = 0;
			return true;
		}
		match = TEMPLATE_TOKEN_PATTERN.exec( value );
	}
	TEMPLATE_TOKEN_PATTERN.lastIndex = 0;
	return false;
}

/**
 * Check whether a non-empty static or templated field value will be
 * overridden at run time by an incoming Data Filter mapping.
 *
 * Returns false for:
 * - Unwired fields, or legacy `use_previous_output` pass-through (where static wins).
 * - Scalar-input abilities (where static scalar input overrides a scalar mapping).
 * - Empty/unset static values (e.g. default `""` placeholder on a wired field).
 *
 * @param {Object}      params
 * @param {*}           params.value      Current static field value.
 * @param {boolean}     params.hasKey     Whether the field key exists in step.input.
 * @param {Object|null} params.wire       Matched incoming wire descriptor (if any).
 * @param {boolean}     [params.isScalar] Whether the ability expects scalar input.
 * @return {boolean}
 */
export function isFieldOverriddenByWire( {
	value,
	hasKey,
	wire,
	isScalar = false,
} ) {
	if ( ! wire || wire.isLegacyPrevious || isScalar ) {
		return false;
	}
	if ( ! hasKey || value === undefined || value === null ) {
		return false;
	}
	if ( typeof value === 'string' ) {
		return hasTemplateTokens( value ) || value.trim() !== '';
	}
	if ( typeof value === 'number' ) {
		return Number.isFinite( value );
	}
	if ( typeof value === 'boolean' ) {
		return true;
	}
	if ( Array.isArray( value ) ) {
		return value.length > 0;
	}
	if ( isPlainObject( value ) ) {
		return Object.keys( value ).length > 0;
	}
	return false;
}

/**
 * Whether a JSON Schema property & classified field spec represent a freeform
 * string control eligible for Baton string templating (excludes `enum`,
 * `const`, and runner-filled `x-baton: context` fields).
 *
 * @param {Object|null} propSchema Property JSON Schema.
 * @param {Object|null} fieldSpec  Output of classifyField().
 * @return {boolean}
 */
export function isTemplatableStringField( propSchema, fieldSpec ) {
	if ( ! fieldSpec || fieldSpec.kind !== 'string' ) {
		return false;
	}
	if ( isPlainObject( propSchema ) ) {
		if ( isContextProperty( propSchema ) ) {
			return false;
		}
		if ( isPrimitiveEnum( propSchema.enum ) ) {
			return false;
		}
		if ( propSchema.const !== undefined ) {
			return false;
		}
	}
	return true;
}

/**
 * Recursively extract dot paths from a live JSON object (such as workflow
 * `initial_input`) for populating the template token picker.
 *
 * @param {*}      value  Plain JSON object.
 * @param {string} prefix Current dot-path prefix.
 * @param {number} depth  Current recursion depth.
 * @return {Array<{ path: string, type: string }>}
 */
export function extractObjectPaths( value, prefix = '', depth = 0 ) {
	if ( depth >= MAX_SCHEMA_DEPTH || ! isPlainObject( value ) ) {
		return [];
	}

	const paths = [];
	Object.keys( value ).forEach( ( key ) => {
		if ( ! key ) {
			return;
		}
		const fullPath = prefix ? `${ prefix }.${ key }` : key;
		const item = value[ key ];

		if ( Array.isArray( item ) ) {
			paths.push( { path: fullPath, type: 'array' } );
			if (
				item.length > 0 &&
				isPlainObject( item[ 0 ] ) &&
				depth + 1 < MAX_SCHEMA_DEPTH
			) {
				const nested = extractObjectPaths( item[ 0 ], '', depth + 1 );
				nested.forEach( ( child ) => {
					paths.push( {
						path: `${ fullPath }.0.${ child.path }`,
						type: child.type,
					} );
				} );
				nested.forEach( ( child ) => {
					paths.push( {
						path: `${ fullPath }.*.${ child.path }`,
						type: child.type,
					} );
				} );
			}
			return;
		}

		if ( isPlainObject( item ) ) {
			paths.push( { path: fullPath, type: 'object' } );
			paths.push( ...extractObjectPaths( item, fullPath, depth + 1 ) );
			return;
		}

		paths.push( {
			path: fullPath,
			type: item === null ? 'null' : typeof item,
		} );
	} );

	return paths;
}

/**
 * Count leaf items within a list of token tree nodes.
 *
 * @param {Array} nodes Tree nodes.
 * @return {number}
 */
function countTreeLeaves( nodes ) {
	let count = 0;
	nodes.forEach( ( node ) => {
		if ( node.children.length === 0 ) {
			count += 1;
		} else {
			count += countTreeLeaves( node.children );
		}
	} );
	return count;
}

/**
 * Convert a flat list of dot-path items into a collapsible IDE-style nested
 * tree, hoisting single wildcard `*` array wrappers so users expand `orders`
 * directly into its item properties (`id`, `number`, `billing`, …).
 *
 * When `sourcePrefix` is provided (`previous`, `initial`, `steps.<id>`), nodes
 * carry template tokens (`{{prefix.path}}`); when omitted or empty, nodes carry
 * raw dot paths (`orders.*.id`, `where.type`) for Select-mode pickers.
 *
 * @param {Array<{ path: string, token?: string, label?: string, type?: string }>} items        Flat path items.
 * @param {string}                                                                 sourcePrefix Optional template token root prefix.
 * @return {Array<{ id: string, key: string, label: string, path: string, token: string, type: string, children: Array, leafCount: number }>}
 */
export function buildTokenTree( items, sourcePrefix = '' ) {
	if ( ! Array.isArray( items ) || items.length === 0 ) {
		return [];
	}

	const root = { childrenMap: new Map(), children: [] };

	const formatSegmentLabel = ( segment ) => {
		if ( segment === '*' ) {
			return 'Each item (*)';
		}
		if ( segment === '0' ) {
			return 'First item (0)';
		}
		return segment;
	};

	const buildNodeId = ( accPath ) =>
		sourcePrefix ? `${ sourcePrefix }:${ accPath }` : accPath;

	const buildNodeToken = ( accPath, itemToken ) => {
		if ( itemToken ) {
			return itemToken;
		}
		return sourcePrefix ? `{{${ sourcePrefix }.${ accPath }}}` : accPath;
	};

	items.forEach( ( item ) => {
		if ( ! item || typeof item.path !== 'string' || ! item.path ) {
			return;
		}
		const segments = item.path.split( '.' ).filter( Boolean );
		if ( ! segments.length ) {
			return;
		}

		let parent = root;
		let accPath = '';

		segments.forEach( ( seg, idx ) => {
			accPath = accPath ? `${ accPath }.${ seg }` : seg;
			const isTarget = idx === segments.length - 1;
			let node = parent.childrenMap.get( seg );

			if ( ! node ) {
				node = {
					id: buildNodeId( accPath ),
					key: seg,
					label: formatSegmentLabel( seg ),
					path: accPath,
					token: buildNodeToken(
						accPath,
						isTarget ? item.token : undefined
					),
					type: isTarget ? item.type || 'string' : 'object',
					childrenMap: new Map(),
					children: [],
					leafCount: 0,
				};
				parent.childrenMap.set( seg, node );
				parent.children.push( node );
			} else if ( isTarget ) {
				node.token = buildNodeToken( accPath, item.token );
				if ( item.type ) {
					node.type = item.type;
				}
			}

			parent = node;
		} );
	} );

	const finalize = ( nodes ) =>
		nodes.map( ( node ) => {
			let children = finalize( node.children );

			// Hoist a sole wildcard `*` child that holds array-item fields
			// (e.g. `orders` -> `*` -> `id`, `number`, `billing`) so expanding
			// `orders` reveals the item properties in one click instead of two.
			if (
				children.length === 1 &&
				children[ 0 ].key === '*' &&
				children[ 0 ].children.length > 0
			) {
				children = children[ 0 ].children;
				if ( ! node.type || node.type === 'object' ) {
					node.type = 'array';
				}
			}

			return {
				id: node.id,
				key: node.key,
				label: node.label,
				path: node.path,
				token: node.token,
				type: node.type,
				children,
				leafCount:
					children.length > 0 ? countTreeLeaves( children ) : 0,
			};
		} );

	return finalize( root.children );
}

/**
 * Filter a nested token tree by a search query, retaining matching nodes,
 * all ancestors of matching leaves, and full subtrees of matching folders.
 *
 * @param {Array}  nodes Tree nodes from buildTokenTree().
 * @param {string} query Lowercased trimmed search query.
 * @return {Array}
 */
export function filterTokenTree( nodes, query ) {
	if ( ! Array.isArray( nodes ) ) {
		return [];
	}
	if ( typeof query !== 'string' || ! query ) {
		return nodes;
	}
	const filtered = [];
	nodes.forEach( ( node ) => {
		if ( ! node || typeof node !== 'object' ) {
			return;
		}
		const label = typeof node.label === 'string' ? node.label : '';
		const path = typeof node.path === 'string' ? node.path : '';
		const token = typeof node.token === 'string' ? node.token : '';
		const children = Array.isArray( node.children ) ? node.children : [];

		const selfMatch =
			label.toLowerCase().includes( query ) ||
			path.toLowerCase().includes( query ) ||
			token.toLowerCase().includes( query );

		if ( selfMatch ) {
			filtered.push( node );
			return;
		}

		if ( children.length > 0 ) {
			const matchingChildren = filterTokenTree( children, query );
			if ( matchingChildren.length > 0 ) {
				filtered.push( {
					...node,
					children: matchingChildren,
				} );
			}
		}
	} );
	return filtered;
}

/**
 * Sanitize a user-entered custom dot path (mirroring PHP `Baton_Input_Mapper`).
 *
 * @param {string}  rawPath                 Raw path entered by the user.
 * @param {Object}  [options]               Sanitization options.
 * @param {boolean} [options.allowWildcard] Whether `*` wildcard segments are allowed.
 * @return {string}
 */
export function sanitizeCustomFieldPath(
	rawPath,
	{ allowWildcard = true } = {}
) {
	if ( typeof rawPath !== 'string' ) {
		return '';
	}
	return rawPath
		.trim()
		.split( '.' )
		.map( ( seg ) => {
			if ( allowWildcard && seg === '*' ) {
				return '*';
			}
			return seg.replace( /[^a-zA-Z0-9_-]/g, '' );
		} )
		.filter( Boolean )
		.join( '.' );
}

/**
 * Collect the ancestor folder `id`s that must be expanded to reveal a target
 * dot path inside a nested field tree.
 *
 * @param {Array}  nodes      Tree nodes from buildTokenTree().
 * @param {string} targetPath Selected dot path (e.g. `orders.*.billing.email`).
 * @return {string[]} Ancestor folder node IDs.
 */
export function getAncestorNodeIdsForPath( nodes, targetPath ) {
	if (
		! Array.isArray( nodes ) ||
		typeof targetPath !== 'string' ||
		! targetPath
	) {
		return [];
	}

	const walk = ( list, trail ) => {
		for ( let i = 0; i < list.length; i += 1 ) {
			const node = list[ i ];
			if ( ! node || typeof node !== 'object' ) {
				continue;
			}
			if ( node.path === targetPath ) {
				return trail;
			}
			if ( Array.isArray( node.children ) && node.children.length > 0 ) {
				const found = walk( node.children, [ ...trail, node.id ] );
				if ( found ) {
					return found;
				}
			}
		}
		return null;
	};

	return walk( nodes, [] ) || [];
}

/**
 * Check whether an exact dot path exists anywhere in a nested field tree.
 *
 * @param {Array}  nodes      Tree nodes from buildTokenTree().
 * @param {string} targetPath Dot path to check.
 * @return {boolean}
 */
export function hasTreePath( nodes, targetPath ) {
	if (
		! Array.isArray( nodes ) ||
		typeof targetPath !== 'string' ||
		! targetPath
	) {
		return false;
	}
	for ( let i = 0; i < nodes.length; i += 1 ) {
		const node = nodes[ i ];
		if ( ! node || typeof node !== 'object' ) {
			continue;
		}
		if ( node.path === targetPath ) {
			return true;
		}
		if (
			Array.isArray( node.children ) &&
			node.children.length > 0 &&
			hasTreePath( node.children, targetPath )
		) {
			return true;
		}
	}
	return false;
}

/**
 * Build raw path items from an upstream ability's output_paths, adding looped
 * `0.*` and `*.*` array-iteration prefixes when the upstream step loops.
 *
 * @param {Object|null} ability      Upstream ability catalog entry.
 * @param {boolean}     loops        Whether the upstream step has an active loop.
 * @param {string}      sourcePrefix Optional template token prefix (`previous`, `steps.<id>`).
 * @return {Array<{ path: string, token?: string, label: string, type?: string }>}
 */
function buildUpstreamOutputItems( ability, loops, sourcePrefix = '' ) {
	if ( ! ability ) {
		return [];
	}
	const outputPaths = Array.isArray( ability.output_paths )
		? ability.output_paths
		: [];
	const makeToken = ( path ) =>
		sourcePrefix ? `{{${ sourcePrefix }.${ path }}}` : path;

	if ( loops ) {
		const firstItemType =
			outputPaths.length > 0
				? 'object'
				: normalizeSchemaTypes( ability.output_schema ).primaryType ||
					'';
		const items = [
			{
				path: '*',
				token: makeToken( '*' ),
				label: 'All items (*)',
				type: 'array',
			},
			{
				path: '0',
				token: makeToken( '0' ),
				label: 'First item (0)',
				type: firstItemType,
			},
		];
		outputPaths.forEach( ( p ) => {
			items.push( {
				path: `0.${ p.value }`,
				token: makeToken( `0.${ p.value }` ),
				label: `0.${ p.label }`,
				type: p.type,
			} );
		} );
		outputPaths.forEach( ( p ) => {
			items.push( {
				path: `*.${ p.value }`,
				token: makeToken( `*.${ p.value }` ),
				label: `*.${ p.label }`,
				type: p.type,
			} );
		} );
		return items;
	}

	return outputPaths.map( ( p ) => ( {
		path: p.value,
		token: makeToken( p.value ),
		label: p.label,
		type: p.type,
	} ) );
}

function packageFieldTree( items ) {
	const tree = buildTokenTree( items, '' );
	return {
		items,
		tree,
		leafCount: countTreeLeaves( tree ),
		totalItems: items.length,
	};
}

/**
 * Build raw path items for a Loop Container's standardized output object:
 * `{ results: [...], input_count, iteration_count, results_count }`.
 *
 * @param {Object}   container    Loop Container step (`type === 'loop'`).
 * @param {Object[]} abilities    Ability catalog.
 * @param {string}   sourcePrefix Optional template token prefix (`previous`, `steps.<id>`).
 * @return {Array<{ path: string, token?: string, label: string, type?: string }>}
 */
export function buildLoopContainerOutputItems(
	container,
	abilities = [],
	sourcePrefix = ''
) {
	const makeToken = ( path ) =>
		sourcePrefix ? `{{${ sourcePrefix }.${ path }}}` : path;
	const innerSteps = Array.isArray( container?.steps ) ? container.steps : [];
	const innerIds = resolveStepNodeIds( innerSteps );
	const innerEdges = normalizeEdges( container?.edges, innerIds, 'loop' );
	const innerGraph = topologicalSortSteps( innerIds, innerEdges, 'loop' );
	const sinks =
		Array.isArray( innerGraph.outputSources ) &&
		innerGraph.outputSources.length > 0
			? innerGraph.outputSources
			: innerGraph.sinks || [];

	const items = [
		{
			path: 'results',
			token: makeToken( 'results' ),
			label: 'All results (results)',
			type: 'array',
		},
		{
			path: 'results.*',
			token: makeToken( 'results.*' ),
			label: 'Each result (results.*)',
			type: 'array',
		},
		{
			path: 'results.0',
			token: makeToken( 'results.0' ),
			label: 'First result (results.0)',
			type: sinks.length > 1 ? 'object' : '',
		},
	];

	if ( sinks.length === 1 ) {
		const sinkIdx = innerIds.indexOf( sinks[ 0 ] );
		const sinkStep = sinkIdx >= 0 ? innerSteps[ sinkIdx ] : null;
		const sinkAbility = getAbility( abilities, sinkStep?.ability );
		const outPaths = Array.isArray( sinkAbility?.output_paths )
			? sinkAbility.output_paths
			: [];
		outPaths.forEach( ( p ) => {
			items.push( {
				path: `results.0.${ p.value }`,
				token: makeToken( `results.0.${ p.value }` ),
				label: `results.0.${ p.label }`,
				type: p.type,
			} );
			items.push( {
				path: `results.*.${ p.value }`,
				token: makeToken( `results.*.${ p.value }` ),
				label: `results.*.${ p.label }`,
				type: p.type,
			} );
		} );
	} else if ( sinks.length > 1 ) {
		sinks.forEach( ( sinkId ) => {
			const sinkIdx = innerIds.indexOf( sinkId );
			const sinkStep = sinkIdx >= 0 ? innerSteps[ sinkIdx ] : null;
			const sinkAbility = getAbility( abilities, sinkStep?.ability );
			const outPaths = Array.isArray( sinkAbility?.output_paths )
				? sinkAbility.output_paths
				: [];
			items.push( {
				path: `results.0.${ sinkId }`,
				token: makeToken( `results.0.${ sinkId }` ),
				label: `results.0.${ sinkId }`,
				type: 'object',
			} );
			items.push( {
				path: `results.*.${ sinkId }`,
				token: makeToken( `results.*.${ sinkId }` ),
				label: `results.*.${ sinkId }`,
				type: 'array',
			} );
			outPaths.forEach( ( p ) => {
				items.push( {
					path: `results.0.${ sinkId }.${ p.value }`,
					token: makeToken( `results.0.${ sinkId }.${ p.value }` ),
					label: `results.0.${ sinkId }.${ p.label }`,
					type: p.type,
				} );
				items.push( {
					path: `results.*.${ sinkId }.${ p.value }`,
					token: makeToken( `results.*.${ sinkId }.${ p.value }` ),
					label: `results.*.${ sinkId }.${ p.label }`,
					type: p.type,
				} );
			} );
		} );
	}

	items.push(
		{
			path: 'input_count',
			token: makeToken( 'input_count' ),
			label: 'Input count (input_count)',
			type: 'integer',
		},
		{
			path: 'iteration_count',
			token: makeToken( 'iteration_count' ),
			label: 'Iteration count (iteration_count)',
			type: 'integer',
		},
		{
			path: 'results_count',
			token: makeToken( 'results_count' ),
			label: 'Results count (results_count)',
			type: 'integer',
		}
	);

	return items;
}

/**
 * Resolve a dot path inside a plain JS value (used for inferring loop item
 * properties from live `initialInput`).
 *
 * @param {*}      data Source object/array.
 * @param {string} path Dot path (`'$'` returns root).
 * @return {*} Resolved value or undefined.
 */
function readLivePath( data, path ) {
	const trimmed = typeof path === 'string' ? path.trim() : '';
	if ( ! trimmed || trimmed === '$' ) {
		return data;
	}
	const segments = trimmed.split( '.' ).filter( Boolean );
	let cur = data;
	for ( let i = 0; i < segments.length; i += 1 ) {
		const seg = segments[ i ];
		if ( DANGEROUS_KEYS.has( seg ) || cur === null || cur === undefined ) {
			return undefined;
		}
		if ( Array.isArray( cur ) ) {
			if ( seg === '*' ) {
				cur = cur[ 0 ];
				continue;
			}
			const idx = Number( seg );
			if ( ! Number.isInteger( idx ) || idx < 0 || idx >= cur.length ) {
				return undefined;
			}
			cur = cur[ idx ];
			continue;
		}
		if (
			typeof cur === 'object' &&
			Object.prototype.hasOwnProperty.call( cur, seg )
		) {
			cur = cur[ seg ];
			continue;
		}
		return undefined;
	}
	return cur;
}

/**
 * Build raw path items for the inside-the-loop `loop` context (`loop.item`,
 * inferred `loop.item.<prop>`, `loop.iteration`, `loop.input_count`).
 *
 * @param {Object}      params
 * @param {Object|null} params.container        Loop Container step.
 * @param {number}      [params.containerIndex] Outer index of container.
 * @param {Object[]}    [params.outerSteps]     Outer workflow steps.
 * @param {Object[]}    [params.outerEdges]     Outer workflow edges.
 * @param {Object[]}    [params.abilities]      Ability catalog.
 * @param {Object|null} [params.initialInput]   Workflow initial_input.
 * @param {string}      [params.sourcePrefix]   Optional template prefix (`'loop'`).
 * @return {Array<{ path: string, token?: string, label: string, type?: string }>}
 */
export function buildLoopContextItems( {
	container = null,
	containerIndex = -1,
	outerSteps = [],
	outerEdges = null,
	abilities = [],
	initialInput = {},
	sourcePrefix = '',
} ) {
	const makeToken = ( path ) =>
		sourcePrefix ? `{{${ sourcePrefix }.${ path }}}` : path;

	const items = [
		{
			path: 'item',
			token: makeToken( 'item' ),
			label: 'Current item (item)',
			type: '',
		},
	];

	const loopCfg = container?.loop || {};
	const loopSource = loopCfg.source || 'previous';
	const loopPath =
		typeof loopCfg.path === 'string' && loopCfg.path.trim()
			? loopCfg.path.trim()
			: '$';

	const seenItemPaths = new Set();
	const pushItemSubPath = ( subPath, type ) => {
		if ( ! subPath || seenItemPaths.has( subPath ) ) {
			return;
		}
		seenItemPaths.add( subPath );
		items.push( {
			path: `item.${ subPath }`,
			token: makeToken( `item.${ subPath }` ),
			label: `item.${ subPath }`,
			type: type || '',
		} );
	};

	if ( loopSource === 'static' ) {
		const arr = Array.isArray( loopCfg.static ) ? loopCfg.static : [];
		if ( arr.length > 0 && isPlainObject( arr[ 0 ] ) ) {
			extractObjectPaths( arr[ 0 ] ).forEach( ( entry ) =>
				pushItemSubPath( entry.path, entry.type )
			);
		}
	} else if ( loopSource === 'initial' ) {
		const resolved = readLivePath( initialInput, loopPath );
		if (
			Array.isArray( resolved ) &&
			resolved.length > 0 &&
			isPlainObject( resolved[ 0 ] )
		) {
			extractObjectPaths( resolved[ 0 ] ).forEach( ( entry ) =>
				pushItemSubPath( entry.path, entry.type )
			);
		}
	} else if ( Array.isArray( outerSteps ) && outerSteps.length > 0 ) {
		const outerIds = resolveStepNodeIds( outerSteps );
		let srcIdx = -1;
		if ( loopSource === 'previous' ) {
			const cId =
				containerIndex >= 0
					? outerIds[ containerIndex ]
					: container?.id;
			if ( Array.isArray( outerEdges ) && cId ) {
				const graph = topologicalSortSteps( outerIds, outerEdges );
				const parents = graph.parentsByStep[ cId ] || [];
				if ( parents.length > 0 ) {
					srcIdx = outerIds.indexOf( parents[ parents.length - 1 ] );
				}
			} else if ( containerIndex > 0 ) {
				srcIdx = containerIndex - 1;
			}
		} else {
			srcIdx = outerIds.indexOf( loopSource );
		}

		if ( srcIdx >= 0 ) {
			const srcStep = outerSteps[ srcIdx ];
			let upstreamItems = [];
			if ( srcStep?.type === 'loop' ) {
				upstreamItems = buildLoopContainerOutputItems(
					srcStep,
					abilities,
					''
				);
			} else {
				const srcAbility = getAbility( abilities, srcStep?.ability );
				upstreamItems = ( srcAbility?.output_paths || [] ).map(
					( p ) => ( {
						path: p.value,
						type: p.type,
					} )
				);
			}

			const wildcardPrefix = loopPath === '$' ? '*.' : `${ loopPath }.*.`;
			const firstPrefix = loopPath === '$' ? '0.' : `${ loopPath }.0.`;
			upstreamItems.forEach( ( entry ) => {
				if ( entry.path.startsWith( wildcardPrefix ) ) {
					pushItemSubPath(
						entry.path.slice( wildcardPrefix.length ),
						entry.type
					);
				} else if ( entry.path.startsWith( firstPrefix ) ) {
					pushItemSubPath(
						entry.path.slice( firstPrefix.length ),
						entry.type
					);
				}
			} );
		}
	}

	items.push(
		{
			path: 'iteration',
			token: makeToken( 'iteration' ),
			label: 'Iteration number (1-based)',
			type: 'integer',
		},
		{
			path: 'input_count',
			token: makeToken( 'input_count' ),
			label: 'Total input items (input_count)',
			type: 'integer',
		}
	);

	return items;
}

/**
 * Build a single-source nested field tree for Data Filter Source path pickers
 * (supporting Workflow input live paths, Loop Container outputs, inside-loop
 * `loop` context, and structured ability output_paths).
 *
 * @param {Object}      params
 * @param {boolean}     [params.isInitialSource] Whether the edge originates from Workflow input.
 * @param {boolean}     [params.isLoopContext]   Whether the edge originates from a Loop Container's entry node.
 * @param {Object|null} [params.loopContext]     Container context `{ container, containerIndex, outerSteps, outerEdges }` when `isLoopContext` is true.
 * @param {Object|null} [params.upstreamStep]    Upstream step/container object (when upstream is a Loop Container).
 * @param {Object|null} [params.upstreamAbility] Upstream ability catalog entry.
 * @param {boolean}     [params.upstreamLoops]   Legacy flag (kept for backward compatibility).
 * @param {Object[]}    [params.abilities]       Ability catalog (needed for Loop Container schema inference).
 * @param {Object|null} [params.initialInput]    Live workflow `initial_input` object.
 * @return {{ items: Array, tree: Array, leafCount: number, totalItems: number }}
 */
export function buildDataFilterSourceTree( {
	isInitialSource = false,
	isLoopContext = false,
	loopContext = null,
	upstreamStep = null,
	upstreamAbility = null,
	upstreamLoops = false,
	abilities = [],
	initialInput = {},
} ) {
	if ( isLoopContext ) {
		return packageFieldTree(
			buildLoopContextItems( {
				container: loopContext?.container || null,
				containerIndex: loopContext?.containerIndex ?? -1,
				outerSteps: loopContext?.outerSteps || [],
				outerEdges: loopContext?.outerEdges || null,
				abilities,
				initialInput,
				sourcePrefix: '',
			} )
		);
	}

	if ( isInitialSource ) {
		const initialPaths = extractObjectPaths( initialInput );
		return packageFieldTree(
			initialPaths.map( ( entry ) => ( {
				path: entry.path,
				label: entry.path,
				type: entry.type,
			} ) )
		);
	}

	if ( upstreamStep?.type === 'loop' ) {
		return packageFieldTree(
			buildLoopContainerOutputItems( upstreamStep, abilities, '' )
		);
	}

	if (
		! upstreamAbility ||
		( ! upstreamAbility.source_selectable && ! upstreamLoops )
	) {
		return { items: [], tree: [], leafCount: 0, totalItems: 0 };
	}

	return packageFieldTree(
		buildUpstreamOutputItems(
			upstreamAbility,
			Boolean( upstreamLoops ),
			''
		)
	);
}

/**
 * Build a single-source nested field tree from an ability's `input_targets`
 * (used by Data Filter Target pickers and the Loop "Iterate over" picker).
 *
 * @param {Object|null} ability Ability catalog entry.
 * @return {{ items: Array, tree: Array, leafCount: number, totalItems: number }}
 */
export function buildAbilityTargetTree( ability ) {
	const targets = Array.isArray( ability?.input_targets )
		? ability.input_targets
		: [];
	if ( targets.length === 0 ) {
		return { items: [], tree: [], leafCount: 0, totalItems: 0 };
	}
	return packageFieldTree(
		targets.map( ( t ) => ( {
			path: t.value,
			label: t.label,
			type: t.type,
		} ) )
	);
}

/**
 * Build grouped template token suggestions (both flat items and nested tree
 * nodes) plus available custom-path sources for a step's freeform string inputs.
 *
 * - Single direct upstream parent: emits `{{previous.<path>}}` tokens (open by default).
 * - Multiple direct upstream parents (DAG fan-in): emits per-parent
 *   `{{steps.<step_id>.<path>}}` tokens (open by default).
 * - Earlier upstream ancestor steps: emits `{{steps.<step_id>.<path>}}` sections
 *   (collapsed by default) so multi-step chains can reference any upstream step.
 * - Always includes workflow `initial_input` paths as `{{initial.<path>}}`.
 *
 * @param {Object}      params
 * @param {number}      params.stepIndex      0-based step index.
 * @param {Object[]}    [params.steps]        Workflow steps array.
 * @param {Object[]}    [params.edges]        Workflow DAG edges array.
 * @param {Object[]}    [params.abilities]    Abilities catalog.
 * @param {Object|null} [params.initialInput] Workflow initial_input object.
 * @param {Object|null} [params.precomputed]  Optional precomputed workflow graph index.
 * @param {Object|null} [params.loopContext]  Enclosing Loop Container context when editing an inner step.
 * @return {{ groups: Array<{ id: string, label: string, sublabel?: string, sourcePrefix: string, defaultOpen: boolean, items: Array<{ path: string, token: string, label: string, type?: string }>, tree: Array, leafCount: number }>, sources: Array<{ prefix: string, label: string }> }}
 */
export function getTemplateTokenCatalog( {
	stepIndex,
	steps = [],
	edges = null,
	abilities = [],
	initialInput = {},
	precomputed = null,
	loopContext = null,
} ) {
	const groups = [];
	const sources = [];
	const safeSteps = Array.isArray( steps ) ? steps : [];
	const safeAbilities = Array.isArray( abilities ) ? abilities : [];

	const entryNodeId = loopContext ? 'loop' : 'input';

	// Inside a Loop Container, surface `loop.item`, `loop.iteration`, and
	// `loop.input_count` first (expanded by default).
	if ( loopContext ) {
		sources.push( {
			prefix: 'loop',
			label: 'Loop item',
		} );
		const loopItems = buildLoopContextItems( {
			container: loopContext.container || null,
			containerIndex: loopContext.containerIndex ?? -1,
			outerSteps: loopContext.outerSteps || [],
			outerEdges: loopContext.outerEdges || null,
			abilities: safeAbilities,
			initialInput,
			sourcePrefix: 'loop',
		} );
		const loopTree = buildTokenTree( loopItems, 'loop' );
		groups.push( {
			id: 'loop-context',
			label: 'Loop item',
			sublabel: 'loop',
			sourcePrefix: 'loop',
			defaultOpen: true,
			items: loopItems,
			tree: loopTree,
			leafCount: countTreeLeaves( loopTree ),
		} );
	}

	let directParentIds = [];
	let ancestorIds = [];
	let stepNodeIds = [];
	let stepIndexById = null;

	if ( safeSteps.length > 0 && stepIndex >= 0 ) {
		stepNodeIds =
			precomputed?.stepNodeIds || resolveStepNodeIds( safeSteps );
		stepIndexById = precomputed?.stepIndexById || null;
		const targetId = stepNodeIds[ stepIndex ];

		if ( Array.isArray( edges ) || precomputed?.graphInfo ) {
			const graphInfo =
				precomputed?.graphInfo ||
				topologicalSortSteps( stepNodeIds, edges, entryNodeId );
			directParentIds = graphInfo.parentsByStep[ targetId ] || [];

			// Walk upstream beyond direct parents to surface earlier ancestors
			// in nearest-first order (BFS).
			const seen = new Set( [ targetId, ...directParentIds ] );
			const queue = [ ...directParentIds ];
			while ( queue.length > 0 ) {
				const current = queue.shift();
				const parents = graphInfo.parentsByStep[ current ] || [];
				parents.forEach( ( pid ) => {
					if ( ! seen.has( pid ) ) {
						seen.add( pid );
						ancestorIds.push( pid );
						queue.push( pid );
					}
				} );
			}
		} else if ( stepIndex > 0 ) {
			directParentIds = [ stepNodeIds[ stepIndex - 1 ] ];
			ancestorIds = stepNodeIds.slice( 0, stepIndex - 1 ).reverse();
		}
	}

	const buildParentItems = ( parentStep, parentAbility, sourcePrefix ) => {
		if ( parentStep?.type === 'loop' ) {
			return buildLoopContainerOutputItems(
				parentStep,
				safeAbilities,
				sourcePrefix
			);
		}
		return buildUpstreamOutputItems(
			parentAbility,
			Boolean( parentStep?.loop?.field ),
			sourcePrefix
		);
	};

	const isMultiParent = directParentIds.length > 1;

	const pushStepGroup = ( stepId, { isDirect, usePreviousPrefix } ) => {
		let parentIdx;
		if ( stepIndexById ) {
			parentIdx = stepIndexById.has( stepId )
				? stepIndexById.get( stepId )
				: -1;
		} else {
			parentIdx = stepNodeIds.indexOf( stepId );
		}
		if ( parentIdx < 0 ) {
			return;
		}
		const parentStep = safeSteps[ parentIdx ];
		const isLoop = parentStep?.type === 'loop';
		const parentAbility = isLoop
			? null
			: getAbility( safeAbilities, parentStep?.ability );
		const sourcePrefix = usePreviousPrefix
			? 'previous'
			: `steps.${ stepId }`;
		let stepName;
		if ( isLoop ) {
			stepName = parentStep.label
				? `Loop · ${ parentStep.label }`
				: `Loop (Step ${ parentIdx + 1 })`;
		} else if ( parentAbility?.label ) {
			stepName = `Step ${ parentIdx + 1 } · ${ parentAbility.label }`;
		} else {
			stepName = `Step ${ parentIdx + 1 }`;
		}
		const groupLabel = usePreviousPrefix
			? `Previous · ${ stepName }`
			: stepName;

		sources.push( {
			prefix: sourcePrefix,
			label: groupLabel,
		} );

		const items = buildParentItems(
			parentStep,
			parentAbility,
			sourcePrefix
		);
		if ( items.length > 0 ) {
			const tree = buildTokenTree( items, sourcePrefix );
			groups.push( {
				id: `step-${ stepId }`,
				label: groupLabel,
				sublabel: isLoop ? 'loop' : parentAbility?.slug || '',
				sourcePrefix,
				defaultOpen: isDirect,
				items,
				tree,
				leafCount: countTreeLeaves( tree ),
			} );
		}
	};

	directParentIds.forEach( ( parentId ) =>
		pushStepGroup( parentId, {
			isDirect: true,
			usePreviousPrefix: ! isMultiParent,
		} )
	);

	ancestorIds.forEach( ( ancestorId ) =>
		pushStepGroup( ancestorId, {
			isDirect: false,
			usePreviousPrefix: false,
		} )
	);

	// Inside a Loop Container, also expose outer upstream steps as collapsed
	// `steps.<outer_id>` groups so inner steps can read outer outputs.
	if ( loopContext && Array.isArray( loopContext.outerSteps ) ) {
		const outerSteps = loopContext.outerSteps;
		const outerIds = resolveStepNodeIds( outerSteps );
		const cId =
			loopContext.containerId ||
			( loopContext.containerIndex >= 0
				? outerIds[ loopContext.containerIndex ]
				: '' );
		const outerGraph = topologicalSortSteps(
			outerIds,
			normalizeEdges( loopContext.outerEdges, outerIds )
		);
		const seenOuter = new Set( [ cId ] );
		const outerQueue = [ ...( outerGraph.parentsByStep[ cId ] || [] ) ];
		const outerAncestors = [];
		while ( outerQueue.length > 0 ) {
			const cur = outerQueue.shift();
			if ( ! cur || seenOuter.has( cur ) ) {
				continue;
			}
			seenOuter.add( cur );
			outerAncestors.push( cur );
			( outerGraph.parentsByStep[ cur ] || [] ).forEach( ( pid ) => {
				if ( ! seenOuter.has( pid ) ) {
					outerQueue.push( pid );
				}
			} );
		}

		outerAncestors.forEach( ( outerId ) => {
			const outerIdx = outerIds.indexOf( outerId );
			if ( outerIdx < 0 ) {
				return;
			}
			const outerStep = outerSteps[ outerIdx ];
			const isOuterLoop = outerStep?.type === 'loop';
			const outerAbility = isOuterLoop
				? null
				: getAbility( safeAbilities, outerStep?.ability );
			const sourcePrefix = `steps.${ outerId }`;
			let label;
			if ( isOuterLoop ) {
				label = outerStep.label
					? `Outer Loop · ${ outerStep.label }`
					: `Outer Loop (Step ${ outerIdx + 1 })`;
			} else if ( outerAbility?.label ) {
				label = `Outer Step ${ outerIdx + 1 } · ${ outerAbility.label }`;
			} else {
				label = `Outer Step ${ outerIdx + 1 }`;
			}

			sources.push( { prefix: sourcePrefix, label } );

			const items = buildParentItems(
				outerStep,
				outerAbility,
				sourcePrefix
			);
			if ( items.length > 0 ) {
				const tree = buildTokenTree( items, sourcePrefix );
				groups.push( {
					id: `outer-step-${ outerId }`,
					label,
					sublabel: isOuterLoop ? 'loop' : outerAbility?.slug || '',
					sourcePrefix,
					defaultOpen: false,
					items,
					tree,
					leafCount: countTreeLeaves( tree ),
				} );
			}
		} );
	}

	sources.push( {
		prefix: 'initial',
		label: 'Workflow input',
	} );

	const initialPaths = extractObjectPaths( initialInput );
	if ( initialPaths.length > 0 ) {
		const initialItems = initialPaths.map( ( entry ) => ( {
			path: entry.path,
			token: `{{initial.${ entry.path }}}`,
			label: entry.path,
			type: entry.type,
		} ) );
		const initialTree = buildTokenTree( initialItems, 'initial' );
		groups.push( {
			id: 'initial',
			label: 'Workflow input',
			sublabel: 'initial',
			sourcePrefix: 'initial',
			defaultOpen: ! loopContext,
			items: initialItems,
			tree: initialTree,
			leafCount: countTreeLeaves( initialTree ),
		} );
	}

	return { groups, sources };
}

/**
 * Insert a template token into a string at the given cursor/selection range
 * (falling back to appending at the end when selection indices are absent).
 *
 * @param {string}      currentValue   Current field string value.
 * @param {string}      token          Token string to insert (e.g. `{{previous.id}}`).
 * @param {number|null} selectionStart Optional selection start offset.
 * @param {number|null} selectionEnd   Optional selection end offset.
 * @return {{ value: string, cursor: number }}
 */
export function insertTemplateToken(
	currentValue,
	token,
	selectionStart = null,
	selectionEnd = null
) {
	const base = typeof currentValue === 'string' ? currentValue : '';
	const safeToken = typeof token === 'string' ? token : '';
	const hasSelection =
		typeof selectionStart === 'number' &&
		Number.isFinite( selectionStart ) &&
		selectionStart >= 0 &&
		selectionStart <= base.length;

	const start = hasSelection ? Math.trunc( selectionStart ) : base.length;
	const end =
		hasSelection &&
		typeof selectionEnd === 'number' &&
		Number.isFinite( selectionEnd ) &&
		selectionEnd >= selectionStart &&
		selectionEnd <= base.length
			? Math.trunc( selectionEnd )
			: start;

	const nextValue = base.slice( 0, start ) + safeToken + base.slice( end );
	return {
		value: nextValue,
		cursor: start + safeToken.length,
	};
}

/**
 * Check whether a value is a plain JSON object (non-null, non-array).
 *
 * @param {*} value Candidate value.
 * @return {boolean}
 */
export function isPlainObject( value ) {
	return (
		Boolean( value ) &&
		typeof value === 'object' &&
		! Array.isArray( value )
	);
}

/**
 * Check whether a step.input value is compatible with Form mode for an
 * object-schema ability.
 *
 * PHP's `wp_json_encode()` encodes an empty associative array (`array()`) as
 * JSON `[]`, so an empty array is treated identically to `{}` when loading a
 * saved step with empty static input.
 *
 * @param {*} value Candidate step.input value.
 * @return {boolean}
 */
export function isFormCompatibleObjectValue( value ) {
	return (
		value === undefined ||
		value === null ||
		isPlainObject( value ) ||
		( Array.isArray( value ) && value.length === 0 )
	);
}

/**
 * Whether a property schema is a runner-filled `x-baton: context` field.
 * Mirrors Baton_Schema_Paths::is_context_property().
 *
 * @param {Object} propSchema Property schema fragment.
 * @return {boolean}
 */
export function isContextProperty( propSchema ) {
	return isPlainObject( propSchema ) && propSchema[ 'x-baton' ] === 'context';
}

/**
 * Normalize a schema's `type` keyword into structured metadata.
 *
 * @param {Object} schema JSON Schema fragment.
 * @return {{ types: string[], nonNullTypes: string[], primaryType: string|null, nullable: boolean, isMixed: boolean }}
 */
export function normalizeSchemaTypes( schema ) {
	if ( ! isPlainObject( schema ) ) {
		return {
			types: [],
			nonNullTypes: [],
			primaryType: null,
			nullable: false,
			isMixed: false,
		};
	}

	let rawTypes = [];
	if ( typeof schema.type === 'string' ) {
		rawTypes = [ schema.type ];
	} else if ( Array.isArray( schema.type ) ) {
		rawTypes = schema.type.filter( ( t ) => typeof t === 'string' );
	} else if ( isPlainObject( schema.properties ) ) {
		rawTypes = [ 'object' ];
	} else if ( schema.items !== undefined ) {
		rawTypes = [ 'array' ];
	}

	const nullable = rawTypes.includes( 'null' );
	const nonNullTypes = rawTypes.filter( ( t ) => t !== 'null' );
	const isMixed = nonNullTypes.length > 1;
	const primaryType = nonNullTypes.length === 1 ? nonNullTypes[ 0 ] : null;

	return {
		types: rawTypes,
		nonNullTypes,
		primaryType,
		nullable,
		isMixed,
	};
}

/**
 * Return visible (non-context) property descriptors for an object schema.
 *
 * @param {Object} schema JSON Schema fragment.
 * @return {Array<{ key: string, schema: Object, required: boolean }>}
 */
export function getVisibleProperties( schema ) {
	if ( ! isPlainObject( schema?.properties ) ) {
		return [];
	}

	const requiredSet = new Set(
		Array.isArray( schema.required )
			? schema.required.filter( ( k ) => typeof k === 'string' )
			: []
	);

	return Object.keys( schema.properties )
		.filter( ( key ) => {
			if ( DANGEROUS_KEYS.has( key ) ) {
				return false;
			}
			const prop = schema.properties[ key ];
			return isPlainObject( prop ) && ! isContextProperty( prop );
		} )
		.map( ( key ) => ( {
			key,
			schema: schema.properties[ key ],
			required: requiredSet.has( key ),
		} ) );
}

/**
 * Whether an ability supports Form mode (structured object properties or a
 * typed scalar input schema).
 *
 * @param {Object|null} ability Catalog ability object.
 * @return {boolean}
 */
export function canUseFormMode( ability ) {
	if ( ! ability ) {
		return false;
	}
	if ( ability.input_is_scalar ) {
		return true;
	}
	return getVisibleProperties( ability.input_schema ).length > 0;
}

/**
 * Check whether an `enum` array contains only primitive JSON values.
 *
 * @param {*} values Candidate enum list.
 * @return {boolean}
 */
export function isPrimitiveEnum( values ) {
	return (
		Array.isArray( values ) &&
		values.length > 0 &&
		values.every(
			( v ) =>
				v === null ||
				typeof v === 'string' ||
				typeof v === 'number' ||
				typeof v === 'boolean'
		)
	);
}

/**
 * Heuristic for whether a string property should use TextareaControl.
 *
 * @param {Object} propSchema   Property schema.
 * @param {string} key          Property key name.
 * @param {*}      currentValue Current static value (if any).
 * @return {boolean}
 */
export function isMultilineStringHint( propSchema, key = '', currentValue ) {
	if ( typeof currentValue === 'string' ) {
		if ( currentValue.includes( '\n' ) || currentValue.length > 90 ) {
			return true;
		}
	}
	if (
		typeof propSchema?.maxLength === 'number' &&
		propSchema.maxLength >= 250
	) {
		return true;
	}
	if ( typeof key === 'string' && MULTILINE_KEY_HINT.test( key ) ) {
		return true;
	}
	return false;
}

/**
 * Classify a JSON Schema property into the WordPress control kind that best
 * represents it, falling back to inline JSON for unsupported/complex shapes.
 *
 * @param {Object} propSchema   Property schema.
 * @param {string} [key]        Property name.
 * @param {number} [depth]      Current nesting depth.
 * @param {*}      [currentVal] Current value (for multiline detection).
 * @return {Object} Control descriptor.
 */
export function classifyField(
	propSchema,
	key = '',
	depth = 0,
	currentVal = undefined
) {
	if ( ! isPlainObject( propSchema ) ) {
		return { kind: 'json' };
	}

	if ( propSchema.oneOf || propSchema.anyOf || propSchema.allOf ) {
		return { kind: 'json' };
	}

	if ( isPrimitiveEnum( propSchema.enum ) ) {
		return {
			kind: 'enum',
			options: propSchema.enum,
		};
	}

	const typeInfo = normalizeSchemaTypes( propSchema );
	if ( typeInfo.isMixed || ! typeInfo.primaryType ) {
		return { kind: 'json' };
	}

	switch ( typeInfo.primaryType ) {
		case 'boolean':
			return { kind: 'boolean' };

		case 'integer':
		case 'number':
			return {
				kind: typeInfo.primaryType,
				minimum:
					typeof propSchema.minimum === 'number'
						? propSchema.minimum
						: undefined,
				maximum:
					typeof propSchema.maximum === 'number'
						? propSchema.maximum
						: undefined,
			};

		case 'string':
			return {
				kind: 'string',
				format:
					typeof propSchema.format === 'string'
						? propSchema.format
						: undefined,
				multiline: isMultilineStringHint( propSchema, key, currentVal ),
			};

		case 'object':
			if (
				depth < MAX_SCHEMA_DEPTH &&
				getVisibleProperties( propSchema ).length > 0
			) {
				return { kind: 'object' };
			}
			return { kind: 'json' };

		case 'array': {
			const items = propSchema.items;
			if ( isPlainObject( items ) ) {
				if ( isPrimitiveEnum( items.enum ) ) {
					return {
						kind: 'array-tokens',
						itemType: 'enum',
						rawEnum: items.enum.filter( ( v ) => v !== null ),
						suggestions: items.enum
							.filter( ( v ) => v !== null )
							.map( ( v ) => String( v ) ),
					};
				}
				const itemTypes = normalizeSchemaTypes( items );
				if ( ! itemTypes.isMixed && itemTypes.primaryType ) {
					if ( itemTypes.primaryType === 'string' ) {
						return {
							kind: 'array-tokens',
							itemType: 'string',
							suggestions: [],
						};
					}
					if (
						itemTypes.primaryType === 'integer' ||
						itemTypes.primaryType === 'number'
					) {
						return {
							kind: 'array-numbers',
							itemType: itemTypes.primaryType,
							minimum:
								typeof items.minimum === 'number'
									? items.minimum
									: undefined,
							maximum:
								typeof items.maximum === 'number'
									? items.maximum
									: undefined,
						};
					}
				}
			}
			return { kind: 'json' };
		}

		default:
			return { kind: 'json' };
	}
}

/**
 * Derive a readable label for a schema property.
 *
 * @param {string} key        Property key.
 * @param {Object} propSchema Property schema.
 * @return {string}
 */
export function formatFieldLabel( key, propSchema ) {
	if ( typeof propSchema?.title === 'string' && propSchema.title.trim() ) {
		return propSchema.title.trim();
	}
	if ( typeof key !== 'string' || ! key ) {
		return '';
	}
	const spaced = key
		.replace( /([a-z0-9])([A-Z])/g, '$1 $2' )
		.replace( /[_-]+/g, ' ' )
		.trim();
	return spaced.charAt( 0 ).toUpperCase() + spaced.slice( 1 );
}

/**
 * Shallow/deep clone a JSON-compatible default value so mutations cannot leak
 * back into the schema object. Drops prototype-hazard keys.
 *
 * @param {*} value Value to clone.
 * @return {*}
 */
function cloneJsonValue( value ) {
	if ( Array.isArray( value ) ) {
		return value.map( cloneJsonValue );
	}
	if ( isPlainObject( value ) ) {
		const out = {};
		Object.keys( value ).forEach( ( k ) => {
			if ( DANGEROUS_KEYS.has( k ) ) {
				return;
			}
			out[ k ] = cloneJsonValue( value[ k ] );
		} );
		return out;
	}
	return value;
}

/**
 * Compute a sensible initial value when a user adds an optional field or
 * initializes a nested object.
 *
 * @param {Object} propSchema Property schema.
 * @param {number} [depth]    Current nesting depth.
 * @return {*}
 */
export function getFieldDefault( propSchema, depth = 0 ) {
	if ( ! isPlainObject( propSchema ) ) {
		return '';
	}

	if ( propSchema.default !== undefined ) {
		return cloneJsonValue( propSchema.default );
	}

	if ( propSchema.example !== undefined ) {
		return cloneJsonValue( propSchema.example );
	}

	if ( isPrimitiveEnum( propSchema.enum ) ) {
		const firstNonNull = propSchema.enum.find( ( v ) => v !== null );
		return firstNonNull !== undefined ? firstNonNull : propSchema.enum[ 0 ];
	}

	const typeInfo = normalizeSchemaTypes( propSchema );
	if ( typeInfo.isMixed ) {
		return typeInfo.nullable ? null : '';
	}

	switch ( typeInfo.primaryType ) {
		case 'boolean':
			return false;
		case 'integer':
		case 'number':
			return typeof propSchema.minimum === 'number'
				? propSchema.minimum
				: 0;
		case 'array':
			return [];
		case 'object': {
			if ( depth >= MAX_SCHEMA_DEPTH ) {
				return {};
			}
			const visible = getVisibleProperties( propSchema );
			const requiredProps = visible.filter( ( p ) => p.required );
			const seed = {};
			requiredProps.forEach( ( prop ) => {
				seed[ prop.key ] = getFieldDefault( prop.schema, depth + 1 );
			} );
			return seed;
		}
		case 'string':
			return '';
		default:
			return null;
	}
}

/**
 * Convert a dot-path string or segment array into a clean segment list.
 *
 * @param {string|string[]} path Dot path or segment list.
 * @return {string[]}
 */
export function toPathSegments( path ) {
	if ( Array.isArray( path ) ) {
		return path.filter(
			( seg ) => typeof seg === 'string' && seg.length > 0
		);
	}
	if ( typeof path !== 'string' || ! path ) {
		return [];
	}
	return path.split( '.' ).filter( Boolean );
}

/**
 * Immutably set a value at a nested dot path, creating intermediate plain
 * objects as needed while preserving all sibling keys losslessly.
 *
 * @param {Object}          obj   Root object.
 * @param {string|string[]} path  Dot path or segments.
 * @param {*}               value Value to set.
 * @return {Object} Updated root object.
 */
export function setPathValue( obj, path, value ) {
	const segments = toPathSegments( path );
	if ( ! segments.length ) {
		return value;
	}
	if ( segments.some( ( seg ) => DANGEROUS_KEYS.has( seg ) ) ) {
		return isPlainObject( obj ) ? { ...obj } : {};
	}

	const base = isPlainObject( obj ) ? { ...obj } : {};
	const [ head, ...rest ] = segments;

	if ( ! rest.length ) {
		base[ head ] = value;
		return base;
	}

	base[ head ] = setPathValue( base[ head ], rest, value );
	return base;
}

/**
 * Immutably delete a key at a nested dot path. Optionally prunes now-empty
 * intermediate objects when their path is not in `keepEmptyPaths`.
 *
 * @param {Object}          obj            Root object.
 * @param {string|string[]} path           Dot path or segments.
 * @param {Set<string>}     [keepEmptySet] Dot paths of required object containers to preserve when empty.
 * @return {Object} Updated root object.
 */
export function removePathKey( obj, path, keepEmptySet = null ) {
	const segments = toPathSegments( path );
	if (
		! segments.length ||
		! isPlainObject( obj ) ||
		segments.some( ( seg ) => DANGEROUS_KEYS.has( seg ) )
	) {
		return isPlainObject( obj ) ? { ...obj } : {};
	}

	const removeRecursive = ( current, index, prefix ) => {
		if ( ! isPlainObject( current ) ) {
			return current;
		}
		const seg = segments[ index ];
		if ( ! Object.prototype.hasOwnProperty.call( current, seg ) ) {
			return current;
		}
		const next = { ...current };
		if ( index === segments.length - 1 ) {
			delete next[ seg ];
			return next;
		}
		const childPath = prefix ? `${ prefix }.${ seg }` : seg;
		const updatedChild = removeRecursive(
			next[ seg ],
			index + 1,
			childPath
		);
		if ( updatedChild === next[ seg ] ) {
			return current;
		}
		if (
			isPlainObject( updatedChild ) &&
			Object.keys( updatedChild ).length === 0 &&
			! keepEmptySet?.has( childPath )
		) {
			delete next[ seg ];
		} else {
			next[ seg ] = updatedChild;
		}
		return next;
	};

	return removeRecursive( obj, 0, '' );
}

/**
 * Collect dot paths of all required nested object containers in a schema.
 *
 * @param {Object} schema Root schema.
 * @return {Set<string>}
 */
export function getRequiredObjectPaths( schema ) {
	const result = new Set();

	const walk = ( currentSchema, prefix, depth ) => {
		if ( depth >= MAX_SCHEMA_DEPTH ) {
			return;
		}
		const visible = getVisibleProperties( currentSchema );
		visible.forEach( ( prop ) => {
			const fullPath = prefix ? `${ prefix }.${ prop.key }` : prop.key;
			const typeInfo = normalizeSchemaTypes( prop.schema );
			if (
				prop.required &&
				typeInfo.primaryType === 'object' &&
				getVisibleProperties( prop.schema ).length > 0
			) {
				result.add( fullPath );
			}
			if ( getVisibleProperties( prop.schema ).length > 0 ) {
				walk( prop.schema, fullPath, depth + 1 );
			}
		} );
	};

	walk( schema, '', 0 );
	return result;
}

/**
 * Build normalized incoming wire descriptors for a step from its
 * `input_mappings` (and legacy `use_previous_output`), inspecting all
 * incoming DAG edges when `graphContext` is supplied.
 *
 * @param {Object|null} step           Step definition.
 * @param {number}      stepIndex      0-based step index.
 * @param {Object|null} ability        Ability catalog entry.
 * @param {Object|null} [graphContext] Optional DAG context `{ steps, stepNodeIds, edges, abilities }`.
 * @return {Array<{ target: string, sourceKind: 'initial'|'previous'|'step', sourceNodeId?: string, upstreamStepNumber: number, upstreamLabel?: string, sourcePath: string, isLegacyPrevious?: boolean }>}
 */
export function getIncomingWires(
	step,
	stepIndex,
	ability,
	graphContext = null
) {
	if ( ! step ) {
		return [];
	}

	const isScalar = Boolean( ability?.input_is_scalar );
	const mappings = Array.isArray( step.input_mappings )
		? step.input_mappings
		: [];
	const wires = [];

	const rawPre = graphContext?.precomputed || null;
	const pre = rawPre && rawPre.steps?.[ stepIndex ] === step ? rawPre : null;
	const hasGraph =
		Boolean( pre ) ||
		( Boolean( graphContext ) &&
			Array.isArray( graphContext.steps ) &&
			Array.isArray( graphContext.edges ) );

	if ( hasGraph ) {
		const stepsList = pre ? pre.steps : graphContext.steps;
		const abilitiesList = pre ? pre.abilities : graphContext.abilities;
		const stepNodeIds =
			pre?.stepNodeIds ||
			graphContext.stepNodeIds ||
			resolveStepNodeIds( stepsList );
		const targetId = stepNodeIds[ stepIndex ];
		const incomingEdges = pre
			? pre.incomingByTarget.get( targetId ) || []
			: graphContext.edges.filter( ( e ) => e.target === targetId );
		const incomingSourceSet = pre
			? pre.incomingSourceSets.get( targetId ) || new Set()
			: new Set( incomingEdges.map( ( e ) => e.source ) );
		const graphInfo =
			pre?.graphInfo ||
			topologicalSortSteps( stepNodeIds, graphContext.edges );
		const orderedParents = graphInfo.parentsByStep[ targetId ] || [];
		const rankOf = ( srcId ) => {
			if ( 'input' === srcId ) {
				return 0;
			}
			const pIdx = orderedParents.indexOf( srcId );
			return pIdx >= 0 ? pIdx + 1 : 100000;
		};

		const labelForStepId = ( srcId ) => {
			let srcIdx;
			if ( pre ) {
				srcIdx = pre.stepIndexById.has( srcId )
					? pre.stepIndexById.get( srcId )
					: -1;
			} else {
				srcIdx = stepNodeIds.indexOf( srcId );
			}
			if ( srcIdx < 0 ) {
				return { num: 0, label: srcId };
			}
			const srcStep = stepsList[ srcIdx ];
			let srcAbility = null;
			if ( pre ) {
				srcAbility = pre.abilitiesByStep[ srcIdx ];
			} else if ( Array.isArray( abilitiesList ) ) {
				srcAbility = getAbility( abilitiesList, srcStep?.ability );
			}
			return {
				num: srcIdx + 1,
				label: srcAbility?.label || `Step ${ srcIdx + 1 }`,
			};
		};

		const rawWires = [];
		mappings.forEach( ( row, pos ) => {
			if ( ! row || typeof row.path !== 'string' || ! row.path.trim() ) {
				return;
			}
			const target =
				typeof row.target === 'string' ? row.target.trim() : '';
			if ( ! isScalar && ! target ) {
				return;
			}
			const sourceNodeId = resolveMappingSourceNodeId(
				row,
				stepIndex,
				stepNodeIds,
				incomingEdges
			);
			if ( ! sourceNodeId || ! incomingSourceSet.has( sourceNodeId ) ) {
				return;
			}
			if ( 'input' === sourceNodeId ) {
				rawWires.push( {
					rank: 0,
					pos,
					wire: {
						target: isScalar ? '' : target,
						sourceKind: 'initial',
						sourceNodeId: 'input',
						upstreamStepNumber: 0,
						upstreamLabel: '',
						sourcePath: row.path.trim(),
					},
				} );
				return;
			}
			const info = labelForStepId( sourceNodeId );
			rawWires.push( {
				rank: rankOf( sourceNodeId ),
				pos,
				wire: {
					target: isScalar ? '' : target,
					sourceKind: 'step',
					sourceNodeId,
					upstreamStepNumber: info.num,
					upstreamLabel: info.label,
					sourcePath: row.path.trim(),
				},
			} );
		} );

		rawWires.sort( ( a, b ) =>
			a.rank !== b.rank ? a.rank - b.rank : a.pos - b.pos
		);
		rawWires.forEach( ( item ) => wires.push( item.wire ) );

		if (
			! wires.length &&
			step.use_previous_output &&
			orderedParents.length > 0
		) {
			const lastParentId = orderedParents[ orderedParents.length - 1 ];
			const info = labelForStepId( lastParentId );
			wires.push( {
				target: '*',
				sourceKind: 'step',
				sourceNodeId: lastParentId,
				upstreamStepNumber: info.num,
				upstreamLabel: info.label,
				sourcePath: '',
				isLegacyPrevious: true,
			} );
		}

		return wires;
	}

	// Legacy linear fallback when called without graphContext.
	mappings.forEach( ( row ) => {
		if ( ! row || typeof row.path !== 'string' || ! row.path.trim() ) {
			return;
		}
		const target = typeof row.target === 'string' ? row.target.trim() : '';
		if ( ! isScalar && ! target ) {
			return;
		}
		const sourceKind =
			row.source === 'initial' || ( ! row.source && stepIndex === 0 )
				? 'initial'
				: 'previous';
		wires.push( {
			target: isScalar ? '' : target,
			sourceKind,
			upstreamStepNumber: sourceKind === 'previous' ? stepIndex : 0,
			sourcePath: row.path.trim(),
		} );
	} );

	if ( ! wires.length && step.use_previous_output && stepIndex > 0 ) {
		wires.push( {
			target: '*',
			sourceKind: 'previous',
			upstreamStepNumber: stepIndex,
			sourcePath: '',
			isLegacyPrevious: true,
		} );
	}

	return wires;
}

/**
 * Find the incoming wire that supplies `fieldPath` (either exact target match,
 * ancestor object match like `where` supplying `where.type`, scalar wire, or
 * legacy `use_previous_output`). When multiple fan-in wires match the same
 * target, returns the last wire in topological order (matching runner precedence).
 *
 * @param {string}  fieldPath Dot path ('' for scalar root).
 * @param {Array}   wires     Output of getIncomingWires().
 * @param {boolean} isScalar  Whether the ability has scalar input.
 * @return {Object|null} Matching wire info or null.
 */
export function findWireForPath( fieldPath, wires, isScalar = false ) {
	if ( ! Array.isArray( wires ) || ! wires.length ) {
		return null;
	}

	if ( isScalar ) {
		return wires[ wires.length - 1 ] || null;
	}

	// Prefer exact match first (last writer wins in deterministic parent order).
	for ( let i = wires.length - 1; i >= 0; i-- ) {
		if ( wires[ i ]?.target === fieldPath ) {
			return wires[ i ];
		}
	}

	// Check ancestor object wire (e.g. target "where" covers "where.type").
	const segments = toPathSegments( fieldPath );
	for ( let i = segments.length - 1; i >= 1; i-- ) {
		const ancestor = segments.slice( 0, i ).join( '.' );
		for ( let j = wires.length - 1; j >= 0; j-- ) {
			if ( wires[ j ]?.target === ancestor ) {
				return { ...wires[ j ], viaAncestor: ancestor };
			}
		}
	}

	// Legacy use_previous_output covers top-level object input.
	const legacy = wires.find( ( w ) => w?.isLegacyPrevious );
	if ( legacy ) {
		return legacy;
	}

	return null;
}

/**
 * Check whether any incoming wire targets a descendant of `objectPath`
 * (e.g., `where.status` is a descendant of `where`).
 *
 * @param {string} objectPath Dot path to nested object.
 * @param {Array}  wires      Output of getIncomingWires().
 * @return {boolean}
 */
export function hasDescendantWire( objectPath, wires ) {
	if (
		typeof objectPath !== 'string' ||
		! objectPath ||
		! Array.isArray( wires ) ||
		! wires.length
	) {
		return false;
	}
	const prefix = `${ objectPath }.`;
	return wires.some(
		( w ) => typeof w?.target === 'string' && w.target.startsWith( prefix )
	);
}

/**
 * Determine whether a static value satisfies a required leaf property schema.
 *
 * @param {*}       val        Value from step.input.
 * @param {boolean} keyExists  Whether the key exists on the parent object.
 * @param {Object}  propSchema Property JSON Schema.
 * @return {boolean}
 */
function isRequiredLeafSatisfied( val, keyExists, propSchema ) {
	if ( ! keyExists || val === undefined ) {
		return false;
	}

	const typeInfo = normalizeSchemaTypes( propSchema );

	if ( val === null ) {
		return typeInfo.nullable;
	}

	if ( isPrimitiveEnum( propSchema?.enum ) ) {
		return propSchema.enum.includes( val );
	}

	if ( typeInfo.isMixed ) {
		if ( typeof val === 'string' ) {
			return hasTemplateTokens( val ) || val.trim() !== '';
		}
		return true;
	}

	switch ( typeInfo.primaryType ) {
		case 'string':
			return (
				typeof val === 'string' &&
				( hasTemplateTokens( val ) || val.trim() !== '' )
			);
		case 'integer':
			return typeof val === 'number' && Number.isInteger( val );
		case 'number':
			return typeof val === 'number' && Number.isFinite( val );
		case 'boolean':
			return typeof val === 'boolean';
		case 'array':
			if ( ! Array.isArray( val ) ) {
				return false;
			}
			if (
				typeof propSchema.minItems === 'number' &&
				val.length < propSchema.minItems
			) {
				return false;
			}
			return true;
		case 'object':
			return isPlainObject( val );
		default:
			return true;
	}
}

/**
 * Validate a step's static input combined with its incoming Data Filter
 * mappings against the ability's `input_schema`.
 *
 * Returns:
 * - `missing`: required properties missing from both static input and wires
 *   (including nested required fields like `where.type`).
 * - `wired`: map of field dot-path -> incoming wire descriptor for all visible
 *   fields satisfied by an incoming wire.
 * - `constraintIssues`: numeric min/max bound violations on static values.
 * - `isValid`: true when `missing.length === 0`.
 *
 * @param {Object|null} step               Step definition.
 * @param {Object|null} ability            Ability catalog entry.
 * @param {number}      stepIndex          0-based step index.
 * @param {Object|null} [graphContext]     Optional DAG context `{ steps, stepNodeIds, edges, abilities }`.
 * @param {Array|null}  [precomputedWires] Optional precomputed incoming wires list.
 * @return {{ missing: Array<{ path: string, key: string, label: string }>, wired: Object, constraintIssues: Object, collisions: Array<{ target: string, sources: string[] }>, isValid: boolean }}
 */
export function validateStepInputs(
	step,
	ability,
	stepIndex,
	graphContext = null,
	precomputedWires = null
) {
	const result = {
		missing: [],
		wired: {},
		templated: {},
		constraintIssues: {},
		collisions: [],
		loopMismatches: [],
		isValid: true,
	};

	if ( ! step || ! ability || ! isPlainObject( ability.input_schema ) ) {
		return result;
	}

	const rawPre = graphContext?.precomputed || null;
	const pre = rawPre && rawPre.steps?.[ stepIndex ] === step ? rawPre : null;
	const schema = ability.input_schema;
	const wires =
		precomputedWires ||
		getIncomingWires( step, stepIndex, ability, graphContext );

	if ( pre ) {
		const targetId = pre.stepNodeIds[ stepIndex ];
		const incomingEdges = pre.incomingByTarget.get( targetId ) || [];
		result.collisions = findMappingTargetCollisions(
			step.input_mappings,
			stepIndex,
			pre.stepNodeIds,
			incomingEdges,
			Boolean( ability.input_is_scalar )
		);
		result.loopMismatches =
			pre.incomingLoopMismatchesByStep[ stepIndex ] || [];
	} else {
		if (
			graphContext &&
			Array.isArray( graphContext.steps ) &&
			Array.isArray( graphContext.edges )
		) {
			const stepNodeIds =
				graphContext.stepNodeIds ||
				resolveStepNodeIds( graphContext.steps );
			const targetId = stepNodeIds[ stepIndex ];
			const incomingEdges = graphContext.edges.filter(
				( e ) => e.target === targetId
			);
			result.collisions = findMappingTargetCollisions(
				step.input_mappings,
				stepIndex,
				stepNodeIds,
				incomingEdges,
				Boolean( ability.input_is_scalar )
			);
		}

		if ( graphContext && Array.isArray( graphContext.steps ) ) {
			result.loopMismatches = findLoopMismatchesForStep(
				step,
				stepIndex,
				graphContext
			);
		}
	}

	if ( ability.input_is_scalar ) {
		const wire = findWireForPath( '', wires, true );
		if ( wire ) {
			result.wired[ '' ] = wire;
		}
		if (
			typeof step.input === 'string' &&
			hasTemplateTokens( step.input )
		) {
			result.templated[ '' ] = true;
		}
		return result;
	}

	const rootInput = isPlainObject( step.input ) ? step.input : {};

	const walkObject = (
		objSchema,
		currentInput,
		prefix,
		depth,
		parentRequired
	) => {
		if ( depth >= MAX_SCHEMA_DEPTH ) {
			return;
		}

		const visible = getVisibleProperties( objSchema );

		visible.forEach( ( prop ) => {
			const path = prefix ? `${ prefix }.${ prop.key }` : prop.key;
			const wire = findWireForPath( path, wires, false );
			const keyExists =
				isPlainObject( currentInput ) &&
				Object.prototype.hasOwnProperty.call( currentInput, prop.key );
			const val = keyExists ? currentInput[ prop.key ] : undefined;

			if ( wire ) {
				result.wired[ path ] = wire;
			}
			if (
				keyExists &&
				typeof val === 'string' &&
				hasTemplateTokens( val )
			) {
				result.templated[ path ] = true;
			}

			const nestedVisible = getVisibleProperties( prop.schema );
			const isStructuredObject =
				depth + 1 < MAX_SCHEMA_DEPTH && nestedVisible.length > 0;

			if ( isStructuredObject ) {
				// If the whole object is satisfied by an incoming wire, its
				// children are supplied at runtime; still record any explicit
				// or inherited descendant wires for UI visibility.
				if ( wire ) {
					const markWiredDescendants = (
						parentSchema,
						parentPath,
						currentDepth
					) => {
						if ( currentDepth >= MAX_SCHEMA_DEPTH ) {
							return;
						}
						getVisibleProperties( parentSchema ).forEach(
							( child ) => {
								const childPath = `${ parentPath }.${ child.key }`;
								const childWire = findWireForPath(
									childPath,
									wires,
									false
								);
								if ( childWire ) {
									result.wired[ childPath ] = childWire;
								}
								if (
									currentDepth + 1 < MAX_SCHEMA_DEPTH &&
									getVisibleProperties( child.schema )
										.length > 0
								) {
									markWiredDescendants(
										child.schema,
										childPath,
										currentDepth + 1
									);
								}
							}
						);
					};
					markWiredDescendants( prop.schema, path, depth + 1 );
					return;
				}

				const childDescendantWire = hasDescendantWire( path, wires );
				const hasObjectValue = isPlainObject( val );
				const isEffectiveRequired = parentRequired && prop.required;

				// Check nested fields if this object is required, already
				// present in static input, or targeted by a descendant wire.
				if (
					isEffectiveRequired ||
					hasObjectValue ||
					childDescendantWire
				) {
					const hasRequiredChildren = nestedVisible.some(
						( c ) => c.required
					);

					if ( hasRequiredChildren ) {
						walkObject(
							prop.schema,
							hasObjectValue ? val : {},
							path,
							depth + 1,
							true
						);
					} else {
						// Still scan optional children to populate `wired` and
						// check nested numeric bounds / deeper required objects.
						walkObject(
							prop.schema,
							hasObjectValue ? val : {},
							path,
							depth + 1,
							false
						);
						if (
							isEffectiveRequired &&
							! hasObjectValue &&
							! childDescendantWire
						) {
							result.missing.push( {
								path,
								key: prop.key,
								label: formatFieldLabel(
									prop.key,
									prop.schema
								),
							} );
						}
					}
				}
				return;
			}

			// Leaf property: check format, minItems, and numeric constraints
			// when statically provided.
			if ( ! wire && keyExists ) {
				if ( typeof val === 'number' && Number.isFinite( val ) ) {
					if (
						typeof prop.schema.minimum === 'number' &&
						val < prop.schema.minimum
					) {
						result.constraintIssues[ path ] = {
							kind: 'minimum',
							limit: prop.schema.minimum,
						};
					} else if (
						typeof prop.schema.maximum === 'number' &&
						val > prop.schema.maximum
					) {
						result.constraintIssues[ path ] = {
							kind: 'maximum',
							limit: prop.schema.maximum,
						};
					}
				} else if (
					typeof val === 'string' &&
					val.trim() === '' &&
					typeof prop.schema.format === 'string' &&
					prop.schema.format
				) {
					result.constraintIssues[ path ] = {
						kind: 'empty_format',
						format: prop.schema.format,
					};
				} else if (
					Array.isArray( val ) &&
					typeof prop.schema.minItems === 'number' &&
					val.length < prop.schema.minItems
				) {
					result.constraintIssues[ path ] = {
						kind: 'minItems',
						limit: prop.schema.minItems,
					};
				}
			}

			// Leaf required check.
			if ( parentRequired && prop.required && ! wire ) {
				if (
					! isRequiredLeafSatisfied( val, keyExists, prop.schema )
				) {
					result.missing.push( {
						path,
						key: prop.key,
						label: formatFieldLabel( prop.key, prop.schema ),
					} );
				}
			}
		} );
	};

	walkObject( schema, rootInput, '', 0, true );
	result.isValid = result.missing.length === 0;
	return result;
}

const MAX_TEMPLATE_WALK_DEPTH = 10;

/**
 * Whether a single dot-path segment represents an array index (`0`, `1`, …)
 * or wildcard (`*`).
 *
 * @param {string} segment Dot-path segment.
 * @return {boolean}
 */
function isArrayIndexSegment( segment ) {
	return segment === '*' || /^\d+$/.test( segment );
}

/**
 * Determine whether an upstream ability's unlooped output is known to be a
 * non-array (object or scalar), meaning leading array segments (`*` / `0`)
 * cannot match unless the step is looped.
 *
 * @param {Object|null} ability Upstream ability catalog entry.
 * @return {boolean}
 */
function isUpstreamOutputNonArray( ability ) {
	if ( ! ability ) {
		return false;
	}

	if ( isPlainObject( ability.output_schema ) ) {
		const { types } = normalizeSchemaTypes( ability.output_schema );
		if ( types.includes( 'array' ) ) {
			return false;
		}
		if ( types.length > 0 ) {
			return true;
		}
	}

	const summaryKind = ability.output_summary?.kind;
	if ( summaryKind === 'object' || summaryKind === 'single_value' ) {
		return true;
	}
	if ( summaryKind === 'array' ) {
		return false;
	}

	if (
		Array.isArray( ability.output_paths ) &&
		ability.output_paths.length > 0
	) {
		return ! ability.output_paths.some( ( p ) => {
			const first =
				typeof p?.value === 'string' ? p.value.split( '.' )[ 0 ] : '';
			return isArrayIndexSegment( first );
		} );
	}

	return false;
}

/**
 * Inspect whether an ability's unlooped output is a 1D array of non-arrays
 * (e.g. `array<object>`), so a double leading array segment like `*.0.id` or
 * `*.*.id` is recognizable as a stale loop prefix when unlooped.
 *
 * @param {Object|null} ability Upstream ability catalog entry.
 * @return {{ is1D: boolean, itemProperties: Object|null }}
 */
function inspect1DArrayOutput( ability ) {
	if ( ! isPlainObject( ability?.output_schema ) ) {
		return { is1D: false, itemProperties: null };
	}
	const { types } = normalizeSchemaTypes( ability.output_schema );
	if (
		types.length !== 1 ||
		types[ 0 ] !== 'array' ||
		! isPlainObject( ability.output_schema.items )
	) {
		return { is1D: false, itemProperties: null };
	}
	const itemTypes = normalizeSchemaTypes( ability.output_schema.items ).types;
	if ( itemTypes.length === 0 || itemTypes.includes( 'array' ) ) {
		return { is1D: false, itemProperties: null };
	}
	return {
		is1D: true,
		itemProperties: isPlainObject( ability.output_schema.items.properties )
			? ability.output_schema.items.properties
			: null,
	};
}

/**
 * Check whether a dot path targeting an upstream step's output mismatches that
 * step's current loop state.
 *
 * - When `upstreamLoops` is true, runtime output is wrapped in an outer array
 *   so any non-`$` path not starting with `*` or a numeric index will miss.
 * - When `upstreamLoops` is false, a leading `*` or numeric index will miss
 *   whenever the ability's unlooped output is known to be a non-array (or a
 *   1D array followed by a second array segment).
 *
 * @param {string}      path                            Dot path to check.
 * @param {boolean}     upstreamLoops                   Whether the upstream step has an active loop.
 * @param {Object|null} [upstreamAbility]               Optional upstream ability catalog entry.
 * @param {boolean}     [upstreamIsLoopContainer=false] Whether the upstream step is a Loop Container.
 * @return {{ reason: 'missing_loop_prefix'|'stale_loop_prefix', path: string }|null}
 */
export function getLoopPathMismatch(
	path,
	upstreamLoops,
	upstreamAbility = null,
	upstreamIsLoopContainer = false
) {
	const trimmed = typeof path === 'string' ? path.trim() : '';
	if ( ! trimmed || trimmed === '$' ) {
		return null;
	}

	const segments = trimmed.split( '.' ).filter( Boolean );
	if ( ! segments.length ) {
		return null;
	}

	const first = segments[ 0 ];

	if ( upstreamIsLoopContainer ) {
		if (
			first === 'input_count' ||
			first === 'iteration_count' ||
			first === 'results_count'
		) {
			return null;
		}
		if ( first === 'results' ) {
			if ( segments.length === 1 ) {
				return null;
			}
			if ( isArrayIndexSegment( segments[ 1 ] ) ) {
				return null;
			}
		}
		return {
			reason: 'missing_loop_prefix',
			path: trimmed,
		};
	}

	const startsWithArray = isArrayIndexSegment( first );

	if ( Boolean( upstreamLoops ) ) {
		if ( ! startsWithArray ) {
			return {
				reason: 'missing_loop_prefix',
				path: trimmed,
			};
		}
		return null;
	}

	if (
		first === 'results' &&
		segments.length >= 2 &&
		isArrayIndexSegment( segments[ 1 ] )
	) {
		const props = upstreamAbility?.output_schema?.properties;
		if (
			isUpstreamOutputNonArray( upstreamAbility ) &&
			! (
				isPlainObject( props ) &&
				Object.prototype.hasOwnProperty.call( props, 'results' )
			)
		) {
			return {
				reason: 'stale_loop_prefix',
				path: trimmed,
			};
		}
	}

	if ( ! startsWithArray ) {
		return null;
	}

	if ( isUpstreamOutputNonArray( upstreamAbility ) ) {
		const props = upstreamAbility?.output_schema?.properties;
		if (
			isPlainObject( props ) &&
			Object.prototype.hasOwnProperty.call( props, first )
		) {
			return null;
		}
		return {
			reason: 'stale_loop_prefix',
			path: trimmed,
		};
	}

	const arrInfo = inspect1DArrayOutput( upstreamAbility );
	if (
		arrInfo.is1D &&
		segments.length >= 2 &&
		isArrayIndexSegment( segments[ 1 ] )
	) {
		if (
			arrInfo.itemProperties &&
			Object.prototype.hasOwnProperty.call(
				arrInfo.itemProperties,
				segments[ 1 ]
			)
		) {
			return null;
		}
		return {
			reason: 'stale_loop_prefix',
			path: trimmed,
		};
	}

	return null;
}

/**
 * Produce an updated dot path for a loop-mismatched mapping path.
 *
 * @param {string}  path                    Original dot path.
 * @param {string}  reason                  'missing_loop_prefix' | 'stale_loop_prefix'.
 * @param {string}  [prefix='*']            Loop prefix to add ('*' or '0') when enabling.
 * @param {boolean} [isLoopContainer=false] Whether the upstream step is a Loop Container.
 * @return {string}
 */
export function rewritePathForLoopMismatch(
	path,
	reason,
	prefix = '*',
	isLoopContainer = false
) {
	const trimmed = typeof path === 'string' ? path.trim() : '';
	if ( ! trimmed ) {
		return '';
	}
	if ( reason === 'missing_loop_prefix' ) {
		const cleanPrefix = prefix === '0' ? '0' : '*';
		if ( isLoopContainer ) {
			const segments = trimmed.split( '.' ).filter( Boolean );
			let rest = trimmed;
			if ( segments[ 0 ] === 'results' && segments.length > 1 ) {
				rest = segments.slice( 1 ).join( '.' );
			} else if (
				isArrayIndexSegment( segments[ 0 ] ) &&
				segments.length > 1
			) {
				rest = segments.slice( 1 ).join( '.' );
			}
			return `results.${ cleanPrefix }.${ rest }`;
		}
		return `${ cleanPrefix }.${ trimmed }`;
	}
	if ( reason === 'stale_loop_prefix' ) {
		const segments = trimmed.split( '.' ).filter( Boolean );
		if (
			segments[ 0 ] === 'results' &&
			segments.length >= 2 &&
			isArrayIndexSegment( segments[ 1 ] )
		) {
			return segments.slice( 2 ).join( '.' ) || '$';
		}
		const rest = segments.slice( 1 ).join( '.' );
		return rest || '$';
	}
	return trimmed;
}

/**
 * Whether a single loop mismatch issue can be safely auto-rewritten.
 *
 * All Data Filter mappings are auto-fixable. Template tokens are auto-fixable
 * except a bare `{{previous.*}}` / `{{previous.0}}` when stripping the loop
 * prefix (since `{{previous}}` without a dot is not a valid Baton token).
 *
 * @param {Object|null} issue Mismatch descriptor.
 * @return {boolean}
 */
export function canAutoFixLoopMismatch( issue ) {
	if ( ! issue ) {
		return false;
	}
	if ( issue.kind === 'mapping' ) {
		return true;
	}
	if ( issue.kind === 'template' ) {
		if ( issue.reason === 'missing_loop_prefix' ) {
			return true;
		}
		if ( issue.reason === 'stale_loop_prefix' ) {
			const segments =
				typeof issue.path === 'string'
					? issue.path.split( '.' ).filter( Boolean )
					: [];
			if ( segments.length > 1 ) {
				return true;
			}
			return issue.root === 'steps';
		}
	}
	return false;
}

/**
 * Recursively collect unescaped Baton template tokens from a step's static input.
 *
 * @param {*}      input  Step static input value.
 * @param {string} prefix Current field dot path.
 * @param {number} depth  Current recursion depth.
 * @return {Array<{ field: string, token: string, root: string, rawPath: string }>}
 */
function collectTemplateTokensFromInput( input, prefix = '', depth = 0 ) {
	if (
		depth >= MAX_TEMPLATE_WALK_DEPTH ||
		input === null ||
		input === undefined
	) {
		return [];
	}

	if ( typeof input === 'string' ) {
		if ( ! input.includes( '{{' ) ) {
			return [];
		}
		const found = [];
		TEMPLATE_TOKEN_PATTERN.lastIndex = 0;
		let match = TEMPLATE_TOKEN_PATTERN.exec( input );
		while ( match ) {
			if ( ! match[ 1 ] ) {
				found.push( {
					field: prefix,
					token: match[ 0 ],
					root: match[ 2 ],
					rawPath: match[ 3 ],
				} );
			}
			match = TEMPLATE_TOKEN_PATTERN.exec( input );
		}
		TEMPLATE_TOKEN_PATTERN.lastIndex = 0;
		return found;
	}

	if ( Array.isArray( input ) ) {
		const found = [];
		input.forEach( ( item, idx ) => {
			const childPrefix = prefix ? `${ prefix }.${ idx }` : `${ idx }`;
			found.push(
				...collectTemplateTokensFromInput(
					item,
					childPrefix,
					depth + 1
				)
			);
		} );
		return found;
	}

	if ( isPlainObject( input ) ) {
		const found = [];
		Object.keys( input ).forEach( ( key ) => {
			const childPrefix = prefix ? `${ prefix }.${ key }` : key;
			found.push(
				...collectTemplateTokensFromInput(
					input[ key ],
					childPrefix,
					depth + 1
				)
			);
		} );
		return found;
	}

	return [];
}

/**
 * Resolve which upstream step node ID and relative dot path a template token
 * references, or null for `initial` / whole-step `{{steps.<id>}}` tokens.
 *
 * @param {string}      root             Token root ('previous' | 'initial' | 'steps').
 * @param {string}      rawPath          Token path portion after root dot.
 * @param {string|null} lastDirectParent Last topological direct parent step ID.
 * @return {{ sourceNodeId: string, dotPath: string }|null}
 */
function resolveTemplateTokenSource( root, rawPath, lastDirectParent ) {
	if ( root === 'previous' ) {
		if ( ! lastDirectParent ) {
			return null;
		}
		return {
			sourceNodeId: lastDirectParent,
			dotPath: rawPath,
		};
	}
	if ( root === 'steps' ) {
		const dotIdx = rawPath.indexOf( '.' );
		if ( dotIdx < 0 ) {
			return null;
		}
		return {
			sourceNodeId: rawPath.slice( 0, dotIdx ),
			dotPath: rawPath.slice( dotIdx + 1 ),
		};
	}
	return null;
}

/**
 * Build a shared O(N + E) workflow graph index containing topological sort,
 * O(1) node/edge adjacency maps, resolved abilities, and BOTH incoming and
 * downstream loop mismatches for every step in a single pass.
 *
 * Pass the returned object as `precomputed` to `validateStepInputs`,
 * `getIncomingWires`, `findLoopMismatchesForStep`,
 * `findLoopMismatchedDownstreamRefs`, `extractRunLoopFailureDiagnostics`, and
 * `getTemplateTokenCatalog` to eliminate O(N^2) / O(N^3) repeated graph walks.
 *
 * @param {Object[]}             steps     Workflow steps array.
 * @param {Array|null|undefined} edges     Workflow DAG edges array (or null/undefined for linear).
 * @param {Object[]}             abilities Abilities catalog.
 * @return {Object} Precomputed workflow graph index.
 */
export function buildWorkflowGraphIndex(
	steps = [],
	edges = null,
	abilities = []
) {
	const safeSteps = Array.isArray( steps ) ? steps : [];
	const safeAbilities = Array.isArray( abilities ) ? abilities : [];
	const base = buildGraphIndex( safeSteps, edges );
	const {
		stepNodeIds,
		stepIndexById,
		normalizedEdges,
		graphInfo,
		incomingByTarget,
		incomingSourceSets,
		outgoingBySource,
		edgeSet,
	} = base;

	const abilitiesByStep = safeSteps.map( ( step ) =>
		getAbility( safeAbilities, step?.ability )
	);
	const incomingLoopMismatchesByStep = safeSteps.map( () => [] );
	const downstreamLoopMismatchesByStep = safeSteps.map( () => [] );

	for (
		let targetIndex = 0;
		targetIndex < safeSteps.length;
		targetIndex += 1
	) {
		const targetStep = safeSteps[ targetIndex ];
		if ( ! targetStep ) {
			continue;
		}
		const targetNodeId = stepNodeIds[ targetIndex ];
		const targetAbility = abilitiesByStep[ targetIndex ];
		const incomingEdges = incomingByTarget.get( targetNodeId ) || [];
		const incomingSourceSet =
			incomingSourceSets.get( targetNodeId ) || new Set();
		const directParents = graphInfo.parentsByStep[ targetNodeId ] || [];
		const lastDirectParent =
			directParents.length > 0
				? directParents[ directParents.length - 1 ]
				: null;

		const resolveUpstream = ( nodeId ) => {
			if ( ! nodeId || nodeId === 'input' ) {
				return null;
			}
			const idx = stepIndexById.has( nodeId )
				? stepIndexById.get( nodeId )
				: -1;
			if ( idx < 0 || idx === targetIndex ) {
				return null;
			}
			const upstreamStep = safeSteps[ idx ];
			const isContainer = upstreamStep?.type === 'loop';
			return {
				idx,
				nodeId,
				isContainer,
				loops: isContainer || Boolean( upstreamStep?.loop?.field ),
				ability: abilitiesByStep[ idx ],
				label: isContainer
					? upstreamStep.label || 'Loop'
					: abilitiesByStep[ idx ]?.label || '',
			};
		};

		if ( Array.isArray( targetStep.input_mappings ) ) {
			for (
				let mappingIndex = 0;
				mappingIndex < targetStep.input_mappings.length;
				mappingIndex += 1
			) {
				const row = targetStep.input_mappings[ mappingIndex ];
				if ( ! row || typeof row.path !== 'string' ) {
					continue;
				}
				const sourceNodeId = resolveMappingSourceNodeId(
					row,
					targetIndex,
					stepNodeIds,
					incomingEdges
				);
				if (
					! sourceNodeId ||
					! incomingSourceSet.has( sourceNodeId )
				) {
					continue;
				}
				const upstream = resolveUpstream( sourceNodeId );
				if ( ! upstream ) {
					continue;
				}
				const mismatch = getLoopPathMismatch(
					row.path,
					upstream.loops,
					upstream.ability,
					upstream.isContainer
				);
				if ( ! mismatch ) {
					continue;
				}
				const issue = {
					kind: 'mapping',
					reason: mismatch.reason,
					upstreamStepIndex: upstream.idx,
					upstreamNodeId: upstream.nodeId,
					upstreamStepNumber: upstream.idx + 1,
					upstreamAbilityLabel: upstream.label,
					targetStepIndex: targetIndex,
					targetNodeId,
					targetStepNumber: targetIndex + 1,
					targetAbilityLabel: targetAbility?.label || '',
					mappingIndex,
					path: mismatch.path,
					field: targetAbility?.input_is_scalar
						? ''
						: ( row.target || '' ).trim(),
				};
				incomingLoopMismatchesByStep[ targetIndex ].push( issue );
				downstreamLoopMismatchesByStep[ upstream.idx ].push( issue );
			}
		}

		const tokens = collectTemplateTokensFromInput( targetStep.input );
		for ( let t = 0; t < tokens.length; t += 1 ) {
			const entry = tokens[ t ];
			const resolved = resolveTemplateTokenSource(
				entry.root,
				entry.rawPath,
				lastDirectParent
			);
			if ( ! resolved ) {
				continue;
			}
			const upstream = resolveUpstream( resolved.sourceNodeId );
			if ( ! upstream ) {
				continue;
			}
			const mismatch = getLoopPathMismatch(
				resolved.dotPath,
				upstream.loops,
				upstream.ability,
				upstream.isContainer
			);
			if ( ! mismatch ) {
				continue;
			}
			const issue = {
				kind: 'template',
				reason: mismatch.reason,
				upstreamStepIndex: upstream.idx,
				upstreamNodeId: upstream.nodeId,
				upstreamStepNumber: upstream.idx + 1,
				upstreamAbilityLabel: upstream.label,
				targetStepIndex: targetIndex,
				targetNodeId,
				targetStepNumber: targetIndex + 1,
				targetAbilityLabel: targetAbility?.label || '',
				token: entry.token,
				root: entry.root,
				path: mismatch.path,
				field: entry.field,
			};
			incomingLoopMismatchesByStep[ targetIndex ].push( issue );
			downstreamLoopMismatchesByStep[ upstream.idx ].push( issue );
		}
	}

	return {
		steps: safeSteps,
		abilities: safeAbilities,
		stepNodeIds,
		stepIndexById,
		normalizedEdges,
		graphInfo,
		incomingByTarget,
		incomingSourceSets,
		outgoingBySource,
		edgeSet,
		abilitiesByStep,
		incomingLoopMismatchesByStep,
		downstreamLoopMismatchesByStep,
	};
}

/**
 * Find all downstream Data Filter mappings and template tokens whose paths
 * mismatch a specific upstream step's current loop state (`step.loop?.field`).
 *
 * @param {Object}   params
 * @param {number}   params.stepIndex     0-based index of the upstream step.
 * @param {Object[]} params.steps         Workflow steps array.
 * @param {Array}    [params.edges]       Workflow DAG edges array (or null/undefined for linear).
 * @param {Object[]} [params.abilities]   Abilities catalog.
 * @param {Object}   [params.precomputed] Optional output of `buildWorkflowGraphIndex()`.
 * @return {Array<Object>} List of mismatch descriptors.
 */
export function findLoopMismatchedDownstreamRefs( {
	stepIndex,
	steps = [],
	edges = null,
	abilities = [],
	precomputed = null,
} ) {
	if ( precomputed?.downstreamLoopMismatchesByStep ) {
		return precomputed.downstreamLoopMismatchesByStep[ stepIndex ] || [];
	}
	if (
		! Array.isArray( steps ) ||
		stepIndex < 0 ||
		stepIndex >= steps.length
	) {
		return [];
	}

	const stepNodeIds = resolveStepNodeIds( steps );
	const upstreamNodeId = stepNodeIds[ stepIndex ];
	const upstreamStep = steps[ stepIndex ];
	if ( ! upstreamNodeId || ! upstreamStep ) {
		return [];
	}

	const upstreamIsContainer = upstreamStep?.type === 'loop';
	const upstreamLoops =
		upstreamIsContainer || Boolean( upstreamStep?.loop?.field );
	const upstreamAbility = getAbility( abilities, upstreamStep.ability );
	const upstreamLabel = upstreamIsContainer
		? upstreamStep.label || 'Loop'
		: upstreamAbility?.label || '';
	const normalizedEdges = normalizeEdges( edges, stepNodeIds );
	const graphInfo = topologicalSortSteps( stepNodeIds, normalizedEdges );
	const issues = [];

	steps.forEach( ( targetStep, targetIndex ) => {
		if ( targetIndex === stepIndex || ! targetStep ) {
			return;
		}

		const targetNodeId = stepNodeIds[ targetIndex ];
		const targetAbility = getAbility( abilities, targetStep.ability );
		const incomingEdges = normalizedEdges.filter(
			( e ) => e.target === targetNodeId
		);
		const incomingSourceSet = new Set(
			incomingEdges.map( ( e ) => e.source )
		);
		const directParents = graphInfo.parentsByStep[ targetNodeId ] || [];
		const lastDirectParent =
			directParents.length > 0
				? directParents[ directParents.length - 1 ]
				: null;

		// 1. Check Data Filter input_mappings referencing upstreamNodeId.
		if (
			incomingSourceSet.has( upstreamNodeId ) &&
			Array.isArray( targetStep.input_mappings )
		) {
			targetStep.input_mappings.forEach( ( row, mappingIndex ) => {
				if ( ! row || typeof row.path !== 'string' ) {
					return;
				}
				const resolvedSource = resolveMappingSourceNodeId(
					row,
					targetIndex,
					stepNodeIds,
					incomingEdges
				);
				if ( resolvedSource !== upstreamNodeId ) {
					return;
				}
				const mismatch = getLoopPathMismatch(
					row.path,
					upstreamLoops,
					upstreamAbility,
					upstreamIsContainer
				);
				if ( ! mismatch ) {
					return;
				}
				issues.push( {
					kind: 'mapping',
					reason: mismatch.reason,
					upstreamStepIndex: stepIndex,
					upstreamNodeId,
					upstreamStepNumber: stepIndex + 1,
					upstreamAbilityLabel: upstreamLabel,
					targetStepIndex: targetIndex,
					targetNodeId,
					targetStepNumber: targetIndex + 1,
					targetAbilityLabel: targetAbility?.label || '',
					mappingIndex,
					path: mismatch.path,
					field: targetAbility?.input_is_scalar
						? ''
						: ( row.target || '' ).trim(),
				} );
			} );
		}

		// 2. Check template tokens in targetStep.input referencing upstreamNodeId.
		const tokens = collectTemplateTokensFromInput( targetStep.input );
		tokens.forEach( ( entry ) => {
			const resolved = resolveTemplateTokenSource(
				entry.root,
				entry.rawPath,
				lastDirectParent
			);
			if ( ! resolved || resolved.sourceNodeId !== upstreamNodeId ) {
				return;
			}
			const mismatch = getLoopPathMismatch(
				resolved.dotPath,
				upstreamLoops,
				upstreamAbility,
				upstreamIsContainer
			);
			if ( ! mismatch ) {
				return;
			}
			issues.push( {
				kind: 'template',
				reason: mismatch.reason,
				upstreamStepIndex: stepIndex,
				upstreamNodeId,
				upstreamStepNumber: stepIndex + 1,
				upstreamAbilityLabel: upstreamLabel,
				targetStepIndex: targetIndex,
				targetNodeId,
				targetStepNumber: targetIndex + 1,
				targetAbilityLabel: targetAbility?.label || '',
				token: entry.token,
				root: entry.root,
				path: mismatch.path,
				field: entry.field,
			} );
		} );
	} );

	return issues;
}

/**
 * Find all loop path mismatches on a single downstream step (checking its
 * incoming Data Filter mappings and static input template tokens against every
 * referenced upstream step's loop state).
 *
 * @param {Object|null} step         Target step definition.
 * @param {number}      stepIndex    0-based target step index.
 * @param {Object|null} graphContext `{ steps, stepNodeIds?, edges?, abilities? }`.
 * @return {Array<Object>}
 */
export function findLoopMismatchesForStep( step, stepIndex, graphContext ) {
	if (
		graphContext?.precomputed?.incomingLoopMismatchesByStep &&
		graphContext.precomputed.steps?.[ stepIndex ] === step
	) {
		return (
			graphContext.precomputed.incomingLoopMismatchesByStep[
				stepIndex
			] || []
		);
	}
	if (
		! step ||
		! graphContext ||
		! Array.isArray( graphContext.steps ) ||
		stepIndex < 0
	) {
		return [];
	}

	const { steps, abilities = [] } = graphContext;
	const stepNodeIds = graphContext.stepNodeIds || resolveStepNodeIds( steps );
	const targetNodeId = stepNodeIds[ stepIndex ];
	if ( ! targetNodeId ) {
		return [];
	}

	const normalizedEdges = normalizeEdges( graphContext.edges, stepNodeIds );
	const graphInfo = topologicalSortSteps( stepNodeIds, normalizedEdges );
	const incomingEdges = normalizedEdges.filter(
		( e ) => e.target === targetNodeId
	);
	const incomingSourceSet = new Set( incomingEdges.map( ( e ) => e.source ) );
	const directParents = graphInfo.parentsByStep[ targetNodeId ] || [];
	const lastDirectParent =
		directParents.length > 0
			? directParents[ directParents.length - 1 ]
			: null;
	const targetAbility = getAbility( abilities, step.ability );
	const issues = [];

	const resolveUpstreamMeta = ( nodeId ) => {
		if ( ! nodeId || nodeId === 'input' ) {
			return null;
		}
		const idx = stepNodeIds.indexOf( nodeId );
		if ( idx < 0 || idx === stepIndex ) {
			return null;
		}
		const upstreamStep = steps[ idx ];
		const isContainer = upstreamStep?.type === 'loop';
		const upstreamAbility = getAbility( abilities, upstreamStep?.ability );
		return {
			idx,
			nodeId,
			isContainer,
			loops: isContainer || Boolean( upstreamStep?.loop?.field ),
			ability: upstreamAbility,
			label: isContainer
				? upstreamStep.label || 'Loop'
				: upstreamAbility?.label || '',
		};
	};

	if ( Array.isArray( step.input_mappings ) ) {
		step.input_mappings.forEach( ( row, mappingIndex ) => {
			if ( ! row || typeof row.path !== 'string' ) {
				return;
			}
			const sourceNodeId = resolveMappingSourceNodeId(
				row,
				stepIndex,
				stepNodeIds,
				incomingEdges
			);
			if ( ! sourceNodeId || ! incomingSourceSet.has( sourceNodeId ) ) {
				return;
			}
			const upstream = resolveUpstreamMeta( sourceNodeId );
			if ( ! upstream ) {
				return;
			}
			const mismatch = getLoopPathMismatch(
				row.path,
				upstream.loops,
				upstream.ability,
				upstream.isContainer
			);
			if ( ! mismatch ) {
				return;
			}
			issues.push( {
				kind: 'mapping',
				reason: mismatch.reason,
				upstreamStepIndex: upstream.idx,
				upstreamNodeId: upstream.nodeId,
				upstreamStepNumber: upstream.idx + 1,
				upstreamAbilityLabel: upstream.label,
				targetStepIndex: stepIndex,
				targetNodeId,
				targetStepNumber: stepIndex + 1,
				targetAbilityLabel: targetAbility?.label || '',
				mappingIndex,
				path: mismatch.path,
				field: targetAbility?.input_is_scalar
					? ''
					: ( row.target || '' ).trim(),
			} );
		} );
	}

	const tokens = collectTemplateTokensFromInput( step.input );
	tokens.forEach( ( entry ) => {
		const resolved = resolveTemplateTokenSource(
			entry.root,
			entry.rawPath,
			lastDirectParent
		);
		if ( ! resolved ) {
			return;
		}
		const upstream = resolveUpstreamMeta( resolved.sourceNodeId );
		if ( ! upstream ) {
			return;
		}
		const mismatch = getLoopPathMismatch(
			resolved.dotPath,
			upstream.loops,
			upstream.ability,
			upstream.isContainer
		);
		if ( ! mismatch ) {
			return;
		}
		issues.push( {
			kind: 'template',
			reason: mismatch.reason,
			upstreamStepIndex: upstream.idx,
			upstreamNodeId: upstream.nodeId,
			upstreamStepNumber: upstream.idx + 1,
			upstreamAbilityLabel: upstream.label,
			targetStepIndex: stepIndex,
			targetNodeId,
			targetStepNumber: stepIndex + 1,
			targetAbilityLabel: targetAbility?.label || '',
			token: entry.token,
			root: entry.root,
			path: mismatch.path,
			field: entry.field,
		} );
	} );

	return issues;
}

/**
 * Recursively rewrite mismatched Baton template tokens in a step's static
 * input that reference a specific upstream step.
 *
 * @param {*}      input     Static input value.
 * @param {Object} ctx       Rewrite context.
 * @param {number} [depth=0] Current recursion depth.
 * @return {{ value: *, updatedCount: number }}
 */
function rewriteTemplateTokensInInput( input, ctx, depth = 0 ) {
	if (
		depth >= MAX_TEMPLATE_WALK_DEPTH ||
		input === null ||
		input === undefined
	) {
		return { value: input, updatedCount: 0 };
	}

	if ( typeof input === 'string' ) {
		if ( ! input.includes( '{{' ) ) {
			return { value: input, updatedCount: 0 };
		}
		let updatedCount = 0;
		const cleanPrefix = ctx.prefix === '0' ? '0' : '*';
		TEMPLATE_TOKEN_PATTERN.lastIndex = 0;
		const next = input.replace(
			TEMPLATE_TOKEN_PATTERN,
			( full, escaped, root, rawPath ) => {
				if ( escaped ) {
					return full;
				}
				const resolved = resolveTemplateTokenSource(
					root,
					rawPath,
					ctx.lastDirectParent
				);
				if (
					! resolved ||
					resolved.sourceNodeId !== ctx.upstreamNodeId
				) {
					return full;
				}
				const mismatch = getLoopPathMismatch(
					resolved.dotPath,
					ctx.upstreamLoops,
					ctx.upstreamAbility,
					Boolean( ctx.upstreamIsContainer )
				);
				if ( ! mismatch ) {
					return full;
				}
				if ( mismatch.reason === 'missing_loop_prefix' ) {
					updatedCount += 1;
					const rewritten = rewritePathForLoopMismatch(
						mismatch.path,
						mismatch.reason,
						cleanPrefix,
						Boolean( ctx.upstreamIsContainer )
					);
					if ( root === 'previous' ) {
						return `{{previous.${ rewritten }}}`;
					}
					return `{{steps.${ ctx.upstreamNodeId }.${ rewritten }}}`;
				}
				if ( mismatch.reason === 'stale_loop_prefix' ) {
					const rewritten = rewritePathForLoopMismatch(
						mismatch.path,
						mismatch.reason,
						cleanPrefix,
						false
					);
					const rest = rewritten === '$' ? '' : rewritten;
					if ( rest ) {
						updatedCount += 1;
						if ( root === 'previous' ) {
							return `{{previous.${ rest }}}`;
						}
						return `{{steps.${ ctx.upstreamNodeId }.${ rest }}}`;
					}
					if ( root === 'steps' ) {
						updatedCount += 1;
						return `{{steps.${ ctx.upstreamNodeId }}}`;
					}
				}
				return full;
			}
		);
		TEMPLATE_TOKEN_PATTERN.lastIndex = 0;
		return { value: next, updatedCount };
	}

	if ( Array.isArray( input ) ) {
		let total = 0;
		const nextArr = input.map( ( item ) => {
			const res = rewriteTemplateTokensInInput( item, ctx, depth + 1 );
			total += res.updatedCount;
			return res.value;
		} );
		return { value: total > 0 ? nextArr : input, updatedCount: total };
	}

	if ( isPlainObject( input ) ) {
		let total = 0;
		const nextObj = { ...input };
		Object.keys( input ).forEach( ( key ) => {
			const res = rewriteTemplateTokensInInput(
				input[ key ],
				ctx,
				depth + 1
			);
			if ( res.updatedCount > 0 ) {
				nextObj[ key ] = res.value;
				total += res.updatedCount;
			}
		} );
		return { value: total > 0 ? nextObj : input, updatedCount: total };
	}

	return { value: input, updatedCount: 0 };
}

/**
 * Return an updated `steps` array with all auto-fixable downstream mappings
 * and template tokens referencing `stepIndex` adjusted to match its current
 * loop state (`step.loop?.field`).
 *
 * @param {Object}      params
 * @param {number}      params.stepIndex         0-based upstream step index.
 * @param {Object[]}    params.steps             Current workflow steps array.
 * @param {Array}       [params.edges]           Workflow DAG edges array.
 * @param {Object[]}    [params.abilities]       Abilities catalog.
 * @param {string}      [params.prefix='*']      Prefix to prepend when loop is active ('*' | '0').
 * @param {number|null} [params.targetStepIndex] Optional 0-based target step index to scope edits to.
 * @param {string|null} [params.onlyKind]        Optional kind filter ('mapping' | 'template') to scope edits to.
 * @return {{ steps: Object[], updatedCount: number }}
 */
export function rewriteDownstreamLoopReferences( {
	stepIndex,
	steps = [],
	edges = null,
	abilities = [],
	prefix = '*',
	targetStepIndex = null,
	onlyKind = null,
} ) {
	if (
		! Array.isArray( steps ) ||
		stepIndex < 0 ||
		stepIndex >= steps.length
	) {
		return { steps, updatedCount: 0 };
	}

	const stepNodeIds = resolveStepNodeIds( steps );
	const upstreamNodeId = stepNodeIds[ stepIndex ];
	const upstreamStep = steps[ stepIndex ];
	if ( ! upstreamNodeId || ! upstreamStep ) {
		return { steps, updatedCount: 0 };
	}

	const upstreamIsContainer = upstreamStep?.type === 'loop';
	const upstreamLoops =
		upstreamIsContainer || Boolean( upstreamStep?.loop?.field );
	const upstreamAbility = getAbility( abilities, upstreamStep.ability );
	const normalizedEdges = normalizeEdges( edges, stepNodeIds );
	const graphInfo = topologicalSortSteps( stepNodeIds, normalizedEdges );
	let totalUpdated = 0;

	const nextSteps = steps.map( ( targetStep, targetIndex ) => {
		if ( targetIndex === stepIndex || ! targetStep ) {
			return targetStep;
		}
		if (
			typeof targetStepIndex === 'number' &&
			targetIndex !== targetStepIndex
		) {
			return targetStep;
		}

		const targetNodeId = stepNodeIds[ targetIndex ];
		const incomingEdges = normalizedEdges.filter(
			( e ) => e.target === targetNodeId
		);
		const incomingSourceSet = new Set(
			incomingEdges.map( ( e ) => e.source )
		);
		const directParents = graphInfo.parentsByStep[ targetNodeId ] || [];
		const lastDirectParent =
			directParents.length > 0
				? directParents[ directParents.length - 1 ]
				: null;

		let stepChanged = false;
		let nextMappings = targetStep.input_mappings;

		if (
			onlyKind !== 'template' &&
			incomingSourceSet.has( upstreamNodeId ) &&
			Array.isArray( targetStep.input_mappings )
		) {
			let mappingChanged = false;
			const updatedMappings = targetStep.input_mappings.map( ( row ) => {
				if ( ! row || typeof row.path !== 'string' ) {
					return row;
				}
				const resolvedSource = resolveMappingSourceNodeId(
					row,
					targetIndex,
					stepNodeIds,
					incomingEdges
				);
				if ( resolvedSource !== upstreamNodeId ) {
					return row;
				}
				const mismatch = getLoopPathMismatch(
					row.path,
					upstreamLoops,
					upstreamAbility,
					upstreamIsContainer
				);
				if ( ! mismatch ) {
					return row;
				}
				const nextPath = rewritePathForLoopMismatch(
					mismatch.path,
					mismatch.reason,
					prefix,
					upstreamIsContainer
				);
				if ( nextPath === row.path ) {
					return row;
				}
				mappingChanged = true;
				totalUpdated += 1;
				return { ...row, path: nextPath };
			} );

			if ( mappingChanged ) {
				nextMappings = updatedMappings;
				stepChanged = true;
			}
		}

		const tokenRes =
			onlyKind === 'mapping'
				? { value: targetStep.input, updatedCount: 0 }
				: rewriteTemplateTokensInInput( targetStep.input, {
						upstreamNodeId,
						upstreamLoops,
						upstreamIsContainer,
						upstreamAbility,
						lastDirectParent,
						prefix,
					} );

		if ( tokenRes.updatedCount > 0 ) {
			totalUpdated += tokenRes.updatedCount;
			stepChanged = true;
		}

		if ( ! stepChanged ) {
			return targetStep;
		}

		return {
			...targetStep,
			input_mappings: nextMappings,
			input: tokenRes.value,
		};
	} );

	return {
		steps: totalUpdated > 0 ? nextSteps : steps,
		updatedCount: totalUpdated,
	};
}

/**
 * Extract plain-language loop failure diagnostics from a failed workflow run
 * report, combining runtime-reported `loop_mismatches` with current editor
 * state so the UI can highlight the cause and track once the user fixes it.
 *
 * @param {Object}      params
 * @param {Object|null} params.runReport     Runner report (`{ success, steps }`).
 * @param {Object[]}    [params.steps]       Current editor steps array.
 * @param {Array}       [params.edges]       Current editor edges array.
 * @param {Object[]}    [params.abilities]   Abilities catalog.
 * @param {Object|null} [params.precomputed] Optional precomputed workflow graph index.
 * @return {Array<Object>} Deduplicated failure diagnostics per `(target, upstream, kind, reason)`.
 */
export function extractRunLoopFailureDiagnostics( {
	runReport,
	steps = [],
	edges = null,
	abilities = [],
	precomputed = null,
} ) {
	if ( ! runReport || runReport.success ) {
		return [];
	}

	const reportSteps = Array.isArray( runReport.steps ) ? runReport.steps : [];
	if ( ! reportSteps.length ) {
		return [];
	}

	const stepNodeIds = precomputed?.stepNodeIds || resolveStepNodeIds( steps );
	const stepIndexById = precomputed?.stepIndexById || null;
	const diagnostics = [];
	const seen = new Set();

	reportSteps.forEach( ( runStep, reportPos ) => {
		if ( ! runStep || runStep.success ) {
			return;
		}

		let targetStepIndex = -1;
		if ( typeof runStep.step_id === 'string' && runStep.step_id ) {
			if ( stepIndexById ) {
				targetStepIndex = stepIndexById.has( runStep.step_id )
					? stepIndexById.get( runStep.step_id )
					: -1;
			} else {
				targetStepIndex = stepNodeIds.indexOf( runStep.step_id );
			}
		}
		if ( targetStepIndex < 0 && runStep.index !== undefined ) {
			const idx = Number( runStep.index );
			if ( Number.isInteger( idx ) && idx >= 0 && idx < steps.length ) {
				targetStepIndex = idx;
			}
		}
		const fallbackStepIdx =
			targetStepIndex >= 0
				? targetStepIndex
				: Number( runStep.index ?? reportPos );
		const targetStep =
			targetStepIndex >= 0 ? steps[ targetStepIndex ] : null;
		const targetNodeId =
			( targetStepIndex >= 0 ? stepNodeIds[ targetStepIndex ] : '' ) ||
			runStep.step_id ||
			'';
		const targetAbility = targetStep
			? getAbility( abilities, targetStep.ability )
			: getAbility( abilities, runStep.ability );

		const liveMismatches = targetStep
			? findLoopMismatchesForStep( targetStep, targetStepIndex, {
					steps,
					stepNodeIds,
					edges,
					abilities,
					precomputed,
				} )
			: [];

		const runtimeList = Array.isArray( runStep.loop_mismatches )
			? runStep.loop_mismatches
			: [];

		const rawEntries =
			runtimeList.length > 0
				? runtimeList.map( ( m ) => {
						let upIdx =
							typeof m.upstream_step_index === 'number'
								? m.upstream_step_index
								: -1;
						const upId = m.upstream_step_id || '';
						if ( upId && stepNodeIds.includes( upId ) ) {
							upIdx = stepNodeIds.indexOf( upId );
						}
						const upStep = upIdx >= 0 ? steps[ upIdx ] : null;
						const upAbility = upStep
							? getAbility( abilities, upStep.ability )
							: null;
						return {
							kind:
								m.kind === 'template' ? 'template' : 'mapping',
							reason:
								m.reason === 'stale_loop_prefix'
									? 'stale_loop_prefix'
									: 'missing_loop_prefix',
							upstreamStepIndex: upIdx,
							upstreamNodeId:
								upId ||
								( upIdx >= 0 ? stepNodeIds[ upIdx ] : '' ),
							upstreamStepNumber: upIdx >= 0 ? upIdx + 1 : 0,
							upstreamAbilityLabel: upAbility?.label || '',
							targetStepIndex: fallbackStepIdx,
							targetNodeId,
							targetStepNumber: fallbackStepIdx + 1,
							targetAbilityLabel: targetAbility?.label || '',
						};
					} )
				: liveMismatches.map( ( m ) => ( {
						kind: m.kind,
						reason: m.reason,
						upstreamStepIndex: m.upstreamStepIndex,
						upstreamNodeId: m.upstreamNodeId,
						upstreamStepNumber: m.upstreamStepNumber,
						upstreamAbilityLabel: m.upstreamAbilityLabel,
						targetStepIndex: m.targetStepIndex,
						targetNodeId: m.targetNodeId,
						targetStepNumber: m.targetStepNumber,
						targetAbilityLabel: m.targetAbilityLabel,
					} ) );

		rawEntries.forEach( ( entry ) => {
			const key = `${ entry.targetNodeId || entry.targetStepIndex }:${
				entry.upstreamNodeId || entry.upstreamStepIndex
			}:${ entry.kind }:${ entry.reason }`;
			if ( seen.has( key ) ) {
				return;
			}
			seen.add( key );

			const stillActive = liveMismatches.some(
				( live ) =>
					live.kind === entry.kind &&
					live.reason === entry.reason &&
					( live.upstreamNodeId === entry.upstreamNodeId ||
						live.upstreamStepIndex === entry.upstreamStepIndex )
			);

			diagnostics.push( {
				key,
				...entry,
				isResolved: Boolean( targetStep ) && ! stillActive,
			} );
		} );
	} );

	return diagnostics;
}
