const {
	test,
	expect,
	resetBatonData,
	openNewWorkflow,
	openEditWorkflow,
	saveWorkflowViaRest,
	ensureConsoleOpen,
} = require( '../helpers/wp' );

test.describe( '07 · Utility abilities (save-output, save-state, load-output, log) & Saved Values Viewer', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test(
		'persists saved values/state/logs, loads values back mid-run, and supports deleting rows and runs',
		{ tag: '@smoke' },
		async ( { page } ) => {
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'Saved Values & Logs Tour',
			workflow_definition: {
				initial_input: {},
				steps: [
					{
						id: 's-save',
						ability: 'baton/save-output',
						input: {
							label: 'invoice_total',
							value: 420,
						},
					},
					{
						id: 's-state',
						ability: 'baton/save-state',
						input: {
							label: 'last_cursor',
							value: 'page-5',
						},
					},
					{
						id: 's-load',
						ability: 'baton/load-output',
						input: {
							label: 'invoice_total',
						},
					},
					{
						id: 's-log',
						ability: 'baton/log',
						input: {
							message: 'Pipeline finished',
							context: { status: 'green' },
						},
					},
				],
				edges: [
					{ source: 'input', target: 's-save' },
					{ source: 's-save', target: 's-state' },
					{ source: 's-state', target: 's-load' },
					{ source: 's-load', target: 's-log' },
				],
			},
		} );

		await openEditWorkflow( page, saved.post_id, 'node' );

		// Run workflow and verify baton/load-output returned the saved value (420).
		await page.locator( '.baton-studio__run-btn' ).click();
		const consoleDrawer = page.locator( '#aw-run-panel' );
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-ok' )
		).toContainText( 'Workflow completed successfully.' );

		const loadDetails = consoleDrawer
			.locator( 'details.baton-console__step' )
			.nth( 2 );
		await loadDetails.locator( 'summary' ).click();
		await expect(
			loadDetails.getByLabel( 'Step 3 output JSON' )
		).toContainText( '420' );

		// Switch to Saved Values & Logs tab in Console Drawer.
		await consoleDrawer
			.getByRole( 'tab', { name: 'Saved Values & Logs' } )
			.click();
		const viewer = consoleDrawer.locator( '#baton-saved-values' );
		await expect( viewer.locator( 'details.baton-run' ) ).toHaveCount( 1 );

		// Expand run card and verify Save, State, and Log rows render.
		await consoleDrawer
			.getByRole( 'button', { name: 'Expand all' } )
			.click();
		await expect( viewer.locator( 'li.baton-run__row--save' ) ).toContainText(
			'invoice_total'
		);
		await expect( viewer.locator( 'li.baton-run__row--save' ) ).toContainText(
			'420'
		);
		await expect(
			viewer.locator( 'li.baton-run__row--state' )
		).toContainText( 'last_cursor' );
		await expect(
			viewer.locator( 'li.baton-run__row--state' )
		).toContainText( 'page-5' );
		await expect( viewer.locator( 'li.baton-run__row--log' ) ).toContainText(
			'Pipeline finished'
		);

		// Delete one saved value row (accepting browser confirm dialog).
		page.once( 'dialog', ( dialog ) => dialog.accept() );
		await viewer
			.locator( 'li.baton-run__row--save a.baton-run__delete' )
			.click();

		// Page reloads with ?value_deleted=1 and Console auto-opened on Saved Values & Logs tab.
		await expect( page ).toHaveURL( /value_deleted=1/ );
		await ensureConsoleOpen( page );
		await expect(
			page.locator( '#baton-saved-values details.baton-run' )
		).toHaveCount( 1 );
		await page
			.locator( '#aw-run-panel' )
			.getByRole( 'button', { name: 'Expand all' } )
			.click();
		await expect(
			page.locator( '#baton-saved-values li.baton-run__row--save' )
		).toHaveCount( 0 );
		await expect(
			page.locator( '#baton-saved-values li.baton-run__row--state' )
		).toHaveCount( 1 );

		// Delete the entire run history (accepting browser confirm dialog).
		page.once( 'dialog', ( dialog ) => dialog.accept() );
		await page
			.locator( '#baton-saved-values summary.baton-run__header a.baton-run__delete' )
			.click();

		await expect( page ).toHaveURL( /run_deleted=1/ );
		await ensureConsoleOpen( page );
		await expect( page.locator( '#baton-saved-values' ) ).toContainText(
			/No saved values or logs yet/
		);
	} );
} );
