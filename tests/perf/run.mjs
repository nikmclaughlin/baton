#!/usr/bin/env node
/**
 * Baton User-Journey Performance Evaluation Runner.
 *
 * Measures 6 black-box, user-facing journeys against the live `wp-env` tests
 * instance (http://localhost:8889) under realistic normal and stressed
 * conditions (heavy plugin ecosystem, 128 MB PHP memory limit, 6x CPU "older
 * laptop", Slow 3G network, established run history).
 *
 * Usage:
 *   node tests/perf/run.mjs [--out tests/perf/results/latest.json] [--label pre-10wh]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire( import.meta.url );
const { chromium } = require( '@playwright/test' );

const __dirname = path.dirname( fileURLToPath( import.meta.url ) );
const ROOT = path.resolve( __dirname, '../..' );
const BASE_URL = process.env.WP_BASE_URL || 'http://localhost:8889';
const USERNAME = process.env.WP_USERNAME || 'admin';
const PASSWORD = process.env.WP_PASSWORD || 'password';
const STORAGE_STATE = path.join( ROOT, 'tests/e2e/.auth/admin.json' );

const CONTAINER_PLUGIN_DIR = '/var/www/html/wp-content/plugins/baton';
const CONTAINER_MU_SRC = `${ CONTAINER_PLUGIN_DIR }/tests/perf/mu-plugins/baton-perf-fixtures.php`;
const CONTAINER_MU_DST = '/var/www/html/wp-content/mu-plugins/baton-perf-fixtures.php';
const CONTAINER_PHP_PROBE = `${ CONTAINER_PLUGIN_DIR }/tests/perf/php-journeys.php`;

function parseArgs( argv ) {
	const args = {
		out: path.join( __dirname, 'results/latest.json' ),
		label: '',
	};
	for ( let i = 2; i < argv.length; i++ ) {
		if ( argv[ i ] === '--out' && argv[ i + 1 ] ) {
			args.out = path.resolve( process.cwd(), argv[ ++i ] );
		} else if ( argv[ i ] === '--label' && argv[ i + 1 ] ) {
			args.label = argv[ ++i ];
		}
	}
	return args;
}

function median( values ) {
	const nums = values
		.filter( ( v ) => typeof v === 'number' && Number.isFinite( v ) )
		.sort( ( a, b ) => a - b );
	if ( ! nums.length ) {
		return null;
	}
	const mid = Math.floor( nums.length / 2 );
	const val =
		nums.length % 2 === 0
			? ( nums[ mid - 1 ] + nums[ mid ] ) / 2
			: nums[ mid ];
	return Math.round( val * 100 ) / 100;
}

function runContainerCmd(
	cmdArgs,
	{ allowFailure = false, timeout = 120_000, container = 'tests-cli' } = {}
) {
	try {
		const stdout = execFileSync(
			'npx',
			[ 'wp-env', 'run', container, '--', ...cmdArgs ],
			{
				cwd: ROOT,
				encoding: 'utf8',
				stdio: [ 'ignore', 'pipe', 'pipe' ],
				timeout,
				maxBuffer: 32 * 1024 * 1024,
			}
		);
		return { status: 0, stdout: stdout || '', stderr: '' };
	} catch ( err ) {
		const result = {
			status: typeof err.status === 'number' ? err.status : 1,
			stdout: ( err.stdout || '' ).toString(),
			stderr: ( err.stderr || '' ).toString(),
		};
		if ( allowFailure ) {
			return result;
		}
		throw new Error(
			`Command failed (${ cmdArgs.join( ' ' ) }, exit ${ result.status }):\n${ result.stdout }\n${ result.stderr }`
		);
	}
}

function wpCli( wpArgs, opts = {} ) {
	return runContainerCmd( [ 'wp', ...wpArgs ], opts );
}

function runPhpProbe( action, extraArgs = [], { memoryLimit = '128M' } = {} ) {
	const res = runContainerCmd(
		[
			'php',
			'-d',
			`memory_limit=${ memoryLimit }`,
			CONTAINER_PHP_PROBE,
			action,
			...extraArgs.map( String ),
		],
		{ allowFailure: true }
	);

	const combined = `${ res.stdout }\n${ res.stderr }`;
	const oom = /Allowed memory size of \d+ bytes exhausted/i.test( combined );
	const match = res.stdout.match(
		/__BATON_PERF_JSON__([\s\S]*?)__END_BATON_PERF_JSON__/
	);

	if ( match ) {
		return {
			ok: res.status === 0 && ! oom,
			survived_128m: ! oom && res.status === 0,
			oom,
			status: res.status,
			data: JSON.parse( match[ 1 ] ),
		};
	}

	return {
		ok: false,
		survived_128m: false,
		oom,
		status: res.status,
		error: oom
			? 'PHP Fatal error: Allowed memory size exhausted (128M)'
			: combined.trim().slice( -400 ),
		data: null,
	};
}

function getGitMeta() {
	const run = ( args ) => {
		try {
			return execFileSync( 'git', args, {
				cwd: ROOT,
				encoding: 'utf8',
				stdio: [ 'ignore', 'pipe', 'ignore' ],
			} ).trim();
		} catch {
			return '';
		}
	};
	return {
		commit: run( [ 'rev-parse', '--short', 'HEAD' ] ),
		full_commit: run( [ 'rev-parse', 'HEAD' ] ),
		branch: run( [ 'rev-parse', '--abbrev-ref', 'HEAD' ] ),
		dirty: run( [ 'status', '--porcelain' ] ).length > 0,
	};
}

function measureAssets() {
	const files = [
		'build/index.js',
		'build/style-index.css',
		'assets/baton-palette.js',
		'assets/baton-editor.css',
		'assets/admin.css',
	];
	const out = {};
	for ( const rel of files ) {
		const abs = path.join( ROOT, rel );
		if ( ! fs.existsSync( abs ) ) {
			continue;
		}
		const buf = fs.readFileSync( abs );
		const gz = zlib.gzipSync( buf, { level: 6 } );
		out[ rel ] = {
			raw_kb: Math.round( ( buf.length / 1024 ) * 100 ) / 100,
			gzip_kb: Math.round( ( gz.length / 1024 ) * 100 ) / 100,
		};
	}
	return out;
}

function installPerfFixtures() {
	// Run mu-plugins file ops in `tests-wordpress` (root) because Docker
	// creates `/var/www/html/wp-content/mu-plugins` owned by root on Linux when
	// bind-mounting individual files from `.wp-env.json`, whereas `tests-cli`
	// runs as the non-root host user.
	runContainerCmd(
		[ 'mkdir', '-p', '/var/www/html/wp-content/mu-plugins' ],
		{ container: 'tests-wordpress' }
	);
	runContainerCmd( [ 'cp', CONTAINER_MU_SRC, CONTAINER_MU_DST ], {
		container: 'tests-wordpress',
	} );
	runContainerCmd( [ 'chmod', '644', CONTAINER_MU_DST ], {
		container: 'tests-wordpress',
	} );
	wpCli( [ 'plugin', 'activate', 'baton' ] );
	const ipsumRes = wpCli( [ 'theme', 'activate', 'ipsum' ], {
		allowFailure: true,
	} );
	if ( ipsumRes.status !== 0 ) {
		wpCli( [ 'theme', 'activate', 'twentytwentyfive' ], {
			allowFailure: true,
		} );
	}
	wpCli( [ 'option', 'delete', 'baton_perf_synthetic_abilities' ], {
		allowFailure: true,
	} );
}

function cleanupPerfFixtures() {
	wpCli(
		[
			'eval',
			'global $wpdb; ' +
				'delete_option("baton_perf_synthetic_abilities"); ' +
				'$ids = $wpdb->get_col("SELECT ID FROM {$wpdb->posts} WHERE post_type = \'baton_workflow\' AND post_title LIKE \'[PERF]%\'"); ' +
				'foreach ($ids as $id) { wp_delete_post((int)$id, true); } ' +
				'$table = $wpdb->prefix . "baton_saved_values"; ' +
				'if ($wpdb->get_var($wpdb->prepare("SHOW TABLES LIKE %s", $table)) === $table) { ' +
				'  $wpdb->query("DELETE FROM {$table} WHERE run_id LIKE \'perf-run-%\'"); ' +
				'}',
		],
		{ allowFailure: true }
	);
	runContainerCmd( [ 'rm', '-f', CONTAINER_MU_DST ], {
		allowFailure: true,
		container: 'tests-wordpress',
	} );
	wpCli( [ 'plugin', 'activate', 'baton' ], { allowFailure: true } );
}

async function ensureAdminStorageState( browser ) {
	fs.mkdirSync( path.dirname( STORAGE_STATE ), { recursive: true } );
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
		page.waitForURL( /\/wp-admin\//, {
			waitUntil: 'domcontentloaded',
			timeout: 30_000,
		} ),
		page.click( '#wp-submit' ),
	] );
	await context.storageState( { path: STORAGE_STATE } );
	await context.close();
}

async function createAuthContext( browser ) {
	return browser.newContext( {
		baseURL: BASE_URL,
		storageState: STORAGE_STATE,
		viewport: { width: 1440, height: 900 },
	} );
}

function logStep( msg ) {
	process.stderr.write( `[perf] ${ msg }\n` );
}

/* -------------------------------------------------------------------------- */
/* Journey 1: Public Site Visitor                                             */
/* -------------------------------------------------------------------------- */
async function measurePublicVisitor() {
	logStep( 'Journey 1: Public site visitor (front-end impact)...' );

	// 1a. Live HTTP GET / (1 warm-up + 5 measured runs).
	await fetch( `${ BASE_URL }/`, {
		headers: { 'Accept-Encoding': 'gzip' },
	} );

	const ttfbs = [];
	const totals = [];
	let htmlRawKb = null;
	let htmlGzipKb = null;

	for ( let i = 0; i < 5; i++ ) {
		const t0 = performance.now();
		const res = await fetch( `${ BASE_URL }/` );
		const ttfb = performance.now() - t0;
		const body = Buffer.from( await res.arrayBuffer() );
		const total = performance.now() - t0;
		ttfbs.push( ttfb );
		totals.push( total );
		if ( i === 0 ) {
			htmlRawKb = Math.round( ( body.length / 1024 ) * 100 ) / 100;
			htmlGzipKb =
				Math.round( ( zlib.gzipSync( body, { level: 6 } ).length / 1024 ) * 100 ) /
				100;
		}
	}

	// 1b. PHP boot comparison: Baton active vs inactive (3 runs each, median).
	const activeRuns = [];
	for ( let i = 0; i < 3; i++ ) {
		const r = runPhpProbe( 'frontend-boot', [ 'active' ] );
		if ( r.ok && r.data ) {
			activeRuns.push( r.data );
		}
	}

	const inactiveRuns = [];
	try {
		wpCli( [ 'plugin', 'deactivate', 'baton' ] );
		for ( let i = 0; i < 3; i++ ) {
			const r = runPhpProbe( 'frontend-boot', [ 'inactive' ] );
			if ( r.ok && r.data ) {
				inactiveRuns.push( r.data );
			}
		}
	} finally {
		wpCli( [ 'plugin', 'activate', 'baton' ] );
	}

	const activeBootMs = median( activeRuns.map( ( r ) => r.boot_ms ) );
	const inactiveBootMs = median( inactiveRuns.map( ( r ) => r.boot_ms ) );
	const activeAllocMb = median( activeRuns.map( ( r ) => r.alloc_memory_mb ) );
	const inactiveAllocMb = median( inactiveRuns.map( ( r ) => r.alloc_memory_mb ) );
	const activeQueries = median( activeRuns.map( ( r ) => r.sql_queries ) );
	const inactiveQueries = median( inactiveRuns.map( ( r ) => r.sql_queries ) );
	const activeFiles = median( activeRuns.map( ( r ) => r.included_files ) );
	const inactiveFiles = median( inactiveRuns.map( ( r ) => r.included_files ) );

	return {
		http_ttfb_ms: median( ttfbs ),
		http_total_ms: median( totals ),
		html_raw_kb: htmlRawKb,
		html_gzip_kb: htmlGzipKb,
		php_boot_ms: activeBootMs,
		php_boot_delta_ms:
			activeBootMs !== null && inactiveBootMs !== null
				? Math.round( ( activeBootMs - inactiveBootMs ) * 100 ) / 100
				: null,
		php_alloc_mb: activeAllocMb,
		php_alloc_delta_mb:
			activeAllocMb !== null && inactiveAllocMb !== null
				? Math.round( ( activeAllocMb - inactiveAllocMb ) * 100 ) / 100
				: null,
		sql_queries: activeQueries,
		sql_queries_delta:
			activeQueries !== null && inactiveQueries !== null
				? Math.round( activeQueries - inactiveQueries )
				: null,
		included_files: activeFiles,
		included_files_delta:
			activeFiles !== null && inactiveFiles !== null
				? Math.round( activeFiles - inactiveFiles )
				: null,
		baton_files_loaded: median( activeRuns.map( ( r ) => r.baton_files ) ),
	};
}

