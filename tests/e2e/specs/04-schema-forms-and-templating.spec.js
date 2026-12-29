const {
	test,
	expect,
	resetBatonData,
	openNewWorkflow,
	ensureInserterOpen,
	ensureInspectorOpen,
} = require( '../helpers/wp' );

test.describe( '04 · Schema-driven step input forms, string templating & wire-aware validation', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test(
		'validates missing required fields, inserts template tokens via FieldPathPicker, toggles Form/JSON, and interpolates at runtime',
		{ tag: '@smoke' },
		async ( { page } ) => {
		await openNewWorkflow( page, 'node' );
		await page.fill( '#workflow_title', 'Rich Form & Templating' );

		const stepNodes = page.locator(
			'[data-node-id]:not([data-node-id="input"])'
		);

		// Step 1: Order Producer (gives upstream order.customer.name & order.status).
		await stepNodes.first().click();
		await ensureInspectorOpen( page );
		await page
			.locator( 'aside.baton-studio-inspector select.baton-ability-select' )
			.selectOption( 'baton-test/order-producer' );

		// Step 2: Rich Form Echo (auto-wired from Step 1).
		await ensureInserterOpen( page );
		await page.getByLabel( 'Filter abilities' ).fill( 'Rich Form Echo' );
		await page
			.locator( 'aside.baton-canvas-palette .baton-palette-item' )
			.filter( { hasText: 'Rich Form Echo' } )
			.first()
			.click();
		await expect( stepNodes ).toHaveCount( 2 );

		// Select Step 2 and inspect the SchemaInputForm validation banner.
		await stepNodes.nth( 1 ).click();
		const inspector = page.locator( 'aside.baton-studio-inspector' );
		const validationBanner = inspector.locator(
			'.baton-schema-form__validation-banner'
		);
		await expect( validationBanner ).toBeVisible();
		await expect( validationBanner ).toContainText(
			/1 required field missing: title/
		);

		// Fill title with static prefix + Insert field token for order.customer.name.
		const titleInput = inspector
			.locator( '.baton-schema-field' )
			.filter( { hasText: 'title' } )
			.locator( 'input[type="text"], textarea' )
			.first();
		await titleInput.fill( 'Order for ' );

		await inspector
			.locator( '.baton-schema-field' )
			.filter( { hasText: 'title' } )
			.locator( 'button.baton-token-picker__trigger' )
			.click();
		const popover = page.locator( '.baton-token-picker__popover' );
		await expect( popover ).toBeVisible();
		const search = popover.locator( '.baton-token-picker__search' );
		if ( await search.isVisible() ) {
			await search.fill( 'name' );
		}
		await popover
			.locator( '.baton-token-tree__leaf' )
			.filter( { hasText: 'name' } )
			.first()
			.click();

		// Confirm template token inserted and Templated badge shown.
		await expect( titleInput ).toHaveValue(
			/Order for \{\{[^}]*order\.customer\.name\}\}/
		);
		await expect(
			inspector
				.locator( '.baton-schema-field' )
				.filter( { hasText: 'title' } )
		).toContainText( 'Templated' );

		// Fill required priority integer field; validation banner should disappear.
		await inspector
			.locator( '.baton-schema-field' )
			.filter( { hasText: 'priority' } )
			.locator( 'input[type="number"]' )
			.fill( '7' );
		await expect( validationBanner ).toHaveCount( 0 );

		// Reveal optional fields and configure channel (enum) + notify (boolean).
		await inspector.locator( '.baton-schema-optional__toggle' ).click();
		await inspector
			.getByRole( 'button', { name: /\+?\s*channel/i } )
			.click();
		await inspector
			.getByRole( 'button', { name: /\+?\s*notify/i } )
			.click();

		await inspector
			.locator( '.baton-schema-field' )
			.filter( { hasText: 'channel' } )
			.locator( 'select' )
			.selectOption( 'slack' );
		await inspector
			.locator( '.baton-schema-field' )
			.filter( { hasText: 'notify' } )
			.locator( 'input[type="checkbox"]' )
			.check();

		// Toggle to Raw JSON mode and verify lossless serialization + invalid JSON guard.
		const modeGroup = inspector.getByRole( 'group', {
			name: 'Static input editor mode',
		} );
		await modeGroup.getByRole( 'button', { name: 'Raw JSON' } ).click();
		const rawTextarea = inspector.getByLabel( 'JSON input' );
		await expect( rawTextarea ).toHaveValue( /"priority": 7/ );
		await expect( rawTextarea ).toHaveValue( /"channel": "slack"/ );
		await expect( rawTextarea ).toHaveValue( /"notify": true/ );

		const validJson = await rawTextarea.inputValue();
		await rawTextarea.fill( '{ invalid json' );
		await expect( inspector ).toContainText(
			/Invalid JSON — fix syntax to apply/
		);
		await expect(
			modeGroup.getByRole( 'button', { name: 'Form' } )
		).toBeDisabled();

		// Restore valid JSON and switch back to Form mode.
		await rawTextarea.fill( validJson );
		await expect(
			modeGroup.getByRole( 'button', { name: 'Form' } )
		).toBeEnabled();
		await modeGroup.getByRole( 'button', { name: 'Form' } ).click();

		// Save & Run — verify string template interpolated at runtime!
		await page.locator( '.baton-studio__run-btn' ).click();
		const consoleDrawer = page.locator( '#aw-run-panel' );
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-ok' )
		).toContainText( 'Workflow completed successfully.' );

		const step2Details = consoleDrawer
			.locator( 'details.baton-console__step' )
			.nth( 1 );
		await step2Details.locator( 'summary' ).click();
		const step2Output = step2Details.getByLabel( 'Step 2 output JSON' );
		await expect( step2Output ).toContainText(
			'"received_title": "Order for Test Buyer"'
		);
		await expect( step2Output ).toContainText( '"received_priority": 7' );
		await expect( step2Output ).toContainText(
			'"received_channel": "slack"'
		);
		await expect( step2Output ).toContainText( '"received_notify": true' );
	} );
} );
