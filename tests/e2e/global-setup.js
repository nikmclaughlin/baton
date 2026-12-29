const fs = require( 'fs' );
const path = require( 'path' );
const { execFileSync } = require( 'child_process' );
const { chromium } = require( '@playwright/test' );

const BASE_URL = process.env.WP_BASE_URL || 'http://localhost:8889';
const USERNAME = process.env.WP_USERNAME || 'admin';
const PASSWORD = process.env.WP_PASSWORD || 'password';
const AUTH_DIR = path.join( __dirname, '.auth' );
const STORAGE_STATE = path.join( AUTH_DIR, 'admin.json' );
const LOCAL_WP_ENV = path.resolve( __dirname, '../../node_modules/.bin/wp-env' );
const WP_ENV_BIN = fs.existsSync( LOCAL_WP_ENV ) ? LOCAL_WP_ENV : 'npx';
const WP_ENV_PREFIX = WP_ENV_BIN === 'npx' ? [ 'wp-env' ] : [];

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
	// and pretty permalinks are enabled for /wp-json/ — batched in one container invocation.
	execFileSync(
		WP_ENV_BIN,
		[
			...WP_ENV_PREFIX,
			'run',
			'tests-cli',
			'--',
			'sh',
			'-c',
			'wp plugin activate baton && (wp plugin deactivate mcp-adapter || true) && wp rewrite structure "/%postname%/" --hard',
		],
		{ encoding: 'utf8', stdio: [ 'ignore', 'pipe', 'pipe' ] }
	);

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
