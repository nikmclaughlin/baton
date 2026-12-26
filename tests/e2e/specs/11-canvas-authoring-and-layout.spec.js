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

	test( 'persists pointer-dragged node coordinates at non-100% zoom and coalesces step input Undo/Redo', async ( {
		page,
	} ) => {
		await openNewWorkflow( page, 'node' );
		await page.fill( '#workflow_title', 'Zoom Drag & Undo Check' );

		const step1 = page
			.locator( '[data-node-id]:not([data-node-id="input"])' )
			.first();
		const step1Id = await step1.getAttribute( 'data-node-id' );

		// Assign Rich Form Echo so SchemaInputForm renders an editable title input.
		await step1.click();
		await ensureInspectorOpen( page );
		const inspector = page.locator( 'aside.baton-studio-inspector' );
		await inspector
			.locator( 'select.baton-ability-select' )
			.selectOption( 'baton-test/rich-form' );

		// Zoom out below 100% before pointer-dragging the node.
		const zoomGroup = page.getByRole( 'group', { name: 'Canvas zoom' } );
		const zoomReadout = zoomGroup.getByTitle( 'Reset zoom to 100%' );
		await zoomGroup.getByRole( 'button', { name: 'Zoom out' } ).click();
		await zoomGroup.getByRole( 'button', { name: 'Zoom out' } ).click();
		await expect( zoomReadout ).not.toHaveText( '100%' );
		const zoomText = await zoomReadout.textContent();
		const zoomScale = parseFloat( zoomText || '100' ) / 100;
		expect( zoomScale ).toBeLessThan( 1 );

		const beforePos = await step1.evaluate( ( el ) => ( {
			left: parseFloat( el.style.left ),
			top: parseFloat( el.style.top ),
		} ) );
		const box = await step1.boundingBox();
		expect( box ).toBeTruthy();

		// Pointer-drag Step 1 across the zoomed canvas and release.
		const screenDx = 96;
		const screenDy = 64;
		await page.mouse.move( box.x + box.width / 2, box.y + box.height / 2 );
		await page.mouse.down();
		await page.mouse.move(
			box.x + box.width / 2 + screenDx,
			box.y + box.height / 2 + screenDy,
			{ steps: 8 }
		);
		await page.mouse.up();

		const afterDrag = await step1.evaluate( ( el ) => ( {
			left: parseFloat( el.style.left ),
			top: parseFloat( el.style.top ),
			transform: el.style.transform || '',
		} ) );
		expect( afterDrag.transform ).toBe( '' );
		expect( afterDrag.left - beforePos.left ).toBeGreaterThan( screenDx );
		expect( afterDrag.top - beforePos.top ).toBeGreaterThan( screenDy );

		// Type into SchemaInputForm title field and verify Undo/Redo cleanly reverts & restores.
		const titleInput = inspector
			.locator( '.baton-schema-field' )
			.filter( { hasText: 'title' } )
			.locator( 'input[type="text"], textarea' )
			.first();
		await titleInput.click();
		await titleInput.pressSequentially( 'Phase 4 Draft' );
		await expect( titleInput ).toHaveValue( 'Phase 4 Draft' );

		const undoBtn = page.getByRole( 'button', { name: /Undo/ } );
		const redoBtn = page.getByRole( 'button', { name: /Redo/ } );
		await expect( undoBtn ).toBeEnabled();
		await undoBtn.click();
		await expect( titleInput ).toHaveValue( '' );
		await expect( redoBtn ).toBeEnabled();
		await redoBtn.click();
		await expect( titleInput ).toHaveValue( 'Phase 4 Draft' );

		// Save and reload -> verify zoom-scaled drag coordinates persisted cleanly.
		await page.getByRole( 'button', { name: 'Save', exact: true } ).click();
		await expectSnackbar( page, 'Workflow saved.' );

		await page.reload( { waitUntil: 'domcontentloaded' } );
		await expect( page.locator( '.baton-studio__header' ) ).toBeVisible();
		const reloadedStep1 = page.locator( `[data-node-id="${ step1Id }"]` );
		await expect( reloadedStep1 ).toBeVisible();
		const reloadedPos = await reloadedStep1.evaluate( ( el ) => ( {
			left: parseFloat( el.style.left ),
			top: parseFloat( el.style.top ),
		} ) );
		expect( Math.round( reloadedPos.left ) ).toBe(
			Math.round( afterDrag.left )
		);
		expect( Math.round( reloadedPos.top ) ).toBe(
			Math.round( afterDrag.top )
		);
	} );
} );
