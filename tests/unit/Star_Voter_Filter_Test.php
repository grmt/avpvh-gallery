<?php
/**
 * Voter filters select positive star votes and enforce curator permissions.
 *
 * @package avpvh-gallery
 */

use Avpvh\Frontend\Filter_Memory;
use Avpvh\Frontend\Options_Proxy;
use Avpvh\Frontend\Photo_Filter;
use Avpvh\Frontend\Photo_Filter_Options;
use Avpvh\Frontend\Shortcode;
use Avpvh\Photo_Corrections_DB;
use Avpvh\Photo_Tags_DB;

/** Exercises actual filter SQL and options against synthetic star votes. */
final class Star_Voter_Filter_Test extends WP_UnitTestCase {

	/**
	 * Creates two voters, shared and distinct photos, and votes to ignore.
	 *
	 * @return void
	 */
	public function set_up() {
		parent::set_up();

		Photo_Tags_DB::create_tables();
		Photo_Corrections_DB::create_tables();
		wp_set_current_user( 1 );
		wp_update_user(
			array(
				'display_name' => 'Fictieve Stergever',
				'ID'           => 1,
			)
		);
		global $wpdb;
		$parents = array();
		$dates   = array();

		foreach (
			array(
				array( 'star-shared', 1, 2, 'votes' ),
				array( 'star-only-first', 1, 1, 'votes' ),
				array( 'star-shared', 200, 1, 'votes' ),
				array( 'star-only-second', 200, 3, 'votes' ),
				array( 'star-zero', 1, 0, 'votes' ),
				array( 'star-old-circle', 1, 3, 'legacy' ),
			) as list( $image_id, $owner, $level, $circle )
		) {
			$parents[ $image_id ] = '';
			$dates[ $image_id ]   = array();
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- synthetic star fixtures.
			$wpdb->insert(
				$wpdb->prefix . 'agallery_photo_marks',
				array(
					'circle'     => $circle,
					'image_id'   => $image_id,
					'level'      => $level,
					'owner'      => $owner,
					'updated_by' => $owner,
				)
			);
		}

		set_transient( 'avpvh_filter_parents', $parents, DAY_IN_SECONDS );
		set_transient( 'avpvh_photo_date_records', $dates, DAY_IN_SECONDS );
	}

	/**
	 * Each voter's photos are selected independently of the star total.
	 *
	 * @return void
	 */
	public function test_voter_filter_matches_positive_votes_only() {
		$conditions = Photo_Filter::valid_conditions( '[{"kind":"marked_by","value":"1"}]' );
		$this->assertSame( 1, $conditions[0]['value'] );
		$this->assertSame(
			array( 'star-only-first', 'star-shared' ),
			self::matching( '[{"kind":"marked_by","value":"1"}]' )
		);
	}

	/**
	 * Voters work with AND, OR, NOT and the existing minimum-star filter.
	 *
	 * @return void
	 */
	public function test_voter_filters_combine_with_other_conditions() {
		foreach (
			array(
				array( 'and', array( 'star-shared' ) ),
				array( 'not', array( 'star-only-first' ) ),
				array( 'or', array( 'star-shared', 'star-only-first', 'star-only-second' ) ),
			) as list( $operator, $expected )
		) {
			$first = 'or' === $operator ? 'or' : 'and';
			$json  = '[{"kind":"marked_by","value":"1","op":"' . $first . '"},'
				. '{"kind":"marked_by","value":"200","op":"' . $operator . '"}]';
			sort( $expected );
			$this->assertSame( $expected, self::matching( $json ) );
		}

		$this->assertSame(
			array( 'star-shared' ),
			Photo_Filter::all_matching_ids(
				Photo_Filter::valid_conditions( '[{"kind":"marked_by","value":"1"},{"kind":"marked","value":"3"}]' ),
				''
			)
		);
	}

	/**
	 * Options count photos per voter, ignoring zero stars and old circles.
	 *
	 * @return void
	 */
	public function test_voter_options_count_photos() {
		$voters = Photo_Filter_Options::all()['marked_by'];
		$this->assertSame( array( '1', '200' ), array_column( $voters, 'value' ) );
		$this->assertSame( array( 2, 2 ), array_column( $voters, 'count' ) );
		$this->assertSame( 'Fictieve Stergever', $voters[0]['label'] );
	}

	/**
	 * Unauthorized requests and remembered filters cannot select a voter.
	 *
	 * @return void
	 */
	public function test_subscribers_and_visitors_cannot_filter_by_voter() {
		wp_set_current_user( 1 )->set_role( 'subscriber' );

		foreach ( array( 1, 0 ) as $user_id ) {
			wp_set_current_user( $user_id );
			$this->assertSame( array(), Photo_Filter_Options::all()['marked_by'] );
			$this->assertSame( array(), Photo_Filter::valid_conditions( '[{"kind":"marked_by","value":"1"}]' ) );
			$this->assertNull(
				Filter_Memory::sanitize_state(
					array(
						'conditions' => array(
							array(
								'kind'  => 'marked_by',
								'value' => '1',
							),
						),
					)
				)
			);
		}
	}

	/**
	 * A voter must have a positive numeric user ID.
	 *
	 * @return void
	 */
	public function test_invalid_voter_ids_are_rejected() {
		foreach ( array( '0', '-1', 'someone', '1 OR 1=1' ) as $value ) {
			$this->assertNull(
				Photo_Filter::valid_condition(
					array(
						'kind'  => 'marked_by',
						'value' => $value,
					)
				)
			);
		}
	}

	/**
	 * The browser gets the voter picker only while the user is authorized.
	 *
	 * @return void
	 */
	public function test_frontend_voter_permission_tracks_current_user() {
		$method = new ReflectionMethod( Shortcode::class, 'build_localize_data' );
		$config = $method->invoke( null, new Options_Proxy(), false, 'navigation.svg' );
		$this->assertSame( 'true', $config['can_filter_voters'] );

		wp_set_current_user( 1 )->set_role( 'subscriber' );

		foreach ( array( 1, 0 ) as $user_id ) {
			wp_set_current_user( $user_id );
			$config = $method->invoke( null, new Options_Proxy(), false, 'navigation.svg' );
			$this->assertSame( 'false', $config['can_filter_voters'] );
		}
	}

	/**
	 * Selects matching IDs in a stable order for comparing sets of photos.
	 *
	 * @param string $json Filter conditions.
	 * @return array<string>
	 */
	private static function matching( $json ) {
		$ids = Photo_Filter::all_matching_ids( Photo_Filter::valid_conditions( $json ), '' );
		sort( $ids );

		return $ids;
	}
}
