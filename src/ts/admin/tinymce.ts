import $ from 'jquery';
import tinymce from 'tinymce';

import { isError } from '../isError';
import { printError } from '../printError';

let path: Array<string> = [];

function tinymceSubmit(): void {
	if ($('#avpvh-tinymce-insert').attr('disabled') !== undefined) {
		return;
	}
	tinymce.activeEditor?.insertContent(
		'[avpvh path="' + path.join('/') + '"]'
	);
	tb_remove();
}

function tinymceHtml(): void {
	const html =
		'<div id="avpvh-tinymce-overflow">' +
		'<table id="avpvh-tinymce-table" class="widefat">' +
		'<thead>' +
		'<tr>' +
		'<th class="avpvh-tinymce-path">' +
		avpvhTinymceLocalize.root_name +
		'</th>' +
		'</tr>' +
		'</thead>' +
		'<tbody id="avpvh-tinymce-list">' +
		'</tbody>' +
		'<tfoot>' +
		'<tr>' +
		'<td class="avpvh-tinymce-path">' +
		avpvhTinymceLocalize.root_name +
		'</td>' +
		'</tr>' +
		'</tfoot>' +
		'</table>' +
		'</div>' +
		'<div class="avpvh-tinymce-footer">' +
		'<a id="avpvh-tinymce-insert" class="button button-primary">' +
		avpvhTinymceLocalize.insert_button +
		'</a>' +
		'</div>';
	$('#avpvh-tinymce-modal').html(html);
	$('#avpvh-tinymce-insert').on('click', () => {
		tinymceSubmit();
	});
}

function pathClick(this: HTMLElement): void {
	path = path.slice(0, path.indexOf($(this).data('name') as string) + 1);
	// eslint-disable-next-line @typescript-eslint/no-use-before-define -- Cyclical dependency
	ajaxQuery();
}

function tableClick(this: HTMLElement): void {
	const newDir = $(this).text();
	if ('..' === newDir) {
		path.pop();
	} else {
		path.push(newDir);
	}
	// eslint-disable-next-line @typescript-eslint/no-use-before-define -- Cyclical dependency
	ajaxQuery();
}

function success(data: Array<string>): void {
	const $list = $('#avpvh-tinymce-list').empty();
	$('#avpvh-tinymce-insert').removeAttr('disabled');
	if (0 < path.length) {
		$list.append(
			$('<tr>').append(
				$('<td class="row-title">').append($('<label>').text('..'))
			)
		);
	}
	for (let i = 0; i < data.length; i++) {
		const isAlternate =
			(0 === path.length && 1 === i % 2) ||
			(0 < path.length && 0 === i % 2);
		$list.append(
			$('<tr>', { class: isAlternate ? 'alternate' : '' }).append(
				$('<td class="row-title">').append(
					$('<label>').text(data[i] ?? '')
				)
			)
		);
	}

	const $path = $('.avpvh-tinymce-path').empty();
	$path.append($('<a>').text(avpvhTinymceLocalize.root_name));
	for (const segment of path) {
		$path.append(
			document.createTextNode(' > '),
			$('<a>').attr('data-name', segment).text(segment)
		);
	}
	$('.avpvh-tinymce-path a').on('click', pathClick);
	$('#avpvh-tinymce-list label').on('click', tableClick);
}

function ajaxQuery(): void {
	$('#avpvh-tinymce-list').html('');
	$('#avpvh-tinymce-insert').attr('disabled', 'disabled');
	void $.get(
		avpvhTinymceLocalize.ajax_url,
		{
			_ajax_nonce: avpvhTinymceLocalize.nonce,
			action: 'list_gallery_dir',
			path,
		},
		(data: ListGalleryDirResponse) => {
			if (isError(data)) {
				$('#TB_ajaxContent').html(
					printError(data, avpvhTinymceLocalize)
				);
			} else {
				success(data.directories);
			}
		}
	);
}

function tinymceOnclick(): void {
	tinymceHtml();
	tb_show(
		avpvhTinymceLocalize.dialog_title,
		'#TB_inline?inlineId=avpvh-tinymce-modal'
	);
	path = [];
	ajaxQuery();
}

function init(): void {
	const html = '<div id="avpvh-tinymce-modal"></div>';

	$('#avpvh-tinymce-button').on('click', tinymceOnclick);
	$('body').append(html);
}
init();
