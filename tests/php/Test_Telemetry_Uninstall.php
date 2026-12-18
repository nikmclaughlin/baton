<?php
/**
 * Tests for uninstall.php's telemetry teardown.
 *
 * WordPress runs uninstall.php in its own request with WP_UNINSTALL_PLUGIN
 * defined and no plugin classes loaded, so this test seeds the telemetry
 * options, transient, cron hook, and a workflow post with literal names
 * (no Baton_Telemetry dependency), then includes the script and asserts
 * every piece of state is removed.
 *
 * The script also force-deletes workflow posts and drops the saved-values
 * table, so set_up/tear_down recreate the table via
 * Baton_Test_Table_State_Trait plus Baton_Saved_Values::install(), keeping
 * state self-contained for later tests.
 *
 * @package Baton
 */

declare( strict_types=1 );

// uninstall.php exits early unless the WordPress uninstall flag is defined;
// flag it for the suite (guarded — real uninstalls set it once per process,
// and other suites may set it too).
if ( ! defined( 'WP_UNINSTALL_PLUGIN' ) ) {
	define( 'WP_UNINSTALL_PLUGIN', true );
}

/**
 * Telemetry uninstall cleanup tests.
 */
class Test_Telemetry_Uninstall extends WP_UnitTestCase {

	use Baton_Test_Table_State_Trait;

	/**
	 * Runs before each test: recreate the storage table and start with a
	 * clean telemetry slate.
	 */
	public function set_up(): void {
		parent::set_up();

		$this->drop_baton_table();
		Baton_Saved_Values::install();

		$this->clear_telemetry_state();
	}

	/**
	 * Runs after each test: restore the storage table (uninstall.php is the
	 * script under test and would otherwise leave it behind as drop-only)
	 * and clean telemetry state.
	 */
	public function tear_down(): void {
		$this->drop_baton_table();
		Baton_Saved_Values::install();

		$this->clear_telemetry_state();

		parent::tear_down();
	}

	/**
	 * Running uninstall.php removes the four telemetry options, the last-ping
	 * transient, the scheduled heartbeat cron, and the workflow post; the
	 * saved-values table is restored by tear_down().
	 */
	public function test_uninstall_removes_telemetry_state(): void {
		update_option( 'baton_telemetry_consent', 'opted_in' );
		update_option( 'baton_telemetry_id', '550e8400-e293-41d4-a716-446655440000' );
		update_option( 'baton_telemetry_milestones', array( 'first_run_completed' ) );
		update_option(
			'baton_telemetry_counters',
			array(
				'runs_by_channel' => array( 'admin' => 2 ),
				'editor_mode'     => 'canvas',
			)
		);

		set_transient( 'baton_telemetry_last_ping', time(), DAY_IN_SECONDS );

		// Schedule exactly one recurring heartbeat so the uninstall's
		// wp_clear_scheduled_hook() has something real to remove.
		wp_schedule_event( time() + HOUR_IN_SECONDS, 'weekly', 'baton_telemetry_heartbeat' );

		// WP 6.9 gates ability (un)registration to wp_abilities_api_init; the
		// publish + uninstall delete fire both notices (see AGENTS.md).
		$this->setExpectedIncorrectUsage( 'wp_register_ability' );
		$this->setExpectedIncorrectUsage( 'WP_Abilities_Registry::unregister' );

		$workflow_id = self::factory()->post->create(
			array(
				'post_type'   => 'baton_workflow',
				'post_status' => 'publish',
				'post_title'  => 'Telemetry uninstall probe',
			)
		);

		// Preconditions: fail loudly here rather than vacuously if the state
		// seeding above ever breaks.
		$this->assertSame( 'opted_in', get_option( 'baton_telemetry_consent' ) );
		$this->assertSame( '550e8400-e293-41d4-a716-446655440000', get_option( 'baton_telemetry_id' ) );
		$this->assertSame( array( 'first_run_completed' ), get_option( 'baton_telemetry_milestones' ) );
		$this->assertSame(
			array(
				'runs_by_channel' => array( 'admin' => 2 ),
				'editor_mode'     => 'canvas',
			),
			get_option( 'baton_telemetry_counters' )
		);
		$this->assertNotFalse( get_transient( 'baton_telemetry_last_ping' ) );
		$this->assertNotFalse( wp_next_scheduled( 'baton_telemetry_heartbeat' ) );
		$this->assertNotNull( get_post( $workflow_id ) );

		include dirname( __DIR__, 2 ) . '/uninstall.php';

		$this->assertFalse( get_option( 'baton_telemetry_consent' ) );
		$this->assertFalse( get_option( 'baton_telemetry_id' ) );
		$this->assertFalse( get_option( 'baton_telemetry_milestones' ) );
		$this->assertFalse( get_option( 'baton_telemetry_counters' ) );
		$this->assertFalse( get_transient( 'baton_telemetry_last_ping' ) );
		$this->assertFalse( wp_next_scheduled( 'baton_telemetry_heartbeat' ) );
		$this->assertNull( get_post( $workflow_id ) );
	}

	/**
	 * Remove every piece of telemetry state with the literal uninstall names.
	 */
	private function clear_telemetry_state(): void {
		delete_option( 'baton_telemetry_consent' );
		delete_option( 'baton_telemetry_id' );
		delete_option( 'baton_telemetry_milestones' );
		delete_option( 'baton_telemetry_counters' );
		delete_transient( 'baton_telemetry_last_ping' );
		wp_clear_scheduled_hook( 'baton_telemetry_heartbeat' );
	}
}
