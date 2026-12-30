<?php
/**
 * Tests for B4 external execution (MCP via the WordPress MCP Adapter).
 *
 * @package Baton
 */

declare( strict_types=1 );

/**
 * "mcp" surface gating, per-workflow MCP tool registration through the
 * adapter's default-server config filter, tool invocation (the Baton
 * handler runs the workflow and logs), the adapter-absent silent no-op,
 * and the MCP run log row.
 *
 * The MCP Adapter plugin cannot be installed into the wp-env test stack,
 * so the adapter's PHP surface is provided by the shim in
 * tests/mcp-adapter-stub.php (loaded per test by the adapter tests;
 * class existence is the runtime gate). The first declared test must stay
 * adapter-absent (never calls ensure_adapter_stub()) — see its docblock.
 */
class Test_Mcp_Integration extends WP_UnitTestCase {

	use Baton_Test_Table_State_Trait;
	use Baton_Test_Workflow_Helper_Trait;

	/**
	 * Runs before each test.
	 */
	public function set_up(): void {
		parent::set_up();

		$this->drop_baton_table();
		Baton_Saved_Values::install();

		$this->ensure_test_abilities_registered();

		wp_set_current_user( self::factory()->user->create( array( 'role' => 'administrator' ) ) );
	}

	/**
	 * Runs after each test.
	 */
	public function tear_down(): void {
		$this->cleanup_created_workflows();

		$this->drop_baton_table();

		wp_set_current_user( 0 );

		remove_filter( 'mcp_adapter_default_server_config', array( 'Baton_Mcp_Integration', 'add_workflow_tools' ) );
		remove_filter( 'mcp_adapter_tools_list', array( 'Baton_Mcp_Integration', 'filter_tools_list' ) );
		remove_filter( 'baton_mcp_adapter_active', '__return_false' );

		// Wipe the adapter shim's recorded state when it is loaded.
		if ( class_exists( 'WP\MCP\Domain\Tools\McpTool', false ) ) {
			\WP\MCP\Domain\Tools\McpTool::reset();
		}

		parent::tear_down();
	}

	// ──────────────────────────────────────────────────────────────
	// Adapter-absent behavior
	// ──────────────────────────────────────────────────────────────

	/**
	 * Must run BEFORE any test loads the adapter shim (this is the file's
	 * first declared test; the shim loads per test, so the class gate has
	 * not flipped yet here): with no adapter in the process, registering is
	 * a silent no-op — no hooks attached, no notices.
	 */
	public function test_register_without_adapter_is_noop(): void {
		Baton_Mcp_Integration::register();

		$this->assertFalse( has_filter( 'mcp_adapter_default_server_config', array( 'Baton_Mcp_Integration', 'add_workflow_tools' ) ) );
		$this->assertFalse( has_filter( 'mcp_adapter_tools_list', array( 'Baton_Mcp_Integration', 'filter_tools_list' ) ) );

		// Re-registering stays a no-op.
		Baton_Mcp_Integration::register();

		$this->assertFalse( has_filter( 'mcp_adapter_default_server_config', array( 'Baton_Mcp_Integration', 'add_workflow_tools' ) ) );
		$this->assertFalse( has_filter( 'mcp_adapter_tools_list', array( 'Baton_Mcp_Integration', 'filter_tools_list' ) ) );
	}

	// ──────────────────────────────────────────────────────────────
	// Registration gate + default-server config filter
	// ──────────────────────────────────────────────────────────────

	/**
	 * The baton_mcp_adapter_active filter forces the integration off even
	 * with the adapter present (sites opt out of the MCP channel).
	 */
	public function test_baton_mcp_adapter_active_filter_can_force_disable_integration(): void {
		$this->ensure_adapter_stub();
		add_filter( 'baton_mcp_adapter_active', '__return_false' );

		Baton_Mcp_Integration::register();

		$this->assertFalse( has_filter( 'mcp_adapter_default_server_config', array( 'Baton_Mcp_Integration', 'add_workflow_tools' ) ) );
		$this->assertFalse( has_filter( 'mcp_adapter_tools_list', array( 'Baton_Mcp_Integration', 'filter_tools_list' ) ) );
	}

