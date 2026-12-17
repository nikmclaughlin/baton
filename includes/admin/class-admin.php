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
			$error = sanitize_text_field( wp_unslash( $_GET['error'] ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended
			echo '<div class="notice notice-error is-dismissible"><p>' . esc_html( $error ) . '</p></div>';
		}

		$list_url = admin_url( 'tools.php?page=' . self::PAGE_SLUG );
		$title    = $is_new || ! $post ? __( 'Add Workflow', 'baton' ) : __( 'Edit Workflow', 'baton' );

		echo '<div class="wrap baton-wrap baton-edit">';
		echo '<h1>' . esc_html( $title ) . '</h1>';
		echo '<p><a href="' . esc_url( $list_url ) . '">&larr; ' . esc_html__( 'Back to workflows', 'baton' ) . '</a></p>';

		echo '<script type="application/json" id="baton-abilities-data">';
		echo wp_json_encode( Baton_Ability_Catalog::get_all() );
		echo '</script>';
		echo '<script type="application/json" id="baton-definition-data">';
		echo wp_json_encode( $definition );
		echo '</script>';
		echo '<script type="application/json" id="baton-layout-data">';
		echo wp_json_encode( Baton_Workflow_CPT::get_layout( (int) $post_id ) );
		echo '</script>';
		echo '<script type="application/json" id="baton-surfaces-data">';
		echo wp_json_encode( Baton_Workflow_CPT::get_surfaces( (int) $post_id ) );
		echo '</script>';
		$editor_config = array(
			'editorMode'       => 'stack' === apply_filters( 'baton_editor_mode', 'node' ) ? 'stack' : 'node',
			'restRoot'         => Baton_Rest_Controller::save_url(),
			'restNonce'        => wp_create_nonce( 'wp_rest' ),
			'postId'           => (int) $post_id,
			'mcpAdapterActive' => Baton_Mcp_Integration::is_adapter_active(),
			'mcpToolPrefix'    => Baton_Mcp_Integration::TOOL_PREFIX,
			'strings'          => array(
				'saving'        => __( 'Saving…', 'baton' ),
				'saved'         => __( 'Workflow saved.', 'baton' ),
				'saveFailed'    => __( 'Save failed.', 'baton' ),
				'titleRequired' => __( 'Title is required.', 'baton' ),
			),
		);
		echo '<script>window.BatonEditor = ' . wp_json_encode( $editor_config ) . ';</script>';

		echo '<form method="post" id="baton-form">';
		wp_nonce_field( self::NONCE_ACTION, 'baton_nonce' );
		echo '<input type="hidden" name="baton_save" value="1" />';
		if ( $post_id > 0 ) {
			echo '<input type="hidden" name="workflow_id" value="' . esc_attr( (string) $post_id ) . '" />';
		}

		echo '<table class="form-table" role="presentation">';
		echo '<tr><th scope="row"><label for="workflow_title">' . esc_html__( 'Title', 'baton' ) . '</label></th>';
		echo '<td><input type="text" class="regular-text" id="workflow_title" name="workflow_title" value="' . esc_attr( $post ? $post->post_title : '' ) . '" required /></td></tr>';
		echo '<tr><th scope="row"><label for="workflow_excerpt">' . esc_html__( 'Description', 'baton' ) . '</label></th>';
		echo '<td><textarea class="large-text" rows="2" id="workflow_excerpt" name="workflow_excerpt">' . esc_textarea( $post ? $post->post_excerpt : '' ) . '</textarea></td></tr>';
		echo '</table>';

		if ( $post_id > 0 && 'publish' === get_post_status( $post_id ) ) {
			self::render_ability_slug_panel( $post_id );
		}

		echo '<h2>' . esc_html__( 'Workflow', 'baton' ) . '</h2>';
		echo '<p class="description">' . esc_html__( 'Chain ability steps in order. Data filter nodes between steps define run-time data flow; input/output on each step shows that ability’s schema (its contract), not your mappings.', 'baton' ) . '</p>';
		echo '<div id="baton-editor-root"></div>';

		echo '<input type="hidden" name="workflow_definition" id="workflow_definition" value="' . esc_attr( (string) wp_json_encode( $definition ) ) . '" />';
		// Seed with the stored layout so a save from the stack view (where
		// NodeView is unmounted) keeps existing node positions.
		echo '<input type="hidden" name="baton_editor_layout" id="baton_editor_layout" value="' . esc_attr( (string) wp_json_encode( Baton_Workflow_CPT::get_layout( (int) $post_id ) ) ) . '" />';
		// Seed the external-execution surface map (B2/B3/B4); the React shell
		// keeps it in sync whenever the "Expose externally" toggles change.
		echo '<input type="hidden" name="baton_external_surfaces" id="baton_external_surfaces" value="' . esc_attr( (string) wp_json_encode( Baton_Workflow_CPT::get_surfaces( (int) $post_id ) ) ) . '" />';

		echo '<p class="submit">';
		submit_button( __( 'Save Workflow', 'baton' ), 'primary', 'submit', false );
		if ( $post_id > 0 ) {
			$delete_url = wp_nonce_url(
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
			echo ' <a class="button button-link-delete" href="' . esc_url( $delete_url ) . '" onclick="return confirm(\'' . esc_js( __( 'Delete this workflow?', 'baton' ) ) . '\');">' . esc_html__( 'Delete', 'baton' ) . '</a>';
		}
		echo '</p>';
		echo '</form>';

		if ( $post_id > 0 ) {
			self::render_run_panel( $post_id, $definition );
			self::render_saved_values_panel( $post_id );
		}

		echo '</div>';
	}

	/**
	 * Show the registered ability slug for this workflow.
	 *
	 * @param int $post_id Workflow post ID.
	 */
	private static function render_ability_slug_panel( int $post_id ): void {
		$ability_name = Baton_Workflow_Abilities::get_ability_name( $post_id );

		echo '<div class="baton-ability-slug-panel postbox" style="margin-top:16px;">';
		echo '<div class="inside">';
		echo '<h2 style="margin-top:0;">' . esc_html__( 'Workflow ability', 'baton' ) . '</h2>';
		echo '<p class="description">' . esc_html__( 'This workflow is registered as an ability. Use this name in other workflows, the REST API, or tooling that discovers abilities.', 'baton' ) . '</p>';
		echo '<p><code id="baton-ability-slug" class="baton-ability-slug">' . esc_html( $ability_name ) . '</code> ';
		echo '<button type="button" class="button button-small" id="baton-copy-ability-slug">' . esc_html__( 'Copy', 'baton' ) . '</button></p>';
		echo '</div></div>';
	}

	/**
	 * Run panel markup.
	 *
	 * @param int                  $post_id    Workflow post ID.
	 * @param array<string, mixed> $definition Workflow definition.
	 */
	private static function render_run_panel( int $post_id, array $definition ): void {
		$initial_json = wp_json_encode( $definition['initial_input'] ?? array(), JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES );

		echo '<div id="aw-run-panel" class="aw-run-panel">';
		echo '<h2>' . esc_html__( 'Run Workflow', 'baton' ) . '</h2>';
		echo '<p class="description">' . esc_html__( 'Optional workflow-level input is merged into the first step only.', 'baton' ) . '</p>';
		echo '<label for="aw-run-initial-input"><strong>' . esc_html__( 'Workflow input (JSON)', 'baton' ) . '</strong></label>';
		echo '<textarea id="aw-run-initial-input" class="large-text code" rows="6">' . esc_textarea( (string) $initial_json ) . '</textarea>';
		$run_label = __( 'Run Workflow', 'baton' );
		echo '<p><button type="button" class="button button-primary" id="aw-run-workflow" data-workflow-id="' . esc_attr( (string) $post_id ) . '" data-label="' . esc_attr( $run_label ) . '">' . esc_html( $run_label ) . '</button></p>';
		echo '<div id="aw-run-results" class="aw-run-results" hidden></div>';
		echo '</div>';
	}

	/**
	 * Saved values & logs panel below the run panel (viewer for Baton_Saved_Values).
	 *
	 * @param int $post_id Workflow post ID.
	 */
	private static function render_saved_values_panel( int $post_id ): void {
		Baton_Run_Viewer::render( $post_id );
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
			self::redirect_save_error( $is_new ? 'new' : 'edit', $post_id, __( 'Invalid workflow definition JSON.', 'baton' ) );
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
			self::redirect_save_error( $is_new ? 'new' : 'edit', $post_id, $result->get_error_message() );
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
	 * Redirect back to the editor with a save error banner.
	 *
	 * Exits the request (wp_safe_redirect + exit), mirroring wp_die() for
	 * hard failures on the classic form path.
	 *
	 * @param string $action   Editor action ('new' or 'edit') the error came from.
	 * @param int    $post_id  Workflow post ID when known.
	 * @param string $message  Error message to display.
	 * @return never
	 */
	private static function redirect_save_error( string $action, int $post_id, string $message ) {
		wp_safe_redirect(
			add_query_arg(
				array(
					'page'        => self::PAGE_SLUG,
					'action'      => $action,
					'workflow_id' => $post_id > 0 ? $post_id : null,
					'error'       => rawurlencode( $message ),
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
		if ( ! isset( $_GET['action'], $_GET['workflow_id'] ) || 'delete' !== $_GET['action'] ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
			return;
		}

		$post_id = absint( $_GET['workflow_id'] ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended
		check_admin_referer( 'delete_workflow_' . $post_id );

		if ( ! current_user_can( 'manage_options' ) ) {
			wp_die( esc_html__( 'Insufficient permissions.', 'baton' ) );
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
		// Built editor CSS (wp-scripts emits style-index.css; includes the
		// React Flow stylesheet). Enqueued only on edit/new screens.
		wp_register_style(
			'baton-editor-build',
			BATON_URL . 'build/style-index.css',
			array( 'baton-editor' ),
			BATON_VERSION
		);

		$action = isset( $_GET['action'] ) ? sanitize_text_field( wp_unslash( $_GET['action'] ) ) : 'list'; // phpcs:ignore WordPress.Security.NonceVerification.Recommended

		if ( in_array( $action, array( 'edit', 'new' ), true ) ) {
			self::enqueue_editor_assets();
		} else {
			wp_enqueue_style( 'baton-admin' );
		}

		$post_id = isset( $_GET['workflow_id'] ) ? absint( $_GET['workflow_id'] ) : 0; // phpcs:ignore WordPress.Security.NonceVerification.Recommended
		if ( $post_id > 0 && in_array( $action, array( 'edit', '' ), true ) ) {
			self::enqueue_run_panel_assets( $post_id );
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

		$asset = include $asset_file;

		wp_enqueue_script(
			'baton-editor',
			$script_url,
			$asset['dependencies'],
			$asset['version'],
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
	 * Enqueue run panel script on saved workflow edit screen.
	 *
	 * @param int $post_id Workflow post ID.
	 */
	private static function enqueue_run_panel_assets( int $post_id ): void {
		wp_enqueue_script(
			'baton-admin-run',
			BATON_URL . 'assets/admin-run.js',
			array(),
			BATON_VERSION,
			true
		);

		wp_localize_script(
			'baton-admin-run',
			'Baton',
			array(
				'runUrl'    => Baton_Rest_Controller::run_url( $post_id ),
				'viewerUrl' => Baton_Rest_Controller::viewer_url( $post_id ),
				'nonce'     => wp_create_nonce( 'wp_rest' ),
				'strings'   => array(
					'running'     => __( 'Running workflow…', 'baton' ),
					'runSuccess'  => __( 'Workflow completed successfully.', 'baton' ),
					'runFailed'   => __( 'Workflow failed.', 'baton' ),
					'invalidJson' => __( 'Invalid JSON.', 'baton' ),
					'noSteps'     => __( 'Add at least one step before running.', 'baton' ),
				),
			)
		);

		wp_enqueue_style( 'baton-admin' );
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
	 * @return array{post_id: int, edit_url: string, message: string}|WP_Error Payload on success.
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

		return array(
			'post_id'  => $workflow_id,
			'edit_url' => self::get_edit_url( $workflow_id ),
			'message'  => __( 'Workflow saved.', 'baton' ),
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
