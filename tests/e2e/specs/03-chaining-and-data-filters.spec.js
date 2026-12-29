const {
	test,
	expect,
	resetBatonData,
	openNewWorkflow,
	expectSnackbar,
	ensureInserterOpen,
	ensureInspectorOpen,
	ensureConsoleOpen,
} = require( '../helpers/wp' );

test.describe( '03 · Multi-step chaining, Data Filters & Per-run test input override', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test(
		'chains nested outputs via Data Filter pickers and executes with Console trace',
		{ tag: '@smoke' },
		async ( { page } ) => {
		await openNewWorkflow( page, 'node' );
		await page.fill( '#workflow_title', 'Order Data Filter Pipeline' );

		const stepNodes = page.locator(
			'[data-node-id]:not([data-node-id="input"])'
		);

		// Configure Step 1: Order Producer.
		await stepNodes.first().click();
		await ensureInspectorOpen( page );
		await page
			.locator( 'aside.baton-studio-inspector select.baton-ability-select' )
			.selectOption( 'baton-test/order-producer' );

		// Quick-add Step 2: Order Consumer while Step 1 is selected (auto-wires Step 1 → Step 2).
		await ensureInserterOpen( page );
		await page.getByLabel( 'Filter abilities' ).fill( 'Order Consumer' );
		await page
			.locator( 'aside.baton-canvas-palette .baton-palette-item' )
			.filter( { hasText: 'Order Consumer' } )
			.first()
			.click();
		await expect( stepNodes ).toHaveCount( 2 );

		// Click the edge chip between Step 1 and Step 2 to configure the Data Filter.
		const stepEdgeChip = page.locator( '.baton-edge-chip' ).nth( 1 );
		await expect( stepEdgeChip ).toBeVisible();
		await stepEdgeChip.click();

		// Open the expanded Data Filter modal so we verify full modal + FieldPathPicker UX.
		const inspector = page.locator( 'aside.baton-studio-inspector' );
		await inspector.getByRole( 'button', { name: 'Expand…' } ).click();
		const modal = page.getByRole( 'dialog' );
		await expect( modal ).toBeVisible();
		await expect( modal ).toContainText( /Configure data filter/ );

		// Row 1: map order.customer.email -> customer_email via FieldPathPicker tree.
		await modal.getByRole( 'button', { name: 'Add mapping row' } ).click();
		const row1 = modal.locator( '.baton-mapping-row' ).first();
		await row1
			.locator( 'button.baton-field-picker__trigger' )
			.first()
			.click();
		const popover = page.locator( '.baton-token-picker__popover' );
		await expect( popover ).toBeVisible();
		// Expand order -> customer -> click email leaf.
		const searchField = popover.locator( '.baton-token-picker__search' );
		if ( await searchField.isVisible() ) {
			await searchField.fill( 'email' );
		}
		await popover
			.locator( '.baton-token-tree__leaf' )
			.filter( { hasText: 'email' } )
			.first()
			.click();

		// Select target customer_email.
		await row1
			.locator( 'button.baton-field-picker__trigger' )
			.nth( 1 )
			.click();
		await page
			.locator( '.baton-token-picker__popover .baton-token-tree__leaf' )
			.filter( { hasText: 'customer_email' } )
			.first()
			.click();

		// Row 2: map order.id -> order.id using Custom path fallback to exercise that path too.
		await modal.getByRole( 'button', { name: 'Add mapping row' } ).click();
		const row2 = modal.locator( '.baton-mapping-row' ).nth( 1 );
		await row2
			.locator( 'button.baton-field-picker__trigger' )
			.first()
			.click();
		await page
			.locator( '.baton-token-picker__popover .baton-token-picker__custom-toggle' )
			.click();
		await page.getByLabel( 'Custom dot path' ).fill( 'order.id' );
		await page
			.locator( '.baton-token-picker__popover' )
			.getByRole( 'button', { name: 'Use', exact: true } )
			.click();

		await row2
			.locator( 'button.baton-field-picker__trigger' )
			.nth( 1 )
			.click();
		await page
			.locator( '.baton-token-picker__popover .baton-token-picker__custom-toggle' )
			.click();
		await page.getByLabel( 'Custom dot path' ).fill( 'order.id' );
		await page
			.locator( '.baton-token-picker__popover' )
			.getByRole( 'button', { name: 'Use', exact: true } )
			.click();

		// Save inside the modal persists the workflow and closes the dialog.
		await modal.getByRole( 'button', { name: 'Save', exact: true } ).click();
		await expect( modal ).toBeHidden();
		await expectSnackbar( page, 'Workflow saved.' );

		// Run workflow and verify Console execution trace.
		await page.locator( '.baton-studio__run-btn' ).click();
		const consoleDrawer = page.locator( '#aw-run-panel' );
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-ok' )
		).toContainText( 'Workflow completed successfully.' );

		// Expand Step 2 in Console and confirm mapped nested fields reached Order Consumer.
		const step2Details = consoleDrawer
			.locator( 'details.baton-console__step' )
			.nth( 1 );
		await expect( step2Details ).toHaveClass( /is-ok/ );
		await step2Details.locator( 'summary' ).click();
		const step2Output = step2Details.getByLabel( 'Step 2 output JSON' );
		await expect( step2Output ).toContainText( 'buyer@example.com' );
		await expect( step2Output ).toContainText( '123' );
	} );

	test( 'supports Workflow Initial Input and per-run Test Input Override without mutating saved input', async ( {
		page,
	} ) => {
		await openNewWorkflow( page, 'node' );
		await page.fill( '#workflow_title', 'Input Override Check' );

		const step1 = page
			.locator( '[data-node-id]:not([data-node-id="input"])' )
			.first();
		await step1.click();
		await ensureInspectorOpen( page );
		await page
			.locator( 'aside.baton-studio-inspector select.baton-ability-select' )
			.selectOption( 'baton-test/echo' );

		// Wire Input -> Step 1 mapping: greeting -> greeting.
		await page.locator( '.baton-edge-chip' ).first().click();
		const inspector = page.locator( 'aside.baton-studio-inspector' );
		await inspector.getByRole( 'button', { name: '+ Add mapping' } ).click();
		const card = inspector
			.locator( '.baton-inspector__mapping-card' )
			.first();
		await card
			.locator( 'button.baton-field-picker__trigger' )
			.first()
			.click();
		await page
			.locator( '.baton-token-picker__popover .baton-token-picker__custom-toggle' )
			.click();
		await page.getByLabel( 'Custom dot path' ).fill( 'greeting' );
		await page
			.locator( '.baton-token-picker__popover' )
			.getByRole( 'button', { name: 'Use', exact: true } )
			.click();
		await card.getByPlaceholder( 'Entire input (leave blank)' ).fill( 'greeting' );

		// Set saved Workflow Initial Input on the input node.
		await page.locator( '[data-node-id="input"]' ).click();
		await inspector
			.getByLabel( 'Initial input (JSON)' )
			.fill( '{"greeting":"from-saved-workflow"}' );

		// Save & Run with saved initial input.
		await page.locator( '.baton-studio__run-btn' ).click();
		const consoleDrawer = page.locator( '#aw-run-panel' );
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-ok' )
		).toBeVisible();
		const step1Details = consoleDrawer
			.locator( 'details.baton-console__step' )
			.first();
		await step1Details.locator( 'summary' ).click();
		await expect(
			step1Details.getByLabel( 'Step 1 output JSON' )
		).toContainText( 'from-saved-workflow' );

		// Override the test input in Console and re-run.
		await ensureConsoleOpen( page );
		const overrideBox = consoleDrawer.getByLabel(
			'Test input JSON override'
		);
		await overrideBox.fill( '{"greeting":"from-override-only"}' );
		await expect(
			consoleDrawer.getByRole( 'button', {
				name: 'Reset to workflow input',
			} )
		).toBeVisible();
		await consoleDrawer
			.getByRole( 'button', { name: 'Run Workflow' } )
			.click();

		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-ok' )
		).toBeVisible();
		await expect(
			step1Details.getByLabel( 'Step 1 output JSON' )
		).toContainText( 'from-override-only' );

		// Saved initial input on the Workflow Input node remains untouched, and Reset restores it.
		await page.locator( '[data-node-id="input"]' ).click();
		await expect(
			inspector.getByLabel( 'Initial input (JSON)' )
		).toHaveValue( /from-saved-workflow/ );

		await consoleDrawer
			.getByRole( 'button', { name: 'Reset to workflow input' } )
			.click();
		await expect( overrideBox ).toHaveValue( /from-saved-workflow/ );
	} );
} );