	/**
	 * With the adapter active, registration hooks both the default-server
	 * config filter and the tools/list visibility filter.
	 */
	public function test_register_attaches_default_server_config_filter_when_adapter_active(): void {
		$this->ensure_adapter_stub();

		Baton_Mcp_Integration::register();

		$this->assertNotFalse( has_filter( 'mcp_adapter_default_server_config', array( 'Baton_Mcp_Integration', 'add_workflow_tools' ) ) );
		$this->assertNotFalse( has_filter( 'mcp_adapter_tools_list', array( 'Baton_Mcp_Integration', 'filter_tools_list' ) ) );
	}

	/**
	 * Plugin bootstrap defers MCP registration to plugins_loaded priority 20
	 * so Composer-bundled adapter copies loaded at priority 10 are detected.
	 */
	public function test_plugin_hooks_mcp_registration_at_plugins_loaded_priority_20(): void {
		$this->assertSame(
			20,
			has_action( 'plugins_loaded', array( 'Baton_Mcp_Integration', 'register' ) )
		);
	}

	/**
	 * Registered tools ride the default server config untouched by Baton:
	 * existing tool entries are preserved and the workflow tool is appended.
	 */
	public function test_add_workflow_tools_appends_to_existing_tools(): void {
		$this->ensure_adapter_stub();
		$post_id = $this->create_published_workflow( array( 'mcp' ) );

		$config = Baton_Mcp_Integration::add_workflow_tools(
			array(
				'tools' => array(
					'mcp-adapter/discover-abilities',
					'mcp-adapter/get-ability-info',
					'mcp-adapter/execute-ability',
				),
			)
		);

		$this->assertCount( 4, $config['tools'] );
		$this->assertSame( 'mcp-adapter/discover-abilities', $config['tools'][0] );
		$this->assertSame( 'mcp-adapter/get-ability-info', $config['tools'][1] );
		$this->assertSame( 'mcp-adapter/execute-ability', $config['tools'][2] );
		$this->assertInstanceOf( 'WP\MCP\Domain\Tools\McpTool', $config['tools'][3] );
		$this->assertSame( Baton_Mcp_Integration::get_tool_name( $post_id ), $config['tools'][3]->get_name() );
	}

	/**
	 * Only published workflows with the "mcp" surface become tools:
	 * unexposed and unpublished workflows are skipped, and no tool exists
	 * when nothing is exposed.
	 */
	public function test_add_workflow_tools_gates_on_publish_and_mcp_surface(): void {
		$this->ensure_adapter_stub();

		$unexposed = $this->create_published_workflow( array( 'rest' ) );

		$this->expect_save_time_ability_notices();
		$draft = self::factory()->post->create(
			array(
				'post_type'   => Baton_Workflow_CPT::POST_TYPE,
				'post_title'  => 'Draft MCP workflow',
				'post_status' => 'draft',
			)
		);
		$this->created_post_ids[] = $draft;

		// Drafts do not even count once unpublished (unpublish deletes nothing;
		// here it is simply a draft post).
		$config = Baton_Mcp_Integration::add_workflow_tools( array() );

		$this->assertEmpty( $config['tools'] );

		// The saved 'mcp' meta on a draft is not enough — publish requires.
		Baton_Workflow_CPT::save_surfaces( $draft, array( 'mcp' ) );
		$config = Baton_Mcp_Integration::add_workflow_tools( array() );
		$this->assertEmpty( $config['tools'] );

		Baton_Workflow_CPT::save_surfaces( $unexposed, array( 'rest', 'mcp' ) );
		$config = Baton_Mcp_Integration::add_workflow_tools( array( 'tools' => array() ) );

		$this->assertCount( 1, $config['tools'] );
	}

