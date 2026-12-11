/* eslint-disable @typescript-eslint/member-ordering -- Disabled because PhotoSwipe v5 integration requires specific method declarations and helper methods */
import $ from 'jquery';
import PhotoSwipe from 'photoswipe';
import PhotoSwipeLightbox from 'photoswipe/lightbox';

import { fetchExclusion, saveExclusion } from '../../exclusion';
import { isError } from '../../isError';
import {
	renderCorrectionOrientationChain,
	renderExifOrientationChain,
} from '../../orientationVisualization';
import {
	fetchPhotoPlace,
	type PhotoPlaceState,
	savePhotoPlace,
} from '../../photo-places';
import { printError } from '../../printError';
import {
	fetchSubjectTags,
	type SubjectTagState,
	toggleSubjectTag,
} from '../../subject-tags';
import { searchPeople } from '../photo-tagger/nameSearch';
import {
	type CommentData,
	PhotoTagger,
	type ReactionData,
	type TagContext,
} from '../photo-tagger/PhotoTagger';
import { registerDigCaption } from './DigCaption';
import {
	buildFilterBar,
	conditionsParam,
	type FilterCondition,
	type FilterFolder,
	type FilterRecipients,
	folderIds,
	isActiveFilter,
	rememberFilter,
	type SavedFilter,
	type SortOrder,
} from './PhotoFilter';
import { enableMarking, showMarks } from './PhotoMarks';
import { QueryParameter } from './QueryParameter';
import { ShortcodeRegistry } from './ShortcodeRegistry';
import { addSubjectTagSearch } from './SubjectTagSearch';

function escapeHtml(unsafe: string): string {
	return unsafe
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#039;');
}

interface FolderNode {
	path: string;
	pathNames: string;
	total: number; // imagecount + videocount from directory listing, or -1 if unknown
	items: Array<HTMLElement>;
	fullyLoaded: boolean;
	hasMore: boolean;
	lastPage: number;
	loadingMore: boolean;
	next: FolderNode | null;
	prev: FolderNode | null;
	nextSearched: boolean;
	loadingNext: boolean;
}

export class Shortcode {
	private static readonly cache = new Map<
		string,
		GalleryResponse | PageResponse
	>();
	private static readonly exifOrientationCache = new Map<
		string,
		Promise<number | null>
	>();
	private static readonly exifOriginalDateCache = new Map<
		string,
		Promise<string | null>
	>();
	private static nextFilterUid = 0;

	private readonly container: JQuery;
	private readonly hash: string;
	private readonly shortHash: string;

	private readonly pageQueryParameter: QueryParameter;
	private readonly pathQueryParameter: QueryParameter;

	private readonly lightbox: PhotoSwipeLightbox;
	private readonly photoTagger: PhotoTagger;
	// Toggles "like" on the current lightbox slide — set while the lightbox
	// UI is initialized, used by the right-click handler.
	private toggleLightboxLike: (() => void) | null = null;
	// While filtering (see PhotoFilter), the grid shows matching photos from
	// the whole gallery instead of a folder; null in the normal folder view.
	private filter: Array<FilterCondition> | null = null;
	// Conditions being put together that don't filter yet (only "Niet"
	// ones), shown in the bar over the normal folder view.
	private draftConditions: Array<FilterCondition> = [];
	// How many photos the current filter found (null while searching).
	private filterTotal: number | null = null;
	// Empty means the complete gallery; every chosen folder includes its
	// descendants, and separate branches can be combined.
	private filterFolders: Array<FilterFolder> = [];
	private savedFilters: Array<SavedFilter> =
		avpvhShortcodeLocalize.saved_filters;
	// Order chosen by the viewer: by name, or by date (EXIF capture date,
	// then the date Drive has — see Photo_Date_Order) old to new or new to
	// old; remembered per browser. Filter results are always by date, in
	// the chosen direction.
	private sortOrder: SortOrder = Shortcode.storedSortOrder();
	// The filter as last remembered for the user (JSON), so it's only sent
	// when it changes.
	private rememberedFilter = JSON.stringify(
		avpvhShortcodeLocalize.saved_filter
	);
	private hasMore = false;
	// Pages loaded so far while looking for the photo in the URL.
	private hashSeekPages = 0;
	private static readonly HASH_SEEK_MAX_PAGES = 20;
	private path = '';
	private lastPage = 1;
	private getEpoch = 0;
	private loading = false;
	// Safety net for `loading`: imagesLoaded() only fires once every image in the
	// batch has settled (loaded or errored). If the tab was backgrounded long
	// enough for the browser to suspend one of those requests indefinitely, that
	// callback never runs and `loading` would otherwise stay stuck true forever,
	// silently wedging scroll-triggered pagination until a full page reload.
	private loadingFallbackTimer: ReturnType<typeof setTimeout> | null = null;
	private currentPathNames = '';
	private slideshowTimer: ReturnType<typeof setTimeout> | null = null;
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private pendingLightboxOpen: 'first' | 'last' | null = null;
	private folderNavigating = false;
	private lightboxTouchStartX = 0;
	private lightboxTouchStartIndex = 0;
	private slideshowPaused = false;
	// When the active slide is a video the fixed-interval slideshow is suspended;
	// the video's own 'ended' event (or a stall fallback) advances instead.
	private currentSlideIsVideo = false;
	private videoFallbackTimer: ReturnType<typeof setTimeout> | null = null;
	private activeVideoCleanup: (() => void) | null = null;
	// Set when a full-size image fails to load (Google rate-limit or an expired
	// URL). While set, the auto-slideshow stays paused so we don't keep firing
	// doomed requests; it clears again as soon as a full-size image loads.
	private rateLimited = false;

	// Room kept free at the bottom of the lightbox for the tag panel, which
	// on a narrow portrait screen sits below the photo instead of over it.
	private lightboxBottomInset = 0;
	// Automatically retries the current slide's image, at the same pace as
	// the slideshow itself (SLIDESHOW_DELAY_MS), while it's showing the
	// Drive-load-error notice — so a transient failure (rate-limit, ORB
	// block) clears itself and the slideshow resumes without the viewer
	// needing to click "Opnieuw proberen", and without lagging noticeably
	// behind the show's normal per-photo timing.
	private driveErrorRetryTimer: ReturnType<typeof setTimeout> | null = null;
	private screenWakeLock: WakeLockSentinel | null = null;
	private screenWakeLockRequest: Promise<void> | null = null;
	private isWideMode = false;
	private isPortraitMode = false;

	private slideNodes: Array<FolderNode> = [];
	private currentNode: FolderNode | null = null;
	private readonly knownTotals = new Map<string, number>();
	private readonly BOUNDARY_PRELOAD_THRESHOLD = 10;

	private readonly SLIDESHOW_DELAY_MS = 4000;
	// Steps closer together than this are "fast stepping": only thumbnails
	// (see setupFastStepping()).
	private static readonly FAST_STEP_MS = 400;
	// How long the viewer must stay on a photo before its full size loads
	// after fast stepping.
	private static readonly SETTLE_MS = 300;
	private readonly IDLE_HIDE_MS = 3000;
	private readonly LOADING_FALLBACK_MS = 20000;

	private readonly navigationIconUrl: string;

	private static storedSortOrder(): SortOrder {
		try {
			const stored = localStorage.getItem('avpvh_gallery_sort');
			return stored === 'date' || stored === 'date_desc'
				? stored
				: 'name';
		} catch {
			return 'name';
		}
	}

	public constructor(container: HTMLElement, hash: string) {
		this.container = $(container);
		this.hash = hash;
		this.shortHash = hash.substring(0, 8);
		this.navigationIconUrl = avpvhShortcodeLocalize.navigation_icon_url;
		try {
			this.isWideMode =
				localStorage.getItem('avpvh_gallery_wide') === '1';
			this.isPortraitMode =
				localStorage.getItem('avpvh_gallery_portrait') === '1';
		} catch {
			/* ignore */
		}
		this.updateModeButtonsUI();
		this.container.toggleClass(
			'avpvh-gallery-branded',
			avpvhShortcodeLocalize.branded_assets === 'true'
		);
		this.pageQueryParameter = new QueryParameter(this.shortHash, 'page');
		this.pathQueryParameter = new QueryParameter(this.shortHash, 'path');
		this.path = this.pathQueryParameter.get();
		this.lightbox = this.createLightbox();
		this.lightbox.init();
		this.photoTagger = new PhotoTagger();
		void this.photoTagger.init(container);
		this.setupMarking();
		this.start();
		this.setupFolderSwipe();
		this.setupFolderKeyboard();
		window.addEventListener('message', (event: MessageEvent<unknown>) => {
			if (event.origin !== window.location.origin) {
				return;
			}
			this.handleInspectorSlideshowCommand(event.data);
		});
		window.addEventListener('storage', (event: StorageEvent) => {
			if (
				event.key !== 'avpvh_slideshow_command' ||
				event.newValue === null
			) {
				return;
			}
			try {
				this.handleInspectorSlideshowCommand(
					JSON.parse(event.newValue)
				);
			} catch {
				// Ignore malformed or unrelated localStorage values.
			}
		});
		$(window).on('popstate', () => {
			this.init();
		});
		$(window).on('resize', () => {
			this.reflow();
		});
		if (
			typeof ResizeObserver !== 'undefined' &&
			container instanceof HTMLElement
		) {
			const resizeObserver = new ResizeObserver(() => {
				this.reflow();
			});
			resizeObserver.observe(container);
		}
	}

