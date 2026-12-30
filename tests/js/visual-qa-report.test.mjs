import assert from 'node:assert/strict';
import test from 'node:test';
import { SCENARIOS } from '../visual/scenarios.mjs';
import {
	buildManifest,
	escapeHtml,
	renderContactSheetHtml,
} from '../visual/report.mjs';

test( 'visual QA scenarios declare unique IDs and required contract fields', () => {
	assert.ok( SCENARIOS.length >= 7, 'Expected at least 7 kitchen-sink states' );
	const ids = new Set();

	for ( const scenario of SCENARIOS ) {
		assert.match( scenario.id, /^[a-z0-9-]+$/ );
		assert.ok( ! ids.has( scenario.id ), `Duplicate scenario ID: ${ scenario.id }` );
		ids.add( scenario.id );

		assert.equal( typeof scenario.title, 'string' );
		assert.ok( scenario.title.length > 0 );
		assert.equal( typeof scenario.category, 'string' );
		assert.equal( typeof scenario.setup, 'function' );
		assert.ok( scenario.viewport.width >= 1024 );
		assert.ok( scenario.viewport.height >= 768 );
		assert.ok(
			scenario.landmarks?.view === 'canvas' ||
				scenario.landmarks?.view === 'stack' ||
				scenario.landmarks?.view === 'list'
		);
	}
} );

test( 'buildManifest aggregates state and check summaries accurately', () => {
	const manifest = buildManifest( {
		generatedAt: '2026-12-29T00:00:00.000Z',
		baseUrl: 'http://localhost:8889',
		totalDurationMs: 4200,
		states: [
			{
				id: '01-pass',
				title: 'Pass State',
				category: 'canvas',
				description: 'All good',
				viewport: { width: 1440, height: 900 },
				screenshot: '01-pass.png',
				durationMs: 1200,
				passed: true,
				error: null,
				checks: [
					{ name: 'console-errors', passed: true, message: 'ok' },
					{ name: 'page-errors', passed: true, message: 'ok' },
				],
			},
			{
				id: '02-fail',
				title: 'Fail <script>alert(1)</script>',
				category: 'responsive',
				description: 'Has overflow',
				viewport: { width: 1024, height: 768 },
				screenshot: '02-fail.png',
				durationMs: 900,
				passed: false,
				error: null,
				checks: [
					{ name: 'console-errors', passed: true, message: 'ok' },
					{
						name: 'no-horizontal-overflow',
						passed: false,
						message: 'scrollWidth > clientWidth',
					},
				],
			},
		],
	} );

	assert.equal( manifest.summary.totalStates, 2 );
	assert.equal( manifest.summary.passedStates, 1 );
	assert.equal( manifest.summary.failedStates, 1 );
	assert.equal( manifest.summary.totalChecks, 4 );
	assert.equal( manifest.summary.passedChecks, 3 );
	assert.equal( manifest.summary.failedChecks, 1 );
	assert.equal( manifest.summary.allPassed, false );

	const html = renderContactSheetHtml( manifest );
	assert.ok( html.includes( 'Baton Studio — Visual QA Contact Sheet' ) );
	assert.ok( html.includes( 'data-filter-status="failed"' ) );
	assert.ok( html.includes( 'data-zoom-index="0"' ) );
	// Ensure HTML and inline JSON script tags are safely escaped.
	assert.ok( ! html.includes( '<script>alert(1)</script>' ) );
	assert.ok(
		html.includes( escapeHtml( 'Fail <script>alert(1)</script>' ) )
	);
} );