	/**
	 * The composed tool mirrors the MCP contract from the task slice: a
	 * ^[a-zA-Z0-9_-]{1,64}$ name, a description that cross-references the
	 * backing ability name, an object input schema (plus the empty
	 * properties object the adapter projects), a manage_options permission
	 * callback, and non-mutating annotations.
	 */
	public function test_registered_tool_matches_mcp_tool_contract(): void {
		$this->ensure_adapter_stub();
		$post_id = $this->create_published_workflow( array( 'mcp' ) );

		$config = Baton_Mcp_Integration::add_workflow_tools( array( 'tools' => array() ) );
		$this->assertCount( 1, $config['tools'] );

		$passed = \WP\MCP\Domain\Tools\McpTool::$from_array_calls[0];

		// MCP tool-name rule.
		$this->assertSame( 'baton_run_workflow_' . $post_id, $passed['name'] );
		$this->assertMatchesRegularExpression( '#^[a-zA-Z0-9_-]{1,64}$#', $passed['name'] );

		// The ability name is cross-referenced in the description.
		$ability_name = Baton_Workflow_Abilities::get_ability_name( $post_id );
		$this->assertStringContainsString( $ability_name, (string) $passed['description'] );

		// Input schema: the workflow ability's object schema, ready for
		// MCP wire projection.
		$this->assertSame( 'object', $passed['inputSchema']['type'] );
		$this->assertArrayHasKey( 'properties', $passed['inputSchema'] );
		$this->assertInstanceOf( 'stdClass', $passed['inputSchema']['properties'] );

		// Title rides the workflow title; annotations fail safe (potentially destructive).
		$this->assertSame( 'Exposed workflow', $passed['title'] );
		$this->assertFalse( $passed['annotations']['readOnlyHint'] );
		$this->assertTrue( $passed['annotations']['destructiveHint'] );
		$this->assertFalse( $passed['annotations']['idempotentHint'] );

		// The tool is invocable through the adapter's component API and its
		// permission callback is the workflow ability's manage_options gate.
		$tool = $config['tools'][0];
		$this->assertSame( $passed['name'], $tool->get_name() );
		$this->assertTrue( $tool->check_permission( array() ) );
	}

	/**
	 * MCP tools advertise derived workflow inputSchema and step-composed
	 * annotations while core REST workflow abilities stay POST-safe.
	 */
	public function test_mcp_tool_advertises_derived_schema_and_annotations_while_rest_stays_post_safe(): void {
		$this->ensure_adapter_stub();

		// 1) Read-only zero-input workflow exposed on both REST and MCP.
		$ro_id = $this->create_published_workflow(
			array( 'rest', 'mcp' ),
			array(
				'initial_input' => array(),
				'steps'         => array(
					array(
						'id'      => 's-load',
						'ability' => 'baton/load-output',
						'input'   => array(
							'label'       => 'cursor',
							'from_run_id' => '',
						),
					),
				),
			)
		);

		// 2) Additive typed-input workflow (Loop Container iterating initial.orders -> baton/log).
		$typed_id = $this->create_published_workflow(
			array( 'mcp' ),
			array(
				'initial_input' => array(),
				'steps'         => array(
					array(
						'id'    => 'l-orders',
						'type'  => 'loop',
						'loop'  => array(
							'source' => 'initial',
							'path'   => 'orders',
						),
						'steps' => array(
							array(
								'id'      => 's-log',
								'ability' => 'baton/log',
								'input'   => array( 'message' => 'Item {{loop.item.sku}} ({{initial.tag}})' ),
							),
						),
					),
				),
			)
		);

		$config = Baton_Mcp_Integration::add_workflow_tools( array( 'tools' => array() ) );
		$this->assertCount( 2, $config['tools'] );

		$by_name = array();
		foreach ( \WP\MCP\Domain\Tools\McpTool::$from_array_calls as $call ) {
			$by_name[ $call['name'] ] = $call;
		}

		// Read-only zero-input tool.
		$ro_tool = $by_name[ Baton_Mcp_Integration::get_tool_name( $ro_id ) ];
		$this->assertSame( 'object', $ro_tool['inputSchema']['type'] );
		$this->assertInstanceOf( 'stdClass', $ro_tool['inputSchema']['properties'] );
		$this->assertFalse( $ro_tool['inputSchema']['additionalProperties'] );
		$this->assertSame(
			array(
				'readOnlyHint'    => true,
				'destructiveHint' => false,
				'idempotentHint'  => true,
			),
			$ro_tool['annotations']
		);

		// Core REST ability remains POST-safe (readonly=false, destructive=true, idempotent=false).
		$this->setExpectedIncorrectUsage( 'WP_Abilities_Registry::register' );
		do_action( 'wp_abilities_api_init' );
		$rest_ability = wp_get_ability( Baton_Workflow_Abilities::get_ability_name( $ro_id ) );
		$this->assertInstanceOf( WP_Ability::class, $rest_ability );
		$this->assertSame(
			array(
				'readonly'    => false,
				'destructive' => true,
				'idempotent'  => false,
			),
			$rest_ability->get_meta_item( 'annotations' )
		);

		// Additive typed-input tool.
		$typed_tool = $by_name[ Baton_Mcp_Integration::get_tool_name( $typed_id ) ];
		$this->assertFalse( $typed_tool['inputSchema']['additionalProperties'] );
		$this->assertSame( 'array', $typed_tool['inputSchema']['properties']['orders']['type'] ?? null );
		$this->assertSame( 'string', $typed_tool['inputSchema']['properties']['orders']['items']['properties']['sku']['type'] ?? null );
		$this->assertSame( 'string', $typed_tool['inputSchema']['properties']['tag']['type'] ?? null );
		$this->assertSame(
			array(
				'readOnlyHint'    => false,
				'destructiveHint' => false,
				'idempotentHint'  => false,
			),
			$typed_tool['annotations']
		);
	}

