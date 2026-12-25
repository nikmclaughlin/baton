const {
	test,
	expect,
	resetBatonData,
	openNewWorkflow,
	expectSnackbar,
	ensureInspectorOpen,
	connectCanvasNodes,
} = require( '../helpers/wp' );

test.describe( '11 · Canvas authoring, wiring/disconnects, keyboard controls, duplicate & layout persistence', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test( 'wires and disconnects edges, duplicates steps, nudges and persists node layout, and resets cleanly when deleting the last step', async ( {
		page,
	} ) => {
		await openNewWorkflow( page, 'node' );
		await page.fill( '#workflow_title', 'Canvas Authoring Check' );

		const stepNodes = page.locator(
			'[data-node-id]:not([data-node-id="input"])'
		);
		await expect( stepNodes ).toHaveCount( 1 );

		// Assign Order Producer to Step 1.
		const step1 = stepNodes.first();
		const step1Id = await step1.getAttribute( 'data-node-id' );
		await step1.click();
		await ensureInspectorOpen( page );
		const inspector = page.locator( 'aside.baton-studio-inspector' );
		await inspector
			.locator( 'select.baton-ability-select' )
			.selectOption( 'baton-test/order-producer' );

		// Duplicate Step 1 via Inspector -> produces a disconnected clone selected on canvas.
		await inspector.getByRole( 'button', { name: 'Duplicate' } ).click();
		await expect( stepNodes ).toHaveCount( 2 );

		const step2 = stepNodes.nth( 1 );
		const step2Id = await step2.getAttribute( 'data-node-id' );
		expect( step2Id ).not.toBe( step1Id );

		// Change Step 2's ability to Echo.
		await inspector
			.locator( 'select.baton-ability-select' )
			.selectOption( 'baton-test/echo' );

		// Auto-arrange nodes so duplicated Step 2 sits cleanly beside Step 1 (not overlapping its ports),
		// then pointer-drag a new forward edge from Step 1 -> Step 2 on the canvas.
		await page
			.getByRole( 'button', { name: 'View & canvas options' } )
			.click();
		await page
			.getByRole( 'menuitem', { name: 'Auto-arrange nodes' } )
			.click();
		await page
			.locator( '.baton-console__zoom-group' )
			.getByRole( 'button', { name: 'Fit' } )
			.click();
		await expect( page.locator( '.baton-edge-chip' ) ).toHaveCount( 1 );
		await connectCanvasNodes( page, step1Id, step2Id );
		await expect( page.locator( '.baton-edge-chip' ) ).toHaveCount( 2 );

		// Move Step 2 using keyboard Alt+ArrowRight nudging and verify position shifts.
		const beforeStyle = await step2.evaluate( ( el ) => ( {
			left: parseFloat( el.style.left ),
			top: parseFloat( el.style.top ),
		} ) );
		await step2.focus();
		await page.keyboard.press( 'Shift+Alt+ArrowRight' );
		await page.keyboard.press( 'Shift+Alt+ArrowDown' );
		const afterNudge = await step2.evaluate( ( el ) => ( {
			left: parseFloat( el.style.left ),
			top: parseFloat( el.style.top ),
		} ) );
		expect( afterNudge.left ).toBeGreaterThan( beforeStyle.left );
		expect( afterNudge.top ).toBeGreaterThan( beforeStyle.top );

		// Save and reload -> verify custom nudged coordinates persisted in _baton_editor_layout.
		await page.getByRole( 'button', { name: 'Save', exact: true } ).click();
		await expectSnackbar( page, 'Workflow saved.' );

		await page.reload( { waitUntil: 'domcontentloaded' } );
		await expect( page.locator( '.baton-studio__header' ) ).toBeVisible();
		const reloadedStep2 = page.locator( `[data-node-id="${ step2Id }"]` );
		await expect( reloadedStep2 ).toBeVisible();
		const reloadedPos = await reloadedStep2.evaluate( ( el ) => ( {
			left: parseFloat( el.style.left ),
			top: parseFloat( el.style.top ),
		} ) );
		expect( Math.round( reloadedPos.left ) ).toBe(
			Math.round( afterNudge.left )
		);
		expect( Math.round( reloadedPos.top ) ).toBe(
			Math.round( afterNudge.top )
		);

		// Disconnect the Step 1 -> Step 2 edge via Inspector "Disconnect wire".
		await page.locator( '.baton-edge-chip' ).nth( 1 ).click();
		await ensureInspectorOpen( page );
		await inspector
			.getByRole( 'button', { name: 'Disconnect wire' } )
			.click();
		await expect( page.locator( '.baton-edge-chip' ) ).toHaveCount( 1 );

		// Re-connect Step 1 -> Step 2, then disconnect via edge hover × button.
		await connectCanvasNodes( page, step1Id, step2Id );
		await expect( page.locator( '.baton-edge-chip' ) ).toHaveCount( 2 );
		const edge2Wrap = page
			.locator( '.baton-freeform__edge-chip-wrap' )
			.nth( 1 );
		await edge2Wrap.hover();
		await edge2Wrap
			.getByRole( 'button', { name: 'Disconnect edge' } )
			.click();
		await expect( page.locator( '.baton-edge-chip' ) ).toHaveCount( 1 );

		// Keyboard Delete on Workflow Input node never deletes it.
		await page.locator( '[data-node-id="input"]' ).click();
		await page.keyboard.press( 'Delete' );
		await expect( page.locator( '[data-node-id="input"]' ) ).toHaveCount(
			1
		);

		// Keyboard Delete removes Step 2; deleting the last remaining step (Step 1) resets to a fresh blank step.
		await reloadedStep2.click();
		await page.keyboard.press( 'Delete' );
		await expect( stepNodes ).toHaveCount( 1 );

		await page.locator( `[data-node-id="${ step1Id }"]` ).click();
		await page.keyboard.press( 'Delete' );
		await expect( stepNodes ).toHaveCount( 1 );
		const replacementId = await stepNodes
			.first()
			.getAttribute( 'data-node-id' );
		expect( replacementId ).not.toBe( step1Id );
		await expect( page.locator( '.baton-edge-chip' ) ).toHaveCount( 1 );
	} );
} );
