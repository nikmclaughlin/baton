/**
 * Pure JSON Schema form introspection, immutable nested input updates, and
 * wire-aware pre-run validation for Baton step static inputs.
 *
 * Intentionally free of React / WordPress runtime globals so it can be unit
 * tested directly in Node as well as bundled into the Studio editor.
 */

import { getAbility } from './utils.js';
import {
	findMappingTargetCollisions,
	resolveMappingSourceNodeId,
	resolveStepNodeIds,
	topologicalSortSteps,
} from './graph.js';

export const MAX_SCHEMA_DEPTH = 5;

const MULTILINE_KEY_HINT =
	/(^|_|-)(content|body|message|description|summary|prompt|template|html|markdown|notes|text|bio)$/i;

/**
 * Matches prefix-scoped Baton template tokens (`{{previous.<path>}}`,
 * `{{initial.<path>}}`, `{{steps.<step_id>.<path>}}`, or `{{steps.<step_id>}}`)
 * with an optional leading backslash escape (`\{{...}}`).
 * Mirrors PHP `Baton_Input_Mapper::TEMPLATE_TOKEN_PATTERN`.
 */
export const TEMPLATE_TOKEN_PATTERN =
	/(\\)?\{\{\s*(previous|initial|steps)\.([a-zA-Z0-9_*-]+(?:\.[a-zA-Z0-9_*-]+)*)\s*\}\}/g;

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
 * @param {Array<{ path: string, token?: string, label?: string, displayLabel?: string, type?: string }>} items        Flat path items.
 * @param {string}                                                                                        sourcePrefix Optional template token root prefix.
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
					label:
						isTarget && item.displayLabel
							? item.displayLabel
							: formatSegmentLabel( seg ),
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
				if ( item.displayLabel ) {
					node.label = item.displayLabel;
				}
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
	if ( ! query ) {
		return nodes;
	}
	const filtered = [];
	nodes.forEach( ( node ) => {
		const selfMatch =
			node.label.toLowerCase().includes( query ) ||
			node.path.toLowerCase().includes( query ) ||
			node.token.toLowerCase().includes( query );

		if ( selfMatch ) {
			filtered.push( node );
			return;
		}

		if ( node.children.length > 0 ) {
			const matchingChildren = filterTokenTree( node.children, query );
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
	if ( ! Array.isArray( nodes ) || ! targetPath ) {
		return [];
	}

	const walk = ( list, trail ) => {
		for ( let i = 0; i < list.length; i += 1 ) {
			const node = list[ i ];
			if ( node.path === targetPath ) {
				return trail;
			}
			if ( node.children.length > 0 ) {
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
	if ( ! Array.isArray( nodes ) || ! targetPath ) {
		return false;
	}
	for ( let i = 0; i < nodes.length; i += 1 ) {
		const node = nodes[ i ];
		if ( node.path === targetPath ) {
			return true;
		}
		if (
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

/**
 * Build a single-source nested field tree for Data Filter Source path pickers
 * (supporting Workflow input live paths, looped upstream `0.*` / `*.*`
 * prefixes, and structured ability output_paths).
 *
 * @param {Object}      params
 * @param {boolean}     params.isInitialSource   Whether the edge originates from Workflow input.
 * @param {Object|null} [params.upstreamAbility] Upstream ability catalog entry.
 * @param {boolean}     [params.upstreamLoops]   Whether the upstream step loops.
 * @param {Object|null} [params.initialInput]    Live workflow `initial_input` object.
 * @return {{ items: Array, tree: Array, leafCount: number, totalItems: number }}
 */
export function buildDataFilterSourceTree( {
	isInitialSource = false,
	upstreamAbility = null,
	upstreamLoops = false,
	initialInput = {},
} ) {
	if ( isInitialSource ) {
		const initialPaths = extractObjectPaths( initialInput );
		const items = initialPaths.map( ( entry ) => ( {
			path: entry.path,
			label: entry.path,
			type: entry.type,
		} ) );
		const tree = buildTokenTree( items, '' );
		return {
			items,
			tree,
			leafCount: countTreeLeaves( tree ),
			totalItems: items.length,
		};
	}

	if (
		! upstreamAbility ||
		( ! upstreamAbility.source_selectable && ! upstreamLoops )
	) {
		return { items: [], tree: [], leafCount: 0, totalItems: 0 };
	}

	const items = buildUpstreamOutputItems(
		upstreamAbility,
		Boolean( upstreamLoops ),
		''
	);
	const tree = buildTokenTree( items, '' );
	return {
		items,
		tree,
		leafCount: countTreeLeaves( tree ),
		totalItems: items.length,
	};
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
	const items = targets.map( ( t ) => ( {
		path: t.value,
		label: t.label,
		type: t.type,
	} ) );
	const tree = buildTokenTree( items, '' );
	return {
		items,
		tree,
		leafCount: countTreeLeaves( tree ),
		totalItems: items.length,
	};
}

/**
 * Build a flat, searchable field tree for SchemaInputForm's optional-property
 * picker when an object level declares more than 6 optional properties.
 *
 * @param {Array<{ key: string, schema: Object }>} optionalProps Inactive optional properties.
 * @return {{ items: Array, tree: Array, leafCount: number, totalItems: number }}
 */
export function buildOptionalFieldsTree( optionalProps ) {
	if ( ! Array.isArray( optionalProps ) || optionalProps.length === 0 ) {
		return { items: [], tree: [], leafCount: 0, totalItems: 0 };
	}
	const items = optionalProps.map( ( prop ) => {
		let type = 'json';
		if ( Array.isArray( prop.schema?.enum ) && prop.schema.enum.length ) {
			type = 'enum';
		} else {
			const info = normalizeSchemaTypes( prop.schema );
			if ( info.isMixed ) {
				type = 'any';
			} else if ( info.primaryType ) {
				type = info.primaryType;
			}
		}
		return {
			path: prop.key,
			displayLabel: formatFieldLabel( prop.key, prop.schema ),
			type,
		};
	} );
	const tree = buildTokenTree( items, '' );
	return {
		items,
		tree,
		leafCount: countTreeLeaves( tree ),
		totalItems: items.length,
	};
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
 * @return {{ groups: Array<{ id: string, label: string, sublabel?: string, sourcePrefix: string, defaultOpen: boolean, items: Array<{ path: string, token: string, label: string, type?: string }>, tree: Array, leafCount: number }>, sources: Array<{ prefix: string, label: string }> }}
 */
export function getTemplateTokenCatalog( {
	stepIndex,
	steps = [],
	edges = null,
	abilities = [],
	initialInput = {},
} ) {
	const groups = [];
	const sources = [];
	const safeSteps = Array.isArray( steps ) ? steps : [];
	const safeAbilities = Array.isArray( abilities ) ? abilities : [];

	let directParentIds = [];
	let ancestorIds = [];
	let stepNodeIds = [];

	if ( safeSteps.length > 0 && stepIndex >= 0 ) {
		stepNodeIds = resolveStepNodeIds( safeSteps );
		const targetId = stepNodeIds[ stepIndex ];

		if ( Array.isArray( edges ) ) {
			const graphInfo = topologicalSortSteps( stepNodeIds, edges );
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

	const buildParentItems = ( parentStep, parentAbility, sourcePrefix ) =>
		buildUpstreamOutputItems(
			parentAbility,
			Boolean( parentStep?.loop?.field ),
			sourcePrefix
		);

	const isMultiParent = directParentIds.length > 1;

	const pushStepGroup = ( stepId, { isDirect, usePreviousPrefix } ) => {
		const parentIdx = stepNodeIds.indexOf( stepId );
		if ( parentIdx < 0 ) {
			return;
		}
		const parentStep = safeSteps[ parentIdx ];
		const parentAbility = getAbility( safeAbilities, parentStep?.ability );
		const sourcePrefix = usePreviousPrefix
			? 'previous'
			: `steps.${ stepId }`;
		const stepName = parentAbility?.label
			? `Step ${ parentIdx + 1 } · ${ parentAbility.label }`
			: `Step ${ parentIdx + 1 }`;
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
				sublabel: parentAbility?.slug || '',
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
			defaultOpen: true,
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
	const hasSelection =
		typeof selectionStart === 'number' &&
		Number.isFinite( selectionStart ) &&
		selectionStart >= 0 &&
		selectionStart <= base.length;

	const start = hasSelection ? selectionStart : base.length;
	const end =
		hasSelection &&
		typeof selectionEnd === 'number' &&
		Number.isFinite( selectionEnd ) &&
		selectionEnd >= start &&
		selectionEnd <= base.length
			? selectionEnd
			: start;

	const nextValue = base.slice( 0, start ) + token + base.slice( end );
	return {
		value: nextValue,
		cursor: start + token.length,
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
 * Whether an object schema declares at least one visible property.
 *
 * @param {Object} schema Input schema.
 * @return {boolean}
 */
export function hasStructuredObjectSchema( schema ) {
	return getVisibleProperties( schema ).length > 0;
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
	return hasStructuredObjectSchema( ability.input_schema );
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
	if ( MULTILINE_KEY_HINT.test( key ) ) {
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
				templatable:
					propSchema.const === undefined &&
					! isContextProperty( propSchema ),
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
	if ( ! key ) {
		return '';
	}
	const spaced = String( key )
		.replace( /([a-z0-9])([A-Z])/g, '$1 $2' )
		.replace( /[_-]+/g, ' ' )
		.trim();
	return spaced.charAt( 0 ).toUpperCase() + spaced.slice( 1 );
}

/**
 * Shallow/deep clone a JSON-compatible default value so mutations cannot leak
 * back into the schema object.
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
		return path.filter( Boolean );
	}
	if ( typeof path !== 'string' || ! path ) {
		return [];
	}
	return path.split( '.' ).filter( Boolean );
}

/**
 * Check whether an exact own key exists at a nested path.
 *
 * @param {Object}          obj  Root object.
 * @param {string|string[]} path Dot path or segments.
 * @return {boolean}
 */
export function hasPathKey( obj, path ) {
	const segments = toPathSegments( path );
	if ( ! segments.length || ! isPlainObject( obj ) ) {
		return false;
	}
	let current = obj;
	for ( let i = 0; i < segments.length; i++ ) {
		const seg = segments[ i ];
		if (
			! isPlainObject( current ) ||
			! Object.prototype.hasOwnProperty.call( current, seg )
		) {
			return false;
		}
		current = current[ seg ];
	}
	return true;
}

/**
 * Read a value at a nested dot path.
 *
 * @param {Object}          obj  Root object.
 * @param {string|string[]} path Dot path or segments.
 * @return {*}
 */
export function getPathValue( obj, path ) {
	const segments = toPathSegments( path );
	if ( ! segments.length ) {
		return obj;
	}
	let current = obj;
	for ( let i = 0; i < segments.length; i++ ) {
		const seg = segments[ i ];
		if (
			! isPlainObject( current ) ||
			! Object.prototype.hasOwnProperty.call( current, seg )
		) {
			return undefined;
		}
		current = current[ seg ];
	}
	return current;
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
	if ( ! segments.length || ! isPlainObject( obj ) ) {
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

	const hasGraph =
		Boolean( graphContext ) &&
		Array.isArray( graphContext.steps ) &&
		Array.isArray( graphContext.edges );

	if ( hasGraph ) {
		const stepNodeIds =
			graphContext.stepNodeIds ||
			resolveStepNodeIds( graphContext.steps );
		const targetId = stepNodeIds[ stepIndex ];
		const incomingEdges = graphContext.edges.filter(
			( e ) => e.target === targetId
		);
		const incomingSourceSet = new Set(
			incomingEdges.map( ( e ) => e.source )
		);
		const graphInfo = topologicalSortSteps(
			stepNodeIds,
			graphContext.edges
		);
		const orderedParents = graphInfo.parentsByStep[ targetId ] || [];
		const rankOf = ( srcId ) => {
			if ( 'input' === srcId ) {
				return 0;
			}
			const pIdx = orderedParents.indexOf( srcId );
			return pIdx >= 0 ? pIdx + 1 : 100000;
		};

		const labelForStepId = ( srcId ) => {
			const srcIdx = stepNodeIds.indexOf( srcId );
			if ( srcIdx < 0 ) {
				return { num: 0, label: srcId };
			}
			const srcStep = graphContext.steps[ srcIdx ];
			const srcAbility = Array.isArray( graphContext.abilities )
				? getAbility( graphContext.abilities, srcStep?.ability )
				: null;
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
		if ( wires[ i ].target === fieldPath ) {
			return wires[ i ];
		}
	}

	// Check ancestor object wire (e.g. target "where" covers "where.type").
	const segments = toPathSegments( fieldPath );
	for ( let i = segments.length - 1; i >= 1; i-- ) {
		const ancestor = segments.slice( 0, i ).join( '.' );
		for ( let j = wires.length - 1; j >= 0; j-- ) {
			if ( wires[ j ].target === ancestor ) {
				return { ...wires[ j ], viaAncestor: ancestor };
			}
		}
	}

	// Legacy use_previous_output covers top-level object input.
	const legacy = wires.find( ( w ) => w.isLegacyPrevious );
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
	if ( ! objectPath || ! Array.isArray( wires ) || ! wires.length ) {
		return false;
	}
	const prefix = `${ objectPath }.`;
	return wires.some( ( w ) => w.target && w.target.startsWith( prefix ) );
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
 * @param {Object|null} step           Step definition.
 * @param {Object|null} ability        Ability catalog entry.
 * @param {number}      stepIndex      0-based step index.
 * @param {Object|null} [graphContext] Optional DAG context `{ steps, stepNodeIds, edges, abilities }`.
 * @return {{ missing: Array<{ path: string, key: string, label: string }>, wired: Object, constraintIssues: Object, collisions: Array<{ target: string, sources: string[] }>, isValid: boolean }}
 */
export function validateStepInputs(
	step,
	ability,
	stepIndex,
	graphContext = null
) {
	const result = {
		missing: [],
		wired: {},
		templated: {},
		constraintIssues: {},
		collisions: [],
		isValid: true,
	};

	if ( ! step || ! ability || ! isPlainObject( ability.input_schema ) ) {
		return result;
	}

	const schema = ability.input_schema;
	const wires = getIncomingWires( step, stepIndex, ability, graphContext );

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
				// child wires for UI visibility.
				if ( wire ) {
					nestedVisible.forEach( ( child ) => {
						const childPath = `${ path }.${ child.key }`;
						const childWire = findWireForPath(
							childPath,
							wires,
							false
						);
						if ( childWire ) {
							result.wired[ childPath ] = childWire;
						}
					} );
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