	private createLightbox(): PhotoSwipeLightbox {
		const lightbox = new PhotoSwipeLightbox({
			gallery: this.container[0],
			children: 'a.avpvh-grid-a[data-pswp-width]',
			pswpModule: PhotoSwipe,
			showHideAnimationType: 'fade',
			loop: false,
			showAnimationDuration: Number.parseInt(
				avpvhShortcodeLocalize.preview_speed,
				10
			),
			hideAnimationDuration: Number.parseInt(
				avpvhShortcodeLocalize.preview_speed,
				10
			),
			// Preload only one neighbour each way (default is [1, 2]). The images
			// come from Google Drive, which throttles bursts of full-size requests;
			// fewer simultaneous requests means fewer throttled/blocked responses
			// (in Firefox these surface as ORB "could not load" errors).
			preload: [1, 1],
			// Suppress PhotoSwipe's built-in "image cannot be loaded" text; we show
			// our own friendlier rate-limit notice instead (see loadError below).
			errorMsg: '',
			close: 'true' === avpvhShortcodeLocalize.preview_closebutton,
			arrowPrev: 'true' === avpvhShortcodeLocalize.preview_arrows,
			arrowNext: 'true' === avpvhShortcodeLocalize.preview_arrows,
			paddingFn: (): {
				top: number;
				bottom: number;
				left: number;
				right: number;
			} => ({
				top: 0,
				bottom: this.lightboxBottomInset,
				left: 0,
				right: 0,
			}),
		});

		// A full-size image can fail because Google Drive is rate-limiting us
		// (HTTP 403 after a few hundred fetches) or because its per-load URL token
		// has expired. Retrying the same URL can't fix either, so instead:
		//  • Fall back to the grid thumbnail, which was already downloaded for the
		//    folder view and is therefore served from the browser cache — no new
		//    Google request, no expiry/rate-limit. The viewer sees the photo at
		//    lower resolution instead of a broken frame (see contentErrorElement).
		//  • Pause the auto-slideshow so we stop firing doomed full-size requests;
		//    it resumes once a full-size image loads again.
		lightbox.on('loadError', (e) => {
			const content = e.content as unknown as {
				type?: string;
				index: number;
			};
			if ('image' !== content.type) {
				return;
			}
			this.rateLimited = true;
			if (this.slideshowTimer !== null) {
				clearTimeout(this.slideshowTimer);
				this.slideshowTimer = null;
			}
			if (e.slide === lightbox.pswp?.currSlide) {
				this.scheduleDriveErrorRetry(lightbox, content.index);
			}
		});
		lightbox.on('loadComplete', (e) => {
			// A real full-size image loaded — Google is serving us again.
			if (true !== e.isError) {
				this.rateLimited = false;
				if (this.driveErrorRetryTimer !== null) {
					clearTimeout(this.driveErrorRetryTimer);
					this.driveErrorRetryTimer = null;
				}
				Shortcode.syncSlideNaturalDimensions(e.slide);
				const pswp = this.lightbox.pswp;
				if (pswp !== undefined) {
					if (e.slide === pswp.currSlide) {
						this.startSlideshow(pswp);
					}
				}
			}
		});
		// Replace PhotoSwipe's error placeholder with the cached grid thumbnail
		// plus an explicit notice attributing the problem to Google Drive.
		lightbox.addFilter('contentErrorElement', (_errorMsgEl, content) => {
			const data = (
				content as unknown as { data?: { element?: HTMLElement } }
			).data;
			const anchor = data?.element;
			const thumb =
				anchor instanceof HTMLElement
					? anchor.querySelector('img')
					: null;
			const src =
				thumb instanceof HTMLImageElement
					? thumb.currentSrc || thumb.src
					: '';

			const wrapper = document.createElement('div');
			wrapper.style.cssText =
				'position:absolute;top:0;right:0;bottom:0;left:0;display:flex;align-items:center;justify-content:center;';

			if ('' !== src) {
				const img = document.createElement('img');
				img.className = 'avpvh-pswp-fallback';
				img.src = src;
				img.addEventListener('error', () => {
					img.style.display = 'none';
				});
				wrapper.appendChild(img);
			}

			const notice = document.createElement('div');
			notice.className = 'avpvh-pswp-drive-error';
			const title = document.createElement('div');
			title.className = 'avpvh-pswp-drive-error-title';
			title.textContent = 'Google Drive kon de afbeelding niet laden';
			const detail = document.createElement('div');
			detail.className = 'avpvh-pswp-drive-error-detail';
			detail.textContent =
				'Dit is meestal een tijdelijk probleem — we proberen het ' +
				'automatisch opnieuw.';
			const retryButton = document.createElement('button');
			retryButton.type = 'button';
			retryButton.className = 'avpvh-pswp-drive-error-retry';
			retryButton.textContent = 'Opnieuw proberen';
			retryButton.addEventListener('click', () => {
				lightbox.pswp?.refreshSlideContent(content.index);
			});
			notice.appendChild(title);
			notice.appendChild(detail);
			notice.appendChild(retryButton);
			wrapper.appendChild(notice);
			return wrapper;
		});

		lightbox.addFilter('itemData', (itemData) => {
			const el = itemData.element;
			if (
				el instanceof HTMLElement &&
				'video' === el.dataset['pswpType']
			) {
				const posterImg = el.querySelector('img');
				return {
					...itemData,
					type: 'video',
					videoSrc: el.dataset['avpvhVideoSrc'] ?? '',
					videoMime: el.dataset['avpvhVideoMime'] ?? '',
					// Grid thumbnail (already cached) doubles as the video poster so
					// the slide shows the picture before/while it loads.
					videoPoster:
						posterImg instanceof HTMLImageElement
							? posterImg.currentSrc || posterImg.src
							: '',
				};
			}
			return itemData;
		});

		// A slide PhotoSwipe discards (it scrolled out of the slide pool, or the
		// lightbox closed) leaves the DOM, but a detached <video> keeps
		// downloading: three videos went on streaming through the proxy at
		// ~30 MB a minute each after the lightbox had closed, one PHP request
		// per 0.5 MB. A removed slide stays cached and may come back, so it
		// keeps its source and only stops fetching (preload='none' + load(), as
		// in onSlideDeactivate); a destroyed one drops its <source> (see
		// contentLoad below) before load(), which aborts the fetch for good.
		lightbox.on('contentRemove', ({ content }) => {
			const videoEl = content.element?.querySelector('video');
			if (videoEl instanceof HTMLVideoElement) {
				videoEl.pause();
				videoEl.preload = 'none';
				videoEl.load();
			}
		});
		lightbox.on('contentDestroy', ({ content }) => {
			const videoEl = content.element?.querySelector('video');
			if (videoEl instanceof HTMLVideoElement) {
				videoEl.pause();
				videoEl.querySelectorAll('source').forEach((source) => {
					source.remove();
				});
				videoEl.removeAttribute('src');
				videoEl.load();
			}
		});

		lightbox.on('contentLoad', (e) => {
			if ('video' === e.content.type) {
				e.preventDefault();
				const wrap = document.createElement('div');
				wrap.className = 'avpvh-pswp-video';

				const videoEl = document.createElement('video');
				videoEl.playsInline = true;
				videoEl.setAttribute('playsinline', '');
				// Don't fetch any video bytes until this slide becomes the active one
				// (see onSlideActivate). Preloaded neighbours therefore show only their
				// poster thumbnail instead of each spawning a downloading <video>.
				videoEl.preload = 'none';

				const data = e.content.data as Record<string, unknown>;
				const poster = data['videoPoster'];
				if (typeof poster === 'string' && '' !== poster) {
					videoEl.poster = poster;
				}
				const src = data['videoSrc'];
				const mime = data['videoMime'];
				if (typeof src === 'string') {
					const source = document.createElement('source');
					source.src = src;
					if (typeof mime === 'string') {
						source.type = mime;
					}
					videoEl.appendChild(source);
				}

				// Thin progress bar — always visible at bottom
				const bar = document.createElement('div');
				bar.className = 'avpvh-video-bar';
				const bufEl = document.createElement('div');
				bufEl.className = 'avpvh-video-bar-buf';
				const playedEl = document.createElement('div');
				playedEl.className = 'avpvh-video-bar-played';
				bar.appendChild(bufEl);
				bar.appendChild(playedEl);

				// Hover controls: play/pause + time
				const ctrl = document.createElement('div');
				ctrl.className = 'avpvh-video-ctrl';
				const btnPlay = document.createElement('button');
				btnPlay.className = 'avpvh-video-btn-play';
				btnPlay.type = 'button';
				const timeEl = document.createElement('span');
				timeEl.className = 'avpvh-video-time';
				ctrl.appendChild(btnPlay);
				ctrl.appendChild(timeEl);
				// Show a proxy badge when the video is served through the server
				// proxy instead of directly from Drive. Remove it once streaming
				// starts so it doesn't look like an ongoing error.
				if (typeof src === 'string' && src.includes('video_proxy')) {
					const badge = document.createElement('span');
					badge.className = 'avpvh-video-proxy-badge';
					badge.title =
						'Drive kan dit bestand niet zelf streamen — wordt via de server gestreamd';
					badge.textContent = '⬇ proxy';
					ctrl.appendChild(badge);
					videoEl.addEventListener(
						'canplay',
						() => {
							badge.remove();
						},
						{ once: true }
					);
				}

				const inner = document.createElement('div');
				inner.className = 'avpvh-video-inner';
				inner.appendChild(videoEl);
				inner.appendChild(ctrl);
				inner.appendChild(bar);
				wrap.appendChild(inner);
				e.content.element = wrap;

				const fmt = (s: number): string => {
					const m = Math.floor(s / 60);
					const sec = Math.floor(s % 60);
					return String(m) + ':' + String(sec).padStart(2, '0');
				};
				const updateBar = (): void => {
					if (
						!Number.isFinite(videoEl.duration) ||
						0 === videoEl.duration
					) {
						return;
					}
					playedEl.style.width =
						String(
							Math.round(
								(videoEl.currentTime / videoEl.duration) * 1000
							) / 10
						) + '%';
					if (0 < videoEl.buffered.length) {
						bufEl.style.width =
							String(
								Math.round(
									(videoEl.buffered.end(
										videoEl.buffered.length - 1
									) /
										videoEl.duration) *
										1000
								) / 10
							) + '%';
					}
					timeEl.textContent =
						fmt(videoEl.currentTime) +
						' / ' +
						fmt(videoEl.duration);
				};
				const updateBtn = (): void => {
					btnPlay.textContent = videoEl.paused ? '▶' : '⏸';
					btnPlay.setAttribute(
						'aria-label',
						videoEl.paused ? 'Afspelen' : 'Pauzeren'
					);
				};
				videoEl.addEventListener('timeupdate', updateBar);
				videoEl.addEventListener('progress', updateBar);
				videoEl.addEventListener('play', updateBtn);
				videoEl.addEventListener('pause', updateBtn);
				updateBtn();

				// Click on video = play/pause
				videoEl.addEventListener('click', (ev) => {
					ev.stopPropagation();
					if (videoEl.paused) {
						videoEl.play().catch(() => {
							// Aborted (e.g. paused/slide changed before playback
							// started) — nothing to do.
						});
					} else {
						videoEl.pause();
					}
				});
				btnPlay.addEventListener('click', (ev) => {
					ev.stopPropagation();
					if (videoEl.paused) {
						videoEl.play().catch(() => {
							// Aborted (e.g. paused/slide changed before playback
							// started) — nothing to do.
						});
					} else {
						videoEl.pause();
					}
				});
				// Seek by clicking on the progress bar
				bar.addEventListener('click', (ev) => {
					ev.stopPropagation();
					if (
						!Number.isFinite(videoEl.duration) ||
						0 === videoEl.duration
					) {
						return;
					}
					const rect = bar.getBoundingClientRect();
					const pct = Math.max(
						0,
						Math.min(1, (ev.clientX - rect.left) / rect.width)
					);
					videoEl.currentTime = pct * videoEl.duration;
					updateBar();
				});
			}
		});

		// Drive video playback from slide activation rather than contentLoad: only
		// the slide that is actually on screen plays and downloads. Preloaded
		// neighbours keep preload='none' and simply show their poster thumbnail.
		lightbox.on('contentActivate', (e) => {
			this.onSlideActivate(
				e.content as {
					data?: Record<string, unknown>;
					element?: HTMLElement;
				}
			);
		});
		lightbox.on('contentDeactivate', (e) => {
			this.onSlideDeactivate(e.content as { element?: HTMLElement });
		});

		if ('true' === avpvhShortcodeLocalize.preview_captions) {
			lightbox.on('uiRegister', () => {
				const pswp = lightbox.pswp;
				if (!pswp) {
					return;
				}
				pswp.ui?.registerElement({
					name: 'avpvh-caption',
					order: 9,
					isButton: false,
					appendTo: 'root',
					onInit: (el, instance) => {
						el.classList.add('avpvh-pswp-caption');
						instance.on('change', () => {
							const slideEl = instance.currSlide?.data.element;
							const caption =
								slideEl instanceof HTMLElement
									? (slideEl.dataset['avpvhCaption'] ?? '')
									: '';
							// Use textContent (NOT innerHTML) - the caption originates from
							// the Drive file description and must not be rendered as HTML.
							el.textContent = caption;
						});
					},
				});
			});
		}

		// Always register the path/filename bar at the top of the lightbox
		lightbox.on('uiRegister', () => {
			const pswp = lightbox.pswp;
			if (!pswp) {
				return;
			}
			// The tag/like buttons live in PhotoSwipe's own top bar, but act on
			// state owned by the path element's onInit below (the current
			// slide's file ID, the tagging panel) — which fills these in.
			let tagsBarButton: HTMLElement | null = null;
			let likeBarButton: HTMLElement | null = null;
			let onTagsBarClick = (): void => {
				/* set by the avpvh-path onInit */
			};
			let onLikeBarClick = (): void => {
				/* set by the avpvh-path onInit */
			};
			let onLikeBarInit = (): void => {
				/* set by the avpvh-path onInit */
			};
			pswp.ui?.registerElement({
				name: 'avpvh-path',
				order: 5,
				isButton: false,
				appendTo: 'root',
				onInit: (el, instance) => {
					let pendingExifLoad: (() => void) | null = null;
					let exifHoverTimer: ReturnType<typeof setTimeout> | null =
						null;
					const queueExifLoad = (): void => {
						if (pendingExifLoad === null) {
							return;
						}
						if (exifHoverTimer !== null) {
							clearTimeout(exifHoverTimer);
						}
						exifHoverTimer = setTimeout(() => {
							exifHoverTimer = null;
							pendingExifLoad?.();
						}, 300);
					};
					instance.element?.addEventListener(
						'pointermove',
						queueExifLoad,
						{
							passive: true,
						}
					);
					instance.on('close', () => {
						instance.element?.removeEventListener(
							'pointermove',
							queueExifLoad
						);
						if (exifHoverTimer !== null) {
							clearTimeout(exifHoverTimer);
						}
					});
					el.classList.add('avpvh-pswp-path');
					el.title = 'Klik om pad te kopiëren';
					const pathLine = document.createElement('div');
					pathLine.className = 'avpvh-pswp-path-name';
					const exifLine = document.createElement('div');
					exifLine.className = 'avpvh-pswp-path-exif';
					const exifText = document.createElement('span');
					const originalDateEl = document.createElement('span');
					originalDateEl.className = 'avpvh-pswp-original-date';
					originalDateEl.title =
						'Werkelijke opnamedatum uit de EXIF-gegevens van de originele foto';
					originalDateEl.style.display = 'none';
					const orientationIcon = document.createElement('span');
					orientationIcon.className = 'avpvh-pswp-orientation-icon';
					orientationIcon.style.setProperty(
						'--avpvh-orientation-filter',
						'invert(1)'
					);
					exifLine.appendChild(exifText);
					exifLine.appendChild(originalDateEl);
					exifLine.appendChild(orientationIcon);
					// EXIF Inspector link — only visible to wp-admin users
					const exifInspectorLink = document.createElement('a');
					exifInspectorLink.className =
						'avpvh-pswp-exif-inspector-link';
					exifInspectorLink.title = 'Open in EXIF Inspector';
					exifInspectorLink.target = '_blank';
					exifInspectorLink.rel = 'opener';
					exifInspectorLink.innerHTML =
						'<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M11 2a9 9 0 1 0 6.32 15.32l4.18 4.18 1.42-1.42-4.18-4.18A9 9 0 0 0 11 2zm0 2a7 7 0 1 1 0 14A7 7 0 0 1 11 4zm-1 3v2H8v2h2v4h2v-4h2V9h-2V7h-2z"/></svg>';
					exifInspectorLink.addEventListener('click', (e) => {
						e.stopPropagation();
					});
					// Open the current photo/video's original Google Drive
					// location in a new tab -- admin-only, same audience as
					// the EXIF Inspector link above.
					const driveLink = document.createElement('a');
					driveLink.className = 'avpvh-pswp-drive-link';
					driveLink.title = 'Openen in Google Drive';
					driveLink.target = '_blank';
					driveLink.rel = 'noopener noreferrer';
					driveLink.style.display = 'none';
					driveLink.innerHTML =
						'<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M7.71 3.5 1.15 15l3.43 5.99 6.56-11.51-3.43-5.98Zm1.65 0 6.57 11.48h6.92L15.86 3.5H9.36ZM4.31 21h13.38l3.16-5.51H7.87L4.31 21Z"/></svg>';
					driveLink.addEventListener('click', (e) => {
						e.stopPropagation();
					});
					// Copies the same URL driveLink points to, for pasting
					// elsewhere (chat, email, a document) without needing to
					// open the tab and copy the address bar.
					const driveCopyButton = document.createElement('button');
					driveCopyButton.type = 'button';
					driveCopyButton.className = 'avpvh-pswp-drive-copy';
					driveCopyButton.title = 'Google Drive-link kopiëren';
					driveCopyButton.style.display = 'none';
					driveCopyButton.innerHTML =
						'<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1Zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2Zm0 16H8V7h11v14Z"/></svg>';
					driveCopyButton.addEventListener('click', (e) => {
						e.stopPropagation();
						if (driveLink.href === '') {
							return;
						}
						void navigator.clipboard
							.writeText(driveLink.href)
							.then(() => {
								driveCopyButton.innerHTML =
									'<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17Z"/></svg>';
								driveCopyButton.title = 'Gekopieerd!';
								setTimeout(() => {
									driveCopyButton.innerHTML =
										'<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1Zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2Zm0 16H8V7h11v14Z"/></svg>';
									driveCopyButton.title =
										'Google Drive-link kopiëren';
								}, 1200);
							});
					});
					el.appendChild(pathLine);
					el.appendChild(exifLine);
					el.appendChild(exifInspectorLink);
					el.appendChild(driveLink);
					el.appendChild(driveCopyButton);

					// Exclude-from-gallery control -- only visible to admins or
					// "boek" group members (Exclusion_Permission on the PHP side).
					// Shares its save/load logic with the admin EXIF Inspector via
					// src/ts/exclusion.ts, so excluding behaves identically no
					// matter which UI triggers it.
					const exclusionButton = document.createElement('button');
					exclusionButton.type = 'button';
					exclusionButton.className = 'avpvh-pswp-exclusion-button';
					exclusionButton.title =
						'Uitsluiten van gallery en diavoorstelling';
					exclusionButton.style.display = 'none';
					exclusionButton.innerHTML =
						'<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M18.3 5.71 12 12l6.3 6.29-1.41 1.42L12 13.41l-6.29 6.3-1.42-1.42L10.59 12 4.29 5.71 5.71 4.29 12 10.59l6.29-6.3z"/></svg>';
					const exclusionPanel = document.createElement('div');
					exclusionPanel.className = 'avpvh-pswp-exclusion-panel';
					exclusionPanel.style.display = 'none';
					exclusionPanel.innerHTML =
						'<label class="avpvh-pswp-exclusion-toggle">' +
						'<input type="checkbox" class="avpvh-pswp-exclusion-checkbox" />' +
						'<strong>Uitsluiten van gallery en diavoorstelling</strong>' +
						'</label>' +
						'<div class="avpvh-pswp-exclusion-reasons" style="display:none;">' +
						'<label><input type="checkbox" value="poor_quality" /> Slechte kwaliteit</label><label><input type="checkbox" value="duplicate" /> Dubbel</label><label><input type="checkbox" value="privacy_objection" /> Bezwaar van afgebeelde personen</label><label><input type="checkbox" value="children" /> Kinderen</label><label><input type="checkbox" value="member_request" /> Verzoek van lid</label><label><input type="checkbox" value="missing" /> Ontbrekend</label><label><input type="checkbox" value="other" /> Anders</label>' +
						'<label class="avpvh-pswp-exclusion-note">Toelichting (alleen zichtbaar voor beheerders)' +
						'<textarea rows="2" maxlength="1000"></textarea>' +
						'</label>' +
						'</div>' +
						'<div class="avpvh-pswp-exclusion-actions">' +
						'<button type="button" class="avpvh-pswp-exclusion-save">Wijziging opslaan</button>' +
						'<span class="avpvh-pswp-exclusion-status"></span>' +
						'</div>';
					const exclusionCheckbox =
						exclusionPanel.querySelector<HTMLInputElement>(
							'.avpvh-pswp-exclusion-checkbox'
						);
					const exclusionReasonsDiv =
						exclusionPanel.querySelector<HTMLElement>(
							'.avpvh-pswp-exclusion-reasons'
						);
					const exclusionNote =
						exclusionPanel.querySelector<HTMLTextAreaElement>(
							'.avpvh-pswp-exclusion-note textarea'
						);
					const exclusionStatus =
						exclusionPanel.querySelector<HTMLElement>(
							'.avpvh-pswp-exclusion-status'
						);
					let exclusionFileId = '';
					// The photo the tag panel was last reset for; update() runs
					// on 'change' and again on 'loadComplete' for the same photo.
					let panelFileId = '';
					let panelRequests: AbortController | null = null;
					let panelRefreshTimer = 0;
					let slideSettleTimer = 0;
					let exclusionFolderId = '';
					let exclusionMimeType = 'image/*';
					const setExclusionStatus = (
						text: string,
						hasError: boolean
					): void => {
						if (exclusionStatus === null) {
							return;
						}
						exclusionStatus.textContent = text;
						exclusionStatus.style.color = hasError ? '#ff8a80' : '';
					};
					exclusionCheckbox?.addEventListener('change', () => {
						if (exclusionReasonsDiv !== null) {
							exclusionReasonsDiv.style.display =
								exclusionCheckbox.checked ? '' : 'none';
						}
					});
					exclusionButton.addEventListener('click', (e) => {
						e.stopPropagation();
						const opening = exclusionPanel.style.display === 'none';
						exclusionPanel.style.display = opening ? '' : 'none';
						if (!opening || exclusionFileId === '') {
							return;
						}
						const fileId = exclusionFileId;
						setExclusionStatus('Laden...', false);
						void fetchExclusion(
							avpvhShortcodeLocalize.exclusion_url,
							avpvhShortcodeLocalize.rest_nonce,
							fileId
						)
							.then((state) => {
								if (exclusionFileId !== fileId) {
									return;
								}
								if (exclusionCheckbox !== null) {
									exclusionCheckbox.checked = state.excluded;
								}
								if (exclusionReasonsDiv !== null) {
									exclusionReasonsDiv.style.display =
										state.excluded ? '' : 'none';
								}
								exclusionPanel
									.querySelectorAll<HTMLInputElement>(
										'.avpvh-pswp-exclusion-reasons input[type="checkbox"]'
									)
									.forEach((input) => {
										input.checked = state.reasons.includes(
											input.value
										);
									});
								if (exclusionNote !== null) {
									exclusionNote.value = state.note;
								}
								setExclusionStatus('', false);
							})
							.catch(() => {
								setExclusionStatus(
									'Status kon niet worden geladen.',
									true
								);
							});
					});
					exclusionPanel
						.querySelector('.avpvh-pswp-exclusion-save')
						?.addEventListener('click', (e) => {
							e.stopPropagation();
							if (exclusionFileId === '') {
								return;
							}
							const fileId = exclusionFileId;
							const excluded =
								exclusionCheckbox?.checked === true;
							const reasons = Array.from(
								exclusionPanel.querySelectorAll<HTMLInputElement>(
									'.avpvh-pswp-exclusion-reasons input[type="checkbox"]:checked'
								)
							).map((input) => input.value);
							if (excluded && reasons.length === 0) {
								setExclusionStatus(
									'Kies minimaal een reden.',
									true
								);
								return;
							}
							setExclusionStatus('Opslaan...', false);
							void saveExclusion(
								avpvhShortcodeLocalize.exclusion_url,
								avpvhShortcodeLocalize.rest_nonce,
								{
									fileId,
									folderId: exclusionFolderId,
									mimeType: exclusionMimeType,
									excluded,
									reasons,
									note: exclusionNote?.value ?? '',
								}
							)
								.then(() => {
									if (exclusionFileId !== fileId) {
										return;
									}
									setExclusionStatus('Opgeslagen.', false);
									if (excluded) {
										this.removeFromGridAndAdvance(
											instance,
											fileId
										);
									}
								})
								.catch((error: unknown) => {
									if (exclusionFileId !== fileId) {
										return;
									}
									setExclusionStatus(
										'Opslaan mislukt: ' +
											(error instanceof Error
												? error.message
												: 'onbekende fout'),
										true
									);
								});
						});
					el.appendChild(exclusionButton);
					el.appendChild(exclusionPanel);

					// Tags: a fixed subject/category checklist (rubriek "graven") plus
					// who's in the photo. Shares exclusionFileId/exclusionFolderId
					// (kept in sync by update() below) rather than tracking its own —
					// both concern "the currently displayed slide".
					const tagsPanel = document.createElement('div');
					tagsPanel.className = 'avpvh-pswp-tags-panel';
					tagsPanel.style.display = 'none';
					// Header with a close button (Escape closes the panel too,
					// rather than the whole lightbox).
					const tagsHeader = document.createElement('div');
					tagsHeader.className = 'avpvh-pswp-tags-header';
					const tagsTitle = document.createElement('span');
					tagsTitle.textContent = 'Taggen';
					const tagsClose = document.createElement('button');
					tagsClose.type = 'button';
					tagsClose.className = 'avpvh-pswp-tags-close';
					tagsClose.title = 'Sluiten (Esc)';
					tagsClose.textContent = '×';
					// Previous/next photo without closing the panel (it covers the
					// lightbox's own trowels), as small trowels next to the ×.
					const tagsNav = document.createElement('span');
					tagsNav.className = 'avpvh-pswp-tags-nav';
					const navButton = (
						direction: 'next' | 'prev',
						title: string
					): HTMLButtonElement => {
						const navigate = document.createElement('button');
						navigate.type = 'button';
						navigate.className = 'avpvh-pswp-tags-nav-button';
						navigate.title = title;
						const iconUrl =
							avpvhShortcodeLocalize.navigation_icon_url;
						if (iconUrl === '') {
							navigate.textContent =
								direction === 'next' ? '›' : '‹';
						} else {
							const icon = document.createElement('img');
							icon.src = iconUrl;
							icon.alt = '';
							icon.className = `avpvh-pswp-tags-nav-icon avpvh-pswp-tags-nav-icon-${direction}`;
							navigate.appendChild(icon);
						}
						navigate.addEventListener('click', (e) => {
							e.stopPropagation();
							if (direction === 'next') {
								if (
									instance.currIndex ===
									instance.getNumItems() - 1
								) {
									this.nextBoundary(instance);
								} else {
									instance.next();
								}
							} else if (instance.currIndex === 0) {
								this.prevBoundary(instance);
							} else {
								instance.prev();
							}
						});
						return navigate;
					};
					tagsNav.append(
						navButton('prev', 'Vorige foto'),
						navButton('next', 'Volgende foto')
					);
					tagsHeader.append(tagsTitle, tagsNav, tagsClose);
					tagsPanel.appendChild(tagsHeader);
					// On a narrow portrait screen the panel is a sheet over the
					// bottom half (see the CSS): shrink the photo into the space
					// above it, so the photo you tag stays visible.
					const sheetQuery = window.matchMedia(
						'(orientation: portrait) and (width <= 768px)'
					);
					const syncPhotoInset = (): void => {
						const inset =
							tagsPanel.style.display !== 'none' &&
							sheetQuery.matches
								? tagsPanel.offsetHeight
								: 0;
						if (inset !== this.lightboxBottomInset) {
							this.lightboxBottomInset = inset;
							instance.updateSize(true);
						}
					};
					sheetQuery.addEventListener('change', syncPhotoInset);
					instance.on('close', () => {
						sheetQuery.removeEventListener(
							'change',
							syncPhotoInset
						);
						this.lightboxBottomInset = 0;
					});
					const closeTagsPanel = (): void => {
						tagsPanel.style.display = 'none';
						syncPhotoInset();
					};
					tagsClose.addEventListener('click', (e) => {
						e.stopPropagation();
						closeTagsPanel();
					});
					const onEscape = (e: KeyboardEvent): void => {
						if (
							e.key === 'Escape' &&
							tagsPanel.style.display !== 'none'
						) {
							e.preventDefault();
							e.stopImmediatePropagation();
							closeTagsPanel();
						}
					};
					document.addEventListener('keydown', onEscape, true);
					instance.on('close', () => {
						document.removeEventListener('keydown', onEscape, true);
					});

					// Which sections of the panel are open, remembered per
					// browser: everything starts collapsed until opened.
					const openSections = ((): Set<string> => {
						try {
							return new Set(
								JSON.parse(
									localStorage.getItem(
										'avpvh_tag_sections_open'
									) ?? '[]'
								) as Array<string>
							);
						} catch {
							return new Set<string>();
						}
					})();
					const rememberOpen = (
						details: HTMLDetailsElement,
						key: string
					): void => {
						details.open = openSections.has(key);
						details.addEventListener('toggle', () => {
							if (
								details.closest(
									'.avpvh-pswp-subject-searching'
								) !== null
							) {
								return;
							}
							if (details.open) {
								openSections.add(key);
							} else {
								openSections.delete(key);
							}
							try {
								localStorage.setItem(
									'avpvh_tag_sections_open',
									JSON.stringify(Array.from(openSections))
								);
							} catch {
								// Not remembered; fine for this visit.
							}
						});
					};

					// Subject tags, one collapsible section per group (Soort foto,
					// Tijdstip, Weer, …). Anyone logged in may add a tag; only
					// admins and "boek" members may remove one — which in a
					// one-per-photo group includes switching to another tag.
					// Assigned below, once the whole panel exists; the handlers
					// in between only call it after that.
					let refreshTagsPanel = (): void => {
						/* replaced below */
					};
					// Redraws the person search results; assigned once
					// renderPersonResults exists (further below).
					let redrawPersonResults = (): void => {
						/* replaced below */
					};
					const canRemoveTags =
						'true' === avpvhShortcodeLocalize.can_remove_tags;
					const subjectTagsList = document.createElement('div');
					subjectTagsList.className = 'avpvh-pswp-subject-tags';
					const subjectStatus = document.createElement('div');
					subjectStatus.className = 'avpvh-pswp-subject-status';
					let subjectState: SubjectTagState = {
						tags: [],
						details: {},
					};
					const applySubjectState = (): void => {
						subjectTagsList
							.querySelectorAll<HTMLElement>(
								'.avpvh-pswp-subject-tags-section'
							)
							.forEach((section) => {
								const boxes = Array.from(
									section.querySelectorAll<HTMLInputElement>(
										'input[type="checkbox"]'
									)
								);
								const chosen: Array<string> = [];
								boxes.forEach((box) => {
									// Ticked in colour = your vote; ticked in
									// grey = only others' (clicking it adds
									// yours). The count is everyone's.
									const mine = subjectState.tags.includes(
										box.value
									);
									const detail =
										subjectState.details[box.value];
									const count = detail?.count ?? 0;
									box.checked = mine || count > 0;
									box.classList.toggle(
										'avpvh-tag-others-only',
										!mine && count > 0
									);
									const label = box.parentElement;
									if (label !== null) {
										label.classList.toggle(
											'avpvh-tag-tagged',
											count > 0
										);
										label.title =
											detail === undefined
												? ''
												: `Getagd door ${detail.by || 'onbekend'} (sinds ${detail.at.slice(0, 10)})`;
										const votes =
											label.querySelector<HTMLElement>(
												'.avpvh-tag-votes'
											);
										if (votes !== null) {
											votes.textContent =
												count > 1 ||
												(count === 1 && !mine)
													? ` (${String(count)})`
													: '';
										}
										const clear =
											label.querySelector<HTMLElement>(
												'.avpvh-tag-clear'
											);
										if (clear !== null) {
											clear.hidden =
												count <= (mine ? 1 : 0);
										}
									}
									if (
										count > 0 &&
										box.dataset['head'] === undefined
									) {
										chosen.push(
											(box.dataset['label'] ?? '') +
												(count > 1
													? ` ×${String(count)}`
													: '')
										);
									}
								});
								const summaryValue =
									section.querySelector<HTMLElement>(
										'.avpvh-pswp-subject-tags-chosen'
									);
								if (summaryValue !== null) {
									summaryValue.textContent =
										chosen.length > 0
											? ' · ' + chosen.join(', ')
											: '';
								}
							});
					};
					// While another photo's tags load, its checkboxes would show
					// the previous photo's ticks: clear and lock them until the
					// new state is in.
					const setSubjectLoading = (loading: boolean): void => {
						subjectTagsList.classList.toggle(
							'avpvh-pswp-subject-loading',
							loading
						);
						subjectTagsList
							.querySelectorAll<HTMLInputElement>(
								'input[type="checkbox"]'
							)
							.forEach((box) => {
								box.disabled = loading;
							});
					};
					const showSubjectError = (message: string): void => {
						subjectStatus.textContent = message;
						setTimeout(() => {
							subjectStatus.textContent = '';
						}, 4000);
					};
					// Groups are nested by their path — Wie, Wat › Graven, Waar,
					// Wanneer, Hoe (see Subject_Tag_Groups) — inside the panel's
					// "Tags" section. Every section starts collapsed unless the
					// viewer left it open (rememberOpen).
					const pathSections = new Map<string, HTMLElement>();
					const containerFor = (path: Array<string>): HTMLElement => {
						let container: HTMLElement = subjectTagsList;
						path.forEach((label, depth) => {
							const key = path.slice(0, depth + 1).join(' › ');
							let section = pathSections.get(key);
							if (section === undefined) {
								const details =
									document.createElement('details');
								details.className =
									'avpvh-pswp-subject-tags-parent';
								rememberOpen(details, key);
								const summary =
									document.createElement('summary');
								summary.textContent = label;
								details.appendChild(summary);
								container.appendChild(details);
								pathSections.set(key, details);
								section = details;
							}
							container = section;
						});
						return container;
					};
					// Read-only facts from the photo's folder ("2026 Goeblange"),
					// filled in once PhotoTagger.getTagContext() has answered.
					const folderYear = document.createElement('div');
					folderYear.className = 'avpvh-pswp-folder-fact';

					// Waar: the photo's place — its folder's ("2026 Goeblange" →
					// Goeblange) unless it has its own (an excursion during the
					// dig). Anyone logged in may set one where there is none;
					// changing or removing it takes the same rights as removing
					// a tag. See Photo_Places on the PHP side.
					const placeBlock = document.createElement('div');
					placeBlock.className = 'avpvh-pswp-place';
					const placeLine = document.createElement('div');
					placeLine.className = 'avpvh-pswp-folder-fact';
					const placeActions = document.createElement('div');
					placeActions.className = 'avpvh-pswp-place-actions';
					const placeEditor = document.createElement('div');
					placeEditor.style.display = 'none';
					const placeSearch = document.createElement('input');
					placeSearch.type = 'search';
					placeSearch.className = 'avpvh-pswp-person-search';
					placeSearch.placeholder = 'Stad, museum, plek…';
					placeSearch.autocomplete = 'off';
					const placeResults = document.createElement('ul');
					placeResults.className = 'avpvh-pswp-person-results';
					placeEditor.appendChild(placeSearch);
					placeEditor.appendChild(placeResults);
					placeBlock.appendChild(placeLine);
					placeBlock.appendChild(placeActions);
					placeBlock.appendChild(placeEditor);
					let folderPlaceName = '';
					let placeState: PhotoPlaceState = {
						place: '',
						by: '',
						at: '',
						suggestions: [],
					};
					const renderPlace = (): void => {
						const own = placeState.place;
						let placeText = 'Locatie: onbekend';
						if (own !== '') {
							placeText = `Locatie: ${own}`;
						} else if (folderPlaceName !== '') {
							placeText = `Locatie: ${folderPlaceName} (uit map)`;
						}
						placeLine.textContent = placeText;
						placeLine.title =
							own !== ''
								? `Aangepast door ${placeState.by || 'onbekend'} op ${placeState.at.slice(0, 10)}`
								: '';
						placeActions.innerHTML = '';
						const addAction = (
							label: string,
							action: string
						): void => {
							const button = document.createElement('button');
							button.type = 'button';
							button.textContent = label;
							button.dataset['action'] = action;
							placeActions.appendChild(button);
						};
						if (own === '' || canRemoveTags) {
							addAction(
								own === '' ? 'Andere locatie…' : 'Wijzigen…',
								'edit'
							);
						}
						if (own !== '' && canRemoveTags) {
							addAction(
								folderPlaceName !== ''
									? `Terug naar ${folderPlaceName}`
									: 'Locatie verwijderen',
								'reset'
							);
						}
					};
					const renderPlaceResults = (): void => {
						placeResults.innerHTML = '';
						const query = placeSearch.value.trim();
						const pool = [
							folderPlaceName,
							...placeState.suggestions,
						]
							.filter(
								(place, index, all) =>
									place !== '' && all.indexOf(place) === index
							)
							.map((name) => ({ id: 0, name }));
						const matches = searchPeople(query, pool).slice(0, 8);
						const addPick = (
							place: string,
							label: string
						): void => {
							const li = document.createElement('li');
							const pick = document.createElement('button');
							pick.type = 'button';
							pick.textContent = label;
							pick.dataset['place'] = place;
							li.appendChild(pick);
							placeResults.appendChild(li);
						};
						matches.forEach((place) => {
							addPick(place.name, place.name);
						});
						const exact = matches.some(
							(place) =>
								place.name.toLowerCase() === query.toLowerCase()
						);
						if (query.length >= 2 && !exact) {
							addPick(query, `+ "${query}" als locatie`);
						}
					};
					const refreshPlace = (
						signal: AbortSignal | null = null
					): void => {
						if (exclusionFileId === '') {
							return;
						}
						const fileId = exclusionFileId;
						void fetchPhotoPlace(
							avpvhShortcodeLocalize.photo_place_url,
							avpvhShortcodeLocalize.rest_nonce,
							fileId,
							signal
						)
							.then((state) => {
								if (exclusionFileId === fileId) {
									placeState = state;
									renderPlace();
								}
							})
							.catch(() => {
								// Keep showing what we had.
							});
					};
					const savePlace = (place: string): void => {
						if (exclusionFileId === '') {
							return;
						}
						const fileId = exclusionFileId;
						placeEditor.style.display = 'none';
						placeSearch.value = '';
						// Choosing the folder's own place just means "no own place".
						const own = place === folderPlaceName ? '' : place;
						placeState = { ...placeState, place: own };
						renderPlace();
						void savePhotoPlace(
							avpvhShortcodeLocalize.photo_place_url,
							avpvhShortcodeLocalize.rest_nonce,
							fileId,
							own
						)
							.catch((error: unknown) => {
								showSubjectError(
									error instanceof Error
										? error.message
										: 'Opslaan mislukt'
								);
							})
							.finally(refreshPlace);
					};
					placeActions.addEventListener('click', (e) => {
						e.stopPropagation();
						const button =
							e.target instanceof Element
								? e.target.closest<HTMLElement>('[data-action]')
								: null;
						if (button?.dataset['action'] === 'reset') {
							savePlace('');
						} else if (button?.dataset['action'] === 'edit') {
							placeEditor.style.display = '';
							renderPlaceResults();
							placeSearch.focus();
						}
					});
					placeResults.addEventListener('click', (e) => {
						e.stopPropagation();
						const pick =
							e.target instanceof Element
								? e.target.closest<HTMLElement>('[data-place]')
								: null;
						if (pick !== null) {
							savePlace(pick.dataset['place'] ?? '');
						}
					});
					placeSearch.addEventListener('input', renderPlaceResults);
					placeSearch.addEventListener('keydown', (e) => {
						if (e.key === 'Enter') {
							e.preventDefault();
							placeResults
								.querySelector<HTMLButtonElement>('button')
								?.click();
						}
					});

					const showFolderFacts = (
						context: TagContext | null
					): void => {
						folderPlaceName = context?.place ?? '';
						const year = context?.year ?? null;
						folderYear.textContent =
							year === null
								? ''
								: `Jaar: ${String(year)} (uit map)`;
						renderPlace();
					};
					Object.entries(avpvhShortcodeLocalize.subject_tags).forEach(
						([category, group]) => {
							const container = containerFor(group.path);
							const section = document.createElement('details');
							rememberOpen(section, `group:${category}`);
							section.className =
								'avpvh-pswp-subject-tags-section';
							section.dataset['category'] = category;
							section.dataset['single'] = group.single
								? '1'
								: '0';
							const summary = document.createElement('summary');
							summary.textContent = group.label;
							const chosen = document.createElement('span');
							chosen.className = 'avpvh-pswp-subject-tags-chosen';
							summary.appendChild(chosen);
							section.appendChild(summary);

							const options = document.createElement('div');
							options.className = 'avpvh-pswp-subject-tags-group';
							// A taggable group (Kamp) can be ticked itself, first;
							// ticking anything in it ticks the group too, and
							// unticking the group unticks your tags in it (as
							// Subject_Tags does on the server).
							const groupTags = Object.keys(group.tags);
							const choices = Object.entries(group.tags);
							if (group.key !== '') {
								choices.unshift([group.key, group.label]);
							}
							choices.forEach(([slug, label]) => {
								const optionLabel =
									document.createElement('label');
								optionLabel.dataset['tagSearch'] = [
									...group.path,
									group.label,
									label,
								].join(' ');
								const checkbox =
									document.createElement('input');
								checkbox.type = 'checkbox';
								checkbox.value = slug;
								checkbox.dataset['label'] = label;
								if (slug === group.key) {
									checkbox.dataset['head'] = '1';
									optionLabel.classList.add('avpvh-tag-head');
								}
								checkbox.addEventListener('change', (e) => {
									e.stopPropagation();
									if (exclusionFileId === '') {
										return;
									}
									const fileId = exclusionFileId;
									// A grey tick (others' votes only) gets
									// your vote rather than being unticked.
									if (
										checkbox.classList.contains(
											'avpvh-tag-others-only'
										)
									) {
										checkbox.checked = true;
										checkbox.classList.remove(
											'avpvh-tag-others-only'
										);
									}
									const active = checkbox.checked;
									const isHead = slug === group.key;
									const siblings =
										group.single && !isHead
											? groupTags
											: [];
									const added =
										group.key === '' || isHead
											? [slug]
											: [slug, group.key];
									const removed = isHead
										? [slug, ...groupTags]
										: [slug];
									subjectState = {
										...subjectState,
										tags: active
											? subjectState.tags
													.filter(
														(tag) =>
															!siblings.includes(
																tag
															) &&
															!added.includes(tag)
													)
													.concat(added)
											: subjectState.tags.filter(
													(tag) =>
														!removed.includes(tag)
												),
									};
									applySubjectState();
									void toggleSubjectTag(
										avpvhShortcodeLocalize.subject_tags_url,
										avpvhShortcodeLocalize.rest_nonce,
										fileId,
										slug,
										active
									)
										.catch((error: unknown) => {
											showSubjectError(
												error instanceof Error
													? error.message
													: 'Opslaan mislukt'
											);
										})
										.finally(refreshTagsPanel);
								});
								optionLabel.appendChild(checkbox);
								optionLabel.appendChild(
									document.createTextNode(' ' + label)
								);
								const votes = document.createElement('span');
								votes.className = 'avpvh-tag-votes';
								optionLabel.appendChild(votes);
								// Admins can remove a tag for everyone.
								if (canRemoveTags) {
									const clear =
										document.createElement('button');
									clear.type = 'button';
									clear.className = 'avpvh-tag-clear';
									clear.title =
										'Tag voor iedereen verwijderen';
									clear.textContent = '✕';
									clear.hidden = true;
									clear.addEventListener('click', (e) => {
										e.preventDefault();
										e.stopPropagation();
										if (exclusionFileId === '') {
											return;
										}
										void toggleSubjectTag(
											avpvhShortcodeLocalize.subject_tags_url,
											avpvhShortcodeLocalize.rest_nonce,
											exclusionFileId,
											slug,
											false,
											true
										)
											.catch((error: unknown) => {
												showSubjectError(
													error instanceof Error
														? error.message
														: 'Verwijderen mislukt'
												);
											})
											.finally(refreshTagsPanel);
									});
									optionLabel.appendChild(clear);
								}
								options.appendChild(optionLabel);
							});
							// Tags directly in a section (Plek › Opgraving) go
							// straight into it, above its groups.
							// (A plain block, so applySubjectState() still
							// finds its checkboxes.)
							if (group.label === '') {
								const loose = document.createElement('div');
								loose.className =
									'avpvh-pswp-subject-tags-section';
								loose.appendChild(options);
								container.insertBefore(
									loose,
									container.querySelector(':scope > summary')
										?.nextSibling ?? null
								);
								return;
							}
							section.appendChild(options);
							container.appendChild(section);
						}
					);
					subjectTagsList.appendChild(subjectStatus);

					const personTagsList = document.createElement('ul');
					personTagsList.className = 'avpvh-pswp-person-tags-list';
					const personSearch = document.createElement('input');
					personSearch.type = 'search';
					personSearch.className = 'avpvh-pswp-person-search';
					personSearch.placeholder = 'Persoon zoeken om te taggen…';
					personSearch.autocomplete = 'off';
					const personResults = document.createElement('ul');
					personResults.className = 'avpvh-pswp-person-results';
					const personTagsHeading = document.createElement('div');
					personTagsHeading.className =
						'avpvh-pswp-subject-tags-heading';
					personTagsHeading.textContent = 'Personen';
					const personTagsSection = document.createElement('div');
					personTagsSection.className = 'avpvh-pswp-person-tags';
					personTagsSection.appendChild(personTagsHeading);
					// Who's already tagged on this photo, above the search.
					const taggedLabel = document.createElement('div');
					taggedLabel.className = 'avpvh-pswp-tagged-label';
					personTagsSection.appendChild(taggedLabel);
					personTagsSection.appendChild(personTagsList);
					// "Jan getagd" / an error, after picking a name.
					const personStatus = document.createElement('div');
					personStatus.className = 'avpvh-pswp-person-status';
					let personStatusTimer: ReturnType<
						typeof setTimeout
					> | null = null;
					const showPersonStatus = (
						message: string,
						failed: boolean
					): void => {
						personStatus.textContent = message;
						personStatus.classList.toggle('failed', failed);
						if (personStatusTimer !== null) {
							clearTimeout(personStatusTimer);
						}
						personStatusTimer = setTimeout(() => {
							personStatus.textContent = '';
						}, 4000);
					};
					const personScopes = document.createElement('div');
					personScopes.className = 'avpvh-pswp-person-scopes';
					personTagsSection.appendChild(personScopes);
					personTagsSection.appendChild(personSearch);
					personTagsSection.appendChild(personStatus);
					personTagsSection.appendChild(personResults);
					// People already tagged on the current photo (see
					// Shortcode.personKey()), so the search doesn't offer
					// them again.
					let taggedPersonKeys = new Set<string>();

					// Reactions: two independent, separately-countable groups
					// (liking the subject vs. flagging technical quality —
					// see Photo_Tags::REACTIONS), rendered the same way as
					// the subject-tags rubrieken above.
					const reactionsSection = document.createElement('div');
					reactionsSection.className = 'avpvh-pswp-reactions';
					// Who liked the photo (the top-bar 👍 button's own list).
					const likedBy = document.createElement('div');
					likedBy.className = 'avpvh-pswp-liked-by';
					reactionsSection.appendChild(likedBy);
					Object.keys(avpvhShortcodeLocalize.reactions).forEach(
						(group) => {
							if (Shortcode.isLikeGroup(group)) {
								return;
							}
							// Each group (Kwaliteit, Zorgen) is its own top-level,
							// collapsible section of the panel, next to "Tags".
							const section = document.createElement('details');
							section.className =
								'avpvh-pswp-subject-tags-parent avpvh-pswp-top';
							rememberOpen(section, `top:${group}`);
							const summary = document.createElement('summary');
							summary.textContent =
								group.charAt(0).toUpperCase() + group.slice(1);
							section.appendChild(summary);

							const row = document.createElement('div');
							row.className = 'avpvh-pswp-reactions-group';
							row.dataset['group'] = group;
							section.appendChild(row);
							reactionsSection.appendChild(section);
						}
					);

					// Comments: belong to the photo as a whole, not to any one tag.
					const commentsSection = document.createElement('div');
					commentsSection.className = 'avpvh-pswp-comments';
					const commentsList = document.createElement('ul');
					commentsList.className = 'avpvh-pswp-comments-list';
					const commentInput = document.createElement('textarea');
					commentInput.className = 'avpvh-pswp-comment-input';
					commentInput.placeholder = 'Reactie toevoegen…';
					const commentSubmit = document.createElement('button');
					commentSubmit.type = 'button';
					commentSubmit.className = 'avpvh-pswp-comment-submit';
					commentSubmit.textContent = 'Plaatsen';
					commentsSection.appendChild(commentsList);
					commentsSection.appendChild(commentInput);
					commentsSection.appendChild(commentSubmit);

					// Persons go first under "Wie"; the folder's place and year
					// first under "Waar" and "Wanneer".
					const placeFirst = (
						key: string,
						element: HTMLElement
					): void => {
						const section = pathSections.get(key);
						if (section === undefined) {
							tagsPanel.appendChild(element);
							return;
						}
						section.insertBefore(
							element,
							section.querySelector(':scope > summary')
								?.nextSibling ?? null
						);
					};
					// Top level of the panel: Tags · Kwaliteit · Zorgen · Opmerkingen.
					const tagsTop = document.createElement('details');
					tagsTop.className =
						'avpvh-pswp-subject-tags-parent avpvh-pswp-top';
					rememberOpen(tagsTop, 'top:tags');
					const tagsTopSummary = document.createElement('summary');
					tagsTopSummary.textContent = 'Tags';
					tagsTop.append(tagsTopSummary, subjectTagsList);
					tagsPanel.appendChild(tagsTop);
					placeFirst('Wie', personTagsSection);
					placeFirst('Waar', placeBlock);
					placeFirst('Wanneer', folderYear);
					addSubjectTagSearch(subjectTagsList);
					tagsPanel.appendChild(reactionsSection);
					const commentsTop = document.createElement('details');
					commentsTop.className =
						'avpvh-pswp-subject-tags-parent avpvh-pswp-top';
					rememberOpen(commentsTop, 'top:comments');
					const commentsSummary = document.createElement('summary');
					commentsSummary.textContent = 'Opmerkingen';
					commentsTop.append(commentsSummary, commentsSection);
					tagsPanel.appendChild(commentsTop);

					refreshTagsPanel = (): void => {
						if (exclusionFileId === '') {
							return;
						}
						// The pool of PHP workers is small: drop the requests
						// for a photo you've already left, so this one's
						// don't queue behind them.
						panelRequests?.abort();
						panelRequests = new AbortController();
						const { signal } = panelRequests;
						refreshPlace(signal);
						const fileId = exclusionFileId;
						void fetchSubjectTags(
							avpvhShortcodeLocalize.subject_tags_url,
							avpvhShortcodeLocalize.rest_nonce,
							fileId,
							signal
						)
							.then((state) => {
								if (exclusionFileId !== fileId) {
									return;
								}
								subjectState = state;
								applySubjectState();
								setSubjectLoading(false);
							})
							.catch((error: unknown) => {
								if (
									exclusionFileId !== fileId ||
									signal.aborted
								) {
									return;
								}
								// Stay locked: the boxes don't show this photo.
								showSubjectError(
									'Tags laden mislukt' +
										(error instanceof Error
											? ` (${error.message})`
											: '')
								);
							});

						void PhotoTagger.listTags(fileId).then((tags) => {
							if (exclusionFileId !== fileId) {
								return;
							}
							personTagsList.innerHTML = '';
							taggedLabel.textContent =
								tags.length > 0
									? 'Op deze foto:'
									: 'Nog niemand getagd op deze foto';
							// The collapsed "Wie" header shows who's tagged too.
							const wieSummary = pathSections
								.get('Wie')
								?.querySelector<HTMLElement>(
									':scope > summary'
								);
							if (
								wieSummary !== undefined &&
								wieSummary !== null
							) {
								let chosen =
									wieSummary.querySelector<HTMLElement>(
										'.avpvh-pswp-subject-tags-chosen'
									);
								if (chosen === null) {
									chosen = document.createElement('span');
									chosen.className =
										'avpvh-pswp-subject-tags-chosen';
									wieSummary.appendChild(chosen);
								}
								chosen.textContent =
									tags.length > 0
										? ' · ' +
											tags
												.map((tag) => tag.member_name)
												.join(', ')
										: '';
							}
							// The search leaves out only persons you tagged
							// yourself; others' tags can be confirmed from it.
							taggedPersonKeys = new Set(
								tags
									.filter((tag) => tag.mine)
									.map((tag) =>
										Shortcode.personKey({
											id: tag.member_id,
											name: tag.member_name,
										})
									)
							);
							// The recent list's check marks follow this photo.
							redrawPersonResults();
							tags.forEach((tag) => {
								const li = document.createElement('li');
								if (tag.mine) {
									li.classList.add('mine');
								}
								const nameSpan = document.createElement('span');
								nameSpan.textContent =
									tag.votes > 1
										? `${tag.member_name} ×${String(tag.votes)}`
										: tag.member_name;
								li.title = `Getagd door ${tag.tagged_by || 'onbekend'} (sinds ${tag.tagged_at.slice(0, 10)})`;
								li.appendChild(nameSpan);
								const actions = document.createElement('span');
								actions.className =
									'avpvh-pswp-person-tag-actions';
								const addAction = (
									text: string,
									title: string,
									run: () => Promise<boolean>
								): void => {
									const button =
										document.createElement('button');
									button.type = 'button';
									button.className =
										'avpvh-pswp-person-tag-action';
									button.textContent = text;
									button.title = title;
									button.addEventListener('click', (e) => {
										e.stopPropagation();
										void run().then((done) => {
											if (!done) {
												showPersonStatus(
													'Dat is niet gelukt',
													true
												);
											}
											refreshTagsPanel();
										});
									});
									actions.appendChild(button);
								};
								// A tag is a vote: confirm someone else's, or
								// withdraw your own; admins can remove it for all.
								if (tag.mine) {
									addAction(
										'×',
										'Mijn tag intrekken',
										async () =>
											this.photoTagger.deleteTag(
												fileId,
												tag.tag_key,
												false
											)
									);
								} else {
									addAction(
										'+1',
										'Ik zie deze persoon ook',
										async () =>
											this.photoTagger.addTag(
												fileId,
												tag.member_id,
												undefined,
												tag.member_id > 0
													? ''
													: tag.member_name
											)
									);
								}
								if (
									canRemoveTags &&
									tag.votes > (tag.mine ? 1 : 0)
								) {
									addAction(
										'🗑',
										'Tag voor iedereen verwijderen',
										async () =>
											this.photoTagger.deleteTag(
												fileId,
												tag.tag_key,
												true
											)
									);
								}
								li.appendChild(actions);
								personTagsList.appendChild(li);
							});
						});

						void PhotoTagger.listReactions(fileId).then(
							(reactions: Array<ReactionData>) => {
								if (exclusionFileId !== fileId) {
									return;
								}
								Object.entries(
									avpvhShortcodeLocalize.reactions
								).forEach(([group, slugs]) => {
									if (Shortcode.isLikeGroup(group)) {
										return;
									}
									const row =
										reactionsSection.querySelector<HTMLElement>(
											`.avpvh-pswp-reactions-group[data-group="${group}"]`
										);
									if (!row) {
										return;
									}
									row.innerHTML = '';
									Object.entries(slugs).forEach(
										([slug, label]) => {
											const match = reactions.find(
												(r) => r.slug === slug
											);
											const btn =
												document.createElement(
													'button'
												);
											btn.type = 'button';
											btn.className =
												'avpvh-pswp-reaction-badge';
											if (match?.mine === true) {
												btn.classList.add('active');
											}
											btn.textContent =
												undefined !== match &&
												match.count > 0
													? `${label} (${String(match.count)})`
													: label;
											btn.addEventListener(
												'click',
												(e) => {
													e.stopPropagation();
													void PhotoTagger.addReaction(
														fileId,
														slug
													).then(refreshTagsPanel);
												}
											);
											row.appendChild(btn);
										}
									);
								});
							}
						);

						void PhotoTagger.listComments(fileId).then(
							(comments: Array<CommentData>) => {
								if (exclusionFileId !== fileId) {
									return;
								}
								commentsList.innerHTML = '';
								comments.forEach((comment) => {
									const li = document.createElement('li');
									const author =
										document.createElement('span');
									author.className =
										'avpvh-pswp-comment-author';
									author.textContent = comment.user_name;
									const text = document.createElement('span');
									text.className = 'avpvh-pswp-comment-text';
									text.textContent = comment.text;
									li.appendChild(author);
									li.appendChild(text);
									commentsList.appendChild(li);
								});
							}
						);
					};

					// Person tagging: type (part of) a name, click it. Suggests
					// the matching activity's participants first (see
					// PhotoTagger.getCandidates()) but searches the whole
					// membership, so anyone can be tagged. No position on the
					// photo is needed — the tag is just "this person is in it".
					// Which persons the list offers (see PhotoTagger.getTagContext()):
					// the dig's participants, the members in the photo's year,
					// the archaeologists, everyone but visitors, or everyone.
					// Persons born after the photo's year are never offered.
					type PersonScope =
						| 'all'
						| 'archaeologists'
						| 'members'
						| 'noVisitors'
						| 'participants';
					// Read when needed: the persons list loads asynchronously.
					const visitorIds = (): Set<number> =>
						new Set(
							this.photoTagger
								.getMembersForDropdown()
								.filter((member) => member.status === 'visitor')
								.map((member) => member.id)
						);
					let contextFolderId: string | null = null;
					let tagContext: TagContext | null = null;
					let personScope: PersonScope = 'all';
					let scopeChosenByViewer = false;
					const scopePool = (
						scope: PersonScope
					): Array<{ id: number; name: string }> => {
						if (tagContext === null) {
							return this.photoTagger.getMembersForDropdown();
						}
						const context = tagContext;
						const visitors = visitorIds();
						const everyone = Shortcode.mergeMembers(
							context.participants,
							this.photoTagger.getMembersForDropdown()
						);
						const pool =
							scope === 'participants'
								? context.participants
								: everyone.filter(
										(person) =>
											scope === 'all' ||
											(scope === 'members' &&
												context.membersThen.has(
													person.id
												)) ||
											(scope === 'archaeologists' &&
												context.archaeologists.has(
													person.id
												)) ||
											(scope === 'noVisitors' &&
												!visitors.has(person.id))
									);
						return pool.filter(
							(person) => !context.bornAfter.has(person.id)
						);
					};
					const renderPersonScopes = (): void => {
						personScopes.innerHTML = '';
						const scopes: Array<[PersonScope, string]> = [
							['participants', 'Deelnemers'],
							[
								'members',
								tagContext?.year !== null &&
								tagContext?.year !== undefined
									? `Leden ${String(tagContext.year)}`
									: 'Leden',
							],
							['archaeologists', 'Archeologen'],
							['noVisitors', 'Zonder bezoekers'],
							['all', 'Iedereen'],
						];
						scopes.forEach(([scope, label]) => {
							const count = scopePool(scope).length;
							if (
								scope !== 'all' &&
								scope !== 'noVisitors' &&
								count === 0
							) {
								return;
							}
							const button = document.createElement('button');
							button.type = 'button';
							button.textContent =
								scope === 'all' || scope === 'noVisitors'
									? label
									: `${label} (${String(count)})`;
							button.dataset['scope'] = scope;
							button.classList.toggle(
								'active',
								scope === personScope
							);
							personScopes.appendChild(button);
						});
					};
					const loadPersonCandidates = async (): Promise<void> => {
						if (contextFolderId === exclusionFolderId) {
							return;
						}
						const folderId = exclusionFolderId;
						const context =
							await PhotoTagger.getTagContext(folderId);
						contextFolderId = folderId;
						tagContext = context;
						showFolderFacts(context);
						// Default to the narrowest list that has anyone in it,
						// unless the viewer picked one that still does.
						if (
							!scopeChosenByViewer ||
							scopePool(personScope).length === 0
						) {
							personScope =
								(
									[
										'participants',
										'members',
									] as Array<PersonScope>
								).find(
									(scope) => scopePool(scope).length > 0
								) ?? 'all';
						}
						renderPersonScopes();
					};
					const renderPersonResults = (): void => {
						personResults.innerHTML = '';
						const query = personSearch.value.trim();
						const untagged = (person: {
							id: number;
							name: string;
						}): boolean =>
							!taggedPersonKeys.has(
								Shortcode.personKey(person)
							) &&
							!(tagContext?.bornAfter.has(person.id) ?? false);
						// The persons this viewer tagged most recently come
						// first: listed on their own before anything is typed,
						// and ranked first among equally good matches after.
						// The recent list keeps persons already tagged here (shown
						// with ✓; clicking withdraws your tag), so tagging a
						// series of photos is a matter of ticking names.
						const recentAll = Shortcode.recentPersons(
							this.photoTagger.getMembersForDropdown()
						).filter(
							(person) =>
								!(tagContext?.bornAfter.has(person.id) ?? false)
						);
						const recent = recentAll.filter(untagged);
						const pool = scopePool(personScope).filter(untagged);
						const matches =
							query === ''
								? pool
										.filter(
											(person) =>
												!recentAll.some(
													(other) =>
														Shortcode.personKey(
															other
														) ===
														Shortcode.personKey(
															person
														)
												)
										)
										.slice(0, 8)
								: // Typing searches everyone (bar those born after the
									// photo's year); recent persons and the chosen
									// list (participants, members that year…) rank
									// first among equally good matches.
									searchPeople(
										query,
										Shortcode.mergeMembers(
											recent,
											Shortcode.mergeMembers(
												pool,
												scopePool('all').filter(
													untagged
												)
											)
										)
									).slice(0, 8);
						const addHeading = (text: string): void => {
							const li = document.createElement('li');
							li.className = 'avpvh-pswp-person-results-heading';
							li.textContent = text;
							personResults.appendChild(li);
						};
						const addPick = (
							person: { id: number; name: string },
							label: string,
							tagged = false
						): void => {
							const li = document.createElement('li');
							const pick = document.createElement('button');
							pick.type = 'button';
							pick.textContent = label;
							pick.dataset['personId'] = String(person.id);
							pick.dataset['personName'] = person.name;
							if (tagged) {
								pick.dataset['tagged'] = '1';
								pick.classList.add('tagged');
								pick.title =
									'Getagd op deze foto — klik om je tag in te trekken';
							}
							li.appendChild(pick);
							personResults.appendChild(li);
						};
						if (query === '' && recentAll.length > 0) {
							addHeading('Recent gebruikt');
							recentAll.slice(0, 6).forEach((person) => {
								const tagged = taggedPersonKeys.has(
									Shortcode.personKey(person)
								);
								addPick(person, person.name, tagged);
							});
							if (matches.length > 0) {
								addHeading('Suggesties');
							}
						}
						const visitors = visitorIds();
						matches.forEach((person) => {
							addPick(
								person,
								visitors.has(person.id)
									? `${person.name} (bezoeker)`
									: person.name
							);
						});
						// Not everyone in a photo is in the persons list: offer
						// the typed name itself unless it's already an exact hit.
						const exact = matches.some(
							(person) =>
								person.name.toLowerCase() ===
								query.toLowerCase()
						);
						if (query.length >= 3 && !exact) {
							addPick(
								{ id: 0, name: query },
								`+ "${query}" taggen (niet in personenlijst)`
							);
						}
					};
					// Persons whose tag is being saved or withdrawn right now:
					// further clicks on them are ignored until that's done.
					const busyKeys = new Set<string>();
					const tagPerson = (person: {
						id: number;
						name: string;
					}): void => {
						if (
							exclusionFileId === '' ||
							busyKeys.has(Shortcode.personKey(person))
						) {
							return;
						}
						busyKeys.add(Shortcode.personKey(person));
						personSearch.value = '';
						const key = Shortcode.personKey(person);
						taggedPersonKeys.add(key);
						Shortcode.rememberPerson(person);
						renderPersonResults();
						// Show the name straight away; the list is redrawn
						// from the server once saved.
						const pending = document.createElement('li');
						pending.className = 'pending';
						pending.textContent = `${person.name} (opslaan…)`;
						personTagsList.appendChild(pending);
						taggedLabel.textContent = 'Op deze foto:';
						void this.photoTagger
							.addTag(
								exclusionFileId,
								person.id,
								undefined,
								person.id > 0 ? '' : person.name
							)
							.then((saved) => {
								busyKeys.delete(key);
								if (saved) {
									showPersonStatus(
										`${person.name} getagd`,
										false
									);
								} else {
									taggedPersonKeys.delete(key);
									showPersonStatus(
										`${person.name} taggen is mislukt`,
										true
									);
								}
								refreshTagsPanel();
							});
					};
					personScopes.addEventListener('click', (e) => {
						e.stopPropagation();
						const button =
							e.target instanceof Element
								? e.target.closest<HTMLElement>('[data-scope]')
								: null;
						if (button === null) {
							return;
						}
						personScope = button.dataset['scope'] as PersonScope;
						scopeChosenByViewer = true;
						renderPersonScopes();
						renderPersonResults();
					});
					redrawPersonResults = renderPersonResults;
					// Withdraws your own tag of a person on this photo.
					const untagPerson = (person: {
						id: number;
						name: string;
					}): void => {
						const key = Shortcode.personKey(person);
						if (exclusionFileId === '' || busyKeys.has(key)) {
							return;
						}
						busyKeys.add(key);
						taggedPersonKeys.delete(key);
						renderPersonResults();
						void this.photoTagger
							.deleteTag(
								exclusionFileId,
								person.id > 0
									? String(person.id)
									: `name:${person.name.trim().replace(/\s+/g, ' ').toLowerCase()}`,
								false
							)
							.then((done) => {
								busyKeys.delete(key);
								showPersonStatus(
									done
										? `${person.name} niet meer getagd`
										: `${person.name} loshalen is mislukt`,
									!done
								);
								refreshTagsPanel();
							});
					};
					personResults.addEventListener('click', (e) => {
						e.stopPropagation();
						const pick =
							e.target instanceof Element
								? e.target.closest<HTMLElement>(
										'[data-person-id]'
									)
								: null;
						if (pick === null) {
							return;
						}
						const person = {
							id: Number(pick.dataset['personId']),
							name: pick.dataset['personName'] ?? '',
						};
						if (pick.dataset['tagged'] === '1') {
							untagPerson(person);
						} else {
							tagPerson(person);
						}
					});
					personSearch.addEventListener('input', renderPersonResults);
					personSearch.addEventListener('keydown', (e) => {
						if (e.key !== 'Enter') {
							return;
						}
						e.preventDefault();
						const first =
							personResults.querySelector<HTMLButtonElement>(
								'button'
							);
						first?.click();
					});
					// Keep typing in the panel (names, comments) from reaching
					// PhotoSwipe's document-level keyboard shortcuts (arrows
					// change slide, Escape closes).
					tagsPanel.addEventListener('keydown', (e) => {
						e.stopPropagation();
					});

					onTagsBarClick = (): void => {
						const opening = tagsPanel.style.display === 'none';
						tagsPanel.style.display = opening ? '' : 'none';
						syncPhotoInset();
						if (opening) {
							refreshTagsPanel();
							void loadPersonCandidates().then(
								renderPersonResults
							);
						}
					};

					// Liking: the top-bar 👍 button, or a right-click anywhere on
					// the photo. Both toggle the "like" reaction for the current
					// user and show the total count.
					const refreshLike = (): void => {
						const button = likeBarButton;
						if (button === null || exclusionFileId === '') {
							return;
						}
						const fileId = exclusionFileId;
						void PhotoTagger.listReactions(fileId).then(
							(reactions) => {
								if (exclusionFileId !== fileId) {
									return;
								}
								const like = reactions.find(
									(r) => r.slug === Shortcode.LIKE_SLUG
								);
								button.innerHTML = Shortcode.likeButtonHtml(
									like?.count ?? 0
								);
								button.classList.toggle(
									'avpvh-liked',
									like?.mine === true
								);
								const likers = Shortcode.likersText(
									like?.names ?? [],
									like?.count ?? 0
								);
								button.title =
									likers === ''
										? 'Leuke foto (of rechtsklik op de foto)'
										: `Leuk gevonden door: ${likers}`;
								likedBy.textContent =
									likers === ''
										? ''
										: `👍 Leuk gevonden door: ${likers}`;
							}
						);
					};
					onLikeBarClick = (): void => {
						if (exclusionFileId === '') {
							return;
						}
						likeBarButton?.classList.toggle('avpvh-liked');
						void PhotoTagger.addReaction(
							exclusionFileId,
							Shortcode.LIKE_SLUG
						).then(refreshLike);
					};
					if ('' !== avpvhShortcodeLocalize.rest_nonce) {
						this.toggleLightboxLike = onLikeBarClick;
					}
					onLikeBarInit = refreshLike;

					commentSubmit.addEventListener('click', (e) => {
						e.stopPropagation();
						const text = commentInput.value.trim();
						if (exclusionFileId === '' || text === '') {
							return;
						}
						const fileId = exclusionFileId;
						commentInput.value = '';
						void PhotoTagger.addComment(fileId, text).then(
							refreshTagsPanel
						);
					});

					instance.element?.appendChild(tagsPanel);
					// Looks up (and displays, if found) the current slide's cached EXIF
					// date. Split out of update() so it can also be called from the
					// visibilitychange listener below — switching back to this browser
					// tab doesn't fire PhotoSwipe's 'change'/'loadComplete' events, so
					// without this a date cached in the meantime (e.g. by opening the
					// photo in the EXIF Inspector in another tab) would never appear
					// until the viewer actually navigated to a different slide and back.
					const refreshOriginalDate = (): void => {
						const slideEl = instance.currSlide?.data.element;
						const fileId =
							slideEl instanceof HTMLElement
								? (slideEl.dataset['avpvhId'] ?? '')
								: '';
						const folderId =
							slideEl instanceof HTMLElement
								? (slideEl.dataset['avpvhFolderId'] ?? '')
								: '';
						if (fileId === '') {
							return;
						}
						void Shortcode.loadExifOriginalDate(
							fileId,
							folderId
						).then((originalDatetime) => {
							if (
								originalDatetime === null ||
								instance.currSlide?.data.element !== slideEl
							) {
								return;
							}
							const formatted =
								Shortcode.formatExifDate(originalDatetime);
							if (formatted === '') {
								return;
							}
							originalDateEl.textContent = formatted;
							originalDateEl.style.display = '';
						});
					};
					const onVisibilityChange = (): void => {
						if ('visible' === document.visibilityState) {
							refreshOriginalDate();
						}
					};
					document.addEventListener(
						'visibilitychange',
						onVisibilityChange
					);
					instance.on('close', () => {
						document.removeEventListener(
							'visibilitychange',
							onVisibilityChange
						);
					});
					const update = (): void => {
						pendingExifLoad = null;
						const slideEl = instance.currSlide?.data.element;
						const fullPath =
							slideEl instanceof HTMLElement
								? (slideEl.dataset['avpvhFullpath'] ?? '')
								: '';
						let exifStr =
							slideEl instanceof HTMLElement
								? (slideEl.dataset['avpvhExif'] ?? '')
								: '';
						let displayedWidth = 0;
						let displayedHeight = 0;
						// Always append pixel dimensions when known and non-zero.
						if (slideEl instanceof HTMLElement) {
							const loadedWidth = Number.parseInt(
								slideEl.dataset['avpvhLoadedWidth'] ?? '0',
								10
							);
							const loadedHeight = Number.parseInt(
								slideEl.dataset['avpvhLoadedHeight'] ?? '0',
								10
							);
							const hasLoadedDimensions =
								loadedWidth > 0 && loadedHeight > 0;
							const w = hasLoadedDimensions
								? loadedWidth
								: Number.parseInt(
										slideEl.dataset['pswpWidth'] ?? '0',
										10
									);
							const h = hasLoadedDimensions
								? loadedHeight
								: Number.parseInt(
										slideEl.dataset['pswpHeight'] ?? '0',
										10
									);
							if (w > 0 && h > 0) {
								const orientation =
									Shortcode.readSlideOrientation(slideEl);
								const swapsAxes =
									hasLoadedDimensions &&
									(orientation.rotation === 90 ||
										orientation.rotation === 270);
								displayedWidth = swapsAxes ? h : w;
								displayedHeight = swapsAxes ? w : h;
								const dim =
									String(displayedWidth) +
									' × ' +
									String(displayedHeight) +
									' px';
								exifStr =
									exifStr !== ''
										? exifStr + ' · ' + dim
										: dim;
							}
						}
						pathLine.textContent = fullPath;
						exifText.textContent = exifStr;
						const { rotation, hFlip, vFlip } =
							Shortcode.readSlideOrientation(
								slideEl instanceof HTMLElement
									? slideEl
									: undefined
							);
						const hasCorrection =
							slideEl instanceof HTMLElement &&
							'1' === slideEl.dataset['avpvhHasCorrection'];
						orientationIcon.innerHTML = '';
						orientationIcon.style.display = 'none';
						if (hasCorrection) {
							orientationIcon.innerHTML =
								renderCorrectionOrientationChain(
									rotation,
									hFlip,
									vFlip,
									displayedHeight > displayedWidth,
									24
								);
							orientationIcon.title =
								'Handmatige oriëntatiecorrectie';
							orientationIcon.style.display = '';
						}
						exifLine.style.display = '';
						originalDateEl.style.display = 'none';
						const fileId =
							slideEl instanceof HTMLElement
								? (slideEl.dataset['avpvhId'] ?? '')
								: '';
						exclusionFileId = fileId;
						exclusionFolderId =
							slideEl instanceof HTMLElement
								? (slideEl.dataset['avpvhFolderId'] ?? '')
								: '';
						exclusionMimeType =
							slideEl instanceof HTMLElement
								? (slideEl.dataset['avpvhVideoMime'] ??
									'image/*')
								: 'image/*';
						exclusionPanel.style.display = 'none';
						setExclusionStatus('', false);
						exclusionButton.style.display =
							fileId !== '' &&
							'true' === avpvhShortcodeLocalize.can_exclude_photos
								? ''
								: 'none';
						if (fileId !== panelFileId) {
							panelFileId = fileId;
							panelRequests?.abort();
							personSearch.value = '';
							// Forget the previous photo's persons straight away, so
							// nothing of it shows until this photo's tags arrive.
							taggedPersonKeys = new Set();
							personTagsList.innerHTML = '';
							taggedLabel.textContent = 'Laden…';
							// Same for the subject tags and the place.
							subjectState = { tags: [], details: {} };
							applySubjectState();
							setSubjectLoading(true);
							placeState = {
								...placeState,
								place: '',
								by: '',
								at: '',
							};
							renderPlace();
							// The like loads after a pause; until then don't
							// show the previous photo's.
							if (likeBarButton !== null) {
								likeBarButton.innerHTML =
									Shortcode.likeButtonHtml(0);
								likeBarButton.classList.remove('avpvh-liked');
							}
							likedBy.textContent = '';
							if (tagsPanel.style.display !== 'none') {
								renderPersonResults();
								// Wait until you stop on a photo: scrolling past
								// ten photos shouldn't fire ten rounds of requests.
								window.clearTimeout(panelRefreshTimer);
								panelRefreshTimer = window.setTimeout(() => {
									refreshTagsPanel();
									void loadPersonCandidates().then(
										renderPersonResults
									);
								}, 300);
							}
						}
						for (const button of [tagsBarButton, likeBarButton]) {
							if (button !== null) {
								button.style.display =
									fileId !== '' ? '' : 'none';
							}
						}
						// Also after you stop on the photo (see above).
						window.clearTimeout(slideSettleTimer);
						slideSettleTimer = window.setTimeout(() => {
							refreshLike();
							refreshOriginalDate();
						}, 300);
						if (!hasCorrection && fileId !== '') {
							const orientationSlideEl = slideEl;
							const portrait = displayedHeight > displayedWidth;
							pendingExifLoad = (): void => {
								pendingExifLoad = null;
								void Shortcode.loadExifOrientation(fileId).then(
									(exifOrientation) => {
										if (
											exifOrientation === null ||
											instance.currSlide?.data.element !==
												orientationSlideEl
										) {
											return;
										}
										orientationIcon.innerHTML =
											renderExifOrientationChain(
												exifOrientation,
												portrait,
												24
											);
										orientationIcon.title = `EXIF Orientation ${String(exifOrientation)}`;
										orientationIcon.style.display = '';
									}
								);
							};
						}
						if (
							fullPath !== '' &&
							avpvhShortcodeLocalize.is_admin === 'true'
						) {
							const adminBase =
								avpvhShortcodeLocalize.ajax_url.replace(
									'admin-ajax.php',
									'admin.php'
								);
							localStorage.setItem(
								'avpvh_exif_inspector_last_path',
								fullPath
							);
							exifInspectorLink.href =
								adminBase +
								'?page=avpvh_exif_inspector' +
								(fileId !== ''
									? '&avpvh_file_id=' + fileId
									: '');
							exifInspectorLink.style.display = '';
						} else {
							exifInspectorLink.style.display = 'none';
						}
						if (
							fileId !== '' &&
							avpvhShortcodeLocalize.is_admin === 'true'
						) {
							driveLink.href =
								'https://drive.google.com/file/d/' +
								fileId +
								'/view';
							driveLink.style.display = '';
							driveCopyButton.style.display = '';
						} else {
							driveLink.style.display = 'none';
							driveCopyButton.style.display = 'none';
						}
					};
					instance.on('change', update);
					instance.on(
						'loadComplete',
						({ slide, isError: loadFailed }) => {
							if (
								true !== loadFailed &&
								slide === instance.currSlide
							) {
								update();
							}
						}
					);
					el.addEventListener('click', () => {
						const text = pathLine.textContent;
						void navigator.clipboard.writeText(text).then(() => {
							const original = pathLine.textContent;
							pathLine.textContent = 'Gekopieerd!';
							setTimeout(() => {
								pathLine.textContent = original;
							}, 1200);
						});
					});
					update();
				},
			});
			registerDigCaption(pswp, avpvhShortcodeLocalize.ajax_url);
			// Tagging and liking need a logged-in user (the AJAX handlers are
			// wp_ajax_-only), so don't offer the buttons to anyone else.
			if ('' !== avpvhShortcodeLocalize.rest_nonce) {
				pswp.ui?.registerElement({
					name: 'avpvh-tag',
					title: 'Taggen',
					order: 15,
					isButton: true,
					html: '<svg class="pswp__icn" viewBox="-4 -4 32 32" width="32" height="32" aria-hidden="true"><path d="M17.63 5.84C17.27 5.33 16.67 5 16 5L5 5c-1.1 0-2 .89-2 2v10c0 1.1.9 2 2 2h11c.67 0 1.27-.33 1.63-.84L22 12l-4.37-6.16z"/></svg>',
					onInit: (el) => {
						tagsBarButton = el;
					},
					onClick: () => {
						onTagsBarClick();
					},
				});
				pswp.ui?.registerElement({
					name: 'avpvh-like',
					title: 'Leuke foto (of rechtsklik op de foto)',
					order: 16,
					isButton: true,
					html: Shortcode.likeButtonHtml(0),
					onInit: (el) => {
						likeBarButton = el;
						onLikeBarInit();
					},
					onClick: () => {
						onLikeBarClick();
					},
				});
			}
		});

		lightbox.on('change', () => {
			const pswp = lightbox.pswp;
			if (pswp === undefined) {
				return;
			}
			this.onLightboxNodeChange(pswp);
			const slideEl = pswp.currSlide?.data.element;
			if (slideEl instanceof HTMLAnchorElement) {
				// Page first: its URL (QueryParameter.add) has no hash, so
				// setting the photo's #id after it keeps both, and a reload
				// reopens this photo.
				if (slideEl.isConnected) {
					this.onLightboxNavigation($(slideEl));
				}
				const id = slideEl.dataset['avpvhId'];
				if (id !== undefined && '' !== id) {
					history.replaceState(history.state, '', '#' + id);
				}
			}
		});

		// PhotoSwipe never emits 'open'; use 'afterInit' (fires at the end of
		// pswp.init(), after the DOM and data source are ready but before the
		// opening animation). The initial 'change' event fires during pswp.init()
		// before 'afterInit', so we call onLightboxNodeChange explicitly here to
		// trigger the preload check for the opening position.
		lightbox.on('afterInit', () => {
			const pswp = lightbox.pswp;
			if (pswp !== undefined) {
				void this.acquireScreenWakeLock();
				this.initLightboxNode(pswp, pswp.currIndex);
				this.onLightboxNodeChange(pswp);
				// Register our counter override AFTER afterInit — by this point all
				// UIElement onInit callbacks (including the built-in counter) have
				// already added their 'change' listeners. Ours runs last and wins,
				// showing the per-folder local index instead of the global position.
				pswp.on('change', () => {
					if (this.slideNodes.length === 0) {
						return;
					}
					const { node, localIndex } = this.getNodeForIndex(
						pswp.currIndex
					);
					Shortcode.updateNodeCounter(pswp, node, localIndex);
					if (pswp.currSlide !== undefined) {
						Shortcode.syncSlideNaturalDimensions(pswp.currSlide);
					}
					Shortcode.applySlideRotation(pswp);
				});
				pswp.on('loadComplete', ({ slide }) => {
					if (slide === pswp.currSlide) {
						Shortcode.applySlideRotation(pswp);
					}
				});
				// The opening slide's own 'loadComplete'/'change' can fire before the
				// listeners above are registered (see comment above) — apply the
				// rotation/flip correction directly so it isn't skipped.
				Shortcode.applySlideRotation(pswp);
				// With loop:false PhotoSwipe rubber-bands at boundaries — no 'change'
				// event fires. Detect boundary swipes via touchstart/touchend.
				const onTouchStart = (e: TouchEvent): void => {
					if (e.touches.length === 1) {
						this.lightboxTouchStartX = e.touches[0].clientX;
						this.lightboxTouchStartIndex = pswp.currIndex;
					}
				};
				const onTouchEnd = (e: TouchEvent): void => {
					if (e.changedTouches.length !== 1 || !pswp.isOpen) {
						return;
					}
					const dx =
						e.changedTouches[0].clientX - this.lightboxTouchStartX;
					if (dx > 50 && this.lightboxTouchStartIndex === 0) {
						this.prevBoundary(pswp);
					} else if (
						dx < -50 &&
						this.lightboxTouchStartIndex === pswp.currIndex &&
						pswp.currIndex === pswp.getNumItems() - 1
					) {
						this.nextBoundary(pswp);
					}
				};
				document.addEventListener('touchstart', onTouchStart, {
					passive: true,
				});
				document.addEventListener('touchend', onTouchEnd, {
					passive: true,
				});
				let slideshowWasRunning = false;
				const onVisibilityChange = (): void => {
					if (document.hidden) {
						slideshowWasRunning = this.slideshowTimer !== null;
						if (this.slideshowTimer !== null) {
							clearTimeout(this.slideshowTimer);
							this.slideshowTimer = null;
						}
					} else {
						void this.acquireScreenWakeLock();
						if (slideshowWasRunning && !this.slideshowPaused) {
							slideshowWasRunning = false;
							this.startSlideshow(pswp);
						}
					}
				};
				document.addEventListener(
					'visibilitychange',
					onVisibilityChange
				);
				pswp.on('close', () => {
					document.removeEventListener('touchstart', onTouchStart);
					document.removeEventListener('touchend', onTouchEnd);
					document.removeEventListener(
						'visibilitychange',
						onVisibilityChange
					);
				});
			}
			const pswpEl = document.querySelector('.pswp');
			if (
				pswpEl instanceof HTMLElement &&
				document.fullscreenEnabled &&
				document.fullscreenElement === null &&
				!Shortcode.nativeFullscreenAddsOwnCloseButton()
			) {
				// PhotoSwipe already sized the slide for the pre-fullscreen viewport
				// (updateSize() runs synchronously during init(), before this handler
				// requests fullscreen). Its own resize listener isn't bound until the
				// opening animation ends, so the resize the browser fires when the
				// fullscreen transition completes can be missed, leaving the photo
				// stuck at the old, smaller viewport size. Force a recalculation once
				// the transition actually finishes.
				const forceUpdateSize = (): void => {
					if (pswp?.isOpen === true) {
						pswp.updateSize(true);
						if (pswp.currSlide) {
							Shortcode.syncSlideNaturalDimensions(
								pswp.currSlide
							);
							Shortcode.applySlideRotation(pswp);
						}
					}
				};

				document.addEventListener('fullscreenchange', forceUpdateSize, {
					once: true,
				});
				document.addEventListener(
					'webkitfullscreenchange',
					forceUpdateSize,
					{
						once: true,
					}
				);

				pswp?.on('openingAnimationEnd', () => {
					forceUpdateSize();
				});

				const speed =
					Number.parseInt(avpvhShortcodeLocalize.preview_speed, 10) ||
					300;
				setTimeout(forceUpdateSize, speed + 100);

				void pswpEl
					.requestFullscreen({ navigationUI: 'hide' })
					.catch(() => {
						/* ignore */
					});
			}
			if (pswpEl instanceof HTMLElement) {
				pswpEl.addEventListener('contextmenu', (e) => {
					const fileId =
						pswp?.currSlide?.data.element?.dataset['avpvhId'];
					if (fileId === undefined || fileId === '') {
						return;
					}
					const target = e.target;
					if (
						target instanceof Element &&
						target.closest(
							'.avpvh-pswp-tags-panel, input, textarea'
						) !== null
					) {
						return;
					}
					// Right-click likes the photo (logged-in users only — see
					// the avpvh-like button). Admins get their EXIF Inspector
					// menu with Shift+right-click instead.
					if (
						!e.shiftKey ||
						avpvhShortcodeLocalize.is_admin !== 'true'
					) {
						if (this.toggleLightboxLike !== null) {
							e.preventDefault();
							this.toggleLightboxLike();
						}
						return;
					}
					e.preventDefault();
					const adminBase = avpvhShortcodeLocalize.ajax_url.replace(
						'admin-ajax.php',
						'admin.php'
					);
					Shortcode.showContextMenu(e.clientX, e.clientY, [
						{
							label: 'Open in EXIF Inspector',
							href:
								adminBase +
								'?page=avpvh_exif_inspector&avpvh_file_id=' +
								fileId,
						},
					]);
				});
				pswp?.on('close', () => {
					Shortcode.hideContextMenu();
				});
			}
		});

		lightbox.on('close', () => {
			this.toggleLightboxLike = null;
			void this.releaseScreenWakeLock();
			this.onLightboxQuit();
			if (this.slideshowTimer !== null) {
				clearTimeout(this.slideshowTimer);
				this.slideshowTimer = null;
			}
			if (this.idleTimer !== null) {
				clearTimeout(this.idleTimer);
				this.idleTimer = null;
			}
			this.rateLimited = false;
			this.slideshowPaused = false;
			this.slideNodes = [];
			this.currentNode = null;
			if ('' !== window.location.hash) {
				history.replaceState(
					history.state,
					'',
					window.location.pathname + window.location.search
				);
			}
			if (document.fullscreenElement !== null) {
				void document.exitFullscreen().catch(() => {
					/* ignore */
				});
			}
		});

		lightbox.on('uiRegister', () => {
			const pswp = lightbox.pswp;
			if (!pswp) {
				return;
			}
			this.setupLightboxBehavior(pswp);
		});
		Shortcode.setupFastStepping(lightbox);

		return lightbox;
	}

