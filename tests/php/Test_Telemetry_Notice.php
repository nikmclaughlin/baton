<?php
/**
 * Tests for Baton_Telemetry_Notice: capability/nonce-gated consent actions,
 * the list-screen-scoped consent card (Alpha vs Beta copy), and the
 * persistent footer toggle.
 *
 * @package Baton
 */

declare( strict_types=1 );

/**
 * Telemetry notice tests.
 */
class Test_Telemetry_Notice extends WP_UnitTestCase {

	/**
	 * Saved $pagenow value (restored in tear_down).
	 *
	 * @var string
	 */
	private $original_pagenow = '';

	/**
	 * Runs before each test: clean telemetry state, filters, request
	 * globals, and point at the Baton list screen as the admin.
	 */
	public function set_up(): void {
		parent::set_up();

		global $pagenow;
		$this->original_pagenow = isset( $pagenow ) ? (string) $pagenow : '';
		$pagenow                = 'tools.php';

		wp_set_current_user( 1 );

		$this->delete_telemetry_state();
		$this->clean_request_state();
		$this->go_to_list_screen();

		remove_all_filters( 'baton_telemetry_default_enabled' );
	}

	/**
	 * Runs after each test: clean telemetry state, filters, request globals,
	 * and restore the saved $pagenow.
	 */
	public function tear_down(): void {
		global $pagenow;
		$pagenow = $this->original_pagenow;

		wp_set_current_user( 0 );
		remove_all_filters( 'baton_telemetry_default_enabled' );

		$this->clean_request_state();
		$this->delete_telemetry_state();

		parent::tear_down();
	}

	/**
	 * Delete every telemetry option, transient, and scheduled cron event.
	 */
	private function delete_telemetry_state(): void {
		Baton_Telemetry::reset_for_tests();
		delete_option( Baton_Telemetry::OPTION_CONSENT );
		delete_option( Baton_Telemetry::OPTION_SITE_ID );
		delete_option( Baton_Telemetry::OPTION_MILESTONES );
		delete_option( Baton_Telemetry::OPTION_COUNTERS );
		delete_transient( Baton_Telemetry::TRANSIENT_LAST_PING );
		wp_clear_scheduled_hook( Baton_Telemetry::CRON_HOOK );
	}

	/**
	 * Dropped request globals (test hygiene).
	 */
	private function clean_request_state(): void { // phpcs:ignore WordPress.WP.Superglobals -- test hygiene.
		unset( $_GET['page'] ); // phpcs:ignore WordPress.WP.Superglobals -- test hygiene.
		unset( $_GET['action'] ); // phpcs:ignore WordPress.WP.Superglobals -- test hygiene.
		unset( $_GET['_wpnonce'] ); // phpcs:ignore WordPress.WP.Superglobals -- test hygiene.
		unset( $_GET[ Baton_Telemetry_Notice::ACTION_PARAM ] ); // phpcs:ignore WordPress.WP.Superglobals -- test hygiene.
		unset( $_GET['baton_telemetry_error'] ); // phpcs:ignore WordPress.WP.Superglobals -- test hygiene.
	}

	/**
	 * Point the request at the Baton list screen (tools.php?page=baton).
	 */
	private function go_to_list_screen(): void {
		global $pagenow;
		$pagenow = 'tools.php';

		$_GET['page'] = Baton_Admin::PAGE_SLUG;
		unset( $_GET['action'] ); // phpcs:ignore WordPress.WP.Superglobals -- test hygiene.
	}

	/**
	 * Capture everything render_notices() echoes.
	 *
	 * @return string
	 */
	private function capture_notices(): string {
		ob_start();
		Baton_Telemetry_Notice::render_notices();

		return (string) ob_get_clean();
	}

	/**
	 * Capture everything render_toggle() echoes.
	 *
	 * @return string
	 */
	private function capture_toggle(): string {
		ob_start();
		Baton_Telemetry_Notice::render_toggle();

		return (string) ob_get_clean();
	}

	/**
	 * A valid consent nonce for the current user.
	 *
	 * @return string
	 */
	private function valid_nonce(): string {
		return wp_create_nonce( Baton_Telemetry_Notice::NONCE_ACTION );
	}

