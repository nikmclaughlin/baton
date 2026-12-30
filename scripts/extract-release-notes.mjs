#!/usr/bin/env node
/**
 * Extract GitHub Release notes for a given version from WordPress `readme.txt`.
 *
 * Reads the matching `= <version> =` entry from `== Upgrade Notice ==` (optional)
 * and `== Changelog ==` (required), and appends a GitHub compare link when
 * `--prev-tag` is provided.
 *
 * Examples:
 *   node scripts/extract-release-notes.mjs --version 0.10.0-alpha --prev-tag 0.9.0-alpha
 *   node scripts/extract-release-notes.mjs --version 0.10.0-alpha --output /tmp/release-notes.md
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO = 'nikmclaughlin/baton';
const SCRIPT_DIR = path.dirname( fileURLToPath( import.meta.url ) );
const DEFAULT_README_PATH = path.resolve( SCRIPT_DIR, '..', 'readme.txt' );

const SECTION_HEADING_RE = /^==\s*(.+?)\s*==\s*$/;
const VERSION_HEADING_RE = /^=(?!=)\s*(.+?)\s*=\s*$/;

/**
 * Extract the raw body of a top-level `== Section ==` block from `readme.txt`.
 *
 * @param {string} readmeContent Full readme.txt contents.
 * @param {string} sectionName   Section title (case-insensitive), e.g. "Changelog".
 * @return {string|null} Section body without its heading, or null if not found.
 */
export function extractSection( readmeContent, sectionName ) {
	const target = sectionName.trim().toLowerCase();
	const lines = readmeContent.replace( /\r\n?/g, '\n' ).split( '\n' );

	let inSection = false;
	const collected = [];

	for ( const line of lines ) {
		const match = line.match( SECTION_HEADING_RE );
		if ( match ) {
			if ( inSection ) {
				break;
			}
			if ( match[ 1 ].trim().toLowerCase() === target ) {
				inSection = true;
			}
			continue;
		}

		if ( inSection ) {
			collected.push( line );
		}
	}

	return inSection ? collected.join( '\n' ) : null;
}

/**
 * Extract the trimmed body of a `= <version> =` entry inside a readme section.
 *
 * @param {string} sectionContent Raw section body.
 * @param {string} version        Exact version string to match, e.g. "0.10.0-alpha".
 * @return {string|null} Trimmed entry body, or null if the version heading was not found.
 */
export function extractVersionEntry( sectionContent, version ) {
	const target = version.trim();
	const lines = sectionContent.replace( /\r\n?/g, '\n' ).split( '\n' );

	let inVersion = false;
	const collected = [];

	for ( const line of lines ) {
		const match = line.match( VERSION_HEADING_RE );
		if ( match ) {
			if ( inVersion ) {
				break;
			}
			if ( match[ 1 ].trim() === target ) {
				inVersion = true;
			}
			continue;
		}

		if ( inVersion ) {
			collected.push( line );
		}
	}

	if ( ! inVersion ) {
		return null;
	}

	return collected.join( '\n' ).trim();
}

/**
 * Build the GitHub Release markdown body from `readme.txt` contents.
 *
 * @param {Object} options               Extraction options.
 * @param {string} options.readmeContent Full `readme.txt` content.
 * @param {string} options.version       Release version tag (bare semver).
 * @param {string} [options.prevTag='']  Previous git tag for the compare link.
 * @param {string} [options.repo]        GitHub `owner/repo` slug.
 * @return {string} Formatted GitHub Release markdown body (no trailing newline).
 */
export function extractReleaseNotes( {
	readmeContent,
	version,
	prevTag = '',
	repo = DEFAULT_REPO,
} ) {
	const cleanVersion = typeof version === 'string' ? version.trim() : '';
	if ( ! cleanVersion ) {
		throw new Error( 'Missing required --version argument.' );
	}

	const changelogSection = extractSection( readmeContent, 'Changelog' );
	if ( changelogSection === null ) {
		throw new Error(
			'Could not find "== Changelog ==" section in readme.txt.'
		);
	}

	const changelogEntry = extractVersionEntry(
		changelogSection,
		cleanVersion
	);
	if ( changelogEntry === null ) {
		throw new Error(
			`Version "${ cleanVersion }" was not found in "== Changelog ==" in readme.txt.`
		);
	}
	if ( ! changelogEntry ) {
		throw new Error(
			`Changelog entry for version "${ cleanVersion }" in readme.txt is empty.`
		);
	}

	const upgradeSection = extractSection( readmeContent, 'Upgrade Notice' );
	const upgradeEntry =
		upgradeSection !== null
			? extractVersionEntry( upgradeSection, cleanVersion )
			: null;

	const parts = [];

	if ( upgradeEntry ) {
		parts.push( upgradeEntry );
	}

	parts.push( `## What's Changed\n${ changelogEntry }` );

	const cleanPrevTag = typeof prevTag === 'string' ? prevTag.trim() : '';
	if ( cleanPrevTag ) {
		const cleanRepo =
			typeof repo === 'string' && repo.trim()
				? repo.trim()
				: DEFAULT_REPO;
		parts.push(
			`**Full Changelog**: https://github.com/${ cleanRepo }/compare/${ cleanPrevTag }...${ cleanVersion }`
		);
	}

	return parts.join( '\n\n' );
}