	/**
	 * Tool permission tracks manage_options: subscribers are refused, and a
	 * WP_Error-shaped false result mirrors the adapter's boolean coercion.
	 */
	public function test_tool_permission_requires_manage_options(): void {
		$this->ensure_adapter_stub();
		$post_id = $this->create_published_workflow( array( 'mcp' ) );

		$config = Baton_Mcp_Integration::add_workflow_tools( array( 'tools' => array() ) );
		$tool   = $config['tools'][0];

		$admin_id = get_current_user_id();
		$this->assertTrue( $tool->check_permission( array() ) );

		// Every lesser role inherits the ability's refusal: the tool
		// permission callback is the workflow ability's manage_options gate,
		// not a second decision layer.
		wp_set_current_user( self::factory()->user->create( array( 'role' => 'subscriber' ) ) );
		$this->assertFalse( $tool->check_permission( array() ) );

		wp_set_current_user( self::factory()->user->create( array( 'role' => 'editor' ) ) );
		$this->assertFalse( $tool->check_permission( array() ) );

		wp_set_current_user( $admin_id );
	}

	/**
	 * The mcp_adapter_tools_list filter hides Baton workflow tools from
	 * non-admins (upstream HttpTransport defaults to `read` and tools/list
	 * does not invoke per-tool permission callbacks), while preserving
	 * third-party tools and keeping 0-indexed list keys.
	 */
	public function test_filter_tools_list_hides_baton_tools_from_non_admins(): void {
		$this->ensure_adapter_stub();

		// Mimics WP\McpSchema\Record\Tool::getName() (adapter 0.7.x payload).
		$make_record = static function ( string $name ): object {
			return new class( $name ) {
				/** @var string */
				private string $name;

				public function __construct( string $name ) {
					$this->name = $name;
				}

				public function getName(): string {
					return $this->name;
				}
			};
		};

		$other_record  = $make_record( 'mcp-adapter/discover-abilities' );
		$baton_record  = $make_record( 'baton_run_workflow_42' );
		$baton_array   = array( 'name' => 'baton_run_workflow_99' );
		$another_other = $make_record( 'other_plugin_tool' );
		$tools         = array( $other_record, $baton_record, $baton_array, $another_other );

		// Administrators see all tools unchanged.
		$admin_id = get_current_user_id();
		$this->assertSame( $tools, Baton_Mcp_Integration::filter_tools_list( $tools ) );

		// Subscribers, editors, and logged-out callers cannot enumerate Baton tools.
		foreach ( array( 'subscriber', 'editor' ) as $role ) {
			wp_set_current_user( self::factory()->user->create( array( 'role' => $role ) ) );
			$filtered = Baton_Mcp_Integration::filter_tools_list( $tools );
			$this->assertSame( array( $other_record, $another_other ), $filtered );
		}

		wp_set_current_user( 0 );
		$this->assertSame(
			array( $other_record, $another_other ),
			Baton_Mcp_Integration::filter_tools_list( $tools )
		);

		// Defensive: non-array values pass through untouched.
		$this->assertSame( 'not-an-array', Baton_Mcp_Integration::filter_tools_list( 'not-an-array' ) );

		wp_set_current_user( $admin_id );
	}

