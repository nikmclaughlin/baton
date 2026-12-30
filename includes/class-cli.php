<?php
/**
 * WP-CLI commands for Baton (external execution, CLI surface).
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * The `wp baton` command group: list / info / run for workflows that opted
 * in to the CLI external-execution surface (the `_baton_external_surfaces`
 * map contains 'cli').
 *
 * Gating mirrors the REST channel's invisibility semantics: a workflow
 * without the 'cli' surface is not listed and not runnable — "run" stops
 * with a generic not-found error before the runner executes anything.
 * WP-CLI already runs in admin context, so no permission surface is added;
 * like the REST channel, every CLI-triggered run appends an "External run"
 * log row (value { trigger: 'cli', input, success, error? }) to the
 * workflow's saved-values viewer.
 */
class Baton_CLI {

	/**
	 * Maximum byte size accepted for `--input-file` (1 MiB).
	 */
	public const MAX_INPUT_FILE_BYTES = 1048576;

	/**
	 * Enforce manage_options whenever WP-CLI was invoked with an explicit
	 * `--user` context (anonymous CLI user 0 remains admin-context by WP-CLI
	 * convention).
	 *
	 * @return bool True when allowed; false after WP_CLI::error().
	 */
	private function ensure_cli_permissions(): bool {
		if ( get_current_user_id() > 0 && ! current_user_can( 'manage_options' ) ) {
			WP_CLI::error( __( 'Insufficient permissions.', 'baton' ) );
			return false;
		}

		return true;
	}

	/**
	 * Strip ASCII/ANSI control characters from human-readable CLI output.
	 *
	 * @param string $text Raw text.
	 * @return string
	 */
	private function sanitize_cli_text( string $text ): string {
		$stripped = preg_replace( '/\x1B\[[0-9;?]*[ -\/]*[@-~]/', '', $text );
		$stripped = preg_replace( '/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/', '', is_string( $stripped ) ? $stripped : $text );

		return is_string( $stripped ) ? $stripped : $text;
	}

	/**
	 * Neutralize spreadsheet formula prefixes (=, +, -, @, tab, CR) on CSV export.
	 *
	 * @param string $value Raw cell value.
	 * @return string
	 */
	private function sanitize_csv_cell( string $value ): string {
		if ( '' !== $value && in_array( $value[0], array( '=', '+', '-', '@', "\t", "\r" ), true ) ) {
			return "'" . $value;
		}

		return $value;
	}

	/**
	 * Register the command group with WP-CLI.
	 *
	 * Hooked at cli_init; no-op outside WP-CLI, where the WP_CLI constant
	 * (and class) does not exist.
	 */
	public static function register(): void {
		if ( ! defined( 'WP_CLI' ) || ! WP_CLI || ! class_exists( 'WP_CLI' ) ) {
			return;
		}

		WP_CLI::add_command(
			'baton',
			self::class,
			array(
				'shortdesc' => __( 'Baton workflow CLI surface (list, info, run).', 'baton' ),
			)
		);
	}

	/**
	 * List workflows exposed for CLI execution.
	 *
	 * ## OPTIONS
	 *
	 * [--format=<format>]
	 * : Render one row per workflow as table, json, or csv. Default: table.
	 *
	 * ## EXAMPLES
	 *
	 *     # See which workflows can run under WP-CLI
	 *     wp baton list
	 *
	 *     # Machine-readable list for scripts
	 *     wp baton list --format=json
	 *
	 * @param array<int, string>   $args       Positional args (unused).
	 * @param array<string, mixed> $assoc_args Associative args.
	 * @return void
	 */
	public function list( array $args, array $assoc_args ): void {
		if ( ! $this->ensure_cli_permissions() ) {
			return;
		}

		$format = $this->format_from_args( $assoc_args, array( 'table', 'json', 'csv' ), 'table' );

		$items = array();
		foreach ( Baton_Workflow_CPT::get_exposed_workflows( Baton_Workflow_CPT::SURFACE_CLI ) as $post ) {
			$row = $this->list_row( $post );
			if ( 'csv' === $format ) {
				$row['title']    = $this->sanitize_csv_cell( $row['title'] );
				$row['surfaces'] = $this->sanitize_csv_cell( $row['surfaces'] );
			} elseif ( 'table' === $format ) {
				$row['title'] = $this->sanitize_cli_text( $row['title'] );
			}
			$items[] = $row;
		}

		if ( empty( $items ) && 'json' !== $format ) {
			WP_CLI::success( __( 'No workflows are exposed for CLI execution.', 'baton' ) );
			return;
		}

		WP_CLI\Utils\format_items(
			$format,
			$items,
			array( 'id', 'title', 'surfaces', 'steps' )
		);
	}

