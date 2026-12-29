const {
	test,
	expect,
	resetBatonData,
	openWorkflowList,
	openNewWorkflow,
	saveWorkflowViaRest,
	expectSnackbar,
	ensureInspectorOpen,
} = require( '../helpers/wp' );

test.describe( '01 · Workflow lifecycle (CRUD, validation, search & delete)', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test(
		'validates title, creates, persists across reload, searches, and deletes a workflow',
		{ tag: '@smoke' },
		async ( { page } ) => {
		// Start from an empty list screen.
		await openWorkflowList( page );
		await expect(
			page.getByText(
				'No workflows yet. Create one to chain abilities together.'
			)
		).toBeVisible();

		// Click Add Workflow to open the Studio editor.
		await page.getByRole( 'link', { name: 'Add Workflow' } ).click();
		await expect( page.locator( '.baton-studio__header' ) ).toBeVisible();

		// Attempting to save without a title shows validation feedback and focuses title input.
		await page.getByRole( 'button', { name: 'Save', exact: true } ).click();
		await expectSnackbar( page, /Title is required/ );
		await expect( page.locator( '#workflow_title' ) ).toBeFocused();

		// Enter title, set description in Inspector → Workflow, and pick an ability on Step 1.
		await page.fill( '#workflow_title', 'Site Audit Workflow' );
		await ensureInspectorOpen( page );
		await page.getByRole( 'tab', { name: 'Workflow' } ).click();
		await page
			.getByLabel( 'Description' )
			.fill( 'Collects basic WordPress site metadata.' );

		// Select Step 1 node and assign core/get-site-info.
		await page
			.locator( '[data-node-id]:not([data-node-id="input"])' )
			.first()
			.click();
		await page
			.locator( 'aside.baton-studio-inspector select.baton-ability-select' )
			.selectOption( 'core/get-site-info' );

		// Save via REST without page reload.
		await page.getByRole( 'button', { name: 'Save', exact: true } ).click();
		await expectSnackbar( page, 'Workflow saved.' );

		// URL transitions to edit mode with workflow_id and dirty indicator clears.
		await expect( page ).toHaveURL( /action=edit&workflow_id=\d+/ );
		const workflowId = new URL( page.url() ).searchParams.get(
			'workflow_id'
		);
		expect( workflowId ).toBeTruthy();
		await expect(
			page.locator( '.baton-studio__dirty-indicator' )
		).toHaveCount( 0 );

		// Registered ability slug appears in Inspector → Workflow tab.
		await page.getByRole( 'tab', { name: 'Workflow' } ).click();
		await expect( page.locator( 'aside.baton-studio-inspector' ) ).toContainText(
			`baton/workflow-${ workflowId }`
		);

		// Reload the edit screen and confirm state persisted in the database.
		await page.reload( { waitUntil: 'domcontentloaded' } );
		await expect( page.locator( '#workflow_title' ) ).toHaveValue(
			'Site Audit Workflow'
		);
		await ensureInspectorOpen( page );
		await page.getByRole( 'tab', { name: 'Workflow' } ).click();
		await expect( page.getByLabel( 'Description' ) ).toHaveValue(
			'Collects basic WordPress site metadata.'
		);
		await page
			.locator( '[data-node-id]:not([data-node-id="input"])' )
			.first()
			.click();
		await expect(
			page.locator(
				'aside.baton-studio-inspector select.baton-ability-select'
			)
		).toHaveValue( 'core/get-site-info' );

		// Seed a second workflow so search filtering is meaningfully tested.
		await saveWorkflowViaRest( page, {
			workflow_title: 'Nightly Cleanup Job',
			workflow_excerpt: 'Second workflow for search check.',
			workflow_definition: {
				initial_input: {},
				steps: [
					{
						id: 's-clean1',
						ability: 'baton-test/echo',
						input: {},
					},
				],
				edges: [ { source: 'input', target: 's-clean1' } ],
			},
		} );

		// Return to Tools → Baton list screen via the top-bar Back link.
		await page.getByRole( 'link', { name: 'Back to workflows' } ).click();
		await expect( page.locator( '.baton-wrap--list' ) ).toBeVisible();
		await expect(
			page.getByRole( 'link', { name: 'Site Audit Workflow' } )
		).toBeVisible();
		await expect(
			page.getByRole( 'link', { name: 'Nightly Cleanup Job' } )
		).toBeVisible();

		// Search filters the list table.
		await page.fill( '#workflow-search-input', 'Site Audit' );
		await page.click( '#search-submit' );
		await expect(
			page.getByRole( 'link', { name: 'Site Audit Workflow' } )
		).toBeVisible();
		await expect(
			page.getByRole( 'link', { name: 'Nightly Cleanup Job' } )
		).toHaveCount( 0 );

		// Open Site Audit Workflow and delete it via Inspector → Danger Zone.
		await page
			.getByRole( 'link', { name: 'Site Audit Workflow' } )
			.click();
		await expect( page.locator( '.baton-studio__header' ) ).toBeVisible();
		await ensureInspectorOpen( page );
		await page.getByRole( 'tab', { name: 'Workflow' } ).click();
		await page
			.locator( 'aside.baton-studio-inspector' )
			.getByRole( 'button', { name: /Danger Zone/ } )
			.click();
		await page
			.getByRole( 'button', { name: 'Delete workflow' } )
			.click();
		await page.getByRole( 'link', { name: 'Confirm delete' } ).click();

		// Redirected back to list with confirmation notice and workflow removed.
		await expect( page.locator( '.baton-wrap--list' ) ).toBeVisible();
		await expect( page.locator( '.notice-success' ) ).toContainText(
			'Workflow deleted.'
		);
		await expect(
			page.getByRole( 'link', { name: 'Site Audit Workflow' } )
		).toHaveCount( 0 );
		await expect(
			page.getByRole( 'link', { name: 'Nightly Cleanup Job' } )
		).toBeVisible();
	} );
} );
