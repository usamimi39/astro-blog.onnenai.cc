// @ts-check
import { fromHtml } from 'hast-util-from-html';

/**
 * ツイートのデータをビルド時に取得するユーティリティ。
 *
 * 1. syndication API（cdn.syndication.twimg.com）
 *    公式の埋め込みウィジェット自身が使っている JSON API。本文・投稿者・画像・
 *    動画・引用ツイートまで取れるので、これを元に静的なツイートを描画する。
 *    非公開 API のため、仕様変更に備えて 2. にフォールバックする。
 * 2. 公式 oEmbed API（publish.twitter.com）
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

/** @param {string} id */
async function loadTweet(id) {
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