	/**
	 * Show details for one workflow exposed for CLI execution.
	 *
	 * Gating matches `wp baton run`: missing, unpublished, or unexposed
	 * workflows all get the same generic error (mirrors the REST channel's
	 * 404 invisibility).
	 *
	 * ## OPTIONS
	 *
	 * <id>
	 * : Workflow post ID.
	 *
	 * ## EXAMPLES
	 *
	 *     wp baton info 12
	 *
	 * @param array<int, string>   $args       Positional args.
	 * @param array<string, mixed> $assoc_args Associative args (unused).
	 * @return void
	 */
	public function info( array $args, array $assoc_args ): void { // phpcs:ignore Generic.CodeAnalysis.UnusedFunctionParameter -- WP-CLI dispatch always passes both arrays.
		if ( ! $this->ensure_cli_permissions() ) {
			return;
		}

		$post_id = $this->positional_id( $args );

		if ( ! Baton_Workflow_CPT::is_exposed_on_surface( $post_id, Baton_Workflow_CPT::SURFACE_CLI ) ) {
			WP_CLI::error( $this->not_runnable_error() );
			return;
		}

		$post = get_post( $post_id );
		if ( ! $post instanceof WP_Post ) {
			WP_CLI::error( $this->not_runnable_error() );
			return;
		}

		$data = $this->info_data( $post );

		WP_CLI::line(
			sprintf(
				/* translators: %s: workflow title */
				__( 'Title: %s', 'baton' ),
				$this->sanitize_cli_text( $data['title'] )
			)
		);
		WP_CLI::line(
			sprintf(
				/* translators: %s: post status, e.g. publish */
				__( 'Status: %s', 'baton' ),
				$data['status']
			)
		);
		WP_CLI::line(
			sprintf(
				/* translators: %s: comma-separated surface slugs */
				__( 'Surfaces: %s', 'baton' ),
				$data['surfaces']
			)
		);

		if ( empty( $data['steps'] ) ) {
			WP_CLI::line( __( 'Steps: (none)', 'baton' ) );
		} else {
			WP_CLI::line(
				sprintf(
				/* translators: %d: number of workflow steps */
					__( 'Steps: %d', 'baton' ),
					count( $data['steps'] )
				)
			);
			foreach ( $data['steps'] as $step ) {
				WP_CLI::line(
					sprintf(
						/* translators: 1: one-based step number, 2: ability name */
						__( '  %1$d. %2$s', 'baton' ),
						(int) $step['index'] + 1,
						$step['ability']
					)
				);
			}
		}

		$this->render_newest_run( $data['newest_run'] );
	}

	/**
	 * Run a workflow exposed for CLI execution.
	 *
	 * ## OPTIONS
	 *
	 * <id>
	 * : Workflow post ID.
	 *
	 * [--input=<json>]
	 * : Run input as a JSON object; replaces the workflow's saved initial input. Pass either --input or --input-file, not both.
	 *
	 * [--input-file=<path>]
	 * : Read the run input JSON object from a file.
	 *
	 * [--format=<format>]
	 * : Render the run report as table (human readable) or json (the raw runner report). Default: table.
	 *
	 * ## EXAMPLES
	 *
	 *     # Run and inspect the step-by-step report
	 *     wp baton run 12
	 *
	 *     # Run with a JSON input object
	 *     wp baton run 12 --input='{"cursor":"a1b2"}'
	 *
	 *     # Script the raw runner report
	 *     wp baton run 12 --input-file=/tmp/input.json --format=json
	 *
	 * @param array<int, string>   $args       Positional args.
	 * @param array<string, mixed> $assoc_args Associative args.
	 * @return void
	 */
	public function run( array $args, array $assoc_args ): void {
		if ( ! $this->ensure_cli_permissions() ) {
			return;
		}

		$post_id = $this->positional_id( $args );

		// Validate the request shape before running (mirrors the admin REST
		// endpoint's bad-request-before-run ordering).
		$format = $this->format_from_args( $assoc_args, array( 'table', 'json' ), 'table' );

		// Strict CLI gating: exposed-or-nothing (the workflow must exist, be
		// published, and carry the 'cli' surface).
		if ( ! Baton_Workflow_CPT::is_exposed_on_surface( $post_id, Baton_Workflow_CPT::SURFACE_CLI ) ) {
			WP_CLI::error( $this->not_runnable_error() );
			return;
		}

		$resolved = $this->resolve_input( $assoc_args );
		if ( null === $resolved ) {
			return;
		}

		$definition = Baton_Workflow_CPT::get_definition( $post_id );
		if ( $resolved['provided'] ) {
			$definition['initial_input'] = Baton_Input_Sanitizer::sanitize_input_array( $resolved['input'] );
		}

		$report = Baton_Workflow_Runner::run( $definition, $post_id );

		// Channel-triggered run: append the same "External run" log row the
		// REST channel writes. Write failures are silent.
		Baton_External_Execution::log_run( Baton_Workflow_CPT::SURFACE_CLI, $post_id, $resolved['input'], $report );

		if ( 'json' === $format ) {
			WP_CLI::line( (string) wp_json_encode( $report ) );
		} else {
			$this->render_run_report( $report );
		}

		if ( empty( $report['success'] ) ) {
			WP_CLI::error(
				sprintf(
				/* translators: %s: workflow error from the runner report */
					__( 'Run failed: %s', 'baton' ),
					(string) ( $report['error'] ?? __( 'Unknown error.', 'baton' ) )
				)
			);
		}
	}

