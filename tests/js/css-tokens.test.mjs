/**
 * Static CSS Semantic Token Integrity Tests (`npm run test:js` / `npm run check`).
 *
 * Guardrails:
 * 1. Every `var(--baton-...)` reference across `src/`, `assets/`, and `includes/`
 *    resolves to a declared `--baton-*` custom property (zero dangling/typo'd tokens).
 * 2. Every `--baton-*` custom property defined in `assets/tokens.css` is actively
 *    referenced (zero unused orphan tokens).
 * 3. Consumer stylesheets (`src/editor/style.css`, `assets/baton-editor.css`,
 *    `assets/admin.css`) contain zero raw hex colors (mirroring `.stylelintrc.json`).
 * 4. Interactive accent tokens anchor to WordPress admin theme custom properties
 *    (`--wp-admin-theme-color*`) on both `:root` and `body`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(
	path.dirname( fileURLToPath( import.meta.url ) ),
	'../..'
);

const TOKENS_FILE = path.join( ROOT, 'assets/tokens.css' );
const CONSUMER_CSS_FILES = [
	'src/editor/style.css',
	'assets/baton-editor.css',
	'assets/admin.css',
];
const SCAN_DIRS = [ 'src', 'assets', 'includes' ];
const SCAN_EXTENSIONS = new Set( [ '.css', '.js', '.mjs', '.php' ] );

/**
 * Strip CSS block comments (`/* ... *\/`) so doc examples do not create false positives.
 *
 * @param {string} source File source text.
 * @return {string} Comment-stripped text.
 */
