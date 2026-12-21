/** @module modules/imgroom/room_session.js @version 0.1.0 @see docs/img_room_spec.md */
// RoomSession — ImageRoom の部屋セッション単一化（仕様 §6.1/§6.2/§6.6〜§6.9, §8.2/§8.3, §9.1/§9.7/§9.12）。
// オーナータブ選出: StoreTX 排他ロック 'room.<rid>' を long-running 所有（fn が settle する/タブが閉じるまで保持）。
// 　オーナー: WS 接続・フレーム実送信・room.json/history.json 書込・採決・参加者表更新の担当。
// 　ミラータブ: WS を開かず BC `imgroom.session.<rid>` の状態スナップショットで state/イベントを再現。
// 　操作（sendFrame/login/leave）は BC 経由でオーナーへ委譲。ロック引き取りで takeover→同一 uid 自動再参加（§9.12）。
// v2.61 §102: §6.9 の競合記録（room.json の conflict:true）は、平文パスワードを入力して採決 OK（＝現在の部屋
// 設定の seed と一致）した場合に限り解除する。保管 seed のみの自動再参加は解除の根拠にしない。
// v2.62 §103: 作成者（room.cr）の宣言を強化した。(B) 作成者特権 room.json の cr==自 uid は自己申告なので、
// 発動前に CR_PROBE_MS の在室確認（W 配信）を行い、在室者が応答すれば採決で決着させる（部屋名だけの
// takeover で在室者が弾かれるのを止める）。(A) cr を変える C は seed 知識証明 crat（§50 の del と並ぶ根拠）が
// あの時だけ採用候補になり、証明なき宣言は room.json の cr を書き換えない。(C) crChange でアプリ側に通知。
// v2.63 §104: 作成者特権は room.cr==自 uid だけでも発動しない。keyCr（RoomApp が §57 の鍵自認で設定、
// 既定 false）と isCr() を追加し、login 特権・updateSettings・C 再配信・競合検知を鍵自認必須へ。room は
// ctx.room と同一オブジェクトを共有したまま in-place 更新する（参照差し替えでアプリ側の判定が古くなる）
import { Y, ef, T, F, N } from '../../Y.js';
import { OPFS } from '../../OPFS.js';
import { WSClient } from '../ws_client.js';
import { StoreTX } from '../store_tx.js';
import { AuthChallenge } from '../auth_challenge.js';
import { IR, STORAGE, wsUrl } from './ir_const.js'; // v2.68 §109: IR（フレーム上限の定数）を使う
import { Protocol } from './ir_protocol.js';

const MONTH_MARGIN_MS = 5000; // 月境界タイマの余裕（翌月 UTC 0 時+offset、タスク指示）
const OWN_WAIT_MS = 800; // 所有者選出確定待ち（login 前に owner/mirror を確定させる）
const LG_REPLY_MS = 20000; // ミラー→オーナー login 委譲の応答待ち
const MODES = ['normal', 'keep', 'sync', 'server']; // v2.13 §40: keep=通常（取得保持）。salt 等は normal と同一扱い