	/**
	 * One `wp baton list` row for a CLI-exposed workflow.
	 *
	 * @param WP_Post $post Workflow post.
	 * @return array{id: int, title: string, surfaces: string, steps: int}
	 */
	private function list_row( WP_Post $post ): array {
		$post_id    = (int) $post->ID;
		$definition = Baton_Workflow_CPT::get_definition( $post_id );

		return array(
			'id'       => $post_id,
			'title'    => (string) $post->post_title,
			'surfaces' => implode( ', ', Baton_Workflow_CPT::get_surfaces( $post_id ) ),
			'steps'    => count( is_array( $definition['steps'] ?? null ) ? $definition['steps'] : array() ),
		);
	}

	/**
	 * Inspection data for `wp baton info`.
	 *
	 * @param WP_Post $post Validated CLI-exposed workflow post.
	 * @return array{title: string, status: string, surfaces: string, steps: array<int, array{index: int, ability: string}>, newest_run: array<string, mixed>|null}
	 */
	private function info_data( WP_Post $post ): array {
		$post_id    = (int) $post->ID;
		$definition = Baton_Workflow_CPT::get_definition( $post_id );
		$steps      = array();

		foreach ( ( $definition['steps'] ?? array() ) as $index => $step ) {
			if ( ! is_array( $step ) ) {
				continue;
			}

			if ( Baton_Workflow_CPT::is_loop_container( $step ) ) {
				$inner_count = is_array( $step['steps'] ?? null ) ? count( $step['steps'] ) : 0;
				$label       = isset( $step['label'] ) && is_string( $step['label'] ) && '' !== $step['label']
					? sprintf( 'loop (%s, %d steps)', $step['label'], $inner_count )
					: sprintf( 'loop (%d steps)', $inner_count );
				$ability     = $label;
			} else {
				$ability = isset( $step['ability'] ) ? (string) $step['ability'] : '';
			}

			$steps[] = array(
				'index'   => (int) $index,
				'ability' => $ability,
			);
		}

		$surfaces = Baton_Workflow_CPT::get_surfaces( $post_id );

		return array(
			'title'      => (string) $post->post_title,
			'status'     => (string) $post->post_status,
			'surfaces'   => implode( ', ', $surfaces ),
			'steps'      => $steps,
			'newest_run' => $this->newest_run_summary( $post_id ),
		);
	}

	/**
	 * Newest saved run for a workflow (the runner tags every row a run
	 * writes with its UUID; Baton_Saved_Values rows read back newest-first).
	 *
	 * @param int $post_id Workflow post ID.
	 * @return array<string, mixed>|null Run summary keys: run_id, kind, label, success, trigger, error; null when nothing was saved.
	 */
	private function newest_run_summary( int $post_id ): ?array {
		$row = Baton_Saved_Values::newest_run_row( $post_id );
		if ( null === $row || '' === $row['run_id'] ) {
			return null;
		}

		$summary = array(
			'run_id'  => $row['run_id'],
			'kind'    => $row['kind'],
			'label'   => $row['label'],
			'success' => null,
			'trigger' => null,
			'error'   => null,
		);

		if ( is_array( $row['value'] ) ) {
			if ( isset( $row['value']['trigger'] ) && is_string( $row['value']['trigger'] ) ) {
				$summary['trigger'] = $row['value']['trigger'];
			}
			if ( isset( $row['value']['success'] ) && is_bool( $row['value']['success'] ) ) {
				$summary['success'] = $row['value']['success'];
			}
			if ( isset( $row['value']['error'] ) ) {
				$summary['error'] = (string) $row['value']['error'];
			}
		}

		return $summary;
	}

