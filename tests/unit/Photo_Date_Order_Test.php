<?php
/**
 * The gallery's date order: folder year first, then the photo's date.
 *
 * @package avpvh-gallery
 */

use Avpvh\Frontend\Photo_Date_Order;
use Avpvh\Photo_Corrections_DB;

/**
 * Every source is filled in advance (folder parents and years, the Drive
 * date records, the EXIF table), so nothing is asked of Drive.
 */
final class Photo_Date_Order_Test extends WP_UnitTestCase {

	/**
	 * Creates the plugin tables and fills the caches sort() reads.
	 *
	 * @return void
	 */
	public function set_up() {
		parent::set_up();

		Photo_Corrections_DB::create_tables();

		set_transient(
			'avpvh_filter_parents',
			array(
				'photo-exif'     => 'folder-2010',
				'photo-named'    => 'folder-2005',
				'photo-taken'    => 'folder-2010',
				'photo-undated'  => 'folder-2010',
				'photo-yearless' => 'folder-yearless',
			),
			DAY_IN_SECONDS
		);
		set_transient(
			'avpvh_folder_years',
			array(
				'folder-2005'     => 2005,
				'folder-2010'     => 2010,
				'folder-yearless' => 0,
			),
			DAY_IN_SECONDS
		);
		set_transient(
			'avpvh_photo_date_records',
			array(
				'photo-named'    => array( 'name' => 'IMG-20050101-WA0001.jpg' ),
				'photo-taken'    => array( 'imageMediaMetadata' => array( 'time' => '2010:01:02 03:04:05' ) ),
				'photo-undated'  => array(),
				'photo-yearless' => array( 'createdTime' => '2001-01-01T00:00:00.000Z' ),
			),
			DAY_IN_SECONDS
		);

		global $wpdb;
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- test fixture in the plugin table.
		$wpdb->insert(
			$wpdb->prefix . 'agallery_photo_exif_dates',
			array(
				'image_id'          => 'photo-exif',
				'original_datetime' => '2010-05-01 10:00:00',
			)
		);
	}

	/**
	 * Fewer than two photos come back as they are.
	 *
	 * @return void
	 */
	public function test_nothing_to_sort() {
		$this->assertSame( array(), Photo_Date_Order::sort( array() ) );
		$this->assertSame( array( 'photo-exif' ), Photo_Date_Order::sort( array( 3 => 'photo-exif' ) ) );
	}

	/**
	 * By folder year, then by date (EXIF, Drive's capture time, the date in
	 * the name, the upload date); undated photos last in their year, and
	 * folders without a year at the end.
	 *
	 * @return void
	 */
	public function test_sort() {
		$this->assertSame(
			array( 'photo-named', 'photo-taken', 'photo-exif', 'photo-undated', 'photo-yearless' ),
			Photo_Date_Order::sort(
				array( 'photo-yearless', 'photo-undated', 'photo-exif', 'photo-taken', 'photo-named' )
			)
		);
	}

	/**
	 * One folder's Drive records: by date, then by name, undated last.
	 *
	 * @return void
	 */
	public function test_sort_records() {
		$records = array(
			array(
				'id'   => 'record-b',
				'name' => 'b.jpg',
			),
			array(
				'id'                 => 'record-later',
				'imageMediaMetadata' => array( 'time' => '2020:06:01 12:00:00' ),
				'name'               => 'z.jpg',
			),
			array(
				'id'   => 'record-a',
				'name' => 'a.jpg',
			),
			array(
				'id'                 => 'record-earlier',
				'imageMediaMetadata' => array( 'time' => '2020:01:01 12:00:00' ),
				'name'               => 'y.jpg',
			),
		);

		$this->assertSame(
			array( 'record-earlier', 'record-later', 'record-a', 'record-b' ),
			array_column( Photo_Date_Order::sort_records( $records ), 'id' )
		);
	}
}
