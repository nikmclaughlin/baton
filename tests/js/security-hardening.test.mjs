import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
	DANGEROUS_KEYS,
	groupAbilitiesByCategory,
	safeJsonParse,
} from '../../src/editor/utils.js';
import {
	resolveLayout,
	sanitizeStepId,
	topologicalSortSteps,
} from '../../src/editor/graph.js';
import {
	removePathKey,
	setPathValue,
	validateStepInputs,
} from '../../src/editor/schema-form-utils.js';

describe( 'Frontend security & prototype-safety hardening', () => {
	it( 'safeJsonParse strips __proto__, constructor, and prototype keys', () => {
		const parsed = safeJsonParse(
			'{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":"nope","safe":{"ok":42}}'
		);
		assert.equal( Object.prototype.polluted, undefined );
		assert.equal( Object.prototype.hasOwnProperty.call( parsed, '__proto__' ), false );
		assert.equal( Object.prototype.hasOwnProperty.call( parsed, 'constructor' ), false );
		assert.equal( Object.prototype.hasOwnProperty.call( parsed, 'prototype' ), false );
		assert.deepEqual( parsed, { safe: { ok: 42 } } );
		assert.equal( DANGEROUS_KEYS.has( '__proto__' ), true );
	} );

	it( 'groupAbilitiesByCategory handles Object.prototype category names safely', () => {
		const grouped = groupAbilitiesByCategory( [
			{ slug: 'a/one', label: 'One', category: 'toString' },
			{ slug: 'a/two', label: 'Two', category: 'constructor' },
			{ slug: 'a/three', label: 'Three', category: '__proto__' },
		] );
		assert.equal( grouped.length, 3 );
		const labels = grouped.map( ( g ) => g.label );
		assert.ok( labels.includes( 'toString' ) );
		assert.ok( labels.includes( 'constructor' ) );
		assert.ok( labels.includes( '__proto__' ) );
	} );

	it( 'sanitizeStepId, topologicalSortSteps, and resolveLayout reject prototype-hazard IDs', () => {
		assert.equal( sanitizeStepId( '__proto__' ), '' );
		assert.equal( sanitizeStepId( 'constructor' ), '' );
		assert.equal( sanitizeStepId( 'prototype' ), '' );
		assert.equal( sanitizeStepId( 's-valid_1' ), 's-valid_1' );

		const topo = topologicalSortSteps(
			[ 'toString', 'valueOf' ],
			[ { source: 'toString', target: 'valueOf' } ]
		);
		assert.equal( topo.hasCycle, false );
		assert.deepEqual( topo.order, [ 'toString', 'valueOf' ] );

		const layout = resolveLayout(
			[ { id: 's-1' } ],
			{ 's-1': { x: 100, y: 200 }, __proto__: { x: 1, y: 2 } }
		);
		assert.deepEqual( layout[ 's-1' ], { x: 100, y: 200 } );
	} );

	it( 'setPathValue and removePathKey refuse prototype-hazard segments', () => {
		const original = { a: 1 };
		const next = setPathValue( original, '__proto__.polluted', true );
		assert.equal( Object.prototype.polluted, undefined );
		assert.deepEqual( next, { a: 1 } );

		const nextCtor = setPathValue( original, 'constructor.prototype.polluted', true );
		assert.equal( Object.prototype.polluted, undefined );
		assert.deepEqual( nextCtor, { a: 1 } );

		const afterRemove = removePathKey( original, '__proto__' );
		assert.deepEqual( afterRemove, { a: 1 } );
	} );

	it( 'validateStepInputs ignores dangerous keys and does not collide on Object.prototype names', () => {
		const ability = {
			slug: 'test/proto-field',
			input_is_scalar: false,
			input_schema: {
				type: 'object',
				required: [ 'toString', 'constructor' ],
				properties: {
					toString: { type: 'string' },
					constructor: { type: 'string' },
				},
			},
		};
		const validation = validateStepInputs(
			{ id: 's-1', ability: 'test/proto-field', input: {} },
			ability,
			0
		);
		assert.equal(
			Object.prototype.hasOwnProperty.call( validation.wired, 'toString' ),
			false
		);
		assert.equal(
			Object.prototype.hasOwnProperty.call(
				validation.constraintIssues,
				'toString'
			),
			false
		);
		assert.ok(
			validation.missing.some( ( item ) => item.path === 'toString' )
		);
		assert.equal(
			validation.missing.some( ( item ) => item.path === 'constructor' ),
			false
		);
	} );
} );
