// v2.52 §92.4: §46/§54 タグ登録表プロトコル（IR.TG）のビルダーとマージ純関数。
// 登録表の保存（OPFS tagreg/）、tagIdx 再構築、クラウド描画、ctx 配線は UI 領域として
// room_app に残る。ここでは「フレームの形」と「加算マージ規則」だけを单一の真理とする。
import { IR } from './ir_const.js';
import { Collection } from './collection.js';
export const TagSync = {
	CAP: 500, // 登録表の保持上限（古い last は落とす）
	// payload 生成（frame 化は呼び出し側の Protocol.mk(IR.TG, payload)）
	q(uid, to) {
		return { uid, to, q: 1 };
	},
	reply(me, to, tags, pg = 0, np = 1) {
		return { uid: me, to, reg: { tags, pg, np } }; // v2.68 §109: pg/np はページ番号と総数（旧版は無視して加算マージするので互換）
	},
	push(me, tags, pg = 0, np = 1) {
		return { uid: me, reg: { tags, pg, np } };
	},
	// v2.68 §109: 1 フレームに 500 件を詰めるとサーバーの 1 フレーム上限（16 KiB）を軽く超えて
	// close(1009) → 再接続の繰り返しになる。日本語タグは UTF-8 で 1 文字 3 バイトなので、件数では
	// なく推定バイト数で刻む（推定は保守め。実測は送出側で見る）
	est(x) {
		return 34 + 3 * (x && x.t ? String(x.t).length : 0); // {"t":"…","last":1699999999999,"n":999} の推定
	},
	pages(tags, budget = 6000) {
		const out = [];
		let cur = [],
			n = 0;
		for (const x of tags || []) {
			const e = TagSync.est(x);
			if (cur.length && n + e > budget) {
				out.push(cur);
				cur = [];
				n = 0;
			}
			cur.push(x);
			n += e;
		}
		if (cur.length) out.push(cur);
		return out;
	},
	// 相手の登録表を加算マージ（union・last/n は最大・CAP で刈る）。変更があれば true。
	merge(list, tags) {
		let ch = false;
		for (const x of tags || []) {
			if (!x) continue;
			const t = Collection.normTag(x.t);
			if (!t) continue;
			const it = list.find(y => y.t === t);
			if (!it) {
				list.push({ t, last: Number(x.last) || 0, n: Number(x.n) || 0 });
				ch = true;
			} else if ((Number(x.last) || 0) > it.last || (Number(x.n) || 0) > it.n) {
				it.last = Math.max(it.last, Number(x.last) || 0);
				it.n = Math.max(it.n, Number(x.n) || 0);
				ch = true;
			}
		}
		if (ch) {
			list.sort((a, b) => b.last - a.last);
			if (list.length > TagSync.CAP) list.length = TagSync.CAP;
		}
		return ch;
	},
};
