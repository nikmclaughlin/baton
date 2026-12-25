const fs = require( 'fs' );
const path = require( 'path' );
const { chromium } = require( '@playwright/test' );
const { wpCli } = require( './helpers/wp' );

const BASE_URL = process.env.WP_BASE_URL || 'http://localhost:8889';
const USERNAME = process.env.WP_USERNAME || 'admin';
const PASSWORD = process.env.WP_PASSWORD || 'password';
const AUTH_DIR = path.join( __dirname, '.auth' );
const STORAGE_STATE = path.join( AUTH_DIR, 'admin.json' );

module.exports = async function globalSetup() {
	// Confirm wp-env tests instance is reachable before launching browser.
	try {
		const res = await fetch( `${ BASE_URL }/wp-login.php` );
		if ( ! res.ok ) {
			throw new Error( `HTTP ${ res.status } ${ res.statusText }` );
		}
	} catch ( err ) {
		throw new Error(
			`Cannot reach WordPress at ${ BASE_URL } (${ err.message }). ` +
				`Start the local environment first with: npx wp-env start`
		);
	}

	// Ensure Baton is active (runs DB table install), MCP Adapter starts inactive for default tests,
	// and pretty permalinks are enabled for /wp-json/.
	wpCli( [ 'plugin', 'activate', 'baton' ] );
	wpCli( [ 'plugin', 'deactivate', 'mcp-adapter' ], { allowFailure: true } );
	wpCli( [ 'rewrite', 'structure', '/%postname%/', '--hard' ] );

	fs.mkdirSync( AUTH_DIR, { recursive: true } );

	const browser = await chromium.launch();
	const context = await browser.newContext( {
		viewport: { width: 1440, height: 900 },
	} );
	const page = await context.newPage();

	await page.goto( `${ BASE_URL }/wp-login.php`, {
		waitUntil: 'domcontentloaded',
	} );
	await page.fill( '#user_login', USERNAME );
	await page.fill( '#user_pass', PASSWORD );
	await Promise.all( [
		page.waitForURL( /\/wp-admin\//, { timeout: 30_000 } ),
		page.click( '#wp-submit' ),
	] );

	// Confirm Baton admin screen loads for the authenticated admin.
	await page.goto( `${ BASE_URL }/wp-admin/tools.php?page=baton`, {
		waitUntil: 'domcontentloaded',
	} );
	await page.locator( '.baton-wrap--list' ).waitFor( { state: 'visible' } );

	await context.storageState( { path: STORAGE_STATE } );
	await browser.close();
};
