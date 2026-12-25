<?php
/**
 * Uninstall Baton — remove workflows, definition meta, saved-value rows, and
 * telemetry state (single-site and Multisite networks).
 *
 * @package Baton
 */

if ( ! defined( 'WP_UNINSTALL_PLUGIN' ) ) {
	exit;
}

/**
 * Clean up all Baton data for the currently active site.
 */
$baton_uninstall_site = static function (): void {
	global $wpdb;

	$baton_batch_size = 1000;
	do {
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Uninstall-time batch deletion of plugin CPT rows.
		$baton_workflow_post_ids = $wpdb->get_col(
			$wpdb->prepare(
				"SELECT ID FROM {$wpdb->posts} WHERE post_type = %s LIMIT %d",
				'baton_workflow',
				$baton_batch_size
			)
		);

		if ( empty( $baton_workflow_post_ids ) ) {
			break;
		}

		$baton_workflow_post_ids = array_map( 'intval', $baton_workflow_post_ids );
		$baton_batch_count       = count( $baton_workflow_post_ids );
		$baton_placeholders      = implode( ', ', array_fill( 0, $baton_batch_count, '%d' ) );

		// phpcs:disable WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching, WordPress.DB.PreparedSQL.InterpolatedNotPrepared, WordPress.DB.PreparedSQLPlaceholders.UnfinishedPrepare
		$wpdb->query(
			$wpdb->prepare(
				"DELETE FROM {$wpdb->postmeta} WHERE post_id IN ({$baton_placeholders})",
				$baton_workflow_post_ids
			)
		);

		$wpdb->query(
			$wpdb->prepare(
				"DELETE FROM {$wpdb->posts} WHERE ID IN ({$baton_placeholders})",
				$baton_workflow_post_ids
			)
		);
		// phpcs:enable WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching, WordPress.DB.PreparedSQL.InterpolatedNotPrepared, WordPress.DB.PreparedSQLPlaceholders.UnfinishedPrepare

		foreach ( $baton_workflow_post_ids as $baton_deleted_id ) {
			wp_cache_delete( $baton_deleted_id, 'posts' );
			wp_cache_delete( $baton_deleted_id, 'post_meta' );
		}
	} while ( $baton_batch_count === $baton_batch_size );

	wp_cache_set_posts_last_changed();

	// Belt-and-braces cleanup of any orphaned plugin-owned post meta.
	delete_post_meta_by_key( '_baton_workflow_definition' );
	delete_post_meta_by_key( '_baton_editor_layout' );
	delete_post_meta_by_key( '_baton_external_surfaces' );

	// Drop the saved-values table for the active site prefix.
	// phpcs:ignore WordPress.DB.DirectDatabaseQuery.SchemaChange, WordPress.DB.PreparedSQL.NotPrepared, WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Uninstall-time DDL; identifier built from $wpdb->prefix (plugin classes are not loaded here).
	$wpdb->query( 'DROP TABLE IF EXISTS ' . $wpdb->prefix . 'baton_saved_values' );

	// Storage schema version + telemetry state (literal strings — plugin classes
	// are not loaded during uninstall).
	delete_option( 'baton_db_version' );
	delete_option( 'baton_telemetry_consent' );
	delete_option( 'baton_telemetry_id' );
	delete_option( 'baton_telemetry_milestones' );
	delete_option( 'baton_telemetry_counters' );
	delete_option( 'baton_telemetry_pending_event' );

	delete_transient( 'baton_telemetry_last_ping' );

	wp_clear_scheduled_hook( 'baton_telemetry_heartbeat' );
	wp_clear_scheduled_hook( 'baton_telemetry_dispatch' );
};

if ( is_multisite() ) {
	$baton_site_ids = get_sites(
		array(
			'fields' => 'ids',
			'number' => 0,
		)
	);

	foreach ( $baton_site_ids as $baton_site_id ) {
		switch_to_blog( (int) $baton_site_id );
		try {
			$baton_uninstall_site();
		} finally {
			restore_current_blog();
		}
	}
} else {
	$baton_uninstall_site();
}
