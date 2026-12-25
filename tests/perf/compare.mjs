#!/usr/bin/env node
/**
 * Compare two Baton user-journey performance reports and emit a Markdown table.
 *
 * Usage:
 *   node tests/perf/compare.mjs <baseline.json> <current.json> [--enforce-budgets]
 *   node tests/perf/compare.mjs <current.json> --enforce-budgets
 */

import fs from 'node:fs';
import path from 'node:path';

function getPath( obj, pathSpec ) {
	const keys = Array.isArray( pathSpec ) ? pathSpec : pathSpec.split( '.' );
	return keys.reduce( ( acc, key ) => {
		if ( acc && typeof acc === 'object' && key in acc ) {
			return acc[ key ];
		}
		return undefined;
	}, obj );
}

// Each metric defines how it is displayed and whether it is Tier A (hard-gatable
// deterministic budget) or Tier B (timed/noisy metric, warn-only at >2x).
const METRICS = [
	// Journey 1: Public site visitor
	{
		journey: '1. Public Visitor',
		label: 'Front-end HTTP TTFB',
		path: 'journeys.public_visitor.http_ttfb_ms',
		unit: 'ms',
		tier: 'B',
	},
	{
		journey: '1. Public Visitor',
		label: 'PHP boot delta (Baton on vs off)',
		path: 'journeys.public_visitor.php_boot_delta_ms',
		unit: 'ms',
		tier: 'B',
	},
	{
		journey: '1. Public Visitor',
		label: 'Front-end Baton PHP files loaded',
		path: 'journeys.public_visitor.baton_files_loaded',
		unit: '',
		tier: 'A',
		maxBudget: 12,
	},
	{
		journey: '1. Public Visitor',
		label: 'Front-end SQL query delta',
		path: 'journeys.public_visitor.sql_queries_delta',
		unit: '',
		tier: 'A',
		maxBudget: 0,
	},

	// Journey 2: Everyday wp-admin & Command Palette
	{
		journey: '2. Admin & Palette',
		label: 'Baton REST calls on 4 idle admin screens',
		path: 'journeys.admin_and_palette.idle_baton_requests',
		unit: '',
		tier: 'A',
		maxBudget: 0,
	},
	{
		journey: '2. Admin & Palette',
		label: 'Idle admin Baton bytes transferred',
		path: 'journeys.admin_and_palette.idle_baton_transfer_bytes',
		unit: 'B',
		tier: 'A',
		maxBudget: 0,
	},
	{
		journey: '2. Admin & Palette',
		label: 'Command Palette open -> command visible (1st)',
		path: 'journeys.admin_and_palette.first_palette_open_ms',
		unit: 'ms',
		tier: 'B',
	},
	{
		journey: '2. Admin & Palette',
		label: 'Command Palette open -> command visible (2nd screen)',
		path: 'journeys.admin_and_palette.second_palette_open_ms',
		unit: 'ms',
		tier: 'B',
	},

	// Journey 3: Opening the Workflow Editor
	{
		journey: '3. Editor Open',
		label: 'Typical site: time to interactive',
		path: 'journeys.editor_open.typical_site.time_to_interactive_ms',
		unit: 'ms',
		tier: 'B',
	},
	{
		journey: '3. Editor Open',
		label: 'Heavy ecosystem (250 abilities): survives 128M PHP',
		path: 'journeys.editor_open.heavy_ecosystem_250_abilities.survived_128m',
		unit: 'bool',
		tier: 'A',
		requireTrue: true,
	},
	{
		journey: '3. Editor Open',
		label: 'Heavy ecosystem (250 abilities): HTML gzip size',
		path: 'journeys.editor_open.heavy_ecosystem_250_abilities.html_gzip_kb',
		unit: 'KB',
		tier: 'A',
		maxBudget: 150,
	},
	{
		journey: '3. Editor Open',
		label: 'Heavy ecosystem (250 abilities): server render',
		path: 'journeys.editor_open.heavy_ecosystem_250_abilities.server_render_ms',
		unit: 'ms',
		tier: 'B',
	},
	{
		journey: '3. Editor Open',
		label: 'Heavy ecosystem (250 abilities): time to interactive',
		path: 'journeys.editor_open.heavy_ecosystem_250_abilities.time_to_interactive_ms',
		unit: 'ms',
		tier: 'B',
	},

	// Journey 4: Authoring in the Studio (80 steps, 6x CPU "older laptop")
	{
		journey: '4. Studio Authoring',
		label: '80-step Canvas Zoom JS (6x CPU)',
		path: 'journeys.studio_authoring.old_device_6x.zoom_script_ms',
		unit: 'ms',
		tier: 'B',
	},
	{
		journey: '4. Studio Authoring',
		label: '80-step Canvas Pan JS (6x CPU)',
		path: 'journeys.studio_authoring.old_device_6x.pan_script_ms',
		unit: 'ms',
		tier: 'B',
	},
	{
		journey: '4. Studio Authoring',
		label: '80-step Node Drag JS (6x CPU)',
		path: 'journeys.studio_authoring.old_device_6x.drag_script_ms',
		unit: 'ms',
		tier: 'B',
	},
	{
		journey: '4. Studio Authoring',
		label: '80-step Form typing avg/char (6x CPU)',
		path: 'journeys.studio_authoring.old_device_6x.typing_avg_ms_per_char',
		unit: 'ms',
		tier: 'B',
	},
	{
		journey: '4. Studio Authoring',
		label: '80-step Field Picker search (6x CPU)',
		path: 'journeys.studio_authoring.old_device_6x.picker_search_ms',
		unit: 'ms',
		tier: 'B',
	},
	{
		journey: '4. Studio Authoring',
		label: '80-step Field Picker DOM nodes',
		path: 'journeys.studio_authoring.old_device_6x.picker_dom_nodes',
		unit: '',
		tier: 'A',
		maxBudget: 2500,
	},
	{
		journey: '4. Studio Authoring',
		label: '80-step Canvas -> Stack switch (6x CPU)',
		path: 'journeys.studio_authoring.old_device_6x.stack_switch_ms',
		unit: 'ms',
		tier: 'B',
	},
	{
		journey: '4. Studio Authoring',
		label: '80-step Save round-trip (Slow 3G)',
		path: 'journeys.studio_authoring.normal_cpu_1x.save_slow3g_ms',
		unit: 'ms',
		tier: 'B',
	},

	// Journey 5: Running a Workflow
	{
		journey: '5. Workflow Execution',
		label: 'Admin UI run (100-item loop + save/load)',
		path: 'journeys.workflow_execution.admin_ui_run_100_item_workflow_ms',
		unit: 'ms',
		tier: 'B',
	},
	{
		journey: '5. Workflow Execution',
		label: 'Headless 80x1MB chain: survives 128M PHP',
		path: 'journeys.workflow_execution.headless_chain_80x1mb.survived_128m',
		unit: 'bool',
		tier: 'A',
		requireTrue: true,
	},
	{
		journey: '5. Workflow Execution',
		label: 'Headless 80x1MB chain: wall time',
		path: 'journeys.workflow_execution.headless_chain_80x1mb.wall_ms',
		unit: 'ms',
		tier: 'B',
	},
	{
		journey: '5. Workflow Execution',
		label: '500-item loop: wall time',
		path: 'journeys.workflow_execution.loop_500_items.wall_ms',
		unit: 'ms',
		tier: 'B',
	},

	// Journey 6: Reviewing Saved Values & Logs
	{
		journey: '6. Saved Values & Logs',
		label: '200x150KB history viewer: survives 128M PHP',
		path: 'journeys.saved_values_history.survived_128m',
		unit: 'bool',
		tier: 'A',
		requireTrue: true,
	},
	{
		journey: '6. Saved Values & Logs',
		label: 'Viewer REST response gzip size',
		path: 'journeys.saved_values_history.rest_response_gzip_kb',
		unit: 'KB',
		tier: 'A',
		maxBudget: 350,
	},
	{
		journey: '6. Saved Values & Logs',
		label: 'Saved Values tab ready time (UI)',
		path: 'journeys.saved_values_history.tab_ready_ms',
		unit: 'ms',
		tier: 'B',
	},
	{
		journey: '6. Saved Values & Logs',
		label: 'Expand large value entry (UI)',
		path: 'journeys.saved_values_history.expand_entry_ms',
		unit: 'ms',
		tier: 'B',
	},

	// Client bundle footprint
	{
		journey: 'Assets',
		label: 'Editor JS bundle (`build/index.js` gzip)',
		path: [ 'assets', 'build/index.js', 'gzip_kb' ],
		unit: 'KB',
		tier: 'A',
		maxRegressionRatio: 1.25,
	},
];

