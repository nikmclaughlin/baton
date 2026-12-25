<?php
/**
 * Telemetry consent card + persistent toggle for Tools → Baton.
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Asks for (or announces) telemetry consent on the Tools → Baton list screen.
 *
 * Modeled on Baton_Migration_Notice (manage_options + nonce-gated GET action
 * + a pure, testable handle_action() method), but scoped strictly to the
 * Baton list screen: the consent card renders through the
 * baton_list_page_notices hook fired inside
 * Baton_Admin::render_list_page(), the persistent Anonymous On/Off toggle
 * through baton_list_page_footer — site-wide admin_notices is never used.
 *
 * While consent is 'unset', the card shows Alpha copy ("Alpha telemetry is
 * active.", Got it / Turn off) when Baton_Telemetry::get_default_enabled()
 * is true, and Beta opt-in copy ("Help improve Baton?", Allow / No thanks)
 * when false. Actions ride baton_telemetry_action=opt_in|opt_out with a
 * baton_telemetry_consent nonce and redirect back to the list screen.
 */
final class Baton_Telemetry_Notice {

	/**
	 * GET parameter carrying the consent action (opt_in | opt_out).
	 */
	public const ACTION_PARAM = 'baton_telemetry_action';

	/**
	 * Consent action: explicit opt-in (stores 'opted_in').
	 */
	public const ACTION_OPT_IN = 'opt_in';

	/**
	 * Consent action: explicit opt-out (stores 'opted_out').
	 */
	public const ACTION_OPT_OUT = 'opt_out';

	/**
	 * Nonce action shared by both consent link targets.
	 */
	public const NONCE_ACTION = 'baton_telemetry_consent';

	/**
	 * Register hooks.
	 */
	public static function register(): void {
		add_action( 'admin_init', array( self::class, 'maybe_handle_action' ) );
		add_action( 'baton_list_page_notices', array( self::class, 'render_notices' ) );
		add_action( 'baton_list_page_footer', array( self::class, 'render_toggle' ) );
	}

	/**
	 * Handle the consent action from the card or toggle link (redirects).
	 *
	 * Strictly scoped to the Baton list screen (page=baton): the links only
	 * exist there.
	 */
	public static function maybe_handle_action(): void {
		// phpcs:ignore WordPress.Security.NonceVerification.Recommended -- screen routing only.
		$page = isset( $_GET['page'] ) ? sanitize_text_field( wp_unslash( $_GET['page'] ) ) : '';

		if ( Baton_Admin::PAGE_SLUG !== $page ) {
			return;
		}

		// phpcs:ignore WordPress.Security.NonceVerification.Recommended -- screen routing only.
		$action = isset( $_GET[ self::ACTION_PARAM ] ) ? sanitize_text_field( wp_unslash( $_GET[ self::ACTION_PARAM ] ) ) : '';

		if ( '' === $action ) {
			return;
		}

		// phpcs:ignore WordPress.Security.NonceVerification.Recommended -- screen routing only.
		$nonce = isset( $_GET['_wpnonce'] ) ? sanitize_text_field( wp_unslash( $_GET['_wpnonce'] ) ) : '';

		$result = self::handle_action( $action, $nonce );

		if ( is_wp_error( $result ) ) {
			self::redirect_back( array( 'baton_telemetry_error' => sanitize_key( (string) $result->get_error_code() ) ) );
		}

		self::redirect_back( array() );
	}

