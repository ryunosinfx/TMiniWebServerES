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
	reply(me, to, tags) {
		return { uid: me, to, reg: { tags } };
	},
	push(me, tags) {
		return { uid: me, reg: { tags } };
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
