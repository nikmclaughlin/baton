const {
	test,
	expect,
	resetBatonData,
	openNewWorkflow,
	openEditWorkflow,
	saveWorkflowViaRest,
	expectSnackbar,
	connectCanvasNodes,
} = require( '../helpers/wp' );

test.describe( '06 · Structural DAG (fan-out / fan-in), cycle guard & branched Stack view', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test(
		'blocks cycle wiring on canvas, executes a diamond DAG, and opens edge-scoped filters in branched Stack view',
		{ tag: '@smoke' },
		async ( { page } ) => {
		// Seed a diamond DAG:
		// input -> s-root (order-producer)
		//   s-root -> s-left  (append-tag: text=order.status, tag='left')
		//   s-root -> s-right (append-tag: text=order.customer.name, tag='right')
		//   s-left + s-right -> s-join (echo: left=text, right=text)
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'Diamond DAG Pipeline',
			workflow_definition: {
				initial_input: {},
				steps: [
					{
						id: 's-root',
						ability: 'baton-test/order-producer',
						input: {},
					},
					{
						id: 's-left',
						ability: 'baton-test/append-tag',
						input: { tag: 'left' },
						input_mappings: [
							{
								source: 's-root',
								path: 'order.status',
								target: 'text',
							},
						],
					},
					{
						id: 's-right',
						ability: 'baton-test/append-tag',
						input: { tag: 'right' },
						input_mappings: [
							{
								source: 's-root',
								path: 'order.customer.name',
								target: 'text',
							},
						],
					},
					{
						id: 's-join',
						ability: 'baton-test/echo',
						input: {},
						input_mappings: [
							{
								source: 's-left',
								path: 'text',
								target: 'left_branch',
							},
							{
								source: 's-right',
								path: 'text',
								target: 'right_branch',
							},
						],
					},
				],
				edges: [
					{ source: 'input', target: 's-root' },
					{ source: 's-root', target: 's-left' },
					{ source: 's-root', target: 's-right' },
					{ source: 's-left', target: 's-join' },
					{ source: 's-right', target: 's-join' },
				],
			},
		} );

		await openEditWorkflow( page, saved.post_id, 'node' );
		await expect(
			page.locator( '[data-node-id]:not([data-node-id="input"])' )
		).toHaveCount( 4 );

		// Fit canvas so all ports are comfortably in view before dragging.
		await page
			.locator( '.baton-console__zoom-group' )
			.getByRole( 'button', { name: 'Fit' } )
			.click();

		// Attempt to wire a backward cycle: s-left:out -> s-root:in.
		await connectCanvasNodes( page, 's-left', 's-root' );
		await expectSnackbar( page, /Cannot create a cycle/ );

		// Run the diamond DAG and confirm the fan-in sink receives outputs from BOTH branches.
		await page.locator( '.baton-studio__run-btn' ).click();
		const consoleDrawer = page.locator( '#aw-run-panel' );
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-ok' )
		).toContainText( 'Workflow completed successfully.' );

		const stepRows = consoleDrawer.locator( 'details.baton-console__step' );
		await expect( stepRows ).toHaveCount( 4 );

		const joinDetails = stepRows.nth( 3 );
		await joinDetails.locator( 'summary' ).click();
		const joinOutput = joinDetails.getByLabel( 'Step 4 output JSON' );
		await expect( joinOutput ).toContainText(
			'"left_branch": "processing [left]"'
		);
		await expect( joinOutput ).toContainText(
			'"right_branch": "Test Buyer [right]"'
		);

		// Switch to Stack view and verify branched DAG rendering & edge-scoped "From:" chips.
		await page
			.getByRole( 'button', { name: 'View & canvas options' } )
			.click();
		await page
			.getByRole( 'menuitemradio', { name: 'Stack view' } )
			.click();

		await expect(
			page
				.locator( '#baton-editor-root' )
				.getByText( 'Branched workflow (execution order)', {
					exact: true,
				} )
		).toBeVisible();
		await expect(
			page.getByRole( 'button', { name: 'Move up' } )
		).toHaveCount( 0 );

		// The fan-in card (4th card) has two incoming "From:" chips; clicking one opens an edge-scoped modal.
		const joinCard = page.locator( '.baton-step-card' ).nth( 3 );
		const sourceChips = joinCard.locator( '.baton-step-card__source-chip' );
		await expect( sourceChips ).toHaveCount( 2 );

		await sourceChips.first().click();
		const modal = page.getByRole( 'dialog' );
		await expect( modal ).toBeVisible();
		await expect( modal ).toContainText( /Configure data filter/ );
		// Only one parent's mapping (left_branch) is shown, not both.
		await expect( modal.locator( '.baton-mapping-row' ) ).toHaveCount( 1 );
		await modal.getByRole( 'button', { name: 'Done' } ).click();
		await expect( modal ).toBeHidden();
	} );
} );
