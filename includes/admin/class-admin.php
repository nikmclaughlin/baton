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
	 * Nonce action for the classic (non-JS) form POST save fallback.
	 */
	public const NONCE_ACTION = 'baton_admin';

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

		$action = isset( $_GET['action'] ) ? sanitize_text_field( wp_unslash( $_GET['action'] ) ) : 'list'; // phpcs:ignore WordPress.Security.NonceVerification.Recommended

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

		if ( isset( $_GET['saved'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
			echo '<div class="notice notice-success is-dismissible"><p>' . esc_html__( 'Workflow saved.', 'baton' ) . '</p></div>';
		}

		if ( isset( $_GET['deleted'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
			echo '<div class="notice notice-success is-dismissible"><p>' . esc_html__( 'Workflow deleted.', 'baton' ) . '</p></div>';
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
		$post_id = isset( $_GET['workflow_id'] ) ? absint( $_GET['workflow_id'] ) : 0; // phpcs:ignore WordPress.Security.NonceVerification.Recommended
		$is_new  = isset( $_GET['action'] ) && 'new' === sanitize_text_field( wp_unslash( $_GET['action'] ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended

		$post       = null;
		$definition = Baton_Workflow_CPT::default_definition();

		if ( $post_id > 0 ) {
			$post = get_post( $post_id );
			if ( ! $post || Baton_Workflow_CPT::POST_TYPE !== $post->post_type ) {
				wp_die( esc_html__( 'Workflow not found.', 'baton' ) );
			}
			$definition = Baton_Workflow_CPT::get_definition( $post_id );
		}

		$request_method = isset( $_SERVER['REQUEST_METHOD'] )
			? sanitize_text_field( wp_unslash( $_SERVER['REQUEST_METHOD'] ) )
			: '';

		if ( 'POST' === $request_method && isset( $_POST['baton_save'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Missing -- verified in handle_save_post().
			self::handle_save_post( $post_id, $is_new );
			return;
		}

		if ( isset( $_GET['error'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
			$error_code = sanitize_key( wp_unslash( $_GET['error'] ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended
			$error      = self::error_message_for_code( $error_code );
			if ( '' !== $error ) {
				echo '<div class="notice notice-error is-dismissible"><p>' . esc_html( $error ) . '</p></div>';
			}
		}

		if ( isset( $_GET['value_deleted'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
			echo '<div class="notice notice-success is-dismissible"><p>' . esc_html__( 'Saved value deleted.', 'baton' ) . '</p></div>';
		}

		if ( isset( $_GET['run_deleted'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
			echo '<div class="notice notice-success is-dismissible"><p>' . esc_html__( 'Run history deleted.', 'baton' ) . '</p></div>';
		}

		$list_url    = admin_url( 'tools.php?page=' . self::PAGE_SLUG );
		$delete_url  = $post_id > 0 ? self::get_delete_url( $post_id ) : '';
		$ability_key = $post_id > 0 ? Baton_Workflow_Abilities::get_ability_name( $post_id ) : '';
		$page_title  = $is_new || ! $post ? __( 'Add Workflow', 'baton' ) : __( 'Edit Workflow', 'baton' );

		echo '<div class="wrap baton-wrap baton-edit baton-edit--studio">';
		echo '<h1 class="screen-reader-text">' . esc_html( $page_title ) . '</h1>';

		echo '<script type="application/json" id="baton-abilities-data">';
		echo self::encode_inline_json( Baton_Ability_Catalog::get_all(), '[]' ); // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- JSON_HEX_TAG | JSON_HEX_AMP encoded for inline script.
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
		$editor_config = array(
			'editorMode'             => 'stack' === apply_filters( 'baton_editor_mode', 'node' ) ? 'stack' : 'node',
			'restRoot'               => Baton_Rest_Controller::save_url(),
			'runUrl'                 => $post_id > 0 ? Baton_Rest_Controller::run_url( $post_id ) : '',
			'viewerUrl'              => $post_id > 0 ? Baton_Rest_Controller::viewer_url( $post_id ) : '',
			'abilitiesRestBase'      => rest_url( 'wp-abilities/v1/abilities/' ),
			'restNonce'              => wp_create_nonce( 'wp_rest' ),
			'telemetryEditorModeUrl' => Baton_Rest_Controller::editor_mode_url(),
			'postId'                 => (int) $post_id,
			'isNew'                  => (bool) ( $is_new || $post_id <= 0 ),
			'postStatus'             => $post ? (string) $post->post_status : 'auto-draft',
			'title'                  => $post ? (string) $post->post_title : '',
			'excerpt'                => $post ? (string) $post->post_excerpt : '',
			'abilitySlug'            => $ability_key,
			'listUrl'                => $list_url,
			'deleteUrl'              => $delete_url,
			'mcpAdapterActive'       => Baton_Mcp_Integration::is_adapter_active(),
			'mcpToolPrefix'          => Baton_Mcp_Integration::TOOL_PREFIX,
			'mcpEndpointUrl'         => Baton_Mcp_Integration::get_default_endpoint_url(),
			'strings'                => array(
				'saving'        => __( 'Saving…', 'baton' ),
				'saved'         => __( 'Workflow saved.', 'baton' ),
				'saveFailed'    => __( 'Save failed.', 'baton' ),
				'titleRequired' => __( 'Title is required.', 'baton' ),
				'running'       => __( 'Running workflow…', 'baton' ),
				'runSuccess'    => __( 'Workflow completed successfully.', 'baton' ),
				'runFailed'     => __( 'Workflow failed.', 'baton' ),
			),
		);
		echo '<script>window.BatonEditor = ' . self::encode_inline_json( $editor_config ) . ';</script>'; // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- JSON_HEX_TAG | JSON_HEX_AMP encoded for inline script.

		echo '<div id="baton-editor-root"></div>';
		echo '<noscript><div class="notice notice-warning"><p>' . esc_html__( 'JavaScript is required to use the Baton workflow editor.', 'baton' ) . '</p></div></noscript>';
		echo '</div>';
	}

	/**
	 * Handle save POST.
	 *
	 * Delegates validation and persistence to save_workflow_post(), shared
	 * with the REST save endpoint.
	 *
	 * @param int  $post_id Existing post ID.
	 * @param bool $is_new  Whether this is a new workflow.
	 */
	private static function handle_save_post( int $post_id, bool $is_new ): void {
		if ( ! current_user_can( 'manage_options' ) ) {
			wp_die( esc_html__( 'Insufficient permissions.', 'baton' ) );
		}

		check_admin_referer( self::NONCE_ACTION, 'baton_nonce' );

		$title   = isset( $_POST['workflow_title'] ) ? sanitize_text_field( wp_unslash( $_POST['workflow_title'] ) ) : '';
		$excerpt = isset( $_POST['workflow_excerpt'] ) ? sanitize_textarea_field( wp_unslash( $_POST['workflow_excerpt'] ) ) : '';
		$def_raw = isset( $_POST['workflow_definition'] ) ? wp_unslash( $_POST['workflow_definition'] ) : '{}'; // phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized
		$decoded = json_decode( $def_raw, true );

		if ( ! is_array( $decoded ) ) {
			self::redirect_save_error( $is_new ? 'new' : 'edit', $post_id, 'invalid_json' );
		}

		$layout_raw = isset( $_POST['baton_editor_layout'] ) ? wp_unslash( $_POST['baton_editor_layout'] ) : '{}'; // phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized

		$save_args = array(
			'title'       => $title,
			'excerpt'     => $excerpt,
			'definition'  => $decoded,
			'layout_raw'  => (string) $layout_raw,
			'workflow_id' => $post_id,
		);

		// B2: external-execution surface map (JSON array in a hidden field
		// synced by the editor). Absent (pre-toggle editor builds) = keep.
		if ( array_key_exists( 'baton_external_surfaces', $_POST ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Missing -- verified above.
			$save_args['external_surfaces'] = wp_unslash( $_POST['baton_external_surfaces'] ); // phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized -- sanitized in save_workflow_post().
		}

		$result = self::save_workflow_post( $save_args );

		if ( is_wp_error( $result ) ) {
			self::redirect_save_error( $is_new ? 'new' : 'edit', $post_id, $result->get_error_code() );
		}

		wp_safe_redirect(
			add_query_arg(
				array(
					'page'        => self::PAGE_SLUG,
					'action'      => 'edit',
					'workflow_id' => $result['post_id'],
					'saved'       => '1',
				),
				admin_url( 'tools.php' )
			)
		);
		exit;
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
			'invalid_json'        => __( 'Invalid workflow definition JSON.', 'baton' ),
			'baton_title_missing' => __( 'Workflow title is required.', 'baton' ),
			'baton_not_found'     => __( 'Workflow not found.', 'baton' ),
			'baton_save_failed'   => __( 'Could not save workflow.', 'baton' ),
		);

		return $messages[ $code ] ?? '';
	}

	/**
	 * Redirect back to the editor with an allowlisted save error code.
	 *
	 * Exits the request (wp_safe_redirect + exit), mirroring wp_die() for
	 * hard failures on the classic form path.
	 *
	 * @param string $action   Editor action ('new' or 'edit') the error came from.
	 * @param int    $post_id  Workflow post ID when known.
	 * @param string $code     Allowlisted error code to display.
	 * @return never
	 */
	private static function redirect_save_error( string $action, int $post_id, string $code ) {
		$safe_code = '' !== self::error_message_for_code( $code ) ? $code : 'baton_save_failed';

		wp_safe_redirect(
			add_query_arg(
				array(
					'page'        => self::PAGE_SLUG,
					'action'      => $action,
					'workflow_id' => $post_id > 0 ? $post_id : null,
					'error'       => $safe_code,
				),
				admin_url( 'tools.php' )
			)
		);
		exit;
	}

	/**
	 * Handle delete via GET (registered separately).
	 */
	public static function maybe_handle_delete(): void {
		$page = isset( $_GET['page'] ) ? sanitize_text_field( wp_unslash( $_GET['page'] ) ) : ''; // phpcs:ignore WordPress.Security.NonceVerification.Recommended
		if ( self::PAGE_SLUG !== $page ) {
			return;
		}

		if ( ! isset( $_GET['action'], $_GET['workflow_id'] ) || 'delete' !== $_GET['action'] ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
			return;
		}

		if ( ! current_user_can( 'manage_options' ) ) {
			wp_die( esc_html__( 'Insufficient permissions.', 'baton' ) );
		}

		$post_id = absint( $_GET['workflow_id'] ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended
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
			'baton-admin',
			BATON_URL . 'assets/admin.css',
			array(),
			BATON_VERSION
		);
		wp_register_style(
			'baton-editor',
			BATON_URL . 'assets/baton-editor.css',
			array( 'baton-admin' ),
			BATON_VERSION
		);

		$action = isset( $_GET['action'] ) ? sanitize_text_field( wp_unslash( $_GET['action'] ) ) : 'list'; // phpcs:ignore WordPress.Security.NonceVerification.Recommended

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

		wp_enqueue_style( 'baton-admin' );
		wp_enqueue_style( 'baton-editor' );
		wp_enqueue_style( 'baton-editor-build' );

		if ( function_exists( 'wp_set_script_translations' ) ) {
			wp_set_script_translations( 'baton-editor', 'baton', BATON_DIR . 'languages' );
		}
	}

	/**
	 * Persist definition, layout and external-execution surfaces for a
	 * workflow, then re-register its ability.
	 *
	 * Shared by the classic form POST and the REST save endpoint.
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

		$external_surfaces = array_key_exists( 'external_surfaces', $args )
			? Baton_Workflow_CPT::decode_surfaces_param( $args['external_surfaces'] )
			: null;

		$definition  = Baton_Workflow_CPT::sanitize_definition(
			$args['definition']
		);
		$workflow_id = (int) $args['workflow_id'];

		if ( $workflow_id > 0 ) {
			$post = get_post( $workflow_id );
			if ( ! $post || Baton_Workflow_CPT::POST_TYPE !== $post->post_type ) {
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

			if ( $workflow_id <= 0 ) {
				return new WP_Error(
					'baton_save_insert_failed',
					__( 'The workflow could not be created.', 'baton' )
				);
			}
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
	 * Nonced delete URL for a workflow.
	 *
	 * @param int $post_id Workflow post ID.
	 * @return string
	 */
	public static function get_delete_url( int $post_id ): string {
		return wp_nonce_url(
			add_query_arg(
				array(
					'page'        => self::PAGE_SLUG,
					'action'      => 'delete',
					'workflow_id' => $post_id,
				),
				admin_url( 'tools.php' )
			),
			'delete_workflow_' . $post_id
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
