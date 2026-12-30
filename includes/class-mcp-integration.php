<?php
/**
 * MCP external surface via the WordPress MCP Adapter.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Exposes published workflows with the `mcp` surface as dedicated tools on the
 * WordPress MCP Adapter's default server (`mcp_adapter_default_server_config`)
 * and hides them from non-admin `tools/list` responses (`mcp_adapter_tools_list`).
 */
final class Baton_Mcp_Integration {

	/**
	 * MCP-compliant tool-name prefix; the workflow post ID follows.
	 */
	public const TOOL_PREFIX = 'baton_run_workflow_';

	/**
	 * The adapter's default-server ID Baton nominates tools onto.
	 */
	public const ADAPTER_SERVER_ID = 'mcp-adapter-default-server';

	/**
	 * Register hooks.
	 *
	 * Silent no-op while the WordPress MCP Adapter plugin is inactive —
	 * adapter-specific integration is intentional here (unlike Baton's
	 * abilities-first convention, where features gate on the Abilities API).
	 */
	public static function register(): void {
		if ( ! self::is_adapter_active() ) {
			return;
		}

		// Fires from DefaultServerFactory::create() during the adapter's
		// mcp_adapter_init action (every request that initializes the
		// adapter), before the default server is constructed.
		add_filter( 'mcp_adapter_default_server_config', array( self::class, 'add_workflow_tools' ) );

		// Upstream ToolsHandler::list_tools() does not run per-tool permission
		// callbacks and HttpTransport defaults to `read`, so hide Baton's
		// workflow tools from non-admins on tools/list responses (late priority
		// so downstream filters cannot re-introduce them).
		add_filter( 'mcp_adapter_tools_list', array( self::class, 'filter_tools_list' ), PHP_INT_MAX );
	}

	/**
	 * Whether the WordPress MCP Adapter integration is active.
	 *
	 * Auto-detected from the adapter's canonical core class; the
	 * `baton_mcp_adapter_active` filter can force the integration off (or,
	 * for test harnesses, on).
	 *
	 * @return bool
	 */
	public static function is_adapter_active(): bool {
		return (bool) apply_filters( 'baton_mcp_adapter_active', class_exists( 'WP\MCP\Core\McpAdapter' ) );
	}

	/**
	 * Detect the WordPress MCP Adapter default server HTTP endpoint URL.
	 *
	 * Inspects the registered default server when the adapter exposes
	 * route accessors, falling back to the adapter's canonical default
	 * REST route (`mcp/mcp-adapter-default-server`). Returns an empty
	 * string while the adapter is inactive.
	 *
	 * @return string REST endpoint URL, or empty string when inactive.
	 */
	public static function get_default_endpoint_url(): string {
		if ( ! self::is_adapter_active() ) {
			return '';
		}

		$route = 'mcp/' . self::ADAPTER_SERVER_ID;

		if ( class_exists( 'WP\MCP\Core\McpAdapter' ) ) {
			$server = \WP\MCP\Core\McpAdapter::instance()->get_server( self::ADAPTER_SERVER_ID );
			if (
				is_object( $server ) &&
				method_exists( $server, 'get_server_route_namespace' ) &&
				method_exists( $server, 'get_server_route' )
			) {
				$ns   = trim( (string) $server->get_server_route_namespace(), '/' );
				$path = ltrim( (string) $server->get_server_route(), '/' );
				if ( '' !== $ns && '' !== $path ) {
					$route = $ns . '/' . $path;
				}
			}
		}

		/**
		 * Filter the detected WordPress MCP Adapter default server endpoint URL.
		 *
		 * @param string $url Detected REST endpoint URL for the default MCP server.
		 */
		return (string) apply_filters( 'baton_mcp_endpoint_url', rest_url( $route ) );
	}

