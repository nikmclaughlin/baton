<?php
/**
 * Admin screens and REST-backed workflow endpoints.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Admin UI for ability workflows.
 */
final class Baton_Admin {

	public const PAGE_SLUG = 'baton';

	/**
	 * Nonce action for Command Palette auto-run navigation.
	 */
	public const PALETTE_RUN_NONCE_ACTION = 'baton_palette_run';

	/**
	 * Register hooks.
	 */
	public static function register(): void {
		add_action( 'admin_menu', array( self::class, 'register_menu' ) );
		add_action( 'admin_init', array( self::class, 'maybe_handle_delete' ) );
		add_action( 'admin_enqueue_scripts', array( self::class, 'enqueue_assets' ) );
		add_action( 'admin_enqueue_scripts', array( self::class, 'enqueue_palette' ) );

		// Saved-value viewer on the edit screen (delete actions on admin_init).
		Baton_Run_Viewer::register();

		// Missing-table detection + one-click dbDelta migration (admin_init
		// action, admin_notices render).
		Baton_Migration_Notice::register();

		// Telemetry consent card + persistent toggle, scoped to the Tools →
		// Baton list screen (render hooks fired from render_list_page()).
		Baton_Telemetry_Notice::register();
	}

	/**
	 * Register Tools submenu.
	 */
	public static function register_menu(): void {
		add_submenu_page(
			'tools.php',
			__( 'Baton', 'baton' ),
			__( 'Baton', 'baton' ),
			'manage_options',
			self::PAGE_SLUG,
			array( self::class, 'render_router' )
		);
	}

	/**
	 * Route list vs edit screen.
	 */
	public static function render_router(): void {
		if ( ! current_user_can( 'manage_options' ) ) {
			wp_die( esc_html__( 'You do not have sufficient permissions to access this page.', 'baton' ) );
		}

		$action = isset( $_GET['action'] ) ? sanitize_text_field( wp_unslash( $_GET['action'] ) ) : 'list'; // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- read-only admin screen routing.

		if ( in_array( $action, array( 'edit', 'new' ), true ) ) {
			self::render_edit_page();
			return;
		}

		self::render_list_page();
	}

