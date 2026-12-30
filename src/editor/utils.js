import { resolveStepNodeIds, sanitizeStepId } from './graph.js';

/**
 * Keys forbidden on plain JS objects to prevent local prototype-chain
 * corruption or prototype-property collisions.
 */
export const DANGEROUS_KEYS = new Set( [
	'__proto__',
	'constructor',
	'prototype',
] );

/**
 * Parse JSON while stripping prototype-hazard object keys (`__proto__`,
 * `constructor`, `prototype`).
 *
 * @param {string} text Raw JSON text.
 * @return {*} Parsed JSON value.
 */
export function safeJsonParse( text ) {
	return JSON.parse( text, ( key, value ) =>
		DANGEROUS_KEYS.has( key ) ? undefined : value
	);
}

/**
 * Verify a URL is same-origin http(s) before binding to admin `href` links.
 *
 * @param {string} rawUrl Candidate URL.
 * @return {boolean}
 */
export function isSafeAdminUrl( rawUrl ) {
	if ( typeof rawUrl !== 'string' || ! rawUrl.trim() ) {
		return false;
	}
	if ( typeof window === 'undefined' || ! window.location?.origin ) {
		return false;
	}
	try {
		const parsed = new URL( rawUrl, window.location.origin );
		return (
			( parsed.protocol === 'http:' || parsed.protocol === 'https:' ) &&
			parsed.origin === window.location.origin
		);
	} catch {
		return false;
	}
}

const abilityMapCache = new WeakMap();
const abilityGroupsCache = new WeakMap();

/**
 * @param {Array}  abilities
 * @param {string} slug
 */
export function getAbility( abilities, slug ) {
	if ( ! Array.isArray( abilities ) || ! slug ) {
		return null;
	}
	let map = abilityMapCache.get( abilities );
	if ( ! map ) {
		map = new Map();
		for ( let i = 0; i < abilities.length; i += 1 ) {
			const item = abilities[ i ];
			if ( item && item.slug && ! map.has( item.slug ) ) {
				map.set( item.slug, item );
			}
		}
		abilityMapCache.set( abilities, map );
	}
	return map.get( slug ) || null;
}

/**
 * Group abilities by category label for <optgroup> rendering.
 * Uses Map so prototype property names (e.g. `toString`, `constructor`)
 * never collide with bucket lookups.
 *
 * @param {Array}  abilities  Catalog from PHP.
 * @param {string} otherLabel Label for uncategorized abilities.
 * @return {Array<{ label: string, abilities: Array }>} Grouped abilities for optgroups.
 */
export function groupAbilitiesByCategory( abilities, otherLabel = 'Other' ) {
	if ( ! Array.isArray( abilities ) ) {
		return [];
	}

	let labelCache = abilityGroupsCache.get( abilities );
	if ( ! labelCache ) {
		labelCache = new Map();
		abilityGroupsCache.set( abilities, labelCache );
	}
	if ( labelCache.has( otherLabel ) ) {
		return labelCache.get( otherLabel );
	}

	const grouped = new Map();

	abilities.forEach( ( ability ) => {
		const cat = ability.category || otherLabel;
		if ( ! grouped.has( cat ) ) {
			grouped.set( cat, [] );
		}
		grouped.get( cat ).push( ability );
	} );

	const result = Array.from( grouped.keys() )
		.sort( ( a, b ) => a.localeCompare( b ) )
		.map( ( label ) => ( {
			label,
			abilities: grouped
				.get( label )
				.sort( ( a, b ) => a.label.localeCompare( b.label ) ),
		} ) );

	labelCache.set( otherLabel, result );
	return result;
}

export function isLoopContainer( step ) {
	return Boolean( step && typeof step === 'object' && step.type === 'loop' );
}

export function defaultLoopId() {
	return `loop-${ Math.random().toString( 36 ).slice( 2, 10 ) }`;
}

export function defaultLoopContainer( source = 'previous', path = '$' ) {
	const cleanSource = source || 'previous';
	const loop =
		cleanSource === 'static'
			? { source: 'static', path: '', static: [] }
			: { source: cleanSource, path: path || '$' };
	return {
		id: defaultLoopId(),
		type: 'loop',
		label: '',
		loop,
		steps: [],
		edges: [],
	};
}

export function defaultStep() {
	return {
		id: defaultStepId(),
		ability: '',
		input: {},
		use_previous_output: false,
		input_mappings: [],
	};
}

/**
 * Generate a stable step id for new steps (node identity for layout).
 *
 * @return {string} e.g. 's-k3v9q2mx'.
 */
