// v2.52 §92: §66「サムネだけ取得」の機能スライス（room_app からの分離）。
// 要求側（pull）と応答側（onRequest）を 1 クラスに収める。断片台帳はインスタンス共有。
// DI は capability 群のみ: { collection, sheet, session, cfg, setItems, toast, err }。
import { Y } from '../../Y.js';
import { IR } from './ir_const.js';
import { I18N } from '../i18n.js';
import { ImgProc } from '../img_proc.js';
export class ThumbPull {
	constructor({ collection, sheet, session, cfg, setItems, toast, err } = {}) {
		this.collection = collection;
		this.sheet = sheet;
		this.session = session;
		this.cfg = cfg || {};
		this.setItems = typeof setItems === 'function' ? setItems : () => {};
		this.toast = typeof toast === 'function' ? toast : m => {
			if (typeof console !== 'undefined') console.log(m);
		};
		this.err = typeof err === 'function' ? err : (e, tag) => {
			if (typeof console !== 'undefined') console.warn(tag, e);
		};
		this._pend = null; // h10 -> {parts:{}, got, n, uid, done}（pull 中に生成）
		this._busy = false;
	}
	dispose() {
		this._pend = null;
		this._busy = false;
	}
	// ---- 要求側（§66: 本体は下ろさず PNG サム 128px 断片のみ交換。6 件バッチ＋応答待ち）----
	async pull() {
		const c = this.collection, sh = this.sheet, se = this.session;
		if (!c || !sh || !se || !se.state.authed) return;
		if (this._busy) return; // 連打防止（進行中に再実行しない）
		const uid = se.uid;
		const want = [];
		let lifted = 0; // v2.53 §94: 保持者不参加→OPFS 本体で即生成解除した件数（6s タイムアウト待ち廃止）
		for (const it of c.roomItems()) { // 部屋の全件（自房 manifest 外＝本体未所持）
			const h = it.h10;
			if (!h || it.trashed || it.inManifest || sh.thumbs.get(h)) continue; // 本体持つものはシート再合成で足りる
			let holder = null;
			for (const [pu, set] of c.peerHolds) { // オンライン保持者を優先（§94）
				if (pu === uid || !set || !set.has(h)) continue;
				if (c.online.has(pu)) { holder = pu; break; }
				if (!holder) holder = pu;
			}
			if (holder && !c.online.has(holder)) { // 保持者が全員不参加→応答不能な要求は送らない
				const ab = await c.store.get(h).catch(() => null); // bodies/<h10> ハッシュ一発直取得
				if (ab) { // OPFS に本体があれば解除: ローカルでサム生成（将来 adopt 時のシート合成にも有効）
					try {
						const tb = await ImgProc.thumb(ImgProc.ab2blob(ab, this.cfg.SHEET_FMT), this.cfg.THUMB_BASE_PX || 128);
						if (tb) {
							sh.setThumb(h, tb);
							lifted++;
						}
					} catch (e) {
						this.err(e, 'thumb_pull.lift');
					}
				}
				continue;
			}
			if (holder) want.push({ h, holder }); // 保持者=本体を持つ人（サム未生成でもその場で生成できる）
		}
		if (!want.length) {
			if (lifted) this.setItems();
			this.toast(I18N.t(lifted ? 'msg.thumbs.done' : 'msg.thumbs.none', { n: lifted }));
			return;
		}
		this._pend = new Map();
		this._busy = true;
		this.toast(I18N.t('msg.thumbs.start', { n: want.length }));
		let got = 0, i = 0;
		const sleep = ms => new Promise(r => setTimeout(r, ms));
		for (i = 0; i < want.length; i += 6) { // 6 件バッチ（Pico 中継の送信バッファ保護 §8.6 同趣旨）
			const batch = want.slice(i, i + 6);
			for (const q of batch) {
				this._pend.set(q.h, { parts: {}, got: 0, n: 0, uid: q.holder, done: false });
				try {
					se.sendFrame({ ir: IR.P, to: q.holder, q: q.h });
				} catch (e) {
					this._pend.delete(q.h);
				}
			}
			const t0 = Date.now();
			while (Date.now() - t0 < 6000 && batch.some(q => { const st = this._pend.get(q.h); return st && !st.done; })) await sleep(120);
			for (const q of batch) {
				const st = this._pend.get(q.h);
				if (st && st.done) got++;
				this._pend.delete(q.h);
			}
		}
		this._busy = false;
		if (got || lifted) try { this.setItems(); } catch (e) { this.err(e, 'thumb_pull.setItems'); }
		this.toast(I18N.t(got || lifted ? 'msg.thumbs.done' : 'msg.thumbs.fail', { n: got + lifted }));
	}
	// ---- 応答側（IR.P: 依頼受信→その場で生成→断片送出 / 断片受信→再接続して setThumb）----
	async onRequest(p, from) {
		const c = this.collection, sh = this.sheet, se = this.session;
		if (!c || !sh || !se || !se.state.authed) return;
		const uid = se.uid;
		const sleep = ms => new Promise(r => setTimeout(r, ms));
		if (p.q && p.to === uid) { // 依頼受信: 本体からその場でサム生成 → b64url 断片で差し出し
			if (c.isTrashed(p.q) || !c.mset.has(p.q)) return;
			let ab = null;
			try {
				ab = await c.store.get(p.q); // 未保持なら無応答（nf 相当）
			} catch (e) {
				this.err(e, 'thumb_pull.body');
			}
			if (!ab) return;
			let blob = null;
			try { // 既定の差し出しFmt（シート合成と同じ生成経路）
				blob = await ImgProc.thumb(ImgProc.ab2blob(ab, this.cfg.SHEET_FMT), this.cfg.THUMB_BASE_PX || 128);
			} catch (e) {
				this.err(e, 'thumb_pull.make');
			}
			if (!blob) return;
			const b64 = Y.B2U(Y.u2B(new Uint8Array(await blob.arrayBuffer()))); // bytes→base64→b64url
			const CH = 5500, n = Math.ceil(b64.length / CH);
			for (let i = 0; i < n; i++) {
				if (!se.ws) return; // 切断で断片送信中止
				try {
					se.sendFrame({ ir: IR.P, to: from, h: p.q, i, n, d: b64.slice(i * CH, (i + 1) * CH) });
				} catch (e) {
					return;
				}
				if (i < n - 1) await sleep(40); // 中継への連投間隔
			}
		} else if (p.h && Number.isInteger(p.i) && Number.isInteger(p.n) && p.to === uid) { // 断片受信: h10 キーで再接続
			const st = this._pend && this._pend.get(p.h);
			if (!st || st.done || from !== st.uid || typeof p.d !== 'string' || p.i < 0 || p.i >= p.n) return;
			if (st.parts[p.i]) return;
			st.parts[p.i] = p.d;
			st.got++;
			st.n = p.n;
			if (st.got === p.n) try {
				const cat = [];
				for (let i = 0; i < p.n; i++) cat.push(st.parts[i] || '');
				const u8 = new Uint8Array(Y.B2a(cat.join('').split('-').join('+').split('_').join('/')));
				sh.setThumb(p.h, new Blob([u8], { type: 'image/png' })); // 以後のシート合成はこの PNG を使う
				st.done = true;
			} catch (e) {
				this.err(e, 'thumb_pull.asm');
			}
		}
	}
}
