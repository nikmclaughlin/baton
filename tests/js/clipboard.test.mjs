import test from 'node:test';
import assert from 'node:assert/strict';

import {
	connectorSummary,
	copyTextToClipboard,
	formatStepInput,
	handleScopedSelectAllKeyDown,
	mappingRowLabel,
	parseStepInput,
} from '../../src/editor/utils.js';

function withGlobals( overrides, fn ) {
	const descriptors = new Map();
	for ( const [ key, value ] of Object.entries( overrides ) ) {
		descriptors.set(
			key,
			Object.getOwnPropertyDescriptor( globalThis, key )
		);
		Object.defineProperty( globalThis, key, {
			value,
			configurable: true,
			writable: true,
		} );
	}
	return Promise.resolve()
		.then( fn )
		.finally( () => {
			for ( const [ key, desc ] of descriptors.entries() ) {
				if ( desc ) {
					Object.defineProperty( globalThis, key, desc );
				} else {
					delete globalThis[ key ];
				}
			}
		} );
}

function createFakeDocument( execCommandImpl ) {
	const appended = [];
	const removed = [];
	const doc = {
		body: {
			appendChild( el ) {
				appended.push( el );
			},
			removeChild( el ) {
				removed.push( el );
			},
		},
		createElement( tag ) {
			return {
				tag,
				value: '',
				style: {},
				attrs: {},
				selected: false,
				setAttribute( name, val ) {
					this.attrs[ name ] = val;
				},
				select() {
					this.selected = true;
				},
			};
		},
		execCommand: execCommandImpl,
	};
	return { doc, appended, removed };
}

test( 'copyTextToClipboard returns false for empty or non-string input', async () => {
	assert.equal( await copyTextToClipboard( '' ), false );
	assert.equal( await copyTextToClipboard( null ), false );
	assert.equal( await copyTextToClipboard( undefined ), false );
	assert.equal( await copyTextToClipboard( 123 ), false );
} );

test( 'copyTextToClipboard uses navigator.clipboard.writeText when available', async () => {
	const writes = [];
	await withGlobals(
		{
			navigator: {
				clipboard: {
					writeText( text ) {
						writes.push( text );
						return Promise.resolve();
					},
				},
			},
		},
		async () => {
			const ok = await copyTextToClipboard( '{"ok":true}' );
			assert.equal( ok, true );
			assert.deepEqual( writes, [ '{"ok":true}' ] );
		}
	);
} );

test( 'copyTextToClipboard falls back to document.execCommand when clipboard.writeText rejects', async () => {
	const commands = [];
	const { doc, appended, removed } = createFakeDocument( ( cmd ) => {
		commands.push( cmd );
		return true;
	} );

	await withGlobals(
		{
			navigator: {
				clipboard: {
					writeText() {
						return Promise.reject(
							new Error( 'NotAllowedError' )
						);
					},
				},
			},
			document: doc,
		},
		async () => {
			const ok = await copyTextToClipboard( '{"step":1}' );
			assert.equal( ok, true );
			assert.deepEqual( commands, [ 'copy' ] );
			assert.equal( appended.length, 1 );
			assert.equal( removed.length, 1 );
			assert.equal( appended[ 0 ], removed[ 0 ] );
			assert.equal( appended[ 0 ].value, '{"step":1}' );
			assert.equal( appended[ 0 ].selected, true );
		}
	);
} );

test( 'copyTextToClipboard uses fallback when navigator.clipboard is unavailable', async () => {
	const { doc, appended, removed } = createFakeDocument( () => true );

	await withGlobals(
		{
			navigator: {},
			document: doc,
		},
		async () => {
			const ok = await copyTextToClipboard( 'baton/workflow-42' );
			assert.equal( ok, true );
			assert.equal( appended.length, 1 );
			assert.equal( removed.length, 1 );
			assert.equal( appended[ 0 ].value, 'baton/workflow-42' );
		}
	);
} );

test( 'copyTextToClipboard returns false and still cleans up textarea when execCommand fails or throws', async () => {
	const failing = createFakeDocument( () => false );
	await withGlobals(
		{
			navigator: {},
			document: failing.doc,
		},
		async () => {
			assert.equal( await copyTextToClipboard( 'payload' ), false );
			assert.equal( failing.appended.length, 1 );
			assert.equal( failing.removed.length, 1 );
		}
	);

	const throwing = createFakeDocument( () => {
		throw new Error( 'execCommand blocked' );
	} );
	await withGlobals(
		{
			navigator: {},
			document: throwing.doc,
		},
		async () => {
			assert.equal( await copyTextToClipboard( 'payload' ), false );
			assert.equal( throwing.appended.length, 1 );
			assert.equal( throwing.removed.length, 1 );
		}
	);
} );

