/**
 * @param {Array}  abilities
 * @param {string} slug
 */
export function getAbility( abilities, slug ) {
	return abilities.find( ( a ) => a.slug === slug ) || null;
}

/**
 * Group abilities by category label for <optgroup> rendering.
 *
 * @param {Array}  abilities  Catalog from PHP.
 * @param {string} otherLabel Label for uncategorized abilities.
 * @return {Array<{ label: string, abilities: Array }>} Grouped abilities for optgroups.
 */
export function groupAbilitiesByCategory( abilities, otherLabel = 'Other' ) {
	const grouped = {};

	abilities.forEach( ( ability ) => {
		const cat = ability.category || otherLabel;
		if ( ! grouped[ cat ] ) {
			grouped[ cat ] = [];
		}
		grouped[ cat ].push( ability );
	} );

	return Object.keys( grouped )
		.sort( ( a, b ) => a.localeCompare( b ) )
		.map( ( label ) => ( {
			label,
			abilities: grouped[ label ].sort( ( a, b ) =>
				a.label.localeCompare( b.label )
			),
		} ) );
}

export function defaultStep() {
	return {
		id: defaultStepId(),
		ability: '',
		input: {},
		use_previous_output: false,
		input_mappings: [],
		loop: null,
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

/**
 * Indent a dot-path label to visually convey nesting depth.
 *
 * "id"               → "id"
 * "order.id"         → "  ↳ id  (order)"
 * "order.customer.email" → "    ↳ email  (order.customer)"
 *
 * The leaf segment is shown first with an arrow, followed by the parent
 * path in parentheses, so users can scan the dropdown quickly.
 *
 * @param {string} label Raw dot-path label from the PHP catalog.
 * @return {string} Human-readable indented label.
 */
export function indentNestedLabel( label ) {
	if ( ! label || ! label.includes( '.' ) ) {
		return label;
	}

	const segments = label.split( '.' );
	const depth = segments.length - 1;
	const leaf = segments.pop();
	const parent = segments.join( '.' );

	const displayLeaf = leaf === '*' ? '∗ (all items)' : leaf;

	return (
		'\u00A0'.repeat( depth * 2 ) +
		'\u21B3 ' +
		displayLeaf +
		'  (' +
		parent +
		')'
	);
}

export function formatStepInput( value, ability ) {
	if ( value === null || value === '' ) {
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
	if ( ! text || ! String( text ).trim() ) {
		return ability?.input_is_scalar ? '' : {};
	}
	try {
		const parsed = JSON.parse( text );
		if ( ability?.input_is_scalar ) {
			if ( typeof parsed === 'number' || typeof parsed === 'boolean' ) {
				return parsed;
			}
			if ( typeof parsed === 'string' && parsed !== '' ) {
				return parsed;
			}
		}
		return parsed || {};
	} catch {
		if ( ability?.input_is_scalar ) {
			return String( text ).trim();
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
	const path = mapping.path || '';
	const target = mapping.target || '';
	if ( downstreamAbility && ! downstreamAbility.target_selectable ) {
		return path ? `${ path } → entire input` : '';
	}
	if ( path && target ) {
		return `${ path } → ${ target }`;
	}
	return path || '';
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

export function definitionFromSteps( steps, initialInput = {}, edges = null ) {
	const definition = {
		initial_input: initialInput,
		steps: steps.map( ( step ) => {
			const s = {
				ability: step.ability,
				input: step.input,
				use_previous_output: !! step.use_previous_output,
				input_mappings: step.input_mappings || [],
			};
			// Stable node id for DAG edge & layout persistence.
			const stableId =
				typeof step.id === 'string'
					? step.id
							.trim()
							.toLowerCase()
							.replace( /[^-_a-z0-9]/g, '' )
							.slice( 0, 40 )
					: '';
			if ( stableId && stableId !== 'input' ) {
				s.id = stableId;
			}
			if ( step.loop && step.loop.field ) {
				s.loop = { field: step.loop.field };
			}
			return s;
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
 * Normalize loaded definition steps so every step carries a stable, unique,
 * sanitized `id` (preserving legacy `step-N` keys when absent so existing
 * layouts and edges stay intact).
 *
 * @param {Array} rawSteps Definition steps array.
 * @return {Array} Normalized steps array with stable `id` on every step.
 */
export function normalizeStepsWithIds( rawSteps ) {
	if ( ! Array.isArray( rawSteps ) || ! rawSteps.length ) {
		return [ defaultStep() ];
	}

	const used = new Set( [ 'input' ] );
	return rawSteps.map( ( step, index ) => {
		const rawId =
			typeof step?.id === 'string'
				? step.id
						.trim()
						.toLowerCase()
						.replace( /[^-_a-z0-9]/g, '' )
						.slice( 0, 40 )
				: '';
		let id;
		if ( rawId && ! used.has( rawId ) ) {
			id = rawId;
		} else {
			id = `step-${ index }`;
			let suffix = 1;
			while ( used.has( id ) ) {
				id = `step-${ index }-${ suffix }`;
				suffix += 1;
			}
		}
		used.add( id );
		return {
			...step,
			id,
		};
	} );
}

/**
 * Replace a step's ability, resetting run-time config the way the stack
 * editor does: static input back to the ability example (or empty), data
 * filter mappings cleared, loop removed.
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
		loop: null,
	};
}
