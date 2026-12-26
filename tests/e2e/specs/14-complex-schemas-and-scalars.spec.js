const {
	test,
	expect,
	wpCli,
	resetBatonData,
	openNewWorkflow,
	openEditWorkflow,
	saveWorkflowViaRest,
	ensureInspectorOpen,
} = require( '../helpers/wp' );

test.describe( '14 · Complex SchemaInputForm controls, scalar abilities, escaping & filter overrides', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test( 'edits nested objects, enum tokens, number arrays, >6 optional combobox, and escaped templates then executes cleanly', async ( {
		page,
	} ) => {
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'Complex Schema & Escaping',
			workflow_definition: {
				initial_input: { env: 'prod' },
				steps: [
					{
						id: 's-order',
						ability: 'baton-test/order-producer',
						input: {},
					},
					{
						id: 's-complex',
						ability: 'baton-test/complex-schema',
						input: {},
					},
				],
				edges: [
					{ source: 'input', target: 's-order' },
					{ source: 's-order', target: 's-complex' },
				],
			},
		} );

		await openEditWorkflow( page, saved.post_id, 'node' );
		await ensureInspectorOpen( page );

		// Select Step 2 (Complex Schema Echo).
		await page.locator( '[data-node-id="s-complex"]' ).click();
		const inspector = page.locator( 'aside.baton-studio-inspector' );

		// Required summary: combine multi-ancestor tokens (initial + step), escaped Baton token \{{initial.env}}, and untouched non-Baton braces {{keep-me}}.
		const summaryInput = inspector
			.locator( '.baton-schema-field' )
			.filter( { hasText: 'summary' } )
			.locator( 'input[type="text"], textarea' )
			.first();
		await summaryInput.fill(
			'{{initial.env}}:{{steps.s-order.order.status}} \\{{initial.env}} {{keep-me}}'
		);

		// Optional fields > 6 renders a ComboboxControl ("Add optional field").
		const optionalToggle = inspector.locator(
			'.baton-schema-optional__toggle'
		);
		if (
			( await optionalToggle.getAttribute( 'aria-expanded' ) ) !== 'true'
		) {
			await optionalToggle.click();
		}

		const optionalCombobox = inspector.getByRole( 'combobox', {
			name: 'Add optional field',
		} );
		await expect( optionalCombobox ).toBeVisible();

		// Add `tags` (enum[] FormTokenField), `scores` (integer[] array), and `author` (nested object).
		for ( const fieldName of [ 'tags', 'scores', 'author' ] ) {
			await optionalCombobox.click();
			await optionalCombobox.fill( fieldName );
			await page
				.getByRole( 'option', { name: new RegExp( fieldName, 'i' ) } )
				.first()
				.click();
		}

		// Populate `tags` FormTokenField with "urgent" and "vip", then close its suggestions popover.
		const tagsInput = inspector.locator(
			'.baton-schema-tokens input[type="text"]'
		);
		await tagsInput.fill( 'urgent' );
		await tagsInput.press( 'Enter' );
		await tagsInput.fill( 'vip' );
		await tagsInput.press( 'Enter' );
		await tagsInput.press( 'Escape' );
		await tagsInput.blur();

		// Populate `scores` repeatable number array with 10 and 25.
		const addItemBtn = inspector.getByRole( 'button', {
			name: '+ Add item',
		} );
		await addItemBtn.click();
		await inspector.getByLabel( 'Item 1' ).fill( '10' );
		await addItemBtn.click();
		await inspector.getByLabel( 'Item 2' ).fill( '25' );

		// Expand nested `author` object fieldset and set author.name.
		const authorGroup = inspector
			.locator( 'fieldset.baton-schema-group' )
			.filter( { hasText: 'author' } );
		await expect( authorGroup ).toBeVisible();
		const authorToggle = authorGroup.locator(
			'.baton-schema-group__toggle'
		);
		if (
			( await authorToggle.getAttribute( 'aria-expanded' ) ) !== 'true'
		) {
			await authorToggle.click();
		}
		await authorGroup
			.getByRole( 'button', { name: /\+?\s*name/i } )
			.click();
		await authorGroup
			.locator( '.baton-schema-field' )
			.filter( { hasText: 'name' } )
			.locator( 'input[type="text"], textarea' )
			.first()
			.fill( 'Grace' );

		// Save & Run and verify every complex type + escaped literal reached the ability intact.
		await page.locator( '.baton-studio__run-btn' ).click();
		const consoleDrawer = page.locator( '#aw-run-panel' );
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-ok' )
		).toContainText( 'Workflow completed successfully.' );

		const step2 = consoleDrawer
			.locator( 'details.baton-console__step' )
			.nth( 1 );
		await step2.locator( 'summary' ).click();
		const out = step2.getByLabel( 'Step 2 output JSON' );
		await expect( out ).toContainText(
			'"summary": "prod:processing {{initial.env}} {{keep-me}}"'
		);
		await expect( out ).toContainText( '"urgent"' );
		await expect( out ).toContainText( '"vip"' );
		await expect( out ).toContainText( '10' );
		await expect( out ).toContainText( '25' );
		await expect( out ).toContainText( '"name": "Grace"' );
	} );

	test( 'chains scalar abilities with readonly upstream source and flags static fields overridden by Data Filters', async ( {
		page,
	} ) => {
		// Step 1: Uppercase (scalar string input -> scalar string output)
		// Step 2: Append Tag (has static text + incoming Data Filter mapping `$ -> text`, triggering "Overridden by filter")
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'Scalar & Override Check',
			workflow_definition: {
				initial_input: {},
				steps: [
					{
						id: 's-up',
						ability: 'baton-test/uppercase',
						input: 'hello scalar',
					},
					{
						id: 's-tag',
						ability: 'baton-test/append-tag',
						input: {
							text: 'ignored static text',
							tag: 'scalar',
						},
						input_mappings: [
							{
								source: 's-up',
								path: '$',
								target: 'text',
							},
						],
					},
				],
				edges: [
					{ source: 'input', target: 's-up' },
					{ source: 's-up', target: 's-tag' },
				],
			},
		} );

		await openEditWorkflow( page, saved.post_id, 'node' );
		await ensureInspectorOpen( page );
		const inspector = page.locator( 'aside.baton-studio-inspector' );

		// Edge from scalar Step 1 displays readonly upstream source label.
		await page.locator( '.baton-edge-chip' ).nth( 1 ).click();
		await expect(
			inspector.locator( '.baton-mapping-readonly__value' )
		).toContainText( /Previous step output/ );

		// Step 2 shows "Overridden by filter" badge on `text`, and clicking explains precedence.
		await page.locator( '[data-node-id="s-tag"]' ).click();
		const overriddenBtn = inspector.locator(
			'button.baton-schema-badge--overridden'
		);
		await expect( overriddenBtn ).toBeVisible();
		await overriddenBtn.click();
		await expect(
			inspector.locator( 'p.baton-schema-field__warning' )
		).toContainText( /Overridden by Data Filter/ );

		// Running confirms the Data Filter value ("HELLO SCALAR") wins over static "ignored static text".
		await page.locator( '.baton-studio__run-btn' ).click();
		const consoleDrawer = page.locator( '#aw-run-panel' );
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-ok' )
		).toContainText( 'Workflow completed successfully.' );
		const step2 = consoleDrawer
			.locator( 'details.baton-console__step' )
			.nth( 1 );
		await step2.locator( 'summary' ).click();
		await expect(
			step2.getByLabel( 'Step 2 output JSON' )
		).toContainText( '"text": "HELLO SCALAR [scalar]"' );
	} );

	test( 'lazily hydrates thin ability schemas via /baton/v1/ability-detail when above eager threshold', async ( {
		page,
	} ) => {
		wpCli( [
			'eval',
			'wp_mkdir_p( WP_CONTENT_DIR . "/mu-plugins" ); ' +
				'file_put_contents( WP_CONTENT_DIR . "/mu-plugins/baton-e2e-lazy-limit.php", "<?php add_filter( \'baton_catalog_eager_hydrate_limit\', \'__return_zero\' );\n" );',
		] );

		try {
			await openNewWorkflow( page, 'node' );

			// Confirm the inline bootstrap emitted thin summaries (hydrated: false, no input_schema).
			const richBootstrap = await page.evaluate( () => {
				const raw = document.getElementById(
					'baton-abilities-data'
				)?.textContent;
				const list = raw ? JSON.parse( raw ) : [];
				return list.find( ( a ) => a.slug === 'baton-test/rich-form' );
			} );
			expect( richBootstrap ).toBeTruthy();
			expect( richBootstrap.hydrated ).toBe( false );
			expect( richBootstrap.input_schema ).toBeUndefined();

			// Select Step 1 and pick the thin ability; assert on-demand detail fetch fires and hydrates the form.
			const detailResponsePromise = page.waitForResponse(
				( res ) =>
					( res.url().includes( '/baton/v1/ability-detail' ) ||
						res.url().includes( 'ability-detail' ) ) &&
					res.status() === 200,
				{ timeout: 15_000 }
			);

			await page
				.locator( '[data-node-id]:not([data-node-id="input"])' )
				.first()
				.click();
			await ensureInspectorOpen( page );
			const inspector = page.locator( 'aside.baton-studio-inspector' );
			await inspector
				.locator( 'select.baton-ability-select' )
				.selectOption( 'baton-test/rich-form' );

			const detailResponse = await detailResponsePromise;
			const detailJson = await detailResponse.json();
			expect( detailJson.slug ).toBe( 'baton-test/rich-form' );

			// Hydrated SchemaInputForm fields render and accept input cleanly.
			const titleInput = inspector
				.locator( '.baton-schema-field' )
				.filter( { hasText: 'title' } )
				.locator( 'input[type="text"], textarea' )
				.first();
			await expect( titleInput ).toBeVisible();
			await titleInput.fill( 'Hydrated lazily' );
			await expect( titleInput ).toHaveValue( 'Hydrated lazily' );
		} finally {
			wpCli(
				[
					'eval',
					'@unlink( WP_CONTENT_DIR . "/mu-plugins/baton-e2e-lazy-limit.php" );',
				],
				{ allowFailure: true }
			);
		}
	} );
} );
