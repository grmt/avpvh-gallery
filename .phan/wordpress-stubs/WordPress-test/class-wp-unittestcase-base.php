<?php
/**
 * @package wordpress-stubs
 */

declare(strict_types = 1);

use PHPUnit\Framework\TestCase;

class WP_UnitTestCase_Base extends TestCase {

	/**
	 * @return void
	 */
	public function set_up() {}

	/**
	 * @return void
	 */
	public function tear_down() {}
}

class WPDieException extends Exception {}