	/**
	 * Resolve the run input from --input / --input-file.
	 *
	 * A present flag replaces the stored initial input (the empty object
	 * `{}` clears it, matching the admin run endpoint); absent flags keep
	 * the saved input. JSON must decode to an object — errors exit.
	 *
	 * @param array<string, mixed> $assoc_args WP-CLI associative args.
	 * @return array{input: array<string, mixed>, provided: bool}|null Null after WP_CLI::error() exits (never reached at runtime).
	 */
	private function resolve_input( array $assoc_args ): ?array {
		$has_input = array_key_exists( 'input', $assoc_args );
		$has_file  = array_key_exists( 'input-file', $assoc_args );

		if ( $has_input && $has_file ) {
			WP_CLI::error( __( 'Pass only one of --input or --input-file.', 'baton' ) );
			return null;
		}

		if ( ! $has_input && ! $has_file ) {
			return array(
				'input'    => array(),
				'provided' => false,
			);
		}

		if ( $has_file ) {
			$raw_file = is_string( $assoc_args['input-file'] ) ? trim( $assoc_args['input-file'] ) : '';
			if (
				'' === $raw_file
				|| false !== strpos( $raw_file, '://' )
				|| is_link( $raw_file )
				|| ! is_file( $raw_file )
				|| ! is_readable( $raw_file )
			) {
				WP_CLI::error(
					sprintf(
					/* translators: %s: file path */
						__( 'Input file "%s" is not readable.', 'baton' ),
						$raw_file
					)
				);
				return null;
			}

			$file_size = filesize( $raw_file );
			if ( false !== $file_size && $file_size > self::MAX_INPUT_FILE_BYTES ) {
				WP_CLI::error(
					sprintf(
					/* translators: %d: maximum byte size */
						__( 'Input file exceeds the maximum allowed size (%d bytes).', 'baton' ),
						self::MAX_INPUT_FILE_BYTES
					)
				);
				return null;
			}

			// phpcs:ignore WordPress.WP.AlternativeFunctions.file_get_contents_file_get_contents -- CLI passes a validated local file path with bounded read; wp_remote_get() targets URLs, not local files.
			$raw_input = (string) file_get_contents( $raw_file, false, null, 0, self::MAX_INPUT_FILE_BYTES + 1 );
			if ( strlen( $raw_input ) > self::MAX_INPUT_FILE_BYTES ) {
				WP_CLI::error(
					sprintf(
					/* translators: %d: maximum byte size */
						__( 'Input file exceeds the maximum allowed size (%d bytes).', 'baton' ),
						self::MAX_INPUT_FILE_BYTES
					)
				);
				return null;
			}
		} else {
			$raw_input = is_string( $assoc_args['input'] ) ? $assoc_args['input'] : '';
		}

		$trimmed = ltrim( $raw_input );
		if ( '' === $trimmed ) {
			WP_CLI::error( __( 'Invalid input JSON: expected an object.', 'baton' ) );
			return null;
		}

		$decoded = json_decode( $raw_input, true, 32 );
		if ( JSON_ERROR_NONE !== json_last_error() ) {
			WP_CLI::error( __( 'Invalid input JSON: expected an object.', 'baton' ) );
			return null;
		}

		if ( '[' === $trimmed[0] ) {
			WP_CLI::error( __( 'Invalid input JSON: expected an object, not a JSON array.', 'baton' ) );
			return null;
		}

		if ( '{' !== $trimmed[0] || ! is_array( $decoded ) ) {
			WP_CLI::error( __( 'Invalid input JSON: expected an object.', 'baton' ) );
			return null;
		}

		return array(
			'input'    => $decoded,
			'provided' => true,
		);
	}