function stripBlockComments( source ) {
	return source.replace( /\/\*[\s\S]*?\*\//g, '' );
}

/**
 * Recursively collect files with matching extensions under a directory.
 *
 * @param {string} dir Absolute directory path.
 * @return {string[]} Sorted absolute file paths.
 */
function walkFiles( dir ) {
	const results = [];
	if ( ! fs.existsSync( dir ) ) {
		return results;
	}
	for ( const entry of fs.readdirSync( dir, { withFileTypes: true } ) ) {
		const full = path.join( dir, entry.name );
		if ( entry.isDirectory() ) {
			results.push( ...walkFiles( full ) );
		} else if ( SCAN_EXTENSIONS.has( path.extname( entry.name ) ) ) {
			results.push( full );
		}
	}
	return results.sort();
}

/**
 * Extract all declared `--baton-*` custom property names from CSS text.
 *
 * @param {string} cssText Raw CSS source.
 * @return {Set<string>} Set of declared token names.
 */
function extractDefinedTokens( cssText ) {
	const stripped = stripBlockComments( cssText );
	const defined = new Set();
	for ( const match of stripped.matchAll( /(--baton-[a-z0-9-]+)\s*:/g ) ) {
		defined.add( match[ 1 ] );
	}
	return defined;
}

/**
 * Extract all `var(--baton-...)` references with 1-based line numbers.
 *
 * @param {string} source Raw file text.
 * @return {Array<{ token: string, line: number }>} Token references.
 */
function extractTokenReferences( source ) {
	// Replace block comments with equivalent newlines so line numbers stay accurate.
	const stripped = source.replace( /\/\*[\s\S]*?\*\//g, ( match ) =>
		match.replace( /[^\n]/g, ' ' )
	);
	const refs = [];
	const lines = stripped.split( '\n' );
	for ( let idx = 0; idx < lines.length; idx++ ) {
		for ( const match of lines[ idx ].matchAll(
			/var\(\s*(--baton-[a-z0-9-]+)/g
		) ) {
			refs.push( { token: match[ 1 ], line: idx + 1 } );
		}
	}
	return refs;
}

test( 'every var(--baton-*) reference across src/, assets/, and includes/ resolves to a declared token', () => {
	assert.ok(
		fs.existsSync( TOKENS_FILE ),
		'assets/tokens.css must exist as the single source of truth for Baton CSS tokens'
	);

	// Collect tokens defined in assets/tokens.css plus any intentional component-scoped declarations.
	const declaredTokens = extractDefinedTokens(
		fs.readFileSync( TOKENS_FILE, 'utf8' )
	);
	assert.ok(
		declaredTokens.size > 0,
		'assets/tokens.css must define semantic --baton-* tokens'
	);

	const allFiles = SCAN_DIRS.flatMap( ( dir ) =>
		walkFiles( path.join( ROOT, dir ) )
	);

	for ( const absPath of allFiles ) {
		if ( path.extname( absPath ) === '.css' && absPath !== TOKENS_FILE ) {
			const scoped = extractDefinedTokens(
				fs.readFileSync( absPath, 'utf8' )
			);
			for ( const token of scoped ) {
				declaredTokens.add( token );
			}
		}
	}

	const dangling = [];
	for ( const absPath of allFiles ) {
		const relPath = path.relative( ROOT, absPath );
		const refs = extractTokenReferences(
			fs.readFileSync( absPath, 'utf8' )
		);
		for ( const { token, line } of refs ) {
			if ( ! declaredTokens.has( token ) ) {
				dangling.push( `${ relPath }:${ line } -> ${ token }` );
			}
		}
	}

	assert.deepEqual(
		dangling,
		[],
		`Found undefined var(--baton-*) reference(s):\n  ${ dangling.join(
			'\n  '
		) }`
	);
} );

test( 'every --baton-* token declared in assets/tokens.css is referenced (zero orphan tokens)', () => {
	const canonicalTokens = extractDefinedTokens(
		fs.readFileSync( TOKENS_FILE, 'utf8' )
	);
	const allFiles = SCAN_DIRS.flatMap( ( dir ) =>
		walkFiles( path.join( ROOT, dir ) )
	);

	const referencedTokens = new Set();
	for ( const absPath of allFiles ) {
		const refs = extractTokenReferences(
			fs.readFileSync( absPath, 'utf8' )
		);
		for ( const { token } of refs ) {
			referencedTokens.add( token );
		}
	}

	const orphans = [ ...canonicalTokens ].filter(
		( token ) => ! referencedTokens.has( token )
	);

	assert.deepEqual(
		orphans,
		[],
		`Found unused orphan token(s) in assets/tokens.css:\n  ${ orphans.join(
			'\n  '
		) }`
	);
} );

test( 'consumer stylesheets contain zero raw hex colors outside assets/tokens.css', () => {
	const violations = [];
	for ( const relPath of CONSUMER_CSS_FILES ) {
		const absPath = path.join( ROOT, relPath );
		const stripped = stripBlockComments(
			fs.readFileSync( absPath, 'utf8' )
		);
		const hexes = stripped.match( /#[0-9a-fA-F]{3,8}\b/g ) || [];
		if ( hexes.length > 0 ) {
			violations.push(
				`${ relPath }: ${ hexes.length } raw hex value(s) (${ [
					...new Set( hexes ),
				].join( ', ' ) })`
			);
		}
	}

	assert.deepEqual(
		violations,
		[],
		`Raw hex colors must live only in assets/tokens.css:\n  ${ violations.join(
			'\n  '
		) }`
	);
} );

test( 'interactive accent tokens anchor to WordPress admin theme variables on :root and body', () => {
	const tokensCss = stripBlockComments(
		fs.readFileSync( TOKENS_FILE, 'utf8' )
	);

	const rootBlock = tokensCss.match( /:root\s*\{([\s\S]*?)\}/ )?.[ 1 ] || '';
	const bodyBlock = tokensCss.match( /\bbody\s*\{([\s\S]*?)\}/ )?.[ 1 ] || '';

	assert.ok( rootBlock.length > 0, 'assets/tokens.css must declare a :root block' );
	assert.ok(
		bodyBlock.length > 0,
		'assets/tokens.css must re-bind WP theme-anchored tokens on body'
	);

	for ( const [ label, block ] of [
		[ ':root', rootBlock ],
		[ 'body', bodyBlock ],
	] ) {
		assert.match(
			block,
			/--baton-accent:\s*var\(--wp-admin-theme-color,\s*#[0-9a-fA-F]{3,6}\)/,
			`${ label } must anchor --baton-accent to --wp-admin-theme-color`
		);
		assert.match(
			block,
			/--baton-accent-hover:\s*var\(--wp-admin-theme-color-darker-10,\s*#[0-9a-fA-F]{3,6}\)/,
			`${ label } must anchor --baton-accent-hover to --wp-admin-theme-color-darker-10`
		);
		assert.match(
			block,
			/--baton-accent-ring:\s*rgba\(var\(--wp-admin-theme-color--rgb,/,
			`${ label } must anchor --baton-accent-ring to --wp-admin-theme-color--rgb`
		);
	}
} );
