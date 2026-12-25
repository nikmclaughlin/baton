const {
	test,
	expect,
	wpCli,
	resetBatonData,
	openWorkflowList,
	openNewWorkflow,
	openEditWorkflow,
	saveWorkflowViaRest,
	expectSnackbar,
} = require( '../helpers/wp' );

test.describe( '15 · DB migration recovery, multi-sink DAGs, save warnings, Console Clear & List Run action', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test( 'detects missing saved-values table, recovers via one-click migration notice, and restores save-output', async ( {
		page,
	} ) => {
		// Drop the custom saved-values table to simulate a partial DB restore.
		wpCli( [
			'eval',
			'global $wpdb; $wpdb->query("DROP TABLE IF EXISTS {$wpdb->prefix}baton_saved_values");',
		] );

		try {
			// Visiting wp-admin shows the migration warning notice with the one-click button.
			await openWorkflowList( page );
			const notice = page.locator( '.baton-migration-notice' );
			await expect( notice ).toBeVisible();
			await expect( notice ).toContainText(
				'Baton needs a database migration.'
			);

			await notice
				.getByRole( 'link', { name: 'Run database migration' } )
				.click();

			// Redirects back with completion confirmation and warning gone.
			await expect( page ).toHaveURL( /baton_migrated=1/ );
			await expect( page.locator( '.notice-success' ) ).toContainText(
				'Baton database migration complete.'
			);
			await expect(
				page.locator( '.baton-migration-notice' )
			).toHaveCount( 0 );

			// Verify baton/save-output works immediately after migration.
			await openNewWorkflow( page, 'node' );
			const saved = await saveWorkflowViaRest( page, {
				workflow_title: 'Post-Migration Save Test',
				workflow_definition: {
					initial_input: {},
					steps: [
						{
							id: 's-save',
							ability: 'baton/save-output',
							input: { label: 'after_migration', value: 'ok' },
						},
					],
					edges: [ { source: 'input', target: 's-save' } ],
				},
			} );

			await openEditWorkflow( page, saved.post_id, 'node' );
			await page.locator( '.baton-studio__run-btn' ).click();
			await expect(
				page.locator( '#aw-run-panel .baton-console__summary.is-ok' )
			).toContainText( 'Workflow completed successfully.' );
		} finally {
			// Ensure table exists even if an assertion failed mid-test.
			wpCli( [ 'eval', 'Baton_Saved_Values::install();' ] );
		}
	} );

	test( 'returns multi-sink output map over REST, warns on disconnected steps, opens Console from list Run link, and clears trace', async ( {
		page,
	} ) => {
		// Seed a 2-sink workflow where Step B is disconnected (no incoming wire), REST-exposed.
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'Multi-Sink & Disconnected',
			workflow_definition: {
				initial_input: {},
				steps: [
					{
						id: 's-sink-a',
						ability: 'baton-test/echo',
						input: { branch: 'alpha' },
					},
					{
						id: 's-sink-b',
						ability: 'baton-test/echo',
						input: { branch: 'beta' },
					},
				],
				edges: [ { source: 'input', target: 's-sink-a' } ],
			},
			external_surfaces: [ 'rest' ],
		} );

		// 1. List table "Run" quick-action opens edit screen with Console expanded (and does NOT auto-run).
		await openWorkflowList( page );
		await page
			.locator( 'tr', { hasText: 'Multi-Sink & Disconnected' } )
			.getByRole( 'link', { name: 'Run' } )
			.click();
		await expect( page ).toHaveURL( /#aw-run-panel$/ );
		const consoleDrawer = page.locator( '#aw-run-panel' );
		await expect( consoleDrawer ).toHaveClass( /is-open/ );
		await expect(
			consoleDrawer.locator( '.baton-console__summary' )
		).toHaveCount( 0 );

		// 2. Saving a workflow with disconnected / multiple root steps surfaces a non-blocking warning Snackbar.
		await page.getByRole( 'button', { name: 'Save', exact: true } ).click();
		await expectSnackbar( page, /root steps|disconnected/i );

		// 3. Running in Console shows both sinks; Clear resets the Execution Output pane cleanly.
		await page.locator( '.baton-studio__run-btn' ).click();
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-ok' )
		).toContainText( 'Workflow completed successfully.' );
		await expect(
			consoleDrawer.locator( 'details.baton-console__step' )
		).toHaveCount( 2 );
		await expect(
			consoleDrawer.getByRole( 'button', { name: 'Copy full trace' } )
		).toBeVisible();

		await consoleDrawer
			.getByRole( 'button', { name: 'Clear', exact: true } )
			.click();
		await expect(
			consoleDrawer.locator( '.baton-console__summary' )
		).toHaveCount( 0 );

		// 4. Executing the multi-sink workflow via core REST returns { [step_id]: output } for both sinks.
		const nonce = await page.evaluate( () => window.BatonEditor?.restNonce );
		const restRes = await page.request.post(
			`/wp-json/wp-abilities/v1/abilities/baton/workflow-${ saved.post_id }/run`,
			{
				headers: {
					'X-WP-Nonce': nonce,
					'Content-Type': 'application/json',
				},
				data: { input: {} },
			}
		);
		expect( restRes.status() ).toBe( 200 );
		expect( await restRes.json() ).toEqual( {
			's-sink-a': { branch: 'alpha' },
			's-sink-b': { branch: 'beta' },
		} );
	} );
} );
