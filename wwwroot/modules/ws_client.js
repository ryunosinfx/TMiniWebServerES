/** @module modules/ws_client.js @version 0.1.0 @see docs/img_room_spec.md */
import { cmds } from '../const.js';
import { w, ef, T, F, N } from '../Y.js';

export class WSClient { // 契約準拠: connect/chat/leave/close/isOpen + onOpen/onMessage/onClose({intentional})/onRetry
	// v2.67 §108: hbMs で heartbeat（HB）送出、idleMs で無応答接続の見切り。0 で各無効
	constructor({url = N, userId = N, cmds: cm = cmds, reconnectMs = [1000, 2000, 4000, 8000, 16000], hbMs = 25000, idleMs = 60000} = {}) {
		this.url = url; // WS URL（rid は呼び出し側が組み立てる）
		this.userId = userId;
		this.cmds = cm; // const.js cmds を既定に、注入可能（テスト容易性）
		this.reconnectMs = reconnectMs; // 指数バックオフ表（上限を超えたら最終値で継続）
		this.ws = N;
		this.timer = N; //再接続タイマー
		this.retryN = 0; //連番（onRetry の n。open でリセット）
		this.intentional = F; // close()/leave() 以降は再接続しない
		this.waiters = []; // open 解決待ち {res,rej}
		this.hbMs = cm && cm.HB ? hbMs : 0; // 自接続へ HB 応答を返すサーバー（SampleServer）と組で動く
		this.idleMs = this.hbMs ? idleMs : 0; // HB が無効なら無応答見切りもしない（誤って切断しないため）
		this.lastRx = 0; // 最後に入データを見た時刻（生存確認）
		this.hbTm = N; // heartbeat と無応答見切り用の巡回タイマ
		this.hbOk = F; // HB 応答を一度でも見た（＝このサーバーは heartbeat を扱う）印。見切る根拠にする
		this.onOpen = this.onMessage = this.onClose = this.onRetry = this.onStale = N;
	}
	get isOpen() {
		return !!this.ws && this.ws.readyState === 1; // WebSocket.OPEN
	}
	mk(cmd, msg = '', extra = N) {
		const o = {cmd, userId: this.userId, msg}; // envelope 順序は既存 ws_chat.js makeMsg と一致
		if (extra) for (const k in extra) o[k] = extra[k]; // v2.67 §108: HB の at などは末尾に追加
		return JSON.stringify(o);
	}
	// v2.67 §108: HB の送出と、応答が止まった接続の見切り（Wi-Fi 切替・スリープでの半断線は
	// close が飛んでこないことがある。放置すると「接続済み」表示のままデータが通らない）
	_startHB() {
		this._stopHB();
		if (!this.hbMs) return;
		this.hbTm = setInterval(() => {
			if (!this.isOpen) return;
			// HB 応答を一度も見たサーバー（旧い chat サーバーなど）では無応答見切りを行わない。
			// 静かな部屋で誤って再接続を繰り返す原因になる（HB 送出自体は無害なので続ける）
			if (this.idleMs && this.hbOk && this.lastRx && Date.now() - this.lastRx > this.idleMs) {
				w('ws_client.stale', `${this.idleMs}ms 無応答 → 再接続へ`);
				this.onStale && this.onStale();
				try {
					this.ws.close(); // close イベントで retry() 連鎖に入る
				} catch (e) {
					ef(e, 'ws_client.staleClose');
				}
				return;
			}
			this.send(this.mk(this.cmds.HB, '', {at: Date.now()}));
		}, this.hbMs);
	}
	_stopHB() {
		if (this.hbTm) {
			clearInterval(this.hbTm);
			this.hbTm = N;
		}
	}
	nudge() { // v2.67 §108: タブ復帰・ネットワーク復帰でバックオフを待たずにただちにつなぎ直す
		if (this.isOpen || this.intentional) return F;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = N;
		}
		if (!this.ws) {
			this.open().catch(() => {});
			return T;
		}
		if (this.ws.readyState === 2) try { // 閉じつつある接続は閉じ切りから再開する
			this.ws.close();
			return T;
		} catch (e) { /* close が後追いで発火する */ }
		return F;
	}
	send(s) {
		return this.isOpen ? (this.ws.send(s), T) : F;
	}
	chat(msgStr) {
		return this.send(this.mk(this.cmds.CHAT, msgStr));
	}
	connect() {
		this.intentional = F;
		if (this.isOpen) return Promise.resolve(); // open 完了で resolve
		if (this.ws || this.timer) return new Promise((res, rej) => this.waiters.push({res, rej})); // 接続/再接続中は open まで待つ
		return this.open();
	}
	open() { // WebSocket 生成（ブラウザ API は実行時のみ触る）。open で resolve、生成失敗のみ reject
		return new Promise((res, rej) => {
			this.waiters.push({res, rej});
			let s = N;
			try {
				s = new WebSocket(this.url);
			} catch (e) {
				ef(e, 'ws_client.open');
				this.waiters = this.waiters.filter(x => x.res !== res);
				rej(e);
				return;
			}
			this.ws = s;
			s.addEventListener('open', () => {
				this.retryN = 0; // open 時リセット
				this.lastRx = Date.now();
				this._startHB();
				this.send(this.mk(this.cmds.ENTER)); // open 時 ENTER 自動送信
				const ws = this.waiters.splice(0);
				this.onOpen && this.onOpen();
				ws.forEach(x => x.res());
			});
			s.addEventListener('message', ev => {
				this.lastRx = Date.now(); // v2.67 §108: HB 応答などどんな受信も生存証拠
				this.onMessage && this.onMessage(ev.data);
			});
			s.addEventListener('error', ev => w('ws_client.error', ev && ev.message ? ev.message : '')); //その後 close が発火
			s.addEventListener('close', ev => {
				if (this.ws === s) this.ws = N;
				this._stopHB(); // v2.67 §108
				const ins = this.intentional,
					// v2.67 §108 追補: 切断コードを伝える（1006=TCP 断/追い出し・1001=サーバー keepalive 見切り・
					// 1009=1 フレーム超過など。切り分けの決め手になるので UI にも出す）
					code = ev && ev.code ? ev.code : 0,
					reason = ev && ev.reason ? String(ev.reason).slice(0, 60) : '';
				this.lastClose = { code, reason, at: Date.now() };
				this.onClose && this.onClose({ intentional: ins, code, reason });
				if (ins) {
					const ws = this.waiters.splice(0); //意図的切断で connect 待ちは解雇
					ws.forEach(x => x.rej(new Error('ws closed')));
				} else this.retry();
			});
		});
	}
	retry() {
		const i = Math.min(this.retryN, this.reconnectMs.length - 1);
		// v2.67 §108: 同じネットワーク内の複数端末が同じ間隔で再接続すると混雑を増やす。±25% 揺らす
		const d = Math.max(200, Math.round(this.reconnectMs[i] * (0.75 + Math.random() * 0.5)));
		this.retryN++;
		this.onRetry && this.onRetry(this.retryN, d); // (n, delayMs)
		this.timer = setTimeout(() => {
			this.timer = N;
			if (!this.intentional) this.open().catch(() => {}); //失敗時は close→retry 連鎖でバックオフ継続
		}, d);
	}
	close() { // 意図的切断: 再接続しない
		this.intentional = T;
		this._stopHB(); // v2.67 §108
		this.stopTimer();
		if (this.ws) this.ws.close(); // close イベントで onClose({intentional:true})
		else this.onClose && this.onClose({intentional: T});
	}
	leave() { // LEAVE 送信後 close
		this.send(this.mk(this.cmds.LEAVE));
		this.close();
	}
	stopTimer() {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = N;
		}
	}
}
