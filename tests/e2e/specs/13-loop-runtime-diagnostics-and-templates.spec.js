const {
	test,
	expect,
	resetBatonData,
	openNewWorkflow,
	openEditWorkflow,
	saveWorkflowViaRest,
	ensureInspectorOpen,
} = require( '../helpers/wp' );

test.describe( '13 · Loop Container runtime diagnostics, Each-item & string-template guided fixes', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test( 'diagnoses an unfixed Loop Container mismatch on a failed run in Console, navigates to Data Filter, fixes it, and succeeds on re-run', async ( {
		page,
	} ) => {
		// Seed a workflow with an intentional Loop Container output mismatch:
		// Step 1: Orders Producer -> { orders: [{id: 101}, {id: 202}, {id: 303}] }
		// Step 2: Loop Container wrapping Process Order -> outputs { results: [{processed_id, status}, ...], ... }
		// Step 3: Rich Form Echo (requires title & priority; maps `status` directly without results.0. or results.*. prefix!)
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'Runtime Loop Failure Diagnostic',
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
						label: 'Verify orders',
						loop: {
							source: 's-orders',
							path: 'orders',
						},
						steps: [
							{
								id: 's-process',
								ability: 'baton-test/process-order',
								input: { action: 'verify' },
								input_mappings: [
									{
										source: 'loop',
										path: 'item.id',
										target: 'order_id',
									},
								],
							},
						],
						edges: [ { source: 'loop', target: 's-process' } ],
					},
					{
						id: 's-rich',
						ability: 'baton-test/rich-form',
						input: { priority: 5 },
						input_mappings: [
							{
								source: 'loop-orders',
								path: 'status',
								target: 'title',
							},
						],
					},
				],
				edges: [
					{ source: 'input', target: 's-orders' },
					{ source: 's-orders', target: 'loop-orders' },
					{ source: 'loop-orders', target: 's-rich' },
				],
			},
		} );

		await openEditWorkflow( page, saved.post_id, 'node' );

		// Run the broken workflow -> Step 3 fails with a structured runtime loop-mismatch diagnostic.
		await page.locator( '.baton-studio__run-btn' ).click();
		const consoleDrawer = page.locator( '#aw-run-panel' );
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-fail' )
		).toContainText( 'Workflow failed.' );

		const failedStep = consoleDrawer.locator(
			'details.baton-console__step.is-fail'
		);
		await expect( failedStep ).toHaveCount( 1 );
		await expect( failedStep ).toContainText( 'Update for loop' );

		// Follow the guided action directly from Console to the mismatched Data Filter in Inspector.
		await failedStep
			.getByRole( 'button', { name: /Update data filter/ } )
			.click();

		const inspector = page.locator( 'aside.baton-studio-inspector' );
		await expect( inspector ).toBeVisible();
		const statusNotice = inspector.getByRole( 'status' );
		await expect( statusNotice ).toBeVisible();
		await statusNotice.getByRole( 'button', { name: 'First item' } ).click();

		// Mapping rewrites to results.0.status and warning clears.
		await expect(
			inspector.locator( '.baton-inspector__mapping-card' ).first()
		).toContainText( 'results.0.status' );

		// Save & Run -> workflow now succeeds end-to-end.
		await page.locator( '.baton-studio__run-btn' ).click();
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-ok' )
		).toContainText( 'Workflow completed successfully.' );
		const step3 = consoleDrawer
			.locator( 'details.baton-console__step' )
			.nth( 2 );
		await step3.locator( 'summary' ).click();
		await expect(
			step3.getByLabel( 'Step 3 output JSON' )
		).toContainText( '"received_title": "verifyed"' );
	} );

	test( 'guides fixing string-template Loop Container mismatches with Each item and executes cleanly', async ( {
		page,
	} ) => {
		// Step 2 is a Loop Container; Step 3 references it via {{steps.loop-orders.processed_id}}.
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'Template Loop Container Fix',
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
						label: 'Ship orders',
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
						edges: [ { source: 'loop', target: 's-process' } ],
					},
					{
						id: 's-tag',
						ability: 'baton-test/append-tag',
						input: {
							text: 'IDs: {{steps.loop-orders.processed_id}}',
							tag: 'batch',
						},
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

		// Select Step 3 -> StepLoopWarning appears for the template token.
		await page.locator( '[data-node-id="s-tag"]' ).click();
		const inspector = page.locator( 'aside.baton-studio-inspector' );
		const stepWarning = inspector.locator( '.baton-step-loop-warning' );
		await expect( stepWarning ).toBeVisible();

		// Click "Each item" to rewrite {{steps.loop-orders.processed_id}} -> {{steps.loop-orders.results.*.processed_id}}.
		await stepWarning.getByRole( 'button', { name: 'Each item' } ).click();
		await expect( stepWarning ).toHaveCount( 0 );
		const textInput = inspector
			.locator( '.baton-schema-field' )
			.filter( { hasText: 'text' } )
			.locator( 'input[type="text"], textarea' )
			.first();
		await expect( textInput ).toHaveValue(
			/\{\{steps\.loop-orders\.results\.\*\.processed_id\}\}/
		);

		// Save & Run -> verify template interpolates all 3 processed IDs.
		await page.locator( '.baton-studio__run-btn' ).click();
		const consoleDrawer = page.locator( '#aw-run-panel' );
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-ok' )
		).toContainText( 'Workflow completed successfully.' );
		const step3 = consoleDrawer
			.locator( 'details.baton-console__step' )
			.nth( 2 );
		await step3.locator( 'summary' ).click();
		await expect(
			step3.getByLabel( 'Step 3 output JSON' )
		).toContainText( '101' );
		await expect(
			step3.getByLabel( 'Step 3 output JSON' )
		).toContainText( '202' );
		await expect(
			step3.getByLabel( 'Step 3 output JSON' )
		).toContainText( '303' );
	} );
} );
