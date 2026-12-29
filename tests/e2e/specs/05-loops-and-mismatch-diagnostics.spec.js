const {
	test,
	expect,
	resetBatonData,
	openNewWorkflow,
	openEditWorkflow,
	saveWorkflowViaRest,
	ensureInspectorOpen,
} = require( '../helpers/wp' );

test.describe( '05 · Array loops, wildcard mapping & loop-mismatch guided fixes', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test(
		'runs a looped step over an upstream array and guides fixing a downstream loop mismatch',
		{ tag: '@smoke' },
		async ( { page } ) => {
		// Seed a 3-step linear workflow:
		// Step 1: Orders Producer -> outputs { orders: [{id: 101}, {id: 202}, {id: 303}], total: 3 }
		// Step 2: Process Order (initially NOT looped, mapped orders.*.id -> order_id)
		// Step 3: Append Tag (mapped processed_id -> text, which becomes mismatched once Step 2 loops!)
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'Loop & Mismatch Guided Fix',
			workflow_definition: {
				initial_input: {},
				steps: [
					{
						id: 's-orders',
						ability: 'baton-test/orders-producer',
						input: {},
					},
					{
						id: 's-process',
						ability: 'baton-test/process-order',
						input: { action: 'ship' },
						input_mappings: [
							{
								source: 's-orders',
								path: 'orders.*.id',
								target: 'order_id',
							},
						],
					},
					{
						id: 's-tag',
						ability: 'baton-test/append-tag',
						input: { tag: 'done' },
						input_mappings: [
							{
								source: 's-process',
								path: 'processed_id',
								target: 'text',
							},
						],
					},
				],
				edges: [
					{ source: 'input', target: 's-orders' },
					{ source: 's-orders', target: 's-process' },
					{ source: 's-process', target: 's-tag' },
				],
			},
		} );

		await openEditWorkflow( page, saved.post_id, 'node' );
		await ensureInspectorOpen( page );

		// Select Step 2 (Process Order) and enable Loop over array -> order_id.
		await page.locator( '[data-node-id="s-process"]' ).click();
		const inspector = page.locator( 'aside.baton-studio-inspector' );
		await inspector
			.getByRole( 'button', { name: /^Loop/ } )
			.click();
		await inspector
			.locator( '.baton-loop-panel__toggle input[type="checkbox"]' )
			.check();

		// Pick "order_id" in the Iterate over FieldPathPicker.
		await inspector
			.locator( '.baton-loop-panel button.baton-field-picker__trigger' )
			.click();
		await page
			.locator( '.baton-token-picker__popover .baton-token-tree__leaf' )
			.filter( { hasText: 'order_id' } )
			.first()
			.click();

		// Loop-mismatch warning immediately surfaces in LoopPanel and links straight to Step 3's data filter.
		const fixLink = inspector.getByRole( 'button', {
			name: /Update data filter for Step 3/,
		} );
		await expect( fixLink ).toBeVisible();

		// Also verify the canvas edge between Step 2 and Step 3 shows the warning state.
		await expect(
			page.locator( '.baton-edge-chip--warn' ).first()
		).toBeVisible();

		// Follow the guided link to the mismatched Data Filter.
		await fixLink.click();

		// Guided fix notice offers "First item" and "Each item".
		const mismatchStatus = inspector.getByRole( 'status' );
		await expect( mismatchStatus ).toBeVisible();
		await expect(
			mismatchStatus.getByRole( 'button', { name: 'First item' } )
		).toBeVisible();
		await expect(
			mismatchStatus.getByRole( 'button', { name: 'Each item' } )
		).toBeVisible();

		// Click "First item" to rewrite processed_id -> 0.processed_id.
		await mismatchStatus
			.getByRole( 'button', { name: 'First item' } )
			.click();

		// Warning clears and mapping updates to 0.processed_id.
		await expect(
			inspector.locator( '.baton-inspector__mapping-card' ).first()
		).toContainText( '0.processed_id' );
		await expect( page.locator( '.baton-edge-chip--warn' ) ).toHaveCount(
			0
		);

		// Save & Run — verify Step 2 loops 3x and Step 3 receives the first processed order ID (101).
		await page.locator( '.baton-studio__run-btn' ).click();
		const consoleDrawer = page.locator( '#aw-run-panel' );
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-ok' )
		).toContainText( 'Workflow completed successfully.' );

		const step2Details = consoleDrawer
			.locator( 'details.baton-console__step' )
			.nth( 1 );
		await expect( step2Details ).toContainText( /Loop 3/ );
		await step2Details.locator( 'summary' ).click();
		const step2Output = step2Details.getByLabel( 'Step 2 output JSON' );
		await expect( step2Output ).toContainText( '101' );
		await expect( step2Output ).toContainText( '202' );
		await expect( step2Output ).toContainText( '303' );

		const step3Details = consoleDrawer
			.locator( 'details.baton-console__step' )
			.nth( 2 );
		await step3Details.locator( 'summary' ).click();
		await expect(
			step3Details.getByLabel( 'Step 3 output JSON' )
		).toContainText( '101 [done]' );
	} );
} );
