const {
	test,
	expect,
	resetBatonData,
	resetTelemetryConsent,
	openWorkflowList,
	openNewWorkflow,
	saveWorkflowViaRest,
	ensureConsoleOpen,
} = require( '../helpers/wp' );

test.describe( '10 · Admin Command Palette execution & Telemetry Consent UI', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test( 'launches and auto-runs a workflow from the WordPress Command Palette and logs a Palette run', async ( {
		page,
	} ) => {
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'Palette Smoke Target',
			workflow_definition: {
				initial_input: {},
				steps: [
					{
						id: 's-pal',
						ability: 'baton-test/echo',
						input: { via: 'palette-test' },
					},
				],
				edges: [ { source: 'input', target: 's-pal' } ],
			},
		} );

		// Navigate to WP Dashboard where WP 6.9 loads Command Palette admin-wide.
		await page.goto( '/wp-admin/index.php', {
			waitUntil: 'domcontentloaded',
		} );

		// Wait until core/commands store is mounted. Because baton-palette.js
		// lazy-loads workflows only when the palette opens, no Baton workflow
		// commands should be registered while the palette is closed.
		await page.waitForFunction(
			() =>
				typeof window.wp?.data?.select( 'core/commands' )?.isOpen ===
				'function',
			null,
			{ timeout: 15_000 }
		);

		const registeredBeforeOpen = await page.evaluate( () => {
			const cmds =
				window.wp?.data?.select( 'core/commands' )?.getCommands?.() ||
				[];
			return cmds.filter( ( cmd ) =>
				String( cmd?.name || '' ).startsWith( 'baton/run-workflow-' )
			).length;
		} );
		expect( registeredBeforeOpen ).toBe( 0 );

		// Open Command Palette via keyboard shortcut (Cmd+K / Ctrl+K) to
		// trigger lazy loading of Baton workflow commands.
		await page.keyboard.press( 'ControlOrMeta+k' );
		const paletteInput = page
			.locator(
				'.commands-command-menu__container input[type="text"], [role="combobox"]'
			)
			.first();
		await expect( paletteInput ).toBeVisible();

		await page.waitForFunction(
			( commandName ) => {
				const store = window.wp?.data?.select( 'core/commands' );
				if ( ! store?.getCommands ) {
					return false;
				}
				return store
					.getCommands()
					.some( ( cmd ) => cmd.name === commandName );
			},
			`baton/run-workflow-${ saved.post_id }`,
			{ timeout: 15_000 }
		);

		await paletteInput.fill( 'Palette Smoke Target' );

		const commandOption = page
			.locator( '.commands-command-menu__container [role="option"]' )
			.filter( { hasText: 'Run workflow: Palette Smoke Target' } )
			.first();
		await expect( commandOption ).toBeVisible();
		await expect( commandOption ).toHaveAttribute(
			'aria-selected',
			'true'
		);

		// Pressing Enter runs the selected command and navigates to Baton's edit screen.
		await page.keyboard.press( 'Enter' );
		await page.waitForURL(
			new RegExp( `page=baton.*workflow_id=${ saved.post_id }` ),
			{ timeout: 30_000 }
		);

		// Console auto-opens and runs the workflow automatically.
		const consoleDrawer = page.locator( '#aw-run-panel' );
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-ok' )
		).toContainText( 'Workflow completed successfully.' );

		// Query flag baton_run=palette is stripped cleanly from the browser URL.
		expect( page.url() ).not.toContain( 'baton_run=palette' );

		// Palette run is logged in Saved Values & Logs tab.
		await consoleDrawer
			.getByRole( 'tab', { name: 'Saved Values & Logs' } )
			.click();
		const viewer = consoleDrawer.locator( '#baton-saved-values' );
		await expect( viewer.locator( 'details.baton-run' ) ).toHaveCount( 1 );
		await consoleDrawer
			.getByRole( 'button', { name: 'Expand all' } )
			.click();
		await expect( viewer ).toContainText( 'Palette run' );
		await expect( viewer ).toContainText( '"trigger": "palette"' );
	} );

	test( 'ignores direct GET ?baton_run=palette navigation without Command Palette nonce and intent (CSRF guard)', async ( {
		page,
	} ) => {
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'Palette CSRF Guard Target',
			workflow_definition: {
				initial_input: {},
				steps: [
					{
						id: 's-pal-csrf',
						ability: 'baton-test/echo',
						input: { via: 'csrf-probe' },
					},
				],
				edges: [ { source: 'input', target: 's-pal-csrf' } ],
			},
		} );

		// Simulate a cross-site GET link directly to ?baton_run=palette.
		await page.goto(
			`/wp-admin/tools.php?page=baton&action=edit&workflow_id=${ saved.post_id }&baton_run=palette`,
			{ waitUntil: 'domcontentloaded' }
		);
		await expect( page.locator( '.baton-studio__header' ) ).toBeVisible();

		// Query parameter is stripped, and NO run executes automatically.
		await page.waitForFunction(
			() => ! window.location.search.includes( 'baton_run=' ),
			null,
			{ timeout: 10_000 }
		);

		const consoleDrawer = page.locator( '#aw-run-panel' );
		await expect(
			consoleDrawer.locator( '.baton-console__summary.is-ok' )
		).toHaveCount( 0 );

		// Saved Values & Logs tab confirms zero Palette runs were recorded.
		await ensureConsoleOpen( page );
		await consoleDrawer
			.getByRole( 'tab', { name: 'Saved Values & Logs' } )
			.click();
		const viewer = consoleDrawer.locator( '#baton-saved-values' );
		await expect(
			consoleDrawer.locator( '.baton-console__saved-values' )
		).toBeVisible();
		await expect( viewer ).toBeAttached();
		await expect( viewer.locator( 'details.baton-run' ) ).toHaveCount( 0 );
		await expect(
			viewer.locator( '.baton-runs-panel__empty' )
		).toBeAttached();
	} );

	test( 'displays Telemetry consent card strictly on the list screen and persists On/Off toggle', async ( {
		page,
	} ) => {
		resetTelemetryConsent();

		// List screen renders consent card and default-on Alpha footer toggle.
		await openWorkflowList( page );
		const consentCard = page.locator( '.baton-telemetry-notice--consent' );
		await expect( consentCard ).toBeVisible();
		await expect( consentCard ).toContainText(
			'Alpha telemetry is active.'
		);
		const footerToggle = page.locator( 'p.baton-telemetry-toggle' );
		await expect( footerToggle ).toContainText( 'Anonymous telemetry: On' );

		// Studio edit screen never renders the telemetry notice.
		await openNewWorkflow( page, 'node' );
		await expect( page.locator( '.baton-telemetry-notice' ) ).toHaveCount(
			0
		);

		// Back on list screen: click "Turn off" in the consent card.
		await openWorkflowList( page );
		await consentCard.getByRole( 'link', { name: 'Turn off' } ).click();
		await expect( consentCard ).toHaveCount( 0 );
		await expect( footerToggle ).toContainText(
			'Anonymous telemetry: Off'
		);

		// Reload confirms Off persists.
		await page.reload( { waitUntil: 'domcontentloaded' } );
		await expect( consentCard ).toHaveCount( 0 );
		await expect( footerToggle ).toContainText(
			'Anonymous telemetry: Off'
		);

		// Flip back On via the persistent footer link and confirm persistence.
		await footerToggle.getByRole( 'link', { name: 'Turn on' } ).click();
		await expect( footerToggle ).toContainText( 'Anonymous telemetry: On' );
		await page.reload( { waitUntil: 'domcontentloaded' } );
		await expect( footerToggle ).toContainText( 'Anonymous telemetry: On' );
	} );
} );
