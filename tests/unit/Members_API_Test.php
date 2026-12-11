<?php
/**
 * The persons list for tagging includes visitors, but not if the members plugin is absent.
 *
 * @package avpvh-gallery
 */

use Avpvh\Frontend\Members_API;
use Avpvh\Tests\Members_Fixture;

require_once dirname( __DIR__ ) . '/fixtures/class-members-fixture.php';

/** Tests the tagging list against the members plugin's contract. */
final class Members_API_Test extends WP_UnitTestCase {

	/**
	 * Members, ex-members and visitors are all taggable, with their status.
	 *
	 * @runInSeparateProcess
	 * @preserveGlobalState disabled
	 *
	 * @return void
	 */
	public function test_visitors_are_taggable() {
		class_alias( Members_Fixture::class, 'AVPVH_DB' );
		update_option(
			'fixture_members',
			array(
				(object) array(
					'first_name' => 'Anna',
					'id'         => '1',
					'last_name'  => 'Actief',
					'status'     => 'active',
				),
				(object) array(
					'first_name' => 'Evert',
					'id'         => 2,
					'last_name'  => 'Exlid',
					'status'     => 'inactive',
				),
				(object) array(
					'first_name' => 'Bram',
					'id'         => 3,
					'last_name'  => 'Bezoeker',
					'status'     => 'visitor',
				),
			)
		);

		$data = ( new Members_API() )->get_members_for_tagging()->get_data();

		$this->assertSame(
			array(
				array(
					'id'     => 1,
					'name'   => 'Anna Actief',
					'status' => 'active',
				),
				array(
					'id'     => 2,
					'name'   => 'Evert Exlid',
					'status' => 'inactive',
				),
				array(
					'id'     => 3,
					'name'   => 'Bram Bezoeker',
					'status' => 'visitor',
				),
			),
			$data['data']
		);
	}

	/**
	 * Without the members plugin the list is empty.
	 *
	 * @return void
	 */
	public function test_without_members_plugin_the_list_is_empty() {
		$data = ( new Members_API() )->get_members_for_tagging()->get_data();

		$this->assertSame( array(), $data['data'] );
	}
}