function formatValue( val, unit ) {
	if ( val === undefined || val === null ) {
		return '—';
	}
	if ( unit === 'bool' ) {
		return val ? 'PASS' : '**FAIL (OOM)**';
	}
	return unit ? `${ val } ${ unit }` : String( val );
}

function formatDelta( baseVal, currVal, unit ) {
	if ( unit === 'bool' ) {
		if ( baseVal === currVal ) {
			return 'No change';
		}
		return currVal ? 'Fixed (FAIL -> PASS)' : '**REGRESSED (PASS -> FAIL)**';
	}
	if (
		typeof baseVal !== 'number' ||
		typeof currVal !== 'number' ||
		! Number.isFinite( baseVal ) ||
		! Number.isFinite( currVal )
	) {
		return '—';
	}
	if ( baseVal === 0 && currVal === 0 ) {
		return '0%';
	}
	if ( baseVal === 0 ) {
		return `+${ currVal }${ unit ? ' ' + unit : '' }`;
	}
	if ( currVal === 0 ) {
		return '-100%';
	}
	const ratio = baseVal / currVal;
	const pct = ( ( currVal - baseVal ) / Math.abs( baseVal ) ) * 100;
	const pctStr = `${ pct >= 0 ? '+' : '' }${ pct.toFixed( 1 ) }%`;
	if ( ratio >= 1.5 ) {
		return `**${ ratio.toFixed( 2 ) }x faster/smaller** (${ pctStr })`;
	}
	if ( ratio <= 0.67 ) {
		return `**${ ( 1 / ratio ).toFixed( 2 ) }x slower/larger** (${ pctStr })`;
	}
	return pctStr;
}