export function defaultStepId() {
	return `s-${ Math.random().toString( 36 ).slice( 2, 10 ) }`;
}

export function stringifyJson( value ) {
	return JSON.stringify( value, null, 2 );
}

function fallbackCopyText( text ) {
	if ( typeof document === 'undefined' || ! document.body ) {
		return false;
	}
	const area = document.createElement( 'textarea' );
	area.value = text;
	area.setAttribute( 'readonly', '' );
	area.style.position = 'fixed';
	area.style.opacity = '0';
	document.body.appendChild( area );
	area.select();
	try {
		return Boolean( document.execCommand( 'copy' ) );
	} catch {
		return false;
	} finally {
		document.body.removeChild( area );
	}
}

/**
 * Copy a string to the clipboard using the Clipboard API with an
 * `execCommand( 'copy' )` fallback for non-secure or restricted contexts.
 *
 * @param {string} text Text to copy.
 * @return {Promise<boolean>} Resolves true when the copy succeeded.
 */
export function copyTextToClipboard( text ) {
	if ( typeof text !== 'string' || ! text ) {
		return Promise.resolve( false );
	}
	if (
		typeof navigator !== 'undefined' &&
		navigator.clipboard &&
		typeof navigator.clipboard.writeText === 'function'
	) {
		return Promise.resolve()
			.then( () => navigator.clipboard.writeText( text ) )
			.then( () => true )
			.catch( () => fallbackCopyText( text ) );
	}
	return Promise.resolve( fallbackCopyText( text ) );
}

/**
 * Scope Cmd/Ctrl+A on a focusable code/JSON block so it selects only that
 * element's contents instead of the whole admin screen.
 *
 * @param {KeyboardEvent} event Keydown event on the focusable element.
 */
export function handleScopedSelectAllKeyDown( event ) {
	if (
		( event.metaKey || event.ctrlKey ) &&
		! event.altKey &&
		! event.shiftKey &&
		event.key?.toLowerCase() === 'a'
	) {
		const selection =
			event.currentTarget?.ownerDocument?.defaultView?.getSelection?.();
		if ( selection ) {
			event.preventDefault();
			selection.selectAllChildren( event.currentTarget );
		}
	}
}

export function formatStepInput( value, ability ) {
	if ( value === undefined || value === null || value === '' ) {
		return '';
	}
	if ( typeof value === 'number' || typeof value === 'boolean' ) {
		return String( value );
	}
	if ( ability?.input_is_scalar && typeof value === 'string' ) {
		return value;
	}
	// PHP wp_json_encode() serializes empty associative arrays as `[]`; render
	// empty object-schema inputs as `{}` so Raw JSON stays accurate.
	if (
		! ability?.input_is_scalar &&
		Array.isArray( value ) &&
		value.length === 0 &&
		ability?.input_schema?.type !== 'array'
	) {
		return stringifyJson( {} );
	}
	return stringifyJson( value );
}

export function parseStepInput( text, ability ) {
	let raw = '';
	if ( typeof text === 'string' ) {
		raw = text;
	} else if ( typeof text === 'number' || typeof text === 'boolean' ) {
		raw = String( text );
	}
	if ( ! raw || ! raw.trim() ) {
		return ability?.input_is_scalar ? '' : {};
	}
	try {
		const parsed = safeJsonParse( raw );
		if ( ability?.input_is_scalar ) {
			if ( parsed === null || parsed === '' ) {
				return '';
			}
			if (
				typeof parsed === 'number' ||
				typeof parsed === 'boolean' ||
				typeof parsed === 'string'
			) {
				return parsed;
			}
			return raw.trim();
		}
		return parsed || {};
	} catch {
		if ( ability?.input_is_scalar ) {
			return raw.trim();
		}
		// Caller should keep a local draft while typing; do not use this return for live textarea binding.
		return {};
	}
}

/**
 * @param {Object}      mapping
 * @param {object|null} downstreamAbility
 */
export function mappingRowLabel( mapping, downstreamAbility ) {
	const rawPath = mapping.path || '';
	const path = '$' === rawPath ? 'output value' : rawPath;
	const target = mapping.target || '';
	if ( ! path ) {
		return '';
	}
	if ( downstreamAbility?.input_is_scalar ) {
		return `${ path } → entire input`;
	}
	if ( target ) {
		return `${ path } → ${ target }`;
	}
	if ( downstreamAbility && downstreamAbility.target_selectable === false ) {
		return `${ path } → entire input`;
	}
	return path;
}

/**
 * @param {Array}       mappings
 * @param {object|null} downstreamAbility
 */
