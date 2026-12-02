#!/usr/bin/env bash

if [[ $# -lt 3 ]]; then
	echo "usage: $0 <db-name> <db-user> <db-pass> [db-host] [wp-version] [skip-database-creation]"
	exit 1
fi

DB_NAME=$1
DB_USER=$2
DB_PASS=$3
DB_HOST=${4-localhost}
WP_VERSION=${5-latest}
SKIP_DB_CREATE=${6-false}

TMPDIR=${TMPDIR-/tmp}
TMPDIR=$(echo $TMPDIR | sed -e "s/\/$//")
WP_TESTS_DIR=${WP_TESTS_DIR-$TMPDIR/wordpress-tests-lib}
WP_CORE_DIR=${WP_CORE_DIR-$TMPDIR/wordpress}

download() {
	local url="$1"
	local target="$2"
	if [[ -n $(which curl) ]]; then
		curl -s "$url" > "$target";
	elif [[ -n $(which wget) ]]; then
		wget -nv -O "$target" "$url"
	fi
}

if [[ $WP_VERSION =~ ^[0-9]+\.[0-9]+\-(beta|RC)[0-9]+$ ]]; then
	WP_BRANCH=${WP_VERSION%\-*}
	WP_TESTS_TAG="branches/$WP_BRANCH"

elif [[ $WP_VERSION =~ ^[0-9]+\.[0-9]+$ ]]; then
	WP_TESTS_TAG="branches/$WP_VERSION"
elif [[ $WP_VERSION =~ [0-9]+\.[0-9]+\.[0-9]+ ]]; then
	if [[ $WP_VERSION =~ [0-9]+\.[0-9]+\.[0] ]]; then
		# version x.x.0 means the first release of the major version, so strip off the .0 and download version x.x
		WP_TESTS_TAG="tags/${WP_VERSION%??}"
	else
		WP_TESTS_TAG="tags/$WP_VERSION"
	fi
elif [[ $WP_VERSION == 'nightly' || $WP_VERSION == 'trunk' ]]; then
	WP_TESTS_TAG="trunk"
else
	# https serves multiple offers (http only one); the first is the latest.
	download https://api.wordpress.org/core/version-check/1.7/ /tmp/wp-latest.json
	LATEST_VERSION=$(grep -o '"version":"[^"]*' /tmp/wp-latest.json | head -n 1 | sed 's/"version":"//')
	if [[ -z "$LATEST_VERSION" ]]; then
		echo "Latest WordPress version could not be found"
		exit 1
	fi
	WP_TESTS_TAG="tags/$LATEST_VERSION"
fi
set -ex

install_wp() {

	if [[ -d $WP_CORE_DIR ]]; then
		return;
	fi

	mkdir -p $WP_CORE_DIR

	if [[ $WP_VERSION == 'nightly' || $WP_VERSION == 'trunk' ]]; then
		mkdir -p $TMPDIR/wordpress-trunk
		rm -rf $TMPDIR/wordpress-trunk/*
		download https://wordpress.org/nightly-builds/wordpress-latest.zip $TMPDIR/wordpress-nightly.zip
		unzip -q $TMPDIR/wordpress-nightly.zip -d $TMPDIR/wordpress-trunk
		mv $TMPDIR/wordpress-trunk/wordpress/* $WP_CORE_DIR
	else
		if [[ $WP_VERSION == 'latest' ]]; then
			local archive_name='latest'
		elif [[ $WP_VERSION =~ [0-9]+\.[0-9]+ ]]; then
			# https serves multiple offers, whereas http serves single.
			download https://api.wordpress.org/core/version-check/1.7/ $TMPDIR/wp-latest.json
			if [[ $WP_VERSION =~ [0-9]+\.[0-9]+\.[0] ]]; then
				# version x.x.0 means the first release of the major version, so strip off the .0 and download version x.x
				LATEST_VERSION=${WP_VERSION%??}
			else
				# otherwise, scan the releases and get the most up to date minor version of the major release
				local version_escaped=$(echo $WP_VERSION | sed 's/\./\\\\./g')
				LATEST_VERSION=$(grep -o '"version":"'$version_escaped'[^"]*' $TMPDIR/wp-latest.json | sed 's/"version":"//' | head -1)
			fi
			if [[ -z "$LATEST_VERSION" ]]; then
				local archive_name="wordpress-$WP_VERSION"
			else
				local archive_name="wordpress-$LATEST_VERSION"
			fi
		else
			local archive_name="wordpress-$WP_VERSION"
		fi
		download https://wordpress.org/${archive_name}.tar.gz  $TMPDIR/wordpress.tar.gz
		tar --strip-components=1 -zxmf $TMPDIR/wordpress.tar.gz -C $WP_CORE_DIR
	fi

	download https://raw.github.com/markoheijnen/wp-mysqli/master/db.php $WP_CORE_DIR/wp-content/db.php
}

install_test_suite() {
	# portable in-place argument for both GNU sed and Mac OSX sed
	if [[ $(uname -s) == 'Darwin' ]]; then
		local ioption='-i.bak'
	else
		local ioption='-i'
	fi

	# The git ref in WordPress/wordpress-develop on GitHub: tags/7.1.4 -> 7.1.4,
	# branches/7.1 -> 7.1, trunk -> trunk. No SVN needed.
	local ref=${WP_TESTS_TAG#tags/}
	ref=${ref#branches/}

	# set up testing suite if it doesn't yet exist: only tests/phpunit/includes
	# and data, from a shallow sparse clone.
	if [[ ! -d $WP_TESTS_DIR ]]; then
		local develop="$TMPDIR/wordpress-develop"
		rm -rf "$develop"
		git -c advice.detachedHead=false clone -q --depth 1 --branch "$ref" --filter=blob:none --sparse \
			https://github.com/WordPress/wordpress-develop.git "$develop"
		git -C "$develop" sparse-checkout set tests/phpunit/includes tests/phpunit/data
		mkdir -p $WP_TESTS_DIR
		rm -rf $WP_TESTS_DIR/{includes,data}
		cp -r "$develop/tests/phpunit/includes" "$develop/tests/phpunit/data" $WP_TESTS_DIR/
	fi

	if [[ ! -f wp-tests-config.php ]]; then
		download "https://raw.githubusercontent.com/WordPress/wordpress-develop/${ref}/wp-tests-config-sample.php" "$WP_TESTS_DIR"/wp-tests-config.php
		# remove all forward slashes in the end
		WP_CORE_DIR=$(echo $WP_CORE_DIR | sed "s:/\+$::")
		sed $ioption "s:dirname( __FILE__ ) . '/src/':'$WP_CORE_DIR/':" "$WP_TESTS_DIR"/wp-tests-config.php
		sed $ioption "s:__DIR__ . '/src/':'$WP_CORE_DIR/':" "$WP_TESTS_DIR"/wp-tests-config.php
		sed $ioption "s/youremptytestdbnamehere/$DB_NAME/" "$WP_TESTS_DIR"/wp-tests-config.php
		sed $ioption "s/yourusernamehere/$DB_USER/" "$WP_TESTS_DIR"/wp-tests-config.php
		sed $ioption "s/yourpasswordhere/$DB_PASS/" "$WP_TESTS_DIR"/wp-tests-config.php
		sed $ioption "s|localhost|${DB_HOST}|" "$WP_TESTS_DIR"/wp-tests-config.php
	fi

}

recreate_db() {
	local answer="$1"
	shopt -s nocasematch
	if [[ $answer =~ ^(y|yes)$ ]]
	then
		mysqladmin drop $DB_NAME -f --user="$DB_USER" --password="$DB_PASS"$extra
		create_db
		echo "Recreated the database ($DB_NAME)."
	else
		echo "Leaving the existing database ($DB_NAME) in place."
	fi
	shopt -u nocasematch
}

create_db() {
	mysqladmin create $DB_NAME --user="$DB_USER" --password="$DB_PASS"$extra
}

install_db() {

	if [[ ${SKIP_DB_CREATE} = "true" ]]; then
		return 0
	fi

	# parse DB_HOST for port or socket references
	local parts=(${DB_HOST//\:/ })
	local db_hostname=${parts[0]};
	local db_sock_or_port=${parts[1]};
	local extra=""

	if [[ -n $db_hostname ]]; then
		if [[ $db_sock_or_port =~ ^[0-9]+$ ]]; then
			extra=" --host=$db_hostname --port=$db_sock_or_port --protocol=tcp"
		elif [[ -n $db_sock_or_port ]]; then
			extra=" --socket=$db_sock_or_port"
		else
			extra=" --host=$db_hostname --protocol=tcp"
		fi
	fi

	# create database
	if [[ -n $(mysql --user="$DB_USER" --password="$DB_PASS"$extra --execute='show databases;' | grep ^$DB_NAME$) ]]
	then
		echo "Reinstalling will delete the existing test database ($DB_NAME)"
		read -p 'Are you sure you want to proceed? [y/N]: ' DELETE_EXISTING_DB
		recreate_db $DELETE_EXISTING_DB
	else
		create_db
	fi
}

install_wp
install_test_suite
install_db
