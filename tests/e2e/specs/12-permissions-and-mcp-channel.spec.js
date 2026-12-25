const {
	test,
	expect,
	wpCli,
	resetBatonData,
	openNewWorkflow,
	openEditWorkflow,
	saveWorkflowViaRest,
	expectSnackbar,
	ensureInspectorOpen,
	ensureConsoleOpen,
} = require( '../helpers/wp' );

const MCP_ADAPTER_ZIP =
	'https://github.com/WordPress/mcp-adapter/releases/download/v0.7.4/mcp-adapter.zip';
const MCP_ENDPOINT = '/wp-json/mcp/mcp-adapter-default-server';

/**
 * Send a JSON-RPC 2.0 request to the WordPress MCP Adapter Streamable HTTP endpoint.
 *
 * @param {import('@playwright/test').APIRequestContext} apiRequest Playwright request context.
 * @param {Object}                                       headers    Auth & session headers.
 * @param {string}                                       method     MCP JSON-RPC method.
 * @param {Object}                                       [params]   Optional JSON-RPC params.
 * @return {Promise<{ status: number, sessionId: string|null, body: Object }>} Response data.
 */
async function mcpRpc( apiRequest, headers, method, params = {} ) {
	const res = await apiRequest.post( MCP_ENDPOINT, {
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			...headers,
		},
		data: {
			jsonrpc: '2.0',
			id: Math.floor( Math.random() * 1_000_000 ),
			method,
			params,
		},
	} );
	const sessionId = res.headers()[ 'mcp-session-id' ] || null;
	const body = await res.json();
	return { status: res.status(), sessionId, body };
}

/**
 * Perform an MCP `initialize` handshake and return headers including `Mcp-Session-Id`.
 *
 * @param {import('@playwright/test').APIRequestContext} apiRequest Playwright request context.
 * @param {Object}                                       authHeaders Base auth headers.
 * @return {Promise<Object>} Headers with Mcp-Session-Id attached.
 */
async function initMcpSession( apiRequest, authHeaders ) {
	const init = await mcpRpc( apiRequest, authHeaders, 'initialize', {
		protocolVersion: '2025-06-18',
		capabilities: {},
		clientInfo: { name: 'baton-e2e', version: '1.0.0' },
	} );
	expect( init.status ).toBe( 200 );
	expect( init.body.error ).toBeUndefined();
	return init.sessionId
		? { ...authHeaders, 'Mcp-Session-Id': init.sessionId }
		: authHeaders;
}

