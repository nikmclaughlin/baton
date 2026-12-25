const {
	test,
	expect,
	resetBatonData,
	openNewWorkflow,
	openEditWorkflow,
	saveWorkflowViaRest,
	ensureInspectorOpen,
} = require( '../helpers/wp' );

test.describe( '13 · Loop runtime diagnostics, Each-item & string-template guided fixes, and unlooping', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test( 'diagnoses an unfixed loop mismatch on a failed run in Console, navigates to Data Filter, fixes it, and succeeds on re-run', async ( {
		page,
	} ) => {
		// Seed a workflow with an intentional loop mismatch:
		// Step 1: Orders Producer -> { orders: [{id: 101}, {id: 202}, {id: 303}] }
		// Step 2: Process Order (looping on order_id -> outputs array of {processed_id, status})
		// Step 3: Rich Form Echo (requires title & priority; maps `status` directly without 0. or *. prefix!)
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
						id: 's-process',
						ability: 'baton-test/process-order',
						input: { action: 'verify' },
						loop: { field: 'order_id' },
						input_mappings: [
							{
								source: 's-orders',
								path: 'orders.*.id',
								target: 'order_id',
							},
						],
					},
					{
						id: 's-rich',
						ability: 'baton-test/rich-form',
						input: { priority: 5 },
						input_mappings: [
							{
								source: 's-process',
								path: 'status',
								target: 'title',
							},
						],
					},
				],
				edges: [
					{ source: 'input', target: 's-orders' },
					{ source: 's-orders', target: 's-process' },
					{ source: 's-process', target: 's-rich' },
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

		// Mapping rewrites to 0.status and warning clears.
		await expect(
			inspector.locator( '.baton-inspector__mapping-card' ).first()
		).toContainText( '0.status' );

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

	test( 'guides fixing string-template loop mismatches with Each item and reversing them with Use single result when unlooping', async ( {
		page,
	} ) => {
		// Step 2 loops; Step 3 references Step 2 via a {{steps.s-process.processed_id}} string template.
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'Template Loop & Unloop Fix',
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
						loop: { field: 'order_id' },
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
						input: {
							text: 'IDs: {{steps.s-process.processed_id}}',
							tag: 'batch',
						},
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

		// Select Step 3 -> StepLoopWarning appears for the template token.
		await page.locator( '[data-node-id="s-tag"]' ).click();
		const inspector = page.locator( 'aside.baton-studio-inspector' );
		const stepWarning = inspector.locator( '.baton-step-loop-warning' );
		await expect( stepWarning ).toBeVisible();

		// Click "Each item" to rewrite {{steps.s-process.processed_id}} -> {{steps.s-process.*.processed_id}}.
		await stepWarning.getByRole( 'button', { name: 'Each item' } ).click();
		await expect( stepWarning ).toHaveCount( 0 );
		const textInput = inspector
			.locator( '.baton-schema-field' )
			.filter( { hasText: 'text' } )
			.locator( 'input[type="text"], textarea' )
			.first();
		await expect( textInput ).toHaveValue(
			/\{\{steps\.s-process\.\*\.processed_id\}\}/
		);

		// Now turn the loop OFF on Step 2 -> LoopPanel warns that Step 3 needs updating.
		await page.locator( '[data-node-id="s-process"]' ).click();
		const loopPanelToggle = inspector.getByRole( 'button', {
			name: /^Loop \(Active\)/,
		} );
		await expect( loopPanelToggle ).toBeVisible();
		if (
			( await loopPanelToggle.getAttribute( 'aria-expanded' ) ) !== 'true'
		) {
			await loopPanelToggle.click();
		}
		await inspector.getByRole( 'button', { name: 'Remove loop' } ).click();

		const jumpToStep3 = inspector.getByRole( 'button', {
			name: /Update Step 3/,
		} );
		await expect( jumpToStep3 ).toBeVisible();
		await jumpToStep3.click();

		// StepLoopWarning now offers "Use single result" to strip the stale `*.` prefix.
		await expect( stepWarning ).toBeVisible();
		await stepWarning
			.getByRole( 'button', { name: 'Use single result' } )
			.click();
		await expect( stepWarning ).toHaveCount( 0 );
		await expect( textInput ).toHaveValue(
			/\{\{steps\.s-process\.processed_id\}\}/
		);
	} );
} );
