const fs = require( 'fs' );
const path = require( 'path' );
const { execFileSync } = require( 'child_process' );
const { test: base, expect } = require( '@playwright/test' );

const LOCAL_WP_ENV = path.resolve(
	__dirname,
	'../../../node_modules/.bin/wp-env'
);
const WP_ENV_BIN = fs.existsSync( LOCAL_WP_ENV ) ? LOCAL_WP_ENV : 'npx';
const WP_ENV_PREFIX = WP_ENV_BIN === 'npx' ? [ 'wp-env' ] : [];

/**
 * Run a WP-CLI command inside the wp-env tests container.
 *
 * @param {string[]} wpArgs Arguments passed after `wp`.
 * @param {Object}   [opts] Options.
 * @param {boolean}  [opts.allowFailure=false] Return { status, stdout, stderr } instead of throwing.
 * @return {{ status: number, stdout: string, stderr: string }} Command result.
 */
function wpCli( wpArgs, { allowFailure = false } = {} ) {
	try {
		const stdout = execFileSync(
			WP_ENV_BIN,
			[ ...WP_ENV_PREFIX, 'run', 'tests-cli', '--', 'wp', ...wpArgs ],
			{
				encoding: 'utf8',
				stdio: [ 'ignore', 'pipe', 'pipe' ],
			}
		);
		return { status: 0, stdout: stdout.trim(), stderr: '' };
	} catch ( err ) {
		const result = {
			status: typeof err.status === 'number' ? err.status : 1,
			stdout: ( err.stdout || '' ).toString().trim(),
			stderr: ( err.stderr || '' ).toString().trim(),
		};
		if ( allowFailure ) {
			return result;
		}
		throw new Error(
			`wp ${ wpArgs.join( ' ' ) } failed (exit ${ result.status }):\nSTDOUT: ${ result.stdout }\nSTDERR: ${ result.stderr }`
		);
	}
}

/**
 * Strip wp-env banner lines from WP-CLI stdout and parse JSON.
 *
 * @param {string} raw Raw stdout from wpCli.
 * @return {*} Parsed JSON value.
 */
function parseWpCliJson( raw ) {
	const lines = raw.split( /\r?\n/ ).filter( ( l ) => l.trim() !== '' );
	for ( let i = 0; i < lines.length; i++ ) {
		const candidate = lines.slice( i ).join( '\n' ).trim();
		if ( candidate.startsWith( '{' ) || candidate.startsWith( '[' ) ) {
			try {
				return JSON.parse( candidate );
			} catch {
				// Keep scanning in case earlier line started with `[` (e.g. notice).
			}
		}
	}
	throw new Error( `Could not parse JSON from WP-CLI output:\n${ raw }` );
}

/**
 * Delete all baton_workflow posts and clear saved values table so tests start clean.
 */
function resetBatonData() {
	wpCli( [
		'eval',
		'global $wpdb; ' +
			'$ids = get_posts(["post_type"=>"baton_workflow","post_status"=>"any","posts_per_page"=>-1,"fields"=>"ids"]); ' +
			'foreach ($ids as $id) { wp_delete_post($id, true); } ' +
			'$table = $wpdb->prefix . "baton_saved_values"; ' +
			'if ($wpdb->get_var($wpdb->prepare("SHOW TABLES LIKE %s", $table)) === $table) { $wpdb->query("TRUNCATE TABLE {$table}"); }',
	] );
}

/**
 * Reset the telemetry consent option back to unset.
 */
function resetTelemetryConsent() {
	wpCli( [ 'option', 'delete', 'baton_telemetry_consent' ], {
		allowFailure: true,
	} );
}

/**
 * Extended Playwright test fixture that fails on uncaught browser page errors.
 */
const test = base.extend( {
	page: async ( { page }, use ) => {
		const pageErrors = [];
		page.on( 'pageerror', ( err ) => {
			pageErrors.push( err );
		} );

		await use( page );

		expect(
			pageErrors,
			`Unexpected uncaught page errors: ${ pageErrors
				.map( ( e ) => e.message )
				.join( '; ' ) }`
		).toEqual( [] );
	},
} );

/**
 * Navigate to Tools → Baton workflow list screen.
 *
 * @param {import('@playwright/test').Page} page Playwright page.
 */
async function openWorkflowList( page ) {
	await page.goto( '/wp-admin/tools.php?page=baton', {
		waitUntil: 'domcontentloaded',
	} );
	await expect( page.locator( '.baton-wrap--list' ) ).toBeVisible();
}

/**
 * Navigate to the New Workflow Studio screen.
 *
 * @param {import('@playwright/test').Page} page   Playwright page.
 * @param {'node'|'stack'}                 [view] Optional view override.
 */
async function openNewWorkflow( page, view = 'node' ) {
	await page.goto(
		`/wp-admin/tools.php?page=baton&action=new&view=${ view }`,
		{ waitUntil: 'domcontentloaded' }
	);
	await expect( page.locator( '.baton-studio__header' ) ).toBeVisible();
}