	// ──────────────────────────────────────────────────────────────
	// Invocation: the tool handler runs + logs the workflow run
	// ──────────────────────────────────────────────────────────────

	/**
	 * A tools/call against the workflow tool runs the workflow through the
	 * runner and logs an "MCP run" row (trigger 'mcp') in the same shape as
	 * the REST/CLI external-run rows. The returned value matches the raw
	 * last-step output contract.
	 */
	public function test_tool_call_runs_workflow_and_logs_mcp_row(): void {
		$post_id = $this->create_published_workflow( array( 'mcp' ) );

		$result = Baton_Mcp_Integration::run_workflow_tool_call(
			$post_id,
			array(
				'who'   => 'mcp',
				'extra' => array( 'nested' => true ),
			)
		);

		// Success body: the raw last-step output — same contract as the
		// core REST run route. The runner merges the caller input into the
		// step payload (caller keys first, the step's static input keys
		// appended — the pinned merge order).
		$this->assertSame(
			array(
				'who'   => 'mcp',
				'extra' => array( 'nested' => true ),
				'hello' => 'world',
			),
			$result
		);

		// Exactly one log row: the MCP run.
		$rows = Baton_Saved_Values::rows_for_workflow( $post_id );
		$this->assertCount( 1, $rows );

		$row = $rows[0];
		$this->assertSame( 'log', $row['kind'] );
		$this->assertSame( $post_id, $row['workflow_id'] );
		$this->assertSame( 'MCP run', $row['label'] );
		$this->assertMatchesRegularExpression(
			'/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/',
			(string) $row['run_id']
		);
		$this->assertSame(
			array(
				'trigger' => 'mcp',
				'success' => true,
				'input'   => array(
					'who'   => 'mcp',
					'extra' => array( 'nested' => true ),
				),
			),
			$row['value']
		);
	}

	/**
	 * A failing run still logs (success false + the runner error) and the
	 * handler returns the same baton_workflow_failed WP_Error the ability
	 * execute callback returns on other channels.
	 */
	public function test_failed_tool_call_returns_error_and_logs(): void {
		$post_id = $this->create_published_workflow( array( 'mcp' ) );
		Baton_Workflow_CPT::save_definition(
			$post_id,
			array(
				'steps' => array(
					array(
						'ability' => 'baton-test/not-a-real-ability',
						'input'   => array(),
					),
				),
			)
		);

		$this->setExpectedIncorrectUsage( 'WP_Abilities_Registry::get_registered' );

		$result = Baton_Mcp_Integration::run_workflow_tool_call( $post_id, array() );

		$this->assertInstanceOf( 'WP_Error', $result );
		$this->assertSame( 'baton_workflow_failed', $result->get_error_code() );

		$rows = Baton_Saved_Values::rows_for_workflow( $post_id );
		$this->assertCount( 1, $rows );
		$this->assertSame( 'MCP run', $rows[0]['label'] );
		$this->assertFalse( $rows[0]['value']['success'] );
		$this->assertStringContainsString( 'not-a-real-ability', (string) $rows[0]['value']['error'] );
	}

	/**
	 * Defensive invocation gate: a handler reached for a workflow without
	 * the mcp surface (e.g. un-exposed after registration) is rejected as
	 * not exposed and logs nothing.
	 */
	public function test_tool_call_on_unexposed_workflow_is_rejected_and_not_logged(): void {
		$this->ensure_adapter_stub();
		$post_id = $this->create_published_workflow( array( 'rest' ) );

		$result = Baton_Mcp_Integration::run_workflow_tool_call( $post_id, array( 'who' => 'x' ) );

		$this->assertInstanceOf( 'WP_Error', $result );
		$this->assertSame( 'baton_workflow_not_exposed', $result->get_error_code() );
		$this->assertCount( 0, Baton_Saved_Values::rows_for_workflow( $post_id ) );
	}

