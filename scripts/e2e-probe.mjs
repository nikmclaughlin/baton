#!/usr/bin/env node
/**
 * Ad-hoc authenticated browser probe for agents and developers.
 *
 * Reuses Playwright's cached wp-env admin auth state (auto-running
 * tests/e2e/global-setup.js when missing), visits any wp-admin or REST path,
 * captures uncaught page errors, console errors, and HTTP >= 400 responses,
 * optionally saves a screenshot and prints a concise ARIA snapshot as JSON.
 *
 * Examples:
 *   npm run e2e:probe -- --path "/wp-admin/tools.php?page=baton"
 *   npm run e2e:probe -- --path "/wp-admin/tools.php?page=baton&action=new" --screenshot /tmp/studio.png --aria
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire( import.meta.url );
const { chromium } = require( '@playwright/test' );
const globalSetup = require( '../tests/e2e/global-setup.js' );

function parseArgs( argv ) {
	const opts = {
		path: '/wp-admin/tools.php?page=baton',
		baseUrl: process.env.WP_BASE_URL || 'http://localhost:8889',
		screenshot: '',
		waitSelector: '',
		aria: false,
		fullPage: false,
		timeout: 20_000,
	};

	for ( let i = 0; i < argv.length; i++ ) {
		const arg = argv[ i ];
		if ( arg === '--path' && argv[ i + 1 ] ) {
			opts.path = argv[ ++i ];
		} else if ( arg === '--base-url' && argv[ i + 1 ] ) {
			opts.baseUrl = argv[ ++i ];
		} else if ( arg === '--screenshot' && argv[ i + 1 ] ) {
			opts.screenshot = argv[ ++i ];
		} else if ( arg === '--wait-selector' && argv[ i + 1 ] ) {
			opts.waitSelector = argv[ ++i ];
		} else if ( arg === '--timeout' && argv[ i + 1 ] ) {
			opts.timeout = Number( argv[ ++i ] ) || opts.timeout;
		} else if ( arg === '--aria' ) {
			opts.aria = true;
		} else if ( arg === '--full-page' ) {
			opts.fullPage = true;
		} else if ( arg === '--help' || arg === '-h' ) {
			console.log(
				'Usage: node scripts/e2e-probe.mjs [--path <url-path>] [--base-url <url>] [--wait-selector <css>] [--screenshot <file>] [--full-page] [--aria]'
			);
			process.exit( 0 );
		}
	}

	return opts;
}

async function main() {
	const opts = parseArgs( process.argv.slice( 2 ) );
	const authFile = path.resolve( 'tests/e2e/.auth/admin.json' );

	if ( ! fs.existsSync( authFile ) ) {
		await globalSetup();
	}

	const browser = await chromium.launch();
	try {
		const context = await browser.newContext( {
			baseURL: opts.baseUrl,
			storageState: authFile,
			viewport: { width: 1440, height: 900 },
		} );
		const page = await context.newPage();

		const pageErrors = [];
		const consoleErrors = [];
		const failedRequests = [];

		page.on( 'pageerror', ( err ) => {
			pageErrors.push( err.message );
		} );
		page.on( 'console', ( msg ) => {
			if ( msg.type() === 'error' ) {
				consoleErrors.push( msg.text() );
			}
		} );
		page.on( 'response', ( res ) => {
			if ( res.status() >= 400 ) {
				failedRequests.push( {
					status: res.status(),
					url: res.url(),
				} );
			}
		} );

		const response = await page.goto( opts.path, {
			waitUntil: 'networkidle',
			timeout: opts.timeout,
		} );

		if ( opts.waitSelector ) {
			await page.locator( opts.waitSelector ).waitFor( {
				state: 'visible',
				timeout: opts.timeout,
			} );
		}

		const report = {
			url: page.url(),
			title: await page.title(),
			status: response ? response.status() : null,
			pageErrors,
			consoleErrors,
			failedRequests,
		};

		if ( opts.screenshot ) {
			const outPath = path.resolve( opts.screenshot );
			fs.mkdirSync( path.dirname( outPath ), { recursive: true } );
			await page.screenshot( {
				path: outPath,
				fullPage: opts.fullPage,
			} );
			report.screenshot = outPath;
		}

		if ( opts.aria ) {
			report.ariaSnapshot = await page
				.locator( 'body' )
				.ariaSnapshot();
		}

		console.log( JSON.stringify( report, null, 2 ) );

		const hasServerFailure =
			( report.status !== null && report.status >= 500 ) ||
			failedRequests.some( ( r ) => r.status >= 500 );
		if ( pageErrors.length > 0 || hasServerFailure ) {
			process.exitCode = 1;
		}
	} finally {
		await browser.close();
	}
}

main().catch( ( err ) => {
	console.error( err.message || err );
	process.exit( 1 );
} );
