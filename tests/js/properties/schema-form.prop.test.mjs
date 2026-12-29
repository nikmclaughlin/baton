import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';

import {
	MAX_SCHEMA_DEPTH,
	buildAbilityTargetTree,
	buildDataFilterSourceTree,
	buildTokenTree,
	buildWorkflowGraphIndex,
	canAutoFixLoopMismatch,
	canUseFormMode,
	classifyField,
	extractObjectPaths,
	extractRunLoopFailureDiagnostics,
	filterTokenTree,
	findLoopMismatchedDownstreamRefs,
	findLoopMismatchesForStep,
	findWireForPath,
	formatFieldLabel,
	getAncestorNodeIdsForPath,
	getFieldDefault,
	getIncomingWires,
	getLoopPathMismatch,
	getRequiredObjectPaths,
	getTemplateTokenCatalog,
	getVisibleProperties,
	hasDescendantWire,
	hasTemplateTokens,
	hasTreePath,
	insertTemplateToken,
	isContextProperty,
	isFieldOverriddenByWire,
	isFormCompatibleObjectValue,
	isMultilineStringHint,
	isPlainObject,
	isPrimitiveEnum,
	isTemplatableStringField,
	normalizeSchemaTypes,
	removePathKey,
	rewriteDownstreamLoopReferences,
	rewritePathForLoopMismatch,
	sanitizeCustomFieldPath,
	setPathValue,
	toPathSegments,
	validateStepInputs,
} from '../../../src/editor/schema-form-utils.js';
import {
	DANGEROUS_KEYS,
	formatStepInput,
	getAbility,
	parseStepInput,
	safeJsonParse,
} from '../../../src/editor/utils.js';
import { dagArb } from './arbitraries.mjs';
import { fcOptions } from './config.mjs';

// ---------------------------------------------------------------------------
// Reusable Schema, Value & Template Arbitraries
// ---------------------------------------------------------------------------

const safePropKeyArb = fc
	.oneof(
		fc.stringMatching( /^[a-z][a-zA-Z0-9_-]{0,12}$/ ),
		fc.constantFrom(
			'title',
			'content',
			'body',
			'message',
			'post_type',
			'perPage',
			'toString',
			'valueOf'
		)
	)
	.filter( ( k ) => ! DANGEROUS_KEYS.has( k ) );

const dotSegmentArb = fc.stringMatching( /^[a-zA-Z][a-zA-Z0-9_-]{0,8}$/ );

const dotPathArb = fc
	.array( dotSegmentArb, { minLength: 1, maxLength: 4 } )
	.map( ( segs ) => segs.join( '.' ) );

const validTemplateTokenArb = fc.oneof(
	dotPathArb.map( ( p ) => `{{previous.${ p }}}` ),
	dotPathArb.map( ( p ) => `{{initial.${ p }}}` ),
	fc
		.tuple(
			fc.stringMatching( /^s-[a-z0-9]{1,8}$/ ),
			fc.option( dotPathArb, { nil: null } )
		)
		.map( ( [ id, p ] ) =>
			p ? `{{steps.${ id }.${ p }}}` : `{{steps.${ id }}}`
		)
);

const escapedTemplateTokenArb = validTemplateTokenArb.map(
	( tok ) => `\\${ tok }`
);

const nonBatonBracesArb = fc.constantFrom(
	'{{unknown.foo}}',
	'{{}}',
	'{previous.id}',
	'{{ previous }}',
	'{{user.email}}',
	'plain text without braces'
);

/** Plain JSON scalar primitive for enum values (no -0 / NaN / Infinity). */
const enumPrimitiveArb = fc.oneof(
	fc.stringMatching( /^[a-zA-Z0-9_-]{1,10}$/ ),
	fc.integer( { min: -100, max: 100 } ),
	fc.boolean()
);

/** Arbitrary leaf JSON Schema (strings, numbers, integers, booleans, enums, arrays, mixed). */
const leafSchemaArb = fc.oneof(
	fc.record( {
		type: fc.constant( 'string' ),
		title: fc.option( fc.string( { minLength: 1, maxLength: 15 } ), {
			nil: undefined,
		} ),
		default: fc.option( fc.string( { maxLength: 20 } ), {
			nil: undefined,
		} ),
		format: fc.option( fc.constantFrom( 'email', 'uri', 'date' ), {
			nil: undefined,
		} ),
		maxLength: fc.option( fc.constantFrom( 50, 300 ), { nil: undefined } ),
	} ),
	fc
		.tuple(
			fc.constantFrom( 'integer', 'number' ),
			fc.integer( { min: -50, max: 50 } ),
			fc.integer( { min: 0, max: 50 } )
		)
		.map( ( [ type, minVal, span ] ) => ( {
			type,
			minimum: minVal,
			maximum: minVal + span,
			default: minVal,
		} ) ),
	fc.record( {
		type: fc.constant( 'boolean' ),
		default: fc.option( fc.boolean(), { nil: undefined } ),
	} ),
	fc
		.uniqueArray( enumPrimitiveArb, { minLength: 1, maxLength: 5 } )
		.map( ( values ) => ( {
			type: typeof values[ 0 ] === 'number' ? 'integer' : typeof values[ 0 ],
			enum: values,
		} ) ),
	fc.record( {
		type: fc.constant( 'array' ),
		items: fc.constant( { type: 'string' } ),
		minItems: fc.option( fc.integer( { min: 0, max: 2 } ), {
			nil: undefined,
		} ),
	} ),
	fc
		.uniqueArray( fc.stringMatching( /^[a-z]{2,8}$/ ), {
			minLength: 1,
			maxLength: 4,
		} )
		.map( ( opts ) => ( {
			type: 'array',
			items: { type: 'string', enum: opts },
		} ) ),
	fc.record( {
		type: fc.constant( 'array' ),
		items: fc.constant( { type: 'integer', minimum: 0 } ),
	} ),
	fc.constant( {
		oneOf: [ { type: 'string' }, { type: 'integer' } ],
	} ),
	fc.constant( {
		type: [ 'string', 'integer', 'null' ],
	} )
);

