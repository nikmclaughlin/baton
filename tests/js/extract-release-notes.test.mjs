import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	extractReleaseNotes,
	extractSection,
	extractVersionEntry,
} from '../../scripts/extract-release-notes.mjs';

const TEST_DIR = path.dirname( fileURLToPath( import.meta.url ) );
const REPO_ROOT = path.resolve( TEST_DIR, '..', '..' );
const README_PATH = path.join( REPO_ROOT, 'readme.txt' );
const SCRIPT_PATH = path.join(
	REPO_ROOT,
	'scripts',
	'extract-release-notes.mjs'
);
const README_CONTENT = fs.readFileSync( README_PATH, 'utf8' );

test( 'extractReleaseNotes matches the 0.10.0-alpha release body from readme.txt', () => {
	const notes = extractReleaseNotes( {
		readmeContent: README_CONTENT,
		version: '0.10.0-alpha',
		prevTag: '0.9.0-alpha',
	} );

	const expected = [
		'Pre-release alpha. Introduces visual Loop Containers, WordPress Admin Color Scheme support, ability safety annotations, derived workflow schemas, and more actionable runner and MCP errors.',
		[
			"## What's Changed",
			'* Replace per-step loops with visual Loop Containers.',
			"* Align Baton's UI accents with WordPress Admin Color Schemes.",
			'* Display ability safety annotations across the workflow editor.',
			'* Derive input schemas and safety annotations automatically for workflow abilities and MCP tools.',
			'* Make workflow runner and MCP error messages more actionable.',
			'* Polish layout and controls across the canvas, Stack view, and Ability Inserter.',
			'* Fix edge-case bugs with workflow graphs, nested inputs, and third-party schemas.',
		].join( '\n' ),
		'**Full Changelog**: https://github.com/nikmclaughlin/baton/compare/0.9.0-alpha...0.10.0-alpha',
	].join( '\n\n' );

	assert.equal( notes, expected );
} );

test( 'extractReleaseNotes extracts 0.9.0-alpha with and without a previous tag', () => {
	const withPrev = extractReleaseNotes( {
		readmeContent: README_CONTENT,
		version: '0.9.0-alpha',
		prevTag: '0.8.0-alpha',
	} );

	assert.ok(
		withPrev.startsWith(
			'Pre-release alpha. Adds loop-mismatch diagnostics and guided fixes,'
		)
	);
	assert.ok( withPrev.includes( "## What's Changed\n* Add loop-mismatch warnings" ) );
	assert.ok(
		withPrev.includes(
			'* Fix PHP and React editor bugs covering execution, schema path extraction, CLI handling, persistence, and N+1 queries.'
		)
	);
	assert.ok(
		withPrev.endsWith(
			'**Full Changelog**: https://github.com/nikmclaughlin/baton/compare/0.8.0-alpha...0.9.0-alpha'
		)
	);

	const withoutPrev = extractReleaseNotes( {
		readmeContent: README_CONTENT,
		version: '0.9.0-alpha',
	} );

	assert.ok( ! withoutPrev.includes( '**Full Changelog**' ) );
	assert.ok( withoutPrev.includes( "## What's Changed\n" ) );
} );

test( 'extractReleaseNotes omits upgrade notice cleanly when absent for that version', () => {
	const sampleReadme = [
		'=== Baton ===',
		'',
		'== Changelog ==',
		'',
		'= 1.0.0 =',
		'* First stable release.',
		'',
		'== Upgrade Notice ==',
		'',
		'= 0.10.0-alpha =',
		'Old notice.',
	].join( '\n' );

	const notes = extractReleaseNotes( {
		readmeContent: sampleReadme,
		version: '1.0.0',
		prevTag: '0.10.0-alpha',
	} );

	assert.equal(
		notes,
		[
			"## What's Changed\n* First stable release.",
			'**Full Changelog**: https://github.com/nikmclaughlin/baton/compare/0.10.0-alpha...1.0.0',
		].join( '\n\n' )
	);
} );

test( 'extractReleaseNotes throws when version is missing from Changelog or empty', () => {
	assert.throws(
		() =>
			extractReleaseNotes( {
				readmeContent: README_CONTENT,
				version: '9.9.9-nonexistent',
			} ),
		/Version "9\.9\.9-nonexistent" was not found in "== Changelog =="/
	);

	const emptyEntryReadme = '== Changelog ==\n\n= 1.2.3 =\n\n= 1.2.2 =\n* Old.\n';
	assert.throws(
		() =>
			extractReleaseNotes( {
				readmeContent: emptyEntryReadme,
				version: '1.2.3',
			} ),
		/Changelog entry for version "1\.2\.3" in readme\.txt is empty\./
	);

	assert.equal( extractSection( 'No headings here', 'Changelog' ), null );
	assert.equal( extractVersionEntry( '= 1.0.0 =\n* Hi', '1.0.0-alpha' ), null );
} );

test( 'CLI exits 0 on valid version and non-zero when version is missing', () => {
	const stdout = execFileSync(
		process.execPath,
		[
			SCRIPT_PATH,
			'--version',
			'0.10.0-alpha',
			'--prev-tag',
			'0.9.0-alpha',
		],
		{ encoding: 'utf8' }
	);

	assert.ok( stdout.includes( "## What's Changed\n" ) );
	assert.ok(
		stdout.includes(
			'**Full Changelog**: https://github.com/nikmclaughlin/baton/compare/0.9.0-alpha...0.10.0-alpha'
		)
	);

	assert.throws(
		() =>
			execFileSync(
				process.execPath,
				[ SCRIPT_PATH, '--version', '9.9.9-missing' ],
				{ encoding: 'utf8', stdio: 'pipe' }
			),
		( err ) => {
			assert.notEqual( err.status, 0 );
			assert.match(
				err.stderr,
				/Version "9\.9\.9-missing" was not found in "== Changelog =="/
			);
			return true;
		}
	);
} );