	/**
	 * Non-object / list / schema-invalid MCP tool arguments are rejected
	 * explicitly with actionable validation messages before running.
	 */
	public function test_tool_call_rejects_malformed_and_schema_invalid_inputs_explicitly(): void {
		$this->ensure_adapter_stub();

		// Zero-input workflow.
		$zero_id = $this->create_published_workflow(
			array( 'mcp' ),
			array(
				'steps' => array(
					array(
						'id'      => 's-orders',
						'ability' => 'baton-test/order-producer',
						'input'   => array( 'count' => 2 ),
					),
				),
			)
		);

		// Typed-input workflow (`order_id: integer`).
		$typed_id = $this->create_published_workflow(
			array( 'mcp' ),
			array(
				'steps' => array(
					array(
						'id'             => 's-proc',
						'ability'        => 'baton-test/process-order',
						'input'          => array( 'action' => 'ship' ),
						'input_mappings' => array(
							array(
								'source' => 'initial',
								'path'   => 'order_id',
								'target' => 'order_id',
							),
						),
					),
				),
			)
		);

		// Scalar string, integer, and sequential list are all rejected.
		foreach ( array( 'not-an-object', 42, array( 'a', 'b' ) ) as $bad_arg ) {
			$err = Baton_Mcp_Integration::run_workflow_tool_call( $typed_id, $bad_arg );
			$this->assertInstanceOf( 'WP_Error', $err );
			$this->assertSame( 'baton_workflow_invalid_input', $err->get_error_code() );
			$this->assertStringContainsString( 'expected a JSON object', $err->get_error_message() );
			$this->assertStringContainsString( 'order_id', $err->get_error_message() );
		}

		// Passing an unknown parameter to a zero-input workflow is rejected with `{}` guidance.
		$extra_err = Baton_Mcp_Integration::run_workflow_tool_call( $zero_id, array( 'unexpected' => 1 ) );
		$this->assertInstanceOf( 'WP_Error', $extra_err );
		$this->assertSame( 'baton_workflow_invalid_input', $extra_err->get_error_code() );
		$this->assertStringContainsString( 'empty object {}', $extra_err->get_error_message() );

		// Passing wrong type for a typed parameter is rejected before execution.
		$type_err = Baton_Mcp_Integration::run_workflow_tool_call( $typed_id, array( 'order_id' => 'not-an-int' ) );
		$this->assertInstanceOf( 'WP_Error', $type_err );
		$this->assertSame( 'baton_workflow_invalid_input', $type_err->get_error_code() );
		$this->assertStringContainsString( 'Expected input properties: order_id', $type_err->get_error_message() );

		// None of the rejected calls ran or logged rows.
		$this->assertCount( 0, Baton_Saved_Values::rows_for_workflow( $zero_id ) );
		$this->assertCount( 0, Baton_Saved_Values::rows_for_workflow( $typed_id ) );
	}

