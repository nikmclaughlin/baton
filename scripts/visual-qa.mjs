#!/usr/bin/env node
/**
 * Baton Visual QA Kitchen-Sink runner (`npm run qa:visual`).
 *
 * Reuses Baton's existing `wp-env` + E2E auth/fixture helpers to seed
 * deterministic workflows, capture labeled PNG screenshots of key Studio
 * states into `tests/visual/out/`, run automated DOM/layout/console sanity
 * checks on every state, and emit a self-contained Visual Contact Sheet
 * (`tests/visual/out/index.html`) + `tests/visual/out/manifest.json`.
 *
 * Always writes screenshots and the contact sheet even when a check fails so
 * developers and agents can visually diagnose the issue; exits non-zero if
 * any automated check fails.
 *
 * Examples:
 *   npm run qa:visual
 *   npm run qa:visual -- --only 01-empty-studio-inserter,07-narrow-viewport-1024
 *   WP_BASE_URL=http://localhost:8897 npm run qa:visual
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { SCENARIOS } from '../tests/visual/scenarios.mjs';
import { runVisualSanityChecks } from '../tests/visual/checks.mjs';
import { buildManifest, writeVisualQaReport } from '../tests/visual/report.mjs';

const require = createRequire( import.meta.url );
const { chromium } = require( '@playwright/test' );
const globalSetup = require( '../tests/e2e/global-setup.js' );
const wpHelpers = require( '../tests/e2e/helpers/wp.js' );

function parseArgs( argv ) {
	const opts = {
		baseUrl: process.env.WP_BASE_URL || 'http://localhost:8889',
		outDir: path.resolve( 'tests/visual/out' ),
		only: [],
		keepData: false,
	};

	for ( let i = 0; i < argv.length; i++ ) {
		const arg = argv[ i ];
		if ( arg === '--base-url' && argv[ i + 1 ] ) {
			opts.baseUrl = argv[ ++i ];
		} else if ( arg === '--out-dir' && argv[ i + 1 ] ) {
			opts.outDir = path.resolve( argv[ ++i ] );
		} else if ( arg === '--only' && argv[ i + 1 ] ) {
			opts.only = argv[ ++i ]
				.split( ',' )
				.map( ( s ) => s.trim() )
				.filter( Boolean );
		} else if ( arg === '--keep-data' ) {
			opts.keepData = true;
		} else if ( arg === '--help' || arg === '-h' ) {
			console.log(
				[
					'Usage: npm run qa:visual -- [options]',
					'',
					'Options:',
					'  --only <id1,id2>   Run only matching scenario IDs (or prefix substrings)',
					'  --base-url <url>   WordPress base URL (default: WP_BASE_URL or http://localhost:8889)',
					'  --out-dir <path>   Output directory (default: tests/visual/out)',
					'  --keep-data        Do not reset seeded workflows after the run',
					'  -h, --help         Show this help',
				].join( '\n' )
			);
			process.exit( 0 );
		}
	}

	return opts;
}

/**
 * Ensure cached Playwright admin storageState exists and is valid for the target baseUrl.
 *
 * @param {string} authFile Absolute path to `tests/e2e/.auth/admin.json`.
 * @param {string} baseUrl  Target WordPress base URL.
 */
async function ensureAuthState( authFile, baseUrl ) {
	if ( process.env.WP_BASE_URL !== baseUrl ) {
		process.env.WP_BASE_URL = baseUrl;
	}

	if ( ! fs.existsSync( authFile ) ) {
		await globalSetup();
		return;
	}

	// Quick reachability check so missing wp-env fails with a crisp hint.
	try {
		const res = await fetch( `${ baseUrl }/wp-login.php` );
		if ( ! res.ok ) {
			throw new Error( `HTTP ${ res.status } ${ res.statusText }` );
		}
	} catch ( err ) {
		throw new Error(
			`Cannot reach WordPress at ${ baseUrl } (${ err.message }). Start wp-env first with: npx wp-env start`
		);
	}
}

/**
 * Seed a workflow via REST by navigating to a Baton editor page when `window.BatonEditor`
 * is not yet loaded on the current page.
 *
 * @param {import('@playwright/test').Page} page    Playwright page.
 * @param {Object}                         payload Workflow save payload.
 * @return {Promise<Object>} REST response JSON.
 */
async function seedWorkflow( page, payload ) {
	const hasBatonEditor = await page.evaluate( () =>
		Boolean( window.BatonEditor?.restRoot && window.BatonEditor?.restNonce )
	);
	if ( ! hasBatonEditor ) {
		await wpHelpers.openNewWorkflow( page, 'node' );
	}
	return wpHelpers.saveWorkflowViaRest( page, payload );
}