/* -------------------------------------------------------------------------- */
/* Journey 2: Everyday wp-admin Navigation & Command Palette                  */
/* -------------------------------------------------------------------------- */
async function measureAdminAndPalette( browser ) {
	logStep( 'Journey 2: Everyday wp-admin navigation & Command Palette...' );

	// Seed 50 published workflows to mirror an active site.
	wpCli( [
		'eval',
		'for ($i = 1; $i <= 50; $i++) { ' +
			'$id = wp_insert_post(["post_type" => "baton_workflow", "post_status" => "publish", "post_title" => sprintf("[PERF] Palette Workflow %02d", $i)]); ' +
			'Baton_Workflow_CPT::save_definition((int)$id, ["initial_input" => [], "steps" => [["id" => "s-1", "ability" => "baton-test/uppercase", "input" => ["text" => "hi"], "use_previous_output" => false, "input_mappings" => []]], "edges" => [["source" => "input", "target" => "s-1"]]]); ' +
			'}',
	] );

	const context = await createAuthContext( browser );
	const page = await context.newPage();
	const pageErrors = [];
	page.on( 'pageerror', ( e ) => pageErrors.push( e.message ) );

	let idleBatonRequests = 0;
	let idleBatonBytes = 0;
	let trackingIdle = true;

	page.on( 'response', async ( res ) => {
		if ( ! trackingIdle ) {
			return;
		}
		const url = res.url();
		if (
			url.includes( '/baton/v1/' ) ||
			url.includes( 'baton%2Fv1' ) ||
			url.includes( 'rest_route=/baton/v1' )
		) {
			idleBatonRequests += 1;
			try {
				const buf = await res.body();
				idleBatonBytes += buf.length;
			} catch {
				// Ignore aborted/empty responses.
			}
		}
	} );

	const idleScreens = [
		'/wp-admin/index.php',
		'/wp-admin/edit.php',
		'/wp-admin/options-general.php',
		'/wp-admin/users.php',
	];

	for ( const screen of idleScreens ) {
		await page.goto( screen, { waitUntil: 'load' } );
		await page.waitForTimeout( 600 );
	}

	trackingIdle = false;

	// Now open Command Palette and measure time until Baton workflow command appears.
	const measurePaletteOpen = async () => {
		const t0 = performance.now();
		await page.keyboard.press( 'ControlOrMeta+k' );
		const paletteInput = page
			.locator(
				'.commands-command-menu__container input[type="text"], [role="combobox"]'
			)
			.first();
		await paletteInput.waitFor( { state: 'visible', timeout: 10_000 } );
		await paletteInput.fill( 'Palette Workflow 01' );
		const option = page
			.locator( '.commands-command-menu__container [role="option"]' )
			.filter( { hasText: 'Run workflow: [PERF] Palette Workflow 01' } )
			.first();
		await option.waitFor( { state: 'visible', timeout: 15_000 } );
		const elapsed = Math.round( ( performance.now() - t0 ) * 100 ) / 100;
		await page.keyboard.press( 'Escape' );
		return elapsed;
	};

	const firstPaletteOpenMs = await measurePaletteOpen();

	// Navigate to a second admin screen and open palette again (measures repeat UX).
	await page.goto( '/wp-admin/index.php', { waitUntil: 'load' } );
	await page.waitForTimeout( 400 );
	const secondPaletteOpenMs = await measurePaletteOpen();

	await context.close();

	// Clean up palette workflows so subsequent journeys start clean.
	wpCli( [
		'eval',
		'global $wpdb; ' +
			'$ids = $wpdb->get_col("SELECT ID FROM {$wpdb->posts} WHERE post_type = \'baton_workflow\' AND post_title LIKE \'[PERF] Palette Workflow%\'"); ' +
			'foreach ($ids as $id) { wp_delete_post((int)$id, true); }',
	] );

	return {
		idle_screens_visited: idleScreens.length,
		seeded_workflows: 50,
		idle_baton_requests: idleBatonRequests,
		idle_baton_transfer_bytes: idleBatonBytes,
		first_palette_open_ms: firstPaletteOpenMs,
		second_palette_open_ms: secondPaletteOpenMs,
		page_errors: pageErrors.length,
	};
}

