const {
	test,
	expect,
	wpCli,
	parseWpCliJson,
	resetBatonData,
	openNewWorkflow,
	openEditWorkflow,
	saveWorkflowViaRest,
	expectSnackbar,
	ensureInspectorOpen,
	ensureConsoleOpen,
} = require( '../helpers/wp' );

test.describe( '09 · External channels (REST API & WP-CLI opt-in gating, execution & audit logs)', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test( 'blocks unexposed REST/CLI runs by default, enables via External Channels toggles, executes both, logs runs, and re-gates on disable', async ( {
		page,
	} ) => {
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'External Channel Multiplier',
			workflow_definition: {
				initial_input: { number: 4 },
				steps: [
					{
						id: 's-mult',
						ability: 'baton-test/multiply',
						input: { factor: 3 },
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
			external_surfaces: [],
		} );

		const workflowId = saved.post_id;
		const restAbilityRunUrl = `/wp-json/wp-abilities/v1/abilities/baton/workflow-${ workflowId }/run`;

		await openEditWorkflow( page, workflowId, 'node' );
		const nonce = await page.evaluate( () => window.BatonEditor?.restNonce );
		expect( nonce ).toBeTruthy();

		// 1. Unexposed by default: REST returns 404, CLI rejects and omits from list.
		const unexposedRest = await page.request.post( restAbilityRunUrl, {
			headers: {
				'X-WP-Nonce': nonce,
				'Content-Type': 'application/json',
			},
			data: { input: { number: 7 } },
		} );
		expect( unexposedRest.status() ).toBe( 404 );

		const unexposedCli = wpCli(
			[ 'baton', 'run', String( workflowId ) ],
			{ allowFailure: true }
		);
		expect( unexposedCli.status ).not.toBe( 0 );

		// 2. Enable REST API and WP-CLI channels in Editor Inspector → Workflow → External Channels.
		await ensureInspectorOpen( page );
		const inspector = page.locator( 'aside.baton-studio-inspector' );
		await inspector.getByRole( 'tab', { name: 'Workflow' } ).click();
		await inspector
			.getByRole( 'button', { name: /External Channels/ } )
			.click();

		await inspector.getByLabel( 'REST API' ).check();
		await inspector.getByLabel( 'WP-CLI' ).check();

		// Top-bar channel pills reflect enabled channels.
		await expect(
			page.locator( '.baton-studio__channel-pill', { hasText: 'REST' } )
		).toBeVisible();
		await expect(
			page.locator( '.baton-studio__channel-pill', { hasText: 'CLI' } )
		).toBeVisible();

		// Save the updated surfaces.
		await page.getByRole( 'button', { name: 'Save', exact: true } ).click();
		await expectSnackbar( page, 'Workflow saved.' );

		// 3. Execute via WordPress core Abilities REST endpoint.
		const restRes = await page.request.post( restAbilityRunUrl, {
			headers: {
				'X-WP-Nonce': nonce,
				'Content-Type': 'application/json',
			},
			data: { input: { number: 7 } },
		} );
		expect( restRes.status() ).toBe( 200 );
		expect( await restRes.json() ).toEqual( { result: 21 } );

		// 4. Execute via real WP-CLI (`list`, `info`, `run`).
		const cliList = parseWpCliJson(
			wpCli( [ 'baton', 'list', '--format=json' ] ).stdout
		);
		expect(
			cliList.some( ( row ) => Number( row.id ) === Number( workflowId ) )
		).toBeTruthy();

		const cliInfo = wpCli( [ 'baton', 'info', String( workflowId ) ] );
		expect( cliInfo.stdout ).toContain( 'External Channel Multiplier' );

		const cliRun = wpCli( [
			'baton',
			'run',
			String( workflowId ),
			'--input={"number":9}',
			'--format=json',
		] );
		const cliReport = parseWpCliJson( cliRun.stdout );
		expect( cliReport.success ).toBe( true );
		expect( cliReport.steps[ 0 ].output ).toEqual( { result: 27 } );

		// 5. Verify both REST and CLI external runs were logged in Saved Values & Logs viewer.
		await ensureConsoleOpen( page );
		const consoleDrawer = page.locator( '#aw-run-panel' );
		await consoleDrawer
			.getByRole( 'tab', { name: 'Saved Values & Logs' } )
			.click();
		await consoleDrawer
			.getByRole( 'button', { name: 'Refresh' } )
			.click();

		const viewer = consoleDrawer.locator( '#baton-saved-values' );
		await expect( viewer.locator( 'details.baton-run' ) ).toHaveCount( 2 );
		await consoleDrawer
			.getByRole( 'button', { name: 'Expand all' } )
			.click();
		await expect( viewer ).toContainText( 'External run' );
		await expect( viewer ).toContainText( '"trigger": "rest"' );
		await expect( viewer ).toContainText( '"trigger": "cli"' );

		// 6. Disable both channels, Save, and verify both REST and CLI are gated again.
		await inspector.getByLabel( 'REST API' ).uncheck();
		await inspector.getByLabel( 'WP-CLI' ).uncheck();
		await page.getByRole( 'button', { name: 'Save', exact: true } ).click();
		await expectSnackbar( page, 'Workflow saved.' );

		const reGatedRest = await page.request.post( restAbilityRunUrl, {
			headers: {
				'X-WP-Nonce': nonce,
				'Content-Type': 'application/json',
			},
			data: { input: { number: 7 } },
		} );
		expect( reGatedRest.status() ).toBe( 404 );

		const reGatedCli = wpCli(
			[ 'baton', 'run', String( workflowId ) ],
			{ allowFailure: true }
		);
		expect( reGatedCli.status ).not.toBe( 0 );
	} );
} );
