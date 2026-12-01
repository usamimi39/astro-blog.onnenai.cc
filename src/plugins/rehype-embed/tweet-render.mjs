// @ts-check
import { h, s } from 'hastscript';

/**
 * syndication API のツイート JSON を、JS 不要の静的な hast に描画する。
 *
 * 公式ウィジェット（widgets.js）はツイート 1 件ごとに iframe を作り、その中で
 * 数百 KB の JS を毎回パース・実行するため、件数が多い記事ほど表示が遅くなる。
 * ここではビルド時に HTML を作り切ってしまい、クライアント側の JS をゼロにする。
 *
 * スタイルは src/styles/global.css の `.tweet` を参照。
 */

/** 投稿日時の表示形式（ビルド環境のタイムゾーンに依存しないよう JST 固定） */
const DATE_FORMAT = new Intl.DateTimeFormat('ja-JP', {
	timeZone: 'Asia/Tokyo',
	year: 'numeric',
	month: 'long',
	day: 'numeric',
	hour: '2-digit',
	minute: '2-digit',
});

/** 動画はこのビットレート以下で最も高画質な mp4 を選ぶ（記事内の埋め込みには十分） */
const MAX_VIDEO_BITRATE = 2_200_000;

/** 外部リンク用の属性 */
const ext = (href) => ({ href, target: '_blank', rel: 'noopener noreferrer' });

const X_LOGO = s('svg', { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': 'true' }, [
	s('path', {
		fill: 'currentColor',
		d: 'M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z',
	}),
]);

/**
 * @param {any} tweet syndication API のツイート JSON
 * @returns {any} hast 要素
 */
export function renderTweet(tweet) {
	const url = tweetUrl(tweet);
	const reply = tweet.in_reply_to_screen_name;

	return h('article', { class: 'tweet' }, compact([
		h('div', { class: 'tweet__header' }, [
			...renderAuthor(tweet.user, { href: profileUrl(tweet.user), avatarSize: 40 }),
			h('a', { class: 'tweet__logo', ...ext(url), 'aria-label': 'X で見る' }, [X_LOGO]),
		]),
		reply && h('p', { class: 'tweet__reply' }, ['返信先: ', h('a', ext(`https://x.com/${reply}`), `@${reply}`)]),
		renderText(tweet),
		// 長文ポストは API が本文を途中までしか返さない
		tweet.note_tweet && h('a', { class: 'tweet__more', ...ext(url) }, '続きを X で読む'),
		renderMedia(tweet),
		tweet.quoted_tweet?.user && renderQuote(tweet.quoted_tweet),
		h('div', { class: 'tweet__footer' }, [
			h('a', ext(url), [
				h('time', { datetime: tweet.created_at }, DATE_FORMAT.format(new Date(tweet.created_at))),
			]),
		]),
	]));
}

/** 引用ツイート（簡易版。さらに入れ子の引用や日時は表示しない） */
function renderQuote(tweet) {
	return h('div', { class: 'tweet__quote' }, compact([
		h('div', { class: 'tweet__header' }, renderAuthor(tweet.user, { href: tweetUrl(tweet), avatarSize: 20 })),
		renderText(tweet),
		renderMedia(tweet),
	]));
}

function renderAuthor(user, { href, avatarSize }) {
	return [
		h('a', { class: 'tweet__avatar', ...ext(href), tabindex: -1, 'aria-hidden': 'true' }, [
			h('img', {
				// _normal は 48px なので、高解像度ディスプレイ向けに 96px 版を使う
				src: user.profile_image_url_https?.replace(/_normal(\.\w+)$/, '_x96$1'),
				alt: '',
				width: avatarSize,
				height: avatarSize,
				loading: 'lazy',
				decoding: 'async',
				class: user.profile_image_shape === 'Square' ? 'is-square' : undefined,
			}),
		]),
		h('a', { class: 'tweet__author', ...ext(href) }, [
			h('span', { class: 'tweet__name' }, user.name),
			h('span', { class: 'tweet__handle' }, `@${user.screen_name}`),
		]),
	];
}

/**
 * 本文を、ハッシュタグ・メンション・URL をリンクにして描画する。
 * entities の indices はコードポイント単位なので Array.from で分割して扱う。
 */