/* -------------------------------------------------------------------------- */
/* Journey 3: Opening the Workflow Editor (Typical + Heavy Ecosystem)         */
/* -------------------------------------------------------------------------- */
async function measureEditorOpen( browser ) {
	logStep( 'Journey 3: Opening the Workflow Editor (typical + 250-ability ecosystem)...' );

	// Seed a realistic 10-step workflow.
	const wfIdRes = wpCli( [
		'eval',
		'$steps = []; $edges = []; $prev = "input"; ' +
			'for ($i = 0; $i < 10; $i++) { ' +
			'  $sid = "s-open-" . $i; ' +
			'  $steps[] = ["id" => $sid, "ability" => ($i % 2 === 0 ? "perf-eco/rich-entity" : "baton-test/rich-form"), "input" => ["title" => "Step " . $i, "priority" => 3], "use_previous_output" => false, "input_mappings" => []]; ' +
			'  $edges[] = ["source" => $prev, "target" => $sid]; ' +
			'  $prev = $sid; ' +
			'} ' +
			'$id = wp_insert_post(["post_type" => "baton_workflow", "post_status" => "publish", "post_title" => "[PERF] Editor Open 10-Step"]); ' +
			'Baton_Workflow_CPT::save_definition((int)$id, ["initial_input" => [], "steps" => $steps, "edges" => $edges]); ' +
			'echo (int)$id;',
	] );
	const workflowId = parseInt( wfIdRes.stdout.trim().split( /\s+/ ).pop(), 10 );

	const measureBrowserOpen = async () => {
		const context = await createAuthContext( browser );
		const page = await context.newPage();
		const pageErrors = [];
		page.on( 'pageerror', ( e ) => pageErrors.push( e.message ) );

		let httpStatus = 0;
		let htmlGzipKb = null;
		page.on( 'response', async ( res ) => {
			if (
				res.url().includes( `workflow_id=${ workflowId }` ) &&
				res.request().resourceType() === 'document'
			) {
				httpStatus = res.status();
				try {
					const buf = await res.body();
					htmlGzipKb =
						Math.round(
							( zlib.gzipSync( buf, { level: 6 } ).length / 1024 ) * 100
						) / 100;
				} catch {
					// Ignore.
				}
			}
		} );

		const t0 = performance.now();
		await page.goto(
			`/wp-admin/tools.php?page=baton&action=edit&workflow_id=${ workflowId }&view=node`,
			{ waitUntil: 'domcontentloaded', timeout: 45_000 }
		);

		let interactiveMs = null;
		if ( httpStatus === 200 ) {
			await page
				.locator( '.baton-studio__header' )
				.waitFor( { state: 'visible', timeout: 30_000 } );
			await page
				.locator( '[data-node-id="s-open-0"]' )
				.waitFor( { state: 'visible', timeout: 30_000 } );
			interactiveMs = Math.round( ( performance.now() - t0 ) * 100 ) / 100;
		}

		const navTiming = await page.evaluate( () => {
			const nav = performance.getEntriesByType( 'navigation' )[ 0 ];
			return nav
				? {
						ttfb_ms: Math.round( nav.responseStart * 100 ) / 100,
						dcl_ms: Math.round( nav.domContentLoadedEventEnd * 100 ) / 100,
				  }
				: null;
		} );

		await context.close();
		return {
			http_status: httpStatus,
			ttfb_ms: navTiming?.ttfb_ms ?? null,
			time_to_interactive_ms: interactiveMs,
			browser_html_gzip_kb: htmlGzipKb,
			page_errors: pageErrors.length,
		};
	};

	// 3a. Typical site.
	wpCli( [ 'option', 'delete', 'baton_perf_synthetic_abilities' ], {
		allowFailure: true,
	} );
	const typicalPhp = runPhpProbe( 'editor-render', [ workflowId ], {
		memoryLimit: '128M',
	} );
	const typicalBrowser = await measureBrowserOpen();

	// 3b. Heavy ecosystem site (250 realistic plugin abilities, 128M PHP cap).
	let heavyPhp;
	let heavyBrowser;
	try {
		wpCli( [ 'option', 'update', 'baton_perf_synthetic_abilities', '250' ] );
		heavyPhp = runPhpProbe( 'editor-render', [ workflowId ], {
			memoryLimit: '128M',
		} );
		heavyBrowser = await measureBrowserOpen();
	} finally {
		wpCli( [ 'option', 'delete', 'baton_perf_synthetic_abilities' ], {
			allowFailure: true,
		} );
	}

	return {
		typical_site: {
			survived_128m: typicalPhp.survived_128m,
			ability_count: typicalPhp.data?.ability_count ?? null,
			server_render_ms: typicalPhp.data?.render_ms ?? null,
			server_peak_memory_mb: typicalPhp.data?.peak_memory_mb ?? null,
			html_raw_kb: typicalPhp.data?.html_raw_kb ?? null,
			html_gzip_kb: typicalPhp.data?.html_gzip_kb ?? null,
			sql_queries: typicalPhp.data?.sql_queries ?? null,
			...typicalBrowser,
		},
		heavy_ecosystem_250_abilities: {
			survived_128m: heavyPhp.survived_128m,
			oom: heavyPhp.oom,
			ability_count: heavyPhp.data?.ability_count ?? 250,
			server_render_ms: heavyPhp.data?.render_ms ?? null,
			server_peak_memory_mb: heavyPhp.data?.peak_memory_mb ?? null,
			html_raw_kb: heavyPhp.data?.html_raw_kb ?? null,
			html_gzip_kb: heavyPhp.data?.html_gzip_kb ?? null,
			sql_queries: heavyPhp.data?.sql_queries ?? null,
			...heavyBrowser,
		},
	};
}