	/**
	 * Add one MCP tool per exposed workflow to the default server config.
	 *
	 * Adapter extension point (filter mcp_adapter_default_server_config).
	 * Receives the default-server configuration and appends
	 * McpTool instances — the adapter's component registry accepts ability
	 * names or prebuilt McpTool objects in its tools list. Only published
	 * workflows with the "mcp" surface slug become tools; everything else
	 * is left untouched, and construction failures (invalid MCP name etc.)
	 * skip the workflow silently — the same tolerance the adapter applies
	 * to misconfigured entries.
	 *
	 * @param array<string, mixed> $config Default server configuration.
	 * @return array<string, mixed> Configuration with Baton workflow tools appended.
	 */
	public static function add_workflow_tools( array $config ): array {
		if ( ! self::is_adapter_active() || ! class_exists( 'WP\MCP\Domain\Tools\McpTool' ) ) {
			return $config;
		}

		if ( ! isset( $config['tools'] ) || ! is_array( $config['tools'] ) ) {
			$config['tools'] = array();
		}

		foreach ( Baton_Workflow_CPT::get_exposed_workflows( Baton_Workflow_CPT::SURFACE_MCP ) as $post ) {
			$tool = self::build_workflow_tool( $post );
			if ( null !== $tool ) {
				$config['tools'][] = $tool;
			}
		}

		return $config;
	}

	/**
	 * Hide Baton workflow tools from tools/list responses for non-admins.
	 *
	 * Upstream `HttpTransport` defaults to `read` and `ToolsHandler::list_tools()`
	 * returns all server tools without invoking per-tool permission callbacks.
	 * Filtering here keeps exposed workflow titles, descriptions, and backing
	 * ability names invisible to logged-in users who cannot execute them.
	 *
	 * @param mixed $tools Tool records (expected array of WP\McpSchema\Record\Tool).
	 * @return mixed Filtered 0-indexed list (or original value if not an array).
	 */
	public static function filter_tools_list( $tools ) {
		if ( ! is_array( $tools ) || current_user_can( 'manage_options' ) ) {
			return $tools;
		}

		$filtered = array();
		foreach ( $tools as $tool ) {
			$name = self::extract_tool_name( $tool );
			// Fail closed for non-admins: hide Baton tools and any unrecognized
			// tool record shape whose name cannot be verified.
			if ( '' === $name || 0 === strpos( $name, self::TOOL_PREFIX ) ) {
				continue;
			}
			$filtered[] = $tool;
		}

		return $filtered;
	}

	/**
	 * Extract the MCP tool name from a projected tool record, McpTool, or array.
	 *
	 * Adapter 0.7.x passes generated `WP\McpSchema\Record\Tool` instances
	 * exposing `getName()`; fallbacks cover `McpTool::get_name()`, array
	 * shapes, and plain objects across adapter versions.
	 *
	 * @param mixed $tool Tool entry from `mcp_adapter_tools_list`.
	 * @return string Tool name, or empty string when unrecognized.
	 */
	private static function extract_tool_name( $tool ): string {
		if ( is_object( $tool ) ) {
			if ( method_exists( $tool, 'getName' ) ) {
				return (string) $tool->getName();
			}
			if ( method_exists( $tool, 'get_name' ) ) {
				return (string) $tool->get_name();
			}
			if ( isset( $tool->name ) && is_string( $tool->name ) ) {
				return $tool->name;
			}
		}

		if ( is_array( $tool ) && isset( $tool['name'] ) && is_string( $tool['name'] ) ) {
			return $tool['name'];
		}

		return '';
	}

	/**
	 * MCP tool name for one workflow.
	 *
	 * `baton_run_workflow_` + a base-10 integer post ID: 19 ASCII characters
	 * plus at most 19 digits stay within the MCP tool-name contract
	 * (^[a-zA-Z0-9_-]{1,64}$) for every integer post ID, so the name needs
	 * no runtime sanitization. The ability name itself
	 * (baton/workflow-{id}) cannot be the tool name — it carries a slash
	 * and is cross-referenced in the tool description instead.
	 *
	 * @param int $post_id Workflow post ID.
	 * @return string
	 */
	public static function get_tool_name( int $post_id ): string {
		return self::TOOL_PREFIX . (string) $post_id;
	}

	/**
	 * Maximum length of MCP tool title / description text emitted to LLM clients.
	 */
	private const MAX_TOOL_TITLE_CHARS = 128;

	/**
	 * Maximum length of MCP tool description text emitted to LLM clients.
	 */
	private const MAX_TOOL_DESCRIPTION_CHARS = 500;