export function connectorSummary( mappings, downstreamAbility ) {
	if ( ! mappings?.length ) {
		return '';
	}
	return mappings
		.map( ( m ) => mappingRowLabel( m, downstreamAbility ) )
		.filter( Boolean )
		.join( ', ' );
}

/**
 * Keep only complete mapping rows for persistence.
 *
 * @param {Array}       mappings          Draft rows.
 * @param {object|null} downstreamAbility Ability meta.
 * @return {Array} Complete mapping rows safe to persist.
 */
export function sanitizeMappingsForSave( mappings, downstreamAbility ) {
	if ( ! Array.isArray( mappings ) ) {
		return [];
	}

	const needsTarget = !! downstreamAbility?.target_selectable;

	return mappings.filter( ( row ) => {
		if ( ! row || ! row.path ) {
			return false;
		}
		if ( needsTarget ) {
			return !! row.target;
		}
		return true;
	} );
}

function serializeAbilityStep( step ) {
	const s = {
		ability: step.ability,
		input: step.input,
		use_previous_output: !! step.use_previous_output,
		input_mappings: step.input_mappings || [],
	};
	const stableId = sanitizeStepId( step.id );
	if (
		stableId &&
		stableId !== 'input' &&
		stableId !== 'loop' &&
		stableId !== 'loop_output'
	) {
		s.id = stableId;
	}
	return s;
}

export function definitionFromSteps( steps, initialInput = {}, edges = null ) {
	const definition = {
		initial_input: initialInput,
		steps: ( steps || [] ).map( ( step ) => {
			if ( isLoopContainer( step ) ) {
				const rawLoop = step.loop || {};
				const source =
					typeof rawLoop.source === 'string' && rawLoop.source
						? rawLoop.source
						: 'previous';
				const loop =
					source === 'static'
						? {
								source: 'static',
								path: '',
								static: Array.isArray( rawLoop.static )
									? rawLoop.static
									: [],
							}
						: {
								source,
								path:
									typeof rawLoop.path === 'string' &&
									rawLoop.path.trim()
										? rawLoop.path.trim()
										: '$',
							};
				const container = {
					type: 'loop',
					label: typeof step.label === 'string' ? step.label : '',
					loop,
					steps: ( Array.isArray( step.steps ) ? step.steps : [] )
						.filter( ( inner ) => ! isLoopContainer( inner ) )
						.map( serializeAbilityStep ),
				};
				const stableId = sanitizeStepId( step.id );
				if (
					stableId &&
					stableId !== 'input' &&
					stableId !== 'loop' &&
					stableId !== 'loop_output'
				) {
					container.id = stableId;
				}
				if ( Array.isArray( step.edges ) ) {
					container.edges = step.edges
						.filter( ( e ) => e && e.source && e.target )
						.map( ( { source: s, target: t } ) => ( {
							source: s,
							target: t,
						} ) );
				}
				return container;
			}
			return serializeAbilityStep( step );
		} ),
	};

	if ( Array.isArray( edges ) ) {
		definition.edges = edges
			.filter( ( e ) => e && e.source && e.target )
			.map( ( { source, target } ) => ( { source, target } ) );
	}

	return definition;
}

/**
 * Normalize loaded definition steps so every outer step/container and every
 * inner step inside a Loop Container carries a globally unique, sanitized `id`.
 *
 * @param {Array} rawSteps Definition steps array.
 * @return {Array} Normalized steps array with stable `id` on every step.
 */
export function normalizeStepsWithIds( rawSteps ) {
	if ( ! Array.isArray( rawSteps ) || ! rawSteps.length ) {
		return [ defaultStep() ];
	}

	const nodeIds = resolveStepNodeIds( rawSteps );
	const reserved = [ ...nodeIds ];

	return rawSteps.map( ( step, index ) => {
		const id = nodeIds[ index ];
		if ( isLoopContainer( step ) ) {
			const rawInner = Array.isArray( step.steps )
				? step.steps.filter( ( inner ) => ! isLoopContainer( inner ) )
				: [];
			const innerIds = resolveStepNodeIds( rawInner, reserved );
			innerIds.forEach( ( innerId ) => reserved.push( innerId ) );
			const normalizedInner = rawInner.map( ( inner, iIdx ) => ( {
				...inner,
				id: innerIds[ iIdx ],
			} ) );
			const rawLoop =
				step.loop && typeof step.loop === 'object' ? step.loop : {};
			const source =
				typeof rawLoop.source === 'string' && rawLoop.source
					? rawLoop.source
					: 'previous';
			const loop =
				source === 'static'
					? {
							source: 'static',
							path: '',
							static: Array.isArray( rawLoop.static )
								? rawLoop.static
								: [],
						}
					: {
							source,
							path:
								typeof rawLoop.path === 'string' &&
								rawLoop.path.trim()
									? rawLoop.path.trim()
									: '$',
						};
			return {
				...step,
				id,
				type: 'loop',
				label: typeof step.label === 'string' ? step.label : '',
				loop,
				steps: normalizedInner,
			};
		}
		return {
			...step,
			id,
		};
	} );
}