	/**
	 * Actionable MCP failure errors include workflow ID, tool name, step/loop
	 * iteration context, inner ability slug, recovery hint, run_id, and
	 * structured WP_Error data.
	 */
	public function test_failed_mcp_tool_call_includes_loop_context_warnings_and_run_id(): void {
		$this->ensure_adapter_stub();

		$post_id = $this->create_published_workflow(
			array( 'mcp' ),
			array(
				'steps' => array(
					array(
						'id'      => 's_prep',
						'ability' => 'baton-test/echo',
						'input'   => array( 'items' => array( 'ok', '', 'later' ) ),
					),
					array(
						'id'    => 'l_ship',
						'type'  => 'loop',
						'label' => 'Ship items',
						'loop'  => array(
							'source' => 's_prep',
							'path'   => 'items',
						),
						'steps' => array(
							array(
								'id'             => 's_log',
								'ability'        => 'baton/log',
								'input'          => array(),
								'input_mappings' => array(
									array(
										'source' => 'loop',
										'path'   => 'item',
										'target' => 'message',
									),
								),
							),
						),
					),
				),
			)
		);

		$result = Baton_Mcp_Integration::run_workflow_tool_call( $post_id, array() );

		$this->assertInstanceOf( 'WP_Error', $result );
		$this->assertSame( 'baton_workflow_failed', $result->get_error_code() );

		$msg = $result->get_error_message();
		$this->assertStringContainsString( 'Workflow #' . $post_id, $msg );
		$this->assertStringContainsString( Baton_Mcp_Integration::get_tool_name( $post_id ), $msg );
		$this->assertStringContainsString( 'Step 2 of 2', $msg );
		$this->assertStringContainsString( 'Loop "Ship items"', $msg );
		$this->assertStringContainsString( 'iteration 2 of 3', $msg );
		$this->assertStringContainsString( 'inner step baton/log', $msg );
		$this->assertStringContainsString( 'Run ID:', $msg );

		$data = $result->get_error_data();
		$this->assertIsArray( $data );
		$this->assertSame( $post_id, $data['workflow_id'] ?? null );
		$this->assertSame( Baton_Mcp_Integration::get_tool_name( $post_id ), $data['tool_name'] ?? null );
		$this->assertNotEmpty( $data['run_id'] ?? '' );
		$this->assertArrayNotHasKey( 'status', $data );
		$this->assertSame( 'loop', $data['failed_step']['type'] ?? null );
		$this->assertSame( 2, $data['failed_step']['loop']['failed_iteration'] ?? null );
		$this->assertSame( 's_log', $data['failed_step']['loop']['failed_step_id'] ?? null );
		$this->assertSame( 'baton/log', $data['failed_step']['loop']['failed_ability'] ?? null );
	}

	/**
	 * Security boundary: unexposed, nonexistent, draft, and unauthorized MCP
	 * calls stay completely opaque even when passed malformed arguments.
	 */
	public function test_security_boundary_keeps_unexposed_and_unauthorized_errors_opaque(): void {
		$this->ensure_adapter_stub();

		$unexposed_id = $this->create_published_workflow( array( 'rest' ) );
		$exposed_id   = $this->create_published_workflow( array( 'mcp' ) );

		// Unexposed workflow with bad input still returns opaque not-exposed error.
		$unexposed_err = Baton_Mcp_Integration::run_workflow_tool_call( $unexposed_id, 'bad-string' );
		$this->assertInstanceOf( 'WP_Error', $unexposed_err );
		$this->assertSame( 'baton_workflow_not_exposed', $unexposed_err->get_error_code() );
		$this->assertStringNotContainsString( (string) $unexposed_id, $unexposed_err->get_error_message() );
		$this->assertEmpty( $unexposed_err->get_error_data() );

		// Nonexistent workflow ID returns identical opaque error.
		$missing_err = Baton_Mcp_Integration::run_workflow_tool_call( 999999, 'bad-string' );
		$this->assertInstanceOf( 'WP_Error', $missing_err );
		$this->assertSame( 'baton_workflow_not_exposed', $missing_err->get_error_code() );
		$this->assertSame( $unexposed_err->get_error_message(), $missing_err->get_error_message() );

		// Non-admin caller with bad input returns opaque forbidden error (never schema hints).
		$admin_id = get_current_user_id();
		wp_set_current_user( self::factory()->user->create( array( 'role' => 'subscriber' ) ) );
		$forbidden_err = Baton_Mcp_Integration::run_workflow_tool_call( $exposed_id, 'bad-string' );
		$this->assertInstanceOf( 'WP_Error', $forbidden_err );
		$this->assertSame( 'baton_workflow_forbidden', $forbidden_err->get_error_code() );
		$this->assertSame( 'Insufficient permissions.', $forbidden_err->get_error_message() );
		$this->assertEmpty( $forbidden_err->get_error_data() );

		wp_set_current_user( $admin_id );
	}

