<?php
/**
 * Storage for Baton's saved workflow values.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * One custom table for Baton's memory: save/state/log rows are the same act
 * ("record a value during a run") with different retention semantics.
 *
 * - save  (baton/save-output): append-only records, keyed by user label.
 * - state (baton/save-state):  one row per (workflow_id, label), newest wins.
 * - log   (baton/log):         per-run inspectable entries; never loaded back.
 */
final class Baton_Saved_Values {

	public const KIND_SAVE = 'save';

	public const KIND_STATE = 'state';

	public const KIND_LOG = 'log';

	/**
	 * Cap for a single stored value, in bytes (~1MB).
	 */
	public const MAX_VALUE_BYTES = 1048576;

	/**
	 * Cap for the label column payload, in characters (VARCHAR(191) headroom).
	 */
	public const MAX_LABEL_CHARS = 190;

	/**
	 * Cap for run_id and step_id columns (VARCHAR(64)).
	 */
	public const MAX_ID_CHARS = 64;

	/**
	 * Default maximum rows returned by rows_for_workflow() to prevent OOM.
	 */
	public const DEFAULT_WORKFLOW_ROW_LIMIT = 200;

	/**
	 * Default maximum append-only (save + log) rows retained per workflow.
	 */
	public const MAX_ROWS_PER_WORKFLOW = 500;

	/**
	 * Default maximum value characters fetched per row for viewer previews.
	 * Safely exceeds Baton_Run_Viewer::VALUE_DISPLAY_MAX (8192) while preventing
	 * large LONGTEXT blobs from exhausting PHP memory.
	 */
	public const DEFAULT_PREVIEW_VALUE_CHARS = 16384;

	/**
	 * Current custom-table schema version (triggers dbDelta on plugin upgrades).
	 */
	public const DB_VERSION = '3';

	/**
	 * Option name storing the installed custom-table schema version.
	 */
	public const OPTION_DB_VERSION = 'baton_db_version';

	/**
	 * Cached table-existence results keyed by full table name (multisite-safe
	 * across switch_to_blog()).
	 *
	 * @var array<string, bool>
	 */
	private static $table_exists_cache = array();

	/**
	 * Full table name for the current site prefix.
	 *
	 * @return string
	 */
	public static function table_name(): string {
		global $wpdb;

		return $wpdb->prefix . 'baton_saved_values';
	}