/* -------------------------------------------------------------------------- */
/* Journey 4: Authoring in the Studio (80-Step Workflow, 1x & 6x CPU)         */
/* -------------------------------------------------------------------------- */
async function measureStudioAuthoring( browser ) {
	logStep( 'Journey 4: Authoring in the Studio (80-step workflow, 1x & 6x CPU)...' );

	const STEP_COUNT = 80;
	const wfIdRes = wpCli( [
		'eval',
		`$n = ${ STEP_COUNT }; $steps = []; $edges = []; $layout = ["input" => ["x" => 40, "y" => 80]]; $prev = "input"; ` +
			'for ($i = 0; $i < $n; $i++) { ' +
			'  $sid = "s-auth-" . $i; ' +
			'  $ability = ($i % 2 === 0) ? "perf-eco/rich-entity" : "baton-test/rich-form"; ' +
			'  $input = ($i % 2 === 0) ? ["title" => "Entity " . $i] : ["title" => "Task " . $i, "priority" => 5, "channel" => "email"]; ' +
			'  $steps[] = ["id" => $sid, "ability" => $ability, "input" => $input, "use_previous_output" => false, "input_mappings" => []]; ' +
			'  $edges[] = ["source" => $prev, "target" => $sid]; ' +
			'  $col = $i % 10; $row = intdiv($i, 10); ' +
			'  $layout[$sid] = ["x" => 320 + ($col * 240), "y" => 80 + ($row * 140)]; ' +
			'  $prev = $sid; ' +
			'} ' +
			'$id = wp_insert_post(["post_type" => "baton_workflow", "post_status" => "publish", "post_title" => "[PERF] Studio 80-Step"]); ' +
			'Baton_Workflow_CPT::save_definition((int)$id, ["initial_input" => [], "steps" => $steps, "edges" => $edges]); ' +
			'Baton_Workflow_CPT::save_layout((int)$id, $layout); ' +
			'echo (int)$id;',
	] );
	const workflowId = parseInt( wfIdRes.stdout.trim().split( /\s+/ ).pop(), 10 );

	const runProfile = async ( cpuRate ) => {
		const context = await createAuthContext( browser );
		const page = await context.newPage();
		const pageErrors = [];
		page.on( 'pageerror', ( e ) => pageErrors.push( e.message ) );

		const cdp = await context.newCDPSession( page );
		await cdp.send( 'Performance.enable' );
		if ( cpuRate > 1 ) {
			await cdp.send( 'Emulation.setCPUThrottlingRate', {
				rate: cpuRate,
			} );
		}

		const getScriptMs = async () => {
			const { metrics } = await cdp.send( 'Performance.getMetrics' );
			const m = metrics.find( ( x ) => x.name === 'ScriptDuration' );
			return m ? m.value * 1000 : 0;
		};

		await page.goto(
			`/wp-admin/tools.php?page=baton&action=edit&workflow_id=${ workflowId }&view=node`,
			{ waitUntil: 'domcontentloaded', timeout: 60_000 }
		);
		await page
			.locator( '[data-node-id="s-auth-1"]' )
			.waitFor( { state: 'visible', timeout: 45_000 } );

		// Wait a beat for initial layout paint to settle.
		await page.waitForTimeout( 300 );

		// 4.1 Canvas Zoom (4 clicks).
		const zoomGroup = page.getByRole( 'group', { name: 'Canvas zoom' } );
		const zoomIn = zoomGroup.getByRole( 'button', { name: 'Zoom in' } );
		const zoomOut = zoomGroup.getByRole( 'button', { name: 'Zoom out' } );
		const jsBeforeZoom = await getScriptMs();
		const tZoom = performance.now();
		await zoomIn.click();
		await zoomIn.click();
		await zoomOut.click();
		await zoomOut.click();
		await page.evaluate(
			() => new Promise( ( r ) => requestAnimationFrame( () => requestAnimationFrame( r ) ) )
		);
		const zoomWallMs = Math.round( ( performance.now() - tZoom ) * 100 ) / 100;
		const zoomScriptMs =
			Math.round( ( ( await getScriptMs() ) - jsBeforeZoom ) * 100 ) / 100;

		// 4.2 Canvas Pan (pointer drag out and back on empty canvas surface).
		const canvasEl = page.locator( '.baton-freeform__surface' ).first();
		const canvasBox = await canvasEl.boundingBox();
		const jsBeforePan = await getScriptMs();
		const tPan = performance.now();
		if ( canvasBox ) {
			const startX = canvasBox.x + canvasBox.width - 60;
			const startY = canvasBox.y + canvasBox.height - 60;
			await page.mouse.move( startX, startY );
			await page.mouse.down();
			await page.mouse.move( startX - 180, startY - 90, { steps: 10 } );
			await page.mouse.move( startX, startY, { steps: 10 } );
			await page.mouse.up();
		}
		await page.evaluate(
			() => new Promise( ( r ) => requestAnimationFrame( () => requestAnimationFrame( r ) ) )
		);
		const panWallMs = Math.round( ( performance.now() - tPan ) * 100 ) / 100;
		const panScriptMs =
			Math.round( ( ( await getScriptMs() ) - jsBeforePan ) * 100 ) / 100;

		// Fit all nodes cleanly into the viewport before node drag and selection.
		const fitBtn = page.getByRole( 'button', { name: 'Fit', exact: true } );
		if ( await fitBtn.isVisible() ) {
			await fitBtn.click();
			await page.waitForTimeout( 150 );
		}

		// 4.3 Node Drag (drag s-auth-0 by 140px and back so nearby nodes stay in view).
		const nodeEl = page.locator( '[data-node-id="s-auth-0"]' ).first();
		const nodeBox = await nodeEl.boundingBox();
		const jsBeforeDrag = await getScriptMs();
		const tDrag = performance.now();
		if ( nodeBox ) {
			const nx = nodeBox.x + nodeBox.width / 2;
			const ny = nodeBox.y + nodeBox.height / 2;
			await page.mouse.move( nx, ny );
			await page.mouse.down();
			await page.mouse.move( nx + 140, ny + 40, { steps: 10 } );
			await page.mouse.move( nx + 40, ny + 10, { steps: 6 } );
			await page.mouse.up();
		}
		await page.evaluate(
			() => new Promise( ( r ) => requestAnimationFrame( () => requestAnimationFrame( r ) ) )
		);
		const dragWallMs = Math.round( ( performance.now() - tDrag ) * 100 ) / 100;
		const dragScriptMs =
			Math.round( ( ( await getScriptMs() ) - jsBeforeDrag ) * 100 ) / 100;

		// 4.4 Typing into SchemaInputForm (select s-auth-1 which uses baton-test/rich-form).
		if ( await fitBtn.isVisible() ) {
			await fitBtn.click();
			await page.waitForTimeout( 150 );
		}
		await page.locator( '[data-node-id="s-auth-1"]' ).first().click();
		const inspector = page.locator( 'aside.baton-studio-inspector' );
		if ( ! ( await inspector.isVisible() ) ) {
			await page.getByRole( 'button', { name: 'Open Inspector' } ).click();
			await inspector.waitFor( { state: 'visible', timeout: 15_000 } );
		}
		const titleInput = inspector
			.locator( '.baton-schema-field' )
			.filter( { hasText: 'title' } )
			.locator( 'input[type="text"], textarea' )
			.first();
		await titleInput.waitFor( { state: 'visible', timeout: 15_000 } );
		await titleInput.click();
		const sampleText = 'perfedit';
		const tType = performance.now();
		await page.keyboard.type( sampleText );
		await page.evaluate(
			() => new Promise( ( r ) => requestAnimationFrame( () => requestAnimationFrame( r ) ) )
		);
		const typingAvgMs =
			Math.round(
				( ( performance.now() - tType ) / sampleText.length ) * 100
			) / 100;

		// 4.5 Field Picker search (upstream step s-auth-0 has 35+ nested output paths).
		const pickerTrigger = inspector
			.locator( '.baton-schema-field' )
			.filter( { hasText: 'title' } )
			.locator( 'button.baton-token-picker__trigger' )
			.first();
		let pickerSearchMs = null;
		let pickerDomNodes = null;
		if ( await pickerTrigger.isVisible() ) {
			await pickerTrigger.click();
			const popover = page.locator( '.baton-token-picker__popover' );
			await popover.waitFor( { state: 'visible', timeout: 15_000 } );
			const searchInput = popover.locator( '.baton-token-picker__search' );
			const tPicker = performance.now();
			if ( await searchInput.isVisible() ) {
				await searchInput.fill( 'i' );
			}
			await page.evaluate(
				() =>
					new Promise( ( r ) =>
						requestAnimationFrame( () => requestAnimationFrame( r ) )
					)
			);
			pickerSearchMs =
				Math.round( ( performance.now() - tPicker ) * 100 ) / 100;
			pickerDomNodes = await popover.evaluate(
				( el ) => el.querySelectorAll( '*' ).length
			);
			await page.keyboard.press( 'Escape' );
		}

		// 4.6 Save workflow (normal network at 1x CPU; skip duplicate save on 6x CPU).
		let saveNormalMs = null;
		let saveSlow3gMs = null;
		if ( cpuRate === 1 ) {
			const saveBtn = page.getByRole( 'button', {
				name: 'Save',
				exact: true,
			} );
			const tSave = performance.now();
			await saveBtn.click();
			await page
				.locator( '.baton-snackbar-zone' )
				.filter( { hasText: /Workflow saved/i } )
				.waitFor( { state: 'visible', timeout: 30_000 } );
			saveNormalMs = Math.round( ( performance.now() - tSave ) * 100 ) / 100;

			// Now test Save under Slow 3G (400ms RTT, 50 KB/s).
			await titleInput.click();
			await page.keyboard.type( '2' );
			await cdp.send( 'Network.enable' );
			await cdp.send( 'Network.emulateNetworkConditions', {
				offline: false,
				latency: 400,
				downloadThroughput: 50 * 1024,
				uploadThroughput: 50 * 1024,
			} );
			const tSave3g = performance.now();
			await saveBtn.click();
			await page
				.locator( '.baton-snackbar-zone' )
				.filter( { hasText: /Workflow saved/i } )
				.waitFor( { state: 'visible', timeout: 45_000 } );
			saveSlow3gMs =
				Math.round( ( performance.now() - tSave3g ) * 100 ) / 100;
			await cdp.send( 'Network.emulateNetworkConditions', {
				offline: false,
				latency: 0,
				downloadThroughput: -1,
				uploadThroughput: -1,
			} );
		}

		// 4.7 Switch Canvas -> Stack View.
		const optionsBtn = page.getByRole( 'button', { name: 'Options' } );
		await optionsBtn.click();
		const stackItem = page.getByRole( 'menuitemradio', {
			name: 'Stack view',
		} );
		const tStack = performance.now();
		await stackItem.click();
		await page
			.locator( '.baton-step-card, .baton-stack-view' )
			.first()
			.waitFor( { state: 'visible', timeout: 45_000 } );
		await page.evaluate(
			() => new Promise( ( r ) => requestAnimationFrame( () => requestAnimationFrame( r ) ) )
		);
		const stackSwitchMs =
			Math.round( ( performance.now() - tStack ) * 100 ) / 100;
		const stackDomNodes = await page.evaluate(
			() => document.querySelectorAll( '*' ).length
		);

		await context.close();

		return {
			cpu_throttle: `${ cpuRate }x`,
			zoom_wall_ms: zoomWallMs,
			zoom_script_ms: zoomScriptMs,
			pan_wall_ms: panWallMs,
			pan_script_ms: panScriptMs,
			drag_wall_ms: dragWallMs,
			drag_script_ms: dragScriptMs,
			typing_avg_ms_per_char: typingAvgMs,
			picker_search_ms: pickerSearchMs,
			picker_dom_nodes: pickerDomNodes,
			stack_switch_ms: stackSwitchMs,
			stack_dom_nodes: stackDomNodes,
			...( cpuRate === 1
				? { save_normal_ms: saveNormalMs, save_slow3g_ms: saveSlow3gMs }
				: {} ),
			page_errors: pageErrors.length,
		};
	};

	const normalCpu = await runProfile( 1 );
	const oldDeviceCpu = await runProfile( 6 );

	return {
		step_count: STEP_COUNT,
		normal_cpu_1x: normalCpu,
		old_device_6x: oldDeviceCpu,
	};
}