	/**
	 * Perform the consent action (capability + nonce checks, then set_consent).
	 *
	 * Kept free of request/redirect side effects so tests can exercise every
	 * failure path; maybe_handle_action() wraps it with $_GET plumbing and
	 * the redirect back to the list screen.
	 *
	 * @param string $action 'opt_in' | 'opt_out' (anything else is rejected).
	 * @param string $nonce  Nonce from the consent link.
	 * @return true|WP_Error True on success.
	 */
	public static function handle_action( string $action, string $nonce ) {
		if ( ! current_user_can( 'manage_options' ) ) {
			return new WP_Error(
				'baton_telemetry_forbidden',
				__( 'Insufficient permissions.', 'baton' )
			);
		}

		if ( ! wp_verify_nonce( $nonce, self::NONCE_ACTION ) ) {
			return new WP_Error(
				'baton_telemetry_invalid_nonce',
				__( 'This link is no longer valid. Reload the page and try again.', 'baton' )
			);
		}

		switch ( $action ) {
			case self::ACTION_OPT_IN:
				$consent = Baton_Telemetry::CONSENT_OPTED_IN;
				break;
			case self::ACTION_OPT_OUT:
				$consent = Baton_Telemetry::CONSENT_OPTED_OUT;
				break;
			default:
				return new WP_Error(
					'baton_telemetry_unknown_action',
					__( 'Unknown telemetry action.', 'baton' )
				);
		}

		Baton_Telemetry::set_consent( $consent );

		return true;
	}