	/**
	 * Table schema for dbDelta.
	 *
	 * @return string
	 */
	public static function schema(): string {
		global $wpdb;

		$charset_collate = $wpdb->get_charset_collate();
		$table           = self::table_name();

		return "CREATE TABLE {$table} (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	kind VARCHAR(16) NOT NULL DEFAULT '',
	workflow_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
	run_id VARCHAR(64) NOT NULL DEFAULT '',
	label VARCHAR(191) NOT NULL DEFAULT '',
	value LONGTEXT NOT NULL,
	step_id VARCHAR(64) NOT NULL DEFAULT '',
	created_at DATETIME NOT NULL,
	PRIMARY KEY  (id),
	KEY workflow_id (workflow_id),
	KEY run_id (run_id),
	KEY wf_kind_label (workflow_id,kind,label,id),
	KEY wf_kind_id (workflow_id,kind,id),
	KEY wf_run (workflow_id,run_id)
	) {$charset_collate};";
	}

	/**
	 * Create/migrate the table (dbDelta) — plugin activation path, schema
	 * upgrades, and the admin "Run database migration" repair action.
	 */
	public static function install(): void {
		if ( ! function_exists( 'dbDelta' ) ) {
			require_once ABSPATH . 'wp-admin/includes/upgrade.php';
		}

		dbDelta( self::schema() );
		update_option( self::OPTION_DB_VERSION, self::DB_VERSION, true );

		unset( self::$table_exists_cache[ self::table_name() ] );
	}

	/**
	 * Apply schema upgrades (e.g. new composite indexes) when the plugin is
	 * updated without running the activation hook.
	 */
	public static function maybe_upgrade(): void {
		if ( self::DB_VERSION === (string) get_option( self::OPTION_DB_VERSION, '' ) ) {
			return;
		}

		if ( ! self::table_exists() ) {
			return;
		}

		self::install();
	}

	/**
	 * Drop the table (plugin uninstall path).
	 */
	public static function uninstall(): void {
		global $wpdb;

		$table = self::table_name();
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.SchemaChange, WordPress.DB.PreparedSQL.NotPrepared, WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- DDL cannot be prepared; identifier built from $wpdb->prefix.
		$wpdb->query( 'DROP TABLE IF EXISTS ' . $table );

		unset( self::$table_exists_cache[ $table ] );
	}

	/**
	 * Whether the storage table exists (static-cached per table name so
	 * multisite switch_to_blog() stays accurate).
	 *
	 * @return bool
	 */
	public static function table_exists(): bool {
		$table = self::table_name();
		if ( array_key_exists( $table, self::$table_exists_cache ) ) {
			return self::$table_exists_cache[ $table ];
		}

		global $wpdb;

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.SchemaChange, WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Introspection query; identifier built from $wpdb->prefix, value is prepared.
		$found = $wpdb->get_var( $wpdb->prepare( 'SHOW TABLES LIKE %s', $wpdb->esc_like( $table ) ) );

		self::$table_exists_cache[ $table ] = is_string( $found ) && $found === $table;

		return self::$table_exists_cache[ $table ];
	}

	/**
	 * Append a save/log row.
	 *
	 * Repeated labels are allowed for `save` (records scale with objects);
	 * `log` rows are tagged with the run for the per-run timeline.
	 *
	 * @param string $kind        KIND_SAVE or KIND_LOG.
	 * @param int    $workflow_id Workflow post ID.
	 * @param string $run_id      Runner-generated execution ID.
	 * @param string $label       User label (save) or message headline (log).
	 * @param mixed  $value       Payload stored JSON-encoded.
	 * @param string $step_id     Editor node id that wrote the row.
	 * @return array{id: int|null, truncated: bool} Row summary; id is null on write failure.
	 */
	public static function append( string $kind, int $workflow_id, string $run_id, string $label, $value, string $step_id = '' ): array {
		if ( self::KIND_SAVE !== $kind && self::KIND_LOG !== $kind ) {
			// Only save/log rows append; state rows must go through upsert_state().
			return array(
				'id'        => null,
				'truncated' => false,
			);
		}

		$result = self::insert_row( $kind, $workflow_id, $run_id, $label, $value, $step_id );

		if ( null !== $result['id'] && $workflow_id > 0 ) {
			self::prune_workflow_rows( $workflow_id );
		}

		return $result;
	}

	/**
	 * Upsert a state row keyed by (workflow_id, label, kind='state') — one row
	 * per label, newest values win. Uses a short MySQL advisory lock keyed on
	 * (table, workflow_id, label) so concurrent external runs do not create
	 * duplicate state rows.
	 *
	 * @param int    $workflow_id Workflow post ID.
	 * @param string $run_id      Runner-generated execution ID.
	 * @param string $label       User label.
	 * @param mixed  $value       Payload stored JSON-encoded.
	 * @param string $step_id     Editor node id that wrote the row.
	 * @return array{id: int|null, truncated: bool} Row summary; id is null on write failure.
	 */
	public static function upsert_state( int $workflow_id, string $run_id, string $label, $value, string $step_id = '' ): array {
		global $wpdb;

		$label   = self::truncate_label( $label );
		$run_id  = self::truncate_id( $run_id );
		$step_id = self::truncate_id( $step_id );

		$lock_name     = 'baton_st_' . md5( self::table_name() . '|' . $workflow_id . '|' . $label );
		$lock_acquired = false;

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Advisory lock serializes concurrent state upserts.
		$lock_result   = $wpdb->get_var( $wpdb->prepare( 'SELECT GET_LOCK( %s, 2 )', $lock_name ) );
		$lock_acquired = ( '1' === (string) $lock_result );

		try {
			$sql = 'SELECT id FROM ' . self::table_name() . ' WHERE workflow_id = %d AND kind = %s AND label = %s ORDER BY id DESC LIMIT 1';

			// phpcs:ignore WordPress.DB.PreparedSQL.NotPrepared, WordPress.DB.PreparedSQL.InterpolatedNotPrepared, WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Table identifier built from $wpdb->prefix; values are prepared.
			$existing_id = (int) $wpdb->get_var( $wpdb->prepare( $sql, $workflow_id, self::KIND_STATE, $label ) );

			if ( $existing_id > 0 ) {
				$encoded = self::encode_value( $value );
				if ( null === $encoded['json'] ) {
					return array(
						'id'        => null,
						'truncated' => false,
					);
				}

				// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Value storage CRUD; no cache API for this table.
				$updated = $wpdb->update(
					self::table_name(),
					array(
						'run_id'     => $run_id,
						'value'      => $encoded['json'],
						'step_id'    => $step_id,
						'created_at' => current_time( 'mysql', true ),
					),
					array( 'id' => $existing_id ),
					array( '%s', '%s', '%s', '%s' ),
					array( '%d' )
				);

				return array(
					'id'        => ( false !== $updated ) ? $existing_id : null,
					'truncated' => $encoded['truncated'],
				);
			}

			return self::insert_row( self::KIND_STATE, $workflow_id, $run_id, $label, $value, $step_id );
		} finally {
			if ( $lock_acquired ) {
				// Preserve any storage error from the write above so
				// RELEASE_LOCK()'s successful query does not clear $wpdb->last_error.
				$prior_error = (string) $wpdb->last_error;
				// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Release advisory lock acquired above.
				$wpdb->get_var( $wpdb->prepare( 'SELECT RELEASE_LOCK( %s )', $lock_name ) );
				if ( '' !== $prior_error ) {
					$wpdb->last_error = $prior_error;
				}
			}
		}
	}

	/**
	 * Newest-wins lookup by label across save/state rows.
	 *
	 * @param string $label       User label.
	 * @param int    $workflow_id Workflow scope.
	 * @param string $from_run_id Optional run scope for save-output history.
	 * @return array<string, mixed>|null Row (with decoded `value`) or null when not found.
	 */
	public static function find( string $label, int $workflow_id = 0, string $from_run_id = '' ): ?array {
		global $wpdb;

		$label = self::truncate_label( $label );
		$table = self::table_name();

		if ( '' !== $from_run_id ) {
			// Two single-kind point lookups avoid filesort/range scans on kind IN (...)
			// by hitting wf_kind_label (workflow_id, kind, label, id) backward.
			$sql = "(SELECT * FROM {$table} WHERE workflow_id = %d AND kind = %s AND label = %s AND run_id = %s ORDER BY id DESC LIMIT 1)"
				. ' UNION ALL '
				. "(SELECT * FROM {$table} WHERE workflow_id = %d AND kind = %s AND label = %s AND run_id = %s ORDER BY id DESC LIMIT 1)"
				. ' ORDER BY id DESC LIMIT 1';

			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Table identifier built from $wpdb->prefix; values are prepared.
			$row = $wpdb->get_row(
				$wpdb->prepare(
					$sql, // phpcs:ignore WordPress.DB.PreparedSQL.NotPrepared -- Table identifier built from $wpdb->prefix; values are prepared.
					$workflow_id,
					self::KIND_SAVE,
					$label,
					$from_run_id,
					$workflow_id,
					self::KIND_STATE,
					$label,
					$from_run_id
				),
				ARRAY_A
			);
		} else {
			$sql = "(SELECT * FROM {$table} WHERE workflow_id = %d AND kind = %s AND label = %s ORDER BY id DESC LIMIT 1)"
				. ' UNION ALL '
				. "(SELECT * FROM {$table} WHERE workflow_id = %d AND kind = %s AND label = %s ORDER BY id DESC LIMIT 1)"
				. ' ORDER BY id DESC LIMIT 1';

			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Table identifier built from $wpdb->prefix; values are prepared.
			$row = $wpdb->get_row(
				$wpdb->prepare(
					$sql, // phpcs:ignore WordPress.DB.PreparedSQL.NotPrepared -- Table identifier built from $wpdb->prefix; values are prepared.
					$workflow_id,
					self::KIND_SAVE,
					$label,
					$workflow_id,
					self::KIND_STATE,
					$label
				),
				ARRAY_A
			);
		}

		if ( ! is_array( $row ) ) {
			return null;
		}

		return self::format_row( $row );
	}

	/**
	 * Stored rows for one workflow, newest-first, bounded to avoid OOM on
	 * long-running workflows with large histories.
	 *
	 * Uses a deferred join so InnoDB resolves the page via an index-only
	 * backward scan on `workflow_id` (which appends PK `id`) instead of
	 * scanning the PRIMARY clustered index across other workflows.
	 *
	 * @param int $workflow_id Workflow post ID.
	 * @param int $limit       Max rows to fetch (0 = filterable DEFAULT_WORKFLOW_ROW_LIMIT).
	 * @param int $offset      Optional row offset for pagination.
	 * @return array<int, array<string, mixed>> Rows (newest-first, decoded `value`).
	 */
	public static function rows_for_workflow( int $workflow_id, int $limit = 0, int $offset = 0 ): array {
		global $wpdb;

		if ( $limit <= 0 ) {
			$limit = max( 1, (int) apply_filters( 'baton_saved_values_workflow_row_limit', self::DEFAULT_WORKFLOW_ROW_LIMIT ) );
		}
		$offset = max( 0, $offset );
		$table  = self::table_name();

		$sql = "SELECT t.* FROM {$table} t INNER JOIN (SELECT id FROM {$table} WHERE workflow_id = %d ORDER BY id DESC LIMIT %d OFFSET %d) sub ON t.id = sub.id ORDER BY t.id DESC";

		// phpcs:ignore WordPress.DB.PreparedSQL.NotPrepared, WordPress.DB.PreparedSQL.InterpolatedNotPrepared, WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Table identifier built from $wpdb->prefix; values are prepared.
		$results = $wpdb->get_results( $wpdb->prepare( $sql, $workflow_id, $limit, $offset ), ARRAY_A );

		if ( ! is_array( $results ) ) {
			return array();
		}

		return array_map( array( self::class, 'format_row' ), $results );
	}

	/**
	 * Viewer-optimized stored rows for one workflow, newest-first.
	 *
	 * Uses the deferred join from rows_for_workflow() and truncates `value` in
	 * SQL via LEFT() so large LONGTEXT blobs are never loaded into PHP memory
	 * just to be truncated for display.
	 *
	 * @param int $workflow_id     Workflow post ID.
	 * @param int $max_value_chars Maximum characters of `value` to fetch in SQL.
	 * @param int $limit           Max rows to fetch (0 = filterable DEFAULT_WORKFLOW_ROW_LIMIT).
	 * @param int $offset          Optional row offset for pagination.
	 * @return array<int, array<string, mixed>> Rows (newest-first, decoded `value`, plus `value_bytes` and `value_truncated`).
	 */
	public static function rows_for_workflow_preview(
		int $workflow_id,
		int $max_value_chars = self::DEFAULT_PREVIEW_VALUE_CHARS,
		int $limit = 0,
		int $offset = 0
	): array {
		global $wpdb;

		if ( $limit <= 0 ) {
			$limit = max( 1, (int) apply_filters( 'baton_saved_values_workflow_row_limit', self::DEFAULT_WORKFLOW_ROW_LIMIT ) );
		}
		$offset          = max( 0, $offset );
		$max_value_chars = max( 1, $max_value_chars );
		$table           = self::table_name();

		$sql = "SELECT t.id, t.kind, t.workflow_id, t.run_id, t.label, LEFT(t.value, %d) AS value, OCTET_LENGTH(t.value) AS value_bytes, t.step_id, t.created_at FROM {$table} t INNER JOIN (SELECT id FROM {$table} WHERE workflow_id = %d ORDER BY id DESC LIMIT %d OFFSET %d) sub ON t.id = sub.id ORDER BY t.id DESC";

		// phpcs:ignore WordPress.DB.PreparedSQL.NotPrepared, WordPress.DB.PreparedSQL.InterpolatedNotPrepared, WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Table identifier built from $wpdb->prefix; values are prepared.
		$results = $wpdb->get_results( $wpdb->prepare( $sql, $max_value_chars, $workflow_id, $limit, $offset ), ARRAY_A );

		if ( ! is_array( $results ) ) {
			return array();
		}

		$rows = array();
		foreach ( $results as $row ) {
			$raw_value     = (string) $row['value'];
			$value_bytes   = (int) ( $row['value_bytes'] ?? 0 );
			$sql_truncated = strlen( $raw_value ) < $value_bytes;
			$rows[]        = array(
				'id'              => (int) $row['id'],
				'kind'            => (string) $row['kind'],
				'workflow_id'     => (int) $row['workflow_id'],
				'run_id'          => (string) $row['run_id'],
				'label'           => (string) $row['label'],
				'value'           => $sql_truncated ? $raw_value : self::decode_value( $raw_value ),
				'value_bytes'     => $value_bytes,
				'value_truncated' => $sql_truncated,
				'step_id'         => (string) $row['step_id'],
				'created_at'      => (string) $row['created_at'],
			);
		}

		return $rows;
	}

	/**
	 * Newest stored row with a non-empty run_id for one workflow (O(1) LIMIT 1
	 * query for `wp baton info`, avoiding loading the workflow's full history).
	 *
	 * @param int $workflow_id Workflow post ID.
	 * @return array<string, mixed>|null Formatted row or null when none exists.
	 */
	public static function newest_run_row( int $workflow_id ): ?array {
		global $wpdb;

		$sql = 'SELECT * FROM ' . self::table_name() . " WHERE workflow_id = %d AND run_id <> '' ORDER BY id DESC LIMIT 1";

		// phpcs:ignore WordPress.DB.PreparedSQL.NotPrepared, WordPress.DB.PreparedSQL.InterpolatedNotPrepared, WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Table identifier built from $wpdb->prefix; values are prepared.
		$row = $wpdb->get_row( $wpdb->prepare( $sql, $workflow_id ), ARRAY_A );

		if ( ! is_array( $row ) ) {
			return null;
		}

		return self::format_row( $row );
	}

	/**
	 * Delete every stored row belonging to a workflow (called on workflow post
	 * permanent deletion so orphaned data does not accumulate in the table).
	 *
	 * @param int $workflow_id Workflow post ID.
	 * @return int Number of rows deleted.
	 */
	public static function delete_for_workflow( int $workflow_id ): int {
		global $wpdb;

		if ( $workflow_id <= 0 || ! self::table_exists() ) {
			return 0;
		}

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Value storage cleanup; no cache API for this table.
		$deleted = $wpdb->delete( self::table_name(), array( 'workflow_id' => $workflow_id ), array( '%d' ) );

		return is_int( $deleted ) ? $deleted : 0;
	}

	/**
	 * Enforce per-workflow retention cap on append-only (`save` and `log`)
	 * rows while keeping `state` rows intact.
	 *
	 * @param int $workflow_id Workflow post ID.
	 * @return int Number of older rows pruned.
	 */
	public static function prune_workflow_rows( int $workflow_id ): int {
		global $wpdb;

		$max_rows = (int) apply_filters( 'baton_saved_values_max_rows_per_workflow', self::MAX_ROWS_PER_WORKFLOW, $workflow_id );
		if ( $max_rows <= 0 || $workflow_id <= 0 ) {
			return 0;
		}

		$table        = self::table_name();
		$branch_limit = $max_rows + 1;

		// Two single-kind covering index scans on wf_kind_id (workflow_id, kind, id)
		// avoid filesorting the entire workflow history when combining save + log.
		$cutoff_sql = "(SELECT id FROM {$table} WHERE workflow_id = %d AND kind = %s ORDER BY id DESC LIMIT %d)"
			. ' UNION ALL '
			. "(SELECT id FROM {$table} WHERE workflow_id = %d AND kind = %s ORDER BY id DESC LIMIT %d)"
			. ' ORDER BY id DESC LIMIT 1 OFFSET %d';

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Table identifier built from $wpdb->prefix; values are prepared.
		$cutoff_id = $wpdb->get_var(
			$wpdb->prepare(
				$cutoff_sql, // phpcs:ignore WordPress.DB.PreparedSQL.NotPrepared -- Table identifier built from $wpdb->prefix; values are prepared.
				$workflow_id,
				self::KIND_SAVE,
				$branch_limit,
				$workflow_id,
				self::KIND_LOG,
				$branch_limit,
				$max_rows
			)
		);

		if ( null === $cutoff_id || false === $cutoff_id ) {
			return 0;
		}

		$delete_sql = "DELETE FROM {$table} WHERE workflow_id = %d AND kind IN ( %s, %s ) AND id <= %d";

		// phpcs:ignore WordPress.DB.PreparedSQL.NotPrepared, WordPress.DB.PreparedSQL.InterpolatedNotPrepared, WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Table identifier built from $wpdb->prefix; values are prepared.
		$deleted = $wpdb->query( $wpdb->prepare( $delete_sql, $workflow_id, self::KIND_SAVE, self::KIND_LOG, (int) $cutoff_id ) );

		return is_int( $deleted ) ? $deleted : 0;
	}

	/**
	 * One row by id (any kind).
	 *
	 * @param int $id Row id.
	 * @return array<string, mixed>|null Row (decoded `value`) or null when not found.
	 */
	public static function get_row( int $id ): ?array {
		global $wpdb;

		$sql = 'SELECT * FROM ' . self::table_name() . ' WHERE id = %d';

		// phpcs:ignore WordPress.DB.PreparedSQL.NotPrepared, WordPress.DB.PreparedSQL.InterpolatedNotPrepared, WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Table identifier built from $wpdb->prefix; values are prepared.
		$row = $wpdb->get_row( $wpdb->prepare( $sql, $id ), ARRAY_A );

		if ( ! is_array( $row ) ) {
			return null;
		}

		return self::format_row( $row );
	}

	/**
	 * Whether a run has at least one row within a workflow.
	 *
	 * Used by the viewer to scope "delete run" to the workflow being viewed.
	 *
	 * @param string $run_id      Runner-generated execution ID.
	 * @param int    $workflow_id Workflow post ID.
	 * @return bool
	 */
	public static function has_run( string $run_id, int $workflow_id ): bool {
		global $wpdb;

		if ( '' === $run_id ) {
			return false;
		}

		$sql = 'SELECT id FROM ' . self::table_name() . ' WHERE run_id = %s AND workflow_id = %d LIMIT 1';

		// phpcs:ignore WordPress.DB.PreparedSQL.NotPrepared, WordPress.DB.PreparedSQL.InterpolatedNotPrepared, WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Table identifier built from $wpdb->prefix; values are prepared.
		$existing = $wpdb->get_var( $wpdb->prepare( $sql, $run_id, $workflow_id ) );

		return null !== $existing && false !== $existing;
	}

	/**
	 * Normalize a raw table row for readers (int casts, decoded value).
	 *
	 * @param array<string, mixed> $row Raw ARRAY_A row.
	 * @return array<string, mixed>
	 */
	private static function format_row( array $row ): array {
		return array(
			'id'          => (int) $row['id'],
			'kind'        => (string) $row['kind'],
			'workflow_id' => (int) $row['workflow_id'],
			'run_id'      => (string) $row['run_id'],
			'label'       => (string) $row['label'],
			'value'       => self::decode_value( (string) $row['value'] ),
			'step_id'     => (string) $row['step_id'],
			'created_at'  => (string) $row['created_at'],
		);
	}

	/**
	 * Delete one row by id.
	 *
	 * @param int $id Row id.
	 * @return bool True when a row was deleted.
	 */
	public static function delete_row( int $id ): bool {
		global $wpdb;

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Value storage CRUD; no cache API for this table.
		$deleted = $wpdb->delete( self::table_name(), array( 'id' => $id ), array( '%d' ) );

		return is_int( $deleted ) && $deleted > 0;
	}

	/**
	 * Delete a run's rows scoped to one workflow.
	 *
	 * Viewer delete actions are workflow-scoped: only rows displayed in the
	 * viewed workflow's timeline are removed, even if a run_id also appears
	 * elsewhere (e.g. rows written from outside a runner execution).
	 *
	 * @param string $run_id      Runner-generated execution ID.
	 * @param int    $workflow_id Workflow post ID.
	 * @return int Number of rows deleted.
	 */
	public static function delete_run_for_workflow( string $run_id, int $workflow_id ): int {
		global $wpdb;

		if ( '' === $run_id ) {
			return 0;
		}

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Value storage CRUD; no cache API for this table.
		$deleted = $wpdb->delete(
			self::table_name(),
			array(
				'run_id'      => $run_id,
				'workflow_id' => $workflow_id,
			),
			array( '%s', '%d' )
		);

		return is_int( $deleted ) ? $deleted : 0;
	}

	/**
	 * Insert a row directly (after append/upsert validation).
	 *
	 * @param string $kind        KIND_SAVE, KIND_STATE or KIND_LOG.
	 * @param int    $workflow_id Workflow post ID.
	 * @param string $run_id      Runner-generated execution ID.
	 * @param string $label       Label or log message headline.
	 * @param mixed  $value       Payload stored JSON-encoded.
	 * @param string $step_id     Editor node id.
	 * @return array{id: int|null, truncated: bool}
	 */
	private static function insert_row( string $kind, int $workflow_id, string $run_id, string $label, $value, string $step_id ): array {
		global $wpdb;

		$encoded = self::encode_value( $value );
		if ( null === $encoded['json'] ) {
			return array(
				'id'        => null,
				'truncated' => false,
			);
		}

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Value storage CRUD; no cache API for this table.
		$inserted = $wpdb->insert(
			self::table_name(),
			array(
				'kind'        => $kind,
				'workflow_id' => $workflow_id,
				'run_id'      => self::truncate_id( $run_id ),
				'label'       => self::truncate_label( $label ),
				'value'       => $encoded['json'],
				'step_id'     => self::truncate_id( $step_id ),
				'created_at'  => current_time( 'mysql', true ),
			),
			array( '%s', '%d', '%s', '%s', '%s', '%s', '%s' )
		);

		return array(
			'id'        => ( false !== $inserted ) ? (int) $wpdb->insert_id : null,
			'truncated' => $encoded['truncated'],
		);
	}

	/**
	 * JSON-encode a value under the size cap.
	 *
	 * @param mixed $value Raw value.
	 * @return array{json: string|null, truncated: bool}
	 */
	private static function encode_value( $value ): array {
		$encoded = wp_json_encode( $value, JSON_INVALID_UTF8_SUBSTITUTE );

		if ( ! is_string( $encoded ) ) {
			return array(
				'json'      => null,
				'truncated' => false,
			);
		}

		$truncated = false;

		if ( strlen( $encoded ) > self::MAX_VALUE_BYTES ) {
			$encoded   = self::utf8_cut( $encoded, self::MAX_VALUE_BYTES );
			$truncated = true;
		}

		return array(
			'json'      => $encoded,
			'truncated' => $truncated,
		);
	}

	/**
	 * Decode a stored JSON value; falls back to the raw string for
	 * truncated/invalid JSON (never silently invents data).
	 *
	 * @param string $json Stored payload.
	 * @return mixed
	 */
	private static function decode_value( string $json ) {
		$decoded = json_decode( $json, true );

		if ( JSON_ERROR_NONE !== json_last_error() ) {
			return $json;
		}

		return $decoded;
	}

	/**
	 * Byte-cut a UTF-8 string without breaking a trailing multibyte sequence.
	 *
	 * @param string $text      Input string.
	 * @param int    $max_bytes Maximum length in bytes.
	 * @return string
	 */
	private static function utf8_cut( string $text, int $max_bytes ): string {
		$text = substr( $text, 0, $max_bytes );

		for ( $i = 0; $i < 4 && '' !== $text; $i++ ) {
			if ( false !== preg_match( '//u', $text ) ) {
				break;
			}
			$text = substr( $text, 0, -1 );
		}

		return $text;
	}

	/**
	 * Cap a label to the column width (first ~190 characters), stripping any
	 * invalid UTF-8 bytes first so interior corrupt bytes cannot defeat regex
	 * character slicing.
	 *
	 * @param string $label Raw label.
	 * @return string
	 */
	private static function truncate_label( string $label ): string {
		$clean = wp_check_invalid_utf8( $label, true );

		if ( strlen( $clean ) <= self::MAX_LABEL_CHARS ) {
			return $clean;
		}

		$cut = preg_replace( '/^(.{190}).+/su', '$1', $clean );

		return is_string( $cut ) ? $cut : self::utf8_cut( $clean, self::MAX_LABEL_CHARS );
	}

	/**
	 * Cap a run_id or step_id to the VARCHAR(64) column width.
	 *
	 * @param string $id Raw identifier.
	 * @return string
	 */
	private static function truncate_id( string $id ): string {
		$clean = wp_check_invalid_utf8( $id, true );

		if ( strlen( $clean ) <= self::MAX_ID_CHARS ) {
			return $clean;
		}

		return self::utf8_cut( $clean, self::MAX_ID_CHARS );
	}
}