	/**
	 * The opt_in action stores 'opted_in' via Baton_Telemetry::set_consent().
	 */
	public function test_handle_action_opt_in_stores_opted_in(): void {
		$this->assertTrue( Baton_Telemetry_Notice::handle_action( 'opt_in', $this->valid_nonce() ) );

		$this->assertSame( Baton_Telemetry::CONSENT_OPTED_IN, Baton_Telemetry::get_consent() );
	}

	/**
	 * The opt_out action stores 'opted_out' (also from an opted-in state).
	 */
	public function test_handle_action_opt_out_stores_opted_out(): void {
		Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_IN );
		$this->assertSame( Baton_Telemetry::CONSENT_OPTED_IN, Baton_Telemetry::get_consent() );

		$this->assertTrue( Baton_Telemetry_Notice::handle_action( 'opt_out', $this->valid_nonce() ) );

		$this->assertSame( Baton_Telemetry::CONSENT_OPTED_OUT, Baton_Telemetry::get_consent() );
	}

	/**
	 * Actions without manage_options are rejected (capability before nonce).
	 */
	public function test_handle_action_rejects_lacking_manage_options(): void {
		wp_set_current_user( self::factory()->user->create( array( 'role' => 'subscriber' ) ) );

		$result = Baton_Telemetry_Notice::handle_action( 'opt_in', $this->valid_nonce() );

		$this->assertInstanceOf( WP_Error::class, $result );
		$this->assertSame( 'baton_telemetry_forbidden', $result->get_error_code() );
		$this->assertSame( Baton_Telemetry::CONSENT_UNSET, Baton_Telemetry::get_consent() );
	}

	/**
	 * Actions with an invalid nonce are rejected and consent stays unset.
	 */
	public function test_handle_action_rejects_invalid_nonce(): void {
		$result = Baton_Telemetry_Notice::handle_action( 'opt_in', 'bogus-nonce' );

		$this->assertInstanceOf( WP_Error::class, $result );
		$this->assertSame( 'baton_telemetry_invalid_nonce', $result->get_error_code() );
		$this->assertSame( Baton_Telemetry::CONSENT_UNSET, Baton_Telemetry::get_consent() );
	}

	/**
	 * Unknown actions are rejected (with a valid nonce and capabilities).
	 */
	public function test_handle_action_rejects_unknown_action(): void {
		$result = Baton_Telemetry_Notice::handle_action( 'explode_everything', $this->valid_nonce() );

		$this->assertInstanceOf( WP_Error::class, $result );
		$this->assertSame( 'baton_telemetry_unknown_action', $result->get_error_code() );
		$this->assertSame( Baton_Telemetry::CONSENT_UNSET, Baton_Telemetry::get_consent() );
	}

	/**
	 * While consent is unset and the default is enabled, the card shows the
	 * Alpha copy with Got it / Turn off.
	 */
	public function test_consent_card_renders_alpha_copy_when_default_enabled(): void {
		add_filter( 'baton_telemetry_default_enabled', '__return_true' );

		$this->assertSame( Baton_Telemetry::CONSENT_UNSET, Baton_Telemetry::get_consent() );

		$out = $this->capture_notices();

		$this->assertStringContainsString( 'notice-info', $out );
		$this->assertStringContainsString( 'is-dismissible', $out );
		$this->assertStringContainsString( 'Alpha telemetry is active.', $out );
		$this->assertStringContainsString( 'Got it', $out );
		$this->assertStringContainsString( 'Turn off', $out );
		$this->assertStringNotContainsString( 'Help improve Baton?', $out );

		// Both buttons ride the nonced GET action back to the list screen.
		$this->assertStringContainsString( 'tools.php?page=baton', $out );
		$this->assertStringContainsString( 'baton_telemetry_action=opt_in', $out );
		$this->assertStringContainsString( 'baton_telemetry_action=opt_out', $out );
		$this->assertStringContainsString( '_wpnonce=', $out );
	}

	/**
	 * While consent is unset and the default is disabled, the card shows the
	 * Beta opt-in copy with Allow / No thanks.
	 */
	public function test_consent_card_renders_beta_copy_when_default_disabled(): void {
		add_filter( 'baton_telemetry_default_enabled', '__return_false' );

		$out = $this->capture_notices();

		$this->assertStringContainsString( 'Help improve Baton?', $out );
		$this->assertStringContainsString( 'Allow', $out );
		$this->assertStringContainsString( 'No thanks', $out );
		$this->assertStringNotContainsString( 'Alpha telemetry is active.', $out );
		$this->assertStringNotContainsString( 'Got it', $out );
	}

	/**
	 * Once consent is set, the card is gone (but the error confirmation, if
	 * requested, still renders).
	 */
	public function test_consent_card_hidden_once_consent_is_set(): void {
		add_filter( 'baton_telemetry_default_enabled', '__return_true' );

		Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_IN );

		$this->assertSame( '', $this->capture_notices() );

		Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_OUT );

		$this->assertSame( '', $this->capture_notices() );
	}

	/**
	 * Allowlisted error codes render localized messages independent of consent
	 * state, while arbitrary query strings are ignored (no notice spoofing).
	 */
	public function test_error_confirmation_renders_only_allowlisted_codes(): void {
		add_filter( 'baton_telemetry_default_enabled', '__return_true' );

		Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_OUT );

		$_GET['baton_telemetry_error'] = 'baton_telemetry_invalid_nonce';

		$out = $this->capture_notices();

		$this->assertStringContainsString( 'notice-error', $out );
		$this->assertStringContainsString( 'This link is no longer valid.', $out );
		$this->assertStringNotContainsString( 'Alpha telemetry is active.', $out );

		$_GET['baton_telemetry_error'] = '<b>boom</b>';

		$spoofed = $this->capture_notices();

		$this->assertStringNotContainsString( 'notice-error', $spoofed );
		$this->assertStringNotContainsString( 'boom', $spoofed );
	}

	/**
	 * The footer toggle reflects consent: On while opted-in or unset with
	 * the default enabled; Off while opted-out or unset with the default
	 * disabled. The link always rides the inverse action.
	 */
	public function test_footer_toggle_reflects_consent(): void {
		add_filter( 'baton_telemetry_default_enabled', '__return_true' );

		// Unset + default on: On, offering Turn off (opt_out link).
		$out = $this->capture_toggle();
		$this->assertStringContainsString( 'Anonymous telemetry:', $out );
		$this->assertStringContainsString( '<strong>On</strong>', $out );
		$this->assertStringContainsString( 'Turn off', $out );
		$this->assertStringContainsString( 'baton_telemetry_action=opt_out', $out );

		// Opted in: still On.
		Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_IN );
		$out = $this->capture_toggle();
		$this->assertStringContainsString( '<strong>On</strong>', $out );
		$this->assertStringContainsString( 'Turn off', $out );

		// Unset + default off: Off, offering Turn on (opt_in link).
		remove_all_filters( 'baton_telemetry_default_enabled' );
		add_filter( 'baton_telemetry_default_enabled', '__return_false' );
		Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_UNSET );
		$out = $this->capture_toggle();
		$this->assertStringContainsString( '<strong>Off</strong>', $out );
		$this->assertStringContainsString( 'Turn on', $out );
		$this->assertStringContainsString( 'baton_telemetry_action=opt_in', $out );

		// Opted out: still Off.
		Baton_Telemetry::set_consent( Baton_Telemetry::CONSENT_OPTED_OUT );
		$out = $this->capture_toggle();
		$this->assertStringContainsString( '<strong>Off</strong>', $out );
		$this->assertStringContainsString( 'Turn on', $out );
	}

	/**
	 * Nothing renders off the list screen: the edit/new workspace, another
	 * page, or a non-admin user.
	 */
	public function test_nothing_renders_when_not_on_list_screen(): void {
		add_filter( 'baton_telemetry_default_enabled', '__return_true' );

		$_GET['action'] = 'edit';
		$this->assertSame( '', $this->capture_notices() );
		$this->assertSame( '', $this->capture_toggle() );

		$_GET['action'] = 'new';
		$this->assertSame( '', $this->capture_notices() );
		$this->assertSame( '', $this->capture_toggle() );

		unset( $_GET['action'] ); // phpcs:ignore WordPress.WP.Superglobals -- test hygiene.
		$_GET['page'] = 'other-page';
		$this->assertSame( '', $this->capture_notices() );
		$this->assertSame( '', $this->capture_toggle() );

		$this->go_to_list_screen();
		wp_set_current_user( 0 );
		$this->assertSame( '', $this->capture_notices() );
		$this->assertSame( '', $this->capture_toggle() );
	}
}