	// Every photo shown loads its full size from Google, which refuses
	// images for a while when asked for too many at once. So while the
	// viewer steps quickly through the photos, they only get the grid
	// thumbnail (already in the browser) stretched over the slide; once
	// they stay on a photo for a moment, it and its neighbours load in full.
	private static setupFastStepping(lightbox: PhotoSwipeLightbox): void {
		let lastChangeAt = 0;
		let refreshing = false;
		let settleTimer: ReturnType<typeof setTimeout> | null = null;
		const deferred = new Set<number>();

		// Photos load just before the step's 'change', so this is the time
		// since the previous step.
		lightbox.on('contentLoad', (e) => {
			if (
				!refreshing &&
				'image' === e.content.type &&
				Date.now() - lastChangeAt < Shortcode.FAST_STEP_MS
			) {
				e.preventDefault();
				deferred.add(e.content.index);
				// PhotoSwipe sizes the thumbnail together with the photo element,
				// which a deferred slide doesn't have yet. Unsized, the thumbnail
				// sat at its own small size in the photo's top-left corner instead
				// of filling the photo's (centred) place.
				const content = e.content;
				requestAnimationFrame(() => {
					const slide = content.slide;
					if (slide === undefined) {
						return;
					}
					// currentResolution is 0 until the viewer zooms.
					const zoom =
						slide.currentResolution || slide.zoomLevels.initial;
					if (0 < zoom) {
						content.placeholder?.setDisplayedSize(
							Math.round(slide.width * zoom),
							Math.round(slide.height * zoom)
						);
					}
				});
			}
		});
		const loadDeferred = (): void => {
			const pswp = lightbox.pswp;
			if (pswp === undefined) {
				return;
			}
			refreshing = true;
			[pswp.currIndex, pswp.currIndex + 1, pswp.currIndex - 1]
				.filter((index) => deferred.delete(index))
				.forEach((index) => {
					pswp.refreshSlideContent(index);
				});
			refreshing = false;
		};
		lightbox.on('change', () => {
			if (refreshing) {
				return;
			}
			lastChangeAt = Date.now();
			if (settleTimer !== null) {
				clearTimeout(settleTimer);
			}
			settleTimer = setTimeout(() => {
				settleTimer = null;
				loadDeferred();
			}, Shortcode.SETTLE_MS);
		});
		lightbox.on('close', () => {
			if (settleTimer !== null) {
				clearTimeout(settleTimer);
				settleTimer = null;
			}
			lastChangeAt = 0;
			deferred.clear();
		});
		// Show the thumbnail while a photo loads (PhotoSwipe only does so for
		// the first one) — but only when the grid shows it unturned, as
		// the slide will (no orientation correction or rotated thumbnail).
		lightbox.addFilter('placeholderSrc', (src, content) => {
			const el = content.data.element;
			const turned =
				!(el instanceof HTMLElement) ||
				'1' === el.dataset['avpvhHasCorrection'] ||
				'0' !== (el.dataset['avpvhThumbRotation'] ?? '0') ||
				undefined !== el.dataset['avpvhThumbHflip'] ||
				undefined !== el.dataset['avpvhThumbVflip'];
			return !turned && content.data.msrc !== undefined
				? content.data.msrc
				: src;
		});
	}