	/**
	 * Collapse control characters/newlines and cap length for MCP metadata strings.
	 *
	 * @param string $text      Raw text.
	 * @param int    $max_chars Maximum character length.
	 * @return string
	 */
	private static function normalize_tool_text( string $text, int $max_chars ): string {
		$clean = preg_replace( '/[\x00-\x1F\x7F]+/', ' ', $text );
		$clean = trim( is_string( $clean ) ? $clean : $text );

		if ( function_exists( 'mb_strlen' ) && function_exists( 'mb_substr' ) ) {
			if ( mb_strlen( $clean, 'UTF-8' ) > $max_chars ) {
				return rtrim( mb_substr( $clean, 0, $max_chars - 1, 'UTF-8' ) ) . '…';
			}
			return $clean;
		}

		if ( strlen( $clean ) > $max_chars ) {
			return rtrim( substr( $clean, 0, $max_chars - 1 ) ) . '…';
		}

		return $clean;
	}

	/**
	 * Tool description for one workflow, cross-referencing the ability name.
	 *
	 * The MCP tool name is composed (not ability-derived), so the backing
	 * ability is named in the description for MCP clients working with the
	 * Abilities API or Baton's other external surfaces.
	 *
	 * @param WP_Post $post Workflow post.
	 * @return string
	 */
	private static function get_tool_description( WP_Post $post ): string {
		$raw_summary = '' !== $post->post_excerpt
			? $post->post_excerpt
			: sprintf(
				/* translators: %s: workflow title */
				__( 'Run the Baton workflow "%s".', 'baton' ),
				$post->post_title
			);
		$summary = self::normalize_tool_text( $raw_summary, self::MAX_TOOL_DESCRIPTION_CHARS );

		return sprintf(
			/* translators: 1: workflow summary, 2: WordPress ability name */
			__( '%1$s Backed by the WordPress ability %2$s; every tool call runs the workflow\'s steps in order and returns the last step\'s output.', 'baton' ),
			$summary,
			Baton_Workflow_Abilities::get_ability_name( (int) $post->ID )
		);
	}

	/**
	 * Build the MCP tool for one exposed workflow.
	 *
	 * Built with the adapter's own McpTool::fromArray() factory: the result
	 * is a standard adapter component, projected/listed/invoked by the
	 * adapter exactly like its ability-derived tools. Execution runs
	 * through Baton's handler: the workflow runner plus MCP-channel run
	 * logging — no REST dispatch, so nothing relies on Baton_External_
	 * Execution's dispatch observation (the CLI-channel pattern).
	 *
	 * @param WP_Post $post Workflow post.
	 * @return object|null McpTool instance, or null when construction failed.
	 */
	private static function build_workflow_tool( WP_Post $post ): ?object {
		$post_id = (int) $post->ID;

		$input_schema = self::format_mcp_input_schema(
			Baton_Workflow_Abilities::get_input_schema( $post_id )
		);

		$tool = WP\MCP\Domain\Tools\McpTool::fromArray(
			array(
				'name'        => self::get_tool_name( $post_id ),
				'title'       => self::normalize_tool_text( (string) $post->post_title, self::MAX_TOOL_TITLE_CHARS ),
				'description' => self::get_tool_description( $post ),
				'inputSchema' => $input_schema,
				'handler'     => static function ( $args, $context = null ) use ( $post_id ) {
					unset( $context );
					return Baton_Mcp_Integration::run_workflow_tool_call( $post_id, $args );
				},
				'permission'  => static function (): bool {
					return current_user_can( 'manage_options' );
				},
				'annotations' => Baton_Workflow_Abilities::get_derived_annotations( $post_id ),
			)
		);

		if ( is_wp_error( $tool ) || ! $tool instanceof WP\MCP\Domain\Tools\McpTool ) {
			return null;
		}

		return $tool;
	}

