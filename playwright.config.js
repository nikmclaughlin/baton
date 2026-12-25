const path = require( 'path' );
const { defineConfig, devices } = require( '@playwright/test' );

const BASE_URL = process.env.WP_BASE_URL || 'http://localhost:8889';
const STORAGE_STATE = path.join( __dirname, 'tests/e2e/.auth/admin.json' );

module.exports = defineConfig( {
	testDir: './tests/e2e/specs',
	fullyParallel: false,
	forbidOnly: !! process.env.CI,
	retries: process.env.CI ? 2 : 0,
	workers: 1,
	timeout: 60_000,
	expect: {
		timeout: 10_000,
	},
	outputDir: './tests/e2e/test-results',
	reporter: process.env.CI
		? [
				[ 'github' ],
				[
					'html',
					{
						outputFolder: './tests/e2e/report',
						open: 'never',
					},
				],
		  ]
		: [
				[ 'list' ],
				[
					'html',
					{
						outputFolder: './tests/e2e/report',
						open: 'never',
					},
				],
		  ],
	globalSetup: require.resolve( './tests/e2e/global-setup.js' ),
	use: {
		baseURL: BASE_URL,
		storageState: STORAGE_STATE,
		viewport: { width: 1440, height: 900 },
		actionTimeout: 15_000,
		navigationTimeout: 30_000,
		trace: 'retain-on-failure',
		screenshot: 'only-on-failure',
		video: 'retain-on-failure',
	},
	projects: [
		{
			name: 'chromium',
			use: {
				...devices[ 'Desktop Chrome' ],
				viewport: { width: 1440, height: 900 },
			},
		},
	],
} );