test( 'handleScopedSelectAllKeyDown selects only currentTarget on Cmd/Ctrl+A', () => {
	const selected = [];
	let prevented = false;
	const target = {
		ownerDocument: {
			defaultView: {
				getSelection() {
					return {
						selectAllChildren( el ) {
							selected.push( el );
						},
					};
				},
			},
		},
	};

	handleScopedSelectAllKeyDown( {
		metaKey: true,
		ctrlKey: false,
		altKey: false,
		shiftKey: false,
		key: 'a',
		currentTarget: target,
		preventDefault() {
			prevented = true;
		},
	} );
	assert.equal( prevented, true );
	assert.deepEqual( selected, [ target ] );

	prevented = false;
	handleScopedSelectAllKeyDown( {
		metaKey: false,
		ctrlKey: true,
		altKey: false,
		shiftKey: true,
		key: 'a',
		currentTarget: target,
		preventDefault() {
			prevented = true;
		},
	} );
	assert.equal( prevented, false );
	assert.equal( selected.length, 1 );
} );

test( 'parseStepInput preserves scalar values for empty string and null JSON', () => {
	const scalarAbility = { input_is_scalar: true };
	assert.equal( parseStepInput( '""', scalarAbility ), '' );
	assert.equal( parseStepInput( 'null', scalarAbility ), '' );
	assert.equal( parseStepInput( '"hello"', scalarAbility ), 'hello' );
	assert.equal( parseStepInput( '42', scalarAbility ), 42 );
	assert.equal( parseStepInput( 'false', scalarAbility ), false );
	assert.equal( parseStepInput( '{"a":1}', scalarAbility ), '{"a":1}' );
} );

test( 'mappingRowLabel formats root scalar sentinel path as output value', () => {
	assert.equal(
		mappingRowLabel(
			{ path: '$', target: 'message' },
			{ target_selectable: true }
		),
		'output value → message'
	);
} );

test( 'mappingRowLabel and connectorSummary preserve named targets on additionalProperties-only object abilities', () => {
	const openObjectAbility = {
		input_is_scalar: false,
		target_selectable: false,
		input_schema: { type: 'object', additionalProperties: true },
	};
	const scalarAbility = {
		input_is_scalar: true,
		target_selectable: false,
	};
	const unhydratedSummary = {
		input_is_scalar: false,
		hydrated: false,
	};

	// Named target on additionalProperties-only object renders cleanly instead of "entire input".
	assert.equal(
		mappingRowLabel(
			{ path: 'text', target: 'left_branch' },
			openObjectAbility
		),
		'text → left_branch'
	);
	assert.equal(
		connectorSummary(
			[
				{ path: 'text', target: 'left_branch' },
				{ path: 'status', target: 'right_branch' },
			],
			openObjectAbility
		),
		'text → left_branch, status → right_branch'
	);

	// Empty target on additionalProperties-only object still labels as "entire input".
	assert.equal(
		mappingRowLabel( { path: 'text', target: '' }, openObjectAbility ),
		'text → entire input'
	);

	// Scalar abilities always target the entire input even if a stale target string is present.
	assert.equal(
		mappingRowLabel( { path: 'order.id', target: '' }, scalarAbility ),
		'order.id → entire input'
	);
	assert.equal(
		mappingRowLabel( { path: 'order.id', target: 'stale' }, scalarAbility ),
		'order.id → entire input'
	);

	// Unhydrated object summaries (where target_selectable is omitted) preserve named targets.
	assert.equal(
		mappingRowLabel(
			{ path: 'text', target: 'left_branch' },
			unhydratedSummary
		),
		'text → left_branch'
	);
} );

test( 'regression: formatStepInput returns empty string for undefined and parseStepInput tolerates non-stringable objects', () => {
	assert.equal( formatStepInput( undefined, { input_is_scalar: false } ), '' );
	assert.equal( formatStepInput( undefined, { input_is_scalar: true } ), '' );
	assert.equal(
		parseStepInput( { toString: 0 }, { input_is_scalar: true } ),
		''
	);
	assert.deepEqual(
		parseStepInput( Object.create( null ), { input_is_scalar: false } ),
		{}
	);
} );
