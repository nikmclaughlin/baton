<?php
/**
 * Shared workflow fixture, REST auth, and WP 6.9 ability-notice helpers for
 * Baton PHPUnit test suites.
 *
 * @package Baton
 */

declare( strict_types=1 );

/**
 * Shared workflow/REST test helpers.
 */
trait Baton_Test_Workflow_Helper_Trait {

	/**
	 * Workflow posts created during the current test (deleted in tear_down
	 * when DDL commits away the test transaction).
	 *
	 * @var int[]
	 */
	protected array $created_post_ids = array();

	/**
	 * Ensure test fixture abilities are registered in the WP 6.9+ registry.
	 */
	protected function ensure_test_abilities_registered(): void {
		$registration_error = baton_tests_ensure_abilities_registered();
		if ( '' !== $registration_error ) {
			$this->fail( $registration_error );
		}
	}

	/**
	 * Declare the _doing_it_wrong notices the WP 6.9+ registry emits when
	 * Baton attempts save-time (save_post) ability registration.
	 */
	protected function expect_save_time_ability_notices(): void {
		$this->setExpectedIncorrectUsage( 'WP_Abilities_Registry::unregister' );
		$this->setExpectedIncorrectUsage( 'wp_register_ability' );
	}

	/**
	 * Set the simulated cookie-auth state for REST requests.
	 *
	 * @param bool|null $state true (cookie auth), null (other auth scheme).
	 */
	protected function set_rest_cookie_auth( ?bool $state ): void {
		$GLOBALS['wp_rest_auth_cookie'] = $state;
	}

	/**
	 * Create a workflow post with optional surfaces and definition (defaults
	 * to a single baton-test/echo step) and track it for cleanup.
	 *
	 * @param string               $title      Post title.
	 * @param array<int, string>   $surfaces   External surface slugs to save.
	 * @param string               $status     Post status ('publish', 'draft', etc.).
	 * @param array<string, mixed> $definition Optional definition override.
	 * @return int Post ID.
	 */
	protected function create_workflow_fixture(
		string $title = 'Exposed workflow',
		array $surfaces = array(),
		string $status = 'publish',
		array $definition = array()
	): int {
		$post_id = self::factory()->post->create(
			array(
				'post_type'   => Baton_Workflow_CPT::POST_TYPE,
				'post_title'  => $title,
				'post_status' => $status,
			)
		);
		$this->created_post_ids[] = $post_id;

		if ( empty( $definition ) ) {
			$definition = array(
				'steps' => array(
					array(
						'ability' => 'baton-test/echo',
						'input'   => array( 'hello' => 'world' ),
					),
				),
			);
		}

		Baton_Workflow_CPT::save_definition( $post_id, $definition );

		if ( ! empty( $surfaces ) ) {
			Baton_Workflow_CPT::save_surfaces( $post_id, $surfaces );
		}

		return $post_id;
	}

	/**
	 * Delete all workflow posts tracked via $this->created_post_ids.
	 */
	protected function cleanup_created_workflows(): void {
		foreach ( $this->created_post_ids as $post_id ) {
			if ( get_post( $post_id ) ) {
				wp_delete_post( $post_id, true );
			}
		}
		$this->created_post_ids = array();
	}
}
