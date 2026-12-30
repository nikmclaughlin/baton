import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
	getAbilitySafetyBadgeKeys,
	normalizeAbilityAnnotations,
} from '../../src/editor/utils.js';

describe( 'Ability annotation normalization & safety badges', () => {
	it( 'normalizes canonical WP core keys, MCP aliases, and invalid shapes', () => {
		const allNull = {
			readonly: null,
			destructive: null,
			idempotent: null,
			open_world: null,
		};

		assert.deepEqual( normalizeAbilityAnnotations( null ), allNull );
		assert.deepEqual( normalizeAbilityAnnotations( undefined ), allNull );
		assert.deepEqual( normalizeAbilityAnnotations( {} ), allNull );
		assert.deepEqual(
			normalizeAbilityAnnotations( { annotations: null } ),
			allNull
		);

		assert.deepEqual(
			normalizeAbilityAnnotations( {
				slug: 'baton/load-output',
				annotations: {
					readonly: true,
					destructive: false,
					idempotent: true,
					open_world: null,
				},
			} ),
			{
				readonly: true,
				destructive: false,
				idempotent: true,
				open_world: null,
			}
		);

		// Accepts MCP hint aliases when canonical keys are absent or null.
		assert.deepEqual(
			normalizeAbilityAnnotations( {
				readonly: null,
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: true,
			} ),
			{
				readonly: true,
				destructive: false,
				idempotent: true,
				open_world: true,
			}
		);

		// Rejects non-boolean values.
		assert.deepEqual(
			normalizeAbilityAnnotations( {
				annotations: {
					readonly: 'true',
					destructive: 1,
					idempotent: 0,
					open_world: [],
				},
			} ),
			allNull
		);
	} );

	it( 'derives compact and extended badge keys with fail-safe destructive precedence', () => {
		assert.deepEqual(
			getAbilitySafetyBadgeKeys( {
				annotations: { readonly: true, destructive: false, idempotent: true },
			} ),
			[ 'readonly' ]
		);

		assert.deepEqual(
			getAbilitySafetyBadgeKeys(
				{
					annotations: {
						readonly: true,
						destructive: false,
						idempotent: true,
						open_world: true,
					},
				},
				{ showExtended: true }
			),
			[ 'readonly', 'idempotent', 'open_world' ]
		);

		// Inserter compact mode surfaces Open-world alongside Read-only / Destructive without Idempotent.
		assert.deepEqual(
			getAbilitySafetyBadgeKeys(
				{
					annotations: {
						readonly: true,
						destructive: false,
						idempotent: true,
						open_world: false,
					},
				},
				{ showOpenWorld: true }
			),
			[ 'readonly' ]
		);
		assert.deepEqual(
			getAbilitySafetyBadgeKeys(
				{
					annotations: {
						readonly: false,
						destructive: true,
						idempotent: false,
						open_world: true,
					},
				},
				{ showOpenWorld: true }
			),
			[ 'destructive', 'open_world' ]
		);
		assert.deepEqual(
			getAbilitySafetyBadgeKeys(
				{
					annotations: {
						readonly: false,
						destructive: false,
						idempotent: true,
						open_world: true,
					},
				},
				{ showOpenWorld: true }
			),
			[ 'open_world' ]
		);

		assert.deepEqual(
			getAbilitySafetyBadgeKeys( {
				annotations: { readonly: false, destructive: true },
			} ),
			[ 'destructive' ]
		);

		// Contradictory metadata fails safe: destructive wins over readonly.
		assert.deepEqual(
			getAbilitySafetyBadgeKeys( {
				annotations: { readonly: true, destructive: true },
			} ),
			[ 'destructive' ]
		);

		// Unannotated or neutral write abilities emit no compact badges.
		assert.deepEqual(
			getAbilitySafetyBadgeKeys( {
				annotations: { readonly: false, destructive: false, idempotent: false },
			} ),
			[]
		);
		assert.deepEqual( getAbilitySafetyBadgeKeys( null ), [] );
	} );
} );