/* -------------------------------------------------------------------------- */
/* Journey 5: Running a Workflow (Admin UI + Headless External)               */
/* -------------------------------------------------------------------------- */
async function measureWorkflowExecution( browser ) {
	logStep( 'Journey 5: Running a workflow (Admin UI + Headless 128M + Loop)...' );

	// 5a. Realistic Admin UI run: batch producer -> 100-item loop -> save-output -> load-output.
	const wfIdRes = wpCli( [
		'eval',
		'$def = ["initial_input" => [], "steps" => [' +
			'["id" => "s-1", "ability" => "perf-eco/item-batch", "input" => ["count" => 100], "use_previous_output" => false, "input_mappings" => []],' +
			'["id" => "s-2", "ability" => "baton-test/rich-form", "input" => ["priority" => 5, "channel" => "email"], "use_previous_output" => false, "loop" => ["field" => "title"], "input_mappings" => [["source" => "s-1", "path" => "items.*.title", "target" => "title"]]],' +
			'["id" => "s-3", "ability" => "baton/save-output", "input" => ["label" => "perf_batch"], "use_previous_output" => false, "input_mappings" => [["source" => "s-2", "path" => "0.received_title", "target" => "value"]]],' +
			'["id" => "s-4", "ability" => "baton/load-output", "input" => ["label" => "perf_batch"], "use_previous_output" => false, "input_mappings" => []]' +
			'], "edges" => [["source" => "input", "target" => "s-1"], ["source" => "s-1", "target" => "s-2"], ["source" => "s-2", "target" => "s-3"], ["source" => "s-3", "target" => "s-4"]]]; ' +
			'$id = wp_insert_post(["post_type" => "baton_workflow", "post_status" => "publish", "post_title" => "[PERF] Admin UI Run"]); ' +
			'Baton_Workflow_CPT::save_definition((int)$id, $def); ' +
			'echo (int)$id;',
	] );
	const workflowId = parseInt( wfIdRes.stdout.trim().split( /\s+/ ).pop(), 10 );

	const context = await createAuthContext( browser );
	const page = await context.newPage();
	const pageErrors = [];
	page.on( 'pageerror', ( e ) => pageErrors.push( e.message ) );

	await page.goto(
		`/wp-admin/tools.php?page=baton&action=edit&workflow_id=${ workflowId }&view=node`,
		{ waitUntil: 'domcontentloaded' }
	);
	await page
		.locator( '.baton-studio__header' )
		.waitFor( { state: 'visible', timeout: 30_000 } );

	const runBtn = page.locator( '.baton-studio__run-btn' );
	const tRun = performance.now();
	await runBtn.click();
	await page
		.locator( '#aw-run-panel .baton-console__summary.is-ok' )
		.waitFor( { state: 'visible', timeout: 45_000 } );
	const adminRunUiMs = Math.round( ( performance.now() - tRun ) * 100 ) / 100;
	await context.close();

	// 5b. Headless external run: 80-step chain relaying 1 MB payloads under 128M PHP limit.
	const chainRes = runPhpProbe( 'runner-chain', [ 80, 1048576 ], {
		memoryLimit: '128M',
	} );

	// 5c. Batch loop run: 500 items under 128M PHP limit.
	const loopRes = runPhpProbe( 'runner-loop', [ 500 ], {
		memoryLimit: '128M',
	} );

	return {
		admin_ui_run_100_item_workflow_ms: adminRunUiMs,
		admin_ui_page_errors: pageErrors.length,
		headless_chain_80x1mb: {
			survived_128m: chainRes.survived_128m,
			oom: chainRes.oom,
			wall_ms: chainRes.data?.wall_ms ?? null,
			heap_delta_mb: chainRes.data?.heap_delta_mb ?? null,
			peak_memory_mb: chainRes.data?.peak_memory_mb ?? null,
		},
		loop_500_items: {
			survived_128m: loopRes.survived_128m,
			wall_ms: loopRes.data?.wall_ms ?? null,
			peak_memory_mb: loopRes.data?.peak_memory_mb ?? null,
		},
	};
}

