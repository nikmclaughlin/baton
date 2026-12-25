<?php
/**
 * Shared telemetry test harness for Baton telemetry unit and integration tests.
 *
 * Captures outbound telemetry HTTP requests via `pre_http_request`, enables the
 * ingest endpoint through the `baton_telemetry_endpoint` filter seam, and
 * resets every telemetry option, transient, cron hook, and filter cleanly.
 *
 * @package Baton
 */

declare( strict_types=1 );

/**
 * Shared telemetry capture & state cleanup helpers.
 */
trait Baton_Test_Telemetry_Trait {

	/**
	 * Fake ingest endpoint URL used with the baton_telemetry_endpoint filter.
	 *
	 * @var string
	 */
	protected string $fake_telemetry_endpoint = 'https://telemetry.example.com/telemetry';

	/**
	 * Captured outbound requests: URL, raw body, and decoded JSON payload.
	 *
	 * @var array<int, array<string, mixed>>
	 */
	protected array $requests = array();

	/**
	 * Outbound requests captured during the most recent flush_events() call.
	 *
	 * @var array<int, array<string, mixed>>
	 */
	protected array $flushed_requests = array();

	/**
	 * Delete every telemetry option, transient, scheduled cron event, and
	 * in-memory queue entry.
	 */
	protected function delete_telemetry_state(): void {
		Baton_Telemetry::reset_for_tests();
		delete_option( Baton_Telemetry::OPTION_CONSENT );
		delete_option( Baton_Telemetry::OPTION_SITE_ID );
		delete_option( Baton_Telemetry::OPTION_MILESTONES );
		delete_option( Baton_Telemetry::OPTION_COUNTERS );
		delete_option( Baton_Telemetry::OPTION_PENDING_EVENT );
		delete_transient( Baton_Telemetry::TRANSIENT_LAST_PING );
		wp_clear_scheduled_hook( Baton_Telemetry::CRON_HOOK );
		wp_clear_scheduled_hook( Baton_Telemetry::CRON_DISPATCH_HOOK );
	}

	/**
	 * Remove telemetry and HTTP-capture filters between tests.
	 */
	protected function reset_telemetry_filters(): void {
		remove_all_filters( 'baton_telemetry_endpoint' );
		remove_all_filters( 'baton_telemetry_disabled' );
		remove_all_filters( 'baton_telemetry_default_enabled' );
		remove_all_filters( 'baton_telemetry_defer_dispatch' );
		remove_all_filters( 'pre_http_request' );
	}

	/**
	 * Enable telemetry by supplying an endpoint through the filter seam.
	 */
	protected function enable_endpoint(): void {
		$endpoint = $this->fake_telemetry_endpoint;
		add_filter(
			'baton_telemetry_endpoint',
			static function () use ( $endpoint ): string {
				return $endpoint;
			}
		);
	}

	/**
	 * Install the pre_http_request capture. Every captured request stores
	 * the URL, raw body, and decoded JSON payload (null on decode failure).
	 */
	protected function capture_requests(): void {
		add_filter(
			'pre_http_request',
			function ( $preempt, $parsed_args, $url ) {
				$raw = ( isset( $parsed_args['body'] ) && is_scalar( $parsed_args['body'] ) )
					? (string) $parsed_args['body']
					: '';

				$this->requests[] = array(
					'url'  => (string) $url,
					'raw'  => $raw,
					'body' => '' !== $raw ? json_decode( $raw, true ) : null,
				);

				return array(
					'headers'  => array(),
					'body'     => '',
					'response' => array(
						'code'    => 204,
						'message' => 'No Content',
					),
				);
			},
			10,
			3
		);
	}

	/**
	 * Flush the telemetry queue and return the event names that were sent.
	 * The request payloads stay available through $this->flushed_requests
	 * until the next flush.
	 *
	 * @return array<int, string> Sent event names in order.
	 */
	protected function flush_events(): array {
		Baton_Telemetry::flush();

		$this->flushed_requests = $this->requests;
		$this->requests         = array();

		$events = array();
		foreach ( $this->flushed_requests as $request ) {
			$body     = $request['body'];
			$events[] = ( is_array( $body ) && isset( $body['event'] ) && is_string( $body['event'] ) )
				? $body['event']
				: 'unknown-event';
		}

		return $events;
	}

	/**
	 * Count outbound requests currently buffered before flushing.
	 *
	 * @return int
	 */
	protected function request_count(): int {
		return count( $this->requests );
	}

	/**
	 * Count outbound requests sent during the most recent flush_events() call.
	 *
	 * @return int
	 */
	protected function flushed_request_count(): int {
		return count( $this->flushed_requests );
	}
}