/**
 * Navigate to an existing Workflow Studio edit screen.
 *
 * @param {import('@playwright/test').Page} page   Playwright page.
 * @param {number|string}                  id     Workflow post ID.
 * @param {'node'|'stack'}                 [view] Optional view override.
 */
async function openEditWorkflow( page, id, view ) {
	const viewParam = view ? `&view=${ view }` : '';
	await page.goto(
		`/wp-admin/tools.php?page=baton&action=edit&workflow_id=${ id }${ viewParam }`,
		{ waitUntil: 'domcontentloaded' }
	);
	await expect( page.locator( '.baton-studio__header' ) ).toBeVisible();
}

/**
 * Save a workflow via the Baton REST API using the browser's authenticated session.
 * Useful as a fast, reliable seed helper when a test focuses on downstream flows.
 *
 * @param {import('@playwright/test').Page} page    Playwright page (must be on a Baton edit page).
 * @param {Object}                         payload Save payload matching POST /baton/v1/workflows.
 * @return {Promise<Object>} Parsed REST response JSON.
 */
async function saveWorkflowViaRest( page, payload ) {
	const { saveUrl, nonce } = await page.evaluate( () => ( {
		saveUrl: window.BatonEditor?.restRoot,
		nonce: window.BatonEditor?.restNonce,
	} ) );
	if ( ! saveUrl || ! nonce ) {
		throw new Error(
			'window.BatonEditor is not available — navigate to a Baton editor screen first.'
		);
	}
	const res = await page.request.post( saveUrl, {
		headers: {
			'X-WP-Nonce': nonce,
			'Content-Type': 'application/json',
		},
		data: payload,
	} );
	expect( res.ok(), `REST save failed: ${ res.status() }` ).toBeTruthy();
	return res.json();
}

/**
 * Wait for a Snackbar notification containing the expected text.
 *
 * @param {import('@playwright/test').Page} page Playwright page.
 * @param {string|RegExp}                  text Expected message text.
 */
async function expectSnackbar( page, text ) {
	await expect( page.locator( '.baton-snackbar-zone' ) ).toContainText(
		text
	);
}

/**
 * Open the Inspector if it is currently closed.
 *
 * @param {import('@playwright/test').Page} page Playwright page.
 */
async function ensureInspectorOpen( page ) {
	const inspector = page.locator( 'aside.baton-studio-inspector' );
	if ( ! ( await inspector.isVisible() ) ) {
		await page.getByRole( 'button', { name: 'Open Inspector' } ).click();
		await expect( inspector ).toBeVisible();
	}
}

/**
 * Open the Ability Inserter if it is currently closed (Canvas view).
 *
 * @param {import('@playwright/test').Page} page Playwright page.
 */
async function ensureInserterOpen( page ) {
	const inserter = page.locator( 'aside.baton-canvas-palette' );
	if ( ! ( await inserter.isVisible() ) ) {
		await page
			.getByRole( 'button', { name: 'Toggle abilities inserter' } )
			.click();
		await expect( inserter ).toBeVisible();
	}
}

/**
 * Open the Console Drawer if it is currently collapsed.
 *
 * @param {import('@playwright/test').Page} page Playwright page.
 */
async function ensureConsoleOpen( page ) {
	const toggle = page.locator( '.baton-console__toggle' );
	const expanded = await toggle.getAttribute( 'aria-expanded' );
	if ( expanded !== 'true' ) {
		await toggle.click();
	}
	await expect( toggle ).toHaveAttribute( 'aria-expanded', 'true' );
}

/**
 * Wire two canvas nodes by pointer-dragging from source output port to target input port.
 *
 * @param {import('@playwright/test').Page} page         Playwright page.
 * @param {string}                         sourceNodeId Source node ID (e.g. 'input' or step ID).
 * @param {string}                         targetNodeId Target step ID.
 */
async function connectCanvasNodes( page, sourceNodeId, targetNodeId ) {
	const sourcePort = page.locator(
		`[data-port="${ sourceNodeId }:out"]`
	);
	const targetPort = page.locator(
		`[data-port="${ targetNodeId }:in"]`
	);
	await expect( sourcePort ).toBeVisible();
	await expect( targetPort ).toBeVisible();

	const srcBox = await sourcePort.boundingBox();
	const tgtBox = await targetPort.boundingBox();
	if ( ! srcBox || ! tgtBox ) {
		throw new Error(
			`Could not measure ports for ${ sourceNodeId } -> ${ targetNodeId }`
		);
	}

	await page.mouse.move(
		srcBox.x + srcBox.width / 2,
		srcBox.y + srcBox.height / 2
	);
	await page.mouse.down();
	await page.mouse.move(
		tgtBox.x + tgtBox.width / 2,
		tgtBox.y + tgtBox.height / 2,
		{ steps: 12 }
	);
	await page.mouse.up();
}

module.exports = {
	test,
	expect,
	wpCli,
	parseWpCliJson,
	resetBatonData,
	resetTelemetryConsent,
	openWorkflowList,
	openNewWorkflow,
	openEditWorkflow,
	saveWorkflowViaRest,
	expectSnackbar,
	ensureInspectorOpen,
	ensureInserterOpen,
	ensureConsoleOpen,
	connectCanvasNodes,
};
