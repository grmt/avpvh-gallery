declare const avpvhShortcodeLocalize: {
	ajax_url: string;
	error_header: string;
	error_trace_header: string;
	server_error: string;
	grid_height: string;
	grid_spacing: string;
	page_autoload: string;
	preview_speed: string;
	page_size: string;
	preview_arrows: string;
	preview_closebutton: string;
	preview_quitOnEnd: string;
	preview_activity: string;
	preview_captions: string;
	breadcrumbs_top: string;
	load_more: string;
	empty_gallery: string;
	navigation_icon_url: string;
	branded_assets: string;
	tag_nonce: string;
	rest_nonce: string;
	transform_nonce: string;
	image_transforms: Record<string, { r: number; h: boolean; v: boolean }>;
	is_admin: string;
	exif_inspector_url: string;
	exif_orientation_url: string;
	can_exclude_photos: string;
	can_filter_voters: string;
	can_remove_tags: string;
	can_caption: string;
	google: string;
	google_known: string;
	can_share: string;
	saved_filter: {
		conditions: Array<{
			kind:
				| 'liked_by'
				| 'marked'
				| 'marked_by'
				| 'person'
				| 'place'
				| 'tag';
			value: string;
			op: 'and' | 'not' | 'or';
			label: string;
		}>;
		folders?: Array<{ id: string; name: string; path: string }>;
		here: boolean;
		sort?: 'date' | 'date_desc' | 'name';
	} | null;
	saved_filters: Array<{
		id: string;
		name: string;
		conditions: Array<{
			kind:
				| 'liked_by'
				| 'marked'
				| 'marked_by'
				| 'person'
				| 'place'
				| 'tag';
			value: string;
			op: 'and' | 'not' | 'or';
			label: string;
		}>;
		folders: Array<{
			id: string;
			name: string;
			path: string;
			exclude?: boolean;
		}>;
		sort: 'date' | 'date_desc' | 'name';
		users?: Array<number>;
		groups?: Array<string>;
		owner?: string;
	}>;
	shared_filters: Array<{
		id: string;
		name: string;
		conditions: Array<{
			kind:
				| 'liked_by'
				| 'marked'
				| 'marked_by'
				| 'person'
				| 'place'
				| 'tag';
			value: string;
			op: 'and' | 'not' | 'or';
			label: string;
		}>;
		folders: Array<{
			id: string;
			name: string;
			path: string;
			exclude?: boolean;
		}>;
		sort: 'date' | 'date_desc' | 'name';
		users?: Array<number>;
		groups?: Array<string>;
		owner?: string;
	}>;
	exclusion_url: string;
	exif_date_url: string;
	subject_tags: Record<
		string,
		{
			key: string;
			label: string;
			path: Array<string>;
			single: boolean;
			tags: Record<string, string>;
		}
	>;
	subject_tags_url: string;
	photo_place_url: string;
	reactions: Record<string, Record<string, string>>;
};
