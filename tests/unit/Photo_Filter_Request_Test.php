<?php
/**
 * Invalid, negative-only and unauthorized filters must not select all photos.
 *
 * @package avpvh-gallery
 */

use Avpvh\Frontend\Photo_Filter;

/** Exercises the public request handler with the WordPress AJAX die handler. */
final class Photo_Filter_Request_Test extends WP_Ajax_UnitTestCase {

	/**
	 * A gallery context that never needs a Drive request.
	 *
	 * @return void
	 */
	public function set_up() {
		parent::set_up();

		wp_set_current_user( 1 );
		$_GET['hash'] = 'fixture-filter-request';
		set_transient(
			'avpvh_hash_fixture-filter-request',
			array(
				'overriden' => array(),
				'root'      => 'fixture-root',
			),
			DAY_IN_SECONDS
		);
	}

	/**
	 * Restore the query and login for subsequent request tests.
	 *
	 * @return void
	 */
	public function tear_down() {
		unset( $_GET['hash'], $_GET['conditions'] );
		wp_set_current_user( 0 );

		parent::tear_down();
	}

	/**
	 * Empty and negative-only requests return no photos, with no further lookups.
	 *
	 * @return void
	 */
	public function test_filters_without_positive_conditions_return_no_photos() {
		foreach ( array( '[]', 'invalid', '[{"kind":"marked_by","value":"1","op":"not"}]' ) as $json ) {
			$this->assert_empty_response( $json );
		}
	}

	/**
	 * Submitting a restricted voter filter cannot bypass permission checks.
	 *
	 * @return void
	 */
	public function test_unauthorized_voter_condition_returns_no_photos() {
		wp_set_current_user( 1 )->set_role( 'subscriber' );
		$this->assert_empty_response( '[{"kind":"marked_by","value":"1","op":"and"}]' );
	}

	/**
	 * Runs the request body and checks its JSON result, including pagination.
	 *
	 * @param string $json Requested conditions.
	 * @return void
	 */
	private function assert_empty_response( $json ) {
		$_GET['conditions']   = $json;
		$this->_last_response = '';
		$level                = ob_get_level();
		$ended                = false;
		ob_start();

		try {
			Photo_Filter::filter_body();
		} catch ( WPAjaxDieContinueException | WPAjaxDieStopException ) {
			$ended = true;
		}

		while ( ob_get_level() > $level ) {
			ob_end_clean();
		}

		$this->assertTrue( $ended );
		$this->assertSame(
			array(
				'images' => array(),
				'more'   => false,
				'total'  => 0,
			),
			json_decode( $this->_last_response, true )
		);
	}
}