	/**
	 * List workflows page.
	 */
	private static function render_list_page(): void {
		$table = new Baton_Workflow_List_Table();
		$table->prepare_items();

		$new_url    = self::get_edit_url( 0 );
		$banner_url = BATON_URL . 'assets/images/baton-banner.png';

		echo '<div class="wrap baton-wrap baton-wrap--list">';
		echo '<div class="baton-hero">';
		echo '<img class="baton-hero__banner" src="' . esc_url( $banner_url ) . '" alt="' . esc_attr__( 'Baton — Orchestrating WP Abilities', 'baton' ) . '" width="1200" height="800" />';
		echo '</div>';

		if ( isset( $_GET['deleted'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- display-only confirmation banner.
			echo '<div class="notice notice-success is-dismissible"><p>' . esc_html__( 'Workflow deleted.', 'baton' ) . '</p></div>';
		}

		if ( isset( $_GET['error'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- display-only allowlisted error code.
			$error_code = sanitize_key( wp_unslash( $_GET['error'] ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- display-only allowlisted error code.
			$error      = self::error_message_for_code( $error_code );
			if ( '' !== $error ) {
				echo '<div class="notice notice-error is-dismissible"><p>' . esc_html( $error ) . '</p></div>';
			}
		}

		/**
		 * Fires on the Tools → Baton list screen, before the workflow table.
		 *
		 * Telemetry renders the consent card here; site-wide admin_notices
		 * is deliberately not used for Baton consent.
		 */
		do_action( 'baton_list_page_notices' );

		echo '<form method="get" class="baton-list-form">';
		echo '<input type="hidden" name="page" value="' . esc_attr( self::PAGE_SLUG ) . '" />';
		echo '<div class="baton-list-toolbar">';
		echo '<a href="' . esc_url( $new_url ) . '" class="button button-primary">' . esc_html__( 'Add Workflow', 'baton' ) . '</a>';
		echo '<div class="baton-list-toolbar__search">';
		$table->search_box( __( 'Search Workflows', 'baton' ), 'workflow' );
		echo '</div>';
		echo '</div>';
		$table->display();
		echo '</form>';

		/**
		 * Fires on the Tools → Baton list screen, after the workflow table.
		 *
		 * Telemetry renders the persistent On/Off toggle here.
		 */
		do_action( 'baton_list_page_footer' );

		echo '</div>';
	}

	/**
	 * Edit / new workflow page.
	 */
	private static function render_edit_page(): void {
		$post_id = isset( $_GET['workflow_id'] ) ? absint( $_GET['workflow_id'] ) : 0; // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- read-only edit screen routing.
		$is_new  = isset( $_GET['action'] ) && 'new' === sanitize_text_field( wp_unslash( $_GET['action'] ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- read-only edit screen routing.

		$post       = null;
		$definition = Baton_Workflow_CPT::default_definition();

		if ( $post_id > 0 ) {
			$post = get_post( $post_id );
			if ( ! $post || Baton_Workflow_CPT::POST_TYPE !== $post->post_type ) {
				wp_die( esc_html__( 'Workflow not found.', 'baton' ) );
			}
			$definition = Baton_Workflow_CPT::get_definition( $post_id );
		}

		if ( isset( $_GET['error'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- display-only allowlisted error code.
			$error_code = sanitize_key( wp_unslash( $_GET['error'] ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- display-only allowlisted error code.
			$error      = self::error_message_for_code( $error_code );
			if ( '' !== $error ) {
				echo '<div class="notice notice-error is-dismissible"><p>' . esc_html( $error ) . '</p></div>';
			}
		}

		if ( isset( $_GET['value_deleted'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- display-only confirmation banner.
			echo '<div class="notice notice-success is-dismissible"><p>' . esc_html__( 'Saved value deleted.', 'baton' ) . '</p></div>';
		}

		if ( isset( $_GET['run_deleted'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- display-only confirmation banner.
			echo '<div class="notice notice-success is-dismissible"><p>' . esc_html__( 'Run history deleted.', 'baton' ) . '</p></div>';
		}

		$list_url    = admin_url( 'tools.php?page=' . self::PAGE_SLUG );
		$delete_url  = $post_id > 0 ? self::get_delete_url( $post_id ) : '';
		$ability_key = $post_id > 0 ? Baton_Workflow_Abilities::get_ability_name( $post_id ) : '';
		$page_title  = $is_new || ! $post ? __( 'Add Workflow', 'baton' ) : __( 'Edit Workflow', 'baton' );

		echo '<div class="wrap baton-wrap baton-edit baton-edit--studio">';
		echo '<h1 class="screen-reader-text">' . esc_html( $page_title ) . '</h1>';

		$used_slugs = array();
		if ( isset( $definition['steps'] ) && is_array( $definition['steps'] ) ) {
			foreach ( $definition['steps'] as $step ) {
				if ( ! is_array( $step ) ) {
					continue;
				}
				if ( Baton_Workflow_CPT::is_loop_container( $step ) && isset( $step['steps'] ) && is_array( $step['steps'] ) ) {
					foreach ( $step['steps'] as $inner_step ) {
						if ( is_array( $inner_step ) && isset( $inner_step['ability'] ) && is_string( $inner_step['ability'] ) && '' !== $inner_step['ability'] ) {
							$used_slugs[] = $inner_step['ability'];
						}
					}
					continue;
				}
				if ( isset( $step['ability'] ) && is_string( $step['ability'] ) && '' !== $step['ability'] ) {
					$used_slugs[] = $step['ability'];
				}
			}
		}

		echo '<script type="application/json" id="baton-abilities-data">';
		echo self::encode_inline_json( Baton_Ability_Catalog::get_editor_bootstrap( $used_slugs ), '[]' ); // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- JSON_HEX_TAG | JSON_HEX_AMP encoded for inline script.
		echo '</script>';
		echo '<script type="application/json" id="baton-definition-data">';
		echo self::encode_inline_json( $definition ); // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- JSON_HEX_TAG | JSON_HEX_AMP encoded for inline script.
		echo '</script>';
		echo '<script type="application/json" id="baton-layout-data">';
		echo self::encode_inline_json( Baton_Workflow_CPT::get_layout( (int) $post_id ) ); // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- JSON_HEX_TAG | JSON_HEX_AMP encoded for inline script.
		echo '</script>';
		echo '<script type="application/json" id="baton-surfaces-data">';
		echo self::encode_inline_json( Baton_Workflow_CPT::get_surfaces( (int) $post_id ), '[]' ); // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- JSON_HEX_TAG | JSON_HEX_AMP encoded for inline script.
		echo '</script>';
		$auto_run_palette = false;
		if (
			$post instanceof WP_Post
			&& 'publish' === $post->post_status
			&& isset( $_GET['baton_run'], $_GET['_baton_palette_nonce'] ) // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- verified immediately below.
			&& 'palette' === sanitize_key( wp_unslash( $_GET['baton_run'] ) ) // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- verified immediately below.
		) {
			$palette_nonce    = sanitize_text_field( wp_unslash( $_GET['_baton_palette_nonce'] ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- nonce being verified.
			$auto_run_palette = (bool) wp_verify_nonce( $palette_nonce, self::PALETTE_RUN_NONCE_ACTION );
		}

		$editor_config = array(
			'editorMode'             => 'stack' === apply_filters( 'baton_editor_mode', 'node' ) ? 'stack' : 'node',
			'restRoot'               => Baton_Rest_Controller::save_url(),
			'runUrl'                 => $post_id > 0 ? Baton_Rest_Controller::run_url( $post_id ) : '',
			'viewerUrl'              => $post_id > 0 ? Baton_Rest_Controller::viewer_url( $post_id ) : '',
			'abilityDetailUrl'       => Baton_Rest_Controller::ability_detail_url(),
			'abilitiesRestBase'      => rest_url( 'wp-abilities/v1/abilities/' ),
			'restNonce'              => wp_create_nonce( 'wp_rest' ),
			'autoRunPalette'         => $auto_run_palette,
			'telemetryEditorModeUrl' => Baton_Rest_Controller::editor_mode_url(),
			'postId'                 => (int) $post_id,
			'isNew'                  => (bool) ( $is_new || $post_id <= 0 ),
			'title'                  => $post ? (string) $post->post_title : '',
			'excerpt'                => $post ? (string) $post->post_excerpt : '',
			'abilitySlug'            => $ability_key,
			'listUrl'                => $list_url,
			'deleteUrl'              => $delete_url,
			'mcpAdapterActive'       => Baton_Mcp_Integration::is_adapter_active(),
			'mcpToolPrefix'          => Baton_Mcp_Integration::TOOL_PREFIX,
			'mcpEndpointUrl'         => Baton_Mcp_Integration::get_default_endpoint_url(),
		);
		echo '<script type="application/json" id="baton-editor-config">';
		echo self::encode_inline_json( $editor_config ); // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- JSON_HEX_TAG | JSON_HEX_AMP encoded for inline JSON data block.
		echo '</script>';

		echo '<div id="baton-editor-root"></div>';
		echo '<noscript><div class="notice notice-warning"><p>' . esc_html__( 'JavaScript is required to use the Baton workflow editor.', 'baton' ) . '</p></div></noscript>';
		echo '</div>';
	}

	/**
	 * JSON-encode data safely for embedding inside an inline <script> tag.
	 *
	 * @param mixed  $data     Payload to encode.
	 * @param string $fallback Fallback JSON literal when encoding fails.
	 * @return string
	 */
	private static function encode_inline_json( $data, string $fallback = '{}' ): string {
		$encoded = wp_json_encode( $data, JSON_HEX_TAG | JSON_HEX_AMP );

		return is_string( $encoded ) ? $encoded : $fallback;
	}

	/**
	 * Map an allowlisted edit-screen error code to a localized message.
	 *
	 * @param string $code Sanitized error code from $_GET['error'].
	 * @return string Localized message, or empty string for unknown codes.
	 */
	private static function error_message_for_code( string $code ): string {
		$messages = array(
			'invalid_json'                    => __( 'Invalid workflow definition JSON.', 'baton' ),
			'baton_title_missing'             => __( 'Workflow title is required.', 'baton' ),
			'baton_not_found'                 => __( 'Workflow not found.', 'baton' ),
			'baton_save_failed'               => __( 'Could not save workflow.', 'baton' ),
			'baton_viewer_forbidden'          => __( 'Insufficient permissions.', 'baton' ),
			'baton_viewer_workflow_not_found' => __( 'Workflow not found.', 'baton' ),
			'baton_viewer_unknown_action'     => __( 'Unknown saved-values action.', 'baton' ),
			'baton_viewer_invalid_row'        => __( 'No saved value selected.', 'baton' ),
			'baton_viewer_invalid_run'        => __( 'No run selected.', 'baton' ),
			'baton_viewer_invalid_nonce'      => __( 'This link is no longer valid. Reload the page and try again.', 'baton' ),
			'baton_viewer_row_not_found'      => __( 'Saved value not found.', 'baton' ),
			'baton_viewer_run_not_found'      => __( 'Run not found for this workflow.', 'baton' ),
			'baton_viewer_delete_failed'      => __( 'The selected item could not be deleted.', 'baton' ),
		);

		return $messages[ $code ] ?? '';
	}

	/**
	 * Handle delete via GET (registered separately).
	 */
	public static function maybe_handle_delete(): void {
		$page = isset( $_GET['page'] ) ? sanitize_text_field( wp_unslash( $_GET['page'] ) ) : ''; // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- screen routing; nonce checked via check_admin_referer() below.
		if ( self::PAGE_SLUG !== $page ) {
			return;
		}

		if ( ! isset( $_GET['action'], $_GET['workflow_id'] ) || 'delete' !== $_GET['action'] ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- action routing; nonce checked via check_admin_referer() below.
			return;
		}

		if ( ! current_user_can( 'manage_options' ) ) {
			wp_die( esc_html__( 'Insufficient permissions.', 'baton' ) );
		}

		$post_id = absint( $_GET['workflow_id'] ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- nonce verified immediately on the next line.
		check_admin_referer( 'delete_workflow_' . $post_id );

		$post = $post_id > 0 ? get_post( $post_id ) : null;
		if ( ! $post || Baton_Workflow_CPT::POST_TYPE !== $post->post_type ) {
			wp_die( esc_html__( 'Workflow not found.', 'baton' ) );
		}

		Baton_Workflow_Abilities::unregister_workflow_ability( $post_id );
		wp_delete_post( $post_id, true );

		wp_safe_redirect(
			add_query_arg(
				array(
					'page'    => self::PAGE_SLUG,
					'deleted' => '1',
				),
				admin_url( 'tools.php' )
			)
		);
		exit;
	}

	/**
	 * Enqueue admin assets.
	 *
	 * @param string $hook_suffix Admin hook suffix.
	 */
	public static function enqueue_assets( string $hook_suffix ): void {
		if ( 'tools_page_' . self::PAGE_SLUG !== $hook_suffix ) {
			return;
		}

		wp_register_style(
			'baton-tokens',
			BATON_URL . 'assets/tokens.css',
			array(),
			BATON_VERSION
		);
		wp_register_style(
			'baton-admin',
			BATON_URL . 'assets/admin.css',
			array( 'baton-tokens' ),
			BATON_VERSION
		);
		wp_register_style(
			'baton-editor',
			BATON_URL . 'assets/baton-editor.css',
			array( 'baton-admin' ),
			BATON_VERSION
		);

		$action = isset( $_GET['action'] ) ? sanitize_text_field( wp_unslash( $_GET['action'] ) ) : 'list'; // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- read-only admin screen routing.

		if ( in_array( $action, array( 'edit', 'new' ), true ) ) {
			self::enqueue_editor_assets();
		} else {
			wp_enqueue_style( 'baton-admin' );
		}
	}

	/**
	 * Enqueue the Command Palette bridge on every admin screen.
	 *
	 * Admins only, always-on: the palette itself is core's and may appear
	 * anywhere; the script gates at runtime on wp.commands existing (older
	 * cores and builds without the palette silently do nothing).
	 */
	public static function enqueue_palette(): void {
		if ( ! current_user_can( 'manage_options' ) ) {
			return;
		}

		wp_enqueue_script(
			'baton-palette',
			BATON_URL . 'assets/baton-palette.js',
			array( 'wp-data', 'wp-api-fetch' ),
			BATON_VERSION,
			true
		);

		wp_localize_script(
			'baton-palette',
			'BatonPalette',
			array(
				'restPath' => '/' . Baton_Rest_Controller::ROUTE_NAMESPACE . '/' . Baton_Rest_Controller::ROUTE_BASE,
				'editUrl'  => self::get_palette_edit_url(),
				'runNonce' => wp_create_nonce( self::PALETTE_RUN_NONCE_ACTION ),
				'strings'  => array(
					// translators: %s: workflow title.
					'run' => __( 'Run workflow: %s', 'baton' ),
				),
			)
		);
	}

	/**
	 * Enqueue React workflow editor bundle.
	 */
	private static function enqueue_editor_assets(): void {
		$asset_file = BATON_DIR . 'build/index.asset.php';
		$script_url = BATON_URL . 'build/index.js';

		if ( ! file_exists( $asset_file ) ) {
			// phpcs:ignore WordPress.PHP.DevelopmentFunctions.error_log_error_log -- dev-only diagnostic when build/ is missing.
			error_log( 'Baton: editor assets missing (build/index.asset.php). Run npm install && npm run build in the plugin directory.' );
			return;
		}

		$asset         = include $asset_file;
		$asset_version = isset( $asset['version'] ) && is_string( $asset['version'] )
			? $asset['version']
			: BATON_VERSION;

		// Built editor CSS (wp-scripts emits style-index.css from src/editor/style.css).
		// Version with the webpack asset hash (matching build/index.js) so browser
		// caches never pair newly built JS markup with stale pre-build CSS.
		wp_register_style(
			'baton-editor-build',
			BATON_URL . 'build/style-index.css',
			array( 'baton-editor' ),
			$asset_version
		);

		wp_enqueue_script(
			'baton-editor',
			$script_url,
			$asset['dependencies'],
			$asset_version,
			true
		);

		wp_enqueue_style( 'baton-editor-build' );
		wp_set_script_translations( 'baton-editor', 'baton', BATON_DIR . 'languages' );
	}

	/**
	 * Persist definition, layout and external-execution surfaces for a
	 * workflow, then re-register its ability.
	 *
	 * @param int                     $post_id    Workflow post ID.
	 * @param array<string, mixed>    $definition Sanitized workflow definition.
	 * @param string                  $layout_raw Raw layout JSON from the editor.
	 * @param array<int, string>|null $external_surfaces Sanitized surface slugs; null leaves
	 *                                                    the stored map untouched (the
	 *                                                    caller did not send one).
	 */
	public static function persist_workflow( int $post_id, array $definition, string $layout_raw, ?array $external_surfaces = null ): void {
		Baton_Workflow_CPT::save_definition( $post_id, $definition );

		// Persist node-canvas layout, pruned to definition ids.
		$layout = Baton_Workflow_CPT::sanitize_layout( json_decode( $layout_raw, true ) );
		$layout = Baton_Workflow_CPT::prune_layout( $layout, $definition );
		Baton_Workflow_CPT::save_layout( $post_id, $layout );

		if ( is_array( $external_surfaces ) ) {
			Baton_Workflow_CPT::save_surfaces( $post_id, $external_surfaces );
		}

		if ( 'publish' === get_post_status( $post_id ) ) {
			Baton_Workflow_Abilities::register_workflow_ability( $post_id );
		}

		// Telemetry: a null $external_surfaces means the caller left the
		// stored surface map untouched, so hand telemetry the effective map.
		Baton_Telemetry::on_workflow_saved(
			$post_id,
			$definition,
			is_array( $external_surfaces ) ? $external_surfaces : Baton_Workflow_CPT::get_surfaces( $post_id )
		);
	}

	/**
	 * Save a workflow from editor input.
	 *
	 * Shared by the classic form POST and the REST save endpoint. Validates
	 * the payload, inserts or updates the workflow post, and persists the
	 * definition plus node-canvas layout.
	 *
	 * @param array<string, mixed> $args Normalized editor payload:
	 *                                   title, excerpt, definition (already
	 *                                   decoded), layout_raw, workflow_id,
	 *                                   and optionally external_surfaces
	 *                                   (raw slugs/JSON string; absent = keep
	 *                                   the stored surface map).
	 * @return array{post_id: int, edit_url: string, run_url: string, viewer_url: string, delete_url: string, ability_slug: string, message: string, warnings: array<int, string>}|WP_Error Payload on success.
	 */
	public static function save_workflow_post( array $args ) {
		$title      = $args['title'];
		$excerpt    = $args['excerpt'];
		$layout_raw = $args['layout_raw'];

		if ( '' === $title ) {
			return new WP_Error(
				'baton_save_missing_title',
				__( 'Title is required.', 'baton' )
			);
		}

		$external_surfaces = ( array_key_exists( 'external_surfaces', $args ) && null !== $args['external_surfaces'] )
			? Baton_Workflow_CPT::sanitize_surfaces( $args['external_surfaces'] )
			: null;

		$definition  = Baton_Workflow_CPT::sanitize_definition(
			$args['definition']
		);
		$workflow_id = (int) $args['workflow_id'];

		if ( $workflow_id > 0 ) {
			$post = get_post( $workflow_id );
			if ( ! $post || Baton_Workflow_CPT::POST_TYPE !== $post->post_type || 'trash' === $post->post_status ) {
				return new WP_Error(
					'baton_save_workflow_not_found',
					__( 'Workflow not found.', 'baton' )
				);
			}

			$updated = wp_update_post(
				array(
					'ID'           => $workflow_id,
					'post_title'   => $title,
					'post_excerpt' => $excerpt,
				),
				true
			);

			if ( is_wp_error( $updated ) ) {
				return new WP_Error(
					'baton_save_update_failed',
					$updated->get_error_message()
				);
			}
		} else {
			$inserted = wp_insert_post(
				array(
					'post_type'    => Baton_Workflow_CPT::POST_TYPE,
					'post_status'  => 'publish',
					'post_title'   => $title,
					'post_excerpt' => $excerpt,
				),
				true
			);

			if ( is_wp_error( $inserted ) ) {
				return new WP_Error(
					'baton_save_insert_failed',
					$inserted->get_error_message()
				);
			}

			$workflow_id = (int) $inserted;
		}

		self::persist_workflow( $workflow_id, $definition, $layout_raw, $external_surfaces );

		$warnings = Baton_Workflow_Graph::get_save_warnings( $definition );

		return array(
			'post_id'      => $workflow_id,
			'edit_url'     => self::get_edit_url( $workflow_id ),
			'run_url'      => Baton_Rest_Controller::run_url( $workflow_id ),
			'viewer_url'   => Baton_Rest_Controller::viewer_url( $workflow_id ),
			'delete_url'   => self::get_delete_url( $workflow_id ),
			'ability_slug' => Baton_Workflow_Abilities::get_ability_name( $workflow_id ),
			'message'      => __( 'Workflow saved.', 'baton' ),
			'warnings'     => $warnings,
		);
	}

	/**
	 * Nonced delete URL for a workflow (raw URL for JSON/React consumers).
	 *
	 * Uses add_query_arg() + wp_create_nonce() instead of wp_nonce_url() so
	 * query separators stay `&` rather than `&amp;` when serialized into JSON
	 * for the Studio editor's Danger Zone link.
	 *
	 * @param int $post_id Workflow post ID.
	 * @return string
	 */
	public static function get_delete_url( int $post_id ): string {
		return add_query_arg(
			array(
				'page'        => self::PAGE_SLUG,
				'action'      => 'delete',
				'workflow_id' => $post_id,
				'_wpnonce'    => wp_create_nonce( 'delete_workflow_' . $post_id ),
			),
			admin_url( 'tools.php' )
		);
	}

	/**
	 * Edit URL for a workflow.
	 *
	 * @param int $post_id Post ID (0 for new).
	 * @return string
	 */
	public static function get_edit_url( int $post_id ): string {
		if ( $post_id <= 0 ) {
			return add_query_arg(
				array(
					'page'   => self::PAGE_SLUG,
					'action' => 'new',
				),
				admin_url( 'tools.php' )
			);
		}

		return add_query_arg(
			array(
				'page'        => self::PAGE_SLUG,
				'action'      => 'edit',
				'workflow_id' => $post_id,
			),
			admin_url( 'tools.php' )
		);
	}

	/**
	 * Edit-screen URL template for the Command Palette bridge.
	 *
	 * Derived from get_edit_url() so it can never drift from the real
	 * edit screen URL. The workflow CPT has no core post.php screen
	 * (show_ui is false), so palette run commands must open Baton's own
	 * admin edit screen, where the run panel picks up the
	 * baton_run=palette flag.
	 *
	 * @return string Edit-screen URL with a %d placeholder for the workflow ID.
	 */
	public static function get_palette_edit_url(): string {
		return str_replace(
			'workflow_id=1',
			'workflow_id=%d',
			self::get_edit_url( 1 )
		);
	}
}