	/**
	 * WP 7.2+ JSON shape preservation at the tool-call boundary: the
	 * last-step output is prepared against the workflow ability's output
	 * schema before the adapter serializes it, so an empty PHP array the
	 * schema declares as an object reaches MCP clients as {} (stdClass),
	 * matching what core's abilities REST run route serves for the same
	 * ability. Below 7.2 no helper exists and the raw value is returned
	 * unchanged.
	 */
	public function test_tool_call_preserves_empty_object_json_shape_on_wp_72(): void {
		$post_id = $this->create_published_workflow(
			array( 'mcp' ),
			array(
				'steps' => array(
					array(
						'ability' => 'baton-test/echo',
						'input'   => array(),
					),
				),
			)
		);

		$result = Baton_Mcp_Integration::run_workflow_tool_call( $post_id, array() );

		if ( function_exists( 'wp_prepare_json_value_for_client' ) ) {
			$this->assertInstanceOf( stdClass::class, $result );
			$this->assertSame( array(), get_object_vars( $result ) );
		} else {
			$this->assertSame( array(), $result );
		}
	}
	// ──────────────────────────────────────────────────────────────
	// Naming + surface plumbing
	// ──────────────────────────────────────────────────────────────

	/**
	 * The tool-name contract holds for every integer post ID (the composed
	 * name stays within ^[a-zA-Z0-9_-]{1,64}$ — even PHP_INT_MAX, 19 digits,
	 * is 38 characters).
	 */
	public function test_get_tool_name_matches_mcp_contract(): void {
		$this->ensure_adapter_stub();

		$this->assertSame( 'baton_run_workflow_42', Baton_Mcp_Integration::get_tool_name( 42 ) );
		$this->assertSame( 'baton_run_workflow_' . PHP_INT_MAX, Baton_Mcp_Integration::get_tool_name( PHP_INT_MAX ) );
		$this->assertMatchesRegularExpression( '#^[a-zA-Z0-9_-]{1,64}$#', Baton_Mcp_Integration::get_tool_name( PHP_INT_MAX ) );
	}

	/**
	 * Endpoint detection returns the default REST route when the adapter is
	 * active, honors the baton_mcp_endpoint_url filter, and returns empty when
	 * inactive.
	 */
	public function test_get_default_endpoint_url_respects_active_gate_and_filter(): void {
		$this->ensure_adapter_stub();

		$active_url = Baton_Mcp_Integration::get_default_endpoint_url();
		$this->assertStringContainsString( 'mcp/' . Baton_Mcp_Integration::ADAPTER_SERVER_ID, $active_url );

		$override = static function (): string {
			return 'https://example.test/custom-mcp';
		};
		add_filter( 'baton_mcp_endpoint_url', $override );
		$this->assertSame( 'https://example.test/custom-mcp', Baton_Mcp_Integration::get_default_endpoint_url() );
		remove_filter( 'baton_mcp_endpoint_url', $override );

		add_filter( 'baton_mcp_adapter_active', '__return_false' );
		$this->assertSame( '', Baton_Mcp_Integration::get_default_endpoint_url() );
		remove_filter( 'baton_mcp_adapter_active', '__return_false' );
	}

	// ──────────────────────────────────────────────────────────────
	// Helpers
	// ──────────────────────────────────────────────────────────────

	/**
	 * Load the MCP Adapter shim (tests/mcp-adapter-stub.php) so the
	 * integration's class-existence gate sees an active adapter.
	 *
	 * The shim lives outside tests/php/ (PHPUnit's suite directory executes
	 * every file there during discovery, pre-binding its classes before any
	 * test runs); loading is on-demand via require_once, which is safe here
	 * precisely because discovery never touches that path.
	 */
	private function ensure_adapter_stub(): void {
		require_once dirname( __DIR__ ) . '/mcp-adapter-stub.php';
	}

	/**
	 * Create a published workflow post with a default echo step.
	 *
	 * @param array<int, string>   $surfaces   Surface slugs to save ('mcp' to expose).
	 * @param array<string, mixed> $definition Optional definition override.
	 * @return int Post ID.
	 */
	private function create_published_workflow( array $surfaces = array(), array $definition = array() ): int {
		$this->expect_save_time_ability_notices();

		return $this->create_workflow_fixture( 'Exposed workflow', $surfaces, 'publish', $definition );
	}
}