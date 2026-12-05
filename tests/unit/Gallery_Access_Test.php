<?php
/**
 * Who may use the gallery, and what a refused AJAX call gets.
 *
 * @package avpvh-gallery
 */

use Avpvh\Frontend\Gallery_Access;

/**
 * Without avpvh-members' AVPVH_Archive_Access (as in these tests) every
 * logged-in user is let in; administrators always.
 */
final class Gallery_Access_Test extends WP_Ajax_UnitTestCase {

	/**
	 * Back to nobody logged in.
	 *
	 * @return void
	 */
	public function tear_down() {
		unset( $_REQUEST['action'] );
		wp_set_current_user( 0 );

		parent::tear_down();
	}

	/**
	 * Administrators and logged-in users pass; visitors don't.
	 *
	 * @return void
	 */
	public function test_check() {
		wp_set_current_user( 0 );
		$this->assertSame( false, Gallery_Access::check() );

		wp_set_current_user( self::subscriber() );
		$this->assertSame( true, Gallery_Access::check() );

		wp_set_current_user( 1 );
		$this->assertSame( true, Gallery_Access::check() );
	}

	/**
	 * A visitor is asked to log in (401); a logged-in user is told it's for
	 * members (403).
	 *
	 * @return void
	 */
	public function test_refusal_status_and_message() {
		wp_set_current_user( 0 );
		$this->assertSame( 401, Gallery_Access::refusal_status() );
		$this->assertStringContainsString( 'Log in', Gallery_Access::refusal_message() );

		wp_set_current_user( self::subscriber() );
		$this->assertSame( 403, Gallery_Access::refusal_status() );
		$this->assertStringContainsString( 'leden', Gallery_Access::refusal_message() );
	}

	/**
	 * A gallery AJAX action from a visitor is refused before its handler
	 * runs, with the log-in message.
	 *
	 * @return void
	 */
	public function test_gate_refuses_visitor() {
		wp_set_current_user( 0 );
		$_REQUEST['action'] = 'gallery_marks';

		$this->assertSame( true, $this->gate_ended() );

		$this->assertJsonStringEqualsJsonString(
			(string) wp_json_encode( array( 'error' => Gallery_Access::refusal_message() ) ),
			$this->_last_response
		);
	}

	/**
	 * Logged-in users, and actions that aren't the gallery's, pass the gate.
	 *
	 * @return void
	 */
	public function test_gate_lets_through() {
		wp_set_current_user( self::subscriber() );
		$_REQUEST['action'] = 'gallery_marks';
		$this->assertSame( false, $this->gate_ended() );

		wp_set_current_user( 0 );
		$_REQUEST['action'] = 'heartbeat';
		$this->assertSame( false, $this->gate_ended() );

		unset( $_REQUEST['action'] );
		$this->assertSame( false, $this->gate_ended() );
	}

	/**
	 * Runs the gate; whether it ended the request (wp_send_json). The AJAX
	 * die handler moves what was output into $this->_last_response.
	 *
	 * @return bool
	 */
	private function gate_ended() {
		$this->_last_response = '';
		$level                = ob_get_level();
		$ended                = false;
		ob_start();

		try {
			Gallery_Access::gate_ajax();
		} catch ( WPAjaxDieContinueException | WPAjaxDieStopException ) {
			$ended = true;
		}

		while ( ob_get_level() > $level ) {
			ob_end_clean();
		}

		return $ended;
	}

	/**
	 * A new subscriber's user ID.
	 *
	 * @return int
	 */
	private static function subscriber() {
		$user_id = wp_insert_user(
			array(
				'role'       => 'subscriber',
				'user_login' => 'gallery-access-' . wp_generate_password( 8, false ),
				'user_pass'  => wp_generate_password(),
			)
		);
		self::assertSame( true, is_int( $user_id ) );

		return is_int( $user_id ) ? $user_id : 0;
	}
}
