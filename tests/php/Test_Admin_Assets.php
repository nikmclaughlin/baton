<?php
/**
 * Guardrail tests for Baton admin asset registration and cache-busting.
 *
 * @package Baton
 */

declare( strict_types=1 );

/**
 * Tests for Baton_Admin::enqueue_assets().
 */
class Test_Admin_Assets extends WP_UnitTestCase {

	/**
	 * Reset enqueued handles and query params between tests.
	 */
	public function tear_down(): void {
		unset( $_GET['action'] );
		wp_dequeue_script( 'baton-editor' );
		wp_deregister_script( 'baton-editor' );
		wp_dequeue_style( 'baton-editor-build' );
		wp_deregister_style( 'baton-editor-build' );
		wp_dequeue_style( 'baton-editor' );
		wp_deregister_style( 'baton-editor' );
		wp_dequeue_style( 'baton-admin' );
		wp_deregister_style( 'baton-admin' );
		wp_dequeue_style( 'baton-tokens' );
		wp_deregister_style( 'baton-tokens' );

		parent::tear_down();
	}

	/**
	 * Semantic CSS tokens (assets/tokens.css) must be registered as a dependency
	 * of baton-admin so both the List screen and Edit Studio always receive them.
	 */
	public function test_tokens_stylesheet_is_dependency_for_list_and_editor(): void {
		$_GET['action'] = 'list';
		Baton_Admin::enqueue_assets( 'tools_page_' . Baton_Admin::PAGE_SLUG );

		$this->assertTrue( wp_style_is( 'baton-admin', 'enqueued' ) );
		$this->assertTrue( wp_style_is( 'baton-tokens', 'registered' ) );

		$admin_style = wp_styles()->registered['baton-admin'] ?? null;
		$this->assertNotNull( $admin_style );
		$this->assertContains( 'baton-tokens', $admin_style->deps );
	}

	/**
	 * Built editor CSS (build/style-index.css) must share the webpack content
	 * hash from build/index.asset.php with build/index.js so browser caches
	 * never serve stale CSS alongside newly built JS markup.
	 */
	public function test_editor_build_css_uses_webpack_asset_version(): void {
		$asset_file = BATON_DIR . 'build/index.asset.php';
		$this->assertFileExists( $asset_file );

		$asset = include $asset_file;
		$this->assertIsArray( $asset );
		$this->assertNotEmpty( $asset['version'] );

		$_GET['action'] = 'edit';
		Baton_Admin::enqueue_assets( 'tools_page_' . Baton_Admin::PAGE_SLUG );

		$this->assertTrue( wp_script_is( 'baton-editor', 'enqueued' ) );
		$this->assertTrue( wp_style_is( 'baton-editor-build', 'enqueued' ) );

		$script_dep = wp_scripts()->registered['baton-editor'] ?? null;
		$style_dep  = wp_styles()->registered['baton-editor-build'] ?? null;

		$this->assertNotNull( $script_dep );
		$this->assertNotNull( $style_dep );
		$this->assertSame( $asset['version'], $script_dep->ver );
		$this->assertSame(
			$asset['version'],
			$style_dep->ver,
			'baton-editor-build must use the webpack asset hash, not static BATON_VERSION.'
		);
	}
}