test.describe( '12 · Permissions boundaries (non-admin lockout) & MCP channel UI', () => {
	test.beforeEach( () => {
		resetBatonData();
	} );

	test( 'persists MCP Tool surface toggle, displays inactive-adapter note and exact tool name snippet', async ( {
		page,
	} ) => {
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'MCP Surface Workflow',
			workflow_definition: {
				initial_input: {},
				steps: [
					{
						id: 's-mcp',
						ability: 'baton-test/echo',
						input: {},
					},
				],
				edges: [ { source: 'input', target: 's-mcp' } ],
			},
			external_surfaces: [],
		} );

		await openEditWorkflow( page, saved.post_id, 'node' );
		await ensureInspectorOpen( page );

		const inspector = page.locator( 'aside.baton-studio-inspector' );
		await inspector.getByRole( 'tab', { name: 'Workflow' } ).click();
		await inspector
			.getByRole( 'button', { name: /External Channels/ } )
			.click();

		// Inactive-adapter note and deterministic MCP tool name snippet are shown.
		await expect( inspector ).toContainText(
			'WordPress MCP Adapter is inactive'
		);
		await inspector
			.getByRole( 'checkbox', { name: 'MCP Tool' } )
			.check();
		await expect(
			page.locator( '.baton-studio__channel-pill', { hasText: 'MCP' } )
		).toBeVisible();
		await expect( inspector ).toContainText(
			`baton_run_workflow_${ saved.post_id }`
		);

		// Save and reload -> MCP channel toggle and header pill persist.
		await page.getByRole( 'button', { name: 'Save', exact: true } ).click();
		await expectSnackbar( page, 'Workflow saved.' );

		await page.reload( { waitUntil: 'domcontentloaded' } );
		await expect(
			page.locator( '.baton-studio__channel-pill', { hasText: 'MCP' } )
		).toBeVisible();
	} );

	test( 'locks out non-admin users from Baton admin screens, REST endpoints, exposed ability runs, and Command Palette', async ( {
		page,
		browser,
		baseURL,
	} ) => {
		// Seed a REST-exposed workflow as admin.
		await openNewWorkflow( page, 'node' );
		const saved = await saveWorkflowViaRest( page, {
			workflow_title: 'Admin Only Workflow',
			workflow_definition: {
				initial_input: {},
				steps: [
					{
						id: 's-priv',
						ability: 'baton-test/echo',
						input: { secret: 'admin-only' },
					},
				],
				edges: [ { source: 'input', target: 's-priv' } ],
			},
			external_surfaces: [ 'rest' ],
		} );

		const username = 'e2e_subscriber';
		const password = 'e2e_sub_password_123!';
		wpCli( [ 'user', 'delete', username, '--yes' ], {
			allowFailure: true,
		} );
		wpCli( [
			'user',
			'create',
			username,
			'e2e_subscriber@example.com',
			'--role=subscriber',
			`--user_pass=${ password }`,
		] );

		const subContext = await browser.newContext( {
			baseURL,
			storageState: { cookies: [], origins: [] },
			viewport: { width: 1440, height: 900 },
		} );

		try {
			const subPage = await subContext.newPage();

			// Log in as Subscriber.
			await subPage.goto( '/wp-login.php', {
				waitUntil: 'domcontentloaded',
			} );
			await subPage.fill( '#user_login', username );
			await subPage.fill( '#user_pass', password );
			await Promise.all( [
				subPage.waitForURL( /\/wp-admin\//, { timeout: 30_000 } ),
				subPage.click( '#wp-submit' ),
			] );

			// 1. Command Palette bridge script (BatonPalette) is never enqueued for non-admins.
			const hasPaletteGlobal = await subPage.evaluate(
				() => typeof window.BatonPalette !== 'undefined'
			);
			expect( hasPaletteGlobal ).toBe( false );

			// Extract subscriber's valid wp_rest nonce from wpApiSettings if present.
			const subNonce = await subPage.evaluate(
				() => window.wpApiSettings?.nonce || ''
			);
			const restHeaders = subNonce ? { 'X-WP-Nonce': subNonce } : {};

			// 2. Direct navigation to Tools → Baton is denied (HTTP 403).
			const adminRes = await subPage.goto(
				'/wp-admin/tools.php?page=baton',
				{ waitUntil: 'domcontentloaded' }
			);
			expect( adminRes?.status() ).toBe( 403 );
			await expect( subPage.locator( 'body' ) ).toContainText(
				/not allowed|sufficient permissions/i
			);

			// 3. Baton REST list and save endpoints reject subscriber with 403.
			const listRes = await subPage.request.get(
				'/wp-json/baton/v1/workflows',
				{ headers: restHeaders }
			);
			expect( listRes.status() ).toBe( 403 );

			const saveRes = await subPage.request.post(
				'/wp-json/baton/v1/workflows',
				{
					headers: {
						...restHeaders,
						'Content-Type': 'application/json',
					},
					data: {
						workflow_title: 'Unauthorized',
						workflow_definition: { steps: [] },
					},
				}
			);
			expect( saveRes.status() ).toBe( 403 );

			// 4. Even when REST-exposed, running the workflow ability requires manage_options (403).
			const runRes = await subPage.request.post(
				`/wp-json/wp-abilities/v1/abilities/baton/workflow-${ saved.post_id }/run`,
				{
					headers: {
						...restHeaders,
						'Content-Type': 'application/json',
					},
					data: { input: {} },
				}
			);
			expect( runRes.status() ).toBe( 403 );
		} finally {
			await subContext.close();
			wpCli( [ 'user', 'delete', username, '--yes' ], {
				allowFailure: true,
			} );
		}
	} );

	test( 'discovers, gates from non-admins, executes, and logs a workflow via the real WordPress MCP Adapter plugin', async ( {
		page,
		browser,
		baseURL,
	} ) => {
		// Install pinned WordPress MCP Adapter v0.7.4 once if missing, then activate for this test only.
		const installed = wpCli( [ 'plugin', 'is-installed', 'mcp-adapter' ], {
			allowFailure: true,
		} );
		if ( installed.status !== 0 ) {
			wpCli( [ 'plugin', 'install', MCP_ADAPTER_ZIP ] );
		}
		wpCli( [ 'plugin', 'activate', 'mcp-adapter' ] );

		const subUsername = 'e2e_mcp_subscriber';
		const subPassword = 'e2e_mcp_sub_password_123!';
		wpCli( [ 'user', 'delete', subUsername, '--yes' ], {
			allowFailure: true,
		} );
		wpCli( [
			'user',
			'create',
			subUsername,
			'e2e_mcp_subscriber@example.com',
			'--role=subscriber',
			`--user_pass=${ subPassword }`,
		] );

		const subContext = await browser.newContext( {
			baseURL,
			storageState: { cookies: [], origins: [] },
			viewport: { width: 1440, height: 900 },
		} );

		try {
			await openNewWorkflow( page, 'node' );
			const saved = await saveWorkflowViaRest( page, {
				workflow_title: 'Real MCP Adapter Multiplier',
				workflow_definition: {
					initial_input: { number: 2 },
					steps: [
						{
							id: 's-mult',
							ability: 'baton-test/multiply',
							input: { factor: 4 },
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
			const toolName = `baton_run_workflow_${ workflowId }`;

			await openEditWorkflow( page, workflowId, 'node' );
			const adminNonce = await page.evaluate(
				() => window.BatonEditor?.restNonce
			);
			const adminAuth = { 'X-WP-Nonce': adminNonce };

			// 1. With MCP Adapter active, Editor hides the inactive warning and shows the detected MCP endpoint URL.
			await ensureInspectorOpen( page );
			const inspector = page.locator( 'aside.baton-studio-inspector' );
			await inspector.getByRole( 'tab', { name: 'Workflow' } ).click();
			await inspector
				.getByRole( 'button', { name: /External Channels/ } )
				.click();
			await expect( inspector ).not.toContainText(
				'WordPress MCP Adapter is inactive'
			);
			await expect( inspector ).toContainText(
				'wp-json/mcp/mcp-adapter-default-server'
			);

			// 2. Before opt-in: tools/list does NOT expose this workflow.
			const adminSession = await initMcpSession(
				page.request,
				adminAuth
			);
			const listBefore = await mcpRpc(
				page.request,
				adminSession,
				'tools/list'
			);
			expect( listBefore.status ).toBe( 200 );
			const toolsBefore = listBefore.body.result?.tools || [];
			expect(
				toolsBefore.some( ( t ) => t.name === toolName )
			).toBe( false );

			// 3. Opt in via Editor UI -> MCP Tool toggle + Save.
			await inspector
				.getByRole( 'checkbox', { name: 'MCP Tool' } )
				.check();
			await page
				.getByRole( 'button', { name: 'Save', exact: true } )
				.click();
			await expectSnackbar( page, 'Workflow saved.' );

			// 4. Admin tools/list now includes baton_run_workflow_{id}.
			const listAfter = await mcpRpc(
				page.request,
				adminSession,
				'tools/list'
			);
			expect( listAfter.status ).toBe( 200 );
			const toolsAfter = listAfter.body.result?.tools || [];
			const exposedTool = toolsAfter.find(
				( t ) => t.name === toolName
			);
			expect( exposedTool ).toBeDefined();
			expect( exposedTool.description ).toContain(
				`baton/workflow-${ workflowId }`
			);

			// 5. Non-admin (subscriber) tools/list hides Baton workflow tools via mcp_adapter_tools_list filter.
			const subPage = await subContext.newPage();
			await subPage.goto( '/wp-login.php', {
				waitUntil: 'domcontentloaded',
			} );
			await subPage.fill( '#user_login', subUsername );
			await subPage.fill( '#user_pass', subPassword );
			await Promise.all( [
				subPage.waitForURL( /\/wp-admin\//, { timeout: 30_000 } ),
				subPage.click( '#wp-submit' ),
			] );
			const subNonce = await subPage.evaluate(
				() => window.wpApiSettings?.nonce || ''
			);
			const subSession = await initMcpSession(
				subPage.request,
				subNonce ? { 'X-WP-Nonce': subNonce } : {}
			);
			const subList = await mcpRpc(
				subPage.request,
				subSession,
				'tools/list'
			);
			if ( subList.status === 200 && subList.body.result?.tools ) {
				expect(
					subList.body.result.tools.some(
						( t ) => t.name === toolName
					)
				).toBe( false );
			}

			// 6. Admin tools/call executes the workflow through the real adapter and returns 8 * 4 = 32.
			const callRes = await mcpRpc(
				page.request,
				adminSession,
				'tools/call',
				{
					name: toolName,
					arguments: { number: 8 },
				}
			);
			expect( callRes.status ).toBe( 200 );
			expect( callRes.body.error ).toBeUndefined();
			expect( callRes.body.result?.isError ).toBeFalsy();
			expect( JSON.stringify( callRes.body.result ) ).toContain( '32' );

			// 7. Editor Saved Values & Logs shows the logged "MCP run" row.
			await ensureConsoleOpen( page );
			const consoleDrawer = page.locator( '#aw-run-panel' );
			await consoleDrawer
				.getByRole( 'tab', { name: 'Saved Values & Logs' } )
				.click();
			await consoleDrawer
				.getByRole( 'button', { name: 'Refresh' } )
				.click();
			const viewer = consoleDrawer.locator( '#baton-saved-values' );
			await expect( viewer.locator( 'details.baton-run' ) ).toHaveCount(
				1
			);
			await consoleDrawer
				.getByRole( 'button', { name: 'Expand all' } )
				.click();
			await expect( viewer ).toContainText( 'MCP run' );
			await expect( viewer ).toContainText( '"trigger": "mcp"' );

			// 8. Disabling MCP Tool removes it from tools/list immediately on next request.
			await inspector
				.getByRole( 'checkbox', { name: 'MCP Tool' } )
				.uncheck();
			await page
				.getByRole( 'button', { name: 'Save', exact: true } )
				.click();
			await expectSnackbar( page, 'Workflow saved.' );

			const listDisabled = await mcpRpc(
				page.request,
				adminSession,
				'tools/list'
			);
			expect( listDisabled.status ).toBe( 200 );
			expect(
				( listDisabled.body.result?.tools || [] ).some(
					( t ) => t.name === toolName
				)
			).toBe( false );
		} finally {
			await subContext.close();
			wpCli( [ 'user', 'delete', subUsername, '--yes' ], {
				allowFailure: true,
			} );
			wpCli( [ 'plugin', 'deactivate', 'mcp-adapter' ], {
				allowFailure: true,
			} );
		}
	} );
} );