/* -------------------------------------------------------------------------- */
/* Journey 6: Reviewing Saved Values & Logs (Established Site History)        */
/* -------------------------------------------------------------------------- */
async function measureSavedValuesHistory( browser ) {
	logStep( 'Journey 6: Reviewing Saved Values & Logs (5,000-row table, 200 × 150 KB target)...' );

	// Seed a target workflow + 5,000 rows across multiple workflows (with target having 100 runs / 200 rows × ~150 KB).
	const wfIdRes = wpCli( [
		'eval',
		'global $wpdb; ' +
			'$wf_id = (int) wp_insert_post(["post_type" => "baton_workflow", "post_status" => "publish", "post_title" => "[PERF] History Viewer Target"]); ' +
			'Baton_Workflow_CPT::save_definition($wf_id, ["initial_input" => [], "steps" => [["id" => "s-1", "ability" => "baton-test/uppercase", "input" => ["text" => "ok"], "use_previous_output" => false, "input_mappings" => []]], "edges" => [["source" => "input", "target" => "s-1"]]]); ' +
			'$table = $wpdb->prefix . "baton_saved_values"; ' +
			'$now = current_time("mysql", true); ' +
			// Insert 200 realistic ~140KB JSON rows for target workflow first, then 4,800 newer background rows
			// for other workflows (mirrors a real multi-workflow site with varied JSON API payloads).
			'$records = []; ' +
			'for ($k = 0; $k < 600; $k++) { ' +
			'  $h = md5("perf-rec-" . $k); ' +
			'  $records[] = ["order_id" => 10000 + $k, "sku" => "SKU-" . substr($h, 0, 8), "customer" => "user_" . substr($h, 8, 8) . "@example.test", "note" => "Processed webhook event " . $h . " with status completed and tax verified"]; ' +
			'} ' +
			'$large_val = wp_json_encode(["summary" => "API sync batch", "records" => $records]); ' +
			'for ($r = 0; $r < 100; $r++) { ' +
			'  $run_id = sprintf("perf-run-target-%04d", $r); ' +
			'  $wpdb->insert($table, ["kind" => "save", "workflow_id" => $wf_id, "run_id" => $run_id, "label" => "api_payload", "value" => $large_val, "step_id" => "s-1", "created_at" => $now]); ' +
			'  $wpdb->insert($table, ["kind" => "log", "workflow_id" => $wf_id, "run_id" => $run_id, "label" => "External run", "value" => wp_json_encode(["trigger" => "rest", "success" => true]), "step_id" => "", "created_at" => $now]); ' +
			'} ' +
			'$small_val = wp_json_encode(["ok" => true, "msg" => "background workflow row"]); ' +
			'$values = []; ' +
			'for ($i = 0; $i < 4800; $i++) { ' +
			'  $other_wf = 990000 + ($i % 9); ' +
			'  $values[] = $wpdb->prepare("(%s, %d, %s, %s, %s, %s, %s)", "log", $other_wf, "perf-run-bg-" . $i, "bg_event", $small_val, "s-bg", $now); ' +
			'  if (count($values) === 400) { ' +
			'    $wpdb->query("INSERT INTO {$table} (kind, workflow_id, run_id, label, value, step_id, created_at) VALUES " . implode(",", $values)); ' +
			'    $values = []; ' +
			'  } ' +
			'} ' +
			'if (!empty($values)) { ' +
			'  $wpdb->query("INSERT INTO {$table} (kind, workflow_id, run_id, label, value, step_id, created_at) VALUES " . implode(",", $values)); ' +
			'} ' +
			'echo $wf_id;',
	] );
	const workflowId = parseInt( wfIdRes.stdout.trim().split( /\s+/ ).pop(), 10 );

	// 6a. Server-side viewer dispatch under 128M PHP memory limit.
	const viewerPhp = runPhpProbe( 'viewer-request', [ workflowId ], {
		memoryLimit: '128M',
	} );

	// 6b. Browser tab open + expand entry.
	const context = await createAuthContext( browser );
	const page = await context.newPage();
	const pageErrors = [];
	page.on( 'pageerror', ( e ) => pageErrors.push( e.message ) );

	let restStatus = null;
	let restRawKb = null;
	let restGzipKb = null;

	page.on( 'response', async ( res ) => {
		if (
			res.url().includes( `/workflows/${ workflowId }/viewer` ) ||
			res.url().includes( `workflows%2F${ workflowId }%2Fviewer` )
		) {
			restStatus = res.status();
			try {
				const buf = await res.body();
				restRawKb = Math.round( ( buf.length / 1024 ) * 100 ) / 100;
				restGzipKb =
					Math.round(
						( zlib.gzipSync( buf, { level: 6 } ).length / 1024 ) * 100
					) / 100;
			} catch {
				// Ignore.
			}
		}
	} );

	await page.goto(
		`/wp-admin/tools.php?page=baton&action=edit&workflow_id=${ workflowId }&view=node`,
		{ waitUntil: 'domcontentloaded' }
	);
	await page
		.locator( '.baton-studio__header' )
		.waitFor( { state: 'visible', timeout: 30_000 } );

	// Open console drawer if collapsed.
	const toggle = page.locator( '.baton-console__toggle' );
	if ( ( await toggle.getAttribute( 'aria-expanded' ) ) !== 'true' ) {
		await toggle.click();
	}

	const tab = page
		.locator( '#aw-run-panel' )
		.getByRole( 'tab', { name: 'Saved Values & Logs' } );

	const tTab = performance.now();
	await tab.click();

	let tabReadyMs = null;
	let expandEntryMs = null;
	try {
		await page
			.locator( '#aw-run-panel details.baton-run' )
			.first()
			.waitFor( { state: 'visible', timeout: 30_000 } );
		tabReadyMs = Math.round( ( performance.now() - tTab ) * 100 ) / 100;

		// Expand the first run card, then expand its large value disclosure.
		const firstRunSummary = page
			.locator( '#aw-run-panel details.baton-run > summary' )
			.first();
		await firstRunSummary.click();
		const valueSummary = page
			.locator( '#aw-run-panel details.baton-run__value > summary' )
			.first();
		if ( await valueSummary.isVisible() ) {
			const tExp = performance.now();
			await valueSummary.click();
			await page
				.locator( '#aw-run-panel details.baton-run__value pre' )
				.first()
				.waitFor( { state: 'visible', timeout: 10_000 } );
			expandEntryMs = Math.round( ( performance.now() - tExp ) * 100 ) / 100;
		}
	} catch {
		// Tab failed to load (e.g., server 500 OOM).
	}

	await context.close();

	return {
		table_rows: 5000,
		target_runs: 100,
		survived_128m: viewerPhp.survived_128m,
		oom: viewerPhp.oom,
		server_wall_ms: viewerPhp.data?.wall_ms ?? null,
		server_sql_queries: viewerPhp.data?.sql_queries ?? null,
		server_peak_memory_mb: viewerPhp.data?.peak_memory_mb ?? null,
		rest_http_status: restStatus,
		rest_response_raw_kb: restRawKb,
		rest_response_gzip_kb: restGzipKb,
		tab_ready_ms: tabReadyMs,
		expand_entry_ms: expandEntryMs,
		page_errors: pageErrors.length,
	};
}

