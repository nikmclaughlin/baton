const {
	test,
	expect,
	resetBatonData,
	openNewWorkflow,
	openEditWorkflow,
	saveWorkflowViaRest,
	ensureInspectorOpen,
} = require( '../helpers/wp' );

test.describe( '08 · Error diagnostics & nested workflow execution (baton/workflow-{id})', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test( 'reports failing step errors expanded in Console and halts downstream steps', async ( {
		page,
	} ) => {
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'Failing Pipeline Check',
			workflow_definition: {
				initial_input: {},
				steps: [
					{
						id: 's-fail',
						ability: 'baton-test/fail',
						input: {},
					},
					{
						id: 's-after',
						ability: 'baton-test/echo',
						input: { reached: true },
					},
				],
				edges: [
					{ source: 'input', target: 's-fail' },
					{ source: 's-fail', target: 's-after' },
				],
			},
		} );

		await openEditWorkflow( page, saved.post_id, 'node' );
		await page.locator( '.baton-studio__run-btn' ).click();

		const consoleDrawer = page.locator( '#aw-run-panel' );
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-fail' )
		).toContainText( 'Workflow failed.' );

		// Failing step opens automatically and displays the error message; downstream step did not execute.
		const failedStep = consoleDrawer.locator(
			'details.baton-console__step.is-fail'
		);
		await expect( failedStep ).toHaveCount( 1 );
		await expect( failedStep ).toHaveAttribute( 'open', '' );
		await expect( failedStep ).toContainText(
			'Ability intentionally failed.'
		);
		await expect(
			consoleDrawer.locator( 'details.baton-console__step' )
		).toHaveCount( 1 );
	} );

	test( 'registers a saved workflow as baton/workflow-{id} and executes it nested inside a parent workflow', async ( {
		page,
	} ) => {
		// Create and save the child workflow: multiplies `number` by 10.
		await openNewWorkflow( page, 'node' );
		const child = await saveWorkflowViaRest( page, {
			workflow_title: 'Child Multiply By Ten',
			workflow_definition: {
				initial_input: { number: 2 },
				steps: [
					{
						id: 's-mult',
						ability: 'baton-test/multiply',
						input: { factor: 10 },
						input_mappings: [
							{
								source: 'initial',
								path: 'number',
								target: 'number',
							},
						],
					},
				],
				edges: [ { source: 'input', target: 's-mult' } ],
			},
		} );

		const childAbilitySlug = `baton/workflow-${ child.post_id }`;

		// Navigate to a fresh New Workflow screen so WP's wp_abilities_api_init registers baton/workflow-{id}.
		await openNewWorkflow( page, 'node' );
		await page.fill( '#workflow_title', 'Parent Calls Child Workflow' );

		const step1 = page
			.locator( '[data-node-id]:not([data-node-id="input"])' )
			.first();
		await step1.click();
		await ensureInspectorOpen( page );

		// Child workflow ability appears in the ability selector and can be chosen.
		const abilitySelect = page.locator(
			'aside.baton-studio-inspector select.baton-ability-select'
		);
		await expect(
			abilitySelect.locator( `option[value="${ childAbilitySlug }"]` )
		).toHaveCount( 1 );
		await abilitySelect.selectOption( childAbilitySlug );

		// Derived workflow input_schema exposes `number` in Form mode; add it and set 6.
		const inspector = page.locator( 'aside.baton-studio-inspector' );
		await inspector.getByRole( 'button', { name: 'Number' } ).click();
		await inspector
			.locator( '.baton-schema-field' )
			.filter( { hasText: /Number/i } )
			.locator( 'input' )
			.first()
			.fill( '6' );

		// Save & Run parent workflow and confirm nested child returned result: 60.
		await page.locator( '.baton-studio__run-btn' ).click();
		const consoleDrawer = page.locator( '#aw-run-panel' );
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-ok' )
		).toContainText( 'Workflow completed successfully.' );

		const step1Details = consoleDrawer
			.locator( 'details.baton-console__step' )
			.first();
		await step1Details.locator( 'summary' ).click();
		await expect(
			step1Details.getByLabel( 'Step 1 output JSON' )
		).toContainText( '"result": 60' );
	} );
} );