/**
 * Replace a step's ability, resetting run-time config the way the stack
 * editor does: static input back to the ability example (or empty), data
 * filter mappings cleared.
 *
 * @param {Object}   step      Current step object.
 * @param {string}   slug      Ability slug ('' to clear).
 * @param {Object[]} abilities Ability catalog.
 * @return {Object} New step object.
 */
export function applyAbilityChange( step, slug, abilities ) {
	const ability = getAbility( abilities, slug );
	let input = {};
	if ( ability ) {
		if ( ability.input_is_scalar ) {
			input = ability.example_input ?? '';
		} else {
			const ex = ability.example_input;
			input =
				ex && typeof ex === 'object' && ! Array.isArray( ex ) ? ex : {};
		}
	}
	return {
		...step,
		ability: slug,
		input,
		input_mappings: [],
	};
}

function resolveAnnotationBool( raw, keys ) {
	if ( ! raw || typeof raw !== 'object' || Array.isArray( raw ) ) {
		return null;
	}
	for ( let i = 0; i < keys.length; i += 1 ) {
		const key = keys[ i ];
		if (
			Object.prototype.hasOwnProperty.call( raw, key ) &&
			typeof raw[ key ] === 'boolean'
		) {
			return raw[ key ];
		}
	}
	return null;
}

/**
 * Normalize declared ability annotations into three-state boolean flags.
 *
 * Accepts either a catalog ability object (`ability.annotations`) or a raw
 * annotations object. Undeclared or non-boolean values resolve to `null`.
 *
 * @param {Object|null|undefined} abilityOrAnnotations Ability entry or raw annotations object.
 * @return {{ readonly: boolean|null, destructive: boolean|null, idempotent: boolean|null, open_world: boolean|null }} Normalized flags.
 */
export function normalizeAbilityAnnotations( abilityOrAnnotations ) {
	const raw =
		abilityOrAnnotations &&
		typeof abilityOrAnnotations === 'object' &&
		Object.prototype.hasOwnProperty.call(
			abilityOrAnnotations,
			'annotations'
		)
			? abilityOrAnnotations.annotations
			: abilityOrAnnotations;

	return {
		readonly: resolveAnnotationBool( raw, [
			'readonly',
			'read_only',
			'readOnlyHint',
			'readOnly',
		] ),
		destructive: resolveAnnotationBool( raw, [
			'destructive',
			'destructiveHint',
		] ),
		idempotent: resolveAnnotationBool( raw, [
			'idempotent',
			'idempotentHint',
		] ),
		open_world: resolveAnnotationBool( raw, [
			'open_world',
			'openWorldHint',
			'openWorld',
			'open_world_hint',
		] ),
	};
}

/**
 * Compute ordered UI badge keys for an ability's safety annotations.
 *
 * Fail-safe: if an ability declares both `destructive: true` and
 * `readonly: true`, `destructive` takes precedence and `readonly` is omitted.
 *
 * @param {Object|null|undefined} abilityOrAnnotations          Ability entry or raw annotations object.
 * @param {Object}                [options]                     Display options.
 * @param {boolean}               [options.showExtended=false]  Include `idempotent` and `open_world` when true.
 * @param {boolean}               [options.showOpenWorld=false] Include `open_world` alongside `destructive` / `readonly` without `idempotent`.
 * @return {string[]} Ordered badge keys (`'destructive'`, `'readonly'`, `'idempotent'`, `'open_world'`).
 */
export function getAbilitySafetyBadgeKeys(
	abilityOrAnnotations,
	{ showExtended = false, showOpenWorld = false } = {}
) {
	const annotations = normalizeAbilityAnnotations( abilityOrAnnotations );
	const badges = [];

	if ( annotations.destructive === true ) {
		badges.push( 'destructive' );
	} else if ( annotations.readonly === true ) {
		badges.push( 'readonly' );
	}

	if ( showExtended && annotations.idempotent === true ) {
		badges.push( 'idempotent' );
	}

	if (
		( showExtended || showOpenWorld ) &&
		annotations.open_world === true
	) {
		badges.push( 'open_world' );
	}

	return badges;
}