/** Recursive structured object JSON Schema (bounded to depth <= 3 for fast generation). */
function objectSchemaArb( maxDepth = 2 ) {
	const propSchemaArb =
		maxDepth <= 0
			? leafSchemaArb
			: fc.oneof(
					{ weight: 4, arbitrary: leafSchemaArb },
					{ weight: 1, arbitrary: objectSchemaArb( maxDepth - 1 ) }
				);

	return fc
		.uniqueArray( safePropKeyArb, { minLength: 1, maxLength: 5 } )
		.chain( ( keys ) =>
			fc
				.tuple(
					fc.tuple( ...keys.map( () => propSchemaArb ) ),
					fc.subarray( keys ),
					fc.boolean()
				)
				.map( ( [ propSchemas, required, addContextField ] ) => {
					const properties = {};
					keys.forEach( ( k, i ) => {
						properties[ k ] = propSchemas[ i ];
					} );
					if ( addContextField && ! Object.prototype.hasOwnProperty.call( properties, 'run_id' ) ) {
						properties.run_id = {
							type: 'string',
							'x-baton': 'context',
						};
					}
					return {
						type: 'object',
						required: addContextField
							? [ ...required, 'run_id' ]
							: required,
						properties,
					};
				} )
		);
}

/**
 * Generate a JSON-serializable static value conforming to `schema`, injecting
 * `{{token}}` templates into freeform string fields and optional undeclared
 * extra sibling keys to test lossless preservation.
 */
function valueForSchemaArb( schema, depth = 0 ) {
	if ( ! isPlainObject( schema ) || depth > MAX_SCHEMA_DEPTH ) {
		return fc.constant( 'fallback' );
	}
	if ( isPrimitiveEnum( schema.enum ) ) {
		return fc.constantFrom( ...schema.enum );
	}
	if ( schema.oneOf || schema.anyOf || schema.allOf ) {
		return fc.oneof(
			fc.string( { maxLength: 12 } ),
			fc.integer( { min: 0, max: 100 } )
		);
	}
	const info = normalizeSchemaTypes( schema );
	if ( info.isMixed ) {
		return fc.oneof(
			fc.stringMatching( /^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,11}$/ ),
			fc.integer( { min: 0, max: 100 } ),
			fc.constant( null )
		);
	}
	switch ( info.primaryType ) {
		case 'string':
			return fc.oneof(
				fc.stringMatching( /^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,17}$/ ),
				validTemplateTokenArb,
				fc
					.tuple(
						fc.stringMatching( /^[a-zA-Z0-9][a-zA-Z0-9 ]{0,7}$/ ),
						validTemplateTokenArb
					)
					.map( ( [ pre, tok ] ) => `${ pre } ${ tok }` )
			);
		case 'integer': {
			const min =
				typeof schema.minimum === 'number' ? schema.minimum : -100;
			const max =
				typeof schema.maximum === 'number' ? schema.maximum : 100;
			return fc.integer( { min, max: Math.max( min, max ) } );
		}
		case 'number': {
			const min =
				typeof schema.minimum === 'number' ? schema.minimum : -100;
			const max =
				typeof schema.maximum === 'number' ? schema.maximum : 100;
			return fc.integer( { min, max: Math.max( min, max ) } );
		}
		case 'boolean':
			return fc.boolean();
		case 'array': {
			const items = schema.items || {};
			const minLength =
				typeof schema.minItems === 'number' ? schema.minItems : 0;
			if ( isPrimitiveEnum( items.enum ) ) {
				return fc.array( fc.constantFrom( ...items.enum ), {
					minLength,
					maxLength: Math.max( minLength, 4 ),
				} );
			}
			const itemInfo = normalizeSchemaTypes( items );
			if ( itemInfo.primaryType === 'integer' ) {
				return fc.array( fc.integer( { min: 0, max: 99 } ), {
					minLength,
					maxLength: Math.max( minLength, 4 ),
				} );
			}
			return fc.array(
				fc.oneof(
					fc.stringMatching( /^[a-zA-Z0-9_-]{1,10}$/ ),
					validTemplateTokenArb
				),
				{ minLength, maxLength: Math.max( minLength, 4 ) }
			);
		}
		case 'object': {
			const visible = getVisibleProperties( schema );
			if ( visible.length === 0 ) {
				return fc.constant( {} );
			}
			const fieldArbs = {};
			for ( const prop of visible ) {
				fieldArbs[ prop.key ] = prop.required
					? valueForSchemaArb( prop.schema, depth + 1 )
					: fc.option( valueForSchemaArb( prop.schema, depth + 1 ), {
							nil: undefined,
						} );
			}
			return fc
				.tuple(
					fc.record( fieldArbs ),
					fc.option( fc.integer( { min: 1, max: 999 } ), {
						nil: undefined,
					} )
				)
				.map( ( [ rec, extraVal ] ) => {
					const out = {};
					for ( const [ k, v ] of Object.entries( rec ) ) {
						if ( v !== undefined ) {
							out[ k ] = v;
						}
					}
					if (
						extraVal !== undefined &&
						! Object.prototype.hasOwnProperty.call(
							out,
							'custom_extra_key'
						)
					) {
						out.custom_extra_key = extraVal;
					}
					return out;
				} );
		}
		default:
			return fc.constant( null );
	}
}

