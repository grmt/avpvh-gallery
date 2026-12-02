<?php
/**
 * The EXIF Inspector's REST endpoint for a folder's date correction.
 *
 * @package avpvh-gallery
 */

use Avpvh\Admin\Exif_Inspector\Folder_Date_Correction_REST;
use Avpvh\Frontend\Folder_Date_Correction;
use Avpvh\Photo_Corrections_DB;

/** Tests reading, saving and validating, without Drive. */
final class Folder_Date_Correction_REST_Test extends WP_UnitTestCase {

	private const FOLDER_ID = 'fixture-folder-date-correction-rest';

	/**
	 * Creates the plugin tables.
	 *
	 * @return void
	 */
	public function set_up() {
		parent::set_up();

		Photo_Corrections_DB::create_tables();
	}

	/**
	 * The routes are added on rest_api_init.
	 *
	 * @return void
	 */
	public function test_registers_routes() {
		Folder_Date_Correction_REST::init();

		$this->assertSame(
			10,
			has_action( 'rest_api_init', array( Folder_Date_Correction_REST::class, 'register_routes' ) )
		);

		do_action( 'rest_api_init' );
	}

	/**
	 * Without a folder ID both methods answer 400.
	 *
	 * @return void
	 */
	public function test_folder_id_required() {
		$read  = Folder_Date_Correction_REST::get_folder_date_correction( self::get( '' ) );
		$saved = Folder_Date_Correction_REST::save_folder_date_correction( self::post( array() ) );

		$this->assert_error( 'invalid_folder', $read );
		$this->assert_error( 'invalid_folder', $saved );
	}

	/**
	 * Only no mode, "ignore" or "shift" is accepted.
	 *
	 * @return void
	 */
	public function test_invalid_mode() {
		$response = Folder_Date_Correction_REST::save_folder_date_correction(
			self::post(
				array(
					'folder_id' => self::FOLDER_ID,
					'mode'      => 'later',
				)
			)
		);

		$this->assert_error( 'invalid_mode', $response );
	}

	/**
	 * A folder without a correction reads as no mode and no offset.
	 *
	 * @return void
	 */
	public function test_get_without_correction() {
		$this->assertSame(
			array(
				'mode'           => '',
				'offset_seconds' => 0,
			),
			$this->data( Folder_Date_Correction_REST::get_folder_date_correction( self::get( self::FOLDER_ID ) ) )
		);
	}

	/**
	 * A shift is saved and read back; the offset is capped at 50 years.
	 *
	 * @return void
	 */
	public function test_save_shift_and_read_back() {
		$saved = Folder_Date_Correction_REST::save_folder_date_correction(
			self::post(
				array(
					'folder_id'      => self::FOLDER_ID,
					'mode'           => 'shift',
					'offset_seconds' => 100 * YEAR_IN_SECONDS,
				)
			)
		);

		$expected = array(
			'mode'           => 'shift',
			'offset_seconds' => 50 * YEAR_IN_SECONDS,
		);

		$this->assertSame( $expected, $this->data( $saved ) );
		$this->assertSame(
			$expected,
			$this->data( Folder_Date_Correction_REST::get_folder_date_correction( self::get( self::FOLDER_ID ) ) )
		);
	}

	/**
	 * A shift of nothing is no correction; "ignore" has no offset.
	 *
	 * @return void
	 */
	public function test_zero_shift_and_ignore() {
		$none = Folder_Date_Correction_REST::save_folder_date_correction(
			self::post(
				array(
					'folder_id' => self::FOLDER_ID,
					'mode'      => 'shift',
				)
			)
		);
		$this->assertSame( '', $this->data( $none )['mode'] );
		$this->assertNull( Folder_Date_Correction::for_folder( self::FOLDER_ID ) );

		$ignore = Folder_Date_Correction_REST::save_folder_date_correction(
			self::post(
				array(
					'folder_id'      => self::FOLDER_ID,
					'mode'           => 'ignore',
					'offset_seconds' => 3600,
				)
			)
		);
		$this->assertSame(
			array(
				'mode'           => 'ignore',
				'offset_seconds' => 0,
			),
			$this->data( $ignore )
		);
	}

	/**
	 * Fails unless the response is the given error, with status 400.
	 *
	 * @param string $code     Expected error code.
	 * @param mixed  $response What the method returned.
	 *
	 * @return void
	 */
	private function assert_error( $code, $response ) {
		$this->assertInstanceOf( WP_Error::class, $response );

		if ( ! $response instanceof WP_Error ) {
			return;
		}

		$this->assertSame( $code, $response->get_error_code() );
		$this->assertSame( array( 'status' => 400 ), $response->get_error_data() );
	}

	/**
	 * A successful response's data.
	 *
	 * @param mixed $response What the method returned.
	 *
	 * @return array<string, mixed>
	 */
	private function data( $response ) {
		$this->assertInstanceOf( WP_REST_Response::class, $response );

		$data = $response instanceof WP_REST_Response ? $response->get_data() : null;

		return is_array( $data ) ? $data : array();
	}

	/**
	 * A GET request for a folder.
	 *
	 * @param string $folder_id Drive folder ID ('' for none).
	 *
	 * @return WP_REST_Request
	 */
	private static function get( $folder_id ) {
		$request = new WP_REST_Request( 'GET', '/avpvh-gallery/v1/exif-inspector/folder-date-correction' );
		$request->set_param( 'folder_id', $folder_id );

		return $request;
	}

	/**
	 * A POST request with a JSON body.
	 *
	 * @param array<string, mixed> $params Body.
	 *
	 * @return WP_REST_Request
	 */
	private static function post( array $params ) {
		$request = new WP_REST_Request( 'POST', '/avpvh-gallery/v1/exif-inspector/folder-date-correction' );
		$request->set_header( 'content-type', 'application/json' );
		$request->set_body( (string) wp_json_encode( $params ) );

		return $request;
	}
}