/* -------------------------------------------------------------------------- */
/* Main                                                                       */
/* -------------------------------------------------------------------------- */
async function main() {
	const args = parseArgs( process.argv );

	// Verify wp-env tests instance is reachable before doing any work.
	try {
		const res = await fetch( `${ BASE_URL }/wp-login.php` );
		if ( ! res.ok ) {
			throw new Error( `HTTP ${ res.status }` );
		}
	} catch ( err ) {
		throw new Error(
			`Cannot reach WordPress at ${ BASE_URL } (${ err.message }). Start wp-env first with: npx wp-env start`
		);
	}

	const browser = await chromium.launch();
	let report;

	try {
		installPerfFixtures();
		await ensureAdminStorageState( browser );

		const assets = measureAssets();
		const journey1 = await measurePublicVisitor();
		const journey2 = await measureAdminAndPalette( browser );
		const journey3 = await measureEditorOpen( browser );
		const journey4 = await measureStudioAuthoring( browser );
		const journey5 = await measureWorkflowExecution( browser );
		const journey6 = await measureSavedValuesHistory( browser );

		const wpVer = wpCli( [ 'core', 'version' ] ).stdout.trim().split( /\s+/ ).pop();
		const activeTheme = wpCli( [ 'option', 'get', 'stylesheet' ], {
			allowFailure: true,
		} )
			.stdout.trim()
			.split( /\s+/ )
			.pop();
		const phpVer = runContainerCmd( [ 'php', '-r', 'echo PHP_VERSION;' ] )
			.stdout.trim()
			.split( /\s+/ )
			.pop();

		report = {
			schema_version: 1,
			label: args.label || null,
			timestamp: new Date().toISOString(),
			git: getGitMeta(),
			environment: {
				wordpress: wpVer,
				theme: activeTheme || null,
				php: phpVer,
				node: process.version,
				platform: `${ process.platform }-${ process.arch }`,
			},
			assets,
			journeys: {
				public_visitor: journey1,
				admin_and_palette: journey2,
				editor_open: journey3,
				studio_authoring: journey4,
				workflow_execution: journey5,
				saved_values_history: journey6,
			},
		};
	} finally {
		await browser.close();
		cleanupPerfFixtures();
	}

	fs.mkdirSync( path.dirname( args.out ), { recursive: true } );
	fs.writeFileSync( args.out, JSON.stringify( report, null, 2 ) + '\n' );
	logStep( `Wrote performance report to ${ path.relative( ROOT, args.out ) }` );
	console.log( JSON.stringify( report, null, 2 ) );
}

main().catch( ( err ) => {
	console.error( err );
	process.exit( 1 );
} );