/** Read a dot-path out of a plain object for assertions. */
function readPath( obj, path ) {
	const segs = toPathSegments( path );
	let cur = obj;
	for ( const seg of segs ) {
		if (
			! isPlainObject( cur ) ||
			! Object.prototype.hasOwnProperty.call( cur, seg )
		) {
			return undefined;
		}
		cur = cur[ seg ];
	}
	return cur;
}

/** Collect all leaf dot paths of a structured schema. */
function collectSchemaLeafPaths( schema, prefix = '', depth = 0 ) {
	if ( depth >= MAX_SCHEMA_DEPTH ) {
		return [];
	}
	const out = [];
	for ( const prop of getVisibleProperties( schema ) ) {
		const path = prefix ? `${ prefix }.${ prop.key }` : prop.key;
		const nested = getVisibleProperties( prop.schema );
		if ( depth + 1 < MAX_SCHEMA_DEPTH && nested.length > 0 ) {
			out.push( ...collectSchemaLeafPaths( prop.schema, path, depth + 1 ) );
		} else {
			out.push( { path, prop } );
		}
	}
	return out;
}

/** Count leaves in a token tree independently. */
function oracleCountLeaves( nodes ) {
	let count = 0;
	for ( const node of nodes ) {
		count +=
			node.children.length === 0 ? 1 : oracleCountLeaves( node.children );
	}
	return count;
}