	/**
	 * List-screen notices: the consent error confirmation (redirected GET)
	 * and, while consent is unset, the dismissible consent card.
	 */
	public static function render_notices(): void {
		if ( ! self::can_render() ) {
			return;
		}

		if ( isset( $_GET['baton_telemetry_error'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- display-only confirmation.
			$error_code = sanitize_key( wp_unslash( $_GET['baton_telemetry_error'] ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- display-only confirmation.
			$error      = self::error_message_for_code( $error_code );

			if ( '' !== $error ) {
				echo '<div class="notice notice-error is-dismissible baton-telemetry-notice"><p>' . esc_html( $error ) . '</p></div>';
			}
		}

		if ( Baton_Telemetry::CONSENT_UNSET !== Baton_Telemetry::get_consent() ) {
			return;
		}

		self::render_consent_card();
	}

	/**
	 * Map an allowlisted telemetry notice error code to a localized message.
	 *
	 * @param string $code Sanitized error code from $_GET['baton_telemetry_error'].
	 * @return string Localized message, or empty string for unknown codes.
	 */
	private static function error_message_for_code( string $code ): string {
		$messages = array(
			'baton_telemetry_forbidden'      => __( 'Insufficient permissions.', 'baton' ),
			'baton_telemetry_invalid_nonce'  => __( 'This link is no longer valid. Reload the page and try again.', 'baton' ),
			'baton_telemetry_unknown_action' => __( 'Unknown telemetry action.', 'baton' ),
		);

		return $messages[ $code ] ?? '';
	}

	/**
	 * The consent card: Alpha copy (telemetry already on, opt-out offered)
	 * while the default is enabled, Beta opt-in copy otherwise.
	 */
	private static function render_consent_card(): void {
		$base = admin_url( 'tools.php?page=' . Baton_Admin::PAGE_SLUG );

		$opt_in_url  = self::consent_url( $base, self::ACTION_OPT_IN );
		$opt_out_url = self::consent_url( $base, self::ACTION_OPT_OUT );

		if ( Baton_Telemetry::get_default_enabled() ) {
			$lead   = __( 'Alpha telemetry is active.', 'baton' );
			$body   = __( 'Baton sends anonymous usage snapshots (WP/PHP version, ability namespaces, workflow counts, and execution channels — never site URLs, emails, or workflow data) to help shape v1.', 'baton' );
			$enable = __( 'Got it', 'baton' );
			$toggle = __( 'Turn off', 'baton' );
		} else {
			$lead   = __( 'Help improve Baton?', 'baton' );
			$body   = __( 'Share anonymous usage snapshots (WP/PHP version, ability namespaces, workflow counts, and execution channels — never site URLs, emails, or workflow data).', 'baton' );
			$enable = __( 'Allow', 'baton' );
			$toggle = __( 'No thanks', 'baton' );
		}
		?>
		<div class="notice notice-info is-dismissible baton-telemetry-notice baton-telemetry-notice--consent">
			<p><strong><?php echo esc_html( $lead ); ?></strong> <?php echo esc_html( $body ); ?></p>
			<p>
				<a class="button button-primary" href="<?php echo esc_url( $opt_in_url ); ?>"><?php echo esc_html( $enable ); ?></a>
				<a class="button" href="<?php echo esc_url( $opt_out_url ); ?>"><?php echo esc_html( $toggle ); ?></a>
			</p>
		</div>
		<?php
	}

	/**
	 * Persistent footer toggle: Anonymous telemetry On/Off with the inverse
	 * action link, so admins can change their mind anytime.
	 */
	public static function render_toggle(): void {
		if ( ! self::can_render() ) {
			return;
		}

		$base        = admin_url( 'tools.php?page=' . Baton_Admin::PAGE_SLUG );
		$opt_in_url  = self::consent_url( $base, self::ACTION_OPT_IN );
		$opt_out_url = self::consent_url( $base, self::ACTION_OPT_OUT );

		$on = self::is_consent_on();
		?>
		<p class="baton-telemetry-toggle">
			<?php esc_html_e( 'Anonymous telemetry:', 'baton' ); ?>
			<strong><?php echo esc_html( $on ? __( 'On', 'baton' ) : __( 'Off', 'baton' ) ); ?></strong>
			<a href="<?php echo esc_url( $on ? $opt_out_url : $opt_in_url ); ?>"><?php echo esc_html( $on ? __( 'Turn off', 'baton' ) : __( 'Turn on', 'baton' ) ); ?></a>
		</p>
		<?php
	}

	/**
	 * Whether the list screen is the current request (Baton's list page,
	 * i.e. tools.php?page=baton without action=edit|new). The Studio edit
	 * screen never renders notices.
	 *
	 * @return bool
	 */
	public static function is_list_screen(): bool {
		global $pagenow;

		$current = isset( $pagenow ) ? (string) $pagenow : '';

		if ( 'tools.php' !== $current ) {
			return false;
		}

		// phpcs:ignore WordPress.Security.NonceVerification.Recommended -- screen routing only.
		$page = isset( $_GET['page'] ) ? sanitize_text_field( wp_unslash( $_GET['page'] ) ) : '';

		if ( Baton_Admin::PAGE_SLUG !== $page ) {
			return false;
		}

		// phpcs:ignore WordPress.Security.NonceVerification.Recommended -- screen routing only.
		$action = isset( $_GET['action'] ) ? sanitize_text_field( wp_unslash( $_GET['action'] ) ) : '';

		return ! in_array( $action, array( 'edit', 'new' ), true );
	}

	/**
	 * Whether the footer toggle reads On: explicitly opted-in, or unset
	 * with the Alpha default-on. Reflects consent (not runtime kill
	 * switches), matching what the admin chose.
	 *
	 * @return bool
	 */
	private static function is_consent_on(): bool {
		$consent = Baton_Telemetry::get_consent();

		if ( Baton_Telemetry::CONSENT_OPTED_IN === $consent ) {
			return true;
		}

		if ( Baton_Telemetry::CONSENT_UNSET === $consent ) {
			return Baton_Telemetry::get_default_enabled();
		}

		return false;
	}

	/**
	 * Whether the current user has the permission and the screen to render.
	 *
	 * @return bool
	 */
	private static function can_render(): bool {
		return current_user_can( 'manage_options' ) && self::is_list_screen();
	}

	/**
	 * Nonced consent link back to the list screen.
	 *
	 * @param string $base   List screen URL.
	 * @param string $action 'opt_in' | 'opt_out'.
	 * @return string URL with baton_telemetry_action and the nonce added.
	 */
	private static function consent_url( string $base, string $action ): string {
		return wp_nonce_url(
			add_query_arg(
				array( self::ACTION_PARAM => $action ),
				$base
			),
			self::NONCE_ACTION
		);
	}

	/**
	 * Redirect back to the list screen and stop the request.
	 *
	 * The consent links live on the list screen, so the target is a fixed
	 * Baton screen rather than the referer.
	 *
	 * @param array<string, string> $extra Extra query args (confirmations).
	 * @return never
	 */
	private static function redirect_back( array $extra ): void {
		$target = admin_url( 'tools.php?page=' . Baton_Admin::PAGE_SLUG );

		// Never round-trip a consumed action or a stale confirmation.
		$target = remove_query_arg( array( self::ACTION_PARAM, 'baton_telemetry_error' ), $target );

		wp_safe_redirect( add_query_arg( $extra, $target ) );
		exit;
	}
}