	/**
	 * Prepare a derived workflow JSON Schema for MCP wire projection.
	 *
	 * PHP encodes empty arrays as `[]`, whereas MCP JSON Schema requires
	 * `"properties": {}` (JSON object). Convert any empty `properties` arrays
	 * recursively to `stdClass` while keeping populated property maps intact.
	 *
	 * @param array<string, mixed> $schema Derived workflow input schema.
	 * @param int                  $depth  Current recursion depth.
	 * @return array<string, mixed>
	 */
	private static function format_mcp_input_schema( array $schema, int $depth = 0 ): array {
		if ( $depth >= 10 ) {
			return $schema;
		}

		if ( 0 === $depth && ! array_key_exists( 'properties', $schema ) ) {
			$schema['properties'] = new stdClass();
		} elseif ( isset( $schema['properties'] ) && is_array( $schema['properties'] ) ) {
			if ( empty( $schema['properties'] ) ) {
				$schema['properties'] = new stdClass();
			} else {
				foreach ( $schema['properties'] as $key => $prop_schema ) {
					if ( is_array( $prop_schema ) ) {
						$schema['properties'][ $key ] = self::format_mcp_input_schema( $prop_schema, $depth + 1 );
					}
				}
			}
		}

		if ( isset( $schema['items'] ) && is_array( $schema['items'] ) ) {
			$schema['items'] = self::format_mcp_input_schema( $schema['items'], $depth + 1 );
		}

		return $schema;
	}

	/**
	 * Whether a workflow is currently runnable on the MCP surface.
	 *
	 * Registration already gates on this for the current request; the tool
	 * handler re-checks defensively so a handler reached through any other
	 * wiring never runs an unexposed workflow.
	 *
	 * @param int $post_id Workflow post ID.
	 * @return bool
	 */
	public static function is_workflow_exposed( int $post_id ): bool {
		return Baton_Workflow_CPT::is_exposed_on_surface( $post_id, Baton_Workflow_CPT::SURFACE_MCP );
	}

	/**
	 * Handle one MCP tool call: run the workflow and log the run.
	 *
	 * @param int   $post_id Workflow post ID.
	 * @param mixed $input   Tool call arguments (workflow input object).
	 * @return mixed|WP_Error Workflow output (sole sink or sink map), or WP_Error on failure.
	 */
	public static function run_workflow_tool_call( int $post_id, $input = null ) {
		if ( ! self::is_adapter_active() ) {
			return new WP_Error(
				'baton_workflow_not_exposed',
				__( 'This Baton workflow is not exposed to external execution.', 'baton' )
			);
		}

		if ( ! current_user_can( 'manage_options' ) ) {
			return new WP_Error(
				'baton_workflow_forbidden',
				__( 'Insufficient permissions.', 'baton' )
			);
		}

		if ( ! self::is_workflow_exposed( $post_id ) ) {
			return new WP_Error(
				'baton_workflow_not_exposed',
				__( 'This Baton workflow is not exposed to external execution.', 'baton' )
			);
		}

		$validated_input = self::validate_tool_input( $post_id, $input );
		if ( is_wp_error( $validated_input ) ) {
			return $validated_input;
		}

		$result = Baton_Workflow_Abilities::run_workflow( $post_id, $validated_input );
		$report = $result['report'];

		Baton_External_Execution::log_run( Baton_Workflow_CPT::SURFACE_MCP, $post_id, $validated_input, $report );

		if ( ! $report['success'] ) {
			return self::build_failure_error( $post_id, $report );
		}

		return self::prepare_tool_result( $result['output'], $post_id );
	}