async function main() {
	const opts = parseArgs( process.argv.slice( 2 ) );
	const authFile = path.resolve( 'tests/e2e/.auth/admin.json' );
	const runStart = Date.now();

	const selectedScenarios = opts.only.length
		? SCENARIOS.filter( ( s ) =>
				opts.only.some(
					( token ) => s.id === token || s.id.startsWith( token )
				)
		  )
		: SCENARIOS;

	if ( ! selectedScenarios.length ) {
		console.error(
			`No scenarios matched --only=${ opts.only.join( ',' ) }. Available: ${ SCENARIOS.map(
				( s ) => s.id
			).join( ', ' ) }`
		);
		process.exit( 1 );
	}

	await ensureAuthState( authFile, opts.baseUrl );

	// Clean previous PNGs in output dir so stale screenshots never linger in contact sheets.
	fs.mkdirSync( opts.outDir, { recursive: true } );
	for ( const entry of fs.readdirSync( opts.outDir ) ) {
		if ( entry.endsWith( '.png' ) ) {
			fs.rmSync( path.join( opts.outDir, entry ), { force: true } );
		}
	}

	// Start from a clean WordPress database just like the E2E suite.
	wpHelpers.resetBatonData();

	const browser = await chromium.launch();
	const stateResults = [];

	try {
		// Verify cached auth state hasn't expired; if redirected to login, refresh once.
		{
			const probeCtx = await browser.newContext( {
				baseURL: opts.baseUrl,
				storageState: authFile,
				viewport: { width: 1440, height: 900 },
			} );
			const probePage = await probeCtx.newPage();
			await probePage.goto( '/wp-admin/tools.php?page=baton', {
				waitUntil: 'domcontentloaded',
			} );
			const needsLogin = probePage.url().includes( 'wp-login.php' );
			await probeCtx.close();
			if ( needsLogin ) {
				await globalSetup();
			}
		}

		console.log(
			`\nBaton Visual QA Kitchen-Sink — capturing ${ selectedScenarios.length } state(s) against ${ opts.baseUrl }\n`
		);

		for ( const scenario of selectedScenarios ) {
			const stateStart = Date.now();
			const viewport = scenario.viewport || { width: 1440, height: 900 };
			const pngName = `${ scenario.id }.png`;
			const pngPath = path.join( opts.outDir, pngName );

			const runtimeCapture = {
				consoleErrors: [],
				pageErrors: [],
				failedRequests: [],
			};

			const context = await browser.newContext( {
				baseURL: opts.baseUrl,
				storageState: authFile,
				viewport,
				deviceScaleFactor: 1,
			} );
			const page = await context.newPage();

			// Reset Baton UI localStorage keys per context so each state is 100% deterministic.
			await page.addInitScript( () => {
				try {
					window.localStorage.removeItem( 'batonEditorView' );
					window.localStorage.removeItem( 'batonInserterOpen' );
					window.localStorage.removeItem( 'batonInspectorOpen' );
				} catch {
					// Ignore storage errors.
				}
			} );

			page.on( 'console', ( msg ) => {
				if ( msg.type() === 'error' ) {
					runtimeCapture.consoleErrors.push( msg.text() );
				}
			} );
			page.on( 'pageerror', ( err ) => {
				runtimeCapture.pageErrors.push(
					err?.message || String( err )
				);
			} );
			page.on( 'response', ( res ) => {
				if ( res.status() >= 400 ) {
					runtimeCapture.failedRequests.push( {
						status: res.status(),
						url: res.url(),
					} );
				}
			} );

			let setupError = null;
			let checks = [];
			let screenshotWritten = false;

			try {
				await scenario.setup( {
					page,
					helpers: wpHelpers,
					seedWorkflow: ( payload ) => seedWorkflow( page, payload ),
				} );

				// Run automated visual & DOM sanity checks before screenshot capture.
				checks = await runVisualSanityChecks(
					page,
					scenario,
					runtimeCapture
				);
			} catch ( err ) {
				setupError = err?.message || String( err );
				// Still attempt checks if the page rendered so failures are maximally informative.
				try {
					checks = await runVisualSanityChecks(
						page,
						scenario,
						runtimeCapture
					);
				} catch {
					// Page may have crashed or closed.
				}
			} finally {
				// Always capture a screenshot for diagnosis, even when setup or checks fail.
				try {
					await page.screenshot( {
						path: pngPath,
						fullPage: false,
					} );
					screenshotWritten = true;
				} catch {
					screenshotWritten = false;
				}
				await context.close();
			}

			const durationMs = Date.now() - stateStart;
			const passed =
				! setupError &&
				checks.length > 0 &&
				checks.every( ( c ) => c.passed );

			stateResults.push( {
				id: scenario.id,
				title: scenario.title,
				category: scenario.category,
				description: scenario.description,
				viewport,
				screenshot: screenshotWritten ? pngName : null,
				durationMs,
				passed,
				error: setupError,
				checks,
			} );

			const icon = passed ? 'PASS' : 'FAIL';
			const passCount = checks.filter( ( c ) => c.passed ).length;
			console.log(
				`  [${ icon }] ${ scenario.id } (${ viewport.width }×${ viewport.height }, ${ durationMs }ms, ${ passCount }/${ checks.length } checks)`
			);
			if ( setupError ) {
				console.error( `         setup error: ${ setupError }` );
			}
			for ( const chk of checks ) {
				if ( ! chk.passed ) {
					console.error(
						`         ✗ ${ chk.name }: ${ chk.message }`
					);
				}
			}
		}
	} finally {
		await browser.close();
		if ( ! opts.keepData ) {
			try {
				wpHelpers.resetBatonData();
			} catch {
				// Do not mask primary errors during cleanup.
			}
		}
	}

	const totalDurationMs = Date.now() - runStart;
	const manifest = buildManifest( {
		generatedAt: new Date().toISOString(),
		baseUrl: opts.baseUrl,
		totalDurationMs,
		states: stateResults,
	} );
	const { manifestPath, htmlPath } = writeVisualQaReport(
		opts.outDir,
		manifest
	);

	console.log(
		`\nVisual QA complete in ${ ( totalDurationMs / 1000 ).toFixed( 2 ) }s — ` +
			`${ manifest.summary.passedStates }/${ manifest.summary.totalStates } states passed ` +
			`(${ manifest.summary.passedChecks }/${ manifest.summary.totalChecks } checks).`
	);
	console.log( `Contact sheet: ${ htmlPath }` );
	console.log( `Manifest:      ${ manifestPath }\n` );

	if ( ! manifest.summary.allPassed ) {
		process.exitCode = 1;
	}
}

main().catch( ( err ) => {
	console.error( err?.stack || err?.message || err );
	process.exit( 1 );
} );
