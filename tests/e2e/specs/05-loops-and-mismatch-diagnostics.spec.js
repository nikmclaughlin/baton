const {
	test,
	expect,
	resetBatonData,
	openNewWorkflow,
	openEditWorkflow,
	saveWorkflowViaRest,
	ensureInspectorOpen,
} = require( '../helpers/wp' );

test.describe( '05 · Loop Containers, inner steps & loop-mismatch guided fixes', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test(
		'runs a Loop Container over an upstream array and guides fixing a downstream loop mismatch',
		{ tag: '@smoke' },
		async ( { page } ) => {
			// Seed a 3-step workflow with a Loop Container:
			// Step 1: Orders Producer -> outputs { orders: [{id: 101}, {id: 202}, {id: 303}], total: 3 }
			// Step 2: Loop Container iterating s-orders.orders -> inner Process Order (loop.item.id -> order_id)
			// Step 3: Append Tag (mapped processed_id directly without results.0. prefix -> triggers mismatch!)
			await openNewWorkflow( page, 'node' );
			const saved = await saveWorkflowViaRest( page, {
				workflow_title: 'Loop Container & Mismatch Guided Fix',
				workflow_definition: {
					initial_input: {},
					steps: [
						{
							id: 's-orders',
							ability: 'baton-test/orders-producer',
							input: {},
						},
						{
							id: 'loop-orders',
							type: 'loop',
							label: 'Process orders',
							loop: {
								source: 's-orders',
								path: 'orders',
							},
							steps: [
								{
									id: 's-process',
									ability: 'baton-test/process-order',
									input: { action: 'ship' },
									input_mappings: [
										{
											source: 'loop',
											path: 'item.id',
											target: 'order_id',
										},
									],
								},
							],
							edges: [
								{ source: 'loop', target: 's-process' },
							],
						},
						{
							id: 's-tag',
							ability: 'baton-test/append-tag',
							input: { tag: 'done' },
							input_mappings: [
								{
									source: 'loop-orders',
									path: 'processed_id',
									target: 'text',
								},
							],
						},
					],
					edges: [
						{ source: 'input', target: 's-orders' },
						{ source: 's-orders', target: 'loop-orders' },
						{ source: 'loop-orders', target: 's-tag' },
					],
				},
			} );

			await openEditWorkflow( page, saved.post_id, 'node' );
			await ensureInspectorOpen( page );

			// Canvas renders the Loop Container frame and its inner step node.
			const loopFrame = page.locator( '.baton-loop-frame' ).first();
			await expect( loopFrame ).toHaveCount( 1 );
			await expect(
				page.locator( '[data-node-id="s-process"]' )
			).toBeVisible();

			// Adding a step inside the Loop Container grows the frame and pushes
			// Step 3 (s-tag) down so it never overlaps the Loop Container.
			await loopFrame
				.getByRole( 'button', { name: '+ Add step' } )
				.click();
			await expect(
				page.locator( '.baton-compact-node--ability' )
			).toHaveCount( 4 );
			const loopBox = await loopFrame.boundingBox();
			const tagBox = await page
				.locator( '[data-node-id="s-tag"]' )
				.boundingBox();
			expect( loopBox ).not.toBeNull();
			expect( tagBox ).not.toBeNull();
			expect( tagBox.y ).toBeGreaterThan( loopBox.y + loopBox.height );

			// Undo restores the 1-inner-step Loop Container cleanly before the run check.
			await page.getByRole( 'button', { name: /Undo/ } ).click();
			await expect(
				page.locator( '.baton-compact-node--ability' )
			).toHaveCount( 3 );

			// Canvas edge between Loop Container and Step 3 shows the warning state.
			const warnChip = page.locator( '.baton-edge-chip--warn' ).first();
			await expect( warnChip ).toBeVisible();

			// Click the mismatched Data Filter edge chip to open the guided fix notice.
			await warnChip.click();

			const inspector = page.locator( 'aside.baton-studio-inspector' );
			const mismatchStatus = inspector.getByRole( 'status' );
			await expect( mismatchStatus ).toBeVisible();
			await expect(
				mismatchStatus.getByRole( 'button', { name: 'First item' } )
			).toBeVisible();
			await expect(
				mismatchStatus.getByRole( 'button', { name: 'Each item' } )
			).toBeVisible();

			// Click "First item" to rewrite processed_id -> results.0.processed_id.
			await mismatchStatus
				.getByRole( 'button', { name: 'First item' } )
				.click();

			// Warning clears and mapping updates to results.0.processed_id.
			await expect(
				inspector.locator( '.baton-inspector__mapping-card' ).first()
			).toContainText( 'results.0.processed_id' );
			await expect( page.locator( '.baton-edge-chip--warn' ) ).toHaveCount(
				0
			);

			// Save & Run — verify Loop Container runs 3 iterations and Step 3 receives the first processed order ID (101).
			await page.locator( '.baton-studio__run-btn' ).click();
			const consoleDrawer = page.locator( '#aw-run-panel' );
			await expect(
				consoleDrawer.locator( '.baton-console__summary.is-ok' )
			).toContainText( 'Workflow completed successfully.' );

			const step2Details = consoleDrawer
				.locator( 'details.baton-console__step' )
				.nth( 1 );
			await expect( step2Details ).toContainText( /3\/3 iter/ );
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
		}
	);
} );
