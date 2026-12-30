/**
 * Declarative Visual QA Kitchen-Sink Scenarios for Baton Studio (`npm run qa:visual`).
 *
 * Adding a new scenario (for example, `#5` Loop Containers) takes ~10–15 lines:
 * append an entry to `SCENARIOS` with `id`, `title`, `category`, `description`,
 * `viewport`, `landmarks`, and an async `setup( ctx )` that navigates or seeds
 * a deterministic workflow via `ctx.seedWorkflow(...)`.
 */

/**
 * Helper: close the Ability Inserter if currently visible.
 *
 * @param {import('@playwright/test').Page} page Playwright page.
 */
async function ensureInserterClosed( page ) {
	const inserter = page.locator( 'aside.baton-canvas-palette' );
	if ( await inserter.isVisible() ) {
		await page
			.getByRole( 'button', { name: 'Close abilities panel' } )
			.click();
		await inserter.waitFor( { state: 'hidden' } );
	}
}

/**
 * Helper: close the right Studio Inspector if currently visible.
 *
 * @param {import('@playwright/test').Page} page Playwright page.
 */
async function ensureInspectorClosed( page ) {
	const inspector = page.locator( 'aside.baton-studio-inspector' );
	if ( await inspector.isVisible() ) {
		await page
			.getByRole( 'button', { name: 'Close Inspector', exact: true } )
			.click();
		await inspector.waitFor( { state: 'hidden' } );
	}
}

/**
 * Helper: fit all Canvas nodes cleanly into the viewport and wait for layout settle.
 *
 * @param {import('@playwright/test').Page} page Playwright page.
 */
async function fitCanvas( page ) {
	const fitBtn = page
		.locator( '.baton-console__zoom-group' )
		.getByRole( 'button', { name: 'Fit' } );
	if ( await fitBtn.isVisible() ) {
		await fitBtn.click();
	}
	await waitForPaint( page );
}

/**
 * Wait two animation frames so CSS transitions / canvas transforms settle cleanly
 * without arbitrary sleep timeouts.
 *
 * @param {import('@playwright/test').Page} page Playwright page.
 */
export async function waitForPaint( page ) {
	await page.evaluate(
		() =>
			new Promise( ( resolve ) =>
				window.requestAnimationFrame( () =>
					window.requestAnimationFrame( resolve )
				)
			)
	);
}

/**
 * Ordered list of Visual QA Kitchen-Sink states.
 *
 * @type {Array<{
 *   id: string,
 *   title: string,
 *   category: string,
 *   description: string,
 *   viewport: { width: number, height: number },
 *   landmarks: { header?: boolean, view: 'canvas'|'stack'|'list', inserter?: boolean, inspector?: boolean, console?: boolean },
 *   extraSelectors?: Array<{ label: string, selector: string, minCount?: number }>,
 *   setup: ( ctx: Object ) => Promise<void>
 * }>}
 */