	private async acquireScreenWakeLock(): Promise<void> {
		if (
			document.hidden ||
			this.lightbox.pswp === undefined ||
			!this.lightbox.pswp.isOpen ||
			this.screenWakeLock?.released === false
		) {
			return;
		}
		if (this.screenWakeLockRequest !== null) {
			return this.screenWakeLockRequest;
		}
		// The DOM lib types navigator.wakeLock as always-present, but older
		// browsers genuinely lack it at runtime — hence the `in` check rather
		// than a (statically "impossible") undefined comparison.
		if (!('wakeLock' in navigator)) {
			return;
		}
		const wakeLock = navigator.wakeLock;

		this.screenWakeLockRequest = wakeLock
			.request('screen')
			.then(async (sentinel) => {
				if (
					this.lightbox.pswp === undefined ||
					!this.lightbox.pswp.isOpen ||
					document.hidden
				) {
					await sentinel.release();
					return;
				}
				this.screenWakeLock = sentinel;
				sentinel.addEventListener(
					'release',
					() => {
						if (this.screenWakeLock === sentinel) {
							this.screenWakeLock = null;
						}
					},
					{ once: true }
				);
			})
			.catch(() => {
				// Unsupported, denied, or unavailable due to battery policy.
			})
			.finally(() => {
				this.screenWakeLockRequest = null;
			});
		return this.screenWakeLockRequest;
	}

	private async releaseScreenWakeLock(): Promise<void> {
		const sentinel = this.screenWakeLock;
		this.screenWakeLock = null;
		if (sentinel !== null && !sentinel.released) {
			await sentinel.release().catch(() => {
				// The browser may already have released it on a visibility change.
			});
		}
	}