	/**
	 * Validate MCP tool call arguments against the workflow's derived input schema.
	 *
	 * Rejects non-object/sequential-list arguments explicitly instead of
	 * silently dropping them, and validates non-empty objects (or missing
	 * required keys) against `Baton_Workflow_Abilities::get_input_schema()`.
	 * Only called AFTER exposure and capability gates pass so unexposed or
	 * unauthorized callers never see workflow schema details.
	 *
	 * @param int   $post_id Workflow post ID.
	 * @param mixed $input   Raw tool arguments.
	 * @return array<string, mixed>|WP_Error Normalized object array on success, or WP_Error on validation failure.
	 */
	private static function validate_tool_input( int $post_id, $input ) {
		$tool_name    = self::get_tool_name( $post_id );
		$input_schema = Baton_Workflow_Abilities::get_input_schema( $post_id );
		$prop_names   = ( isset( $input_schema['properties'] ) && is_array( $input_schema['properties'] ) )
			? array_keys( $input_schema['properties'] )
			: array();
		$is_zero_arg  = empty( $prop_names ) && false === ( $input_schema['additionalProperties'] ?? true );

		if ( null === $input ) {
			$normalized = array();
		} elseif ( $input instanceof stdClass ) {
			$normalized = get_object_vars( $input );
		} elseif ( is_array( $input ) ) {
			if ( ! empty( $input ) && self::is_sequential_list( $input ) ) {
				return self::build_invalid_input_error(
					$post_id,
					$tool_name,
					'array',
					$prop_names,
					$is_zero_arg
				);
			}
			$normalized = $input;
		} else {
			return self::build_invalid_input_error(
				$post_id,
				$tool_name,
				gettype( $input ),
				$prop_names,
				$is_zero_arg
			);
		}

		$has_required = ! empty( $input_schema['required'] ) && is_array( $input_schema['required'] );
		if ( ! empty( $normalized ) || $has_required ) {
			$validation_target = empty( $normalized ) ? array() : Baton_Input_Sanitizer::sanitize_input_array( $normalized );
			$valid             = rest_validate_value_from_schema( $validation_target, $input_schema, 'input' );

			if ( is_wp_error( $valid ) ) {
				if ( $is_zero_arg ) {
					$hint = __( 'This workflow does not accept input parameters; invoke it with an empty object {}.', 'baton' );
				} elseif ( ! empty( $prop_names ) ) {
					$hint = sprintf(
						/* translators: %s: comma-separated list of expected property names */
						__( 'Expected input properties: %s.', 'baton' ),
						implode( ', ', $prop_names )
					);
				} else {
					$hint = __( 'Pass a JSON object matching the tool inputSchema.', 'baton' );
				}

				return new WP_Error(
					'baton_workflow_invalid_input',
					sprintf(
						/* translators: 1: workflow ID, 2: MCP tool name, 3: validation detail, 4: recovery hint */
						__( 'Invalid arguments for workflow #%1$d (%2$s): %3$s %4$s', 'baton' ),
						$post_id,
						$tool_name,
						$valid->get_error_message(),
						$hint
					),
					array(
						'workflow_id'         => $post_id,
						'tool_name'           => $tool_name,
						'expected_properties' => $prop_names,
					)
				);
			}
		}

		return $normalized;
	}

	/**
	 * Build an actionable WP_Error when MCP tool arguments are not a JSON object.
	 *
	 * @param int                $post_id       Workflow post ID.
	 * @param string             $tool_name     MCP tool name.
	 * @param string             $received_type Received PHP/JSON type name.
	 * @param array<int, string> $prop_names    Declared input property names.
	 * @param bool               $is_zero_arg   Whether the workflow takes no inputs.
	 * @return WP_Error
	 */
	private static function build_invalid_input_error(
		int $post_id,
		string $tool_name,
		string $received_type,
		array $prop_names,
		bool $is_zero_arg
	): WP_Error {
		if ( $is_zero_arg ) {
			$hint = __( 'This workflow does not accept input parameters; invoke it with an empty object {}.', 'baton' );
		} elseif ( ! empty( $prop_names ) ) {
			$hint = sprintf(
				/* translators: %s: comma-separated list of expected property names */
				__( 'Pass a JSON object with keys matching inputSchema (%s).', 'baton' ),
				implode( ', ', $prop_names )
			);
		} else {
			$hint = __( 'Pass a JSON object such as {}.', 'baton' );
		}

		return new WP_Error(
			'baton_workflow_invalid_input',
			sprintf(
				/* translators: 1: workflow ID, 2: MCP tool name, 3: received type, 4: recovery hint */
				__( 'Invalid arguments for workflow #%1$d (%2$s): expected a JSON object, got %3$s. %4$s', 'baton' ),
				$post_id,
				$tool_name,
				$received_type,
				$hint
			),
			array(
				'workflow_id'         => $post_id,
				'tool_name'           => $tool_name,
				'expected_type'       => 'object',
				'received_type'       => $received_type,
				'expected_properties' => $prop_names,
			)
		);
	}