function renderText(tweet) {
	const chars = Array.from(tweet.text ?? '');
	const e = tweet.entities ?? {};
	// display_text_range は（引用ツイートなどで）UTF-16 単位で返ることがあり、
	// 絵文字を含むと entities とずれる。開始位置（返信の先頭メンション除去）だけ使い、
	// 終了位置は末尾に付くメディア URL の開始位置（コードポイント単位）から求める。
	const start = tweet.display_text_range?.[0] ?? 0;
	const end = Math.min(chars.length, ...(e.media ?? []).map((m) => m.indices[0]));
	const slice = (a, b) => decodeEntities(chars.slice(a, b).join(''));

	/** @type {Array<{ range: [number, number], href: string, label?: string }>} */
	const links = [
		...(e.hashtags ?? []).map((x) => ({ range: x.indices, href: `https://x.com/hashtag/${encodeURIComponent(x.text)}` })),
		...(e.symbols ?? []).map((x) => ({ range: x.indices, href: `https://x.com/search?q=%24${encodeURIComponent(x.text)}` })),
		...(e.user_mentions ?? []).map((x) => ({ range: x.indices, href: `https://x.com/${x.screen_name}` })),
		// t.co の短縮 URL ではなく、展開後の URL にリンクして表示用の URL を出す
		...(e.urls ?? []).map((x) => ({ range: x.indices, href: x.expanded_url, label: x.display_url })),
	]
		.filter(({ range: [a, b] }) => a >= start && b <= end)
		.sort((x, y) => x.range[0] - y.range[0]);

	/** @type {any[]} */
	const out = [];
	let pos = start;
	for (const { range: [a, b], href, label } of links) {
		if (a < pos) continue; // 重なっている entity は無視
		if (a > pos) out.push({ type: 'text', value: slice(pos, a) });
		out.push(h('a', ext(href), label ?? slice(a, b)));
		pos = b;
	}
	if (end > pos) out.push({ type: 'text', value: slice(pos, end) });

	// 返信の先頭メンションや末尾のメディア URL を除いた結果、端に残る空白を落とす
	if (out[0]?.type === 'text') out[0].value = out[0].value.trimStart();
	const last = out.at(-1);
	if (last?.type === 'text') last.value = last.value.trimEnd();

	const lang = /^[a-z]{2}$/.test(tweet.lang ?? '') ? tweet.lang : undefined;
	return out.length ? h('p', { class: 'tweet__text', lang }, out) : null;
}

function renderMedia(tweet) {
	const media = (tweet.mediaDetails ?? []).slice(0, 4);
	if (media.length === 0) return null;

	const grid = h(
		'div',
		{ class: `tweet__media tweet__media--${media.length}` },
		media.map((m) => renderMediaItem(m, media.length, tweetUrl(tweet))),
	);

	// センシティブ指定のメディアは、クリックするまで表示しない
	return tweet.possibly_sensitive
		? h('details', { class: 'tweet__sensitive' }, [h('summary', 'センシティブな内容を表示'), grid])
		: grid;
}

function renderMediaItem(m, count, fallbackUrl) {
	const width = m.original_info?.width;
	const height = m.original_info?.height;
	// 1 枚だけなら本文幅いっぱいに出るので medium(1200px)、グリッドなら small(680px)
	const image = `${m.media_url_https}?name=${count === 1 ? 'medium' : 'small'}`;

	if (m.type === 'video' || m.type === 'animated_gif') {
		const mp4 = (m.video_info?.variants ?? [])
			.filter((v) => v.content_type === 'video/mp4')
			.sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
		const source = mp4.find((v) => (v.bitrate ?? 0) <= MAX_VIDEO_BITRATE) ?? mp4.at(-1);
		if (source) {
			const gif = m.type === 'animated_gif';
			return h('div', { class: 'tweet__media-item' }, [
				h('video', {
					src: source.url,
					poster: image,
					width,
					height,
					playsinline: true,
					// 再生されるまで動画本体はダウンロードしない
					preload: gif ? 'metadata' : 'none',
					controls: !gif,
					autoplay: gif,
					loop: gif,
					muted: gif,
				}),
			]);
		}
	}

	return h('a', { class: 'tweet__media-item', ...ext(m.expanded_url ?? fallbackUrl) }, [
		h('img', {
			src: image,
			alt: m.ext_alt_text ?? '',
			width,
			height,
			loading: 'lazy',
			decoding: 'async',
		}),
	]);
}

function tweetUrl(tweet) {
	return `https://x.com/${tweet.user.screen_name}/status/${tweet.id_str}`;
}

function profileUrl(user) {
	return `https://x.com/${user.screen_name}`;
}

/** Twitter の本文は &amp; &lt; &gt; だけがエスケープされている */
function decodeEntities(str) {
	return str.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** 条件付きの子要素（false / null / undefined）を取り除く */
function compact(children) {
	return children.filter(Boolean);
}