	private setupLightboxBehavior(pswp: PhotoSwipe): void {
		const el = pswp.element;
		if (el === undefined) {
			return;
		}

		// Replace arrow buttons with the bundled trowel SVG as a white silhouette.
		// The trowel originally points upper-right; CSS rotate(45deg) makes it
		// point right (next button); scaleX(-1) rotate(45deg) mirrors it to point left (prev).
		if ('' !== this.navigationIconUrl) {
			const navigationIconUrl = this.navigationIconUrl;
			setTimeout(() => {
				// transform tuple: [selector, transform, extraMargin]
				// Prev button sits flush with the viewport's left edge, so nudge
				// its trowel inward (to the right) for visual symmetry with next.
				// Each button gets its own unique filter ID. The prev button is
				// display:none on slide 1 (PhotoSwipe disables it with loop:false),
				// which means any <filter> defined inside it is in a hidden subtree.
				// Firefox refuses to resolve url(#id) references into display:none
				// elements, so a shared filter ID would leave the next button
				// rendering the unfiltered black SVG. Unique IDs make each button
				// self-contained.
				const uid = String(++Shortcode.nextFilterUid);
				const arrowConfig: Array<[string, string, string, string]> = [
					[
						'.pswp__button--arrow--prev',
						'scaleX(-1) rotate(45deg)',
						'margin-left:12px;',
						'avpvh-wm-' + uid + '-p',
					],
					[
						'.pswp__button--arrow--next',
						'rotate(45deg)',
						'margin-right:12px;',
						'avpvh-wm-' + uid + '-n',
					],
				];

				const makeSvg = (fId: string): string =>
					'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="44" height="44">' +
					'<defs>' +
					'<filter id="' +
					fId +
					'" x="0" y="0" width="100%" height="100%">' +
					// Set RGB to pure white while retaining the SVG's transparent alpha.
					'<feColorMatrix type="matrix" values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 1 0"/>' +
					'</filter>' +
					'</defs>' +
					'<image href="' +
					navigationIconUrl +
					'" x="0" y="0" width="24" height="24" preserveAspectRatio="xMidYMid meet" filter="url(#' +
					fId +
					')"/>' +
					'</svg>';

				arrowConfig.forEach(
					([selector, transform, extraMargin, filterId]) => {
						const btn = el.querySelector(selector);
						if (btn === null) {
							return;
						}
						// Remove PhotoSwipe's default arrow SVGs (hiding via style.display
						// is overridden by a CSS !important rule in some themes).
						btn.querySelectorAll('.pswp__icn').forEach((s) => {
							s.remove();
						});
						btn.querySelectorAll('.avpvh-trowel').forEach((n) => {
							n.remove();
						});

						const wrapper = document.createElement('div');
						wrapper.className = 'avpvh-trowel';
						// Let PhotoSwipe's own button layout center the wrapper; we only
						// size it and apply the orientation rotation.
						wrapper.style.cssText =
							'width:44px;height:44px;display:block;' +
							'pointer-events:none;' +
							extraMargin +
							'transform:' +
							transform +
							';';
						wrapper.innerHTML = makeSvg(filterId);
						btn.appendChild(wrapper);
					}
				);
			}, 0);
		}

		// ── Prevent scrollbar during slide transitions ────────────────
		// PhotoSwipe briefly moves slides outside the viewport while animating.
		// In fullscreen mode this makes a horizontal scrollbar flash into view.
		document.documentElement.classList.add('pswp-is-open');
		pswp.on('close', () => {
			document.documentElement.classList.remove('pswp-is-open');
		});

		// ── Idle UI + slideshow coupling ──────────────────────────────
		// Rules:
		//  • Any interaction (move/click/tap/key) pauses the slideshow and shows
		//    the trowels, then arms a short idle countdown. Because every
		//    interaction re-arms it, rapid clicking can never collide with an
		//    auto-advance (the old "skipped photo" bug).
		//  • When the countdown elapses the trowels and top bar hide. Where the
		//    cursor came to rest decides whether the slideshow resumes, in
		//    fullscreen and windowed mode alike:
		//    – on the photo: it resumes;
		//    – anywhere else in the lightbox — the black area around a photo
		//      that doesn't fill the screen, the top bar, the path bar, the
		//      tagging panel: it stays stopped until the mouse moves again
		//      and comes to rest on the photo.
		//  • Leaving the lightbox entirely (windowed) resumes immediately, as
		//    does opening it before the mouse has moved at all.
		let pointerSpot: 'off' | 'photo' | 'unknown' = 'unknown';
		const pauseShow = (): void => {
			this.slideshowPaused = true;
			if (this.slideshowTimer !== null) {
				clearTimeout(this.slideshowTimer);
				this.slideshowTimer = null;
			}
		};
		const resumeShow = (): void => {
			this.slideshowPaused = false;
			this.startSlideshow(pswp);
		};
		const goIdle = (): void => {
			el.classList.add('pswp--ui-idle');
			if (pointerSpot !== 'off') {
				resumeShow();
			}
		};
		const overPhotoTarget = (t: EventTarget | null): boolean =>
			t instanceof Element && null !== t.closest('.pswp__img, video');
		const onActivity = (target: EventTarget | null): void => {
			// Keyboard activity (no target) leaves the cursor where it was.
			if (target !== null) {
				pointerSpot = overPhotoTarget(target) ? 'photo' : 'off';
			}
			el.classList.remove('pswp--ui-idle');
			pauseShow();
			if (this.idleTimer !== null) {
				clearTimeout(this.idleTimer);
			}
			this.idleTimer = setTimeout(goIdle, this.IDLE_HIDE_MS);
		};
		// Down events use the capture phase: PhotoSwipe's gesture handler calls
		// stopPropagation() on them for its drag logic, so a bubble-phase listener
		// would never see arrow/image clicks.
		el.addEventListener('mousemove', (e: MouseEvent) => {
			onActivity(e.target);
		});
		el.addEventListener(
			'mousedown',
			(e: MouseEvent) => {
				onActivity(e.target);
			},
			true
		);
		el.addEventListener(
			'pointerdown',
			(e: Event) => {
				onActivity(e.target);
			},
			true
		);
		el.addEventListener('touchstart', (e: Event) => {
			onActivity(e.target);
		});
		// Leaving the lightbox entirely (windowed only) resumes immediately.
		el.addEventListener('mouseleave', () => {
			pointerSpot = 'unknown';
			el.classList.add('pswp--ui-idle');
			resumeShow();
		});
		// Start: trowels visible, slideshow running, idle countdown armed.
		resumeShow();
		this.idleTimer = setTimeout(goIdle, this.IDLE_HIDE_MS);
		// NOTE: the slideshow's own advance fires PhotoSwipe's 'change' event,
		// which is deliberately NOT treated as user activity — otherwise the
		// slideshow would pause itself after a single frame.

		// ── Boundary navigation ───────────────────────────────────────
		// PhotoSwipe disables its arrows at the ends of the current data source.
		// Keep them clickable: at those boundaries we continue in the adjacent
		// folder instead of wrapping or getting stuck in the current folder.
		const enableBoundaryButtons = (): void => {
			setTimeout(() => {
				el.querySelectorAll<HTMLButtonElement>(
					'.pswp__button--arrow'
				).forEach((button) => {
					button.disabled = false;
				});
			}, 0);
		};
		pswp.on('change', enableBoundaryButtons);
		enableBoundaryButtons();

		// Capture clicks before PhotoSwipe's own prev()/next() handlers.
		el.addEventListener(
			'click',
			(e: MouseEvent) => {
				const target = e.target;
				if (!(target instanceof Element)) {
					return;
				}
				const atFirst = pswp.currIndex === 0;
				const atLast = pswp.currIndex === pswp.getNumItems() - 1;
				if (
					(atFirst &&
						target.closest('.pswp__button--arrow--prev') !==
							null) ||
					(atLast &&
						target.closest('.pswp__button--arrow--next') !== null)
				) {
					e.stopImmediatePropagation();
					e.preventDefault();
					if (atFirst) {
						this.prevBoundary(pswp);
					} else {
						this.nextBoundary(pswp);
					}
				}
			},
			true
		);

		// Capture keyboard before PhotoSwipe's document-level handler
		const handleKeydown = (e: KeyboardEvent): void => {
			if (!pswp.isOpen) {
				document.removeEventListener('keydown', handleKeydown, true);
				return;
			}
			if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
				onActivity(null);
			}
			const isPrevBoundary =
				e.key === 'ArrowLeft' && pswp.currIndex === 0;
			const isNextBoundary =
				e.key === 'ArrowRight' &&
				pswp.currIndex === pswp.getNumItems() - 1;
			if (isPrevBoundary || isNextBoundary) {
				e.stopImmediatePropagation();
				e.preventDefault();
				if (isPrevBoundary) {
					this.prevBoundary(pswp);
				} else {
					this.nextBoundary(pswp);
				}
			}
		};
		document.addEventListener('keydown', handleKeydown, true);
		pswp.on('close', () => {
			document.removeEventListener('keydown', handleKeydown, true);
		});
	}

	private prevBoundary(pswp: PhotoSwipe): void {
		if (this.filter === null && !this.folderNavigating) {
			this.folderNavigating = true;
			this.navigateToAdjacentFolder('prev', pswp);
		}
	}

	// Retries a slide that just failed to load after SLIDESHOW_DELAY_MS, as
	// long as it's still the one being viewed. If the retry fails again, the
	// loadError handler calls back in here and schedules another round —
	// this only stops once the slide loads successfully (loadComplete clears
	// driveErrorRetryTimer) or the viewer navigates away (checked below).
	private scheduleDriveErrorRetry(
		lightbox: PhotoSwipeLightbox,
		index: number
	): void {
		if (this.driveErrorRetryTimer !== null) {
			clearTimeout(this.driveErrorRetryTimer);
		}
		this.driveErrorRetryTimer = setTimeout(() => {
			this.driveErrorRetryTimer = null;
			if (lightbox.pswp?.currIndex === index) {
				lightbox.pswp.refreshSlideContent(index);
			}
		}, this.SLIDESHOW_DELAY_MS);
	}

	// Whether the viewer is working on the current photo — the tagging or
	// exclusion panel is open, or a text field in the lightbox has focus.
	// The slideshow must not move on then, or a tag/comment would land on
	// whichever photo happens to be showing. Closing the panel (a click,
	// so user activity) re-arms the idle countdown that resumes the show.
	private isLightboxEditing(): boolean {
		const pswpEl = this.lightbox.pswp?.element;
		if (pswpEl === undefined) {
			return false;
		}
		const active = pswpEl.ownerDocument.activeElement;
		if (
			(active instanceof HTMLInputElement ||
				active instanceof HTMLTextAreaElement ||
				active instanceof HTMLSelectElement) &&
			pswpEl.contains(active)
		) {
			return true;
		}
		return Array.from(
			pswpEl.querySelectorAll<HTMLElement>(
				'.avpvh-pswp-tags-panel, .avpvh-pswp-exclusion-panel'
			)
		).some((panel) => panel.style.display !== 'none');
	}

	private startSlideshow(pswp: PhotoSwipe): void {
		if (this.slideshowTimer !== null) {
			clearTimeout(this.slideshowTimer);
			this.slideshowTimer = null;
		}
		if (this.currentSlideIsVideo) {
			// Videos are not on the fixed timer — they advance when they finish.
			return;
		}
		if (
			this.slideshowPaused ||
			this.rateLimited ||
			this.isLightboxEditing()
		) {
			this.slideshowTimer = null;
			return;
		}
		const currentContent = pswp.currSlide?.content;
		if ('image' === currentContent?.type) {
			const image = currentContent.element;
			// Never let the fixed timer skip a slide that is still black because
			// its image has not finished loading. loadComplete starts a fresh timer.
			if (
				!(image instanceof HTMLImageElement) ||
				!image.complete ||
				currentContent.isLoading()
			) {
				return;
			}
		}
		this.slideshowTimer = setTimeout(() => {
			this.slideshowTimer = null;
			if (
				this.lightbox.pswp !== pswp ||
				this.loading ||
				this.isLightboxEditing()
			) {
				return;
			}
			if (pswp.currIndex === pswp.getNumItems() - 1) {
				this.nextBoundary(pswp);
			} else {
				pswp.next();
				this.startSlideshow(pswp);
			}
		}, this.SLIDESHOW_DELAY_MS);
	}

	private nextBoundary(pswp: PhotoSwipe): void {
		if (this.filter === null && !this.folderNavigating) {
			this.folderNavigating = true;
			this.navigateToAdjacentFolder('next', pswp);
			return;
		}

		// At the absolute end of all currently loaded items.
		// If next-folder preloading is in progress, do nothing — items will
		// be appended soon and appendItemsToDatasource restarts the timer.
		// If we've confirmed there is no next folder, close (if configured).
		const lastNode = this.slideNodes[this.slideNodes.length - 1];
		if (
			// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- slideNodes can be empty, making this index read `undefined` at runtime despite the array element type
			lastNode !== undefined &&
			lastNode.nextSearched &&
			lastNode.next === null &&
			lastNode.fullyLoaded
		) {
			if ('true' === avpvhShortcodeLocalize.preview_quitOnEnd) {
				pswp.close();
			}
		}
	}

	private handleInspectorSlideshowCommand(data: unknown): void {
		if (
			typeof data !== 'object' ||
			data === null ||
			(data as Record<string, unknown>)['type'] !==
				'avpvh-resume-slideshow'
		) {
			return;
		}
		const pswp = this.lightbox.pswp;
		const fileId = (data as Record<string, unknown>)['fileId'];
		if (pswp?.isOpen !== true) {
			// The lightbox isn't open yet in this tab — open it directly on the
			// inspected photo instead of silently doing nothing.
			if (typeof fileId === 'string' && fileId !== '') {
				this.openLightboxForInspectorFile(fileId);
			}
			return;
		}
		// eslint-disable-next-line @typescript-eslint/init-declarations -- explicit `= undefined` is itself forbidden by no-undef-init; there is no other valid initial value for an optional HTMLElement
		let target: HTMLElement | undefined;
		if (typeof fileId === 'string' && fileId !== '') {
			const items =
				(pswp.options.dataSource as { items?: Array<HTMLElement> })
					.items ?? [];
			const index = items.findIndex(
				(item) => item.dataset['avpvhId'] === fileId
			);
			target = index >= 0 ? items[index] : undefined;
			if (target !== undefined) {
				Shortcode.applyInspectorCorrection(
					target,
					(data as Record<string, unknown>)['gridCorrection'],
					(data as Record<string, unknown>)['lightboxCorrection']
				);
			}
			if (index >= 0 && index !== pswp.currIndex) {
				pswp.goTo(index);
			}
		}
		if (target === pswp.currSlide?.data.element) {
			Shortcode.applySlideRotation(pswp);
			pswp.currSlide?.resize();
		}
		this.reflow();
		this.slideshowPaused = false;
		pswp.element?.classList.add('pswp--ui-idle');
		this.startSlideshow(pswp);
		window.focus();
	}

	private openLightboxForInspectorFile(fileId: string): void {
		const links = this.container
			.find('a.avpvh-grid-a[data-pswp-width]')
			.get();
		const index = links.findIndex((el) => el.dataset['avpvhId'] === fileId);
		if (0 <= index) {
			this.lightbox.loadAndOpen(index);
			window.focus();
		}
	}

	// WebKit doesn't support the (Chromium-only) `navigationUI: 'hide'` fullscreen
	// hint, and Safari/iPadOS draws its own floating exit-fullscreen affordance on
	// top of whatever's fullscreened — duplicating PhotoSwipe's own close button in
	// the opposite corner. Skip requesting native fullscreen there and rely on
	// PhotoSwipe's own (already full-viewport) UI instead. iPadOS Safari reports
	// itself as desktop Safari, so the standard touch-points check is needed to
	// distinguish it from actual macOS.
	private static nativeFullscreenAddsOwnCloseButton(): boolean {
		const ua = navigator.userAgent;
		const isIOS = /iP(hone|ad|od)/.test(ua);
		const isIPadOS =
			// eslint-disable-next-line @typescript-eslint/no-deprecated -- no non-deprecated equivalent exists; userAgentData is unsupported in Safari
			navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
		return (
			(isIOS || isIPadOS) &&
			ua.includes('Safari') &&
			!ua.includes('Chrom')
		);
	}

	private static applyInspectorCorrection(
		target: HTMLElement,
		gridValue: unknown,
		lightboxValue: unknown
	): void {
		const read = (
			value: unknown
		): { r: number; h: boolean; v: boolean } | null => {
			if (typeof value !== 'object' || value === null) {
				return null;
			}
			const transform = value as Record<string, unknown>;
			return typeof transform['r'] === 'number' &&
				typeof transform['h'] === 'boolean' &&
				typeof transform['v'] === 'boolean'
				? { r: transform['r'], h: transform['h'], v: transform['v'] }
				: null;
		};
		const write = (
			prefix: 'avpvh' | 'avpvhThumb',
			value: { r: number; h: boolean; v: boolean }
		): void => {
			target.dataset[`${prefix}Rotation`] = String(value.r);
			if ('avpvhThumb' === prefix) {
				if (value.h) {
					target.dataset['avpvhThumbHflip'] = '1';
				} else {
					delete target.dataset['avpvhThumbHflip'];
				}
				if (value.v) {
					target.dataset['avpvhThumbVflip'] = '1';
				} else {
					delete target.dataset['avpvhThumbVflip'];
				}
			} else {
				if (value.h) {
					target.dataset['avpvhHflip'] = '1';
				} else {
					delete target.dataset['avpvhHflip'];
				}
				if (value.v) {
					target.dataset['avpvhVflip'] = '1';
				} else {
					delete target.dataset['avpvhVflip'];
				}
			}
		};
		const grid = read(gridValue);
		const lightbox = read(lightboxValue);
		if (grid !== null) {
			write('avpvhThumb', grid);
		}
		if (lightbox !== null) {
			write('avpvh', lightbox);
			if (lightbox.r !== 0 || lightbox.h || lightbox.v) {
				target.dataset['avpvhHasCorrection'] = '1';
			} else {
				delete target.dataset['avpvhHasCorrection'];
			}
		}
	}

	// ── Video playback driver ─────────────────────────────────────────────
	// The active slide's <video> plays; when it ends (or fails to start within
	// the fallback window) we move to the next item. Preloaded neighbours never
	// play or download (preload='none'), so only one video fetches at a time.
	private onSlideActivate(content: {
		data?: Record<string, unknown>;
		element?: HTMLElement;
	}): void {
		this.clearVideoFallback();
		if (this.activeVideoCleanup !== null) {
			this.activeVideoCleanup();
		}
		this.currentSlideIsVideo = content.data?.['type'] === 'video';
		const pswp = this.lightbox.pswp;
		if (pswp === undefined) {
			return;
		}
		if (!this.currentSlideIsVideo) {
			// Normal photo → hand control back to the timed slideshow.
			this.startSlideshow(pswp);
			return;
		}
		// Suspend the fixed-interval advance; the video drives the next step.
		if (this.slideshowTimer !== null) {
			clearTimeout(this.slideshowTimer);
			this.slideshowTimer = null;
		}
		const videoEl = content.element?.querySelector('video');
		if (!(videoEl instanceof HTMLVideoElement)) {
			this.armVideoFallback(pswp, null);
			return;
		}
		// Now that this slide is visible, allow it to fetch and play.
		videoEl.preload = 'auto';
		// Rewind only a video that was played before. Any seek, even to 0,
		// clears the element's "show poster" flag, so seeking a fresh video
		// replaced its thumbnail with black until the first frame arrived —
		// seconds through the proxy.
		if (videoEl.currentTime > 0) {
			try {
				videoEl.currentTime = 0;
			} catch {
				// Not seekable yet — harmless.
			}
		}
		const onEnded = (): void => {
			this.activeVideoCleanup?.();
			this.advanceFromVideo(pswp);
		};
		const onPlaying = (): void => {
			// Real playback began → cancel the "didn't start" fallback and just
			// wait for the video to finish.
			this.clearVideoFallback();
			// If the next slide is a proxy video (no Drive thumbnail), start
			// buffering it now so the black-screen delay is shorter when we get there.
			Shortcode.preloadNextProxyVideo(pswp);
		};
		const cleanup = (): void => {
			videoEl.removeEventListener('ended', onEnded);
			videoEl.removeEventListener('playing', onPlaying);
			this.activeVideoCleanup = null;
		};
		videoEl.addEventListener('ended', onEnded);
		videoEl.addEventListener('playing', onPlaying);
		this.activeVideoCleanup = cleanup;
		// If playback hasn't started within the slideshow delay (autoplay blocked,
		// file unreachable) advance anyway so the show never gets stuck.
		this.armVideoFallback(pswp, videoEl);
		const playPromise = videoEl.play();
		// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- some older browsers return undefined instead of a Promise from play()
		if (playPromise !== undefined) {
			playPromise.catch(() => {
				// Autoplay blocked/aborted — the fallback timer or a manual click on
				// the native controls takes over.
			});
		}
	}

	private onSlideDeactivate(content: { element?: HTMLElement }): void {
		const videoEl = content.element?.querySelector('video');
		if (videoEl instanceof HTMLVideoElement) {
			videoEl.pause();
			try {
				videoEl.currentTime = 0;
			} catch {
				// ignore
			}
			// preload='none' alone does not abort an in-flight download; load()
			// cancels any active network request so the browser releases the connection.
			videoEl.preload = 'none';
			videoEl.load();
		}
		if (this.activeVideoCleanup !== null) {
			this.activeVideoCleanup();
		}
		this.clearVideoFallback();
	}

	private advanceFromVideo(pswp: PhotoSwipe): void {
		if (this.lightbox.pswp !== pswp || this.isLightboxEditing()) {
			return;
		}
		if (pswp.currIndex === pswp.getNumItems() - 1) {
			this.nextBoundary(pswp);
		} else {
			pswp.next();
		}
		// contentActivate for the new slide takes it from here.
	}

	private static preloadNextProxyVideo(pswp: PhotoSwipe): void {
		const nextIdx = pswp.currIndex + 1;
		if (nextIdx >= pswp.getNumItems()) {
			return;
		}
		// The next item's <a> tag is the gallery DOM element.
		const nextEl = pswp.getItemData(nextIdx).element;
		if (!(nextEl instanceof HTMLElement)) {
			return;
		}
		// .avpvh-grid-img-no-thumb is only on tiles with no Drive thumbnail — those
		// always go through the proxy and benefit from early buffering.
		if (nextEl.querySelector('.avpvh-grid-img-no-thumb') === null) {
			return;
		}
		// Find the already-rendered slide in PhotoSwipe's slide pool and start it fetching.
		// `.slides` is an undocumented but stable internal API, not part of PhotoSwipe's
		// public type definitions — hence the cast through a minimal local shape.
		const slides = (
			pswp as unknown as {
				slides?: Array<{
					index: number;
					content: { element: HTMLElement | undefined };
				}>;
			}
		).slides;
		const nextSlide = slides?.find((s) => s.index === nextIdx);
		const nextVideo = nextSlide?.content.element?.querySelector('video');
		if (
			nextVideo instanceof HTMLVideoElement &&
			nextVideo.preload === 'none'
		) {
			nextVideo.preload = 'auto';
		}
	}

	private armVideoFallback(
		pswp: PhotoSwipe,
		videoEl: HTMLVideoElement | null
	): void {
		this.clearVideoFallback();
		this.videoFallbackTimer = setTimeout(() => {
			this.videoFallbackTimer = null;
			// If the video actually started in the meantime, leave it playing.
			if (
				videoEl !== null &&
				(videoEl.currentTime > 0 || !videoEl.paused)
			) {
				return;
			}
			this.advanceFromVideo(pswp);
		}, this.SLIDESHOW_DELAY_MS);
	}

	private clearVideoFallback(): void {
		if (this.videoFallbackTimer !== null) {
			clearTimeout(this.videoFallbackTimer);
			this.videoFallbackTimer = null;
		}
	}

	// Detect ArrowLeft/ArrowRight on the grid and walk the folder tree.
	// Only fires when no lightbox is open, we are inside a subfolder, and no
	// text input is focused.
	private setupFolderKeyboard(): void {
		document.addEventListener('keydown', (e: KeyboardEvent) => {
			if (this.lightbox.pswp !== undefined) {
				return;
			}
			if (
				'' === this.path ||
				this.folderNavigating ||
				this.filter !== null
			) {
				return;
			}
			if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') {
				return;
			}
			const active = this.container[0].ownerDocument.activeElement;
			if (
				active instanceof HTMLInputElement ||
				active instanceof HTMLTextAreaElement ||
				active instanceof HTMLSelectElement
			) {
				return;
			}
			e.preventDefault();
			this.folderNavigating = true;
			this.findAdjacentFolder(
				this.path,
				e.key === 'ArrowLeft' ? 'prev' : 'next'
			);
		});
	}

	// Detect a horizontal swipe on the gallery grid and walk the folder tree.
	// Only fires when no lightbox is open and we are inside a subfolder.
	private setupFolderSwipe(): void {
		const el = this.container[0];
		let startX = 0;
		let startY = 0;
		// 'h' = horizontal dominant, 'v' = vertical dominant, null = undecided
		let axis: 'h' | 'v' | null = null;

		el.addEventListener(
			'touchstart',
			(e: TouchEvent) => {
				if (this.lightbox.pswp !== undefined) {
					return;
				}
				if (e.touches.length !== 1) {
					return;
				}
				startX = e.touches[0].clientX;
				startY = e.touches[0].clientY;
				axis = null;
			},
			{ passive: true }
		);

		el.addEventListener(
			'touchmove',
			(e: TouchEvent) => {
				if (this.lightbox.pswp !== undefined) {
					return;
				}
				if (e.touches.length !== 1) {
					return;
				}
				if (axis === 'v') {
					return;
				}

				const dx = e.touches[0].clientX - startX;
				const dy = e.touches[0].clientY - startY;

				if (axis === null && (Math.abs(dx) > 5 || Math.abs(dy) > 5)) {
					axis = Math.abs(dx) >= Math.abs(dy) ? 'h' : 'v';
				}
				if (axis === 'h') {
					// Prevent vertical scroll while swiping horizontally
					e.preventDefault();
				}
			},
			{ passive: false }
		);

		el.addEventListener(
			'touchend',
			(e: TouchEvent) => {
				if (axis !== 'h') {
					return;
				}
				if (e.changedTouches.length !== 1) {
					return;
				}
				const dx = e.changedTouches[0].clientX - startX;
				if (Math.abs(dx) < 50) {
					return;
				}
				if (
					'' === this.path ||
					this.folderNavigating ||
					this.filter !== null
				) {
					return;
				}

				this.folderNavigating = true;
				this.findAdjacentFolder(this.path, dx < 0 ? 'next' : 'prev');
			},
			{ passive: true }
		);
	}

	private navigateToAdjacentFolder(
		direction: 'next' | 'prev',
		pswp: PhotoSwipe
	): void {
		const currentPath = this.pathQueryParameter.get();
		if ('' === currentPath) {
			this.folderNavigating = false;
			return;
		}
		// Recursively search for next/prev folder, going up directory tree if needed
		this.findAdjacentFolder(currentPath, direction, pswp);
	}

	private findAdjacentFolder(
		currentPath: string,
		direction: 'next' | 'prev',
		pswp?: PhotoSwipe
	): void {
		this.resolveAdjacentFolder(
			currentPath,
			direction,
			(newPath, targetDir) => {
				if (pswp !== undefined) {
					// Called from lightbox boundary: reopen in the new folder
					this.pendingLightboxOpen =
						'next' === direction ? 'first' : 'last';
				}
				history.pushState({}, '', this.pathQueryParameter.add(newPath));
				// Backwards, load the folder up to its last photo, so
				// that's the one the lightbox reopens on.
				history.replaceState(
					{},
					'',
					'prev' === direction
						? this.pageQueryParameter.add(
								Shortcode.pagesFor(targetDir).toString()
							)
						: this.pageQueryParameter.remove()
				);
				this.path = newPath;
				this.folderNavigating = false;
				this.get();
			},
			() => {
				this.folderNavigating = false;
			}
		);
	}

	private resolveAdjacentFolder(
		currentPath: string,
		direction: 'next' | 'prev',
		onFound: (path: string, directory: Directory) => void,
		onNotFound: () => void,
		searchPage = 1
	): void {
		const lastSlash = currentPath.lastIndexOf('/');
		const parentPath =
			lastSlash >= 0 ? currentPath.substring(0, lastSlash) : '';
		const currentFolderId =
			lastSlash >= 0 ? currentPath.substring(lastSlash + 1) : currentPath;

		void $.get(
			avpvhShortcodeLocalize.ajax_url,
			{
				action: 'gallery',
				sort: this.sortOrder,
				hash: this.hash,
				path: parentPath,
				page: searchPage,
			},
			(data: GalleryResponse) => {
				if (isError(data)) {
					onNotFound();
					return;
				}
				const siblings = data.directories ?? [];
				const currentIndex = siblings.findIndex(
					// Path segments can be Drive IDs OR human-readable folder names —
					// match both so navigation works regardless of how the URL was formed.
					(d) =>
						d.id === currentFolderId || d.name === currentFolderId
				);

				// Current folder not in this page — try the next page if there are more
				if (currentIndex < 0) {
					if (data.more === true) {
						this.resolveAdjacentFolder(
							currentPath,
							direction,
							onFound,
							onNotFound,
							searchPage + 1
						);
					} else {
						onNotFound();
					}
					return;
				}

				const targetIndex =
					'next' === direction ? currentIndex + 1 : currentIndex - 1;

				// Found adjacent folder at this level
				if (targetIndex >= 0 && targetIndex < siblings.length) {
					const targetDir = siblings[targetIndex];
					// Canonicalise parent path to Drive IDs using the response's path
					// breadcrumb — prevents the URL staying in mixed name/ID format.
					const canonicalParent =
						data.path !== undefined && data.path.length > 0
							? data.path.map((p) => p.id).join('/')
							: parentPath;
					const newPath =
						('' !== canonicalParent ? canonicalParent + '/' : '') +
						targetDir.id;
					onFound(newPath, targetDir);
					return;
				}

				// Not at this level yet? A later page lists more subfolders
				// (see listsAllFolders()); a folder before the first one
				// never turns up there.
				if ('next' === direction && !Shortcode.listsAllFolders(data)) {
					this.resolveAdjacentFolder(
						currentPath,
						direction,
						onFound,
						onNotFound,
						searchPage + 1
					);
					return;
				}

				// No adjacent folder at this level; recurse up if parent exists
				if ('' === parentPath) {
					// At root level, nowhere to go
					onNotFound();
					return;
				}
				// Go up one level and search there
				this.resolveAdjacentFolder(
					parentPath,
					direction,
					onFound,
					onNotFound
				);
			}
		).fail(() => {
			onNotFound();
		});
	}

	// How many pages a folder's photos and videos take: loading that many
	// shows its last one.
	private static pagesFor(directory: Directory): number {
		const pageSize =
			Number.parseInt(avpvhShortcodeLocalize.page_size, 10) || 1;
		const total =
			directory.mediacount ??
			(directory.imagecount ?? 0) + (directory.videocount ?? 0);
		return Math.max(1, Math.ceil(total / pageSize));
	}

	// A "gallery" response's page N holds everything up to and including
	// page N, subfolders before photos and videos. So it lists every
	// subfolder once it has any photo or video, or there is nothing more.
	private static listsAllFolders(data: PageSuccessResponse): boolean {
		return (
			data.more !== true ||
			(data.images ?? []).length > 0 ||
			(data.videos ?? []).length > 0
		);
	}

	private static renderMoreButton(): string {
		const label = avpvhShortcodeLocalize.load_more;
		if ('true' !== avpvhShortcodeLocalize.page_autoload) {
			return (
				'<button class="avpvh-more-button avpvh-more-button-text" type="button">' +
				label +
				'</button>'
			);
		}
		return (
			'<button class="avpvh-more-button" type="button" aria-label="' +
			label +
			'" title="' +
			label +
			'">' +
			'<span class="avpvh-loading"><span></span></span>' +
			'</button>'
		);
	}

	// ── Linked-list node management ───────────────────────────────────────────

	private storeKnownTotals(dirs: Array<Directory> | undefined): void {
		for (const dir of dirs ?? []) {
			if (dir.mediacount !== undefined) {
				this.knownTotals.set(dir.id, dir.mediacount);
			} else if (
				dir.imagecount !== undefined &&
				dir.videocount !== undefined
			) {
				this.knownTotals.set(dir.id, dir.imagecount + dir.videocount);
			}
		}
	}

	private initLightboxNode(pswp: PhotoSwipe, openIndex: number): void {
		this.slideNodes = [];
		const links = Array.from(
			this.container[0].querySelectorAll<HTMLAnchorElement>(
				'a.avpvh-grid-a[data-pswp-width]'
			)
		);
		const pathId = this.path.split('/').pop() ?? this.path;
		const knownTotal = this.knownTotals.get(pathId);
		const total = knownTotal ?? (this.hasMore ? -1 : links.length);
		const node: FolderNode = {
			path: this.path,
			pathNames: this.currentPathNames,
			total,
			items: [...links],
			fullyLoaded: !this.hasMore,
			hasMore: this.hasMore,
			lastPage: this.lastPage,
			loadingMore: false,
			next: null,
			prev: null,
			// Filter results are one list, not a folder with neighbours.
			nextSearched: this.filter !== null,
			loadingNext: false,
		};
		this.slideNodes.push(node);
		this.currentNode = node;
		const ds = pswp.options.dataSource as Record<string, unknown>;
		ds['items'] = [...node.items];
		Shortcode.updateNodeCounter(pswp, node, openIndex);
	}

	private getNodeForIndex(index: number): {
		node: FolderNode;
		localIndex: number;
	} {
		let offset = 0;
		for (const node of this.slideNodes) {
			const end = offset + node.items.length;
			if (index < end) {
				return { node, localIndex: index - offset };
			}
			offset = end;
		}
		const last = this.slideNodes[this.slideNodes.length - 1];
		return {
			node: last,
			localIndex: index - (offset - last.items.length),
		};
	}

	private static readSlideOrientation(slideEl: HTMLElement | undefined): {
		rotation: 0 | 90 | 180 | 270;
		hFlip: boolean;
		vFlip: boolean;
	} {
		if (!(slideEl instanceof HTMLElement)) {
			return { rotation: 0, hFlip: false, vFlip: false };
		}
		const rawRotation = Number.parseInt(
			slideEl.dataset['avpvhRotation'] ?? '0',
			10
		);
		const rotation: 0 | 90 | 180 | 270 =
			90 === rawRotation || 180 === rawRotation || 270 === rawRotation
				? rawRotation
				: 0;
		const hFlip =
			slideEl.dataset['avpvhHflip'] === '1' ||
			slideEl.dataset['avpvhHFlip'] === '1';
		const vFlip =
			slideEl.dataset['avpvhVflip'] === '1' ||
			slideEl.dataset['avpvhVFlip'] === '1';
		return {
			rotation,
			hFlip,
			vFlip,
		};
	}

	private static async loadExifOrientation(
		fileId: string
	): Promise<number | null> {
		const cached = Shortcode.exifOrientationCache.get(fileId);
		if (cached !== undefined) {
			return cached;
		}
		if (
			avpvhShortcodeLocalize.exif_orientation_url === '' ||
			avpvhShortcodeLocalize.rest_nonce === ''
		) {
			return null;
		}

		const request = fetch(avpvhShortcodeLocalize.exif_orientation_url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-WP-Nonce': avpvhShortcodeLocalize.rest_nonce,
			},
			credentials: 'include',
			body: JSON.stringify({ file_id: fileId }),
		})
			.then(async (response): Promise<number | null> => {
				if (!response.ok) {
					return null;
				}
				const data = (await response.json()) as {
					orientation?: number;
					found?: boolean;
				};
				if (
					data.found !== true ||
					data.orientation === undefined ||
					data.orientation < 1 ||
					data.orientation > 8
				) {
					return null;
				}
				return data.orientation;
			})
			.catch(() => null);

		Shortcode.exifOrientationCache.set(fileId, request);
		return request;
	}

	// Public — unlike loadExifOrientation(), this never gates on an admin-only
	// localized URL. The endpoint itself is a pure cache read (see
	// Exif_Date_REST), so it is cheap enough to call for every visitor.
	// The folder applies its date correction, if it has one (see
	// Folder_Date_Correction).
	private static async loadExifOriginalDate(
		fileId: string,
		folderId: string
	): Promise<string | null> {
		const cached = Shortcode.exifOriginalDateCache.get(fileId);
		if (cached !== undefined) {
			return cached;
		}

		const url =
			avpvhShortcodeLocalize.exif_date_url +
			'?file_id=' +
			encodeURIComponent(fileId) +
			'&folder_id=' +
			encodeURIComponent(folderId);
		const request = fetch(url, {
			credentials: 'include',
			headers: { 'X-WP-Nonce': avpvhShortcodeLocalize.rest_nonce },
		})
			.then(async (response): Promise<string | null> => {
				if (!response.ok) {
					return null;
				}
				const data = (await response.json()) as {
					original_datetime?: string | null;
				};
				return data.original_datetime ?? null;
			})
			.catch(() => null)
			.then((result) => {
				// Only remember a real date permanently — a miss just means
				// nobody has opened this photo in the EXIF Inspector yet
				// (that's what populates the cache server-side), which can
				// change at any moment, so don't keep the viewer from ever
				// seeing the date show up later in the same page visit.
				if (result === null) {
					Shortcode.exifOriginalDateCache.delete(fileId);
				}
				return result;
			});

		Shortcode.exifOriginalDateCache.set(fileId, request);
		return request;
	}

	private static syncSlideNaturalDimensions(
		slide: NonNullable<PhotoSwipe['currSlide']>
	): void {
		const image = slide.content.element;
		if (
			!(image instanceof HTMLImageElement) ||
			image.naturalWidth <= 0 ||
			image.naturalHeight <= 0
		) {
			return;
		}

		const width = image.naturalWidth;
		const height = image.naturalHeight;
		const slideEl = slide.data.element;
		if (slideEl instanceof HTMLElement) {
			slideEl.dataset['avpvhLoadedWidth'] = String(width);
			slideEl.dataset['avpvhLoadedHeight'] = String(height);
		}

		if (
			slide.width === width &&
			slide.height === height &&
			slide.content.width === width &&
			slide.content.height === height
		) {
			return;
		}

		slide.data.w = width;
		slide.data.h = height;
		slide.data.width = width;
		slide.data.height = height;
		slide.content.width = width;
		slide.content.height = height;
		slide.width = width;
		slide.height = height;
		slide.resize();
	}

	// The Google 1920px derivative may already be physically rotated, while its
	// EXIF orientation is gone. Apply only the correction stored in WordPress.
	private static applySlideRotation(pswp: PhotoSwipe): void {
		const slideEl = pswp.currSlide?.data.element;
		const { rotation, hFlip, vFlip } = Shortcode.readSlideOrientation(
			slideEl instanceof HTMLElement ? slideEl : undefined
		);
		const imgEl = pswp.currSlide?.content.element;
		// Only act on the actual slide image — not on the error-fallback wrapper <div>
		// (which is set as content.element when the image fails to load). Rotating the
		// wrapper would tilt the error notice on its side.
		if (!(imgEl instanceof HTMLImageElement)) {
			return;
		}

		const scaleX = hFlip ? '-1' : '1';
		const scaleY = vFlip ? '-1' : '1';
		const flipPart = hFlip || vFlip ? `scale(${scaleX}, ${scaleY}) ` : '';

		if (rotation === 0) {
			imgEl.style.transform = flipPart ? flipPart.trimEnd() : '';
			return;
		}
		if (rotation === 180) {
			imgEl.style.transform = `${flipPart}rotate(180deg)`;
			return;
		}
		// A quarter turn swaps the natural image axes. Scale the rotated result to
		// the viewport independently from PhotoSwipe's unrotated fit calculation.
		const slotW = pswp.currSlide?.width ?? 1;
		const slotH = pswp.currSlide?.height ?? 1;
		const vw = window.innerWidth;
		const vh = window.innerHeight;
		const pswpScale = Math.min(vw / slotW, vh / slotH);
		const rotScale = Math.min(vw / slotH, vh / slotW);
		const adj = pswpScale > 0 ? rotScale / pswpScale : 1;
		imgEl.style.transform = `${flipPart}rotate(${String(rotation)}deg) scale(${String(adj)})`;
	}

	private static updateNodeCounter(
		pswp: PhotoSwipe,
		node: FolderNode,
		localIndex: number
	): void {
		const counterEl = pswp.element?.querySelector('.pswp__counter');
		if (!(counterEl instanceof HTMLElement)) {
			return;
		}
		const sep =
			(pswp.options.indexIndicatorSep as string | undefined) ?? ' / ';
		const total = node.total >= 0 ? String(node.total) : '?';
		counterEl.textContent = String(localIndex + 1) + sep + total;
	}

	private onLightboxNodeChange(pswp: PhotoSwipe): void {
		if (this.slideNodes.length === 0) {
			return;
		}
		const { node, localIndex } = this.getNodeForIndex(pswp.currIndex);
		if (node !== this.currentNode && this.currentNode !== null) {
			this.currentNode = node;
			history.pushState({}, '', this.pathQueryParameter.add(node.path));
			if ('' !== this.pageQueryParameter.get()) {
				history.replaceState({}, '', this.pageQueryParameter.remove());
			}
			this.get();
		} else {
			this.currentNode = node;
		}
		this.checkAndPreloadNext(pswp, node, localIndex);
	}

	private checkAndPreloadNext(
		pswp: PhotoSwipe,
		node: FolderNode,
		localIndex: number
	): void {
		const distFromEnd = node.items.length - 1 - localIndex;
		if (distFromEnd > this.BOUNDARY_PRELOAD_THRESHOLD) {
			return;
		}
		if (node.hasMore && !node.loadingMore) {
			this.loadMoreForNode(node, pswp);
		} else if (
			node.fullyLoaded &&
			!node.nextSearched &&
			!node.loadingNext
		) {
			node.loadingNext = true;
			this.findAndLoadNextNode(node, pswp);
		}
	}

	private findAndLoadNextNode(node: FolderNode, pswp: PhotoSwipe): void {
		this.findNextSiblingPath(
			node.path,
			(newPath, total) => {
				const newNode: FolderNode = {
					path: newPath,
					pathNames: '',
					total,
					items: [],
					fullyLoaded: false,
					hasMore: true,
					lastPage: 0,
					loadingMore: false,
					next: null,
					prev: node,
					nextSearched: false,
					loadingNext: false,
				};
				node.next = newNode;
				node.nextSearched = true;
				node.loadingNext = false;
				this.slideNodes.push(newNode);
				this.loadFirstNodePage(newNode, pswp);
			},
			() => {
				node.nextSearched = true;
				node.loadingNext = false;
			}
		);
	}

	private findNextSiblingPath(
		currentPath: string,
		onFound: (path: string, total: number) => void,
		onNotFound: () => void,
		searchPage = 1
	): void {
		const lastSlash = currentPath.lastIndexOf('/');
		const parentPath =
			lastSlash >= 0 ? currentPath.substring(0, lastSlash) : '';
		const currentId =
			lastSlash >= 0 ? currentPath.substring(lastSlash + 1) : currentPath;

		void $.get(
			avpvhShortcodeLocalize.ajax_url,
			{
				action: 'gallery',
				sort: this.sortOrder,
				hash: this.hash,
				path: parentPath,
				page: searchPage,
			},
			(data: GalleryResponse) => {
				if (isError(data)) {
					onNotFound();
					return;
				}
				const siblings = data.directories ?? [];
				const idx = siblings.findIndex(
					(d) => d.id === currentId || d.name === currentId
				);
				if (idx < 0) {
					if (data.more === true) {
						this.findNextSiblingPath(
							currentPath,
							onFound,
							onNotFound,
							searchPage + 1
						);
					} else {
						onNotFound();
					}
					return;
				}
				if (idx + 1 < siblings.length) {
					this.storeKnownTotals(siblings);
					const nextDir = siblings[idx + 1];
					const canonicalParent =
						data.path !== undefined && data.path.length > 0
							? data.path.map((p) => p.id).join('/')
							: parentPath;
					const newPath =
						(canonicalParent !== '' ? canonicalParent + '/' : '') +
						nextDir.id;
					onFound(newPath, this.knownTotals.get(nextDir.id) ?? -1);
				} else if (!Shortcode.listsAllFolders(data)) {
					this.findNextSiblingPath(
						currentPath,
						onFound,
						onNotFound,
						searchPage + 1
					);
				} else if (parentPath !== '') {
					this.findNextSiblingPath(parentPath, onFound, onNotFound);
				} else {
					onNotFound();
				}
			}
		).fail(onNotFound);
	}

	private loadFirstNodePage(node: FolderNode, pswp: PhotoSwipe): void {
		node.loadingMore = true;
		node.lastPage = 1;

		void $.get(
			avpvhShortcodeLocalize.ajax_url,
			{
				action: 'gallery',
				sort: this.sortOrder,
				hash: this.hash,
				path: node.path,
				page: 1,
			},
			(data: GalleryResponse) => {
				node.loadingMore = false;
				if (isError(data)) {
					return;
				}
				node.pathNames = (data.path ?? []).map((p) => p.name).join('/');
				const newItems = Shortcode.pageResponseToSlideItems(
					data,
					node.pathNames
				);
				// If the folder has no direct items but has subdirectories, dive
				// into the first subdirectory (mirrors subfolder-dive in
				// openLightboxIfPending).
				if (
					newItems.length === 0 &&
					data.directories !== undefined &&
					data.directories.length > 0
				) {
					// Store imagecount/videocount for the subdirs so the counter
					// can show the correct total once we dive in.
					this.storeKnownTotals(data.directories);
					const firstSub = data.directories[0];
					const canonicalParent =
						data.path !== undefined && data.path.length > 0
							? data.path.map((p) => p.id).join('/')
							: node.path;
					node.path =
						(canonicalParent !== '' ? canonicalParent + '/' : '') +
						firstSub.id;
					node.total = this.knownTotals.get(firstSub.id) ?? -1;
					node.lastPage = 0;
					this.loadFirstNodePage(node, pswp);
					return;
				}
				node.items.push(...newItems);
				node.hasMore = data.more ?? false;
				node.fullyLoaded = !node.hasMore;
				if (node.fullyLoaded && node.total < 0) {
					node.total = node.items.length;
				}
				this.appendItemsToDatasource(newItems, pswp);
			}
		).fail(() => {
			node.loadingMore = false;
		});
	}

	private loadMoreForNode(node: FolderNode, pswp: PhotoSwipe): void {
		if (node.loadingMore) {
			return;
		}
		node.loadingMore = true;
		node.lastPage++;

		void $.get(
			avpvhShortcodeLocalize.ajax_url,
			this.pageRequest(node.path, node.lastPage),
			(data: PageResponse) => {
				node.loadingMore = false;
				if (isError(data)) {
					return;
				}
				const newItems = Shortcode.pageResponseToSlideItems(
					data,
					node.pathNames
				);
				node.items.push(...newItems);
				node.hasMore = data.more ?? false;
				node.fullyLoaded = !node.hasMore;
				if (node.fullyLoaded && node.total < 0) {
					node.total = node.items.length;
				}
				this.appendItemsToDatasource(newItems, pswp);
			}
		).fail(() => {
			node.loadingMore = false;
		});
	}

	private appendItemsToDatasource(
		newItems: Array<HTMLElement>,
		pswp: PhotoSwipe
	): void {
		if (this.lightbox.pswp !== pswp || newItems.length === 0) {
			return;
		}
		const ds = pswp.options.dataSource as Record<string, unknown>;
		const existing = Array.isArray(ds['items'])
			? (ds['items'] as Array<HTMLElement>)
			: [];
		ds['items'] = [...existing, ...newItems];
		// PhotoSwipe only preloads neighbours when a slide changes. These items
		// were appended while the old last slide remained active, so explicitly
		// start loading the first new-folder item before restarting the slideshow.
		pswp.contentLoader.loadSlideByIndex(existing.length);
		// Refresh the counter so the total updates if a node just became fully
		// loaded (total was ? and now we know the exact count).
		const { node, localIndex } = this.getNodeForIndex(pswp.currIndex);
		Shortcode.updateNodeCounter(pswp, node, localIndex);
		// If the slideshow was stalled waiting at the last item, restart it.
		if (!this.slideshowPaused && this.slideshowTimer === null) {
			this.startSlideshow(pswp);
		}
	}

	private static pageResponseToSlideItems(
		data: PageSuccessResponse,
		pathNames: string
	): Array<HTMLElement> {
		const items: Array<HTMLElement> = [];
		const prefix = pathNames !== '' ? pathNames + '/' : '';
		for (const image of data.images ?? []) {
			const el = document.createElement('a');
			el.className = 'avpvh-grid-a';
			const thumbRot = image.thumb_rotation ?? 0;
			const lightRot = image.light_rotation ?? 0;
			const effectiveRot = thumbRot !== 0 ? thumbRot : lightRot;
			const swapsAxes = effectiveRot === 90 || effectiveRot === 270;
			const previewDimensions = Shortcode.previewDimensions(
				image.width,
				image.height
			);
			const pswpW = swapsAxes
				? previewDimensions.height
				: previewDimensions.width;
			const pswpH = swapsAxes
				? previewDimensions.width
				: previewDimensions.height;
			el.dataset['pswpWidth'] = String(pswpW);
			el.dataset['pswpHeight'] = String(pswpH);
			el.dataset['avpvhId'] = image.id;
			el.dataset['avpvhFolderId'] = image.folder_id;
			el.dataset['avpvhCaption'] = image.description;
			el.dataset['avpvhFullpath'] =
				image.full_path ?? prefix + image.name;
			el.dataset['avpvhExif'] = Shortcode.formatExifString(image.exif);
			const driveRot = image.rotation ?? 0;
			el.dataset['avpvhRotation'] = String(lightRot);
			el.dataset['avpvhDriveRotation'] = String(driveRot);
			el.dataset['avpvhThumbRotation'] = String(
				image.thumb_rotation ?? 0
			);
			if (image.light_h_flip === true) {
				el.dataset['avpvhHflip'] = '1';
			}
			if (image.light_v_flip === true) {
				el.dataset['avpvhVflip'] = '1';
			}
			if (image.light_has_correction === true) {
				el.dataset['avpvhHasCorrection'] = '1';
			}
			if (image.thumb_h_flip === true) {
				el.dataset['avpvhThumbHflip'] = '1';
			}
			if (image.thumb_v_flip === true) {
				el.dataset['avpvhThumbVflip'] = '1';
			}
			el.href = image.image;
			if (avpvhShortcodeLocalize.is_admin === 'true') {
				const iconEl = document.createElement('button');
				iconEl.className = 'avpvh-exif-icon';
				iconEl.type = 'button';
				iconEl.title = 'Open in EXIF Inspector';
				iconEl.textContent = '⚙';
				const iconHref =
					avpvhShortcodeLocalize.exif_inspector_url +
					'&avpvh_file_id=' +
					image.id;
				iconEl.addEventListener('click', (e) => {
					e.stopPropagation();
					window.open(iconHref, '_blank', 'noopener');
				});
				el.appendChild(iconEl);
			}
			items.push(el);
		}
		for (const video of data.videos ?? []) {
			if (
				'' ===
				document.createElement('video').canPlayType(video.mimeType)
			) {
				continue;
			}
			const el = document.createElement('a');
			el.className = 'avpvh-grid-a';
			el.dataset['pswpWidth'] = String(
				video.width > 0 ? video.width : 1920
			);
			el.dataset['pswpHeight'] = String(
				video.height > 0 ? video.height : 1080
			);
			el.dataset['pswpType'] = 'video';
			el.dataset['avpvhId'] = video.id;
			el.dataset['avpvhVideoSrc'] = video.src;
			el.dataset['avpvhVideoMime'] = video.mimeType;
			el.dataset['avpvhFullpath'] = prefix + video.name;
			el.href = video.src;
			items.push(el);
		}
		return items;
	}

	private static previewDimensions(
		width: number,
		height: number
	): { width: number; height: number } {
		const sourceWidth = width > 0 ? width : 2000;
		const sourceHeight = height > 0 ? height : 1500;
		return {
			width: sourceWidth,
			height: sourceHeight,
		};
	}

	private static maxRowItemsFor(
		isPortraitMode: boolean,
		isWideMode: boolean,
		hasPortrait: boolean
	): number {
		if (isPortraitMode) {
			return 2;
		}
		if (isWideMode) {
			return hasPortrait ? 3 : 4;
		}
		return hasPortrait ? 2 : 3;
	}

	private static targetHeightFor(
		isPortraitMode: boolean,
		isWideMode: boolean,
		hasPortrait: boolean,
		baseTargetHeight: number
	): number {
		if (isPortraitMode) {
			return 380;
		}
		if (isWideMode) {
			return hasPortrait ? 350 : 250;
		}
		return hasPortrait ? 320 : baseTargetHeight;
	}

	private static computeJustifiedLayout(
		ratios: Array<number>,
		containerWidth: number,
		baseTargetHeight: number,
		boxSpacing: number,
		isWideMode: boolean,
		isPortraitMode: boolean
	): {
		containerHeight: number;
		boxes: Array<{
			top: number;
			left: number;
			width: number;
			height: number;
		}>;
	} {
		const boxes: Array<{
			top: number;
			left: number;
			width: number;
			height: number;
		}> = [];
		if (ratios.length === 0 || containerWidth <= 0) {
			return { containerHeight: 0, boxes: [] };
		}

		const topPadding = 10;
		let currentTop = topPadding;
		let i = 0;

		while (i < ratios.length) {
			const rowIndices: Array<number> = [i];
			let hasPortrait = ratios[i] < 0.95;
			let maxRowItems = Shortcode.maxRowItemsFor(
				isPortraitMode,
				isWideMode,
				hasPortrait
			);

			if (containerWidth < 600) {
				maxRowItems = Math.min(maxRowItems, 2);
			}

			let j = i + 1;
			while (j < ratios.length && rowIndices.length < maxRowItems) {
				const nextRatio = ratios[j];
				if (nextRatio < 0.95) {
					hasPortrait = true;
				}
				const targetMax = Shortcode.maxRowItemsFor(
					isPortraitMode,
					isWideMode,
					hasPortrait
				);
				if (rowIndices.length >= targetMax) {
					break;
				}
				rowIndices.push(j);
				j++;
			}

			const totalGaps = (rowIndices.length - 1) * boxSpacing;
			const availableWidth = containerWidth - totalGaps;
			const rowSumRatio = rowIndices.reduce(
				(sum, idx) => sum + ratios[idx],
				0
			);

			let rowHeight = availableWidth / rowSumRatio;

			const targetHeight = Shortcode.targetHeightFor(
				isPortraitMode,
				isWideMode,
				hasPortrait,
				baseTargetHeight
			);

			if (j === ratios.length && rowHeight > targetHeight * 1.35) {
				rowHeight = targetHeight;
			}

			// Round each tile's edges, not its width: rounding the widths one
			// by one added up, so rows ended a pixel or two before or past
			// the container's edge. A full row ends exactly at the edge.
			const fullRow = rowHeight === availableWidth / rowSumRatio;
			const lastIdx = rowIndices[rowIndices.length - 1];
			const top = Math.round(currentTop);
			const height = Math.round(currentTop + rowHeight) - top;
			let exactLeft = 0;
			for (const idx of rowIndices) {
				const left = Math.round(exactLeft);
				exactLeft += ratios[idx] * rowHeight;
				const right =
					fullRow && idx === lastIdx
						? containerWidth
						: Math.round(exactLeft);
				boxes[idx] = { top, left, width: right - left, height };
				exactLeft += boxSpacing;
			}

			currentTop += rowHeight + boxSpacing;
			i = j;
		}

		return {
			containerHeight: Math.round(currentTop),
			boxes,
		};
	}

	// ─────────────────────────────────────────────────────────────────────────

	public onLightboxNavigation(e: JQuery): void {
		const page = $(e).data('avpvh-page') as string;
		history.replaceState(
			history.state,
			'',
			this.pageQueryParameter.add(page)
		);
	}

	public onLightboxQuit(): void {
		history.replaceState(
			history.state,
			'',
			this.pageQueryParameter.remove()
		);
	}

	public toggleWideMode(enable?: boolean): void {
		const next = enable ?? !this.isWideMode;
		this.isWideMode = next;
		if (next) {
			this.isPortraitMode = false;
		}
		try {
			localStorage.setItem(
				'avpvh_gallery_wide',
				this.isWideMode ? '1' : '0'
			);
			localStorage.setItem(
				'avpvh_gallery_portrait',
				this.isPortraitMode ? '1' : '0'
			);
		} catch {
			/* ignore */
		}
		this.updateModeButtonsUI();
		this.reflow();
	}

	public togglePortraitMode(enable?: boolean): void {
		const next = enable ?? !this.isPortraitMode;
		this.isPortraitMode = next;
		if (next) {
			this.isWideMode = false;
		}
		try {
			localStorage.setItem(
				'avpvh_gallery_portrait',
				this.isPortraitMode ? '1' : '0'
			);
			localStorage.setItem(
				'avpvh_gallery_wide',
				this.isWideMode ? '1' : '0'
			);
		} catch {
			/* ignore */
		}
		this.updateModeButtonsUI();
		this.reflow();
	}

	private updateModeButtonsUI(): void {
		this.container.toggleClass('alignwide avpvh-expanded', this.isWideMode);
		this.container.toggleClass('avpvh-mode-portrait', this.isPortraitMode);
		this.container
			.find('.avpvh-mode-wide-btn')
			.toggleClass('active', this.isWideMode);
		this.container
			.find('.avpvh-mode-portrait-btn')
			.toggleClass('active', this.isPortraitMode);
	}

	// After successfully excluding the photo/video currently shown in the
	// lightbox: drop its thumbnail from the background grid immediately
	// (rather than requiring a page refresh to see the effect) and move on
	// to the next slide — staying on a slide that was just excluded is
	// confusing, and this also matches a triage workflow of excluding
	// several photos in a row.
	private removeFromGridAndAdvance(
		instance: PhotoSwipe,
		fileId: string
	): void {
		const items =
			(instance.options.dataSource as { items?: Array<HTMLElement> })
				.items ?? [];
		const gridItem = items.find(
			(item) => item.dataset['avpvhId'] === fileId
		);
		gridItem?.remove();
		this.reflow();
		if (instance.currIndex < instance.getNumItems() - 1) {
			instance.next();
		} else {
			instance.close();
		}
	}

	public reflow(): void {
		const loaded: Array<boolean> = [];
		const ratios: Array<number> = [];
		this.container
			.find('.avpvh-gallery')
			.children()
			.each((i, child) => {
				$(child).css('display', 'inline-block');
				let ratio = Number.NaN;
				const gridImage = child.querySelector('.avpvh-grid-img');
				const thumbRotation = Number.parseInt(
					child.dataset['avpvhThumbRotation'] ?? '0',
					10
				);
				const pswpWidth = $(child).attr('data-pswp-width');
				const pswpHeight = $(child).attr('data-pswp-height');
				if (
					gridImage instanceof HTMLImageElement &&
					gridImage.naturalWidth > 0 &&
					gridImage.naturalHeight > 0 &&
					child.dataset['avpvhThumbRotation'] !== undefined
				) {
					ratio = gridImage.naturalWidth / gridImage.naturalHeight;
					if (thumbRotation === 90 || thumbRotation === 270) {
						ratio = 1 / ratio;
					}
				} else if (
					pswpWidth !== undefined &&
					pswpHeight !== undefined
				) {
					ratio =
						Number.parseFloat(pswpWidth) /
						Number.parseFloat(pswpHeight);
				} else {
					const image = child.firstChild as HTMLImageElement;
					if (
						image instanceof HTMLImageElement &&
						image.naturalWidth > 0 &&
						image.naturalHeight > 0
					) {
						ratio = image.naturalWidth / image.naturalHeight;
					}
				}
				if (0 < $(child).find('svg').length) {
					const bbox = (
						$(child).find('svg')[0] as SVGGraphicsElement
					).getBBox();
					ratio = bbox.width / bbox.height;
				}
				if ($(child).hasClass('avpvh-grid-square')) {
					ratio = 1;
				}
				if (Number.isNaN(ratio)) {
					loaded[i] = false;
				} else {
					loaded[i] = true;
					ratios.push(ratio);
				}
				$(child).css('position', 'absolute');
			});
		if (0 < ratios.length) {
			this.container.find('.avpvh-loading').remove();
		}
		const baseHeight = Number.parseInt(
			avpvhShortcodeLocalize.grid_height,
			10
		);
		const boxSpacing = Number.parseInt(
			avpvhShortcodeLocalize.grid_spacing,
			10
		);
		const galleryEl = this.container.find('.avpvh-gallery');
		// Whole pixels: a full row ends exactly here (see computeJustifiedLayout).
		const containerWidth = Math.floor(galleryEl.width() ?? 800);

		const positions = Shortcode.computeJustifiedLayout(
			ratios,
			containerWidth,
			baseHeight,
			boxSpacing,
			this.isWideMode,
			this.isPortraitMode
		);
		galleryEl.height(positions.containerHeight);
		let j = 0;
		this.container
			.find('.avpvh-gallery')
			.children()
			.each((i, child) => {
				if (!loaded[i]) {
					$(child).css('display', 'none');
					return;
				}
				const box = positions.boxes[j];
				const containerPosition = this.container
					.find('.avpvh-gallery')
					.position();
				// The gallery itself can sit on a fractional position (a
				// centred column); round, so tiles land on whole pixels
				// instead of half ones (soft edges, 1 px seams).
				$(child).css(
					'top',
					Math.round(box.top + containerPosition.top)
				);
				$(child).css(
					'left',
					Math.round(box.left + containerPosition.left)
				);
				$(child).width(box.width);
				$(child).height(box.height);
				const gridImage = child.querySelector('.avpvh-grid-img');
				if (gridImage instanceof HTMLImageElement) {
					const thumbRotation = Number.parseInt(
						child.dataset['avpvhThumbRotation'] ?? '0',
						10
					);
					const quarterTurn =
						thumbRotation === 90 || thumbRotation === 270;
					gridImage.style.setProperty(
						'width',
						`${String(quarterTurn ? box.height : box.width)}px`,
						'important'
					);
					gridImage.style.setProperty(
						'height',
						`${String(quarterTurn ? box.width : box.height)}px`,
						'important'
					);
				}
				j++;
			});
		this.container.find('.avpvh-gallery').height(positions.containerHeight);
	}

	private reflowTimer(): void {
		ShortcodeRegistry.reflowAll();
		if (this.loading) {
			setTimeout(() => {
				this.reflowTimer();
			}, 250);
		}
	}

	// Back/forward: shows the folder in the URL — or, while filtering, keeps
	// the filter, limited to that folder unless it's the gallery's top.
	private init(): void {
		const newPath = this.pathQueryParameter.get();
		if (this.path === newPath) {
			return;
		}
		this.path = newPath;
		this.showFolder();
	}

	// The first view: the user's remembered filter if there is one — only
	// within the folder when the link names one — else the folder.
	private start(): void {
		const saved = avpvhShortcodeLocalize.saved_filter;
		if (
			'' !== avpvhShortcodeLocalize.rest_nonce &&
			saved !== null &&
			isActiveFilter(saved.conditions)
		) {
			this.filterFolders = saved.folders ?? [];
			if (
				this.filterFolders.length === 0 &&
				saved.here &&
				this.path !== ''
			) {
				const id = this.path.split('/').pop() ?? '';
				this.filterFolders = [
					{ id, name: 'Deze map', path: this.path },
				];
			}
			this.sortOrder = saved.sort ?? this.sortOrder;
			this.getFiltered(saved.conditions);
		} else {
			this.get();
		}
	}

	// Remembers the current filter (or none) for the user, if it changed.
	private rememberFilter(): void {
		if ('' === avpvhShortcodeLocalize.rest_nonce) {
			return;
		}
		const state =
			this.filter !== null && isActiveFilter(this.filter)
				? {
						conditions: this.filter,
						folders: this.filterFolders,
						sort: this.sortOrder,
					}
				: null;
		const json = JSON.stringify(state);
		if (json !== this.rememberedFilter) {
			this.rememberedFilter = json;
			rememberFilter(
				avpvhShortcodeLocalize.ajax_url,
				avpvhShortcodeLocalize.tag_nonce,
				state
			);
		}
	}

	private async saveNamedFilter(
		name: string,
		id: string
	): Promise<Array<SavedFilter>> {
		if (this.filter === null) {
			return this.savedFilters;
		}
		const response = await fetch(avpvhShortcodeLocalize.ajax_url, {
			method: 'POST',
			credentials: 'include',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				action: 'gallery_filter_preset_save',
				id,
				name,
				state: JSON.stringify({
					conditions: this.filter,
					folders: this.filterFolders,
					sort: this.sortOrder,
				}),
				_ajax_nonce: avpvhShortcodeLocalize.tag_nonce,
			}).toString(),
		});
		const result = (await response.json()) as {
			success?: boolean;
			data?: { filters?: Array<SavedFilter>; message?: string };
		};
		if (result.success !== true) {
			throw new Error(result.data?.message ?? 'Opslaan mislukt');
		}
		this.savedFilters = result.data?.filters ?? this.savedFilters;
		return this.savedFilters;
	}

	// Whom a named filter can be shared with (fetched once).
	private recipientsRequest: Promise<FilterRecipients> | null = null;

	private async filterRecipients(): Promise<FilterRecipients> {
		this.recipientsRequest ??= fetch(
			`${avpvhShortcodeLocalize.ajax_url}?action=gallery_filter_recipients`,
			{ credentials: 'include' }
		)
			.then(
				async (response) =>
					(await response.json()) as {
						success?: boolean;
						data?: FilterRecipients;
					}
			)
			.then((result) => result.data ?? { users: [], groups: [] });
		return this.recipientsRequest;
	}

	private async shareSavedFilter(
		id: string,
		users: Array<number>,
		groups: Array<string>
	): Promise<Array<SavedFilter>> {
		const response = await fetch(avpvhShortcodeLocalize.ajax_url, {
			method: 'POST',
			credentials: 'include',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				action: 'gallery_filter_share',
				id,
				users: JSON.stringify(users),
				groups: JSON.stringify(groups),
				_ajax_nonce: avpvhShortcodeLocalize.tag_nonce,
			}).toString(),
		});
		const result = (await response.json()) as {
			success?: boolean;
			data?: { filters?: Array<SavedFilter>; message?: string };
		};
		if (result.success !== true) {
			throw new Error(result.data?.message ?? 'Delen mislukt');
		}
		this.savedFilters = result.data?.filters ?? this.savedFilters;
		return this.savedFilters;
	}

	private async deleteSavedFilter(id: string): Promise<Array<SavedFilter>> {
		const response = await fetch(avpvhShortcodeLocalize.ajax_url, {
			method: 'POST',
			credentials: 'include',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				action: 'gallery_filter_preset_delete',
				id,
				_ajax_nonce: avpvhShortcodeLocalize.tag_nonce,
			}).toString(),
		});
		const result = (await response.json()) as {
			success?: boolean;
			data?: { filters?: Array<SavedFilter> };
		};
		if (result.success === true) {
			this.savedFilters = result.data?.filters ?? this.savedFilters;
		}
		return this.savedFilters;
	}

	private get(): void {
		const epoch = ++this.getEpoch;
		this.filter = null;
		this.filterTotal = null;
		this.rememberFilter();
		this.path = this.pathQueryParameter.get();
		this.lastPage = Number.parseInt(this.pageQueryParameter.get()) || 1;
		this.container
			.find('.avpvh-gallery')
			.replaceWith('<div class="avpvh-loading"><div></div></div>');
		this.container.find('.avpvh-more-button').remove();
		ShortcodeRegistry.reflowAll();

		const cacheKey = `gallery-${this.sortOrder}-${this.hash}-${this.path}-${this.lastPage.toString()}`;
		if (Shortcode.cache.has(cacheKey)) {
			const cachedData = Shortcode.cache.get(cacheKey) as GalleryResponse;
			if (isError(cachedData)) {
				this.container.html(
					printError(cachedData, avpvhShortcodeLocalize)
				);
			} else {
				this.getSuccess(cachedData);
			}
			return;
		}

		void $.get(
			avpvhShortcodeLocalize.ajax_url,
			{
				action: 'gallery',
				sort: this.sortOrder,
				hash: this.hash,
				path: this.path,
				page: this.lastPage,
			},
			(data: GalleryResponse) => {
				if (epoch !== this.getEpoch) {
					return;
				}
				if (isError(data)) {
					this.container.html(
						printError(data, avpvhShortcodeLocalize)
					);
					return;
				}
				Shortcode.cache.set(cacheKey, data);
				this.getSuccess(data);
			}
		).fail(() => {
			if (epoch !== this.getEpoch) {
				return;
			}
			this.container.html(
				printError(
					{ error: avpvhShortcodeLocalize.server_error },
					avpvhShortcodeLocalize
				)
			);
		});
	}

	private getSuccess(data: GallerySuccessResponse): void {
		this.currentPathNames = (data.path ?? []).map((c) => c.name).join('/');
		const pageLength =
			((data.directories ? data.directories.length : 0) +
				(data.images ? data.images.length : 0) +
				(data.videos ? data.videos.length : 0)) /
			this.lastPage;
		let html = '';
		let currentPage = 1;
		let remaining = pageLength;
		if (data.path !== undefined && 0 < data.path.length) {
			html += this.renderBreadcrumbs(data.path);
		}
		if (
			(data.directories !== undefined && 0 < data.directories.length) ||
			(data.images !== undefined && 0 < data.images.length) ||
			(data.videos !== undefined && 0 < data.videos.length)
		) {
			html +=
				'<div class="avpvh-loading">' +
				'<div>' +
				'</div>' +
				'</div>' +
				'<div class="avpvh-gallery">';
			if (data.directories) {
				$.each(data.directories, (_, directory) => {
					html += this.renderDirectory(directory);
					remaining--;
					if (0 === remaining) {
						remaining = pageLength;
						currentPage++;
					}
				});
			}
			if (data.images) {
				$.each(data.images, (_, image) => {
					html += this.renderImage(currentPage, image);
					remaining--;
					if (0 === remaining) {
						remaining = pageLength;
						currentPage++;
					}
				});
			}
			if (data.videos) {
				$.each(data.videos, (_, video) => {
					if (
						'' !==
						document
							.createElement('video')
							.canPlayType(video.mimeType)
					) {
						html += this.renderVideo(currentPage, video);
					}
					remaining--;
					if (0 === remaining) {
						remaining = pageLength;
						currentPage++;
					}
				});
			}
			html += '</div>';
			if (data.more === true) {
				html += Shortcode.renderMoreButton();
			}
		} else {
			html +=
				'<div class="avpvh-gallery">' +
				avpvhShortcodeLocalize.empty_gallery +
				'</div>';
		}
		this.container.html(html);
		this.mountFilterBar();
		this.hasMore = data.more ?? false;
		this.storeKnownTotals(data.directories);
		this.postLoad();
		this.openLightboxIfPending();
	}

	// Marking by right-click in the grid, for logged-in users.
	private setupMarking(): void {
		if ('' === avpvhShortcodeLocalize.rest_nonce) {
			return;
		}
		enableMarking(
			avpvhShortcodeLocalize.ajax_url,
			avpvhShortcodeLocalize.tag_nonce,
			this.container[0]
		);
	}

	// Shows the stars on the thumbnails, for logged-in users.
	private refreshMarks(): void {
		if ('' !== avpvhShortcodeLocalize.rest_nonce) {
			void showMarks(avpvhShortcodeLocalize.ajax_url, this.container[0]);
		}
	}

	// The filter bar above the grid, for logged-in users (the filter
	// endpoints are wp_ajax_-only).
	private mountFilterBar(): void {
		if ('' === avpvhShortcodeLocalize.rest_nonce) {
			return;
		}
		const bar = buildFilterBar({
			ajaxUrl: avpvhShortcodeLocalize.ajax_url,
			canFilterVoters:
				avpvhShortcodeLocalize.can_filter_voters === 'true',
			conditions: this.filter ?? this.draftConditions,
			total: this.filterTotal,
			scope: {
				selected: this.filterFolders,
				load: async (path) => {
					const listing = await this.fetchFolder(path);
					return (listing?.directories ?? []).map((directory) => ({
						id: directory.id,
						name: directory.name,
						path:
							'' === path
								? directory.id
								: `${path}/${directory.id}`,
					}));
				},
				onChange: (folders) => {
					this.filterFolders = folders;
					if (this.filter !== null) {
						this.getFiltered(this.filter);
					}
				},
			},
			sort: {
				order: this.sortOrder,
				onChange: (order) => {
					this.sortOrder = order;
					try {
						localStorage.setItem('avpvh_gallery_sort', order);
					} catch {
						// Not remembered; still used for this page view.
					}
					if (this.filter !== null) {
						this.getFiltered(this.filter);
					} else {
						this.get();
					}
				},
			},
			share: {
				enabled: avpvhShortcodeLocalize.can_share === 'true',
				captions: avpvhShortcodeLocalize.can_caption === 'true',
				google:
					avpvhShortcodeLocalize.google_known === 'true'
						? avpvhShortcodeLocalize.google
						: '',
				folders: this.filterFolders,
				sort: this.sortOrder,
				nonce: avpvhShortcodeLocalize.tag_nonce,
			},
			library: {
				filters: this.savedFilters,
				shared: avpvhShortcodeLocalize.shared_filters,
				recipients: async () => this.filterRecipients(),
				onShare: async (id, users, groups) =>
					this.shareSavedFilter(id, users, groups),
				onApply: (saved) => {
					this.filterFolders = saved.folders;
					this.sortOrder = saved.sort;
					this.getFiltered(saved.conditions);
				},
				onDelete: async (id) => this.deleteSavedFilter(id),
				onSave: async (name, id) => this.saveNamedFilter(name, id),
			},
			onChange: (conditions) => {
				if (isActiveFilter(conditions)) {
					this.draftConditions = [];
					this.getFiltered(conditions);
				} else {
					this.draftConditions = conditions;
					this.get();
				}
			},
		});
		this.container.prepend(bar);
	}

	// Shows the first page of photos matching a filter, across the whole
	// gallery or only the current folder, in place of the folder view.
	private getFiltered(conditions: Array<FilterCondition>): void {
		const epoch = ++this.getEpoch;
		this.filter = conditions;
		this.filterTotal = null;
		this.rememberFilter();
		this.lastPage = 1;
		this.container.html('<div class="avpvh-loading"><div></div></div>');
		this.mountFilterBar();
		void $.get(
			avpvhShortcodeLocalize.ajax_url,
			{
				action: 'gallery_filter',
				sort: this.sortOrder,
				hash: this.hash,
				page: 1,
				conditions: conditionsParam(conditions),
				folders: JSON.stringify(this.filterFolderIds()),
			},
			(data: PageResponse & { total?: number }) => {
				if (epoch !== this.getEpoch) {
					return;
				}
				if (isError(data)) {
					this.container.html(
						printError(data, avpvhShortcodeLocalize)
					);
					return;
				}
				this.filterTotal = data.total ?? 0;
				// While filtering, folder navigation lives in the compact
				// checkbox tree rather than taking over the photo grid.
				this.getSuccess({
					images: data.images ?? [],
					more: data.more ?? false,
				});
			}
		).fail(() => {
			if (epoch !== this.getEpoch) {
				return;
			}
			this.container.html(
				printError(
					{ error: avpvhShortcodeLocalize.server_error },
					avpvhShortcodeLocalize
				)
			);
		});
	}

	// A folder's first page (cached like get()'s), for its breadcrumbs and
	// subfolders; null if it can't be loaded.
	private async fetchFolder(
		path: string
	): Promise<GallerySuccessResponse | null> {
		const cacheKey = `gallery-${this.sortOrder}-${this.hash}-${path}-1`;
		let data = Shortcode.cache.get(cacheKey) as GalleryResponse | undefined;
		if (data === undefined) {
			try {
				data = (await $.get(avpvhShortcodeLocalize.ajax_url, {
					action: 'gallery',
					sort: this.sortOrder,
					hash: this.hash,
					path,
					page: 1,
				})) as GalleryResponse;
			} catch {
				return null;
			}
			Shortcode.cache.set(cacheKey, data);
		}
		return isError(data) ? null : data;
	}

	// Shows the folder now in this.path: with the filter on (limited to
	// that folder, unless it's the gallery's top) while filtering, else
	// the folder itself.
	private showFolder(): void {
		this.path = this.pathQueryParameter.get();
		if (this.filter !== null && isActiveFilter(this.filter)) {
			if (this.path !== '') {
				const id = this.path.split('/').pop() ?? '';
				this.filterFolders = [
					{ id, name: 'Deze map', path: this.path },
				];
			}
			this.getFiltered(this.filter);
		} else {
			this.get();
		}
	}

	// The request for one more page: of the folder, or of the filter results.
	private pageRequest(path: string, page: number): Record<string, unknown> {
		return this.filter !== null
			? {
					action: 'gallery_filter',
					sort: this.sortOrder,
					hash: this.hash,
					page,
					conditions: conditionsParam(this.filter),
					folders: JSON.stringify(this.filterFolderIds()),
				}
			: {
					action: 'page',
					sort: this.sortOrder,
					hash: this.hash,
					path,
					page,
				};
	}

	// The folder a filter is limited to ("Alleen deze map"), or '' for the
	// whole gallery.
	private filterFolderIds(): Array<string> {
		return folderIds(this.filterFolders);
	}

	private openLightboxIfPending(): void {
		if (this.pendingLightboxOpen !== null) {
			const action = this.pendingLightboxOpen;
			this.pendingLightboxOpen = null;
			const links = this.container
				.find('a.avpvh-grid-a[data-pswp-width]')
				.get();
			if (0 < links.length) {
				const index = 'first' === action ? 0 : links.length - 1;
				const openPswp = this.lightbox.pswp;
				if (openPswp !== undefined) {
					// Backward boundary or subfolder dive: close and instantly reopen
					// in the new folder. Zero animation durations make the transition
					// feel like a seamless cut.
					const origShow =
						this.lightbox.options.showAnimationDuration ?? 333;
					openPswp.options.hideAnimationDuration = 0;
					openPswp.on('destroy', () => {
						this.lightbox.options.showAnimationDuration = 0;
						this.lightbox.loadAndOpen(index);
						requestAnimationFrame(() => {
							this.lightbox.options.showAnimationDuration =
								origShow;
							const p = this.lightbox.pswp;
							if (p !== undefined) {
								p.options.showAnimationDuration = origShow;
							}
						});
					});
					openPswp.close();
				} else {
					this.lightbox.loadAndOpen(index);
				}
			} else {
				// No direct photos — folder contains only subfolders.
				// Dive into the first (or last) subfolder and try again.
				const subdirs = this.container
					.find('a.avpvh-grid-a[data-avpvh-path]')
					.get() as Array<HTMLAnchorElement>;
				if (subdirs.length > 0) {
					const target =
						'first' === action
							? subdirs[0]
							: subdirs[subdirs.length - 1];
					const subPath = $(target).data('avpvhPath') as string;
					if (subPath) {
						this.pendingLightboxOpen = action;
						history.replaceState(
							{},
							'',
							this.pathQueryParameter.add(subPath)
						);
						this.path = subPath;
						this.get();
					}
				}
			}
		} else if (this.lightbox.pswp === undefined) {
			// Only try to open from hash when the lightbox is not already open;
			// a get() triggered by onLightboxNodeChange must not spawn a second instance.
			this.openFromHash();
		}
	}

	// Reopens the photo in the URL (#<file id>), e.g. after a reload. The
	// lightbox may have been further into the folder than the grid's first
	// page, so load more pages until the photo turns up.
	private openFromHash(): void {
		const hash = window.location.hash.replace(/^#/, '');
		if ('' === hash) {
			this.hashSeekPages = 0;
			return;
		}
		const links = this.container
			.find('a.avpvh-grid-a[data-pswp-width]')
			.get();
		const index = links.findIndex((el) => el.dataset['avpvhId'] === hash);
		if (0 <= index) {
			this.hashSeekPages = 0;
			this.lightbox.loadAndOpen(index);
		} else if (
			this.hasMore &&
			this.filter === null &&
			this.hashSeekPages < Shortcode.HASH_SEEK_MAX_PAGES
		) {
			this.hashSeekPages += 1;
			this.add();
		} else {
			this.hashSeekPages = 0;
		}
	}

	private add(): void {
		this.lastPage += 1;
		this.container
			.find('.avpvh-gallery')
			.after(
				'<div class="avpvh-loading">' + '<div>' + '</div>' + '</div>'
			);
		this.container.find('.avpvh-more-button').remove();

		const cacheKey = `page-${this.sortOrder}-${this.hash}-${this.pathQueryParameter.get()}-${JSON.stringify(this.filter)}-${JSON.stringify(this.filterFolderIds())}-${this.lastPage.toString()}`;
		if (Shortcode.cache.has(cacheKey)) {
			const cachedData = Shortcode.cache.get(cacheKey) as PageResponse;
			if (isError(cachedData)) {
				this.container
					.find('.avpvh-loading')
					.replaceWith(
						printError(cachedData, avpvhShortcodeLocalize)
					);
				this.container.find('.avpvh-more-button').remove();
			} else {
				this.addSuccess(cachedData);
			}
			return;
		}

		void $.get(
			avpvhShortcodeLocalize.ajax_url,
			this.pageRequest(this.pathQueryParameter.get(), this.lastPage),
			(data: PageResponse) => {
				if (isError(data)) {
					this.container
						.find('.avpvh-loading')
						.replaceWith(printError(data, avpvhShortcodeLocalize));
					this.container.find('.avpvh-more-button').remove();
					return;
				}
				Shortcode.cache.set(cacheKey, data);
				this.addSuccess(data);
			}
		).fail(() => {
			this.container
				.find('.avpvh-loading')
				.replaceWith(
					printError(
						{ error: avpvhShortcodeLocalize.server_error },
						avpvhShortcodeLocalize
					)
				);
			this.container.find('.avpvh-more-button').remove();
		});
	}

	private addSuccess(data: PageSuccessResponse): void {
		let html = '';
		$.each(data.directories, (_, directory) => {
			html += this.renderDirectory(directory);
		});
		$.each(data.images, (_, image) => {
			html += this.renderImage(this.lastPage, image);
		});
		$.each(data.videos, (_, video) => {
			html += this.renderVideo(this.lastPage, video);
		});
		this.container.find('.avpvh-gallery').append(html);
		this.hasMore = data.more ?? false;
		if (data.more === true) {
			this.container.append(Shortcode.renderMoreButton());
		}
		this.container.find('.avpvh-loading').remove();
		this.postLoad();
		if (0 < this.hashSeekPages && this.lightbox.pswp === undefined) {
			this.openFromHash();
		}
	}

	private fixPhotoSwipeDimensions(): void {
		this.container.find('a.avpvh-grid-a[data-pswp-width]').each((_, el) => {
			const img = el.querySelector('img');
			if (
				img === null ||
				img.naturalWidth === 0 ||
				img.naturalHeight === 0
			) {
				return;
			}
			// Extract the preview size from the href URL which ends with =s{size}
			const sizeMatch = /=s(\d+)$/.exec((el as HTMLAnchorElement).href);
			if (sizeMatch === null) {
				return;
			}
			const size = Number.parseInt(sizeMatch[1], 10);
			// Use the thumbnail's natural dimensions to determine the true display aspect ratio.
			// Google Drive serves =h{n} thumbnails in display orientation (Drive's own EXIF
			// rotation applied), so naturalWidth/naturalHeight reflects the correct
			// portrait/landscape proportions FOR THAT ROTATION. But the lightbox's full-size
			// image is rotated by the *effective* rotation (a user correction, when set,
			// overrides Drive's own) — if that differs from Drive's rotation by a 90°
			// step, the thumbnail's orientation no longer matches what the lightbox will
			// actually show, so transpose the ratio to compensate.
			const driveRotation = Number.parseInt(
				el.dataset['avpvhDriveRotation'] ?? '0',
				10
			);
			const effectiveRotation = Number.parseInt(
				el.dataset['avpvhRotation'] ?? '0',
				10
			);
			const driveSwapped = [90, 270].includes(driveRotation);
			const effectiveSwapped = [90, 270].includes(effectiveRotation);
			let ratio = img.naturalWidth / img.naturalHeight;
			if (driveSwapped !== effectiveSwapped) {
				ratio = 1 / ratio;
			}
			let newW = 0;
			let newH = 0;
			if (ratio >= 1) {
				// Landscape: width is the longest side
				newW = size;
				newH = Math.round(size / ratio);
			} else {
				// Portrait: height is the longest side
				newH = size;
				newW = Math.round(size * ratio);
			}
			el.dataset['pswpWidth'] = String(newW);
			el.dataset['pswpHeight'] = String(newH);
		});
	}

	private postLoad(): void {
		this.refreshMarks();
		this.refreshBreadcrumbSiblingVisibility();
		this.container
			.find('a[data-avpvh-path]')
			.off('click.avpvh')
			.on('click.avpvh', (e) => {
				history.pushState(
					{},
					'',
					this.pathQueryParameter.add(
						$(e.currentTarget).data('avpvhPath') as string
					)
				);
				this.showFolder();
				return false;
			});
		this.container
			.find('.avpvh-breadcrumb-sibling')
			.off('click.avpvh')
			.on('click.avpvh', (e) => {
				if ('' === this.path || this.folderNavigating) {
					return false;
				}
				const dir = $(e.currentTarget).data('avpvhDir') as string;
				if (dir !== 'prev' && dir !== 'next') {
					return false;
				}
				this.folderNavigating = true;
				this.findAdjacentFolder(this.path, dir);
				return false;
			});
		this.container
			.find('.avpvh-mode-wide-btn')
			.off('click.avpvh')
			.on('click.avpvh', () => {
				this.toggleWideMode();
				return false;
			});
		this.container
			.find('.avpvh-mode-portrait-btn')
			.off('click.avpvh')
			.on('click.avpvh', () => {
				this.togglePortraitMode();
				return false;
			});
		this.container.find('.avpvh-more-button').on('click', () => {
			this.add();
			return false;
		});

		this.container.find('.avpvh-gallery').addClass('avpvh-gallery-loaded');
		ShortcodeRegistry.reflowAll();

		// Click on EXIF overlay: copy full path to clipboard, don't open lightbox
		this.container
			.find('.avpvh-exif-overlay')
			.off('click.avpvh-copy')
			.on('click.avpvh-copy', (e) => {
				e.preventDefault();
				e.stopPropagation();
				const anchor = e.currentTarget.closest('a');
				const fullPath = anchor?.dataset['avpvhFullpath'] ?? '';
				void navigator.clipboard.writeText(fullPath).then(() => {
					const el = e.currentTarget;
					const original = el.innerHTML;
					el.innerHTML =
						'<div class="avpvh-exif-filename">Gekopieerd!</div>';
					setTimeout(() => {
						el.innerHTML = original;
					}, 1200);
				});
			});

		this.loading = true;
		if (this.loadingFallbackTimer !== null) {
			clearTimeout(this.loadingFallbackTimer);
		}
		this.loadingFallbackTimer = setTimeout(() => {
			this.loadingFallbackTimer = null;
			this.loading = false;
		}, this.LOADING_FALLBACK_MS);
		void this.container
			.find('.avpvh-gallery')
			.imagesLoaded({ background: true }, () => {
				if (this.loadingFallbackTimer !== null) {
					clearTimeout(this.loadingFallbackTimer);
					this.loadingFallbackTimer = null;
				}
				this.loading = false;
				this.fixPhotoSwipeDimensions();
				ShortcodeRegistry.reflowAll();
			});
		this.reflowTimer();
		this.prefetchNextPage();

		if ('true' === avpvhShortcodeLocalize.page_autoload) {
			$(window)
				.off('scroll.avpvh')
				.on('scroll.avpvh', (event) => {
					const moreButton = $('.avpvh-more-button');
					const targetScrollTop = $(event.currentTarget).scrollTop();
					const windowHeight = $(window).height();
					const moreButtonOffset = moreButton.offset();
					const moreButtonOuterHeight = moreButton.outerHeight();
					if (
						targetScrollTop === undefined ||
						windowHeight === undefined ||
						moreButtonOffset === undefined ||
						moreButtonOuterHeight === undefined
					) {
						return;
					}
					const inView =
						targetScrollTop + windowHeight >
						moreButtonOffset.top + moreButtonOuterHeight;
					if (inView && !this.loading) {
						this.add();
					}
				});
		}
	}

	private refreshBreadcrumbSiblingVisibility(): void {
		const currentPath = this.path;
		if ('' === currentPath) {
			return;
		}

		(['prev', 'next'] as const).forEach((direction) => {
			this.resolveAdjacentFolder(
				currentPath,
				direction,
				() => {
					if (this.path !== currentPath) {
						return;
					}
					this.container
						.find(`.avpvh-breadcrumb-${direction}`)
						.removeAttr('hidden');
				},
				() => undefined
			);
		});
	}

	private prefetchNextPage(): void {
		if (!this.hasMore) {
			return;
		}
		const nextPage = this.lastPage + 1;
		const cacheKey = `page-${this.sortOrder}-${this.hash}-${this.pathQueryParameter.get()}-${String(nextPage)}`;
		if (Shortcode.cache.has(cacheKey)) {
			return;
		}
		void $.get(
			avpvhShortcodeLocalize.ajax_url,
			{
				action: 'page',
				sort: this.sortOrder,
				hash: this.hash,
				path: this.pathQueryParameter.get(),
				page: nextPage,
			},
			(data: PageResponse) => {
				if (!isError(data)) {
					Shortcode.cache.set(cacheKey, data);
				}
			}
		);
	}

	private renderBreadcrumbs(path: Array<PartialDirectory>): string {
		const navigationIconUrl = this.navigationIconUrl;
		// Parent path = all but last segment, joined with /
		const parentPath = path
			.slice(0, -1)
			.map((c) => c.id)
			.join('/');
		const upIcon =
			'' !== navigationIconUrl
				? '<img src="' +
					navigationIconUrl +
					'" alt="Up" style="height:1.5em;width:1.5em;vertical-align:middle;border-radius:2px;object-fit:contain;transform:rotate(-45deg)">'
				: '&#8679;';
		const siblingIcon = (dir: 'next' | 'prev'): string => {
			if ('' === navigationIconUrl) {
				return dir === 'prev' ? '&#8678;' : '&#8680;';
			}
			const label = dir === 'prev' ? 'Previous' : 'Next';
			const rotate =
				dir === 'prev' ? 'scaleX(-1) rotate(45deg)' : 'rotate(45deg)';
			return (
				'<img src="' +
				navigationIconUrl +
				'" alt="' +
				label +
				' folder" style="height:1.5em;width:1.5em;vertical-align:middle;border-radius:2px;object-fit:contain;transform:' +
				rotate +
				'">'
			);
		};
		let html =
			'<div class="avpvh-breadcrumbs">' +
			'<a class="avpvh-breadcrumb-sibling avpvh-breadcrumb-prev" href="#" data-avpvh-dir="prev" aria-label="Previous folder" hidden>' +
			siblingIcon('prev') +
			'</a>' +
			'<a class="avpvh-breadcrumb-up" data-avpvh-path="' +
			escapeHtml(parentPath) +
			'" href="' +
			escapeHtml(this.pathQueryParameter.add(parentPath)) +
			'">' +
			upIcon +
			'</a>';
		let field = '';
		path.forEach((crumb) => {
			field += crumb.id;
			html +=
				' > ' +
				'<a data-avpvh-path="' +
				escapeHtml(field) +
				'" href="' +
				escapeHtml(this.pathQueryParameter.add(field)) +
				'">' +
				escapeHtml(crumb.name) +
				'</a>';
			field += '/';
		});
		const wideActive = this.isWideMode ? ' active' : '';
		const portraitActive = this.isPortraitMode ? ' active' : '';
		html +=
			'<a class="avpvh-breadcrumb-sibling avpvh-breadcrumb-next" href="#" data-avpvh-dir="next" aria-label="Next folder" hidden>' +
			siblingIcon('next') +
			'</a>' +
			'<div class="avpvh-mode-selector">' +
			`<button type="button" class="avpvh-mode-btn avpvh-mode-wide-btn${wideActive}" title="Schakel tussen verbrede en normale gallery weergave">↔ Breed</button>` +
			`<button type="button" class="avpvh-mode-btn avpvh-mode-portrait-btn${portraitActive}" title="Schakel tussen staande (portrait 3:4) en standaard rasterweergave">▯ Staand</button>` +
			'</div>' +
			'</div>';
		return html;
	}

	// Inline SVG icons for the count row — dashicons are not loaded on the frontend
	private static readonly SVG_FOLDER =
		'<svg class="avpvh-count-svg" viewBox="0 0 24 24" aria-hidden="true">' +
		'<path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8' +
		'c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>';

	private static readonly SVG_IMAGE =
		'<svg class="avpvh-count-svg" viewBox="0 0 24 24" aria-hidden="true">' +
		'<path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14' +
		'c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/></svg>';

	private static readonly SVG_VIDEO =
		'<svg class="avpvh-count-svg" viewBox="0 0 24 24" aria-hidden="true">' +
		'<path d="M8 5v14l11-7z"/></svg>';

	private renderDirectory(directory: Directory): string {
		let newPath = this.pathQueryParameter.get();
		newPath = (newPath ? newPath + '/' : '') + directory.id;
		const hasThumb = !!directory.thumbnail;
		let html =
			'<a class="avpvh-grid-a avpvh-grid-square' +
			(hasThumb ? '' : ' avpvh-grid-no-thumb') +
			'" data-avpvh-path="' +
			escapeHtml(newPath) +
			'" href="' +
			escapeHtml(this.pathQueryParameter.add(newPath)) +
			'"';
		if (hasThumb) {
			// The cover is its own layer under the name bar, so it can be
			// turned upright (like the photo inside the folder) without
			// turning the text.
			const flips =
				(directory.cover?.h_flip === true ? 'scaleX(-1) ' : '') +
				(directory.cover?.v_flip === true ? 'scaleY(-1) ' : '');
			const rotation = directory.cover?.rotation ?? 0;
			html +=
				'><span class="avpvh-dir-cover" style="background-image: url(\'' +
				directory.thumbnail +
				"');" +
				(flips !== '' || rotation !== 0
					? ` transform: ${flips}rotate(${String(rotation)}deg);`
					: '') +
				'"></span>';
		} else {
			html += '>';

			// Subfolder previews listed inside the folder body
			const subdirs = directory.subdirs ?? [];
			if (0 < subdirs.length) {
				// If PHP returned 7 items and there are more than 7 total,
				// show items 0–5 in full and truncate item 6 to signal overflow.
				const hasTruncated =
					subdirs.length === 7 &&
					directory.dircount !== undefined &&
					directory.dircount > 7;
				html += '<div class="avpvh-dir-sublist">';
				for (let si = 0; si < subdirs.length; si++) {
					const sub = subdirs[si];
					const isTruncated = hasTruncated && si === 6;
					const displayName = isTruncated
						? sub.name.substring(0, 5) + '…'
						: sub.name;
					html +=
						'<div class="avpvh-dir-sublist-item' +
						(isTruncated ? ' avpvh-dir-sublist-more' : '') +
						'">' +
						displayName +
						'</div>';
				}
				html += '</div>';
			}
		}

		// Name + counts — always at the bottom of the card
		html +=
			'<div class="avpvh-dir-overlay">' +
			'<div class="avpvh-dir-name">' +
			escapeHtml(directory.name) +
			'</div>';
		const countParts: Array<string> = [];
		if (directory.dircount !== undefined && directory.dircount > 0) {
			countParts.push(
				'<span>' +
					Shortcode.SVG_FOLDER +
					' ' +
					directory.dircount.toString() +
					(1000 === directory.dircount ? '+' : '') +
					'</span>'
			);
		}
		if (directory.imagecount !== undefined && directory.imagecount > 0) {
			countParts.push(
				'<span>' +
					Shortcode.SVG_IMAGE +
					' ' +
					directory.imagecount.toString() +
					(1000 === directory.imagecount ? '+' : '') +
					'</span>'
			);
		}
		if (directory.videocount !== undefined && directory.videocount > 0) {
			countParts.push(
				'<span>' +
					Shortcode.SVG_VIDEO +
					' ' +
					directory.videocount.toString() +
					(1000 === directory.videocount ? '+' : '') +
					'</span>'
			);
		}
		if (0 < countParts.length) {
			html +=
				'<div class="avpvh-dir-counts">' +
				countParts.join('') +
				'</div>';
		}
		html += '</div></a>';
		return html;
	}

	private static formatExposure(exposure: number): string {
		if (exposure >= 1) {
			return String(Math.round(exposure)) + 's';
		}
		return '1/' + String(Math.round(1 / exposure)) + 's';
	}

	private static formatResolution(width: number, height: number): string {
		return String(width) + 'x' + String(height);
	}

	// Combine make + model but drop the make when the model already starts with
	// it (e.g. "NIKON CORPORATION" + "NIKON D70" → "NIKON D70").
	private static formatCamera(
		make: string | undefined,
		model: string | undefined
	): string {
		if (model === undefined || model === '') {
			return (make ?? '').trim();
		}
		if (make === undefined || make === '') {
			return model.trim();
		}
		const brand = make.split(/\s+/)[0] ?? '';
		const redundant =
			brand !== '' && model.toUpperCase().startsWith(brand.toUpperCase());
		return (redundant ? model : make + ' ' + model)
			.replace(/\s+/g, ' ')
			.trim();
	}

	private static formatExifString(exif: ImageExif | undefined): string {
		if (exif === undefined) {
			return '';
		}
		const parts: Array<string> = [];
		if (exif.time !== undefined) {
			const d = Shortcode.formatExifDate(exif.time);
			if (d !== '') {
				parts.push(
					exif.time_source === 'name' ? d + ' (uit bestandsnaam)' : d
				);
			}
		}
		const camera = Shortcode.formatCamera(exif.make, exif.model);
		if (camera !== '') {
			parts.push(camera);
		}
		if (exif.focal !== undefined) {
			parts.push(String(exif.focal) + 'mm');
		}
		if (exif.aperture !== undefined) {
			parts.push('f/' + String(exif.aperture));
		}
		if (exif.exposure !== undefined) {
			parts.push(Shortcode.formatExposure(exif.exposure));
		}
		if (exif.iso !== undefined) {
			parts.push('ISO ' + String(exif.iso));
		}
		if (exif.orientation !== undefined && exif.orientation > 0) {
			const orientationLabels: Partial<Record<number, string>> = {
				90: '90° rechtsom',
				180: '180° gedraaid',
				270: '90° linksom',
			};
			parts.push(
				orientationLabels[exif.orientation] ??
					String(exif.orientation) + '° gedraaid'
			);
		}
		return parts.join(' · ');
	}

	private static readonly LIKE_SLUG = 'like';

	// "Jan, Piet en 3 anderen": the names the viewer may see (their own
	// household, see Like_Visibility on the PHP side) plus how many more.
	private static likersText(names: Array<string>, count: number): string {
		const others = count - names.length;
		if (others <= 0) {
			return names.join(', ');
		}
		if (names.length === 0) {
			const people = others === 1 ? 'persoon' : 'personen';
			return `${String(others)} ${people}`;
		}
		const rest = others === 1 ? 'ander' : 'anderen';
		return `${names.join(', ')} en ${String(others)} ${rest}`;
	}

	// The reaction group holding "like", which has its own top-bar button
	// and so is left out of the tagging panel's reaction list.
	private static isLikeGroup(group: string): boolean {
		return Object.keys(
			avpvhShortcodeLocalize.reactions[group] ?? {}
		).includes(Shortcode.LIKE_SLUG);
	}

	private static likeButtonHtml(count: number): string {
		return (
			'<svg class="pswp__icn" viewBox="-4 -4 32 32" width="32" height="32" aria-hidden="true"><path d="M1 21h4V9H1v12zm22-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z"/></svg>' +
			(count > 0
				? '<span class="avpvh-like-count">' + String(count) + '</span>'
				: '')
		);
	}

	// Identifies a tagged person: persons-list entries by ID, people who
	// aren't in the list by (case-insensitive) name.
	private static personKey(person: { id: number; name: string }): string {
		return person.id > 0
			? `id:${String(person.id)}`
			: `name:${person.name.toLowerCase()}`;
	}

	private static readonly RECENT_PERSONS_KEY = 'avpvh_recent_persons';

	// The persons this viewer tagged most recently in this browser, newest
	// first — shown with their current name from the persons list, so a
	// corrected spelling shows up here too.
	private static recentPersons(
		current: Array<{ id: number; name: string }>
	): Array<{ id: number; name: string }> {
		let stored: Array<{ id: number; name: string }> = [];
		try {
			stored = JSON.parse(
				localStorage.getItem(Shortcode.RECENT_PERSONS_KEY) ?? '[]'
			) as Array<{ id: number; name: string }>;
		} catch {
			return [];
		}
		return stored.map(
			(person) =>
				current.find(
					(member) => person.id > 0 && member.id === person.id
				) ?? person
		);
	}

	private static rememberPerson(person: { id: number; name: string }): void {
		const key = Shortcode.personKey(person);
		const recent = [
			{ id: person.id, name: person.name },
			...Shortcode.recentPersons([]).filter(
				(other) => Shortcode.personKey(other) !== key
			),
		].slice(0, 10);
		try {
			localStorage.setItem(
				Shortcode.RECENT_PERSONS_KEY,
				JSON.stringify(recent)
			);
		} catch {
			// Not remembered; fine for this visit.
		}
	}

	// Activity participants first, then everyone else (by ID, without
	// duplicates — people outside the persons list, ID 0, by name).
	private static mergeMembers(
		first: Array<{ id: number; name: string }>,
		rest: Array<{ id: number; name: string }>
	): Array<{ id: number; name: string }> {
		const seen = new Set(first.map((m) => Shortcode.personKey(m)));
		return first.concat(
			rest.filter((m) => !seen.has(Shortcode.personKey(m)))
		);
	}

	private static contextMenuEl: HTMLElement | null = null;

	private static showContextMenu(
		x: number,
		y: number,
		items: Array<{ label: string; href: string }>
	): void {
		let menu = this.contextMenuEl;
		if (menu === null) {
			menu = document.createElement('div');
			menu.className = 'avpvh-context-menu';
			document.body.appendChild(menu);
			document.addEventListener('click', () => {
				if (this.contextMenuEl !== null) {
					this.contextMenuEl.style.display = 'none';
				}
			});
			document.addEventListener('keydown', (e) => {
				if (e.key === 'Escape' && this.contextMenuEl !== null) {
					this.contextMenuEl.style.display = 'none';
				}
			});
			this.contextMenuEl = menu;
		}
		menu.innerHTML = '';
		for (const item of items) {
			const a = document.createElement('a');
			a.className = 'avpvh-context-menu-item';
			a.href = item.href;
			a.target = '_blank';
			a.rel = 'opener';
			a.textContent = item.label;
			a.addEventListener('click', () => {
				if (this.contextMenuEl !== null) {
					this.contextMenuEl.style.display = 'none';
				}
			});
			menu.appendChild(a);
		}
		menu.style.display = 'block';
		menu.style.left = String(x) + 'px';
		menu.style.top = String(y) + 'px';
		const rect = menu.getBoundingClientRect();
		if (rect.right > window.innerWidth) {
			menu.style.left = String(x - rect.width) + 'px';
		}
		if (rect.bottom > window.innerHeight) {
			menu.style.top = String(y - rect.height) + 'px';
		}
	}

	private static hideContextMenu(): void {
		if (this.contextMenuEl !== null) {
			this.contextMenuEl.style.display = 'none';
		}
	}

	private static formatExifDate(time: string): string {
		// EXIF time format: "YYYY:MM:DD HH:MM:SS"
		const match =
			/^(\d{4}):(\d{2}):(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(
				time
			);
		if (match === null) {
			return '';
		}
		const date = match[1] + '-' + match[2] + '-' + match[3];
		// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- optional regex capture groups type as `string`, not `string | undefined`, without noUncheckedIndexedAccess, but are genuinely undefined here when the time-of-day part isn't present
		if (match[4] === undefined || match[5] === undefined) {
			return date;
		}
		// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- see above
		const seconds = match[6] !== undefined ? ':' + match[6] : '';
		return date + ' ' + match[4] + ':' + match[5] + seconds;
	}

	private static renderExifOverlay(
		fullPath: string,
		exif: ImageExif | undefined
	): string {
		const parts: Array<string> = [];
		if (exif !== undefined) {
			if (exif.time !== undefined) {
				const d = Shortcode.formatExifDate(exif.time);
				if ('' !== d) {
					parts.push(d);
				}
			}
			const camera = [exif.make, exif.model]
				.filter((x) => x !== undefined)
				.join(' ')
				.replace(/\s+/g, ' ')
				.trim();
			if ('' !== camera) {
				parts.push(camera);
			}
			if (exif.focal !== undefined) {
				parts.push(String(exif.focal) + 'mm');
			}
			if (exif.aperture !== undefined) {
				parts.push('f/' + String(exif.aperture));
			}
			if (exif.exposure !== undefined) {
				parts.push(Shortcode.formatExposure(exif.exposure));
			}
			if (exif.iso !== undefined) {
				parts.push('ISO ' + String(exif.iso));
			}

			if (exif.orientation !== undefined && exif.orientation > 0) {
				const orientationLabels: Partial<Record<number, string>> = {
					90: '90° rechtsom',
					180: '180° gedraaid',
					270: '90° linksom',
				};
				const label =
					orientationLabels[exif.orientation] ??
					String(exif.orientation) + '° gedraaid';
				parts.push(label);
			}
		}
		if ('' === fullPath && 0 === parts.length) {
			return '';
		}
		const nameHtml =
			'' !== fullPath
				? '<div class="avpvh-exif-filename">' + fullPath + '</div>'
				: '';
		const exifHtml =
			0 < parts.length
				? '<div class="avpvh-exif-data">' + parts.join(' · ') + '</div>'
				: '';
		return (
			'<div class="avpvh-exif-overlay">' + nameHtml + exifHtml + '</div>'
		);
	}

	private renderImage(page: number, image: Image): string {
		const fullPath =
			image.full_path ??
			('' !== this.currentPathNames ? this.currentPathNames + '/' : '') +
				image.name;
		const thumbRotation = image.thumb_rotation ?? 0;
		// Never fall back to Drive's metadata rotation for the broken 1920px
		// derivative; its WordPress lightbox correction is authoritative.
		const lightRotation = image.light_rotation ?? 0;
		const effectiveRot =
			thumbRotation !== 0 ? thumbRotation : lightRotation;
		const swapsAxes = effectiveRot === 90 || effectiveRot === 270;
		const dims = Shortcode.previewDimensions(image.width, image.height);
		const pswpWidth = swapsAxes ? dims.height : dims.width;
		const pswpHeight = swapsAxes ? dims.width : dims.height;
		const lightHFlip =
			image.light_h_flip === true ? ' data-avpvh-hflip="1"' : '';
		const lightVFlip =
			image.light_v_flip === true ? ' data-avpvh-vflip="1"' : '';
		const thumbHFlip =
			image.thumb_h_flip === true ? ' data-avpvh-thumb-hflip="1"' : '';
		const thumbVFlip =
			image.thumb_v_flip === true ? ' data-avpvh-thumb-vflip="1"' : '';
		const hasCorrection =
			image.light_has_correction === true
				? ' data-avpvh-has-correction="1"'
				: '';

		// Format EXIF data for data attribute (used by lightbox)
		const exifParts: Array<string> = [];
		if (image.exif !== undefined) {
			if (image.exif.time !== undefined) {
				const d = Shortcode.formatExifDate(image.exif.time);
				if ('' !== d) {
					exifParts.push(d);
				}
			}
			const camera = Shortcode.formatCamera(
				image.exif.make,
				image.exif.model
			);
			if ('' !== camera) {
				exifParts.push(camera);
			}
			if (image.exif.focal !== undefined) {
				exifParts.push(String(image.exif.focal) + 'mm');
			}
			if (image.exif.aperture !== undefined) {
				exifParts.push('f/' + String(image.exif.aperture));
			}
			if (image.exif.exposure !== undefined) {
				exifParts.push(Shortcode.formatExposure(image.exif.exposure));
			}
			if (image.exif.iso !== undefined) {
				exifParts.push('ISO ' + String(image.exif.iso));
			}
		}
		const exifAttr =
			0 < exifParts.length
				? ' data-avpvh-exif="' + exifParts.join(' · ') + '"'
				: '';

		const exifIconHtml =
			avpvhShortcodeLocalize.is_admin === 'true'
				? '<button class="avpvh-exif-icon" type="button" ' +
					'data-exif-href="' +
					avpvhShortcodeLocalize.exif_inspector_url +
					'&amp;avpvh_file_id=' +
					image.id +
					'" title="Open in EXIF Inspector" ' +
					'onclick="window.open(this.dataset.exifHref,\'_blank\');event.stopPropagation()">&#9881;</button>'
				: '';

		return (
			'<a class="avpvh-grid-a" ' +
			'data-pswp-width="' +
			pswpWidth.toString() +
			'" ' +
			'data-pswp-height="' +
			pswpHeight.toString() +
			'" ' +
			'data-avpvh-id="' +
			image.id +
			'" ' +
			'data-avpvh-folder-id="' +
			escapeHtml(image.folder_id) +
			'" ' +
			'data-avpvh-caption="' +
			escapeHtml(image.description) +
			'" ' +
			'data-avpvh-page="' +
			page.toString() +
			'" ' +
			'data-avpvh-rotation="' +
			String(lightRotation) +
			'" ' +
			'data-avpvh-drive-rotation="' +
			String(image.rotation ?? 0) +
			'" ' +
			'data-avpvh-thumb-rotation="' +
			String(thumbRotation) +
			'"' +
			lightHFlip +
			lightVFlip +
			thumbHFlip +
			thumbVFlip +
			hasCorrection +
			' href="' +
			image.image +
			'" data-avpvh-fullpath="' +
			escapeHtml(fullPath) +
			'"' +
			exifAttr +
			'>' +
			'<img class="avpvh-grid-img" src="' +
			image.thumbnail +
			'">' +
			exifIconHtml +
			Shortcode.renderExifOverlay(escapeHtml(fullPath), image.exif) +
			'</a>'
		);
	}

	private renderVideo(page: number, video: Video): string {
		const width = 'number' === typeof video.width ? video.width : 1920;
		const height = 'number' === typeof video.height ? video.height : 1080;

		// Format video metadata for overlay
		const metadataParts: Array<string> = [];
		metadataParts.push(Shortcode.formatResolution(width, height));
		// Note: duration and filesize would be added here if available from API
		const exifAttr =
			metadataParts.length > 0
				? ' data-avpvh-exif="' + metadataParts.join(' · ') + '"'
				: '';

		return (
			'<a class="avpvh-grid-a" ' +
			'data-pswp-width="' +
			width.toString() +
			'" ' +
			'data-pswp-height="' +
			height.toString() +
			'" ' +
			'data-pswp-type="video" ' +
			'data-avpvh-id="' +
			video.id +
			'" ' +
			'data-avpvh-folder-id="' +
			escapeHtml(video.folder_id) +
			'" ' +
			'data-avpvh-page="' +
			page.toString() +
			'" ' +
			'data-avpvh-video-src="' +
			video.src +
			'" ' +
			'data-avpvh-video-mime="' +
			video.mimeType +
			'" ' +
			'href="' +
			video.src +
			'" data-avpvh-fullpath="' +
			('' !== this.currentPathNames ? this.currentPathNames + '/' : '') +
			video.name +
			'"' +
			exifAttr +
			'>' +
			(video.thumbnail !== null
				? '<img class="avpvh-grid-img" src="' + video.thumbnail + '">'
				: '<div class="avpvh-grid-img avpvh-grid-img-no-thumb"></div>') +
			'<div class="avpvh-video-play-btn">' +
			Shortcode.SVG_VIDEO +
			'</div>' +
			Shortcode.renderExifOverlay(
				('' !== this.currentPathNames
					? this.currentPathNames + '/'
					: '') + video.name,
				undefined
			) +
			'</a>'
		);
	}
}

/* eslint-enable @typescript-eslint/member-ordering -- Re-enable rules after class definition */