	/**
	 * Build an enriched `baton_workflow_failed` WP_Error for MCP tool calls,
	 * preserving the existing error code while surfacing workflow ID, failing
	 * step/loop context, mapping warnings, recovery guidance, and run_id.
	 *
	 * @param int                  $post_id Workflow post ID.
	 * @param array<string, mixed> $report  Failed runner report.
	 * @return WP_Error
	 */
	private static function build_failure_error( int $post_id, array $report ): WP_Error {
		$tool_name   = self::get_tool_name( $post_id );
		$run_id      = isset( $report['run_id'] ) && is_string( $report['run_id'] ) ? $report['run_id'] : '';
		$base_error  = isset( $report['error'] ) && is_string( $report['error'] ) && '' !== trim( $report['error'] )
			? trim( $report['error'] )
			: __( 'Workflow failed.', 'baton' );
		$steps       = isset( $report['steps'] ) && is_array( $report['steps'] ) ? $report['steps'] : array();
		$failed_step = null;

		for ( $i = count( $steps ) - 1; $i >= 0; --$i ) {
			if ( is_array( $steps[ $i ] ) && empty( $steps[ $i ]['success'] ) ) {
				$failed_step = $steps[ $i ];
				break;
			}
		}

		$data = array(
			'workflow_id' => $post_id,
			'tool_name'   => $tool_name,
			'run_id'      => $run_id,
			'step_count'  => count( $steps ),
		);

		$has_warnings = false;
		if ( null !== $failed_step ) {
			$step_warnings = isset( $failed_step['warnings'] ) && is_array( $failed_step['warnings'] )
				? array_values( $failed_step['warnings'] )
				: array();
			$failed_data   = array(
				'index'    => (int) ( $failed_step['index'] ?? 0 ),
				'step_id'  => (string) ( $failed_step['step_id'] ?? '' ),
				'ability'  => (string) ( $failed_step['ability'] ?? '' ),
				'type'     => (string) ( $failed_step['type'] ?? Baton_Workflow_CPT::STEP_TYPE_ABILITY ),
				'warnings' => $step_warnings,
			);

			if ( ! empty( $step_warnings ) ) {
				$has_warnings = true;
			}

			if ( isset( $failed_step['loop'] ) && is_array( $failed_step['loop'] ) ) {
				$loop_fields = array_intersect_key(
					$failed_step['loop'],
					array_flip(
						array(
							'source',
							'path',
							'input_count',
							'iteration_count',
							'failed_iteration',
							'failed_step_id',
							'failed_ability',
							'failed_warnings',
						)
					)
				);
				if ( ! empty( $loop_fields['failed_warnings'] ) ) {
					$has_warnings = true;
				}
				$failed_data['loop'] = $loop_fields;
			}

			$data['failed_step'] = $failed_data;
		}

		$message = sprintf(
			/* translators: 1: workflow ID, 2: MCP tool name, 3: contextual failure detail */
			__( 'Workflow #%1$d (%2$s) failed: %3$s', 'baton' ),
			$post_id,
			$tool_name,
			$base_error
		);

		if ( $has_warnings ) {
			$message .= ' ' . __( 'Check that your tool arguments match the tool inputSchema and that upstream fields resolve.', 'baton' );
		} elseif ( false === stripos( $base_error, 'Tools → Baton' ) && false === stripos( $base_error, 'Verify ' ) ) {
			$message .= ' ' . __( 'Verify the tool arguments against inputSchema or inspect this run in Tools → Baton.', 'baton' );
		}

		if ( '' !== $run_id ) {
			$message .= ' ' . sprintf(
				/* translators: %s: run UUID */
				__( 'Run ID: %s.', 'baton' ),
				$run_id
			);
		}

		return new WP_Error( 'baton_workflow_failed', $message, $data );
	}

	/**
	 * PHP 7.4-compatible sequential list check (`0..n-1`).
	 *
	 * @param array<mixed> $value Array to check.
	 * @return bool
	 */
	private static function is_sequential_list( array $value ): bool {
		if ( function_exists( 'array_is_list' ) ) {
			return array_is_list( $value );
		}

		$expected = 0;
		foreach ( $value as $key => $_unused ) {
			if ( $key !== $expected ) {
				return false;
			}
			++$expected;
		}
		return true;
	}

	/**
	 * Prepare a successful tool result for JSON serialization (WP 7.2+ preserves
	 * empty object vs array JSON shapes against the workflow's output schema).
	 *
	 * @param mixed $output  Raw workflow output.
	 * @param int   $post_id Workflow post ID.
	 * @return mixed Output prepared for JSON encoding (WP 7.2+), or raw.
	 */
	private static function prepare_tool_result( $output, int $post_id ) {
		if ( ! function_exists( 'wp_prepare_json_value_for_client' ) ) {
			return $output;
		}

		return wp_prepare_json_value_for_client(
			$output,
			Baton_Workflow_Abilities::get_output_schema( $post_id )
		);
	}
}
