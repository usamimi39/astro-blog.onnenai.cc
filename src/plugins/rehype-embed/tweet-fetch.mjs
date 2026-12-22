// @ts-check
import { fromHtml } from 'hast-util-from-html';

/**
 * ツイートのデータをビルド時に取得するユーティリティ。
 *
 * 1. syndication API（cdn.syndication.twimg.com）
 *    公式の埋め込みウィジェット自身が使っている JSON API。本文・投稿者・画像・
 *    動画・引用ツイートまで取れるので、これを元に静的なツイートを描画する。
 *    非公開 API のため、仕様変更に備えて 2. 以降にフォールバックする。
 * 2. FxTwitter API（api.fxtwitter.com）
 *    非公式の第三者 API。syndication が 403 を返すようになったため追加。
 *    JSON を syndication と同じ形に変換して同じ描画処理に渡す。
 * 3. 公式 oEmbed API（publish.twitter.com）
 *    本文・投稿者・日付だけを含む blockquote を返す。
 *
 * 同一ツイートの重複 fetch を避けるため、ビルドプロセス内で Promise をメモ化する。
 */

const TIMEOUT_MS = 8000;

/** @type {Map<string, Promise<any | null>>} */
const tweetCache = new Map();
/** @type {Map<string, Promise<any[] | null>>} */
const oembedCache = new Map();

/** @template T @param {Map<string, Promise<T>>} cache @param {string} key @param {() => Promise<T>} load */
function memo(cache, key, load) {
	let p = cache.get(key);
	if (!p) {
		p = load();
		cache.set(key, p);
	}
	return p;
}

/**
 * syndication API からツイートを取得する。
 * @param {string} id ツイート ID
 * @returns {Promise<any | null>} ツイートの JSON。削除済み・取得失敗時は null
 */
export function fetchTweet(id) {
	return memo(tweetCache, id, () => loadTweet(id));
}

/**
 * oEmbed API から blockquote の中身（本文・投稿者・日付）を取得する。
 * @param {string} tweetUrl ツイート URL
 * @returns {Promise<any[] | null>} blockquote の子ノード。取得失敗時は null
 */
export function fetchOembedContent(tweetUrl) {
	return memo(oembedCache, tweetUrl, () => loadOembed(tweetUrl));
}