/**
 * Parse CLI flags.
 *
 * @param {string[]} argv Command-line arguments (excluding node and script path).
 * @return {Object} Parsed options.
 */
export function parseArgs( argv ) {
	const opts = {
		version: '',
		prevTag: '',
		readme: DEFAULT_README_PATH,
		repo: process.env.GITHUB_REPOSITORY || DEFAULT_REPO,
		output: '',
		help: false,
	};

	const readValue = ( flag, inlineValue, nextIndex ) => {
		if ( inlineValue !== undefined ) {
			return { value: inlineValue, consumedNext: false };
		}
		if ( nextIndex >= argv.length || argv[ nextIndex ].startsWith( '--' ) ) {
			throw new Error( `Missing value for ${ flag }.` );
		}
		return { value: argv[ nextIndex ], consumedNext: true };
	};

	for ( let i = 0; i < argv.length; i++ ) {
		const raw = argv[ i ];

		if ( raw === '-h' || raw === '--help' ) {
			opts.help = true;
			continue;
		}

		const eqIdx = raw.indexOf( '=' );
		const flag = eqIdx >= 0 ? raw.slice( 0, eqIdx ) : raw;
		const inlineValue = eqIdx >= 0 ? raw.slice( eqIdx + 1 ) : undefined;

		if ( flag === '--version' ) {
			const { value, consumedNext } = readValue(
				flag,
				inlineValue,
				i + 1
			);
			opts.version = value;
			if ( consumedNext ) {
				i++;
			}
		} else if ( flag === '--prev-tag' ) {
			const { value, consumedNext } = readValue(
				flag,
				inlineValue,
				i + 1
			);
			opts.prevTag = value;
			if ( consumedNext ) {
				i++;
			}
		} else if ( flag === '--readme' ) {
			const { value, consumedNext } = readValue(
				flag,
				inlineValue,
				i + 1
			);
			opts.readme = path.resolve( value );
			if ( consumedNext ) {
				i++;
			}
		} else if ( flag === '--repo' ) {
			const { value, consumedNext } = readValue(
				flag,
				inlineValue,
				i + 1
			);
			opts.repo = value;
			if ( consumedNext ) {
				i++;
			}
		} else if ( flag === '--output' ) {
			const { value, consumedNext } = readValue(
				flag,
				inlineValue,
				i + 1
			);
			opts.output = path.resolve( value );
			if ( consumedNext ) {
				i++;
			}
		} else {
			throw new Error( `Unknown argument: ${ raw }` );
		}
	}

	return opts;
}

function main() {
	const opts = parseArgs( process.argv.slice( 2 ) );

	if ( opts.help ) {
		process.stdout.write(
			'Usage: node scripts/extract-release-notes.mjs --version <tag> [--prev-tag <prev>] [--readme <path>] [--repo <owner/repo>] [--output <path>]\n'
		);
		return;
	}

	const readmeContent = fs.readFileSync( opts.readme, 'utf8' );
	const notes = extractReleaseNotes( {
		readmeContent,
		version: opts.version,
		prevTag: opts.prevTag,
		repo: opts.repo,
	} );

	if ( opts.output ) {
		fs.mkdirSync( path.dirname( opts.output ), { recursive: true } );
		fs.writeFileSync( opts.output, `${ notes }\n`, 'utf8' );
	} else {
		process.stdout.write( `${ notes }\n` );
	}
}

const isDirectRun = ( () => {
	if ( ! process.argv[ 1 ] ) {
		return false;
	}
	try {
		return (
			fs.realpathSync( process.argv[ 1 ] ) ===
			fs.realpathSync( fileURLToPath( import.meta.url ) )
		);
	} catch {
		return (
			path.resolve( process.argv[ 1 ] ) ===
			path.resolve( fileURLToPath( import.meta.url ) )
		);
	}
} )();

if ( isDirectRun ) {
	try {
		main();
	} catch ( err ) {
		process.stderr.write( `${ err.message || err }\n` );
		process.exit( 1 );
	}
}
