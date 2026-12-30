const {
	test,
	expect,
	resetBatonData,
	openNewWorkflow,
	expectSnackbar,
	ensureInserterOpen,
	ensureInspectorOpen,
} = require( '../helpers/wp' );

test.describe( '02 · Canvas & Stack Studio views, Inserter, Undo/Redo & Reordering', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test( 'adds steps from Inserter, supports Undo/Redo and zoom/auto-arrange, and syncs losslessly with Stack view', async ( {
		page,
	} ) => {
		await openNewWorkflow( page, 'node' );
		await page.fill( '#workflow_title', 'Studio Views Sync Test' );

		const stepNodes = page.locator(
			'[data-node-id]:not([data-node-id="input"])'
		);
		await expect( stepNodes ).toHaveCount( 1 );

		// Assign Echo to Step 1.
		await stepNodes.first().click();
		await ensureInspectorOpen( page );
		await page
			.locator( 'aside.baton-studio-inspector select.baton-ability-select' )
			.selectOption( 'baton-test/echo' );

		// Filter in the left Ability Inserter and click-to-add Multiply while Step 1 is selected.
		await ensureInserterOpen( page );
		const searchInput = page.getByLabel( 'Filter abilities' );
		await searchInput.fill( 'Multiply' );
		await page
			.locator( 'aside.baton-canvas-palette .baton-palette-item' )
			.filter( { hasText: 'Multiply' } )
			.first()
			.click();
		await expect( stepNodes ).toHaveCount( 2 );

		// Add a blank step via Options menu (⋮) → Add blank step.
		await page
			.getByRole( 'button', { name: 'View & canvas options' } )
			.click();
		await page
			.getByRole( 'menuitem', { name: 'Add blank step' } )
			.click();
		await expect( stepNodes ).toHaveCount( 3 );

		// Undo removes the blank step; Redo restores it.
		const undoBtn = page.getByRole( 'button', {
			name: /Undo/,
		} );
		const redoBtn = page.getByRole( 'button', {
			name: /Redo/,
		} );
		await expect( undoBtn ).toBeEnabled();
		await undoBtn.click();
		await expect( stepNodes ).toHaveCount( 2 );
		await expect( redoBtn ).toBeEnabled();
		await redoBtn.click();
		await expect( stepNodes ).toHaveCount( 3 );

		// Remove the extra blank step via Inspector so we have a clean 2-step chain.
		await stepNodes.nth( 2 ).click();
		await page.getByRole( 'button', { name: 'Remove step' } ).click();
		await expect( stepNodes ).toHaveCount( 2 );

		// Exercise Auto-arrange and Canvas zoom controls without errors.
		await page
			.getByRole( 'button', { name: 'View & canvas options' } )
			.click();
		await page
			.getByRole( 'menuitem', { name: 'Auto-arrange nodes' } )
			.click();

		const zoomGroup = page.getByRole( 'group', { name: 'Canvas zoom' } );
		const zoomReadout = zoomGroup.getByTitle( 'Reset zoom to 100%' );
		await zoomGroup.getByRole( 'button', { name: 'Zoom in' } ).click();
		await expect( zoomReadout ).not.toHaveText( '100%' );
		await zoomReadout.click();
		await expect( zoomReadout ).toHaveText( '100%' );
		await page
			.locator( '.baton-console__zoom-group' )
			.getByRole( 'button', { name: 'Arrange' } )
			.click();
		await page
			.locator( '.baton-console__zoom-group' )
			.getByRole( 'button', { name: 'Fit' } )
			.click();

		// Switch from Node canvas to Stack view via Options menu.
		await page
			.getByRole( 'button', { name: 'View & canvas options' } )
			.click();
		await page
			.getByRole( 'menuitemradio', { name: 'Stack view' } )
			.click();

		// Verify Stack view renders both steps with the exact same abilities.
		const stackCards = page.locator( '.baton-step-card' );
		await expect( stackCards ).toHaveCount( 2 );
		await expect(
			stackCards.nth( 0 ).locator( 'select.baton-ability-select' )
		).toHaveValue( 'baton-test/echo' );
		await expect(
			stackCards.nth( 1 ).locator( 'select.baton-ability-select' )
		).toHaveValue( 'baton-test/multiply' );

		// Reorder Step 2 up in Stack view.
		await stackCards
			.nth( 1 )
			.getByRole( 'button', { name: 'Move up' } )
			.click();
		await expect(
			stackCards.nth( 0 ).locator( 'select.baton-ability-select' )
		).toHaveValue( 'baton-test/multiply' );
		await expect(
			stackCards.nth( 1 ).locator( 'select.baton-ability-select' )
		).toHaveValue( 'baton-test/echo' );

		// Add a third step in Stack view and set Uppercase.
		await page.getByRole( 'button', { name: 'Add step' } ).click();
		await expect( stackCards ).toHaveCount( 3 );
		await stackCards
			.nth( 2 )
			.locator( 'select.baton-ability-select' )
			.selectOption( 'baton-test/uppercase' );

		// Save and reload without ?view= param to verify localStorage remembers Stack view.
		await page.getByRole( 'button', { name: 'Save', exact: true } ).click();
		await expectSnackbar( page, 'Workflow saved.' );

		const workflowId = new URL( page.url() ).searchParams.get(
			'workflow_id'
		);
		await page.goto(
			`/wp-admin/tools.php?page=baton&action=edit&workflow_id=${ workflowId }`,
			{ waitUntil: 'domcontentloaded' }
		);
		await expect( page.locator( '.baton-step-card' ) ).toHaveCount( 3 );

		// Switch back to Node canvas and verify all 3 steps are present.
		await page
			.getByRole( 'button', { name: 'View & canvas options' } )
			.click();
		await page
			.getByRole( 'menuitemradio', { name: 'Node canvas' } )
			.click();
		await expect( stepNodes ).toHaveCount( 3 );
	} );
} );
