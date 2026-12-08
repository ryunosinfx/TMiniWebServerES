/** @module modules/imgroom/offload_mode.js @version 0.1.0 @see docs/img_room_spec.md §80 */
// v2.43 §80: サーバー委譲（offload）投稿モード。
// 自分が投稿した画像（mine・manifest 生存）を、部屋に存在する **サーバーモード参加者**（J の md='server'）が
// manifest 上で保持完了（M 周知 = 本体取得+検証済み、§9.4/§5.7）した時点で、本端末の OPFS から消去する。
// 消去 = 自 manifest 解除 +（他部屋 manifest 参照がなければ）本体 bodies/<h10> の実削除（meta は残り、投稿表示は mine のまま、再取得で復元可）。
// 安全弁:
//  - サーバーモード参加者が一人もいない間は削除しない（保持継続）。
//  - 該当 h10 の転送（受信 in・送信 out・キュー）が進行中の間は削除をスキップ（次の変更で再試行）。
//  - ゴミ箱（d）・他参加者由来（!mine）は対象外。keep/sync/normal 動作には干渉しない（getMode()=='offload' の時だけ動作）。
// 削除後は onPurged 経由で M 再周知（room_app 側）— 他端末から「私の保持」表示が外れる。
const SCAN_DEBOUNCE_MS = 600; // M バースト(400ms)+ingest 完了後の合算デバウンス

export class OffloadMode {
	constructor({ uid, collection, transfer, session, getMode } = {}) {
		this.uid = uid;
		this.collection = collection;
		this.transfer = transfer;
		this.session = session;
		this.getMode = getMode || (() => '');
		this.onPurged = null; // fn(h10, res) — 呼び出し側（room_app）で M 再周知・使用量更新
		this.done = []; // セッション中の委譲完了 h10（表示/テスト参照用）
		this._timer = 0;
		this._running = false;
		this._again = false;
	}

	enabled() {
		return this.getMode() === 'offload';
	}

	// 変更トリガ（M 受信・participants・own changed・モード切替）。デバウンスして 1 回 sweep。
	scanSoon(ms = SCAN_DEBOUNCE_MS) {
		if (!this.enabled()) return;
		if (this._timer) clearTimeout(this._timer);
		this._timer = setTimeout(() => {
			this._timer = 0;
			this.scan();
		}, ms);
	}

	async scan() {
		if (!this.enabled()) return this.done;
		if (this._running) {
			this._again = true;
			return this.done;
		}
		this._running = true;
		try {
			do {
				this._again = false;
				await this._sweep();
			} while (this._again && this.enabled());
		} finally {
			this._running = false;
			if (this._timer) {
				clearTimeout(this._timer);
				this._timer = 0;
			}
		}
		return this.done;
	}

	async _sweep() {
		const ps = (this.session && this.session.state && this.session.state.participants) || [];
		const srv = new Set();
		for (const p of ps)
			if (p && p.uid !== this.uid && p.md === 'server') srv.add(p.uid);
		if (!srv.size) return; // サーバーモード不在 → 消さない
		const t = this.transfer;
		for (const it of this.collection.roomItems()) {
			if (!it || !it.mine || !it.inManifest || it.trashed) continue;
			const h10 = it.h10;
			if (!h10 || this.done.includes(h10)) continue;
			if (t) {
				if ((t.in && t.in.has(h10)) || (t.out && t.out.has(h10))) continue; // 転送進行中
				let queued = false;
				if (Array.isArray(t.queue))
					for (const q of t.queue)
						if (q && q.h10 === h10) {
							queued = true;
							break;
						}
				if (queued) continue;
			}
			const ho = this.collection.holdersOf(h10);
			if (!(ho.uids || []).some(u => srv.has(u))) continue; // サーバーがまだ保持していない
			try {
				const r = await this.collection.release(h10);
				this.done.push(h10);
				if (this.onPurged) this.onPurged(h10, r);
			} catch (e) { /* 失敗時は次回変更で再試行（done に載せない） */ }
		}
	}

	dispose() {
		if (this._timer) clearTimeout(this._timer);
		this._timer = 0;
	}
}