/** syndication API が要求するトークン（ID から計算するだけの値。react-tweet と同じ算出方法） */
function syndicationToken(id) {
	return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

/**
 * syndication API → FxTwitter API の順に試す。
 * 2026-12 時点で syndication API は全ツイートに 403 を返すようになったため、
 * FxTwitter の JSON を syndication と同じ形に変換して renderTweet に渡す。
 * @param {string} id
 */
async function loadTweet(id) {
	return (await loadSyndication(id)) ?? (await loadFxTwitter(id));
}

/** @param {string} id */
async function loadSyndication(id) {
	const endpoint = new URL('https://cdn.syndication.twimg.com/tweet-result');
	endpoint.searchParams.set('id', id);
	endpoint.searchParams.set('lang', 'ja');
	endpoint.searchParams.set('token', syndicationToken(id));

	try {
		const res = await fetch(endpoint, { signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (!res.ok) {
			console.warn(`[rehype-embed] syndication ${res.status}: tweet ${id}`);
			return null;
		}
		const data = await res.json();
		// 削除・非公開ツイートは TweetTombstone などが返る
		if (data?.__typename !== 'Tweet' || !data.user || !data.id_str) {
			console.warn(`[rehype-embed] syndication: tweet ${id} is unavailable (${data?.__typename})`);
			return null;
		}
		return data;
	} catch (err) {
		console.warn(`[rehype-embed] syndication failed: tweet ${id}`, err instanceof Error ? err.message : err);
		return null;
	}
}

/**
 * FxTwitter API（api.fxtwitter.com）からツイートを取得し、syndication API 形式に変換する。
 * 非公式の第三者サービスなので、失敗したら null を返して oEmbed にフォールバックさせる。
 * @param {string} id
 */
async function loadFxTwitter(id) {
	try {
		const res = await fetch(`https://api.fxtwitter.com/i/status/${id}`, {
			headers: { 'User-Agent': 'static-blog-build' },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!res.ok) {
			console.warn(`[rehype-embed] FxTwitter ${res.status}: tweet ${id}`);
			return null;
		}
		const data = await res.json();
		if (data?.code !== 200 || !data.tweet?.author) {
			console.warn(`[rehype-embed] FxTwitter: tweet ${id} is unavailable (${data?.code} ${data?.message})`);
			return null;
		}
		return fromFxTwitter(data.tweet);
	} catch (err) {
		console.warn(`[rehype-embed] FxTwitter failed: tweet ${id}`, err instanceof Error ? err.message : err);
		return null;
	}
}

/** FxTwitter のメディア type → syndication の type */
const FX_MEDIA_TYPE = { photo: 'photo', video: 'video', gif: 'animated_gif' };

/**
 * FxTwitter のツイート JSON を、renderTweet が読む syndication API の形に変換する。
 * raw_text.facets の indices は syndication の entities と同じくコードポイント単位。
 * @param {any} t FxTwitter の tweet オブジェクト
 * @returns {any}
 */
function fromFxTwitter(t) {
	const facets = t.raw_text?.facets ?? [];
	const byType = (type) => facets.filter((f) => f.type === type);
	const text = t.raw_text?.text ?? t.text ?? '';
	const chars = Array.from(text);

	return {
		id_str: t.id,
		text,
		display_text_range: t.raw_text?.display_text_range,
		lang: t.lang,
		created_at: new Date(t.created_timestamp * 1000).toISOString(),
		possibly_sensitive: t.possibly_sensitive,
		in_reply_to_screen_name: t.replying_to ?? undefined,
		user: {
			name: t.author.name,
			screen_name: t.author.screen_name,
			profile_image_url_https: t.author.avatar_url,
		},
		entities: {
			hashtags: byType('hashtag').map((f) => ({ indices: f.indices, text: f.original })),
			symbols: byType('cashtag').map((f) => ({ indices: f.indices, text: f.original })),
			user_mentions: byType('mention').map((f) => ({ indices: f.indices, screen_name: f.original })),
			urls: byType('url').map((f) => ({
				indices: f.indices,
				expanded_url: f.replacement ?? f.original,
				display_url: f.display ?? f.replacement ?? f.original,
			})),
			// 長文ポストでは media の indices が本文とずれて返る（本文中に t.co URL が無い）。
			// renderTweet は media の開始位置で本文を切るので、実際に URL がある位置だけ使う。
			media: byType('media')
				.filter((f) => chars.slice(...f.indices).join('') === f.original)
				.map((f) => ({ indices: f.indices })),
		},
		mediaDetails: (t.media?.all ?? []).map((m) => ({
			type: FX_MEDIA_TYPE[m.type] ?? 'photo',
			// renderTweet 側で ?name=medium|small を付けるので、クエリは落としておく
			media_url_https: (m.type === 'photo' ? m.url : m.thumbnail_url)?.split('?')[0],
			original_info: { width: m.width, height: m.height },
			video_info: m.variants ? { variants: m.variants } : undefined,
			ext_alt_text: m.altText ?? undefined,
		})),
		quoted_tweet: t.quote?.author ? fromFxTwitter(t.quote) : undefined,
	};
}

/** @param {string} tweetUrl */
async function loadOembed(tweetUrl) {
	const endpoint = new URL('https://publish.twitter.com/oembed');
	endpoint.searchParams.set('url', tweetUrl);
	endpoint.searchParams.set('omit_script', '1');
	endpoint.searchParams.set('dnt', 'true');
	endpoint.searchParams.set('lang', 'ja');

	try {
		const res = await fetch(endpoint, { redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (!res.ok) {
			console.warn(`[rehype-embed] oEmbed ${res.status}: ${tweetUrl}`);
			return null;
		}
		const { html } = await res.json();
		if (typeof html !== 'string') return null;

		const blockquote = fromHtml(html, { fragment: true }).children.find(
			(n) => n.type === 'element' && n.tagName === 'blockquote',
		);
		if (!blockquote || blockquote.type !== 'element') return null;

		// omit_script=1 で script は含まれないが、念のため除去しておく
		return blockquote.children.filter(
			(n) => !(n.type === 'element' && (n.tagName === 'script' || n.tagName === 'style')),
		);
	} catch (err) {
		console.warn(`[rehype-embed] oEmbed failed: ${tweetUrl}`, err instanceof Error ? err.message : err);
		return null;
	}
}
