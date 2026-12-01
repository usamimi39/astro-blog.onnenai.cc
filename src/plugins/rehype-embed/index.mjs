// @ts-check
import { h } from 'hastscript';
import { SKIP, visit } from 'unist-util-visit';
import { renderEmbed } from './providers.mjs';

/**
 * 「URL だけの段落」を各 Web サービスの埋め込みに自動変換する rehype プラグイン。
 *
 * Markdown / MDX 本文に対象サービスの URL を単独の行で貼ると、GFM の
 * オートリンクによって `<p><a href="URL">URL</a></p>` という HAST になる。
 * この形（= 裸の URL のみで構成された段落）を検出し、対応する埋め込み
 * （iframe / blockquote など）に置き換える。
 *
 * プロバイダーの render は非同期でもよい（X はビルド時に oEmbed を取得する）。
 * 全段落を走査してから一括で await するので、複数の fetch は並列に走る。
 *
 * 対応: YouTube / bilibili / Spotify / X(Twitter) / Misskey （providers.mjs で拡張可能）
 */
export default function rehypeEmbed() {
	return async (tree) => {
		/**
		 * scripts: 外部スクリプトの重複読み込みを防ぐための Map（src => 属性）
		 * ids:     ページ内で一意にすべき ID の払い出し済み集合
		 */
		const ctx = { scripts: new Map(), ids: new Set() };

		/** @type {Array<{ parent: any, index: number, node: any }>} */
		const replacements = [];

		visit(tree, 'element', (node, index, parent) => {
			if (node.tagName !== 'p' || !parent || index === undefined) return;

			const href = bareLinkHref(node);
			if (!href) return;

			const embed = renderEmbed(href, ctx);
			if (!embed) return;

			replacements.push({ parent, index, node: embed });
			return SKIP;
		});

		// 置換は 1 ノード → 1 ノードなので、走査後に index で差し替えて問題ない
		await Promise.all(
			replacements.map(async ({ parent, index, node }) => {
				parent.children[index] = await node;
			}),
		);

		// 必要だった外部スクリプトをドキュメント末尾に一度だけ追加する
		for (const attrs of ctx.scripts.values()) {
			tree.children.push(h('script', attrs));
		}
	};
}

/**
 * 段落が「裸のリンク 1 つだけ」で構成されていればその href を返す。
 * 任意のテキストを持つリンクは変換しない（意図しない置換を防ぐ）。
 * @returns {string | null}
 */
function bareLinkHref(p) {
	// 空白のみのテキストを除いた実質的な子要素を取り出す
	const children = p.children.filter((c) => !(c.type === 'text' && c.value.trim() === ''));
	if (children.length !== 1) return null;

	const anchor = children[0];
	if (anchor.type !== 'element' || anchor.tagName !== 'a') return null;

	const href = anchor.properties?.href;
	if (typeof href !== 'string') return null;

	const text = anchor.children
		.filter((c) => c.type === 'text')
		.map((c) => c.value)
		.join('')
		.trim();
	return text === '' || text === href ? href : null;
}