	/**
	 * Human-readable rendering of the runner report (default format).
	 *
	 * @param array<string, mixed> $report Runner report.
	 */
	private function render_run_report( array $report ): void {
		WP_CLI::line(
			sprintf(
			/* translators: %s: run ID */
				__( 'Run ID: %s', 'baton' ),
				(string) ( $report['run_id'] ?? '' )
			)
		);

		$steps = is_array( $report['steps'] ?? null ) ? $report['steps'] : array();

		if ( empty( $steps ) ) {
			WP_CLI::line( __( 'No steps run.', 'baton' ) );
		}

		$position = 1;
		foreach ( $steps as $step ) {
			if ( ! is_array( $step ) ) {
				continue;
			}

			$success    = ! empty( $step['success'] );
			$step_label = Baton_Workflow_CPT::STEP_TYPE_LOOP === ( $step['type'] ?? '' )
				? ( '' !== (string) ( $step['label'] ?? '' ) ? sprintf( 'Loop (%s)', (string) $step['label'] ) : 'Loop' )
				: (string) ( $step['ability'] ?? '' );
			WP_CLI::line(
				sprintf(
				/* translators: 1: one-based step position, 2: ok/failed state, 3: ability or container label */
					__( 'Step %1$d [%2$s] %3$s', 'baton' ),
					$position,
					$success ? 'ok' : 'failed',
					$step_label
				)
			);

			foreach ( (array) ( $step['warnings'] ?? array() ) as $warning ) {
				WP_CLI::warning( (string) $warning );
			}

			if ( ! $success && isset( $step['error'] ) ) {
				WP_CLI::line(
					sprintf(
					/* translators: %s: step error message */
						__( 'Error: %s', 'baton' ),
						(string) $step['error']
					)
				);
			}

			if ( $success && isset( $step['output'] ) ) {
				WP_CLI::line(
					sprintf(
					/* translators: %s: step output, JSON-encoded */
						__( 'Output: %s', 'baton' ),
						(string) wp_json_encode( $step['output'] )
					)
				);
			}

			++$position;
		}
	}

	/**
	 * Render the newest saved run summary (or its absence).
	 *
	 * @param array<string, mixed>|null $run Run summary from newest_run_summary().
	 */
	private function render_newest_run( ?array $run ): void {
		if ( null === $run ) {
			WP_CLI::line( __( 'Newest run: (none saved)', 'baton' ) );
			return;
		}

		$line = sprintf(
			/* translators: 1: run ID, 2: row kind, 3: label */
			__( 'Newest run: %1$s (%2$s "%3$s")', 'baton' ),
			(string) $run['run_id'],
			(string) $run['kind'],
			(string) $run['label']
		);

		if ( null !== $run['trigger'] ) {
			$line .= sprintf(
				/* translators: %s: trigger channel */
				__( ', triggered via %s', 'baton' ),
				(string) $run['trigger']
			);
		}

		if ( null !== $run['success'] ) {
			$line .= $run['success']
				? __( ', success', 'baton' )
				: __( ', failed', 'baton' );
		}

		if ( null !== $run['error'] && '' !== $run['error'] ) {
			$line .= sprintf(
				/* translators: %s: run error message */
				__( ' — %s', 'baton' ),
				(string) $run['error']
			);
		}

		WP_CLI::line( $line );
	}

	/**
	 * Validated --format value from the CLI args (lowercase).
	 *
	 * @param array<string, mixed> $assoc_args WP-CLI associative args.
	 * @param array<int, string>   $allowed    Allowed format slugs.
	 * @param string               $fallback   Default format.
	 * @return string Valid format slug.
	 */
	private function format_from_args( array $assoc_args, array $allowed, string $fallback ): string {
		$format = isset( $assoc_args['format'] ) && is_string( $assoc_args['format'] )
			? strtolower( trim( $assoc_args['format'] ) )
			: $fallback;

		if ( ! in_array( $format, $allowed, true ) ) {
			WP_CLI::error(
				sprintf(
				/* translators: 1: provided format, 2: comma-separated valid formats */
					__( 'Invalid format: %1$s (choose %2$s).', 'baton' ),
					$format,
					implode( ', ', $allowed )
				)
			);
		}

		return $format;
	}

	/**
	 * First positional argument as a workflow post ID (0 when absent).
	 *
	 * @param array<int, string> $args Positional args.
	 * @return int
	 */
	private function positional_id( array $args ): int {
		$raw = trim( (string) ( $args[0] ?? '' ) );

		return 1 === preg_match( '/^[1-9]\d*$/', $raw ) ? (int) $raw : 0;
	}

	/**
	 * Generic not-found/not-exposed error (mirrors the REST channel's 404
	 * invisibility; shared by `wp baton run` and `wp baton info`).
	 *
	 * @return string
	 */
	private function not_runnable_error(): string {
		return __(
			'Workflow not found or not exposed for CLI execution. Run "wp baton list" to see exposed workflows.',
			'baton'
		);
	}
}
