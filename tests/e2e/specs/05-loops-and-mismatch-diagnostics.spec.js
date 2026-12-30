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

	test( 'drags an outer step into a Loop Container to adopt it and drags an inner step out to eject it', async ( {
		page,
	} ) => {
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'Drag Adopt & Eject Loop',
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
						label: 'Batch loop',
						loop: {
							source: 's-orders',
							path: 'orders',
						},
						steps: [
							{
								id: 's-process',
								ability: 'baton-test/process-order',
								input: { action: 'ship' },
							},
						],
						edges: [ { source: 'loop', target: 's-process' } ],
					},
					{
						id: 's-log',
						ability: 'baton/log',
						input: { message: 'hello' },
					},
				],
				edges: [
					{ source: 'input', target: 's-orders' },
					{ source: 's-orders', target: 'loop-orders' },
					{ source: 'loop-orders', target: 's-log' },
				],
			},
		} );

		await openEditWorkflow( page, saved.post_id, 'node' );
		await ensureInspectorOpen( page );

		const loopFrame = page.locator( '.baton-loop-frame' ).first();
		const outerLog = page.locator( '[data-node-id="s-log"]' );
		const inspector = page.locator( 'aside.baton-studio-inspector' );

		// Confirm Loop Container initially has 1 inner step.
		await loopFrame.locator( '.baton-loop-frame__header' ).click();
		await expect(
			inspector.locator( '.baton-loop-inspector__inner-row' )
		).toHaveCount( 1 );

		// Drag outer step s-log onto the Loop Container frame to adopt it.
		const logBox = await outerLog.boundingBox();
		const loopBox = await loopFrame.boundingBox();
		expect( logBox ).not.toBeNull();
		expect( loopBox ).not.toBeNull();

		await page.mouse.move(
			logBox.x + logBox.width / 2,
			logBox.y + logBox.height / 2
		);
		await page.mouse.down();
		await page.mouse.move(
			loopBox.x + loopBox.width / 2,
			loopBox.y + loopBox.height * 0.65,
			{ steps: 10 }
		);
		// Loop Container highlights as a drop target while hovering.
		await expect( loopFrame ).toHaveClass( /is-drop-target/ );
		await page.mouse.up();

		// Select the Loop Container again and confirm it now has 2 inner steps.
		await loopFrame.locator( '.baton-loop-frame__header' ).click();
		await expect(
			inspector.locator( '.baton-loop-inspector__inner-row' )
		).toHaveCount( 2 );

		// Drag inner step s-log clearly outside (>48px right of) the Loop Container to eject it.
		const adoptedLogBox = await outerLog.boundingBox();
		const expandedLoopBox = await loopFrame.boundingBox();
		expect( adoptedLogBox ).not.toBeNull();
		expect( expandedLoopBox ).not.toBeNull();

		await page.mouse.move(
			adoptedLogBox.x + adoptedLogBox.width / 2,
			adoptedLogBox.y + adoptedLogBox.height / 2
		);
		await page.mouse.down();
		await page.mouse.move(
			expandedLoopBox.x + expandedLoopBox.width + 180,
			adoptedLogBox.y + adoptedLogBox.height / 2,
			{ steps: 12 }
		);
		await page.mouse.up();

		// Loop Container is back to 1 inner step and s-log remains on the outer canvas.
		await loopFrame.locator( '.baton-loop-frame__header' ).click();
		await expect(
			inspector.locator( '.baton-loop-inspector__inner-row' )
		).toHaveCount( 1 );
		await expect( outerLog ).toBeVisible();
	} );
} );