function main() {
	const positional = [];
	let enforceBudgets = false;

	for ( const arg of process.argv.slice( 2 ) ) {
		if ( arg === '--enforce-budgets' ) {
			enforceBudgets = true;
		} else {
			positional.push( arg );
		}
	}

	if ( positional.length < 1 || positional.length > 2 ) {
		console.error(
			'Usage: node tests/perf/compare.mjs [<baseline.json>] <current.json> [--enforce-budgets]'
		);
		process.exit( 2 );
	}

	const hasBaseline = positional.length === 2;
	const baseReport = hasBaseline
		? JSON.parse( fs.readFileSync( path.resolve( positional[ 0 ] ), 'utf8' ) )
		: null;
	const currReport = JSON.parse(
		fs.readFileSync(
			path.resolve( positional[ hasBaseline ? 1 : 0 ] ),
			'utf8'
		),
		'utf8'
	);

	const tierAFailures = [];
	const tierBWarnings = [];

	const currLabel =
		currReport.label ||
		`${ currReport.git?.branch || 'current' }@${ currReport.git?.commit || '?' }`;
	const baseLabel = baseReport
		? baseReport.label ||
		  `${ baseReport.git?.branch || 'baseline' }@${ baseReport.git?.commit || '?' }`
		: null;

	const lines = [];
	lines.push( '## Baton User-Journey Performance Eval' );
	lines.push( '' );
	if ( hasBaseline ) {
		lines.push(
			`Comparing **${ baseLabel }** -> **${ currLabel }** (WP ${ currReport.environment?.wordpress || '?' }, PHP ${ currReport.environment?.php || '?' })`
		);
	} else {
		lines.push(
			`Snapshot: **${ currLabel }** (WP ${ currReport.environment?.wordpress || '?' }, PHP ${ currReport.environment?.php || '?' })`
		);
	}
	lines.push( '' );

	if ( hasBaseline ) {
		lines.push(
			'| Journey | Metric | Tier | Baseline | Current | Change | Status |'
		);
		lines.push( '|---|---|---|---:|---:|---|---|' );
	} else {
		lines.push( '| Journey | Metric | Tier | Current | Budget Status |' );
		lines.push( '|---|---|---|---:|---|' );
	}

	for ( const m of METRICS ) {
		const currVal = getPath( currReport, m.path );
		const baseVal = baseReport ? getPath( baseReport, m.path ) : undefined;
		let status = 'OK';

		if ( m.tier === 'A' ) {
			if ( m.requireTrue && currVal !== true ) {
				status = 'FAIL (Tier A)';
				tierAFailures.push( `${ m.journey } — ${ m.label }: ${ formatValue( currVal, m.unit ) }` );
			} else if (
				typeof m.maxBudget === 'number' &&
				typeof currVal === 'number' &&
				currVal > m.maxBudget
			) {
				status = `OVER BUDGET (>${ m.maxBudget }${ m.unit ? ' ' + m.unit : '' })`;
				tierAFailures.push(
					`${ m.journey } — ${ m.label }: ${ currVal } > ${ m.maxBudget }`
				);
			} else if (
				typeof m.maxRegressionRatio === 'number' &&
				typeof baseVal === 'number' &&
				typeof currVal === 'number' &&
				baseVal > 0 &&
				currVal / baseVal > m.maxRegressionRatio
			) {
				status = `FAIL (>${ Math.round( ( m.maxRegressionRatio - 1 ) * 100 ) }% growth)`;
				tierAFailures.push(
					`${ m.journey } — ${ m.label }: ${ baseVal } -> ${ currVal }`
				);
			}
		} else if (
			m.tier === 'B' &&
			typeof baseVal === 'number' &&
			typeof currVal === 'number' &&
			baseVal > 10 &&
			currVal / baseVal > 2.0
		) {
			status = 'WARN (>2x slower)';
			tierBWarnings.push(
				`${ m.journey } — ${ m.label }: ${ baseVal } -> ${ currVal } ${ m.unit }`
			);
		}

		if ( hasBaseline ) {
			lines.push(
				`| ${ m.journey } | ${ m.label } | ${ m.tier } | ${ formatValue( baseVal, m.unit ) } | ${ formatValue( currVal, m.unit ) } | ${ formatDelta( baseVal, currVal, m.unit ) } | ${ status } |`
			);
		} else {
			lines.push(
				`| ${ m.journey } | ${ m.label } | ${ m.tier } | ${ formatValue( currVal, m.unit ) } | ${ status } |`
			);
		}
	}

	// Check uncaught browser page errors across all browser journeys (Tier A).
	const errorPaths = [
		'journeys.admin_and_palette.page_errors',
		'journeys.editor_open.typical_site.page_errors',
		'journeys.editor_open.heavy_ecosystem_250_abilities.page_errors',
		'journeys.studio_authoring.normal_cpu_1x.page_errors',
		'journeys.studio_authoring.old_device_6x.page_errors',
		'journeys.workflow_execution.admin_ui_page_errors',
		'journeys.saved_values_history.page_errors',
	];
	const totalPageErrors = errorPaths.reduce(
		( sum, p ) => sum + ( Number( getPath( currReport, p ) ) || 0 ),
		0
	);
	if ( totalPageErrors > 0 ) {
		tierAFailures.push( `Uncaught browser page errors: ${ totalPageErrors }` );
	}

	lines.push( '' );
	if ( tierAFailures.length ) {
		lines.push( '### Tier A Budget Breaches' );
		for ( const f of tierAFailures ) {
			lines.push( `- ${ f }` );
		}
		lines.push( '' );
	}
	if ( tierBWarnings.length ) {
		lines.push( '### Tier B Timing Warnings (>2x vs Baseline)' );
		for ( const w of tierBWarnings ) {
			lines.push( `- ${ w }` );
		}
		lines.push( '' );
	}

	console.log( lines.join( '\n' ) );

	if ( enforceBudgets && tierAFailures.length > 0 ) {
		process.exit( 1 );
	}
}

main();