export class RoomSession {
	constructor({ rid, room, uid, mode, settings, transfer } = {}) {
		if (!rid || !uid) throw new Error('room_session: rid/uid required');
		this.rid = rid;
		// 部屋設定（room.json と同形、§6.1）。pw/pwSalt はオーナーが OPFS からロードして上書き
		// v2.63 §104: room は RoomApp の ctx.room と同一オブジェクトとして共有する（参照を差し替えるとアプリ側の
		// 作成者判定 ctx.room.cr が古い値を見ることになる）。既定値は in-place で埋める
		const rd0 = { nm: '', pw: '', pwSalt: '', srvOn: F, cr: '', cg: 0, xorig: F, oa: [] };
		this.room = room && typeof room === 'object' ? room : {};
		for (const k in rd0) if (this.room[k] === undefined) this.room[k] = rd0[k];
		this.uid = uid;
		this.mode = MODES.includes(mode) ? mode : 'normal';
		this.settings = settings; // AppSettings（静的クラス注入）
		this.transfer = transfer; // FileTransfer（open 時に feed 接続）
		this.jGen = 0; // J フレームの gen（§9.7 再接続時 gen++。roomLogin 状態に永続化）
		this.onFrame = N; // 追加フック（契約外・報告済み）: データ系フレーム (M/S/T/X) のモジュールへの配線
		this.lastWarn = N; // xorig 不一致 C など「警告表示」用（UI が lastWarn を参照、§6.6/§8.3）
		// §108 追加: reconn/retryN/downAt は「切断したが再接続試行中」の判定用（UI が ON/OFF を
		// ちらつかせず「再接続中」として示すため）。downAt は切断開始時刻（回復通知の長さ判定に使う）
		this._st = { online: F, authed: F, participants: [], mode: this.mode, mirror: T, reconn: F, retryN: 0, downAt: 0 };
		this._ev = new Map();
		this._seenA = new Set(); // 処理済み anonce（メンバー側・セッション中保持、§6.2）
		this._login = N; // 参加側の採決待ち {anonce, need:Set, got:Set, tries, res}
		this._pw = this.room.pw || ''; // 自分の保管 seedSaltedHash（§6.2 検証 3。room.json 由来）
		this._pwSalt = this.room.pwSalt || '';
		this._hist = N; // history.json メモリコピー（オーナーのみ読書）
		this._yieldLock = N; // 所有権放棄フック（run の fn プロミスを settle する）
		this._releasing = F; // 自発の StoreTX.release は AbortError を無視する
		this._owner = F;
		this._ownerP = N; // オーナー就任解決 {res}（login 前の待ち合わせ）
		this._cPend = N; // v2.61 §102: 受理した再作成後設定（cr/cg）。pw 証明ログイン時にのみ採用する
		this._pwLogin = F; // v2.61 §102: pw 証明で競合を解除したセッション（以後の競合 C は強制ログアウトでなく採用）
		this.keyCr = F; // v2.63 §104: この端末が部屋の作成者鍵（OPFS keys/<rid>.json）を持ち claim と厳格一致する（既定 false=鍵なし）。RoomApp.openRoom/_crApply/_paintSelf が設定する
		this._sentCr = N; // v2.62 §103: seed 証明を算出済みの C の cr / cg と証明値（再計算を省き、再周知でも必ず同封する）
		this._sentCg = 0;
		this._sentAt = N;
		this._loggedOut = F; // プロファイル全体ログアウト標識（takeover 時の自動再参加を抑止、§9.12）
		this._cDiff = F; // 自記録と cr/pw の異なる C を受理済み（§6.9 の競合判定材料）
		this._lastFail = N;
		this._histT = N;
		this._reauthPending = F;
		this._hadSession = F; // 他オーナーのスナップショットでセッションを見たことがある（takeover 判定）
		this._monthT = N;
		this._monthNext = 0; // v2.39 §68: 次の月境界までの実ms（テスト/デバッグ可視）
		this._wT = N; // REQ_TIMEOUT 採決タイマ（1 回だけ W 再送、§6.2）
		this._bc = N;
		this.ws = N;
		this._origCache = new Map(); // origin 文字列 -> {ho,hor}（採決のオリジン検証キャッシュ）
		this._lgPend = new Map(); // ミラー側の login 委譲待機 id -> {res, timer}
		this._start();
	}
	// ---- 契約アクセサ ----
	get state() {
		return this._st;
	}
	on(evt, fn) {
		if (!this._ev.has(evt)) this._ev.set(evt, new Set());
		this._ev.get(evt).add(fn);
		return this;
	}
	off(evt, fn) {
		const s = this._ev.get(evt);
		if (s) s.delete(fn);
		return this;
	}
	// 処理済み anonce 判定（メンバー側、§6.2）。初出なら false を返し記録、再出なら true
	seenAnonce(s) {
		if (!s) return T;
		const has = this._seenA.has(s);
		this._seenA.add(s);
		return has;
	}
	// フレーム送出。オーナーは ws.chat で実送信、ミラーは BC 経由でオーナーへ中継（§9.12）。
	// 認証前に送出可は W（と採決応答 O、C は設定更新経路）のみ（§6.1/§8.2）
	sendFrame(o) {
		let s,
			ir;
		if (typeof o === 'string') {
			s = o;
			if (o[0] === '~') ir = '~'; // chunk フレーム（transfer.send 注入経由、§8.2(b)）
			else {
				const p = Protocol.parse(o);
				ir = p && p.ir;
			}
		} else {
			ir = o && o.ir;
			s = ir ? Protocol.mk(ir, this._rest(o)) : N;
		}
		if (!s || !ir) return F;
		if (!this._st.authed && ir !== 'W' && ir !== 'O' && ir !== 'C') return F; // 認証前送出可は W/O（O 採決応答）と C 設定（§8.2）
		if (this._owner) return this._wsSend(s);
		this._bcPost({ t: 'f', s }); // ミラー → オーナー実送信へ中継
		return T;
	}
	// 過去参加者一覧（§5.7/§9.12 history.json、オーナーのみ読）。{uid: {t:最終観測, n:参加回数}}
	history() {
		if (!this._owner) return Promise.resolve(this._hist || N);
		return this._readHist();
	}
	// v2.63 §104: 作成者としての操作資格は room.cr==自 uid と鍵自認（keyCr）の両方。名前だけ一致する鍵なし端末は
	// 通常ユーザー（isCr()=false）。keyCr は RoomApp が鍵+claim 検証後に設定し、未設定は false（fail-closed、§57 の self 判定と同一源）
	isCr() {
		return this.room.cr === this.uid && this.keyCr === T;
	}
	// 追加 API（契約外・報告済み）: 作成者専用の部屋設定更新。C を cg++ で broadcast + room.json 永続化（§8.3/§6.8/§6.6）
	updateSettings(patch = {}) {
		if (!this._owner || !this.isCr()) return F; // v2.63 §104: 鍵なしの同名ログインでは部屋設定を書けない
		const c = {
			rid: this.rid,
			pw: patch.pw !== undefined ? patch.pw : this._pw,
			cr: this.room.cr,
			cg: (this.room.cg || 0) + 1,
			xorig: !!this.room.xorig, // xorig は作成後変更不可（§6.6）
			oa: patch.oa !== undefined ? patch.oa : this.room.oa || [],
			srvOn: patch.srvOn !== undefined ? !!patch.srvOn : !!this.room.srvOn,
		};
		this._onC(c); // 自分の C（作成者再発行）で room.json 更新（§8.3。cg++ 済みなので整合経路をそのまま通す）
		return this.sendFrame(Protocol.mk('C', c));
	}
	// ---- 内部: イベント/スナップショット ----
	_emit(evt, data) {
		const s = this._ev.get(evt);
		if (s) s.forEach(fn => {
			try {
				fn(data, this.rid);
			} catch (e) {
				ef(e, 'room_session.on.' + evt);
			}
		});
	}
	_rest(o) {
		const r = {};
		for (const k in o) if (k !== 'ir') r[k] = o[k];
		return r;
	}
	_snap() {
		// オーナー: BC へ状態スナップショット配信（§9.12 ミラーはこれで描画）
		if (this._owner) this._bcPost({ t: 'snap', s: { online: this._st.online, authed: this._st.authed, participants: this._st.participants.map(x => ({ uid: x.uid, t: x.t, md: x.md })), mode: this._st.mode, reconn: this._st.reconn, retryN: this._st.retryN, lc: this._st.lc } }); // §108: reconn/retryN もミラーへ
	}
	_applySnap(sn) {
		if (this._owner || !sn) return;
		const prevAuth = this._st.authed,
			prevOn = this._st.online;
		this._st.mirror = T;
		this._st.online = !!sn.online;
		this._st.authed = !!sn.authed;
		this._st.mode = sn.mode || this._st.mode;
		this._st.reconn = !!sn.reconn; // §108: ミラータブも同じ「再接続中」表示にする
		this._st.retryN = sn.retryN || 0;
		if (sn.lc) this._st.lc = sn.lc; // v2.67 §108: ミラーも切断理由を読めるように
		if (sn.online || sn.authed) this._hadSession = T;
		if (!this._mirrorAnnounced) {
			this._mirrorAnnounced = T;
			this._emit('mirror', N); // このタブがミラーであることの初回通知（契約イベント）
		}
		this._st.participants = (sn.participants || []).map(x => ({ uid: x.uid, t: x.t, md: x.md, ls: x.ls || Date.now() }));
		if (prevOn !== this._st.online) this._emit(this._st.online ? 'open' : 'close', N);
		if (!prevAuth && this._st.authed) this._emit('authOk', N);
		this._emit('participants', this._st.participants);
	}
	// ---- 内部: BC（imgroom.session.<rid>）----
	_start() {
		// §108: スマホはスリープ/Wi-Fi 切替/タブ切替で TCP が切れる（close が飛ぶことも飛ばないこともある）。
		// 画面が戻った時・ネットワーク復帰時はバックオフの待ちを飛ばしてただちに再接続しに行く
		if (typeof document !== 'undefined' && !this._netVis) {
			this._netVis = () => {
				if (document.visibilityState === 'visible' && this.ws) this.ws.nudge();
			};
			this._netOn = () => {
				if (this.ws) this.ws.nudge();
			};
			document.addEventListener('visibilitychange', this._netVis);
			if (typeof window !== 'undefined') window.addEventListener('online', this._netOn);
		}
		try {
			if (typeof BroadcastChannel !== 'undefined') {
				this._bc = new BroadcastChannel('imgroom.session.' + this.rid);
				this._bc.onmessage = ev => this._onBC(ev.data);
			}
		} catch (e) {
			ef(e, 'room_session.bc');
		}
		this._claim();
	}
	_bcPost(m) {
		if (this._bc) try {
			this._bc.postMessage(m);
		} catch (e) {
			ef(e, 'room_session.bcPost');
		}
	}
	_onBC(m) {
		if (this._dead) return; // v1.3.1: dispose 後の幽霊発火防止
		if (!m || typeof m !== 'object') return;
		switch (m.t) {
			case 'snap':
				this._applySnap(m.s);
				break;
			case 'off': // オーナーがログアウト（いずれかのタブの leave）。プロファイル全体で未接続表示（§9.12）
				this._loggedOut = T;
				if (m.r === 'monthExpire') this._emit('monthExpire', N); // §6.7 波及
				else if (m.r === 'srvOff') this._emit('srvOff', N); // §6.8 波及
				this._st.authed = F;
				this._st.online = F;
				this._st.participants = [];
				this._emit('close', N);
				this._emit('participants', this._st.participants);
				break;
			case 'f': // ミラーからのフレーム中継 → オーナーが実送信
				if (this._owner && typeof m.s === 'string') this._wsSend(m.s);
				break;
			case 'leave': // ミラーの leave 要求 → オーナーがleave()
				if (this._owner) this.leave();
				break;
			case 'req': // 新規ミラータブへのスナップショット即時配信
				this._snap();
				break;
			case 'lg': // ミラーの login 委譲（§9.12: オーナーが WS を持つ）
				if (this._owner) this.login(m.a || {}).then(ok => this._bcPost({ t: 'lgr', id: m.id, ok: !!ok, reason: this._lastFail })).catch(() => this._bcPost({ t: 'lgr', id: m.id, ok: F, reason: 'msg.auth.fail' }));
				break;
			case 'lgr': {
				const w = this._lgPend.get(m.id);
				if (w) {
					clearTimeout(w.timer);
					this._lgPend.delete(m.id);
					if (m.reason) this._lastFail = m.reason;
					w.res(!!m.ok);
				}
				break;
			}
			default:
				break;
		}
	}
	// ---- 内部: 所有者選出（StoreTX 'room.<rid>' を long-running 所有、§9.12/§11.1）----
	// run 内 fn は settle するまで解決しない → このタブがオーナー就任。他タブが保持中なら pending（=ミラー）。
	// StoreTX.release() では run の Promise が AbortError reject（契約報告済み）→ catch 必須。
	_claim() {
		StoreTX.run('room.' + this.rid, () => new Promise(res => {
			this._yieldLock = res;
			this._onAcquired();
		}))
			.then(() => {
				if (this._owner) this._lose(F); // fn settle（leave/dispose の自発放棄）
			})
			.catch(e => {
				// AbortError: release() 由来（自発）or ハートビート失効由来。いずれも権喪失として扱う
				if (!e || (e.name !== 'AbortError' && !this._releasing)) ef(e, 'room_session.lock.' + this.rid);
				if (this._owner) this._lose(T);
			});
	}
	_onAcquired() {
		const wasMirror = !!this._hadSession; // 他タブのセッション（online/authed スナップショット）を見ていた → 引き取り
		this._owner = T;
		this._st.mirror = F;
		this._mirrorAnnounced = F; // 以後ロック喪失→再ミラー化で 'mirror' 再発火可
		this._loggedOut = F; // 新しいセッション権を得た。以後の自動再参加判定は roomLogin/conflict に委ねる
		if (this._ownerP) {
			const op = this._ownerP;
			this._ownerP = N;
			op.res && op.res(T);
		}
		this._loadRoom().catch(e => ef(e, 'room_session.loadRoom.' + this.rid));
		if (wasMirror) {
			// §9.12 所有者タブ閉鎖: 引き取りタブが同一 uid で自動再参加（pwSalt 有効期間内のみ）
			this._emit('takeover', N);
			this.rejoin().catch(e => ef(e, 'room_session.takeoverRejoin.' + this.rid));
		}
		this._snap();
	}
	_lose(aborted) {
		this._owner = F;
		this._st.mirror = T;
		this._yieldLock = N;
		if (this.ws) {
			try {
				this.ws.close();
			} catch (e) {
				ef(e, 'room_session.wsClose');
			}
			this.ws = N;
		}
		this._clearTimers();
		this._st.online = F;
		if (!aborted) { // 自発放棄（leave 由来）: 認証状態もここでリセット済み。他タブが新オーナーになる
			this._st.authed = F;
			this._st.participants = [];
			this._emit('close', N);
			this._emit('participants', this._st.participants);
		}
		// aborted（外部由来の権喪失）はミラーとしてスナップショット追随
	}
	// login 前にオーナー/mirror を確定させる（fresh profile なら即オーナー、他タブ所有なら mirror 確定）
	_waitOwner(ms = OWN_WAIT_MS) {
		if (this._owner) return Promise.resolve(T);
		return new Promise(res => {
			let done = F;
			const fin = v => {
				if (done) return;
				done = T;
				clearTimeout(tm);
				res(v);
			};
			this._ownerP = { res: fin };
			const tm = setTimeout(() => {
				this._ownerP = N;
				fin(!!this._owner);
			}, ms);
		});
	}
	// ---- 内部: WS（オーナーのみ）----
	_wsLogOn() {
		// v2.67 §108: URL に ?wslog を付けると WebSocket の開閉を時系列で残す（0.5 秒周期などの
		// 切り分け用）。画面右下に小さなパネル、window.__IRWSLOG に配列（最大 400 件）
		if (this._log !== undefined) return this._log;
		this._log = typeof location !== 'undefined' && /[?&]wslog/.test(location.search || '');
		return this._log;
	}
	_wsLog(ev, o) {
		if (!this._wsLogOn()) return;
		const rec = {
				rid: this.rid,
				uid: this.uid,
				t: Date.now(),
				ev,
				c: o && o.code ? o.code : 0,
				i: o && o.intentional ? 1 : 0,
				n: this.ws ? this.ws.retryN : 0,
				l: o && o.len ? o.len : 0,
				on: this._st.online ? 1 : 0,
				rc: this._st.reconn ? 1 : 0,
			},
			a = typeof window !== 'undefined' ? (window.__IRWSLOG = window.__IRWSLOG || []) : [];
		a.push(rec);
		if (a.length > 400) a.splice(0, a.length - 400);
		if (typeof document === 'undefined') return;
		let el = document.querySelector('.ir-wslog');
		if (!el) {
			el = document.createElement('pre');
			el.className = 'ir-wslog';
			document.body.appendChild(el);
		}
		const p2 = x => (x < 10 ? '0' : '') + x;
		el.textContent = a.slice(-14)
			.map(x => {
				const d = new Date(x.t);
				return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')} ${(x.rid || '').slice(0, 6)} ${x.ev}` +
					(x.ev === 'close' ? ` code=${x.c}${x.i ? '（自発）' : ''}` : '') +
					(x.ev === 'retry' ? ` n=${x.n}` : '') + (x.ev === 'overs' ? ` len=${x.l}` : '');
			})
			.join('\n');
	}
	_startWs() {
		if (this.ws) return this.ws.connect();
		this.ws = new WSClient({ url: wsUrl(this.rid), userId: this.uid });
		this.ws.onOpen = () => {
			this._wsLog('open', N);
			this._onWSOpen();
		};
		this.ws.onClose = o => {
			this._wsLog('close', o);
			this._onWSClose(o);
		};
		this.ws.onMessage = d => this._onWSMsg(d);
		// §108: 再接続の試行回数を知っていると UI が「OFF」ではなく「再接続中 n 回目」と出せる
		this.ws.onRetry = (n, d) => {
			this._wsLog('retry', N);
			this._st.reconn = T;
			this._st.retryN = n;
			this._snap();
			this._emit('reconn', { n, d });
		};
		this.ws.onStale = () => {
			this._wsLog('stale', N);
			this.lastStale = Date.now(); // §108: 無応答で見切った時刻（診断表示用）
			this._emit('stale', N);
		};
		return this.ws.connect();
	}
	_wireTransfer() {
		// transfer 接続は ws.onMessage 経由（Q/H/A/G と ~chunk は生文字列のまま transfer.feed）
		if (this.transfer && this.transfer.onNeedBody === N) this.transfer.onNeedBody = () => Promise.resolve(N);
	}
	_onWSOpen() {
		this._everOnline = true;
		// §108: 再接続で戻った。切断が数秒以上続いていれば 'recovered'（UI は回復通知を出せる）
		const down = this._st.downAt ? Date.now() - this._st.downAt : 0;
		this._st.reconn = F;
		this._st.retryN = 0;
		this._st.downAt = 0;
		if (down >= 3000) this._emit('recovered', { down }); // v2.29 §56: 一度でも open した履歴（接続不能通知の判定）
		this._wireTransfer(); // open 時に transfer 接続（受信 feed は onMessage 経由。onNeedBody 既定のみ注入）
		this._st.online = T;
		this._emit('open', N);
		this._snap();
		// §9.7 再接続時: room.json の seedSaltedHash で再認証 → J（gen++）→ 差分同期
		if (this._reauthPending) {
			this._reauthPending = F;
			this._reauth().catch(e => ef(e, 'room_session.reauth.' + this.rid));
		}
	}
	_onWSClose(o) {
		this._st.online = F;
		if (o && o.code) this._st.lc = { c: o.code, at: Date.now() }; // v2.67 §108: 直近の切断コード（バッジの title 用）
		if (o && o.intentional) { // 自発の切断（leave・他タブへの権限移譲など）は再接続状態にしない
			this._st.reconn = F;
			this._st.retryN = 0;
			this._st.downAt = 0;
			return;
		}
		this._st.reconn = T; // §108: 予期しない切断 → 再接続試行中（WSClient.onRetry で retryN 更新）
		if (!this._st.downAt) this._st.downAt = Date.now();
		if (!this._everOnline) {
			if (this.ws && String(this.ws.url || '').startsWith('wss:') && !this._certHinted) { // §71: オレオレ wss 初回失敗→信頼設定案内（1 度だけ）
				this._certHinted = T;
				this._emit('certHint', N);
			}
			// v2.29 §56: 初回接続不能（open 履歴なし）→ 通知（WSClient の再試行連鎖は継続）
			this._emit('close', { unreach: 1 });
			this._snap();
			return;
		}
		this._reauthPending = this._st.authed; // 認証済みセッションの予期せぬ切断 → open 時に再認証
		this._emit('close', N);
		this._snap();
	}
	// v2.68 §109: サーバーは 1 フレーム 16 KiB 超過で接続そのものを close(1009) する。大きい
	// フレームを流すと接続が落ちて UI 上「ON/OFF の繰返し」に見えるため、送出を止めて診断する
	// （TG の一括配信は送出前にページ化してここに来ないようにしている）
	_wsTooBig(s) {
		if (!s || s.length <= IR.WS_GUARD_CHARS) return 0; // 文字数が明確に小さいものは測らない
		const b = new TextEncoder().encode(s).length;
		return b > IR.WS_MAX_BYTES ? b : 0;
	}
	_wsSend(s) {
		const big = this._wsTooBig(s);
		if (big) {
			this._wsLog('overs', { len: big });
			this._emit('overs', { len: big, at: Date.now() });
			return;
		}
		return !!this.ws && this.ws.chat(s);
	}
	_onWSMsg(raw) {
		if (typeof raw !== 'string' || !raw) return;
		let env;
		try {
			env = JSON.parse(raw); // サーバ中継 envelope {cmd,userId,msg}（§8.1 既存 ws_chat 互換）
		} catch {
			return; // 「◯◯さんが入室しました」等の非 JSON 中継は無視
		}
		// サーバ中継 envelope: 送出 {cmd,userId,msg} → 中継は {userId,msg}(cmd は除去、SampleServer Chat.chat)。
		// 人間向け入室アナウンス等の非 JSON msg は後段の parse/feed で自然に破棄される。
		if (env && env.cmd === 'HB') { // v2.67 §108: heartbeat への応答（自接続のみ）。扱いのあるサーバーだと
			if (this.ws) this.ws.hbOk = T; // わかったので無応答見切りを有効にしてよい。部屋配信ではない
			return;
		}
		if (!env || typeof env !== 'object' || (env.cmd !== 'C' && env.cmd !== undefined) || typeof env.msg !== 'string') return;
		const from = env.userId;
		if (!from || from === this.uid) return; // 同一 uid（他タブ含む自タブ由来）のエコーは無視。状態は送信中に自前適用
		if (this._feedTransfer(env.msg, from)) return; // Q/H/A/G/~chunk は transfer.feed
		const p = Protocol.parse(env.msg);
		if (!p) return;
		this._onFrame(p, from);
	}
	// p2p_file エンジンへ渡すフレームなら feed（認証前ならデータ系は受理しない、§6.1/§8.2）
	_feedTransfer(msg, from) {
		if (!this.transfer) return F;
		const isChunk = msg[0] === '~';
		if (!isChunk) {
			const p = Protocol.parse(msg);
			if (!p || !Protocol.isP2P(p.ir)) return F;
		}
		if (!this._st.authed) return T; // 認証前のデータフレームは破棄（§6.1。feed せず消費のみ）
		try {
			this.transfer.feed(msg, from);
		} catch (e) {
			ef(e, 'room_session.feed');
		}
		return T;
	}
	// ---- 認証: login（参加側。W 送出→全オンライン既存メンバー OK で成功、§6.2）----
	async login({ password, seed, salt, mode, uid } = {}) {
		await this._waitOwner();
		if (!this._owner) return this._delegateLogin({ password, seed, salt, mode, uid }); // ミラーはオーナーへ委譲（§9.12）
		this._loggedOut = F;
		if (uid && uid !== this.uid) {
			if (this.ws || this._st.online) return this._fail('msg.auth.fail'); // ログイン中の別 uid はログアウト後（§9.12）
			this.uid = uid;
		}
		const m = MODES.includes(mode) ? mode : this.mode,
			pwProven = !!password; // v2.61 §102: 平文パスワードを入力した経路（§6.9 競合解除の条件）
		await this._loadRoom();
		if (m === 'server' && this.room.srvOn !== T && this.room.srvOn !== true) return this._fail('msg.auth.srvDisabled'); // §6.8（room.json ロード後の実効設定で判定）
		// seed の決定優先度: 引数 seed > 平文 password からの再計算 > room.json 保管値（再参加、§6.2/§6.7）
		let s = seed || N,
			sl = salt || N;
		// 修正: seed の塩は常に月塩（保管 seed と検証側 seed を一致させる）。server モードの日付塩は採決 W/at の使い捨て塩のみ（§6.8）
		if (!sl) sl = m === 'server' ? AuthChallenge.saltServer() : AuthChallenge.saltNormal();
		if (m === 'server' && !/^\d{8}$/.test(sl)) sl = AuthChallenge.saltServer();
		const sSalt = m === 'server' ? AuthChallenge.saltNormal() : sl;
		if (!s) {
			if (password) s = await this._seedOf(password, sSalt);
			else if (this._pw && this._pwSalt === sSalt) s = this._pw; // 自動再参加は保管 seed（§9.12）
			else return this._fail('msg.auth.fail');
		}
		this._mode = m;
		// 作成者の初回参加は採決不要（§5.3 作成処理で設定確立、§6.2 注記）: room.json の cr==自 uid かつ既存メンバー 0
		// （保管 pw をまだ読んでいない作成直後でも確立できるよう _pw 未読は許容。cr==uid が作成者特権の根拠、§6.2）
		// v2.62 §103: cr==uid は自 room.json の自己申告にすぎない（§6.9 の再作成・§96 の 0 票再作成で誰でも書ける）。
		// 在室者がいる部屋で即座に通すと cg が進んで在室者を §6.9 で弾き、作成者を乗っ取れる（部屋名を知るだけ
		// の第三者の takeover）。特権は CR_PROBE_MS の在室確認（W 配信）後にだけ発動させ、応答があれば採決に委ねる。
		// v2.63 §104: 作成者特権（cr==uid）は鍵自認端末限定。鍵なしで作成者名のログインは通常の採決経路（§6.2）へ回る
		const cc = !this._st.participants.filter(x => x.uid !== this.uid).length && this.isCr() && (!this._pw || s === this._pw);
		if (cc && !(this._crProbeMs() > 0)) { // CR_PROBE_MS=0 で従来動作（発動前特権）に戻す
			this._pwSalt = sl;
			await this._startWs(); // 作成者も ws 参加が必須（C/J/M の broadcast 経路。§8.3/§6.2）
			if (!this._st.online) return this._fail('msg.offline');
			return this._authOk(s, sl, m, pwProven); // v2.61 §102: 作成者特権でも平文パスワードの一致を根拠にする
		}
		await this._startWs();
		if (!this._st.online) return this._fail('msg.offline');
		const need = this._st.participants.filter(x => x.uid !== this.uid).map(x => x.uid); // 既知 roster（J 見逃しは採決 O と W 時の J 再告知で補充、§6.2）
		const origin = location.origin,
			{ ho, hor } = await AuthChallenge.originHashes(origin, this._rounds()),
			an = AuthChallenge.newAnonce(),
			at = await AuthChallenge.at({ ho, seed: s, hor, uid: this.uid, salt: sl, anonce: an }, this._rounds());
		return new Promise(res => {
			this._login = { anonce: an, need: new Set(need), got: new Set(), seed: s, salt: sl, mode: m, res, pwGiven: !!password, cc };
			this._sendW({ mode: m, salt: sl, anonce: an, ho, hor, at });
			if (cc) this._armProbe(); // v2.62 §103: 作成者特権は在室確認の後で発動
			else this._armVoteTimer();
		});
	}
	// v2.62 §103: 設定 CR_PROBE_MS の読み出し（session は cfg を直接持たないので settings 経由。既定 2500ms、0 で無効）
	_crProbeMs() {
		const c = this.settings && this.settings.cfg,
			v = c && typeof c.CR_PROBE_MS === 'number' ? c.CR_PROBE_MS : 2500;
		return v > 0 ? v : 0;
	}
	// v2.62 §103: 作成者特権の在室確認窓。CR_PROBE_MS 以内に他メンバーの採決応答（O）や J が届いたら
	// 通常の採決窓へ切り替え（在室者は拒否権を持つ＝別 seed の takeover 宣言は NOK で不成立）、
	// 無応答なら本当に空部屋なので特権を成立させる（§6.9 の作成者端末消失復帰はここを通る）。
	_armProbe() {
		this._wT = setTimeout(() => {
			this._wT = N;
			const lg = this._login;
			if (!lg || lg !== this._login || !lg.cc) return;
			if (lg.got.size || this._st.participants.some(x => x.uid !== this.uid)) {
				this._armVoteTimer(); // 在室者あり: 採決で決着させる（§6.2）
				return;
			}
			this._login = N; // _pw / _pwSalt は _authOk が設定する（§6.2 の正規化込み）
			this._authOk(lg.seed, lg.salt, lg.mode, lg.pwGiven).then(r => lg.res(r), () => lg.res(F));
		}, this._crProbeMs());
	}
	// v2.55 §96: 最終参加者が退出した部屋へ別のログイン名で再参加すると、room.json の cr が旧名のままなので
	// 作成者特権（§5.3/§6.2）も採決（§6.2）も成立せず、正しい pw でも永久に参加できない（メンバー 0 名では
	// O を返す者がいない）。採決窓（§97 で最大 3 周期）が 0 票で終わったら、pw 所持の証明
	// （room.json の seed == 提示 pw からの再計算）を根拠に部屋を再作成して認証する
	// （cr=自 uid / cg=現在 → roomUpdate で C 再周知、以後の参加者はこの設定で採決できる）。
	// rid は部屋名由来のハッシュで pw を含まない（§8.4）ため、証明なき再作成は部屋名だけで cr を奪える→行わない。
	// 票が 1 通でも届いた場合は在室者がいる証拠なので再作成しない（§6.2 の採決で決着させる）。
	// 採決窓より前に判定しない理由: ログイン直後の自 roster は常に空なので、在室者がいて投票側が詰まって
	// いるだけの部屋でも「0 名」と誤認し、cg が進んで他機が §6.9 の競合で強制ログアウトされる（§96 で実測）。
	_recreateAuth(lg) {
		if (lg.recreating || lg.got.size || !lg.pwGiven || this._cDiff || this.room.conflict) return F;
		if (!this._pw || lg.seed !== this._pw) return F; // 証明不可（別 pw・別月の seed・未参加プロフィール）
		if (this.room.cr === this.uid) return F; // 作成者特権で足りるケースは login 前半で処理済み。v2.63 §104: 鍵なしで作成者名の端末も不可（名前の一致だけで再作成はできない）
		if (this._st.participants.some(x => x.uid !== this.uid)) return F; // 在室者あり＝採決で決着させる
		lg.recreating = T;
		this._reCreate = T;
		this.room.cr = this.uid;
		this.room.cg = Date.now();
		this._login = N;
		if (this._wT) {
			clearTimeout(this._wT);
			this._wT = N;
		}
		this._authOk(lg.seed, lg.salt, lg.mode, lg.pwGiven).then(r => lg.res(r), () => lg.res(F));
		return T;
	}
	_sendW({ mode, salt, anonce, ho, hor, at }) {
		this._wsSend(Protocol.mk('W', { uid: this.uid, mode, salt, anonce, ho, hor, at })); // 認証前に送出可は W（§8.2）
	}
	// §6.2 応答管理: REQ_TIMEOUT 以内に未応答なら W を 1 回再送。§97 でさらに 1 回再送＋REQ_TIMEOUT×2 の
	// 遅延採決窓を与え、それでも応答が無ければ不 OK 扱い（再試行可）。mult は周期倍率（既定 1）
	_armVoteTimer(mult = 1) {
		const to = ((this.settings && this.settings.cfg && this.settings.cfg.REQ_TIMEOUT) || 8000) * (mult || 1);
		this._wT = setTimeout(() => {
			this._wT = N;
			const lg = this._login;
			if (!lg) return;
			if (!lg.sent2) {
				lg.sent2 = T;
				this._resendW(lg);
				this._armVoteTimer();
				return;
			}
			if (!lg.late) {
				// v2.55 §97: 採決の遅到着を救済する。投票側タブが重い（転送・デコード・PBKDF2・CPU）と
				// ok:true の O が REQ_TIMEOUT×2 を超えて届く（実測: 投票側が 22 秒詰まると O は 22 秒後着で、
				// 従来はここで msg.auth.noMember となり再試行を強いられる）。W をもう 1 回配信（詰まり解消直後に
				// 処理される）して REQ_TIMEOUT×2 の遅延採決窓を与える。NOK（ok=false）は従来どおり即不 OK（§6.2）
				lg.late = T;
				this._resendW(lg);
				this._armVoteTimer(2);
				return;
			}
			this._endVote(lg); // 未応答メンバーを不 OK 扱い（§6.2）。応答 0 名=既存メンバー不在（§96 の再作成判定は _endVote 側）
		}, to);
	}
	_resendW(lg) {
		const w = { uid: this.uid, mode: lg.mode, salt: lg.salt, anonce: lg.anonce };
		AuthChallenge.originHashes(location.origin, this._rounds())
			.then(({ ho, hor }) => AuthChallenge.at({ ho, seed: lg.seed, hor, uid: this.uid, salt: lg.salt, anonce: lg.anonce }, this._rounds()).then(at => ({ ho, hor, at })))
			.then(({ ho, hor, at }) => this._sendW({ ...w, ho, hor, at }))
			.catch(e => ef(e, 'room_session.wResend'));
	}
	// v2.55 §97: 採決窓の終了処理。0 票で §96 の条件（pw 証明・競合なし・roster 空）を満たすなら
	// 空部屋の再作成として認証を成立させ、それ以外は従来どおり不 OK（§6.2）
	_endVote(lg) {
		if (!lg.got.size && this._recreateAuth(lg)) return;
		this._failLogin(lg.got.size ? 'msg.auth.fail' : 'msg.auth.noMember');
	}
	_onVoteO(o, from) {
		const lg = this._login;
		if (!lg || o.anonce !== lg.anonce || (o.to && o.to !== this.uid)) return; // 他セッションの採決
		lg.need.add(from); // O 着信そのものが from の既存メンバー証明（§6.2。J 見逃しでも採決対象に合流）
		if (lg.got.has(from)) return;
		lg.got.add(from);
		if (o.ok !== T) {
			this._failLogin(this._cDiff ? 'msg.room.recreated' : 'msg.auth.fail'); // 1名でも ok=false（§6.2）。§6.9 後発側
			return;
		}
		if (lg.got.size && [...lg.need].every(u => lg.got.has(u))) {
			if (this._wT) {
				clearTimeout(this._wT);
				this._wT = N;
			}
			const ok = lg;
			this._login = N;
			this._authOk(ok.seed, ok.salt, ok.mode, ok.pwGiven).then(r => ok.res(r), () => ok.res(F)); // v2.61 §102: pwGiven が平文証明
		}
	}
	_failLogin(reason) {
		if (this._wT) {
			clearTimeout(this._wT);
			this._wT = N;
		}
		const lg = this._login;
		this._login = N;
		if (lg) lg.res(F);
		this._fail(reason);
	}
	_fail(reason) {
		this._lastFail = reason;
		this._emit('authFail', reason);
		// §6.9 競合判定（後発ログイン）: 旧作成者の room.json と異なる設定の C を受理済みで採決 NOK →
		// conflict:true 保存 + 「別の管理者が部屋を立ち上げているようです」（msg.conflict.blocked / msg.room.recreated）
		if (this._cDiff && this.isCr()) { // v2.63 §104: 競合の押し付け検知も鍵自認端末のみ
			this._markConflict();
			this._emit('conflict', { type: 'recreated', by: this.room.cr });
		}
		return F;
	}
	// 採決全 OK → authOk: J broadcast + room.json 更新（pw=seed/pwSalt=salt、§6.7 更新保存）+ roomLogin 保存（§9.12）
	async _authOk(seed, salt, mode, pwProven) {
		// v2.61 §102: 競合記録の解除は「平文パスワードの提示 + 成立」のみ。§6.9 の趣旨は pw を持たない
		// 旧参加者の自動再参加防止で、pw 証明済みまで自動再参加不可のままにする意味はない。下の _saveRoom
		// は room.conflict が true の時だけ room.json へ conflict:true を書くので、ここで消せば保存されない。
		// 併せて、受理していた再作成後設定（新作成者 cr/cg）を採用する。旧 cr を残すと新作成者が C を再周知
		// するたびに §6.9 で弾かれ、パスワードを入力し直しても滞在できない（cg が進むので無限に強制ログアウト）。
		let adoptedCr = F;
		if (pwProven && (this.room.conflict || this._cPend)) {
			this.room.conflict = F;
			if (this._cPend && this._cPend.cr && this._cPend.cr !== this.room.cr) {
				this.room.cr = this._cPend.cr;
				if ((this._cPend.cg || 0) > (this.room.cg || 0)) this.room.cg = this._cPend.cg;
				adoptedCr = T;
			}
			this._cPend = N;
			this._pwLogin = T; // v2.61 §102: 競合を pw 証明で解除したセッションは後続の競合 C も採用する（キックを繰り返さない）
		}
		this._pw = seed;
		this._pwSalt = /^\d{8}$/.test(salt) ? AuthChallenge.saltNormal() : salt; // 保管 pw の seed 塩は常に月塩（server 日付塩は採決のみ）
		this.mode = mode;
		this._st.mode = mode;
		this._st.authed = T;
		this._cDiff = F;
		const rl = await this._roomLogin();
		if (rl && rl.gen > this.jGen) this.jGen = rl.gen;
		this.jGen++;
		await this._saveRoom(seed, salt);
		await this._setRoomLogin({ uid: this.uid, mode, ts: Date.now(), gen: this.jGen });
		this._histTouch(this.uid, T);
		const cfg = (this.settings && this.settings.cfg) || {};
		this.sendFrame(Protocol.mk('J', { uid: this.uid, gen: this.jGen, grid: [cfg.GRID_COLS || 4, cfg.GRID_ROWS || 8], md: this.mode }));
		this._touchParticipant(this.uid, Date.now(), this.mode);
		this._armPeerTimers(); // v2.71 §112: 生存通知と TTL 掃除を開始
		this._armMonth();
		if (this._reCreate) {
			// v2.55 §96: 空部屋の再作成で引き継いだ cr/cg（と room.json の seed）をアプリ側へ伝える。
			// room_app は認証完了時に cr==自 uid なら C を再周知するので、以後の参加者はこの作成者設定で
			// 採決・作成者特権を利用できる（pw/pwSalt を送らないと C が空 seed になり逆に参加不能にする）
			this._reCreate = F;
			this._emit('roomUpdate', { cr: this.room.cr, cg: this.room.cg, nm: this.room.nm, pw: this.room.pw, pwSalt: this.room.pwSalt, srvOn: !!this.room.srvOn, xorig: !!this.room.xorig, oa: this.room.oa || [], mx: +this.room.mx || 0 });
		}
		if (adoptedCr) this._emit('roomUpdate', this.room); // v2.61 §102: 採用した新設定（cr/cg）を ctx.room / ゾーン描画へ反映
		this._emit('authOk', N);
		this._snap();
		return T;
	}
	// §9.12 自動再参加: state.roomLogin.<rid> 保持時、pwSalt が有効期間内なら保管 seed で再参加
	async rejoin() {
		if (this._st.authed) return T;
		if (!this._owner) {
			await this._waitOwner();
			if (!this._owner) return this._st.authed; // 他タブがセッション保有（§5.1 ログイン済み表示）
		}
		if (this._loggedOut) return F;
		const rl = await this._roomLogin();
		if (!rl || rl.uid !== this.uid) return F;
		await this._loadRoom();
		if (this.room.conflict) return F; // §6.9 conflict 保存時は自動再参加禁止
		const m = MODES.includes(rl.mode) ? rl.mode : 'normal';
		if (m === 'server') {
			if (this.room.srvOn !== T && this.room.srvOn !== true) return F; // §6.8: srvOn false 間は自動再参加しない
			if (!/^\d{8}$/.test(this._pwSalt || '')) return F; // 参加日 salt（§6.7）。pwSalt 期間内=参加日ソルトで再計算可
			return this.login({ seed: this._pw, salt: this._pwSalt, mode: m, uid: rl.uid });
		}
		const nowSalt = AuthChallenge.saltNormal();
		if (this._pwSalt !== nowSalt) return F; // 過去月なら自動再参加不可（§6.7）。roomLogin は残すが再認証要
		return this.login({ seed: this._pw, salt: nowSalt, mode: m, uid: rl.uid });
	}
	// §9.7 再接続時再認証（room.json の seedSaltedHash で採決参加 → J gen++）
	async _reauth() {
		const rl = await this._roomLogin();
		if (!rl || this.room.conflict) return F;
		const m = this._st.mode;
		if (m === 'server') {
			if (this.room.srvOn !== T && this.room.srvOn !== true) {
				this._emit('srvOff', N);
				this.leave('srvOff');
				return F;
			}
			return this.login({ seed: this._pw, salt: this._pwSalt, mode: m });
		}
		const sl = AuthChallenge.saltNormal();
		if (this._pwSalt !== sl) {
			// 再接続までに月境界を跨いだ → 強制ログアウト扱い（§6.7）
			this._emit('monthExpire', N);
			this.leave('monthExpire');
			return F;
		}
		return this.login({ seed: this._pw, salt: sl, mode: m });
	}
	// ログアウト（いずれかのタブ → プロファイル全体、§9.12）。LEAVE+state 消+transfer 停止+StoreTX.release
	// reason（内部引数）: 'monthExpire'/'srvOff' 等を BC off で波及し各タブで同イベントを発火
	leave(reason) {
		if (this._owner) {
			if (this._st.authed && this.ws) this._wsSend(Protocol.mk('B', { uid: this.uid })); // 退出告知（§8.2）
			if (this.ws) try {
				this.ws.leave(); // LEAVE 送信後 close（WSClient）
			} catch (e) {
				ef(e, 'room_session.wsLeave');
			}
			this._bcPost({ t: 'off', r: reason || N });
		} else {
			this._bcPost({ t: 'leave' }); // オーナーに委譲。ローカルも下で未接続化
		}
		this._loggedOut = T;
		this._clearPeerTimers(); // v2.71 §112
		this._cPend = N;
		this._pwLogin = F; // v2.61 §102: ログアウトで未採用の設定と平文証明状態は捨てる（以後の seed だけ再参加で採用しない）
		this._loginCancel();
		if (this.settings) {
			try {
				this.settings.setState('roomLogin.' + this.rid, N);
				this.settings.flush().catch(() => {});
			} catch (e) {
				ef(e, 'room_session.state');
			}
		}
		this._haltTransfer();
		this._clearTimers();
		this._st.authed = F;
		this._st.online = F;
		this._st.participants = [];
		this._seenA.clear();
		this._reauthPending = F;
		this._emit('close', N);
		this._emit('participants', this._st.participants);
		if (this._owner) {
			this._releasing = T; // 自発 release の AbortError は権喪失扱いしない（_claim の catch）
			try {
				StoreTX.release('room.' + this.rid);
			} catch (e) {
				ef(e, 'room_session.release');
			}
			this._releasing = F;
			this._yieldLock && this._yieldLock(); // run の fn を settle させ権を明釈する（release と二重でも安全）
		}
	}
	// 完全破棄（leave() 後に呼ぶ前提、v1.3.1 中間チェック C1）。BroadcastChannel・イベント購読・
	// transfer 参照を解き、セッショングラフ全体（collection.metas 等）の永久保持を防ぐ。
	// leave で postMessage 済みの BC メッセージは配送させるため onmessage は即無効化しつつ close は次 tick。
	destroy() {
		if (this._dead) return;
		this._dead = T;
		this._loginCancel();
		this._clearTimers();
		this._clearPeerTimers(); // v2.71 §112
		if (this._histT) {
			clearTimeout(this._histT);
			this._histT = N;
		}
		this._lgPend.forEach(w => clearTimeout(w.timer));
		this._lgPend.clear();
		if (this._bc) {
			const bc = this._bc;
			this._bc = N;
			setTimeout(() => {
				try {
					bc.onmessage = N;
					bc.close();
				} catch (e) { /* 二重 close 無視 */ }
			}, 0);
		}
		if (typeof document !== 'undefined' && this._netVis) { // §108
			document.removeEventListener('visibilitychange', this._netVis);
			if (typeof window !== 'undefined') window.removeEventListener('online', this._netOn);
			this._netVis = N;
			this._netOn = N;
		}
		this._ev.clear();
		this.onFrame = N;
		this.transfer = N;
		this._hist = {};
		this._seenA.clear();
	}
	cancelLogin() { // v2.67 §108: 進行モーダルの「中止」。採決待ちをやめて再試行 UI へ戻す（接続は維持）
		this._loginCancel();
	}
	_loginCancel() {
		if (this._wT) {
			clearTimeout(this._wT);
			this._wT = N;
		}
		if (this._login) {
			this._login.res(F);
			this._login = N;
		}
	}
	// transfer 停止: FileTransfer 契約に global stop がないため応答/進捗フックを無効化して差し出しを止める
	// （進行中の fetch 自体は transfer.cancel(h10) の呼び出し側責務。逸脱として報告）
	_haltTransfer() {
		if (!this.transfer) return;
		this.transfer.onNeedBody = () => Promise.resolve(N);
		this.transfer.onProgress = N;
		this.transfer.onFetchDone = N;
		this.transfer.onFetchFail = N;
	}
	_clearTimers() {
		if (this._wT) {
			clearTimeout(this._wT);
			this._wT = N;
		}
		if (this._monthT) {
			clearTimeout(this._monthT);
			this._monthT = N;
		}
	}
	// 月境界タイマ（通常/同期のみ、§6.7）: 翌月 UTC 0 時+余裕 → leave + on('monthExpire')
	// 翌月 UTC 0 時（+余裕）までの ms。getUTCMonth()+1 の 12 は Date.UTC が翌年 1 月に繰り上げる（年跨ぎ §69）
	static msToUtcMonth(ts = Date.now()) {
		const d = new Date(ts);
		return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) + MONTH_MARGIN_MS - ts;
	}
	// setTimeout の遅延は 2^31-1ms（約24.8日）超過でラップaround 即時発火（§68 の実バグ）。
	// 遠い間は {fire:false, ms:日次再計測}、以内で {fire:true, ms:実遅延}（§69 で検証可能化）
	static monthPlan(nx) {
		const TMAX = 2147483647;
		return nx > TMAX - 60000 ? { fire: false, ms: 86400000 } : { fire: true, ms: Math.max(1000, nx) };
	}
	_armMonth() {
		if (this._monthT) clearTimeout(this._monthT);
		this._monthT = N;
		if (this._st.mode === 'server') return; // サーバーモードは月境界免除（§6.7）
		const step = () => {
			const nx = RoomSession.msToUtcMonth();
			this._monthNext = nx;
			const pl = RoomSession.monthPlan(nx);
			if (!pl.fire) this._monthT = setTimeout(step, pl.ms); // 日次再計測（時計変更にも追随）
			else this._monthT = setTimeout(() => {
				this._monthT = N;
				this._monthNext = 0;
				this._emit('monthExpire', N);
				this.leave('monthExpire'); // 全タブへ波及（BC off）+ roomLogin null 化（§6.7/§9.12）
			}, pl.ms);
		};
		step();
	}
	_delegateLogin(a) {
		return new Promise(res => {
			const id = AuthChallenge.newAnonce();
			const tm = setTimeout(() => {
				this._lgPend.delete(id);
				res(F);
			}, LG_REPLY_MS);
			this._lgPend.set(id, { res, timer: tm });
			this._bcPost({ t: 'lg', id, a });
		});
	}
	// ---- 受信フレーム処理（オーナーのみ。認証前に受理可は W/O/C、§6.1/§8.2）----
	_onFrame(p, from) {
		this._observePeer(from); // v2.71 §112: 転送フレームも生存証拠にする（既知成员のみ）
		switch (p.ir) {
			case 'W':
				this._voteW(p, from).catch(e => ef(e, 'room_session.vote'));
				break;
			case 'O':
				this._onVoteO(p, from);
				break;
			case 'C':
				this._onC(p);
				break;
			case 'J':
				if (p.hb && !p.to) { // v2.71 §112: 周期の生存通知。一覧更新だけ（折返し・鍵通知はしない）
					if (this._st.authed) this._touchParticipant(p.uid, N, p.md);
					break;
				}
				if (p.to) { // 新参加者への折返し（追加仕様: 参加時刻 UnixTime + 名乗り me{uid,t,md}）。自宛のみ処理・onFrame 非伝播
					if (this._st.authed && p.to === this.uid) {
						const i = this._st.participants.findIndex(x => x.uid === this.uid);
						if (i >= 0 && Number.isFinite(p.at) && (this._st.participants[i].t == null || p.at < this._st.participants[i].t)) {
							this._st.participants[i].t = p.at; // 自身の参加時刻は他メンバー最早観測値で確定
							this._emit('participants', this._st.participants);
							this._snap();
						}
						if (p.me && p.me.uid && p.me.uid !== this.uid) this._touchParticipant(p.me.uid, p.me.t, p.me.md);
					}
					break;
				}
				if (this._login && !this._st.authed && p.uid !== this.uid) this._login.need.add(p.uid); // 採決中の roster 補充（§6.2）
				if (this._st.authed) {
					const isNew = p.uid && !this._st.participants.some(x => x.uid === p.uid);
					this._touchParticipant(p.uid, N, p.md);
					this._histTouch(p.uid, T);
					if (isNew && p.uid !== this.uid && this.isCr()) this._sendC(); // v2.63 §104: 鍵なしの同名ログインは C を再配信しない // 追加仕様: 新規参加者へ部屋設定(mx/srvOn 等)を再配信
					if (p.uid !== this.uid) { // 名乗り折返し（無条件）。再参加者は自 roster に残りするため isNew では拾えない（退避復帰 v1.3）。折返しは to 宛のみ処理でループなし
						const rec = this._st.participants.find(x => x.uid === p.uid),
							me = this._st.participants.find(x => x.uid === this.uid);
						this.sendFrame(Protocol.mk('J', { to: p.uid, uid: p.uid, at: (rec && rec.t) || Date.now(), me: { uid: this.uid, t: (me && me.t) || Date.now(), md: this.mode } }));
					}
					if (this.onFrame) try {
						this.onFrame(p, from, this.rid); // 参加者増で自索引再周知（§9.4）
					} catch (e) {
						ef(e, 'room_session.onFrame.J');
					}
				}
				break;
			case 'B':
				if (this._st.authed) {
					this._dropParticipant(p.uid);
					this._histTouch(p.uid, F);
					if (this.onFrame) try {
						this.onFrame(p, from, this.rid);
					} catch (e) {
						ef(e, 'room_session.onFrame.B');
					}
				}
				break;
			case 'M':
			case 'S':
			case 'T':
			case 'X':
			case 'p': // v2.38 §66: サムネ取得（q/h）→ room_app ルータ
			case 'y': // v2.27 §54: タグ同期（q/a）→ room_app ルータへ
			case 'g': // v2.19 §46: タグ登録表（q/reg）→ room_app ルータへ（ir は 1 文字規約）
				if (!this._st.authed) return; // データ系は認証後有効（§6.1）
				if (p.ir === 'M') this._touchParticipant(p.uid);
				if (this.onFrame) try {
					this.onFrame(p, from, this.rid);
				} catch (e) {
					ef(e, 'room_session.onFrame.' + p.ir);
				}
				break;
			default:
				break; // Q/H/A/G は feed 側で処理済み
		}
	}
	// ---- 採決側（既存メンバー、§6.2 検証 1〜3）----
	async _voteW(p, from) {
		if (!this._st.authed || !p.uid || !p.anonce || p.uid === this.uid) return; // 既存（認証済み）メンバーが採決
		// 参加側が J を見逃していると採決 roster が作れないため、採決応答時に自己 J を再告知する（§6.2）
		const cfg = (this.settings && this.settings.cfg) || {};
		this._wsSend(Protocol.mk('J', { uid: this.uid, gen: this.jGen, grid: [cfg.GRID_COLS || 4, cfg.GRID_ROWS || 8], md: this.mode }));
		if (this.seenAnonce(p.anonce)) return; // 処理済み anonce は再採決しない（§6.2/§6.5）
		const ok = await this._checkW(p);
		this._wsSend(Protocol.mk('O', { to: p.uid, anonce: p.anonce, ok }));
	}
	async _checkW(p) {
		const m = p.mode;
		// v2.9 §35: 投票側のみに残る監査ログ（対外送信なし。salt/オリジン/パスワードの切り分け用）。
		// 参照: window.__IRAPP.activeCtx().session._voteLog
		const deny = gate => {
			this._voteLog = this._voteLog || [];
			this._voteLog.push({ t: Date.now(), uid: p.uid, anonce: p.anonce, gate, mine: location.origin, mode: m, salt: p.salt });
			if (this._voteLog.length > 20) this._voteLog.shift();
			try {
				console.info('[imgroom vote] deny uid=' + p.uid + ' gate=' + gate + ' myOrigin=' + location.origin + ' xorig=' + (this.room.xorig === T || this.room.xorig === true) + ' oa=' + JSON.stringify(this.room.oa || []));
			} catch (e) {}
			return F;
		};
		if (!MODES.includes(m)) return deny('mode');
		// 1. salt 妥当性（§6.2/§6.7）: 通常/同期=現在 UTC 月。server=YYYYMMDD かつ参加当日以前かつ srvOn
		if (m === 'server') {
			if (this.room.srvOn !== T && this.room.srvOn !== true) return deny('salt.srvOn'); // mode=server & srvOn=false は即不 OK（§6.8）
			if (!/^\d{8}$/.test(p.salt || '') || +p.salt > +AuthChallenge.saltServer()) return deny('salt.fmt');
		} else if (p.salt !== AuthChallenge.saltNormal()) return deny('salt.month');
		// 2. オリジン整合（§6.2/§6.6）: oa 内の同一オリジン o について ho==H(o) かつ hor==H(reverse(o))
		const oas = this._effOa();
		let matched = F;
		for (const o of oas) {
			const hh = await this._origH(o);
			if (hh.ho === p.ho && hh.hor === p.hor) {
				matched = T;
				break;
			}
		}
		if (!matched) return deny('origin');
		// 3. パスワード整合: 自分の OPFS 保管 seedSaltedHash で at 再計算照合（§6.2）
		if (!this._pw) return deny('nopw');
		const at = await AuthChallenge.at({ ho: p.ho, seed: this._pw, hor: p.hor, uid: p.uid, salt: p.salt, anonce: p.anonce }, this._rounds());
		return at === p.at ? T : deny('pw');
	}
	// 許可オリジン実効値（§6.6）: xorig=true なら oa（b64url 化されたオリジン列）、false なら自己オリジン 1 個に強制上書き
	_effOa() {
		if (this.room.xorig === T || this.room.xorig === true) {
			return (this.room.oa || []).map(b => {
				try {
					return Y.u2s(Y.U2a(b));
				} catch {
					return N;
				}
			}).filter(x => x);
		}
		return [location.origin];
	}
	async _origH(origin) {
		let e = this._origCache.get(origin);
		if (!e) {
			e = await AuthChallenge.originHashes(origin, this._rounds());
			this._origCache.set(origin, e);
		}
		return e;
	}
	// C 自前送出（作成者。J 新規検知時の再配信。cg は現値のまま=受信側の採用条件を満たせば十分）
	async _sendC() {
		const o = {
			rid: this.rid, uid: this.uid, cr: this.room.cr, cg: this.room.cg || 0,
			pw: this._pw, pwSalt: this._pwSalt,
			srvOn: this.room.srvOn === T || this.room.srvOn === true,
			xorig: this.room.xorig === T || this.room.xorig === true,
			oa: this.room.oa || [], mx: +this.room.mx || 0,
		};
		const at = await this.crAttest(o.cr, o.cg); // v2.62 §103: cr を新しく宣言する C には seed 証明を同封
		if (at) Object.assign(o, at);
		this.sendFrame(Protocol.mk('C', o));
	}
	// ---- v2.62 §103: cr 宣言の seed 知識証明（C に同封。§50 の del と並ぶ「cr を変える根拠」）----
	// 現 seed（_pw か room.json の pw）を知る者だけが計算できる、AuthChallenge.at と同一構成の値。
	// anonce は 'cr:<rid>:<cr>:<cg>'（cg が違えば証明も変わり使い回せない）。検証側は自らが受理済みの seed で
	// 再計算して一致を見る＝部屋名だけでは作れない（§96 の安全条件と同じ根拠）。
	async crAttest(cr, cg) {
		const seed = this._pw || (this.room && this.room.pw);
		if (!seed || !cr || !(cg > 0)) return N;
		if (this._sentCr === cr && this._sentCg === cg) return this._sentAt || N; // 同一宣言（cr/cg）は計算済みの証明を再利用して必ず同封する
		try {
			const { ho, hor } = await this._origH(location.origin),
				an = 'cr:' + this.rid + ':' + cr + ':' + cg,
				salt = this._pwSalt || (this.room && this.room.pwSalt) || AuthChallenge.saltNormal(),
				crat = await AuthChallenge.at({ ho, seed, hor, uid: cr, salt, anonce: an }, this._rounds());
			this._sentCr = cr;
			this._sentCg = cg;
			this._sentAt = { ho, hor, anonce: an, cratSalt: salt, crat };
			return this._sentAt;
		} catch (e) {
			ef(e, 'room_session.crAttest.' + this.rid);
			return N;
		}
	}
	async _verifyCrat(p) {
		const seed = this._pw || (this.room && this.room.pw);
		if (!seed || !p.crat || !p.ho || !p.hor || !p.anonce) return F;
		if (p.anonce !== 'cr:' + this.rid + ':' + (p.cr || '') + ':' + p.cg) return F; // cg 由来でなければ不可
		try {
			const salt = p.cratSalt || (this.room && this.room.pwSalt) || this._pwSalt || AuthChallenge.saltNormal(),
				want = await AuthChallenge.at({ ho: p.ho, seed, hor: p.hor, uid: p.cr, salt, anonce: p.anonce }, this._rounds());
			return !!want && want === p.crat;
		} catch (e) {
			ef(e, 'room_session.verifyCrat.' + this.rid);
			return F;
		}
	}
	// ---- C: 部屋設定通知（§8.3 整合 / §6.6 xorig / §6.8 srvOn / §6.9 再作成競合）----
	// v2.23 §50: 移譲証明検証 — クレーム公開鍵で 'dlg:rid:新uid' 署名を確認（鍵を持つ者しか移譲を宣言できない）
	async _verifyDel(p) {
		try {
			const pk = Y.U2u(this.claimPk),
				pub = await crypto.subtle.importKey('spki', pk.buffer, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
			return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, Y.U2u(p.del).buffer, Y.s2u('dlg:' + this.rid + ':' + p.cr).buffer);
		} catch (e) {
			ef(e, 'room_session.verifyDel');
			return false;
		}
	}
	async _onC(p, self = F, force = F) { // v2.23 §50: 移譲 del 検証のため async 化（最初の await まで同期実行は従来どおり）
		if (p.rid && p.rid !== this.rid) return;
		// v2.63 §104: room レコードは RoomApp の ctx.room と同一オブジェクトなので、配信側が cg を先に進めても
		// 自セッションへの反映（adoptConfig: §98）では cg 古いを理由に棄却しない（受信側の cg 判定は従来どおり）
		if (!force && !(p.cg > (this.room.cg || 0))) return; // cg 古いは無視（§8.3）
		if (!!p.xorig !== !!this.room.xorig) {
			this.lastWarn = { type: 'xorig', cg: p.cg }; // 自己記録と異なる xorig の C は無視+警告（§6.6/§8.3）
			return;
		}
		// cr 未学習（新規参加者の初 C）ならそのまま採用。cr 既知で不一致のみ §6.9 競合扱い
		if (!this.room.cr && p.cr) {
			this.room.cr = p.cr; // cr 未学習（新規参加者の初 C）ならそのまま採用
			this._emit('crLearn', { cr: p.cr }); // v2.63 §104: 作成者名を知った時点で表記と鍵自認を描き直す（'cr' と違い移譲 Toast は出さない）
		}
		const sameCr = (p.cr || '') === (this.room.cr || '');
		if (!sameCr && p.del && this.claimPk && await this._verifyDel(p)) { // v2.23 §50: 旧作成者鍵で署名された移譲 C は競合でなく採用
			this.room.cr = p.cr;
			this._emit('cr', { cr: p.cr });
		} else if (!sameCr) {
			this._cDiff = T;
			// v2.62 §103: cr を変える宣言は seed 知識証明（crat）がなければ採用候補にしない。§102 の自動採用も
			// 発動しないので、部屋名だけで作り直した第三者の C はこちらの room.json の cr を書き換えられない。
			const proven = self || await this._verifyCrat(p); // 自己配信の反映（adoptConfig）は証明不要
			if (proven) this._cPend = { cr: p.cr, cg: +p.cg || 0 }; // v2.61 §102: pw 証明ログイン時に採用する再作成後設定（在室中も記録）
			this._emit('crChange', { from: this.room.cr, to: p.cr, cg: +p.cg || 0, proven }); // §103: 交代の可視化（C 側で表示）
			if (!this._st.authed) {
				// 未ログイン側: 設定は採用しない（後発側は再登録要）。login 失敗時に _cDiff で conflict 判定
				// （v2.61 §102 でも pw 証明ログイン時に cr/cg を採用するだけで、pw/srvOn 等は採用しない）
				return;
			} else if (this._pwLogin && proven) {
				// v2.61 §102: 平文パスワードで認証したセッションには新作成者の設定を受け入れる。旧 cr を残すと
				// 新作成者が C を再周知するたびに §6.9 で強制ログアウトされ、パスワードを入力し直しても滞在できない
				// （cg が常に新作成者側で進むためキックが無限に続く）。cr/cg を差し替えた後は通常の §8.3 採用経路へ。
				this.room.cr = p.cr;
				if ((+p.cg || 0) > (this.room.cg || 0)) this.room.cg = +p.cg || this.room.cg;
				this.room.conflict = F;
				this._saveRoom(this._pw, this._pwSalt).catch(e => ef(e, 'room_session.pwLoginAdopt.' + this.rid));
			} else if (this._login && this._login.pwGiven && proven) {
				// v2.62 §103: 平文パスワードを提示したログインの送信中に競合 C を受けた場合。ここで退場させると
				// ログイン自体が中断され、§102 の pw 証明による収束が成立しない（再作成直後の再ログインが常に
				// 失敗していた）。競合記録を残して採用は _authOk（pw 証明が確定した時点。§102）に委ねる。
				this._markConflict();
			} else {
				// §6.9 参加中の再作成検知（保管 seed のみの自動再参加など、pw 証明なし）: 強制ログアウト+conflict 保存
				this._markConflict();
				this._emit('conflict', { type: 'recreated', by: p.cr, cg: p.cg });
				this.leave('conflict');
				return;
			}
		}
		if (p.pw && p.pw !== this._pw) {
			// §8.3 再発行の伝搬: seedSaltedHash 更新。C に salt 欄がないため現在 UTC 月の salt で有効化（逸脱報告）
			this._pw = p.pw;
			this._pwSalt = AuthChallenge.saltNormal();
		}
		this.room.cg = p.cg;
		if (p.claim) this.room.claim = p.claim; // v2.30 §57: 作成者公式 claim の周知（self 判定の基準）
		this.room.oa = p.oa || this.room.oa || [];
		this.room.srvOn = p.srvOn === T || p.srvOn === true;
		if (+p.mx > 0) this.room.mx = +p.mx; // 追加仕様: 部屋毎アップロード上限（作成者 C で配信）
		if (this.room.xorig === T || this.room.xorig === true) this.room.oa = this.room.oa.map(String);
		else this.room.oa = []; // xorig=false の oa は強制的に自オリジン扱い（§6.6。永続値は無視）
		if (this._login && this._login.mode === 'server' && !this.room.srvOn) this._failLogin('msg.auth.srvDisabled');
		if (this._st.authed && this._st.mode === 'server' && !this.room.srvOn) {
			// §6.8 サーバーモード参加中に srvOn=false → ただちに強制ログアウト（以後 srvOn true まで自動再参加しない）
			this._emit('srvOff', N);
			this.leave('srvOff');
			return;
		}
		this._saveRoom(this._pw, this._pwSalt).catch(e => ef(e, 'room_session.saveRoom')); // room.json 反映（§8.3）
		if (!self) this._emit('roomUpdate', this.room); // 追加仕様: room_app 側 ctx.room（mx/srvOn 表示）へ同期。v2.57 §98: 配信元（self）では app 側が既に持つため再 emit しない（pushC との往復防止）
		this._snap();
	}
	// v2.57 §98: room_app.pushC が配信した設定値を、同じセッションへも反映する（受信側と同じ _onC を通すので
	// 採用条件=cg 単調・xorig 一致・§50 移譲検証も共有する）。これが無いと配信値とセッション側の値が分裂し、
	// ① 発行した新しい pw を作成者自身が採決で gate=pw と拒否する、② J 検知時の _sendC が古い seed を再周知して
	// 採用済みのメンバーを戻す、③ §6.8 の srvOn 判定が自分の変更を知らない、となる（§98 実測）
	adoptConfig(o) {
		return this._onC(o, T, T); // v2.63 §104: 自己反映は force（cg が進んでいても採用する）
	}
	// ---- 参加者表（J/B で更新・30h TTL なし=サーバ E/L 側で追跡、§9.12/§11.1 不在の表）----
	_touchParticipant(uid, at = N, md = N) {
		if (!uid) return;
		const now = Date.now(),
			i = this._st.participants.findIndex(x => x.uid === uid);
		let ch = false;
		if (i < 0) this._st.participants.push({ uid, t: at || now, md: md || N, ls: now }), ch = T;
		else {
			const e = this._st.participants[i];
			if (md && e.md !== md) e.md = md, ch = T; // 参加時刻 t は変えない
			e.ls = now; // v2.71 §112: 最終観測時刻（TTL 用）。再 touch だけでは発火しない
		}
		if (!ch) return; // v2.71 §112: M ページ毎の 'participants' 連発で重い再計算が走っていた
		this._emit('participants', this._st.participants);
		this._snap();
	}
	// v2.71 §112: 退出告知 B 以外に一覧からの除去経路が無かった（タブクローズ／スリープ／
	// send 失敗で幽霊が永久に残り、幽霊を保持者扱いにした取得が詰まる）。そこで
	// (a) 既知成员のフレーム到着で最終観測を更新、(b) 自端末は周期に J(hb) で生存を告げる、
	// (c) 観測の途切れた成员は TTL で除く、(d) ページ離脱時に B を送る。
	_observePeer(uid) {
		if (!uid || !this._st.authed) return;
		const i = this._st.participants.findIndex(x => x.uid === uid);
		if (i < 0) return; // 未参加の相手を一覧に入れない（W/O 系は touch 側で扱う）
		this._st.participants[i].ls = Date.now();
	}
	_armPeerTimers() {
		this._clearPeerTimers();
		const cfg = (this.settings && this.settings.cfg) || {},
			hb = Number(cfg.PEER_HB_MS ?? 20000);
		if (hb > 0) this._hbT = setInterval(() => this._peerHb(), hb + Math.floor(Math.random() * 4000)); // 同時送出をずらす
		this._ttlT = setInterval(() => this._peerSweep(), 10000);
	}
	_clearPeerTimers() {
		for (const k of ['_hbT', '_ttlT']) if (this[k]) clearInterval(this[k]);
		this._hbT = this._ttlT = 0;
	}
	_peerHb() {
		if (this._dead || this.dead || !this._st.authed || !this._owner) return;
		const cfg = (this.settings && this.settings.cfg) || {};
		this._wsSend(Protocol.mk('J', {
			uid: this.uid,
			gen: this.jGen,
			hb: 1,
			grid: [cfg.GRID_COLS || 4, cfg.GRID_ROWS || 8],
			md: this.mode,
		}));
		this._touchParticipant(this.uid, Date.now(), this.mode); // 自端末の観測も維持する
	}
	_peerSweep() {
		if (this._dead || this.dead || !this._st.authed) return;
		const cfg = (this.settings && this.settings.cfg) || {},
			ttl = Number(cfg.PEER_TTL_MS ?? 150000);
		if (ttl <= 0) return;
		const now = Date.now();
		for (const x of [...this._st.participants]) {
			if (x.uid === this.uid) continue; // 自端末はサーバの中継（close→B）で消えるので此处では切らない
			if (now - (x.ls || x.t || now) > ttl) this._dropParticipant(x.uid);
		}
	}
	// タブクローズ・ページ移動時の退出通知（送信だけ。接続自体は切らない）
	leaveNotice() {
		if (this._owner && this._st.authed && this.ws) this._wsSend(Protocol.mk('B', { uid: this.uid }));
	}
	_dropParticipant(uid) {
		const before = this._st.participants.length;
		this._st.participants = this._st.participants.filter(x => x.uid !== uid);
		if (this._st.participants.length !== before) {
			this._emit('participants', this._st.participants);
			this._snap();
		}
	}
	// ---- room.json / history.json / roomLogin（room.json・history.json 读写はオーナータブのみ、§10/§9.12）----
	_rounds() {
		return (this.settings && this.settings.cfg && this.settings.cfg.HASH_ROUNDS) || 10;
	}
	_seedOf(password, salt) {
		if (!password || !this.room.nm) return Promise.reject(new Error('room_session: nm/password required'));
		// §4/§7.3: ridB64U は部屋名 b64url（= room.nm。QR に載る値）
		return AuthChallenge.seed(password, this.room.nm, salt, this._rounds()); // v2.11 §38: origin 無し
	}
	async _loadRoom() {
		if (!this._owner) return;
		try {
			const ab = await OPFS.r(STORAGE.roomFile(this.rid));
			if (ab && ab.byteLength) {
				const o = JSON.parse(Y.u2s(ab));
				if (o && typeof o === 'object') {
					// v2.63 §104: ctx.room と共有している参照を保つため in-place で上書きする（差し替え禁止）
					const rd = { nm: '', pw: '', pwSalt: '', srvOn: F, cr: '', cg: 0, xorig: F, oa: [], mx: 0 };
					for (const k in rd) if (this.room[k] === undefined) this.room[k] = rd[k];
					Object.assign(this.room, o);
					this._pw = this.room.pw || this._pw;
					this._pwSalt = this.room.pwSalt || this._pwSalt;
				}
			}
			await this._readHist();
		} catch (e) {
			ef(e, 'room_session.room.' + this.rid); // 不存在は空ファイル → 設定なし（未作成部屋）
		}
	}
	// v2.11 §38: room.json に seed 方式版印 seedV:2 を刻む（更新前クライアント由来の旧 seed との混同検知用）
	async _saveRoom(pw, pwSalt) {
		if (!this._owner) return;
		this.room.pw = pw || '';
		this.room.pwSalt = pwSalt || '';
		const o = { rid: this.rid, nm: this.room.nm, pw: this.room.pw, pwSalt: this.room.pwSalt, srvOn: !!this.room.srvOn, cr: this.room.cr, cg: this.room.cg || 0, xorig: !!this.room.xorig, oa: this.room.oa || [], mx: +this.room.mx || 0, seedV: 2 };
		if (this.room.conflict) o.conflict = T; // §6.9 競合時 conflict: true 追記
		await OPFS.w(STORAGE.roomFile(this.rid), Y.s2u(JSON.stringify(o)).buffer);
	}
	_markConflict() {
		this.room.conflict = T; // 以後の自動再参加禁止（§6.9。再登録は QR 再読込/パスワード再入力、rejoin が拒否）
		this._saveRoom(this._pw, this._pwSalt).catch(e => ef(e, 'room_session.conflict.' + this.rid));
	}
	// history.json: {uid: {t: 最終観測 ms, n: 参加回数}}（§9.12/§5.7。J/B/認証成功で更新）
	_histTouch(uid, joinInc) {
		if (!this._owner || !uid) return;
		if (!this._hist) this._hist = {};
		const e = this._hist[uid] || (this._hist[uid] = { t: 0, n: 0 });
		e.t = Date.now();
		if (joinInc) e.n++;
		if (this._histT) clearTimeout(this._histT);
		this._histT = setTimeout(() => {
			this._histT = N;
			OPFS.w(STORAGE.history(this.rid), Y.s2u(JSON.stringify(this._hist || {})).buffer).catch(e2 => ef(e2, 'room_session.hist'));
		}, 1000);
	}
	async _readHist() {
		if (!this._owner || this._hist) return this._hist;
		try {
			const ab = await OPFS.r(STORAGE.history(this.rid));
			if (ab && ab.byteLength) this._hist = JSON.parse(Y.u2s(ab)) || {};
		} catch {
			this._hist = {};
		}
		return this._hist;
	}
	// state.roomLogin.<rid>（§11 状態表。§9.12 のセッション単一化キード）
	async _roomLogin() {
		try {
			return (this.settings && this.settings.state && this.settings.state.roomLogin && this.settings.state.roomLogin[this.rid]) || N;
		} catch {
			return N;
		}
	}
	async _setRoomLogin(v) {
		if (!this.settings) return;
		this.settings.setState('roomLogin.' + this.rid, v);
		await this.settings.flush();
	}
}
