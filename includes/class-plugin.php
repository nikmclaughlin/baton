<?php
/**
 * Main plugin bootstrap.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Loads plugin components.
 */
final class Baton_Plugin {

	/**
	 * Singleton instance.
	 *
	 * @var Baton_Plugin|null
	 */
	private static $instance = null;

	/**
	 * Whether the Abilities API is available.
	 *
	 * @var bool
	 */
	private $abilities_available = false;

	/**
	 * Get singleton instance.
	 *
	 * @return Baton_Plugin
	 */
	public static function instance(): Baton_Plugin {
		if ( null === self::$instance ) {
			self::$instance = new self();
		}

		return self::$instance;
	}

	/**
	 * Constructor.
	 */
	private function __construct() {
		$this->abilities_available = function_exists( 'wp_get_abilities' );

		add_action( 'plugins_loaded', array( $this, 'init' ) );
	}

	/**
	 * Initialize plugin hooks.
	 */
	public function init(): void {
		if ( ! $this->abilities_available ) {
			if ( is_admin() ) {
				add_action( 'admin_menu', array( $this, 'register_missing_api_menu' ) );
				add_action( 'admin_notices', array( $this, 'render_missing_api_notice' ) );
			}
			return;
		}

		Baton_Workflow_CPT::register();
		Baton_Utility_Abilities::register();
		Baton_Workflow_Abilities::register();
		add_action(
			'shutdown',
			static function (): void {
				if ( class_exists( 'Baton_Workflow_Runner', false ) ) {
					Baton_Workflow_Runner::reset_runtime_state();
				}
			}
		);
		if ( is_admin() ) {
			Baton_Admin::register();
		}
		add_action( 'rest_api_init', array( 'Baton_Rest_Controller', 'register_routes' ) );
		add_action( 'plugins_loaded', array( 'Baton_Mcp_Integration', 'register' ), 20 );
		Baton_External_Execution::register();
		Baton_Telemetry::register();
		if ( defined( 'WP_CLI' ) && WP_CLI ) {
			add_action( 'cli_init', array( 'Baton_CLI', 'register' ) );
		}
		add_action( 'admin_init', array( 'Baton_Saved_Values', 'maybe_upgrade' ) );
		add_action( 'wp_initialize_site', array( self::class, 'on_initialize_site' ), 20 );
	}

	/**
	 * Plugin deactivation (supports single-site and network-wide deactivation).
	 *
	 * @param bool $network_wide Whether deactivated across the Multisite network.
	 */
	public static function deactivate( bool $network_wide = false ): void {
		if ( is_multisite() && $network_wide ) {
			self::for_each_site(
				static function (): void {
					Baton_Telemetry::on_deactivate();
				}
			);
			return;
		}

		Baton_Telemetry::on_deactivate();
	}

	/**
	 * Plugin activation (supports single-site and network-wide activation).
	 *
	 * @param bool $network_wide Whether activated across the Multisite network.
	 */
	public static function activate( bool $network_wide = false ): void {
		if ( ! function_exists( 'wp_get_abilities' ) ) {
			return;
		}

		if ( is_multisite() && $network_wide ) {
			self::for_each_site(
				static function (): void {
					self::activate_single_site();
				}
			);
			return;
		}

		self::activate_single_site();
	}

	/**
	 * Initialize Baton storage when a new site is created on a network where
	 * Baton is network-activated.
	 *
	 * @param WP_Site $new_site Newly initialized site.
	 */
	public static function on_initialize_site( WP_Site $new_site ): void {
		if ( ! function_exists( 'is_plugin_active_for_network' ) ) {
			require_once ABSPATH . 'wp-admin/includes/plugin.php';
		}

		if ( ! is_plugin_active_for_network( plugin_basename( BATON_FILE ) ) ) {
			return;
		}

		switch_to_blog( (int) $new_site->blog_id );
		try {
			self::activate_single_site();
		} finally {
			restore_current_blog();
		}
	}

	/**
	 * Run per-site activation setup (dbDelta table + telemetry activation).
	 */
	private static function activate_single_site(): void {
		// Saved-value storage (dbDelta creates/migrates the custom table).
		Baton_Saved_Values::install();

		// Telemetry activation: weekly heartbeat cron + 'activated' milestone
		// (no-ops while telemetry is disabled).
		Baton_Telemetry::on_activate();
	}

	/**
	 * Execute a callback once for every site in a Multisite network.
	 *
	 * @param callable $callback Per-site callback.
	 */
	private static function for_each_site( callable $callback ): void {
		$site_ids = get_sites(
			array(
				'fields' => 'ids',
				'number' => 0,
			)
		);

		foreach ( $site_ids as $site_id ) {
			switch_to_blog( (int) $site_id );
			try {
				$callback();
			} finally {
				restore_current_blog();
			}
		}
	}

	/**
	 * Register Tools submenu when Abilities API is unavailable (notice landing page).
	 */
	public function register_missing_api_menu(): void {
		add_submenu_page(
			'tools.php',
			__( 'Baton', 'baton' ),
			__( 'Baton', 'baton' ),
			'manage_options',
			Baton_Admin::PAGE_SLUG,
			array( $this, 'render_missing_api_page' )
		);
	}

	/**
	 * Minimal Baton screen when Abilities API is missing; notice renders via admin_notices.
	 */
	public function render_missing_api_page(): void {
		if ( ! current_user_can( 'manage_options' ) ) {
			wp_die( esc_html__( 'You do not have sufficient permissions to access this page.', 'baton' ) );
		}

		echo '<div class="wrap">';
		echo '<h1>' . esc_html__( 'Baton', 'baton' ) . '</h1>';
		echo '</div>';
	}

	/**
	 * Admin notice when Abilities API is missing (Tools → Baton only).
	 */
	public function render_missing_api_notice(): void {
		if ( ! current_user_can( 'manage_options' ) ) {
			return;
		}

		global $pagenow;

		// phpcs:ignore WordPress.Security.NonceVerification.Recommended -- screen routing only.
		$page = isset( $_GET['page'] ) ? sanitize_text_field( wp_unslash( $_GET['page'] ) ) : '';

		if ( 'tools.php' !== $pagenow || Baton_Admin::PAGE_SLUG !== $page ) {
			return;
		}

		printf(
			'<div class="notice notice-error"><p>%s</p></div>',
			esc_html__(
				'Baton requires WordPress 6.9+ with the Abilities API (wp_get_abilities).',
				'baton'
			)
		);
	}
}