/** Collect every node in a token tree. */
function collectAllTreeNodes( nodes ) {
	const out = [];
	for ( const node of nodes ) {
		out.push( node );
		if ( node.children.length > 0 ) {
			out.push( ...collectAllTreeNodes( node.children ) );
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// Property-Based Invariant Suites
// ---------------------------------------------------------------------------

describe( 'Schema form & template property-based invariants (src/editor/schema-form-utils.js)', () => {
	it( 'arbitrary JSON Schemas and {{token}} templates survive form hydration -> path edits -> serialization losslessly', async () => {
		const schemaAndValueArb = objectSchemaArb( 2 ).chain( ( schema ) =>
			valueForSchemaArb( schema, 0 ).map( ( value ) => ( {
				schema,
				value,
			} ) )
		);

		await fc.assert(
			fc.property(
				schemaAndValueArb,
				validTemplateTokenArb,
				( { schema, value }, injectedToken ) => {
					const ability = {
						slug: 'prop/test',
						input_is_scalar: false,
						input_schema: schema,
					};

					// 1. Form mode hydration checks.
					assert.equal( canUseFormMode( ability ), true );
					assert.equal( isFormCompatibleObjectValue( value ), true );

					const requiredObjects = getRequiredObjectPaths( schema );
					const leaves = collectSchemaLeafPaths( schema );

					// 2. Apply templated update to the first templatable string field whose
					//    parent object is already active (or root), so we do not activate an
					//    optional nested object without its required siblings.
					const snapshotBefore = JSON.stringify( value );
					let working = value;
					const templatableLeaf = leaves.find( ( { path, prop } ) => {
						if (
							! isTemplatableStringField(
								prop.schema,
								classifyField( prop.schema, prop.key )
							)
						) {
							return false;
						}
						const segs = toPathSegments( path );
						if ( segs.length <= 1 ) {
							return true;
						}
						const parentPath = segs.slice( 0, -1 ).join( '.' );
						return isPlainObject( readPath( value, parentPath ) );
					} );
					if ( templatableLeaf ) {
						const templatedVal = `Prefix ${ injectedToken } Suffix`;
						working = setPathValue(
							working,
							templatableLeaf.path,
							templatedVal
						);
						// Original value never mutated.
						assert.equal( JSON.stringify( value ), snapshotBefore );
						assert.equal(
							readPath( working, templatableLeaf.path ),
							templatedVal
						);
					}

					// 3. Serialize -> parse round-trip via formatStepInput / parseStepInput.
					const formatted = formatStepInput( working, ability );
					assert.equal( typeof formatted, 'string' );
					const hydrated = parseStepInput( formatted, ability );
					assert.deepEqual( hydrated, working );

					// 4. Validate hydrated form state: no missing required fields,
					//    context fields excluded, templated fields flagged.
					const validation = validateStepInputs(
						{ input: hydrated, input_mappings: [] },
						ability,
						0
					);
					assert.equal(
						validation.isValid,
						validation.missing.length === 0
					);
					assert.equal( validation.isValid, true );
					assert.equal(
						validation.missing.some( ( m ) => m.key === 'run_id' ),
						false
					);
					if ( templatableLeaf ) {
						assert.equal(
							validation.templated[ templatableLeaf.path ],
							true
						);
					}

					// 5. Removing an optional top-level leaf preserves sibling & extra keys.
					const optionalTopLeaf = getVisibleProperties( schema ).find(
						( p ) =>
							! p.required &&
							getVisibleProperties( p.schema ).length === 0 &&
							Object.prototype.hasOwnProperty.call( hydrated, p.key )
					);
					if ( optionalTopLeaf ) {
						const afterRemove = removePathKey(
							hydrated,
							optionalTopLeaf.key,
							requiredObjects
						);
						assert.equal(
							Object.prototype.hasOwnProperty.call(
								afterRemove,
								optionalTopLeaf.key
							),
							false
						);
						for ( const k of Object.keys( hydrated ) ) {
							if ( k !== optionalTopLeaf.key ) {
								assert.deepEqual(
									afterRemove[ k ],
									hydrated[ k ]
								);
							}
						}
					}
				}
			),
			fcOptions()
		);
	} );

	it( 'scalar values and {{token}} templates round-trip cleanly through formatStepInput and parseStepInput', async () => {
		const scalarAbility = {
			slug: 'prop/scalar',
			input_is_scalar: true,
			input_schema: { type: 'string' },
		};
		// Non-JSON-primitive strings (including templated strings), integers, and booleans.
		const scalarValueArb = fc.oneof(
			validTemplateTokenArb,
			fc
				.tuple(
					fc.stringMatching( /^[a-zA-Z][a-zA-Z0-9 _-]{0,12}$/ ),
					validTemplateTokenArb
				)
				.map( ( [ text, tok ] ) => `${ text } ${ tok }` ),
			fc.integer( { min: -10000, max: 10000 } ),
			fc.boolean(),
			fc.constant( '' )
		);

		await fc.assert(
			fc.property( scalarValueArb, ( val ) => {
				const formatted = formatStepInput( val, scalarAbility );
				assert.equal( typeof formatted, 'string' );
				const parsed = parseStepInput( formatted, scalarAbility );
				assert.deepEqual( parsed, val );

				const validation = validateStepInputs(
					{ input: parsed, input_mappings: [] },
					scalarAbility,
					0
				);
				assert.equal(
					Boolean( validation.templated[ '' ] ),
					typeof parsed === 'string' && hasTemplateTokens( parsed )
				);
			} ),
			fcOptions()
		);

		// Also verify formatStepInput always returns a string (even on undefined/null/[]).
		await fc.assert(
			fc.property(
				fc.oneof(
					fc.constant( undefined ),
					fc.constant( null ),
					fc.constant( '' ),
					fc.constant( [] ),
					fc.jsonValue()
				),
				fc.boolean(),
				( val, isScalar ) => {
					const out = formatStepInput( val, {
						input_is_scalar: isScalar,
					} );
					assert.equal( typeof out, 'string' );
				}
			),
			fcOptions()
		);
	} );

	it( 'getFieldDefault produces isolated clones without dangerous keys and honors defaults/enums/minimums', async () => {
		await fc.assert(
			fc.property( objectSchemaArb( 2 ), ( schema ) => {
				const copyBefore = JSON.stringify( schema );
				const defVal = getFieldDefault( schema, 0 );

				assert.equal( isPlainObject( defVal ), true );
				// All required visible properties are seeded.
				for ( const prop of getVisibleProperties( schema ) ) {
					if ( prop.required ) {
						assert.equal(
							Object.prototype.hasOwnProperty.call(
								defVal,
								prop.key
							),
							true
						);
					}
					const leafDef = getFieldDefault( prop.schema, 1 );
					if (
						prop.schema.default === undefined &&
						prop.schema.example === undefined &&
						isPrimitiveEnum( prop.schema.enum )
					) {
						assert.ok( prop.schema.enum.includes( leafDef ) );
					}
					if ( isPlainObject( leafDef ) ) {
						for ( const bad of DANGEROUS_KEYS ) {
							assert.equal(
								Object.prototype.hasOwnProperty.call(
									leafDef,
									bad
								),
								false
							);
						}
					}
				}

				// Mutating returned default never mutates input schema.
				defVal.__mutated_test__ = true;
				assert.equal( JSON.stringify( schema ), copyBefore );
			} ),
			fcOptions()
		);
	} );

	it( 'setPathValue and removePathKey are immutable, idempotent, sibling-preserving, and prototype-safe', async () => {
		const pathArb = fc
			.array( safePropKeyArb, { minLength: 1, maxLength: 4 } )
			.map( ( segs ) => segs.join( '.' ) );
		const baseObjArb = fc.dictionary(
			safePropKeyArb,
			fc.oneof(
				fc.integer( { min: -50, max: 50 } ),
				fc.string( { maxLength: 15 } ),
				fc.constant( {} ),
				fc.dictionary( safePropKeyArb, fc.integer( { min: 0, max: 10 } ), {
					maxKeys: 3,
					noNullPrototype: true,
				} )
			),
			{ maxKeys: 5, noNullPrototype: true }
		);

		await fc.assert(
			fc.property(
				baseObjArb,
				pathArb,
				fc.oneof(
					fc.string( { maxLength: 20 } ),
					fc.integer( { min: -100, max: 100 } ),
					fc.boolean()
				),
				( obj, path, newVal ) => {
					const before = JSON.stringify( obj );

					// Set path & read back.
					const s1 = setPathValue( obj, path, newVal );
					assert.equal( JSON.stringify( obj ), before );
					assert.equal( readPath( s1, path ), newVal );

					// Idempotent set.
					const s2 = setPathValue( s1, path, newVal );
					assert.deepEqual( s2, s1 );

					// Idempotent remove.
					const r1 = removePathKey( s1, path );
					const r2 = removePathKey( r1, path );
					assert.deepEqual( r2, r1 );
					assert.equal( readPath( r1, path ), undefined );
				}
			),
			fcOptions()
		);

		// Removing a non-existent nested path must NEVER prune existing empty containers or siblings.
		await fc.assert(
			fc.property( baseObjArb, safePropKeyArb, ( obj, parentKey ) => {
				const withEmpty = { ...obj, [ parentKey ]: {} };
				const missingPath = `${ parentKey }.definitely_absent_key_xyz`;
				const after = removePathKey( withEmpty, missingPath, null );
				assert.deepEqual( after, withEmpty );
			} ),
			fcOptions()
		);

		// Prototype-hazard segments never mutate Object.prototype or corrupt obj.
		await fc.assert(
			fc.property(
				baseObjArb,
				fc.constantFrom(
					'__proto__.polluted',
					'constructor.prototype.polluted',
					'a.__proto__.polluted',
					'prototype.x'
				),
				( obj, evilPath ) => {
					const afterSet = setPathValue( obj, evilPath, 'pwned' );
					const afterRem = removePathKey( obj, evilPath );
					assert.equal( Object.prototype.polluted, undefined );
					assert.deepEqual( afterSet, obj );
					assert.deepEqual( afterRem, obj );
				}
			),
			fcOptions()
		);
	} );

	it( 'sanitizeCustomFieldPath is total, idempotent, and enforces allowed path syntax', async () => {
		await fc.assert(
			fc.property(
				fc.oneof( fc.string( { maxLength: 60 } ), fc.anything() ),
				fc.boolean(),
				( raw, allowWildcard ) => {
					const clean = sanitizeCustomFieldPath( raw, {
						allowWildcard,
					} );
					assert.equal( typeof clean, 'string' );
					if ( clean !== '' ) {
						const pattern = allowWildcard
							? /^([a-zA-Z0-9_-]+|\*)(\.([a-zA-Z0-9_-]+|\*))*$/
							: /^[a-zA-Z0-9_-]+(\.[a-zA-Z0-9_-]+)*$/;
						assert.match( clean, pattern );
					}
					assert.equal(
						sanitizeCustomFieldPath( clean, { allowWildcard } ),
						clean
					);
				}
			),
			fcOptions()
		);
	} );

	it( 'template token detection and insertion are stateless, accurate, and handle arbitrary bounds', async () => {
		await fc.assert(
			fc.property(
				fc.stringMatching( /^[a-zA-Z0-9 _.,:-]{0,20}$/ ),
				validTemplateTokenArb,
				fc.stringMatching( /^[a-zA-Z0-9 _.,:-]{0,20}$/ ),
				( prefix, token, suffix ) => {
					const combined = `${ prefix }${ token }${ suffix }`;
					// Repeated calls give consistent result (no regex lastIndex leak).
					assert.equal( hasTemplateTokens( combined ), true );
					assert.equal( hasTemplateTokens( combined ), true );
				}
			),
			fcOptions()
		);

		await fc.assert(
			fc.property(
				fc.oneof( escapedTemplateTokenArb, nonBatonBracesArb ),
				( text ) => {
					assert.equal( hasTemplateTokens( text ), false );
				}
			),
			fcOptions()
		);

		await fc.assert(
			fc.property(
				fc.string( { maxLength: 30 } ),
				validTemplateTokenArb,
				fc.option(
					fc.oneof(
						fc.integer( { min: -5, max: 40 } ),
						fc.double( { min: -5, max: 40, noNaN: false } )
					),
					{ nil: null }
				),
				fc.option(
					fc.oneof(
						fc.integer( { min: -5, max: 40 } ),
						fc.double( { min: -5, max: 40, noNaN: false } )
					),
					{ nil: null }
				),
				( base, token, selStart, selEnd ) => {
					const res = insertTemplateToken(
						base,
						token,
						selStart,
						selEnd
					);
					assert.equal( typeof res.value, 'string' );
					assert.equal( Number.isInteger( res.cursor ), true );
					assert.ok( res.cursor >= 0 && res.cursor <= res.value.length );
					assert.equal(
						res.value.slice(
							res.cursor - token.length,
							res.cursor
						),
						token
					);
					// Unless preceded immediately by a backslash escape, the inserted token is active.
					const charBefore =
						res.cursor - token.length > 0
							? res.value[ res.cursor - token.length - 1 ]
							: '';
					if ( charBefore !== '\\' ) {
						assert.equal( hasTemplateTokens( res.value ), true );
					}
				}
			),
			fcOptions()
		);
	} );

	it( 'token tree pipeline (extractObjectPaths -> buildTokenTree -> hasTreePath/ancestors/filterTokenTree) preserves tree invariants', async () => {
		const pathItemArb = fc.record( {
			path: fc
				.array(
					fc.oneof( dotSegmentArb, fc.constantFrom( '*', '0' ) ),
					{ minLength: 1, maxLength: 4 }
				)
				.map( ( segs ) => segs.join( '.' ) ),
			type: fc.constantFrom( 'string', 'integer', 'boolean', 'object', 'array' ),
		} );

		await fc.assert(
			fc.property(
				fc.array( pathItemArb, { maxLength: 20 } ),
				fc.constantFrom( '', 'previous', 'initial', 'steps.s-1' ),
				fc.stringMatching( /^[a-z0-9]{0,5}$/ ),
				( items, prefix, query ) => {
					const tree = buildTokenTree( items, prefix );
					const allNodes = collectAllTreeNodes( tree );

					for ( const node of allNodes ) {
						// leafCount matches independent leaf count oracle.
						const expectedLeaves =
							node.children.length > 0
								? oracleCountLeaves( node.children )
								: 0;
						assert.equal( node.leafCount, expectedLeaves );

						// Every node in the tree is discoverable via hasTreePath & getAncestorNodeIdsForPath.
						assert.equal( hasTreePath( tree, node.path ), true );
						const ancestors = getAncestorNodeIdsForPath(
							tree,
							node.path
						);
						assert.equal( Array.isArray( ancestors ), true );
						assert.equal( ancestors.includes( node.id ), false );
					}

					// Empty query is identity.
					assert.equal( filterTokenTree( tree, '' ), tree );

					// Filtered tree only contains paths that existed in original tree.
					const filtered = filterTokenTree( tree, query );
					for ( const fNode of collectAllTreeNodes( filtered ) ) {
						assert.equal( hasTreePath( tree, fNode.path ), true );
					}
				}
			),
			fcOptions()
		);

		// extractObjectPaths on nested JSON objects respects MAX_SCHEMA_DEPTH.
		const nestedJsonObjArb = fc.letrec( ( tie ) => ( {
			val: fc.oneof(
				{ depthSize: 'small' },
				fc.string( { maxLength: 10 } ),
				fc.integer( { min: 0, max: 100 } ),
				fc.boolean(),
				fc.constant( null ),
				fc.array( tie( 'obj' ), { maxLength: 2 } ),
				tie( 'obj' )
			),
			obj: fc.dictionary( dotSegmentArb, tie( 'val' ), { maxKeys: 4 } ),
		} ) ).obj;

		await fc.assert(
			fc.property( nestedJsonObjArb, ( obj ) => {
				const extracted = extractObjectPaths( obj );
				for ( const entry of extracted ) {
					assert.equal( typeof entry.path, 'string' );
					assert.ok( entry.path.length > 0 );
					assert.equal( typeof entry.type, 'string' );
					// Build a tree from extracted paths without error.
				}
				const srcTree = buildDataFilterSourceTree( {
					isInitialSource: true,
					initialInput: obj,
				} );
				assert.equal( srcTree.totalItems, extracted.length );
			} ),
			fcOptions()
		);
	} );

	it( 'loop path mismatch detection and rewriting converge cleanly in one pass', async () => {
		const nonArrayAbility = {
			slug: 'test/obj',
			output_schema: {
				type: 'object',
				properties: {
					id: { type: 'integer' },
					email: { type: 'string' },
				},
			},
		};
		const plainFieldPathArb = fc
			.array( dotSegmentArb, { minLength: 1, maxLength: 3 } )
			.map( ( segs ) => segs.join( '.' ) );

		await fc.assert(
			fc.property(
				plainFieldPathArb,
				fc.constantFrom( '*', '0' ),
				( fieldPath, prefix ) => {
					// Upstream loops: plain path misses -> rewriting resolves it completely.
					const miss = getLoopPathMismatch(
						fieldPath,
						true,
						nonArrayAbility
					);
					assert.deepEqual( miss, {
						reason: 'missing_loop_prefix',
						path: fieldPath,
					} );
					const prefixed = rewritePathForLoopMismatch(
						fieldPath,
						miss.reason,
						prefix
					);
					assert.equal(
						getLoopPathMismatch( prefixed, true, nonArrayAbility ),
						null
					);

					// Upstream stops looping: prefixed path is stale -> rewriting resolves it back.
					const stale = getLoopPathMismatch(
						prefixed,
						false,
						nonArrayAbility
					);
					assert.deepEqual( stale, {
						reason: 'stale_loop_prefix',
						path: prefixed,
					} );
					const restored = rewritePathForLoopMismatch(
						prefixed,
						stale.reason
					);
					assert.equal( restored, fieldPath );
					assert.equal(
						getLoopPathMismatch( restored, false, nonArrayAbility ),
						null
					);
				}
			),
			fcOptions()
		);

		// End-to-end rewriteDownstreamLoopReferences idempotency on a 2-step workflow.
		await fc.assert(
			fc.property(
				plainFieldPathArb,
				fc.boolean(),
				fc.constantFrom( '*', '0' ),
				( fieldPath, upstreamLoops, prefix ) => {
					const abilities = [
						{
							...nonArrayAbility,
							label: 'Producer',
							input_is_scalar: false,
							input_schema: {
								type: 'object',
								properties: {
									items: {
										type: 'array',
										items: { type: 'string' },
									},
								},
							},
						},
						{
							slug: 'test/consumer',
							label: 'Consumer',
							input_is_scalar: false,
							input_schema: {
								type: 'object',
								properties: {
									title: { type: 'string' },
									val: { type: 'string' },
								},
							},
						},
					];
					// Intentionally create mismatched path for current upstreamLoops state.
					const initialPath = upstreamLoops
						? fieldPath
						: `${ prefix }.${ fieldPath }`;
					const steps = [
						{
							id: 's-up',
							ability: 'test/obj',
							input: { items: [ 'a', 'b' ] },
							input_mappings: [],
							loop: upstreamLoops ? { field: 'items' } : null,
						},
						{
							id: 's-down',
							ability: 'test/consumer',
							input: {
								title: `Hello {{previous.${ initialPath }}} and {{steps.s-up.${ initialPath }}}`,
							},
							input_mappings: [
								{
									source: 's-up',
									path: initialPath,
									target: 'val',
								},
							],
							loop: null,
						},
					];
					const edges = [
						{ id: 'e0', source: 'input', target: 's-up' },
						{ id: 'e1', source: 's-up', target: 's-down' },
					];

					const pass1 = rewriteDownstreamLoopReferences( {
						stepIndex: 0,
						steps,
						edges,
						abilities,
						prefix,
					} );
					assert.equal( pass1.updatedCount, 3 );

					// Remaining mismatches should be empty after pass1.
					const remaining = findLoopMismatchedDownstreamRefs( {
						stepIndex: 0,
						steps: pass1.steps,
						edges,
						abilities,
					} );
					assert.deepEqual( remaining, [] );

					// Second pass is strictly a no-op (idempotent, same reference).
					const pass2 = rewriteDownstreamLoopReferences( {
						stepIndex: 0,
						steps: pass1.steps,
						edges,
						abilities,
						prefix,
					} );
					assert.equal( pass2.updatedCount, 0 );
					assert.equal( pass2.steps, pass1.steps );
				}
			),
			fcOptions()
		);
	} );

	it( 'buildWorkflowGraphIndex matches un-indexed validation, wires, loop mismatches, token catalog, and run diagnostics identically', async () => {
		const abilities = [
			{
				slug: 'prop/producer',
				label: 'Producer',
				input_is_scalar: false,
				source_selectable: true,
				target_selectable: true,
				output_paths: [
					{ value: 'id', label: 'id', type: 'integer' },
					{ value: 'email', label: 'email', type: 'string' },
				],
				input_schema: {
					type: 'object',
					required: [ 'query' ],
					properties: {
						query: { type: 'string' },
						items: { type: 'array', items: { type: 'string' } },
					},
				},
				output_schema: {
					type: 'object',
					properties: {
						id: { type: 'integer' },
						email: { type: 'string' },
					},
				},
			},
			{
				slug: 'prop/consumer',
				label: 'Consumer',
				input_is_scalar: false,
				source_selectable: true,
				target_selectable: true,
				output_paths: [ { value: 'ok', label: 'ok', type: 'boolean' } ],
				input_schema: {
					type: 'object',
					required: [ 'title' ],
					properties: {
						title: { type: 'string' },
						email: { type: 'string' },
					},
				},
				output_schema: {
					type: 'object',
					properties: { ok: { type: 'boolean' } },
				},
			},
		];

		await fc.assert(
			fc.property(
				dagArb( { minNodes: 1, maxNodes: 6 } ),
				fc.array(
					fc.record( {
						isProducer: fc.boolean(),
						loops: fc.boolean(),
						useStalePrefix: fc.boolean(),
						hasTemplate: fc.boolean(),
						hasQuery: fc.boolean(),
					} ),
					{ minLength: 6, maxLength: 6 }
				),
				( { stepNodeIds, edges }, cfgs ) => {
					const steps = stepNodeIds.map( ( id, idx ) => {
						const cfg = cfgs[ idx ];
						const incoming = edges.filter(
							( e ) => e.target === id
						);
						const mappings = incoming.map( ( e ) => ( {
							source: e.source === 'input' ? 'initial' : e.source,
							path: cfg.useStalePrefix ? '*.id' : 'id',
							target: cfg.isProducer ? 'query' : 'title',
						} ) );
						const input = cfg.isProducer
							? {
									...( cfg.hasQuery ? { query: 'go' } : {} ),
									items: [ 'x' ],
								}
							: {
									title: cfg.hasTemplate
										? `Hi {{previous.${ cfg.useStalePrefix ? '0.email' : 'email' }}}`
										: 'Static title',
								};
						return {
							id,
							ability: cfg.isProducer
								? 'prop/producer'
								: 'prop/consumer',
							input,
							use_previous_output: false,
							input_mappings: mappings,
							loop: cfg.loops ? { field: 'items' } : null,
						};
					} );

					const precomputed = buildWorkflowGraphIndex(
						steps,
						edges,
						abilities
					);
					const rawCtx = { steps, stepNodeIds, edges, abilities };
					const preCtx = { precomputed };

					steps.forEach( ( step, idx ) => {
						const ability = getAbility( abilities, step.ability );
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
								abilities,
								precomputed,
							} ),
							findLoopMismatchedDownstreamRefs( {
								stepIndex: idx,
								steps,
								edges,
								abilities,
							} )
						);
						assert.deepEqual(
							getTemplateTokenCatalog( {
								stepIndex: idx,
								steps,
								edges,
								abilities,
								initialInput: { seed: 'abc' },
								precomputed,
							} ),
							getTemplateTokenCatalog( {
								stepIndex: idx,
								steps,
								edges,
								abilities,
								initialInput: { seed: 'abc' },
							} )
						);
					} );

					const failedReport = {
						success: false,
						steps: steps.map( ( s, i ) => ( {
							index: i,
							step_id: s.id,
							ability: s.ability,
							success: i < steps.length - 1,
						} ) ),
					};
					assert.deepEqual(
						extractRunLoopFailureDiagnostics( {
							runReport: failedReport,
							steps,
							edges,
							abilities,
							precomputed,
						} ),
						extractRunLoopFailureDiagnostics( {
							runReport: failedReport,
							steps,
							edges,
							abilities,
						} )
					);
				}
			),
			fcOptions()
		);
	} );

	it( 'all pure schema/form/template helpers never throw uncaught exceptions on malformed or adversarial inputs', async () => {
		const adversarialArb = fc.oneof(
			fc.anything(),
			fc.constantFrom(
				null,
				undefined,
				'',
				0,
				Number.NaN,
				Number.POSITIVE_INFINITY,
				[],
				{},
				{ __proto__: { polluted: true } },
				{ constructor: 'bad', prototype: 'bad' },
				'{{previous.__proto__}}',
				'{not valid json'
			)
		);

		await fc.assert(
			fc.property(
				adversarialArb,
				adversarialArb,
				adversarialArb,
				( a, b, c ) => {
					isPlainObject( a );
					isFormCompatibleObjectValue( a );
					isContextProperty( a );
					normalizeSchemaTypes( a );
					getVisibleProperties( a );
					canUseFormMode( a );
					isPrimitiveEnum( a );
					isMultilineStringHint( a, b, c );
					classifyField( a, typeof b === 'string' ? b : '', 0, c );
					formatFieldLabel( b, a );
					getFieldDefault( a, 0 );
					toPathSegments( a );
					setPathValue( a, b, c );
					removePathKey( a, b );
					getRequiredObjectPaths( a );
					hasTemplateTokens( a );
					isFieldOverriddenByWire( {
						value: a,
						hasKey: Boolean( b ),
						wire: c,
					} );
					isTemplatableStringField( a, b );
					extractObjectPaths( a );
					buildTokenTree( a, typeof b === 'string' ? b : '' );
					filterTokenTree( a, b );
					sanitizeCustomFieldPath( a );
					getAncestorNodeIdsForPath( a, b );
					hasTreePath( a, b );
					buildDataFilterSourceTree( {
						isInitialSource: Boolean( a ),
						upstreamAbility: b,
						initialInput: c,
					} );
					buildAbilityTargetTree( a );
					insertTemplateToken( a, b, c, c );
					getIncomingWires( a, 0, b, c );
					findWireForPath(
						typeof a === 'string' ? a : '',
						b,
						Boolean( c )
					);
					hasDescendantWire( a, b );
					validateStepInputs( a, b, 0, c );
					getLoopPathMismatch( a, Boolean( b ), c );
					rewritePathForLoopMismatch( a, b, c );
					canAutoFixLoopMismatch( a );
					formatStepInput( a, b );
					parseStepInput( a, b );

					assert.equal( Object.prototype.polluted, undefined );
				}
			),
			fcOptions()
		);
	} );
} );