export const SCENARIOS = [
	{
		id: '01-empty-studio-inserter',
		title: 'Empty Studio + Ability Inserter',
		category: 'canvas',
		description:
			'Fresh new workflow Studio on Canvas with left Ability Inserter expanded across categories to inspect catalog browsing and layout.',
		viewport: { width: 1440, height: 900 },
		landmarks: {
			header: true,
			view: 'canvas',
			inserter: true,
			inspector: false,
			console: false,
		},
		extraSelectors: [
			{
				label: 'Inserter ability items',
				selector: 'aside.baton-canvas-palette .baton-palette-item',
				minCount: 3,
			},
		],
		async setup( ctx ) {
			const { page, helpers } = ctx;
			await helpers.openNewWorkflow( page, 'node' );
			await ensureInspectorClosed( page );
			await helpers.ensureInserterOpen( page );

			const expandAll = page.locator(
				'.baton-canvas-palette__expand-all'
			);
			if (
				( await expandAll.isVisible() ) &&
				/Expand all/i.test( ( await expandAll.textContent() ) || '' )
			) {
				await expandAll.click();
			}
			await waitForPaint( page );
		},
	},

	{
		id: '02-linear-canvas-step-inspector',
		title: 'Linear Canvas + Step Inspector (Schema Form & Safety Badges)',
		category: 'inspector',
		description:
			'Three-step linear workflow on Canvas with Read-only and Destructive safety annotation badges and Step Inspector open showing SchemaInputForm + extended badges.',
		viewport: { width: 1440, height: 900 },
		landmarks: {
			header: true,
			view: 'canvas',
			inserter: false,
			inspector: true,
			console: false,
		},
		extraSelectors: [
			{
				label: 'Canvas step nodes',
				selector: '[data-node-id]:not([data-node-id="input"])',
				minCount: 3,
			},
			{
				label: 'Safety annotation badges',
				selector: '.baton-annotation-badge',
				minCount: 2,
			},
			{
				label: 'Schema input form fields',
				selector: 'aside.baton-studio-inspector .baton-schema-field',
				minCount: 2,
			},
		],
		async setup( ctx ) {
			const { page, helpers } = ctx;
			const saved = await ctx.seedWorkflow( {
				workflow_title: 'Customer Sync & Purge Pipeline',
				workflow_definition: {
					initial_input: { tenant: 'acme-corp' },
					steps: [
						{
							id: 's-load',
							ability: 'baton/load-output',
							input: { label: 'latest_customer_snapshot' },
						},
						{
							id: 's-notify',
							ability: 'baton-test/rich-form',
							input: {
								title: 'Sync {{steps.s-load}}',
								priority: 8,
								channel: 'slack',
								notify: true,
							},
						},
						{
							id: 's-purge',
							ability: 'baton-test/destructive-sync',
							input: {
								endpoint_url:
									'https://api.example.com/v2/index/{{initial.tenant}}',
								scope: 'stale-only',
								batch_limit: 50,
								dry_run: true,
							},
						},
					],
					edges: [
						{ source: 'input', target: 's-load' },
						{ source: 's-load', target: 's-notify' },
						{ source: 's-notify', target: 's-purge' },
					],
				},
			} );

			await helpers.openEditWorkflow( page, saved.post_id, 'node' );
			await ensureInserterClosed( page );
			await page.locator( '[data-node-id="s-purge"]' ).click();
			await helpers.ensureInspectorOpen( page );
			await page
				.locator( 'aside.baton-studio-inspector .baton-schema-field' )
				.first()
				.waitFor( { state: 'visible' } );
			await fitCanvas( page );
		},
	},

	{
		id: '03-dag-branching-filter-inspector',
		title: 'DAG Branching / Fan-Out + Data Filter Inspector',
		category: 'canvas',
		description:
			'Diamond fan-out / fan-in DAG on Canvas with an active wire selected and the right Inspector open to the edge-scoped Data Filter tab.',
		viewport: { width: 1440, height: 900 },
		landmarks: {
			header: true,
			view: 'canvas',
			inserter: false,
			inspector: true,
			console: false,
		},
		extraSelectors: [
			{
				label: 'DAG step nodes',
				selector: '[data-node-id]:not([data-node-id="input"])',
				minCount: 4,
			},
			{
				label: 'Data filter mapping card',
				selector:
					'aside.baton-studio-inspector .baton-inspector__mapping-card',
				minCount: 1,
			},
		],
		async setup( ctx ) {
			const { page, helpers } = ctx;
			const saved = await ctx.seedWorkflow( {
				workflow_title: 'Order Fan-Out & Merge DAG',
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
							input: { tag: 'status-branch' },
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
							input: { tag: 'customer-branch' },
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

			await helpers.openEditWorkflow( page, saved.post_id, 'node' );
			await ensureInserterClosed( page );
			await fitCanvas( page );

			// Select the edge chip carrying order.status -> text to open the Data Filter Inspector.
			const mappedEdgeChip = page
				.locator( '.baton-edge-chip:not(.baton-edge-chip--empty)' )
				.first();
			await mappedEdgeChip.waitFor( { state: 'visible' } );
			await mappedEdgeChip.click();
			await helpers.ensureInspectorOpen( page );
			await page
				.locator(
					'aside.baton-studio-inspector .baton-inspector__mapping-card'
				)
				.first()
				.waitFor( { state: 'visible' } );
			await fitCanvas( page );
		},
	},

	{
		id: '04-stack-view-multi-step',
		title: 'Stack View (?view=stack) Multi-Step Workflow',
		category: 'stack',
		description:
			'Accessible vertical Stack view (?view=stack) showing workflow input, configured Data Filter cards, safety annotation badges, and multi-step cards.',
		viewport: { width: 1440, height: 900 },
		landmarks: {
			header: true,
			view: 'stack',
			inserter: false,
			inspector: false,
			console: false,
		},
		extraSelectors: [
			{
				label: 'Stack step cards',
				selector: '.baton-step-card',
				minCount: 3,
			},
			{
				label: 'Stack data filter card',
				selector: '.baton-filter-node--configured',
				minCount: 1,
			},
			{
				label: 'Stack annotation badges',
				selector: '.baton-step-card .baton-annotation-badge',
				minCount: 2,
			},
		],
		async setup( ctx ) {
			const { page, helpers } = ctx;
			const saved = await ctx.seedWorkflow( {
				workflow_title: 'Order Fulfillment Stack',
				workflow_definition: {
					initial_input: { region: 'us-west' },
					steps: [
						{
							id: 's-load',
							ability: 'baton/load-output',
							input: { label: 'pending_order' },
						},
						{
							id: 's-form',
							ability: 'baton-test/rich-form',
							input: {
								title: 'Fulfill order',
								priority: 7,
								channel: 'email',
							},
							input_mappings: [
								{
									source: 's-load',
									path: 'order_note',
									target: 'note',
								},
							],
						},
						{
							id: 's-purge',
							ability: 'baton-test/destructive-sync',
							input: {
								endpoint_url:
									'https://hooks.example.com/purge',
								scope: 'stale-only',
								dry_run: false,
							},
							input_mappings: [
								{
									source: 's-form',
									path: 'received_title',
									target: 'audit_reason',
								},
							],
						},
					],
					edges: [
						{ source: 'input', target: 's-load' },
						{ source: 's-load', target: 's-form' },
						{ source: 's-form', target: 's-purge' },
					],
				},
			} );

			await helpers.openEditWorkflow( page, saved.post_id, 'stack' );
			await ensureInspectorClosed( page );
			await page
				.locator( '.baton-step-card' )
				.nth( 2 )
				.waitFor( { state: 'visible' } );
			// Frame Step 1 (with Read-only badge), the configured Data Filter card, and Step 2 together.
			await page.evaluate( () => {
				const scroller = document.querySelector(
					'.baton-studio__stack-scroll'
				);
				if ( scroller ) {
					scroller.scrollTop = 260;
				}
			} );
			await waitForPaint( page );
		},
	},

	{
		id: '05-workflow-inspector-channels',
		title: 'Workflow Inspector & External Channels',
		category: 'inspector',
		description:
			'Workflow Inspector tab with External Channels expanded showing REST API, WP-CLI, and MCP toggles, snippets, metadata, and header channel pills.',
		viewport: { width: 1440, height: 900 },
		landmarks: {
			header: true,
			view: 'canvas',
			inserter: false,
			inspector: true,
			console: false,
		},
		extraSelectors: [
			{
				label: 'Header channel pills',
				selector: '.baton-studio__channel-pill',
				minCount: 3,
			},
			{
				label: 'External channel cards',
				selector: 'aside.baton-studio-inspector .baton-channel-card',
				minCount: 3,
			},
		],
		async setup( ctx ) {
			const { page, helpers } = ctx;
			const saved = await ctx.seedWorkflow( {
				workflow_title: 'External Channel Multiplier',
				workflow_excerpt:
					'Multiplies an incoming numeric input and exposes REST API, WP-CLI, and MCP execution channels.',
				workflow_definition: {
					initial_input: { number: 12 },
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
						{
							id: 's-save',
							ability: 'baton/save-output',
							input: { label: 'last_total' },
							input_mappings: [
								{
									source: 's-mult',
									path: 'result',
									target: 'value',
								},
							],
						},
					],
					edges: [
						{ source: 'input', target: 's-mult' },
						{ source: 's-mult', target: 's-save' },
					],
				},
				external_surfaces: [ 'rest', 'cli', 'mcp' ],
			} );

			await helpers.openEditWorkflow( page, saved.post_id, 'node' );
			await ensureInserterClosed( page );
			await helpers.ensureInspectorOpen( page );

			const inspector = page.locator( 'aside.baton-studio-inspector' );
			await inspector.getByRole( 'tab', { name: 'Workflow' } ).click();

			const channelsToggle = inspector.getByRole( 'button', {
				name: /External Channels/,
			} );
			if (
				( await channelsToggle.getAttribute( 'aria-expanded' ) ) !==
				'true'
			) {
				await channelsToggle.click();
			}

			await inspector
				.locator( '.baton-channel-card' )
				.nth( 2 )
				.waitFor( { state: 'visible' } );

			// Scroll the inspector body slightly so all 3 channel cards & metadata sit in frame.
			await inspector.evaluate( ( el ) => {
				const body = el.querySelector(
					'.baton-studio-inspector__body'
				);
				if ( body ) {
					body.scrollTop = 180;
				}
			} );
			await fitCanvas( page );
		},
	},

	{
		id: '06-failed-run-diagnostics-console',
		title: 'Failed-Run Diagnostics + Dev Console Open',
		category: 'diagnostics',
		description:
			'Executed workflow with a runtime loop-mismatch failure showing canvas status badges, inline failed-run diagnostic action, and expanded Dev Console drawer.',
		viewport: { width: 1440, height: 900 },
		landmarks: {
			header: true,
			view: 'canvas',
			inserter: false,
			inspector: false,
			console: true,
		},
		extraSelectors: [
			{
				label: 'Failed console summary',
				selector: '#aw-run-panel .baton-console__summary.is-fail',
				minCount: 1,
			},
			{
				label: 'Expanded failed step trace',
				selector: '#aw-run-panel details.baton-console__step.is-fail',
				minCount: 1,
			},
			{
				label: 'Canvas run status badges',
				selector: '.baton-node__run-badge',
				minCount: 3,
			},
		],
		async setup( ctx ) {
			const { page, helpers } = ctx;
			const saved = await ctx.seedWorkflow( {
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
							id: 'loop-orders',
							type: 'loop',
							label: 'Verify orders',
							loop: {
								source: 's-orders',
								path: 'orders',
							},
							steps: [
								{
									id: 's-process',
									ability: 'baton-test/process-order',
									input: { action: 'verify' },
									input_mappings: [
										{
											source: 'loop',
											path: 'item.id',
											target: 'order_id',
										},
									],
								},
							],
							edges: [ { source: 'loop', target: 's-process' } ],
						},
						{
							id: 's-rich',
							ability: 'baton-test/rich-form',
							input: { priority: 5 },
							input_mappings: [
								{
									source: 'loop-orders',
									path: 'status',
									target: 'title',
								},
							],
						},
					],
					edges: [
						{ source: 'input', target: 's-orders' },
						{ source: 's-orders', target: 'loop-orders' },
						{ source: 'loop-orders', target: 's-rich' },
					],
				},
			} );

			await helpers.openEditWorkflow( page, saved.post_id, 'node' );
			await ensureInserterClosed( page );
			await ensureInspectorClosed( page );

			// Execute to trigger the live loop-mismatch diagnostic and open the Dev Console.
			await page.locator( '.baton-studio__run-btn' ).click();
			await page
				.locator( '#aw-run-panel .baton-console__summary.is-fail' )
				.waitFor( { state: 'visible', timeout: 20_000 } );
			await page
				.locator( '#aw-run-panel details.baton-console__step.is-fail' )
				.waitFor( { state: 'visible' } );

			// Dismiss any transient save snackbar so it does not cover Console trace rows.
			const snackbar = page
				.locator( '.baton-snackbar-zone .components-snackbar' )
				.first();
			if ( await snackbar.isVisible() ) {
				await snackbar.click();
				await snackbar.waitFor( { state: 'hidden' } );
			}

			// Scroll the Console output pane so the failed banner, Step 3 error, and guided fix action are all framed.
			await page.evaluate( () => {
				const out = document.querySelector(
					'#aw-run-panel .baton-console__output-body'
				);
				if ( out ) {
					out.scrollTop = 140;
				}
			} );
			await fitCanvas( page );
		},
	},

	{
		id: '07-narrow-viewport-1024',
		title: 'Narrow Viewport (1024×768) Studio Ergonomics',
		category: 'responsive',
		description:
			'1024×768 breakpoint verification checking top Studio bar wrapping with active channel pills, stacked Inspector ergonomics, and zero horizontal overflow.',
		viewport: { width: 1024, height: 768 },
		landmarks: {
			header: true,
			view: 'canvas',
			inserter: false,
			inspector: true,
			console: false,
		},
		extraSelectors: [
			{
				label: 'Header channel pills',
				selector: '.baton-studio__channel-pill',
				minCount: 3,
			},
			{
				label: 'Canvas step nodes',
				selector: '[data-node-id]:not([data-node-id="input"])',
				minCount: 2,
			},
		],
		async setup( ctx ) {
			const { page, helpers } = ctx;
			const saved = await ctx.seedWorkflow( {
				workflow_title: 'Compact Viewport Channel Pipeline',
				workflow_definition: {
					initial_input: { count: 2 },
					steps: [
						{
							id: 's-order',
							ability: 'baton-test/order-producer',
							input: { count: 2 },
						},
						{
							id: 's-purge',
							ability: 'baton-test/destructive-sync',
							input: {
								endpoint_url:
									'https://api.example.com/purge',
								scope: 'stale-only',
								dry_run: true,
							},
						},
					],
					edges: [
						{ source: 'input', target: 's-order' },
						{ source: 's-order', target: 's-purge' },
					],
				},
				external_surfaces: [ 'rest', 'cli', 'mcp' ],
			} );

			await helpers.openEditWorkflow( page, saved.post_id, 'node' );
			await ensureInserterClosed( page );
			await page.locator( '[data-node-id="s-purge"]' ).click();
			await helpers.ensureInspectorOpen( page );
			await fitCanvas( page );
		},
	},

	{
		id: '08-loop-container-canvas-inspector',
		title: 'Loop Container 2D Canvas + Inspector (Fan-Out & Output Port)',
		category: 'canvas',
		description:
			'Freeform 2D Loop Container with multi-step inner fan-out, side-effect logging, explicit loop_output wiring, safety annotation badges, and Loop Container Inspector open.',
		viewport: { width: 1440, height: 900 },
		landmarks: {
			header: true,
			view: 'canvas',
			inserter: false,
			inspector: true,
			console: false,
		},
		extraSelectors: [
			{
				label: 'Canvas loop container frame',
				selector: '.baton-loop-frame',
				minCount: 1,
			},
			{
				label: 'Ability step nodes (outer + inner)',
				selector: '.baton-compact-node--ability',
				minCount: 5,
			},
			{
				label: 'Loop inspector inner step rows',
				selector:
					'aside.baton-studio-inspector .baton-loop-inspector__inner-row',
				minCount: 3,
			},
		],
		async setup( ctx ) {
			const { page, helpers } = ctx;
			const saved = await ctx.seedWorkflow( {
				workflow_title: 'Order Fulfillment Loop Pipeline',
				workflow_definition: {
					initial_input: { tenant: 'acme-corp' },
					steps: [
						{
							id: 's-orders',
							ability: 'baton-test/orders-producer',
							input: {},
						},
						{
							id: 'loop-orders',
							type: 'loop',
							label: 'Fulfill each order',
							loop: {
								source: 's-orders',
								path: 'orders',
							},
							steps: [
								{
									id: 's-process',
									ability: 'baton-test/process-order',
									input: { action: 'ship' },
									input_mappings: [
										{
											source: 'loop',
											path: 'item.id',
											target: 'order_id',
										},
									],
								},
								{
									id: 's-log',
									ability: 'baton/log',
									input: {
										message:
											'Shipped order {{loop.item.id}} ({{loop.iteration}}/{{loop.input_count}})',
									},
								},
								{
									id: 's-notify',
									ability: 'baton-test/destructive-sync',
									input: {
										endpoint_url:
											'https://api.example.com/orders/{{loop.item.id}}',
										scope: 'single-tenant',
										dry_run: true,
									},
								},
							],
							edges: [
								{ source: 'loop', target: 's-process' },
								{ source: 's-process', target: 's-log' },
								{ source: 's-process', target: 's-notify' },
								{
									source: 's-process',
									target: 'loop_output',
								},
							],
						},
						{
							id: 's-summary',
							ability: 'baton/save-output',
							input: { label: 'fulfillment_batch' },
							input_mappings: [
								{
									source: 'loop-orders',
									path: 'results',
									target: 'value',
								},
							],
						},
					],
					edges: [
						{ source: 'input', target: 's-orders' },
						{ source: 's-orders', target: 'loop-orders' },
						{ source: 'loop-orders', target: 's-summary' },
					],
				},
			} );

			await helpers.openEditWorkflow( page, saved.post_id, 'node' );
			await ensureInserterClosed( page );
			await page
				.locator( '.baton-loop-frame__header' )
				.first()
				.click();
			await helpers.ensureInspectorOpen( page );
			await page
				.locator(
					'aside.baton-studio-inspector .baton-loop-inspector__inner-row'
				)
				.first()
				.waitFor( { state: 'visible' } );
			await fitCanvas( page );
		},
	},

	{
		id: '09-loop-container-stack-view',
		title: 'Loop Container Stack View (?view=stack)',
		category: 'stack',
		description:
			'Accessible vertical Stack view showing a Loop Container card with indented inner steps, inline safety annotation badges, and explicit output markers.',
		viewport: { width: 1440, height: 900 },
		landmarks: {
			header: true,
			view: 'stack',
			inserter: false,
			inspector: false,
			console: false,
		},
		extraSelectors: [
			{
				label: 'Stack loop container card',
				selector: '.baton-stack-loop-card',
				minCount: 1,
			},
			{
				label: 'Stack loop inner step cards',
				selector: '.baton-stack-loop__inner-card',
				minCount: 2,
			},
		],
		async setup( ctx ) {
			const { page, helpers } = ctx;
			const saved = await ctx.seedWorkflow( {
				workflow_title: 'Batch Order Stack Loop',
				workflow_definition: {
					initial_input: {},
					steps: [
						{
							id: 's-orders',
							ability: 'baton-test/orders-producer',
							input: {},
						},
						{
							id: 'loop-orders',
							type: 'loop',
							label: 'Process & audit orders',
							loop: {
								source: 's-orders',
								path: 'orders',
							},
							steps: [
								{
									id: 's-process',
									ability: 'baton-test/process-order',
									input: { action: 'ship' },
									input_mappings: [
										{
											source: 'loop',
											path: 'item.id',
											target: 'order_id',
										},
									],
								},
								{
									id: 's-purge',
									ability: 'baton-test/destructive-sync',
									input: {
										endpoint_url:
											'https://api.example.com/audit',
										scope: 'stale-only',
										dry_run: true,
									},
								},
							],
							edges: [
								{ source: 'loop', target: 's-process' },
								{ source: 's-process', target: 's-purge' },
								{
									source: 's-process',
									target: 'loop_output',
								},
							],
						},
					],
					edges: [
						{ source: 'input', target: 's-orders' },
						{ source: 's-orders', target: 'loop-orders' },
					],
				},
			} );

			await helpers.openEditWorkflow( page, saved.post_id, 'stack' );
			await ensureInspectorClosed( page );
			await page
				.locator( '.baton-stack-loop__inner-card' )
				.first()
				.waitFor( { state: 'visible' } );
			await page.evaluate( () => {
				const scroller = document.querySelector(
					'.baton-studio__stack-scroll'
				);
				if ( scroller ) {
					scroller.scrollTop = 360;
				}
			} );
			await waitForPaint( page );
		},
	},

	{
		id: '10-workflows-list',
		title: 'Tools -> Baton Workflows List Screen (admin.css + tokens.css)',
		category: 'admin',
		description:
			'WordPress admin Tools -> Baton workflow list screen where assets/admin.css loads without the Studio bundle, verifying list hero, toolbar, WP_List_Table, and runtime --baton-* token availability.',
		viewport: { width: 1440, height: 900 },
		landmarks: {
			header: false,
			view: 'list',
			inserter: false,
			inspector: false,
			console: false,
		},
		extraSelectors: [
			{
				label: 'Baton list hero banner',
				selector: '.baton-wrap--list .baton-hero',
				minW: 400,
				minH: 150,
			},
			{
				label: 'Baton list toolbar',
				selector: '.baton-wrap--list .baton-list-toolbar',
				minW: 300,
				minH: 28,
			},
			{
				label: 'Workflows WP_List_Table rows',
				selector: '.baton-wrap--list table.wp-list-table tbody tr',
				minCount: 2,
			},
		],
		async setup( ctx ) {
			const { page, helpers } = ctx;
			// Reset prior scenarios' seeded workflows so the list table stays identical
			// whether run standalone (--only 10-workflows-list) or in the full suite.
			helpers.resetBatonData();
			await ctx.seedWorkflow( {
				workflow_title: 'Daily Customer Digest',
				workflow_definition: {
					initial_input: {},
					steps: [
						{
							id: 's-1',
							ability: 'baton/load-output',
							input: { label: 'digest' },
						},
					],
					edges: [ { source: 'input', target: 's-1' } ],
				},
				external_surfaces: [ 'rest', 'cli' ],
			} );
			await ctx.seedWorkflow( {
				workflow_title: 'Order Sync & Audit',
				workflow_definition: {
					initial_input: {},
					steps: [
						{
							id: 's-1',
							ability: 'baton-test/orders-producer',
							input: {},
						},
						{
							id: 's-2',
							ability: 'baton/save-output',
							input: { label: 'orders' },
						},
					],
					edges: [
						{ source: 'input', target: 's-1' },
						{ source: 's-1', target: 's-2' },
					],
				},
				external_surfaces: [ 'mcp' ],
			} );

			await helpers.openWorkflowList( page );
			await page
				.locator( '.baton-wrap--list table.wp-list-table tbody tr' )
				.nth( 1 )
				.waitFor( { state: 'visible' } );
			await waitForPaint( page );
		},
	},
];
