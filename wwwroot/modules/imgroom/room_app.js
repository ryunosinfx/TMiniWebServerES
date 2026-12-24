/** @module modules/imgroom/room_app.js @version 0.1.0 @see docs/img_room_spec.md */
// RoomApp — ImageRoom エントリーポイント UI（仕様 §5, §11, §12）。
// 組み立て: ヘッダー(§5.2)/タブ/ホーム(§5.1)/作成(§5.3)/ログイン/共有(§9.1)/カレンダー/ゴミ箱(§5.6)/サーバーパネル(§5.7)/ビューア(§5.4)。
// M/S/T/X のルーティングは room_session に集約済み。room_app は session.onFrame + session.hooks で受ける
// （hooks = {onManifest,onM,onS,onT,onX,onJ,onB} — 契約外追加・lead 結合時に合わせる）。
import { OPFS } from '../../OPFS.js';
import { Y, ef } from '../../Y.js';
import { Vw } from '../../Vw.js';
import { AppSettings } from '../app_settings.js';
import { I18N } from '../i18n.js';
import { AuthChallenge } from '../auth_challenge.js';
import { HashStore } from '../hash_store.js';
import { FileTransfer } from '../p2p_file.js';
import { ImgProc, SliceCache } from '../img_proc.js';
import { QRTool } from '../qr_tool.js';
import { QRScan } from '../qr_scan.js';
import { Toggle, Badge, Toast, useLabel } from '../widgets.js';
import { CFG, STORAGE, ridOf, qrPack, qrUnpack, IR, QR_PREFIX, WS_PREFIX, getWsBase, setWsBase, wsLanOk, wsNorm, claimMake, claimParse } from './ir_const.js';
import { Protocol } from './ir_protocol.js';
import { RoomSession } from './room_session.js';
import { Hibernate } from './hibernate.js';
import { Collection } from './collection.js';
import { SheetRoom } from './sheet_room.js';
import { SyncMode } from './sync_mode.js';
import { OffloadMode } from './offload_mode.js';
import { BulkDL } from './bulk_dl.js';
import { RoomCalendar } from './room_calendar.js';
import { TagIndex } from './tag_index.js';
import { ThumbPull } from './thumb_pull.js';
import { TagSync } from './tag_sync.js';
import { KeepAwake } from './keep_awake.js';

const DAY = 86400000,
	t = (k, p) => I18N.t(k, p);

export class RoomApp {
	static THUMB_SCAN_MS = 15000; // v2.50 §90: 本体保持画像のサムネイル欠落点検の間隔
	static THUMB_BATCH = 3; // 同、1 回あたりの生成上限（負荷分散）
	static HELD_MODES = ['keep', 'sync', 'server']; // v2.58 §99: manifest 採用（保持者化）は保持に同意したモードのみ（§41 のモード区別。normal/offload は取得しても保持者にならない）
	static HELD_SCAN_CAP = 2000; // v2.58 §99: 部屋起動時に OPFS 実在を照合する件数上限（本体在→受信済み扱い）
	static HELD_TICK_CAP = 500; // 同、15 秒巡回での継続上限（游標で前回以降から続く）
	constructor() {
		this.rooms = new Map(); // rid -> ctx（各部屋セッション一式）
		this.tagIdx = new TagIndex(); // v2.25 §52: タグ↔ハッシュ索引（IndexedDB。参加/タグ変化で更新、消失時再構築）
		this.active = ''; // アクティブタブ rid
		this.cfg = { ...CFG }; // 既定+user_settings+URL クエリ上書き（GRID_*/CAL_VIEW のみ、§11）
		this.store = null; // HashStore 全アプリ 1 個（bodies/meta は横断共有、§7.5）
		this.opfsOk = true;
		this.view = { t: 'home' }; // 再描画用の現在画面
		this._insecure = !window.isSecureContext; // v2.37 §65: セキュアコンテキスト制約（http LAN 等）を起動時から表示
		this.forcedMsg = ''; // §12 強制ログアウト理由（ホームに 1 回表示）
		this.usageT = 0; // §9.11 デバウンスタイマ
		this.hdEls = null;
	}
	// ---- 起動（契約 boot 節: OPFS → AppSettings → I18N → 画面）----
	async boot() {
		window.__IRAPP = this; // デバッグ/テストフック（browserTest が内部状態を観測する）
		try {
			if (!(navigator.storage && navigator.storage.getDirectory)) throw new Error('no OPFS');
			await OPFS.i('imgroom');
			await OPFS.rd;
		} catch (e) {
			ef(e, 'room_app.opfs'); // §12 OPFS 不存在: 縮退運転（保存・認証永続化無効）
			this.opfsOk = false;
		}
		try {
			if (this.opfsOk) await AppSettings.init(CFG); // 既定は ir_const CFG と user_settings マージ
		} catch (e) {
			ef(e, 'room_app.settings'); // 読込不可でも既定値で継続
		}
		this.cfg = Object.assign({}, CFG, (AppSettings && AppSettings.cfg) || {});
		this.qOverride(); // URL クエリ上書き（非永続）
		this.store = new HashStore(this.cfg); // cfg 確定後に生成（HASH_ROUNDS 反映）
		await I18N.init((AppSettings.cfg && AppSettings.cfg.LANG) || 'auto');
		setWsBase(this.cfg.WSBASE || ''); // v2.4 §28: WS ベース URL（既定=このサイト）
		// v2.15 §42: リンクによる WebSocket 接続設定（#部屋名:b64url(ws)）。別ドメインの既存設定があれば確認して上書き
		const hw = RoomApp.hashWs();
		if (hw && this.cfg.WS_LAN_ONLY && !wsLanOk(hw)) { // §71: LAN 外 ws リンクは適用しない
			this._lanWarn = t('msg.ws.notlan'); // シェル生成後 Toast（mkShell 次行で表示）
		} else if (hw) {
			const cur = wsNorm((this.cfg && this.cfg.WSBASE) || '');
			if (!cur || cur === hw || confirm(t('msg.ws.confirm', { from: cur, to: hw }))) {
				setWsBase(hw);
				this.cfg.WSBASE = hw;
				if (this.opfsOk) AppSettings.set('WSBASE', hw).catch(e => ef(e, 'room_app.wsbaseAnchor'));
			}
		}
		I18N.onChange = () => this.redraw(); // §11 言語変更で全 UI 即時再描画
		this.setCssVars();
		this.mkShell();
		// v2.64 §105: 自動スリープ（ロック）抑止。ロゴ下に帯状の動画を置き、再生中の動画で使用中を示す。
		// 動画だけ KA_ON で自動開始（ミュート autoplay は操作不要）。KA_ON は既定 false のオプションで、ホワイトノイズは
		// セッションごとに帯内のタップでのみ開始する（自動開始しない。周囲の動物に聞こえるため）。
		this.ka = new KeepAwake({ t, cfg: this.cfg, onState: () => this.lblHdr() });
		this.ka.mount(this.kaBand);
		if (this.cfg.KA_ON === true) this.ka.enable().catch(e => ef(e, 'room_app.ka.auto')); // §106: 明示的に有効化した端末だけ
		if (this._lanWarn) {
			Toast(this._lanWarn);
			this._lanWarn = null;
		}
		this.sweepOnce(); // §9.8 起動時スイープ（lastSweep 判定）
		Vw.ael(window, 'beforeunload', () => AppSettings.flush()); // §11 書き戻し flush
		// v2.71 §112: タブクローズ／ページ移動で退出告知（B）を送る。送らないと他クライアントの
		// 参加者表に幽霊が残り（除去は B 受信のみだった）、幽霊を保持者扱いにした取得が詰まる。
		// スマホのタブ swipe では beforeunload が走らないため pagehide を使う（接続は切らない。
		// リロード復帰時も通常の再参加で再 touch される）。
		Vw.ael(window, 'pagehide', () => {
			try {
				for (const ctx of this.rooms.values()) if (ctx && !ctx.dead && ctx.session) ctx.session.leaveNotice();
			} catch (e) { /* 離脱時の送信失敗は無視（サーバの close 中継が救う） */ }
		});
		// 一時退避（追加仕様 v1.3 §15.8）: リロード後は localStorage の退避条目（5 分以内）から自動復帰
		this.hib = new Hibernate({ safe: () => this.hibernateSafe(), state: () => this.hibernateState() }, this.cfg); // v2.52 §92: app 全体でなく capability 注入
		const hr = await this.hib.restore();
		if (!(hr && hr.rid && (await this.tryResume(hr)))) {
			const h = RoomApp.hashName(); // v1.3.1: 不正 % での boot 停止防止
			if (h) await this.homeLogin(h); // §5.1 hash=部屋名 b64url → ログイン画面
			else await this.home();
			this.autoJoin(); // §5.7 サーバーモードは起動時に自動再参加
		}
		this.hib.arm(); // 12h 経過で安全点を見て退避→リロード（全タブ各自）
		if (!this.opfsOk) Toast(t('msg.opfs.unavail'));
	}
	// ハッシュの部屋名（b64url）。不正 % シーケンスでも落ちない（v1.3.1）
	static hashName() {
		try {
			return decodeURIComponent((location.hash || '').replace(/^#/, '')).split(':')[0]; // v2.15 §42: #部屋名:b64url(ws) の部屋名部のみ
		} catch (e) {
			return '';
		}
	}
	// v2.15 §42: アンカーの WebSocket ベース（#部屋名:b64url(ws)）。wsNorm で正規化、不正は ''
	static hashWs() {
		try {
			const a = (location.hash || '').replace(/^#/, '').split(':'); // v2.20 §47: #<nm>:<ws>:<claim>（ws は 2 節目のみ）
			if (a.length < 2) return '';
			return wsNorm(Y.u2s(Y.U2u(decodeURIComponent(a[1])))); // U2u: b64url→u8（u2s は u8 必須）
		} catch (e) {
			return '';
		}
	}
	// v2.20 §47: アンカーの作成者クレーム（3 節目）。不正は null
	static hashClaim() {
		try {
			const a = (location.hash || '').replace(/^#/, '').split(':');
			return a.length >= 3 ? claimParse(decodeURIComponent(a[2])) && decodeURIComponent(a[2]) : null;
		} catch (e) {
			return null;
		}
	}
	// ---- v2.20 §47: 部屋作成者の鍵とクレーム（ECDSA P-256/SHA-256。この実装環境は WebCrypto RSA generateKey 非対応で ECDSA のみ可）----
	// 署名対象= JSON.stringify({nm:部屋名平文, uid:参加者名, ct:作成時刻})（SHA256withECDSA ダイジェスト署名）。OPFS keys/<rid>.json に鍵組と自クレームを保管
	static crJson = (nm, uid, ct) => JSON.stringify({ nm, uid, ct }); // キー順固定（決定性）
	static CR_EC = { name: 'ECDSA', hash: { name: 'SHA-256' } };
	async _crKeys(rid, nmPlain, uid, ct) {
		const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']),
			spki = await crypto.subtle.exportKey('spki', kp.publicKey),
			priv = await crypto.subtle.exportKey('jwk', kp.privateKey),
			json = RoomApp.crJson(nmPlain, uid, ct),
			sg = Y.B2U(Y.u2B(new Uint8Array(await crypto.subtle.sign(RoomApp.CR_EC, kp.privateKey, Y.s2u(json))))), // u2B: u8→base64、B2U: url 安全化（Y.js の B2U は文字列入力）
			claim = claimMake({ ct, cr: Y.B2U(Y.u2B(Y.s2u(uid))), pk: Y.B2U(Y.u2B(new Uint8Array(spki))), sg });
		await OPFS.w('keys/' + rid + '.json', Y.s2u(JSON.stringify({ ver: 1, json, ct, uid, claim, privJwk: priv })).buffer);
		return claim;
	}
	async _crKeysLoad(rid) {
		try {
			const p = 'keys/' + rid + '.json';
			if (!(await OPFS.isEf(p))) return null;
			return JSON.parse(Y.u2s(await OPFS.r(p)));
		} catch (e) {
			return null;
		}
	}
	// 署名再作成一致: 鍵所持者は署名を再作成し、元クレーム sg と新規署名の両方が公開鍵検証で一致 → 所持を証明＝部屋作成者認定
	// （ECDSA は署名が非決定的なので**検証一致**で判定する。Byte 同一比較はしない）
	async _crSelfCheck(ctx, roomClaim) { // v2.30 §57: 厳格化 — 自機鍵の claim が部屋公式 claim と同一源、
		// OPFS 秘密鍵で再計算した署名が claim.sg と完全一致、かつログイン uid が鍵の作成者 uid 本人のときのみ true
		const o = await this._crKeysLoad(ctx.rid);
		if (!o || !o.privJwk || !o.json) return false;
		if (o.uid !== ctx.uid) return false;
		const kc = claimParse(o.claim);
		const rc = claimParse(roomClaim || o.claim || '');
		if (!kc || !rc || rc.pk !== kc.pk || rc.sg !== kc.sg || rc.ct !== kc.ct) return false;
		try {
			const c = kc;
			const priv = await crypto.subtle.importKey('jwk', o.privJwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']), // v2.23 §50: extractable（公開鍵 spki 再構成で claim.pk と照合するため）
				pub = await crypto.subtle.importKey('spki', Y.U2u(c.pk), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']),
				data = Y.s2u(o.json),
				orig = await crypto.subtle.verify(RoomApp.CR_EC, pub, Y.U2u(c.sg), data),
				fresh = await crypto.subtle.sign(RoomApp.CR_EC, priv, data),
				re = await crypto.subtle.verify(RoomApp.CR_EC, pub, fresh, data); // 再計算署名が claim 公開鍵で検証可 = OPFS 秘密鍵が claim と対（ECDSA は非決定署名のためバイト一致では判定しない）
			return orig && re;
		} catch (e) {
			ef(e, 'room_app.crSelfCheck');
			return false;
		}
	}
	// クレーム文字列+部屋名平文 → 署名照合（公開鍵でダイジェスト検証）
	async _crVerify(claim, nmPlain) {
		const c = claimParse(claim);
		if (!c) return { ok: false };
		try {
			let uid;
			try {
				uid = Y.u2s(Y.U2u(c.cr));
			} catch (e) {
				return { ok: false };
			}
			const pub = await crypto.subtle.importKey('spki', Y.U2u(c.pk), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']),
				json = RoomApp.crJson(nmPlain, uid, c.ct),
				ok = await crypto.subtle.verify(RoomApp.CR_EC, pub, Y.U2u(c.sg), Y.s2u(json));
			return { ok: !!ok, cr: uid, ct: c.ct };
		} catch (e) {
			return { ok: false };
		}
	}
	_claimFor(ctx) {
		return (ctx && ctx._crInfo && ctx._crInfo.claim) || '';
	}
	// 参加/作成/autoJoin 共通: クレームの解決→検証→自機署名一致→room.cr 補完→表示
	// v2.23 §50: 作成者専用 秘密鍵 DL（鍵 JSON をファイル出力）
	async _keyDl(ctx) {
		const o = await this._crKeysLoad(ctx.rid);
		if (!o || !o.privJwk) {
			Toast(t('msg.key.none'));
			return;
		}
		const txt = JSON.stringify({ v: 1, rid: ctx.rid, ct: o.ct, uid: o.uid, claim: o.claim, json: o.json, privJwk: o.privJwk }), // v2.23 §50: json（署名対象の元 JSON）を同梱。なしでは受取側が再検証不能
			a = document.createElement('a');
		a.href = URL.createObjectURL(new Blob([txt], { type: 'application/json' }));
		a.download = 'imgroom-key-' + ctx.rid + '.json';
		document.body.appendChild(a);
		a.click();
		setTimeout(() => {
			URL.revokeObjectURL(a.href);
			a.remove();
		}, 4000);
		Toast(t('msg.key.dl'));
	}
	// v2.23 §50: 鍵ファイルの所持証明（鍵→SPKI がクレーム pk と一致 + 秘密鍵再署名が検証通過）→ 自機保存し room.cr を奪取、C に del 署名を同封
	async _adoptKey(ctx, txt) {
		let o = null;
		try {
			o = JSON.parse(txt);
		} catch (e) {
			o = null;
		}
		if (!o || !o.claim || !o.privJwk || (o.rid && o.rid !== ctx.rid)) {
			Toast(t('msg.key.bad'));
			return;
		}
		const c = claimParse(o.claim);
		if (!c || !o.json) { // v2.23 §50: 署名対象 json 同梱が必須（旧形式の鍵ファイルは拒否）
			Toast(t('msg.key.bad'));
			return;
		}
		try {
			const priv = await crypto.subtle.importKey('jwk', o.privJwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']), // v2.23 §50: extractable（公開鍵 spki 再構成で claim.pk と照合するため）
				// v2.23 §50: Chromium は jwk 導入の秘密鍵から spki export を弾く（InvalidAccessError）→ 公開成分 jwk で再導入して export
				pub = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: o.privJwk.x, y: o.privJwk.y }, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']),
				spki = await crypto.subtle.exportKey('spki', pub),
				data = Y.s2u(o.json),
				fresh = await crypto.subtle.sign(RoomApp.CR_EC, priv, data);
			if (Y.B2U(Y.u2B(new Uint8Array(spki))) !== c.pk || !(await crypto.subtle.verify(RoomApp.CR_EC, pub, fresh, data))) {
				Toast(t('msg.key.bad'));
				return;
			}
			await OPFS.w('keys/' + ctx.rid + '.json', Y.s2u(JSON.stringify({ ver: 1, json: o.json, ct: c.ct, uid: ctx.uid, claim: o.claim, privJwk: o.privJwk })).buffer);
			const ds = await crypto.subtle.sign(RoomApp.CR_EC, priv, Y.s2u('dlg:' + ctx.rid + ':' + ctx.uid));
			ctx._delSig = Y.B2U(Y.u2B(new Uint8Array(ds))); // 旧作成者鍵による「rid:新uid」移譲証明
		} catch (e) {
			ef(e, 'room_app.adoptKey');
			Toast(t('msg.key.bad'));
			return;
		}
		ctx.room.cr = ctx.uid;
		ctx.room.cg = Date.now();
		ctx.session.claimPk = c.pk; // v2.52 §92: claimPk は session の public フィールド
		// v2.23 §50: 移譲成立を自機状態へ即反映（paintCr 待たず _crInfo を確立。以後の QR/鍵メニューも自機有効）
		ctx._crInfo = { ok: true, self: true, cr: ctx.uid, ct: c.ct, claim: o.claim };
		await this.pushC(ctx);
		if (this.active === ctx.rid) {
			this.renderRoom(ctx.rid).catch(e => ef(e, 'room_app.adoptRender')); // v2.23 §50: 再描画失敗で移譲自体を失敗させない
			this.paintCr(ctx);
		}
		Toast(t('msg.key.adopt'));
	}
	async _creatorFlow(ctx) {
		let claim = (ctx.room && ctx.room.claim) || RoomApp.hashClaim() || this.pendingClaim || ''; // v2.30 §57: 部屋公式 claim（C 配信）最優先
		const keys = await this._crKeysLoad(ctx.rid);
		if (!claim && keys && keys.claim) claim = keys.claim; // 自機が鍵を持つ=作成者自身。QR を経由しなくてもクレーム復元可
		if (!claim) {
			try {
				const p = 'claim/' + ctx.rid + '.json'; // 受領済みクレーム（QR/URL 経由で保存）
				if (await OPFS.isEf(p)) claim = (JSON.parse(Y.u2s(await OPFS.r(p))) || {}).claim || '';
			} catch (e) { /* noop */ }
		}
		this.pendingClaim = null; // v2.23 §50: 一房间一回消費
		if (!claim) return;
		const nmPlain = RoomApp.unB64(ctx.nb) || ctx.title || '',
			v = await this._crVerify(claim, nmPlain);
		ctx._crInfo = { claim, ok: v.ok, cr: v.cr || '', ct: (claimParse(claim) || {}).ct || 0, self: false };
		if (ctx.session) ctx.session.claimPk = (claimParse(claim) || {}).pk || ''; // v2.23 §50: 移譲 C の del 検証用公開鍵
		if (v.ok && !ctx.room.cr && v.cr) ctx.room.cr = v.cr; // 作成者不明状態の救済: 署名検証できたクレームから認識
		if (v.ok && claim) ctx.room.claim = claim; // v2.30 §57: 検証済み公式 claim を部屋レコードへ（pushC で周知）
		const selfOk = !!(keys && (await this._crSelfCheck(ctx, claim))); // v2.63 §104: 鍵自認（§57 の strict self）をここで確定し、作成者特権の gate に渡す
		if (v.ok && claim && ctx.room.cr === ctx.uid && selfOk) this.pushC(ctx).catch(e => ef(e, 'room_app.claimPush')); // v2.30 §57: 作成者は公式 claim 入り C を即再配信（新規参加者へ周知）
		ctx._keyCr = selfOk; // v2.63 §104: session 側の作成者特権 gate（isCr()）へ同期。公式 claim と自機鍵が不一致なら鍵を持っていても特権を外す
		if (ctx.session) ctx.session.keyCr = selfOk;
		if (selfOk) { // v2.30 §57: 厳格一致でのみ self 認定
			ctx._crInfo.self = true;
			if (v.ok && ctx.room.cr !== ctx.uid && ctx._crInfo.cr === ctx.uid) ctx.room.cr = ctx.uid;
			else if (!v.ok && ctx._crInfo.cr === ctx.uid) ctx.room.cr = ctx.uid;
		}
		if (claim && claim !== (keys && keys.claim)) await OPFS.w('claim/' + ctx.rid + '.json', Y.s2u(JSON.stringify({ claim, ts: Date.now() })).buffer).catch(() => {}); // アンカー由来は保存（次回以降も認識）
		this.paintCr(ctx); // v2.30 §57: active 問わず（partsEl 生成済みなら即描画。未生成時は renderRoom 側 paintCr が受ける）
	}
	_paintSelf(ctx) { // v2.30 §57: strict self 再評価（非同期）→ バッジ/ヘッダ再描画
		(async () => {
			const cl = (ctx.room && ctx.room.claim) || this._claimFor(ctx);
			const k = !!(await this._crSelfCheck(ctx, cl)), // v2.63 §104: 鍵自認（uid 一致とは別管理）
				s = ctx.room.cr === ctx.uid && k;
			ctx._keyCr = k;
			if (ctx.session) ctx.session.keyCr = k;
			if (ctx._crInfo) {
				if (!ctx._crInfo.claim && cl) ctx._crInfo.claim = cl;
				ctx._crInfo.self = s;
			}
			this.paintCr(ctx);
			this.syncHdr();
		})().catch(e => ef(e, 'room_app.paintSelf'));
	}
	paintCr(ctx) {
		// v2.34 §61: 作成者表記は部屋タブの部屋名下（.ir-tabcr）へ。自認/検証の表示はなし
		// （self 判定は部屋設定ボタン表示条件として内部維持）。renderTabs 再起で反映
		if (ctx) this.renderTabs();
	}
	qOverride() { // §11: GRID_COLS/GRID_ROWS/CAL_VIEW のみ（デバッグ用・永続化しない）
		let p;
		try {
			p = new URL(location.href).searchParams;
		} catch (e) {
			return;
		}
		const gc = parseInt(p.get('GRID_COLS'), 10),
			gr = parseInt(p.get('GRID_ROWS'), 10);
		if (gc > 0 && gc <= 16 && gr > 0 && gr <= 16) {
			this.cfg.GRID_COLS = gc;
			this.cfg.GRID_ROWS = gr;
		}
		const cv = p.get('CAL_VIEW');
		if (cv === 'day' || cv === 'week' || cv === 'month') this.cfg.CAL_VIEW = cv;
	}
	sweepOnce() {
		if (!this.opfsOk) return;
		const last = (AppSettings.state && AppSettings.state.lastSweep) || 0;
		if (Date.now() - last < DAY) return;
		this.store.sweep(Date.now(), this.cfg.TRASH_KEEP_DAYS).then(r => {
			AppSettings.setState('lastSweep', Date.now()).catch(e => ef(e, 'room_app.sweepSet'));
			if (r && r.deleted && r.deleted.length) Toast(t('msg.trash.sweep'));
		}).catch(e => ef(e, 'room_app.sweep'));
	}
	// ---- ユーティリティ ----
	static nb(s) { // §7.2 ユーザー入力 → BASE64URL
		return Y.B2U(Y.u2B(Y.s2u(String(s))));
	}
	static unB64(u) { // b64url → 文字列（失敗時 ''）
		try {
			return Y.u2s(new Uint8Array(Y.B2a(Y.U2B(String(u)))));
		} catch (e) {
			return '';
		}
	}
	dl(blob, name, toast) { // <a download> 発火（§9.10 ビューア保存/DL 共通）。v2.2 §26: toast=true で成功時 10 秒表示
		try {
			const a = Vw.ce('a');
			a.href = URL.createObjectURL(blob);
			a.download = name || 'image';
			Vw.gB().appendChild(a);
			a.click();
			Vw.rm(a);
			setTimeout(() => URL.revokeObjectURL(a.href), 6000);
			if (toast) Toast(t('msg.dl.ok'), 10000);
		} catch (e) {
			ef(e, 'room_app.dl');
		}
	}
	// ---- CSS 変数注入（寸法等の設定値のみ。色/造形は css/imgroom.css のテーマ変数で差し替え可）----
	setCssVars() {
		document.documentElement.style.setProperty('--ir-thumb', (this.cfg.THUMB_PX || 96) + 'px');
	}
	// ---- シェル（ヘッダー+タブ+メイン、§5.2）----
	mkShell() {
		const b = Vw.gB();
		this.hd = Vw.div(b, { class: 'ir-hd' });
		this.kaBand = Vw.div(b, { class: 'ir-kaband off' }); // v2.64 §105: ロゴ（ヘッダー）下の帯状動画
		this.tabsEl = Vw.div(b, { class: 'ir-tabs' });
		this.main = Vw.div(b, { class: 'ir-main' });
		const e = (this.hdEls = {});
		e.hdc = Vw.add(this.hd, 'span', { class: 'ir-hdc' }); // v2.33 §60: 部屋名下に作成者サブ行
		e.title = Vw.add(e.hdc, 'b');
		e.usage = Vw.add(this.hd, 'span', { class: 'ir-mut' }); // §9.11 使用量
		e.modeWrap = Vw.div(this.hd, { class: 'ir-row' }); // §5.2 モード切替（server では非表示）
		// v2.2 §26 → v2.14 §41: ログイン画面でもモード選択可（通常都度/取得保持/同期の select。server セッションでは非表示のまま）
		e.modeSel = Vw.add(e.modeWrap, 'select', { class: 'ir-hmode' });
		for (const v of ['normal', 'keep', 'offload', 'sync']) {
			const o = Vw.ce('option');
			o.value = v;
			e.modeSel.appendChild(o);
		}
		Vw.change(e.modeSel, () => this.setModeHdr(e.modeSel.value));
		e.lang = Vw.add(this.hd, 'select', { class: 'ir-langs' }); // 言語 auto/ja/en
		for (const v of ['auto', 'ja', 'en']) {
			const o = Vw.ce('option');
			o.value = v;
			e.lang.appendChild(o);
		}
		Vw.change(e.lang, () => this.setLang(e.lang.value));
		e.trash = Vw.btn(this.hd, { class: 'ir-btn' }); // §5.6
		Vw.click(e.trash, () => this.trashView());
		e.bulk = Vw.btn(this.hd, { class: 'ir-btn ir-btn2l', 'data-act': 'bulkdl' }); // §9.10
		Vw.click(e.bulk, () => this.bulkDl());
		e.thumbs = Vw.btn(this.hd, { class: 'ir-btn ir-btn2l', 'data-act': 'thumbsget' }); // v2.38 §66: サムネだけ取得
		Vw.click(e.thumbs, () => this._thumbSync());
		e.menu = Vw.btn(this.hd, { class: 'ir-btn' }); // 作成者メニュー §5.2
		Vw.click(e.menu, () => this.roomMenu());
		e.tgs = Vw.btn(this.hd, { class: 'ir-btn ir-btn2l', 'data-act': 'tgsync' }); // v2.27 §54: タグ同期（押した人に全参加者のタグ情報を収集）
		Vw.click(e.tgs, () => this._tagSyncAsk(this.activeCtx()));
		e.help = Vw.btn(this.hd, { class: 'ir-btn' }); // v2.27 §54: ヘルプ（アプリ名とバージョン）
		Vw.click(e.help, () => this.helpForm());
		e.ka = Vw.btn(this.hd, { class: 'ir-btn', 'data-act': 'ka' }); // v2.64 §105: スリープ抑止の帯 ON/OFF
		Vw.click(e.ka, () => this.kaToggle());
		e.logout = Vw.btn(this.hd, { class: 'ir-btn warn' }); // ログアウト
		Vw.click(e.logout, () => this.logout(this.active));
		this.lblHdr();
		this.syncHdr(); // v2.43 §80: 初期状態（未参加）で参加_dependent ボタンを即非表示
		this.usageNow();
	}
	lblHdr() { // 言語再描画対応
		const e = this.hdEls;
		Vw.sT(e.title, t('app.title'));
		const mo = e.modeSel.options; // v2.14 §41: ヘッダーモード select（言語切替対応）
		mo[0].textContent = t('mode.normal.fetch');
		mo[1].textContent = t('mode.normal.keep');
		mo[2].textContent = t('mode.offload');
		mo[3].textContent = t('hdr.mode.sync');
		const opts = e.lang.options;
		opts[0].textContent = t('hdr.lang') + ': auto';
		opts[1].textContent = t('hdr.lang') + ': 日本語';
		opts[2].textContent = t('hdr.lang') + ': English';
		e.lang.value = (AppSettings.cfg && AppSettings.cfg.LANG) || 'auto';
		Vw.sT(e.trash, t('btn.trash.ico')); // v1.8 §22: ゴミ箱は絵文字ボタン（画面側の見出しは t('btn.trash')='ゴミ箱' を維持）
		e.trash.title = t('btn.trash');
		e.trash.setAttribute('aria-label', t('btn.trash'));
		Vw.sT(e.bulk, t('btn.bulkdl'));
		Vw.sT(e.thumbs, t('btn.thumbs.get'));
		Vw.sT(e.menu, '⚙️'); // v2.0 §24: 部屋設定は歯車絵文字（title/aria に語義維持）
		e.menu.title = t('btn.room.menu');
		e.menu.setAttribute('aria-label', t('btn.room.menu'));
		Vw.sT(e.logout, t('btn.logout'));
		Vw.sT(e.tgs, t('btn.tgsync')); // v2.27 §54
		e.tgs.title = t('btn.tgsync').replace(/\n/g, ' ');
		e.tgs.setAttribute('aria-label', t('btn.tgsync').replace(/\n/g, ' '));
		Vw.sT(e.help, '?');
		e.help.title = t('btn.help');
		e.help.setAttribute('aria-label', t('btn.help'));
		const kaOn = !!(this.ka && this.ka.on); // v2.64 §105: 帯の ON/OFF を絵文字と class で示す（語義は aria）
		Vw.sT(e.ka, kaOn ? '🔆' : '🔅');
		e.ka.title = t(kaOn ? 'btn.ka.on' : 'btn.ka');
		e.ka.setAttribute('aria-label', t(kaOn ? 'btn.ka.on' : 'btn.ka'));
		Vw.tC(e.ka, 'on', kaOn);
	}
	kaToggle() { // v2.64 §105: 帯（動画）だけの ON/OFF。超音波の開始は帯内のボタン（毎回明示）
		if (!this.ka) return;
		if (this.ka.on) {
			this.ka.disable();
			Toast(t('msg.ka.off'));
			return;
		}
		this.ka.enable().then(() => Toast(t('msg.ka.on'))).catch(e => ef(e, 'room_app.kaToggle'));
	}
	setLang(v) { // §5.2: LANG 保存 + I18N 切替（onChange→redraw）
		AppSettings.set('LANG', v).catch(e => ef(e, 'room_app.lang'));
		I18N.setLang(v).catch(e => ef(e, 'room_app.langSet'));
	}
	// ---- 使用量（§9.11: 変更イベントから最短 2s デバウンス）----
	usageDirty() {
		if (this.usageT) return;
		this.usageT = setTimeout(() => {
			this.usageT = 0;
			this.usageNow();
		}, 2000);
	}
	async usageNow() {
		if (!this.store) return;
		try {
			const u = await this.store.usage(); // {bodies,sheets,meta}
			const sum = Object.values(u || {}).reduce((a, v) => a + ((v && v.bytes) || 0), 0);
			let est = '';
			try { // estimate 併記可（§9.11）
				const s = await navigator.storage.estimate();
				if (s && s.usage != null) est = ' (' + useLabel(s.usage) + '/' + useLabel(s.quota || 0) + ')';
			} catch (e) { /* 非対応时无視 */ }
			Vw.sT(this.hdEls.usage, t('hdr.usage') + ': ' + useLabel(sum) + est);
		} catch (e) {
			ef(e, 'room_app.usage');
		}
	}
	// ---- タブ（§5.2: 部屋名+接続状態バッジ、＋で新規）----
	renderTabs() {
		Vw.rc(this.tabsEl);
		for (const [rid, ctx] of this.rooms) {
			const on = rid === this.active;
			const b = Vw.btn(this.tabsEl, { class: 'ir-tab' + (on ? ' on' : '') });
			const tw = Vw.add(b, 'span', { class: 'ir-tabt' });
			Vw.add(tw, 'span').textContent = ctx.title;
			if (ctx._crNote) Vw.add(tw, 'span', { class: 'ir-tabcr' + (ctx._crNote.bad ? ' bad' : '') }).textContent = ctx._crNote.txt; // v2.62 §103: 交代の出所（未確認は明示）
			if (ctx.room.cr) Vw.add(tw, 'span', { class: 'ir-tabcr' }).textContent = I18N.t('lbl.cr') + ' ' + ctx.room.cr;
			if (ctx.room.cr === ctx.uid && !ctx._keyCr) Vw.add(tw, 'span', { class: 'ir-tabcr bad' }).textContent = I18N.t('lbl.cr.nokey'); // v2.63 §104: 鍵なしの同名ログインは通常ユーザーである旨 // v2.34 §61
			const st = ctx.session.state || {};
			// §108: 予期しない切断の直後は OFF にしない。「再接続中」を出し、試行が 4 回以
			// 続いた時点しばらく繋がらないと判断して OFF に落とす（ON/OFF の点滅で
			// 状態が読めない問題を避ける）
			if (st.online) Badge(b, 'ir-bdgon', 'ON');
			else if (st.reconn && (st.retryN || 0) <= 3) {
				const bdr = Badge(b, 'ir-bdgrec', t('lbl.reconn'));
				bdr.title = t('lbl.reconn.n').replace('{n}', String(st.retryN || 1)) + (st.lc ? t('lbl.reconn.code').replace('{c}', String(st.lc.c)) : '');
			} else {
				const bdf = Badge(b, 'ir-bdgoff', 'OFF'); // v2.67 §108: OFF でも直前の切断コードを添える（切り分け用）
				bdf.title = st.lc ? t('lbl.reconn.code').replace('{c}', String(st.lc.c)) : '';
			}
			if (st.mirror) Badge(b, 'ir-bdg', 'M');
			Vw.click(b, () => this.activate(rid));
		}
		const plus = Vw.btn(this.tabsEl, { class: 'ir-tab' });
		Vw.sT(plus, '＋');
		Vw.click(plus, () => this.home());
		this.syncHdr();
	}
	// ヘッダー表示制御（モードトグルはサーバーモードで非表示、§5.7）
	syncHdr() {
		const e = this.hdEls,
			ctx = this.rooms.get(this.active);
		const disp = v => (v ? '' : 'none');
		Vw.sS(e.modeWrap, { display: ctx && ctx.mode !== 'server' ? '' : 'none' });
		if (e.modeSel) e.modeSel.value = ctx && ctx.mode !== 'server' ? ctx.mode : 'normal'; // v2.14 §41
		for (const k of ['trash', 'bulk', 'logout', 'tgs', 'thumbs']) Vw.sS(e[k], { display: ctx ? disp(true) : disp(false) }); // v2.43 §80: thumbs 参加中のみ表示
		Vw.sS(e.menu, { display: this.crSelf(ctx) ? '' : 'none' }); // 作成者 §5.3 / v2.30 §57 / v2.63 §104: 鍵自認必須（claim の有無や名前一致だけでは出さない） // 作成者 §5.3 / v2.30 §57: 鍵自認必須（claim 無き従来部屋は uid フォールバック）のみ §5.3
	}
	// v2.63 §104: 作成者として操作できるのは「room.cr==自 uid かつ鍵自認」の端末だけ。名前だけの一致は通常ユーザー
	crSelf(ctx) {
		return !!(ctx && ctx.room.cr === ctx.uid && ctx._keyCr);
	}
	activeCtx() {
		return this.rooms.get(this.active) || null;
	}
	setModeHdr(m) { // ヘッダー select: 通常（都度）⇄通常（保持）⇄同期（§9.9/v2.14 §41。server セッションでは変更不可）
		const ctx = this.activeCtx();
		if (!ctx || ctx.mode === 'server' || !['normal', 'keep', 'sync', 'offload'].includes(m) || ctx.mode === m) return; // v2.43 §80: offload
		ctx.mode = m;
		ctx.sync.enable(m === 'sync');
		if (ctx.cal) ctx.cal.keep = m === 'keep'; // 即時反映（次回 fetchBody/表示から）
		if (ctx.offload && m === 'offload') ctx.offload.scanSoon(800); // v2.43 §80: 切替時点で即 sweep
		if (ctx.foot) Vw.sS(ctx.foot, { display: ctx.sync.enabled ? '' : 'none' });
		AppSettings.setNested('MODE.' + ctx.rid, m).catch(e => ef(e, 'room_app.mode'));
		AppSettings.setNested('MODE.nb.' + (ctx.nb || ''), m).catch(e => ef(e, 'room_app.modeNb')); // v2.23 §50
		const rl = (AppSettings.state && AppSettings.state.roomLogin || {})[ctx.rid];
		if (rl) AppSettings.setState('roomLogin.' + ctx.rid, Object.assign({}, rl, { mode: m })).catch(e => ef(e, 'room_app.rlMode')); // 次回起動の自動再参加にも保持
	}
	redraw() { // 言語切替等: 現在画面を作り直し
		this.lblHdr();
		this.renderTabs();
		if (this.view.t === 'room' && this.rooms.has(this.view.rid)) this.renderRoom(this.view.rid);
		else this.home();
	}
	// ---- ホーム（§5.1: 部屋一覧は OPFS rooms/*/room.json の nm、§10）----
	// v2.21 §48: 最終参加日 yyyy-mm-dd-hh-mm（ローカルタイムゾーン）
	static ljFmt(ms) {
		const d = new Date(ms),
			z = n => String(n).padStart(2, '0');
		return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate()) + '-' + z(d.getHours()) + '-' + z(d.getMinutes());
	}
	// v2.22 §49: ログイン情報の記憶（localStorage。チェックボックスで ON/OFF）
	static REM_KEY = 'imgroom.remember.v1';
	static REM_LAST = 'imgroom.last.v1';
	static rememberOn = () => {
		try {
			return localStorage.getItem(RoomApp.REM_KEY) === '1';
		} catch (e) {
			return false;
		}
	}
	static lastLogin() {
		try {
			const o = JSON.parse(localStorage.getItem(RoomApp.REM_LAST) || 'null');
			return o && typeof o === 'object' ? o : null;
		} catch (e) {
			return null;
		}
	}
	// 部屋マニフェスト（manifest.<uid>.jsonl / legacy .json）に載る h10 集合
	async _roomHs(rid) {
		const out = new Set();
		try {
			const dir = 'rooms/' + rid;
			for (const f of await OPFS.ls(dir)) {
				if (!f || f.s === undefined) continue; // ファイルのみ
				const k = String(f.k).split('/').pop();
				if (!/^manifest\..+\.jsonl?$/.test(k)) continue;
				const txt = Y.u2s(await OPFS.r(dir + '/' + k));
				if (k.endsWith('.json')) {
					let arr = [];
					try {
						arr = JSON.parse(txt);
					} catch (e) { /* 不正は無視 */ }
					for (const e of arr || []) if (e && e.h) out.add(e.h);
				} else {
					const m = new Map(); // x 行除去・last-wins（loadManifest と同一規則）
					for (const line of txt.split('\n')) {
						if (!line) continue;
						let e;
						try {
							e = JSON.parse(line);
						} catch (er) {
							continue;
						}
						if (!e || !e.h) continue;
						if (e.x) m.delete(e.h);
						else m.set(e.h, 1);
					}
					for (const h of m.keys()) out.add(h);
				}
			}
		} catch (e) { /* 部屋直下の走査失敗は 0 扱い */ }
		return out;
	}
	// OPFS に本体実在する画像枚数（インスタンス中キャッシュ。削除時 invalidate）
	async _roomImgCount(rid) {
		this._cntC = this._cntC || new Map();
		if (this._cntC.has(rid)) return this._cntC.get(rid);
		const hs = await this._roomHs(rid);
		// 枚数=manifest 件数。10 万件規模で全件 isEf は実行不能（ホーム起動ハング: 教訓 §48）なので先頭 3 件の実在のみ安否確認
		let n = hs.size,
			seen = 0,
			k = 0;
		for (const h of hs) {
			if (await OPFS.isEf(HashStore.bp(h))) {
				seen = 1;
				break;
			}
			if (++k >= 3) break; // 本体全消失の古い manifest は 0 枚扱い
		}
		if (n && !seen) n = 0;
		this._cntC.set(rid, n);
		return n;
	}
	// 部屋完全消去: セッション dispose → 孤児本体+メタ物理削除 → rooms/<rid> 再帰削除 → 鍵/クレーム/タグ台帳/設定除去
	// v2.23 §50: ディレクトリ手動再帰削除（FF 対応。反復中に消すと挙動未定義なので先に収集）
	static async _rmTree(dh) {
		const es = [];
		for await (const [name, h] of dh.entries()) es.push([name, h.kind]);
		for (const [name, kind] of es) {
			if (kind === 'directory') await RoomApp._rmTree(await dh.getDirectoryHandle(name));
			await dh.removeEntry(name);
		}
	}
	async _purgeRoom(rid) {
		if (!rid) return;
		if (this.rooms.has(rid)) this.disposeRoom(rid); // §12: 開いている部屋は先にセッション終端
		const ls = await this.roomList(),
			other = new Set(); // コンテンツアドレスは部屋間で共有されうる: 他部屋マニフェスト参照の本体は残す
		for (const it of ls) if (it.rid !== rid) for (const h of await this._roomHs(it.rid)) other.add(h);
		const hs = await this._roomHs(rid),
			orphans = new Set([...hs].filter(h => !other.has(h))); // 孤児のみ物理削除（本体も meta も部屋間で共有されうる）
		for (const h of orphans) await OPFS.rmf(HashStore.bp(h)).catch(e => ef(e, 'room_app.purgeBody'));
		await this.store.delMetas(orphans).catch(e => ef(e, 'room_app.purgeMetas'));
		this.tagIdx.dropRoom(rid).catch(e => ef(e, 'room_app.tagIdx.drop')); // v2.25 §52: 部屋削除で索引行も削除
		try {
			const rh = await OPFS.gDH(rid, await OPFS.gDHR('rooms', false)); // gDH(名前, 親ハンドル): 作成しない
			if (rh) { // v2.23 §50: Firefox は remove({recursive:true}) 非対応 → entries() で手動再帰削除
				await RoomApp._rmTree(rh);
				await rh.remove();
			}
		} catch (e) {
			ef(e, 'room_app.purgeDir');
		}
		for (const p of ['keys/' + rid + '.json', 'claim/' + rid + '.json', 'tagreg/' + rid + '.json']) await OPFS.rmf(p).catch(() => {}); // v2.20 §47 の部屋単位ファイルも
		for (const k of ['roomLogin.' + rid, 'MODE.' + rid, 'lj.' + rid]) AppSettings.setState(k, null).catch(() => {});
		this._cntC = this._cntC || new Map();
		this._cntC.delete(rid);
		this.usageDirty();
		await this.home();
	}
	async roomList() {
		const out = [];
		if (!this.opfsOk) return out;
		try {
			for (const d of await OPFS.ls(STORAGE.rooms)) {
				if (!d || d.s !== undefined || !d.l) continue; // dir 要素のみ {k,p,l}
				const rid = String(d.k).split('/').pop();
				if (!(d.l || []).some(e => e && e.s !== undefined && e.k === 'room.json')) continue;
				try {
					const ab = await OPFS.r(STORAGE.roomFile(rid));
					const o = ab && ab.byteLength ? JSON.parse(Y.u2s(ab)) : null;
					if (o && typeof o === 'object') out.push({ rid, room: o });
				} catch (e) { /* 壊れた room.json は無視 */ }
			}
		} catch (e) {
			ef(e, 'room_app.rooms');
		}
		return out;
	}
	async home() {
		this.view = { t: 'home' };
		this.active = '';
		Vw.rc(this.main);
		if (this.forcedMsg) { // §12 強制ログアウト表示
			Vw.add(this.main, 'div', { class: 'ir-sec' }).textContent = t(this.forcedMsg);
			this.forcedMsg = '';
		}
		this.renderTabs();
		this._secWarn(this.main); // v2.37 §65
		Vw.add(this.main, 'h3').textContent = t('lbl.room.list');
		const list = await this.roomList(),
			ljs = (AppSettings.state && AppSettings.state.lj) || {}; // v2.21 §48: 最終参加日の降順
		list.sort((a, b) => (ljs[b.rid] || 0) - (ljs[a.rid] || 0));
		for (const { rid, room } of list) {
			const c = Vw.div(this.main, { class: 'ir-crd' });
			Vw.add(c, 'b').textContent = RoomApp.unB64(room.nm) || room.nm || rid;
			Vw.add(c, 'span', { class: 'ir-mut ir-lj' }).textContent = ljs[rid] ? RoomApp.ljFmt(ljs[rid]) : '—'; // yyyy-mm-dd-hh-mm（ローカル TZ）
			Vw.add(c, 'span', { class: 'ir-mut' }).textContent = rid;
			const rl = (AppSettings.state && AppSettings.state.roomLogin || {})[rid];
			if (this.rooms.has(rid)) {
				const b = Vw.btn(c, { class: 'ir-btn' });
				Vw.sT(b, t('btn.login'));
				Vw.click(b, () => this.activate(rid));
			} else if (rl) { // §5.1 ログイン済み: セッションへ参加
				Vw.add(c, 'span', { class: 'ir-mut' }).textContent = rl.uid + ' / ' + (rl.mode || 'normal');
				const b = Vw.btn(c, { class: 'ir-btn' });
				Vw.sT(b, t('btn.join'));
				Vw.click(b, () => this.rejoinRoom(rid, room, rl));
			} else {
				const b = Vw.btn(c, { class: 'ir-btn' });
				Vw.sT(b, t('btn.login'));
				Vw.click(b, () => this.loginForm(rid, room));
			}
			if (room.conflict) Vw.add(c, 'span', { class: 'ir-mut' }).textContent = t('msg.conflict.blocked'); // §6.9
			// v2.21 §48: OPFS に実在する画像枚数と削除（本体+メタの物理削除。他部屋が参照する同一コンテンツ本体は残す）
			const nimg = await this._roomImgCount(rid);
			if (nimg > 0) Vw.add(c, 'span', { class: 'ir-mut ir-nimg' }).textContent = t('lbl.room.imgs', { n: nimg });
			const bd = Vw.btn(c, { class: 'ir-btn warn ir-rdel' });
			Vw.sT(bd, t('btn.room.del'));
			Vw.click(bd, () => {
				if (!window.confirm(t('msg.room.del'))) return;
				this._purgeRoom(rid).catch(e => ef(e, 'room_app.purge'));
			});
		}
		const row = Vw.div(this.main, { class: 'ir-row' });
		const bc = Vw.btn(row, { class: 'ir-btn' });
		Vw.sT(bc, t('btn.create')); // §5.3 作成
		Vw.click(bc, () => this.createForm());
		const bj = Vw.btn(row, { class: 'ir-btn' });
		Vw.sT(bj, t('btn.join'));
		Vw.click(bj, () => this.loginForm('', null));
		const bw = Vw.btn(row, { class: 'ir-btn' }); // v2.4 §28: WebSocket URL 設定（QR 表示/変更/読み取り）
		Vw.sT(bw, '⚙️ ' + t('btn.ws'));
		Vw.click(bw, () => this.wsForm());
		{ // v2.37 §64: ランディングにバックアップのとり方／レストアのしかた（交換・故障シチュエーション別）
			const dt = Vw.add(this.main, 'details', { class: 'ir-help' });
			Vw.add(dt, 'summary').textContent = t('lbl.help');
			Vw.add(dt, 'div', { class: 'ir-helpbody' }).innerHTML = t('txt.help');
		}
	}
	_secWarn(parent) { // v2.37 §65: セキュアコンテキスト外（http LAN 直結等）では WebCrypto/OPFS が失われるため永続利用不可
		if (this._insecure) Vw.add(parent, 'div', { class: 'ir-secwarn' }).textContent = t('msg.sec.warn');
	}
	async homeLogin(nameB64U) { // §5.1 hash/QR 経由: 部屋ログイン画面
		const list = await this.roomList();
		const hit = list.find(x => (x.room.nm || '') === nameB64U) || null;
		await this.home();
		this.loginForm(hit ? hit.rid : '', hit ? hit.room : null, nameB64U);
	}
	// ---- ログインフォーム（§5.1: ユーザー名+パスワード+モード選択）----
	loginForm(rid, room, preNb) {
		this.view = { t: 'login', rid };
		this.pendingClaim = null; // v2.23 §50: 前回スキャン残骸の使い回し防止
		this._pendKey = null;
		Vw.rc(this.main);
		const f = Vw.add(this.main, 'form', { class: 'ir-frm' }); // v2.15 §42: 実 form（ブラウザパスワードマネージャ検知）
		Vw.add(f, 'h3').textContent = t('btn.login');
		this._secWarn(f); // v2.37 §65
		Vw.add(f, 'span', { class: 'ir-flbl', text: t('lbl.room.name') }); // v2.35 §62: 入力欄左上の小さなラベル（ログインフォーム）
		const nmIn = Vw.ipt(f, { type: 'text', name: 'ir-nm', placeholder: t('lbl.room.name'), autocomplete: 'off' });
		if (room && room.nm) nmIn.value = RoomApp.unB64(room.nm) || room.nm;
		else if (preNb) nmIn.value = RoomApp.unB64(preNb);
		else { // v2.22 §49: 記憶 ON なら最終参加の部屋名を初期値に
			const ll = RoomApp.rememberOn() ? RoomApp.lastLogin() : null;
			if (ll && ll.nm) nmIn.value = ll.nm;
		}
		Vw.add(f, 'span', { class: 'ir-flbl', text: t('lbl.username') }); // v2.35 §62
		const uidIn = Vw.ipt(f, { type: 'text', name: 'ir-uid', placeholder: t('lbl.username'), autocomplete: 'username' }); // v2.15 §42
		const rl = rid && AppSettings.state && (AppSettings.state.roomLogin || {})[rid];
		if (rl) uidIn.value = rl.uid || '';
		else { // v2.22 §49: 記憶 ON なら最終ログイン名を初期値に（部屋固有のログイン情報が優先）
			const ll = RoomApp.rememberOn() ? RoomApp.lastLogin() : null;
			if (ll && ll.uid) uidIn.value = ll.uid;
		}
		Vw.add(f, 'span', { class: 'ir-flbl', text: t('lbl.password') }); // v2.35 §62
		const pwIn = Vw.ipt(f, { type: 'password', name: 'ir-pw', placeholder: t('lbl.password'), autocomplete: 'current-password' }); // v2.15 §42
		Vw.add(f, 'div', { class: 'ir-mut' }).textContent = t('diag.origin') + ': ' + location.origin; // v2.8 §34: 参加側のオリジン表示（作成者に oa 登録してもらうため）
		{ // v2.20 §47: URL/QR アンカーの作成者クレームをログイン画面で検証して表示（一致なら作成者名が分かる）
			const ac = RoomApp.hashClaim();
			if (ac) {
				const rowCr = Vw.add(f, 'div', { class: 'ir-mut ir-crinfo' });
				const nmP = RoomApp.unB64((room && room.nm) || preNb || '') || RoomApp.unB64(RoomApp.hashName()) || '';
				rowCr.textContent = t('lbl.cr') + ' …';
				this._crVerify(ac, nmP).then(v => {
					rowCr.textContent = t('lbl.cr') + ' ' + (v.cr || '?') + ' ' + (v.ok ? t('lbl.cr.ok') : t('lbl.cr.bad'));
					rowCr.classList.toggle('ok', !!v.ok);
					rowCr.classList.toggle('bad', !v.ok);
				});
			}
		}
		// v2.22 §49: 最終参加の部屋名/ログイン名を localStorage に記憶する切替（ON でログイン成功時に保存し初期値へ）
		{
			const remLb = Vw.add(f, 'label', { class: 'ir-remline' }),
				remIn = Vw.ipt(remLb, { type: 'checkbox', name: 'ir-remember' });
			remIn.checked = RoomApp.rememberOn();
			Vw.add(remLb, 'span').textContent = t('lbl.remember');
			Vw.ael(remIn, 'change', () => {
				try {
					if (remIn.checked) localStorage.setItem(RoomApp.REM_KEY, '1');
					else {
						localStorage.removeItem(RoomApp.REM_KEY); // OFF にした時点で記憶も消す
						localStorage.removeItem(RoomApp.REM_LAST);
					}
				} catch (e) { /* localStorage 不可の環境は無視 */ }
			});
		}
		// モード選択（サーバーはログイン時のみ、srvOn=false 部屋では disabled、§5.1/§5.7/§6.8）
		Vw.add(f, 'label').textContent = t('lbl.mode');
		const mr = Vw.div(f, { class: 'ir-modes' }); // v2.22 §49: 画面等分のボタン列（CSS grid 4 分）
		const modes = [['normal', 'mode.normal.fetch'], ['keep', 'mode.normal.keep'], ['offload', 'mode.offload'], ['sync', 'hdr.mode.sync'], ['server', 'hdr.mode.server']]; // v2.13 §40: keep 追加 / v2.43 §80: offload 追加
		const radios = {};
		for (const [m, key] of modes) {
			const lb = Vw.add(mr, 'label', { class: 'ir-rd' });
			const r = Vw.ipt(lb, { type: 'radio', name: 'ir-mode', value: m });
			r.checked = m === 'normal';
			if (m === 'server' && !(room && (room.srvOn === true || room.srvOn === 'true'))) r.disabled = true;
			radios[m] = r;
			Vw.add(lb, 'span').textContent = t(key);
		}
		// v2.22 §49: 選択したモードの状況説明文 + v2.23 §50: 前回モード記憶の自動選択（onJoinScan からも呼ぶので関数スコープ const）
		const say = Vw.add(f, 'div', { class: 'ir-modesay ir-mut' }),
			paintSay = () => {
				const m = Object.keys(radios).find(x => radios[x].checked) || 'normal';
				say.textContent = t('mode.say.' + m);
				say.dataset.mode = m;
			},
			applySel = nbK => {
				const MO = (AppSettings.cfg && AppSettings.cfg.MODE) || {}; // v2.23 §50: setNested はネスト構造（MODE.<rid> は cfg.MODE[rid]、'MODE.nb.' は cfg.MODE.nb[nb]）
				let m = (rid && MO[rid]) || (nbK && MO.nb && MO.nb[nbK]) || ''; // 部屋 rid の記憶が最優先、次に nameB64U 記憶。v2.23 fix: 記憶なしは現在選択に触れない（手動 radio 選択が名前入力で消えるのを防止）
				const srvOk = !!(room && (room.srvOn === true || room.srvOn === 'true'));
				if (m && radios[m] && !(m === 'server' && !srvOk)) for (const mm of Object.keys(radios)) radios[mm].checked = mm === m; // radios が有効モードの定義そのもの（MODES は room_session のローカル）
				paintSay();
			};
		for (const m of Object.keys(radios)) Vw.ael(radios[m], 'change', paintSay);
		applySel((room && room.nm) || preNb || this.pendingNb || (nmIn.value.trim() ? RoomApp.nb(nmIn.value.trim()) : ''));
		Vw.ael(nmIn, 'input', () => applySel(RoomApp.nb(nmIn.value.trim()) || '')); // 部屋名入力に追従
		const row = Vw.div(f, { class: 'ir-row ir-loginrow' }); // v2.35 §62: QR スキャンをログインと同じ高さへ
		const go = Vw.btn(row, { class: 'ir-btn ir-bigbtn', type: 'button' }); // v2.15 §42 / v2.30 §57: ログイン拡大+明色 type=button + form submit で Enter 対応
		Vw.sT(go, t('btn.login'));
		{ // v2.23 §50: 作成者秘密鍵ファイル（添付してログイン→移譲取得）。
		  // 常時 input[type=file] を置くと「部屋が開いた」判定セレクタ（テスト/他 UI）と衝突するため、
		  // ボタン押下時のみ file input を生成する段階開示にする
			const keyRow = Vw.add(f, 'div', { class: 'ir-keyrow' }); // v2.34 §61: 「部屋作者の移謠」行（鍵ファイルを選ぶ / 秘密鍵の移動）
			Vw.add(keyRow, 'span', { class: 'ir-keylbl' }).textContent = t('lbl.key.delegate');
			const kb = Vw.btn(keyRow, { class: 'ir-btn ir-keybtn', type: 'button' });
			Vw.sT(kb, t('btn.key.pick'));
	const kmv = Vw.btn(keyRow, { class: 'ir-btn ir-keybtn ir-keymv', type: 'button' });
	Vw.sT(kmv, t('btn.key.move'));
	Vw.click(kmv, () => {
		(async () => {
			const nb0 = room && room.nm ? room.nm : (nmIn.value.trim() ? RoomApp.nb(nmIn.value.trim()) : '');
			const rid = (room && room.rid) || (nb0 ? await this.ridOfNb(nb0) : '');
			if (!rid) {
				Toast(t('msg.key.none'));
				return;
			}
			await this._keyDl({ rid });
		})().catch(e => {
			ef(e, 'room_app.keyMv');
			Toast(t('msg.key.none'));
		});
	});
			const tip = Vw.add(keyRow, 'span', { class: 'ir-mut' });
			Vw.click(kb, () => {
				if (keyRow.querySelector('input[type=file]')) return;
				tip.textContent = t('lbl.key.file');
				const keyIn = Vw.ipt(keyRow, { type: 'file', name: 'ir-key', accept: '.json,application/json' });
				Vw.ael(keyIn, 'change', () => {
				const fl = keyIn.files && keyIn.files[0];
				if (!fl) {
					this._pendKey = null;
					return;
				}
				fl.text().then(txt => {
					let o = null;
					try {
						o = JSON.parse(txt);
					} catch (e) {
						o = null;
					}
					if (!o || !o.claim || !o.privJwk) {
						Toast(t('msg.key.bad'));
						keyIn.value = '';
						this._pendKey = null;
						return;
					}
					this._pendKey = txt;
				}, () => {
					Toast(t('msg.key.bad'));
					keyIn.value = '';
				});
			});
			}); // Vw.click(kb) 終端
		}
		Vw.ael(f, 'submit', e => {
			e.preventDefault();
			doLogin(); // v2.22 §49: submit が単一入口（ボタン経由も requestSubmit で submit を発火→ブラウザのパスワードマネージャが保存検知）
		});
		Vw.click(go, () => f.requestSubmit());
		const doLogin = () => { // (ボタン→requestSubmit→上記 submit→doLogin の順で必ず 1 回)
			const nmRaw = nmIn.value.trim();
			const nb = room && room.nm ? room.nm : (nmRaw ? RoomApp.nb(nmRaw) : '');
			if (!nb) {
				Toast(t('msg.form.nm'));
				return;
			}
			if (!uidIn.value.trim()) {
				Toast(t('msg.form.uid'));
				return;
			}
			const mode = Object.keys(radios).find(m => radios[m].checked) || 'normal';
			this.tryLogin({ rid: rid || '', room, nb, uid: uidIn.value.trim(), pw: pwIn.value, mode, f });
		}; // v2.22 §49: doLogin 関数化（submit 単一入口）
		const sc = Vw.btn(row, { class: 'ir-btn', type: 'button' }); // QR スキャン（§5.4 カメラ→PNG→ペースト縮退）
		Vw.sT(sc, t('btn.scan'));
		const onJoinScan = d => { // v2.23 §50: パスワード QR は読取成功時点でそのま
			if (this._qrRedirect(d)) return; // v2.29 §56: 本アプリ URL の QR は確認ダイアログ→リダイレクトまログイン（アンカー同様にクレーム検証/自機一致チェック）
			const u = qrUnpack(d);
			if (!u) {
				Toast(t('msg.qr.verify.fail'));
				return;
			}
			nmIn.value = RoomApp.unB64(u.nameB64U) || u.nameB64U;
			pwIn.value = u.pw;
			this.pendingNb = u.nameB64U; // QR が正 → room.json の nm より QR を優先
			this.pendingClaim = u.claim || null; // pack v2 のクレーム → openRoom で署名再計算・一致チェック
			if (!uidIn.value.trim()) {
				const ll = RoomApp.rememberOn() ? RoomApp.lastLogin() : null;
				if (ll && ll.uid) uidIn.value = ll.uid; // 記憶 UID で自動ログイン
			}
			applySel(u.nameB64U); // 記憶モード自動選択（QR の部屋名で）
			if (u.pw && uidIn.value.trim()) {
				Toast(t('msg.qr.auto'));
				f.requestSubmit();
			} else if (u.pw) Toast(t('msg.qr.nouid')); // UID 未入力のみ人手に委ねる
		};
		this._onScanJoin = onJoinScan; // テストフック
		Vw.click(sc, () => this.scanFlow(onJoinScan));
		if (room && room.conflict) Vw.add(f, 'div', { class: 'ir-mut' }).textContent = t('msg.creator.otherAdmin'); // §6.9
		if (room && rl) { // §5.1 別 uid 再ログインはログアウト後
			Vw.add(f, 'div', { class: 'ir-mut' }).textContent = t('msg.session.mirror') + ' uid: ' + rl.uid;
		}
	}
	// v2.29 §56: 本アプリ（…/img_room.html）URL の QR のみ confirm → リダイレクト。他 QR は通常処理
	_qrRedirect(raw) {
		const s = String(raw || '').trim();
		let u;
		try {
			u = new URL(s);
		} catch {
			return false;
		}
		if (!/^https?:$/.test(u.protocol) || !/\/img_room\.html$/i.test(u.pathname)) return false;
		if (!window.confirm(t('msg.qr.redirect') + '\n' + s)) return true; // 中止ならログイン処理に進まない
		location.href = s;
		if (u.pathname.replace(/^\/+/, '') === location.pathname.replace(/^\/+/, '')) location.reload(); // hash 差のみは再読込が必要
		return true;
	}
	// rid 解決（部屋名 b64url → §7.3）
	async ridOfNb(nb) {
		return await ridOf(nb);
	}
	// v2.7 §33: QR 認証 QR のコピーはパック文字列（TMIWR1:<部屋名b64url>:<パスワード>）。
	// 貼り付いた TMIWR1: はパスワードの一部ではないため、パスワード欄ではパック/プレフィックスを自動除去する。
	static pwFromField(raw) {
		const t = (raw || '').trim();
		if (!t.startsWith(QR_PREFIX)) return t;
		const u = qrUnpack(t);
		if (u && u.pw) return u.pw;
		return t.slice(QR_PREFIX.length).trim() || t; // TMIWR1:<pw> 形
	}
	async tryLogin({ rid, room, nb, uid, pw, mode, f }) {
		// §108: タップした瞬間に進行表示を出す（openRoom が IndexedDB を待つ間も画面が変わらない状態にしない）
		const busy0 = this.showBusy(rid);
		if (busy0) busy0.rid = rid;
		pw = RoomApp.pwFromField(pw);
		if (room && room.pw && room.seedV !== 2) Toast(t('msg.seed.legacy')); // v2.11 §38: 更新前クライアント由来の旧 seed 部屋
		if (!rid) rid = await this.ridOfNb(nb); // 新規参加: 既存でなければ room.json は書かない（room_session の authOk 時保存想定）
		const r = room || { nm: nb };
		if (this.pendingNb) {
			r.nm = this.pendingNb;
			this.pendingNb = '';
		} else if (!r.nm) r.nm = nb;
		const ctx = await this.openRoom({ rid, nb: r.nm, room: r, uid, mode });
		ctx.lastTry = { rid, room: r, nb: r.nm, uid, pw, mode };
		location.hash = encodeURIComponent(r.nm); // §5.1 ハッシュに部屋 b64url（QR/リンク互換）
		this.view = { t: 'room', rid };
		this.activate(rid);
		let ok = false;
		ctx._loginGave = false; // v2.55 §96: 再試行中のセッションは採決待ち帯を再び出せるようにする
		// §108: ログインは「WS 接続 → 既存メンバーの承認 → room.json/鍵/索引の読み込み」で数秒〜十数秒
		// かかることがある（低速回線・低スペック端末ではそれだけ画面が変わらない）。進行をモーダルで出す
		ctx._loginPend = true;
		const bsy = this.showBusy(rid); // §108: rid 確定後はこの部屋に対して中止できるようにする
		if (bsy) bsy.rid = rid;
		if (ctx.uid !== uid) { // v2.63 §104: ログイン名を変えて入り直した場合、アプリ側の作成者判定（ctx.uid）と鍵自認を組み直す
			ctx.uid = uid;
			ctx._keyCr = await this._crSelfCheck(ctx, ctx.room.claim);
			ctx.session.keyCr = ctx._keyCr;
		}
		try {
			this.busyStep('busy.conn');
			ok = await ctx.session.login({ password: pw, mode, uid });
			if (ok) this.busyStep('busy.load'); // §108: 認証後の読み込み（メタ・サムネイル）も待つ
		} catch (e) {
			ef(e, 'room_app.login');
		} finally {
			ctx._loginPend = false;
			this.closeBusy(); // §108
		}
		if (!ok) {
			ctx._loginGave = true; // v2.55 §96: 採決不 OK（retryBox 表示）中は帯と二重表示にしない
			this.retryBox(ctx); // §12 「採決応答なし」等: タブは認証待ちのまま再試行
		} else {
			AppSettings.setNested('MODE.' + rid, mode).catch(e => ef(e, 'room_app.mode'));
			this.usageDirty();
			AppSettings.setNested('MODE.nb.' + (ctx.nb || nb || ''), mode).catch(e => ef(e, 'room_app.modeNb')); // v2.23 §50: 部屋名(nm b64U)単位のモード記憶（ログイン画面の自動選択用）
			if (RoomApp.rememberOn()) { // v2.22 §49: 記憶 ON のログイン成功で 部屋名+ログイン名 を localStorage へ
				try {
					localStorage.setItem(RoomApp.REM_LAST, JSON.stringify({ nm: RoomApp.unB64((room && room.nm) || nb) || RoomApp.unB64(nb) || '', uid }));
				} catch (e) { /* localStorage 不可は無視 */ }
			}
			if (this._pendKey) { // v2.23 §50: 鍵ファイル添付ログイン → 移譲（失敗時は通常参加のまま）
				const kd = this._pendKey;
				this._pendKey = null;
				await this._adoptKey(ctx, kd).catch(e => ef(e, 'room_app.adoptKey'));
			}
		}
	}
	// ---- §108: ログイン中の進行モーダル（閉じると中止。低速回線では時間がかかることを伝える）----
	showBusy(rid) {
		if (this._busy) return this._busy;
		const el = Vw.add(Vw.gB(), 'div', { class: 'ir-busy', role: 'status', 'aria-live': 'polite' }),
			card = Vw.div(el, { class: 'ir-buycard' }),
			sp = Vw.add(card, 'div', { class: 'ir-buysp' }),
			ttl = Vw.add(card, 'h3', { class: 'ir-buyttl' }),
			step = Vw.add(card, 'div', { class: 'ir-buystep' }),
			elap = Vw.add(card, 'div', { class: 'ir-buyel ir-mut' }),
			hint = Vw.add(card, 'div', { class: 'ir-buyhint ir-mut', hidden: '' }),
			row = Vw.div(card, { class: 'ir-row' }),
			cancel = Vw.btn(row, { class: 'ir-btn' });
		ttl.textContent = t('busy.title');
		cancel.textContent = t('btn.busy.cancel');
		hint.textContent = t('busy.slow');
		Vw.click(cancel, () => { // 中止: 採決待ちをやめて再試行 UI へ（接続そのものはセッション側が維持）
			const ctx = this.rooms.get(this._busy ? this._busy.rid : rid); // 押された時点の部屋で判断する
			if (ctx && ctx.session) ctx.session.cancelLogin();
			if (this._busy) this._busy.cancelled = true;
			Toast(t('msg.busy.cancel'));
		});
		this._busy = { el, step, elap, hint, t0: Date.now(), tm: null, rid, cancelled: false };
		this.busyStep('busy.conn');
		this.busyTick();
		this._busy.tm = setInterval(() => this.busyTick(), 1000);
		return this._busy;
	}
	busyStep(key) {
		if (!this._busy) return;
		this._busy.step.textContent = t(key);
		this._busy.step.dataset.k = key;
	}
	busyTick() {
		const b = this._busy;
		if (!b) return;
		const ms = Date.now() - b.t0;
		b.elap.textContent = t('busy.elapsed').replace('{s}', (ms / 1000).toFixed(0));
		if (ms >= 8000) b.hint.hidden = false; // §108: 8 秒を超えたら原因の目安を出す
	}
	closeBusy() {
		if (!this._busy) return;
		if (this._busy.tm) clearInterval(this._busy.tm);
		Vw.rm(this._busy.el);
		this._busy = null;
	}
	retryBox(ctx) {
		const m = this.main;
		Vw.rc(m);
		Vw.add(m, 'div', { class: 'ir-sec' }).textContent = t('msg.auth.fail');
		// v2.8 §34: 自機情報のみを表示する診断欄（採決不 OK の切り分け用。秘密は出さない）
		const lt = ctx.lastTry || {};
		Vw.add(m, 'div', { class: 'ir-mut' }).textContent = t('diag.title') + ' ' + t('diag.origin') + ': ' + location.origin + ' / ' + t('diag.mode') + ': ' + (lt.mode || '-');
		Vw.add(m, 'div', { class: 'ir-mut' }).textContent = t('diag.hint');
		const b = Vw.btn(m, { class: 'ir-btn' });
		Vw.sT(b, t('btn.retry'));
		Vw.click(b, () => this.tryLogin(ctx.lastTry));
	}
	paintAuthWait(ctx) {
		// v2.55 §96: 採決待ち帯（接続済み・未認証）の表示切替。renderRoom と open/close/authOk/authFail で再評価する
		if (!ctx || !ctx.authWait || !ctx.authWait.isConnected) return;
		const s = ctx.session.state || {},
			wait = !!s.online && !s.authed && !ctx._loginGave;
		ctx.authWait.hidden = !wait;
		if (wait) Vw.sT(ctx.authWait, t('msg.auth.waitMembers')); // 既存キー（未使用だった §12 採決待ち文言）を帯に昇格
	}
	// 再ログイン済みセッション参加（§9.12。pwSalt 有効期間内のみ再参加）
	async rejoinRoom(rid, room, rl) {
		const nb = room.nm || RoomApp.nb(room.nm);
		const ctx = await this.openRoom({ rid, nb, room, uid: rl.uid, mode: rl.mode || 'normal' });
		location.hash = encodeURIComponent(nb);
		this.view = { t: 'room', rid };
		this.activate(rid);
		const ok = await ctx.session.rejoin().catch(e => {
			ef(e, 'room_app.rejoin');
			return false;
		});
		if (!ok) this.loginForm(rid, room);
	}
	// ---- 部屋作成（§5.3: 作成者のみ。xorig 作成時固定。pw 自動生成 §6.3）----
	async createForm() {
		this.view = { t: 'create' };
		Vw.rc(this.main);
		const f = Vw.add(this.main, 'form', { class: 'ir-frm' }); // v2.15 §42: 実 form（パスワードマネージャ検知: username/new-password）
		Vw.add(f, 'h3').textContent = t('btn.create');
		this._secWarn(f); // v2.37 §65
		const nmIn = Vw.ipt(f, { type: 'text', name: 'ir-cn', placeholder: t('lbl.room.name'), autocomplete: 'off' });
		const uidIn = Vw.ipt(f, { type: 'text', name: 'ir-cuid', placeholder: t('lbl.username'), autocomplete: 'username' });
		Vw.add(f, 'label').textContent = t('lbl.password'); // v2.3 §27: パスワードエリアにラベル
		const pwIn = Vw.ipt(f, { type: 'text', name: 'ir-cpw', placeholder: t('lbl.password'), autocomplete: 'new-password' });
		// v2.3 §27: 最終作成値（LS）を初期値に。部屋名には yyyy-mm-dd-hh-mm-ss を追加（既存同形式は置換）。名前無ければ names からランダム
		const last = await this.lastDef();
		// v2.23 §50: 入力が始まっていたら上書きしない（lastDef の遅延解決でユーザー/自動化の入力を消すレース対策）
		if (last && last.nm && !nmIn.value.trim()) nmIn.value = this.withTs(last.nm);
		if (!uidIn.value) uidIn.value = (last && last.uid) || this.rndName();
		const mxRow = Vw.div(f, { class: 'ir-row' }); // 追加仕様: 単一画像上限（既定 10MB・作成時に変更可）
		Vw.add(mxRow, 'span', { class: 'ir-mut' }).textContent = t('lbl.maxmb');
		const mxIn = Vw.ipt(mxRow, { type: 'number', name: 'ir-cmx', min: '1', max: '200', step: '1' });
		mxIn.value = String(Math.max(1, Math.round((this.cfg.MAX_IMG_BYTES || 10485760) / 1048576)));
		const row = Vw.div(f, { class: 'ir-row' });
		const gen = Vw.btn(row, { class: 'ir-btn', type: 'button' }); // 生成（512bit b64url）。v2.2 §26: 既定で自動生成済み・ボタンは再作成
		Vw.sT(gen, t('btn.pw.auto'));
		const doGen = async () => {
			try {
				pwIn.value = await AuthChallenge.newPw(this.cfg.PW_BITS);
			} catch (e) {
				ef(e, 'room_app.newPw');
			}
		};
		Vw.click(gen, doGen);
		doGen(); // 起動時点で自動生成パスワードをデフォルト設定
		const xo = Toggle({ parent: row, label: 'btn.xorig', onChange: () => {} }); // xorig=true で以後メニューから oa 管理（§6.6）
		const go = Vw.btn(row, { class: 'ir-btn ir-bigbtn', type: 'button' }); // v2.30 §57
		Vw.sT(go, t('btn.create'));
		const bw = Vw.btn(row, { class: 'ir-btn', type: 'button' }); // v2.5 §30: 部屋作成画面にも接続設定
		Vw.sT(bw, '⚙️ ' + t('btn.ws'));
		Vw.click(bw, () => this.wsForm());
		Vw.ael(f, 'submit', e => { // v2.15 §42: Enter → 部屋作成
			e.preventDefault();
			go.click();
		});
		Vw.click(go, async () => {
			const nmRaw = nmIn.value.trim(),
				uid = uidIn.value.trim(),
				pw = RoomApp.pwFromField(pwIn.value); // v2.7 §33: パック貼り付け耐性
			if (!nmRaw || !uid || !pw) {
				Toast(t(nmRaw ? (uid ? 'msg.form.uid' : 'msg.form.nm') : 'msg.form.nm'));
				return;
			}
			const nb = RoomApp.nb(nmRaw);
			const rid = await this.ridOfNb(nb);
			if (await this.roomExists(rid)) { // §5.3 同一 roomId 作成不可 → ログインへ
				Toast(t('msg.room.exists'));
				this.loginForm(rid, await this.readRoom(rid));
				return;
			}
			const mx = Math.min(200, Math.max(1, parseInt(mxIn.value, 10) || 10)) * 1048576;
			await this.doCreate({ rid, nb, nmRaw, uid, pw, xorig: xo.get(), mx });
		});
	}
	// ---- v2.3 §27: 最終作成値（LocalStorage: base64url(DEFLATE(JSON{nm,uid}))）----
	static TS_RE = /(\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2})$/;
	static tsStr() {
		const d = new Date(),
			p2 = n => (n < 10 ? '0' + n : '' + n);
		return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}-${p2(d.getHours())}-${p2(d.getMinutes())}-${p2(d.getSeconds())}`;
	}
	withTs(nm) { // 同一形式（yyyy-mm-dd-hh-mm-ss）が末尾にあれば置換、無ければ追加
		const base = (nm || '').replace(RoomApp.TS_RE, '').replace(/-+$/, '');
		return (base ? base + '-' : '') + RoomApp.tsStr();
	}
	rndName() {
		const a = (this.cfg && this.cfg.names) || [];
		if (!a.length) return '';
		const i = crypto.getRandomValues(new Uint32Array(1))[0] % a.length;
		return a[i];
	}
	async lastDef() { // 復号: 先頭 D=deflate-raw / R=平文。localStorage 未対応/不正は null
		try {
			const v = localStorage.getItem('ir_lastdef');
			if (!v || v.length < 2) return null;
			const kind = v[0],
				bin = atob(v.slice(1).replace(/-/g, '+').replace(/_/g, '/')),
				u8 = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
			let j;
			if (kind === 'D') {
				if (typeof DecompressionStream !== 'function') return null;
				j = await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
			} else j = new TextDecoder().decode(u8);
			const o = JSON.parse(j);
			return o && typeof o.nm === 'string' && typeof o.uid === 'string' ? o : null;
		} catch (e) {
			ef(e, 'room_app.lastDef');
			return null;
		}
	}
	async saveLastDef(o) { // JSON → deflate-raw → base64url（URL 安全符号）で LocalStorage
		try {
			const j = JSON.stringify(o);
			let kind = 'R',
				bytes = new TextEncoder().encode(j);
			if (typeof CompressionStream === 'function') {
				try {
					bytes = new Uint8Array(await new Response(new Blob([j]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
					kind = 'D';
				} catch (e) {
					ef(e, 'room_app.gzip');
				}
			}
			let bin = '';
			for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
			localStorage.setItem('ir_lastdef', kind + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
		} catch (e) {
			ef(e, 'room_app.saveLastDef');
		}
	}
	// ---- v2.4 §28: WebSocket URL 設定フォーム（QR 表示・変更・カメラ/PNG 読取）----
	wsForm() {
		const box = this.dlg(t('ws.title'));
		Vw.add(box, 'div', { class: 'ir-mut' }).textContent = t('ws.note');
		const inp = Vw.ipt(box, { type: 'text', name: 'ir-wsb', placeholder: location.origin });
		inp.value = (this.cfg && this.cfg.WSBASE) || '';
		const baseOf = () => {
			const v = inp.value.trim();
			return v ? wsNorm(v) || v : location.origin;
		};
		const qrHost = Vw.div(box, { class: 'ir-wsqr' });
		const draw = async () => {
			await this.qrInto(qrHost, WS_PREFIX + baseOf(), { file: 'ws_url_qr.png' });
		};
		const apply = async () => {
			const raw = inp.value.trim();
			if (/[\s,]/.test(raw)) {
				Toast(t('msg.ws.multi')); // v2.6 §31: 複数指定不可（単一値のみ OPFS user_settings.json に保持）
				return;
			}
			if (raw && !wsNorm(raw)) {
				Toast(t('msg.ws.bad'));
				return;
			}
			const norm = raw ? wsNorm(raw) : '';
			if (norm && this.cfg.WS_LAN_ONLY !== false && !wsLanOk(norm)) { // §71: LAN 外拒否
				Toast(t('msg.ws.notlan'));
				return;
			}
			inp.value = norm;
			setWsBase(norm);
			this.cfg.WSBASE = norm;
			AppSettings.set('WSBASE', norm).catch(e => ef(e, 'room_app.wsbase'));
			Toast(t('msg.ws.set') + ' ' + getWsBase());
			draw().catch(e => ef(e, 'room_app.wsQr'));
		};
		draw().catch(e => ef(e, 'room_app.wsQr0')); // v2.5 §30: QR はデフォルト表示
		const r1 = Vw.div(box, { class: 'ir-row' });
		const bQr = Vw.btn(r1, { class: 'ir-btn' });
		Vw.sT(bQr, t('ws.btn.qr'));
		Vw.click(bQr, () => {
			draw().catch(e => ef(e, 'room_app.wsQr'));
		});
		const bScan = Vw.btn(r1, { class: 'ir-btn' });
		Vw.sT(bScan, t('ws.btn.scan'));
		Vw.click(bScan, () => this.scanFlow(raw => {
			let v = raw || '';
			if (v.startsWith(WS_PREFIX)) v = v.slice(WS_PREFIX.length);
			const n = wsNorm(v);
			if (!n) {
				Toast(t('msg.ws.bad'));
				return;
			}
			inp.value = n;
			Toast(t('msg.ws.got'));
			draw().catch(e => ef(e, 'room_app.wsQr'));
		}));
		const bAp = Vw.btn(r1, { class: 'ir-btn' });
		Vw.sT(bAp, t('ws.btn.apply'));
		Vw.click(bAp, () => {
			apply().catch(e => ef(e, 'room_app.wsApply'));
		});
		const bDef = Vw.btn(r1, { class: 'ir-btn' });
		Vw.sT(bDef, t('ws.btn.default'));
		Vw.click(bDef, () => {
			inp.value = '';
			apply().catch(e => ef(e, 'room_app.wsDefault'));
		});
	}
	async roomExists(rid) {
		if (!this.opfsOk) return false;
		try {
			return await OPFS.isEf(STORAGE.roomFile(rid));
		} catch (e) {
			return false;
		}
	}
	async readRoom(rid) {
		try {
			const ab = await OPFS.r(STORAGE.roomFile(rid));
			return ab && ab.byteLength ? JSON.parse(Y.u2s(ab)) : null;
		} catch (e) {
			return null;
		}
	}
	async doCreate({ rid, nb, nmRaw, uid, pw, xorig, mx = 0 }) {
		// 作成者は room.json に seed を保管 → session.login の初回採決不要ショートカット（§5.3/§6.2）
		const salt = AuthChallenge.saltNormal();
		const seed = await AuthChallenge.seed(pw, nb, salt, this.cfg.HASH_ROUNDS); // v2.11 §38: origin 無し
		const room = { rid, nm: nb, pw: seed, pwSalt: salt, srvOn: false, cr: uid, cg: Date.now(), xorig: !!xorig, oa: [], mx: +mx || 0 };
		await OPFS.w(STORAGE.roomFile(rid), Y.s2u(JSON.stringify(room)).buffer);
		try { // v2.20 §47: 部屋単位の鍵組と署名を OPFS に作成（クレームは QR/URL アンカーで配布）
			await this._crKeys(rid, nmRaw, uid, room.cg);
		} catch (e) {
			ef(e, 'room_app.crKeys');
			Toast(t('msg.cr.keyfail'));
		}
		const ctx = await this.openRoom({ rid, nb, room, uid, mode: 'normal' });
		ctx.plainPw = pw; // QR 表示用（平文はセッション中のみ保持）
		location.hash = encodeURIComponent(nb);
		this.view = { t: 'room', rid };
		this.activate(rid);
		const ok = await ctx.session.login({ password: pw, mode: 'normal' }).catch(e => {
			ef(e, 'room_app.createLogin');
			return false;
		});
		if (!ok) {
			this.retryBox(ctx);
			return;
		}
		Toast(t('msg.room.created') + ' ' + nmRaw);
		AppSettings.setNested('MODE.' + rid, 'normal').catch(e => ef(e, 'room_app.mode'));
		this.saveLastDef({ nm: nmRaw, uid }).catch(e => ef(e, 'room_app.lastDef')); // v2.3 §27: 次回作成の初期値
		this._qrOffer(ctx, pw); // v2.38 §66: 作成成功後 URL/パスワード QR の DL を提案
	}
	// ---- QR スキャン（§5.4: camera→error なら PNG file→text paste）----
	scanFlow(onFound) {
		const box = this.dlg(t('btn.scan'));
		Vw.add(box, 'div', { class: 'ir-mut' }).textContent = t('msg.scan.paste');
		const cam = Vw.btn(box, { class: 'ir-btn' });
		Vw.sT(cam, t('btn.scan'));
		const pv = Vw.add(box, 'div', { class: 'ir-camwrap' }); // v2.44 §81: カメラ ON 中の可視プレビュー（QR 方位確認）
		const camHint = Vw.add(box, 'div', { class: 'ir-mut ir-camhint' });
		camHint.textContent = t('scan.cam.hint');
		camHint.hidden = true;
		const done = data => {
			box._close(); // H4: dlg.close() 経由（keydown 解除+_onClose 発火）
			onFound(data);
		};
		let stop = null;
		let camWanted = false;
		// v1.3.1 H3: camera は async（Promise）。stop を確実に保持し、閉じ経路（☓/Esc/背景/done）全てで停止させる
		const camFail = () => { // §12/§5.4 フォールバック UI（§81: プレビューも下段へ）
			Vw.sS(cam, { display: 'none' });
			pv.classList.remove('ir-camon');
			camHint.hidden = true;
			Toast(t('msg.scan.cameraUnavail'));
		};
		const startCam = () => {
			if (stop || camWanted) return; // 起動済み・起動中
			camWanted = true;
			camHint.hidden = false; // v2.44 §81: 試行開始時点で案内（失敗時は camFail で再隠し）
			QRScan.camera(done, { mount: pv }).then(r => { // マウント = プレビュー枠
				if (r && r.stop) {
					stop = r.stop;
				} else {
					camWanted = false;
					camFail();
				}
			}, () => {
				camWanted = false;
				camFail();
			});
		};
		box._onClose = () => {
			if (stop) try {
				stop(); // カメラ・rAF ループの停止（getUserMedia track も qr_scan 側 stop で解放）
			} catch (e) { /* stop 失敗無視 */ }
			stop = null;
		};
		if (QRScan.canCamera()) startCam();
		else Vw.sS(cam, { display: 'none' });
		Vw.click(cam, startCam);
		const fi = Vw.ipt(box, { type: 'file', accept: 'image/*' }); // PNG/JPG ファイル復号
		Vw.change(fi, async () => {
			const f = fi.files && fi.files[0];
			if (!f) return;
			const r = await QRScan.imageFile(f);
			if (r && r.data) done(r.data);
			else Toast(t((r && r.error) || 'msg.qr.verify.fail'));
		});
		const ta = Vw.add(box, 'textarea', { placeholder: t('msg.scan.paste') });
		const okb = Vw.btn(box, { class: 'ir-btn' });
		Vw.sT(okb, t('btn.join'));
		Vw.click(okb, () => {
			const s = QRScan.text((ta.value || '').trim());
			if (s) done(s);
		});
	}
	dlg(title) { // 共通モーダル（☓ 右上・Esc・背景クリックで閉じる。bx._close で程序から閉じ可）
		const mdl = Vw.add(Vw.gB(), 'div', { class: 'ir-mdl' });
		const bx = Vw.div(mdl, { class: 'ir-mbx' });
		const hd = Vw.div(bx, { class: 'ir-mhd' });
		Vw.add(hd, 'h3').textContent = title;
		const x = Vw.btn(hd, { class: 'ir-mclose', title: t('btn.close'), 'aria-label': t('btn.close') }); // ☓ 右上（追加仕様）
		x.textContent = '✕';
		const onKey = ev => {
			if (ev.key === 'Escape') close();
		};
		const close = () => {
			Vw.rel(document, 'keydown', onKey);
			Vw.rm(mdl);
			if (bx._onClose) bx._onClose(); // 呼び出し側後始末（ビューア単一化など）
		};
		Vw.ael(document, 'keydown', onKey);
		Vw.click(x, close);
		bx._mdl = mdl;
		bx._close = close;
		Vw.click(mdl, ev => {
			if (ev.target === mdl) close();
		});
		return bx;
	}
	async autoJoin() { // §5.7 サーバーモードは起動時に room.json があれば自動ログイン
		if (!this.opfsOk) return;
		const st = (AppSettings.state && AppSettings.state.roomLogin) || {};
		for (const rid of Object.keys(st)) {
			const rl = st[rid];
			if (this.rooms.has(rid)) continue; // 退避復帰等で既にセッション済み
			if (!rl || (AppSettings.state['MODE.' + rid] || (AppSettings.state.MODE || {})[rid]) !== 'server') continue;
			const room = await this.readRoom(rid);
			if (!room || room.conflict || !(room.srvOn === true || room.srvOn === 'true')) continue; // §6.8 未許可は自動ログインしない
			try {
				const ctx = await this.openRoom({ rid, nb: room.nm, room, uid: rl.uid, mode: 'server' });
				this.activate(rid);
				const ok = await ctx.session.rejoin().catch(() => false);
				if (!ok) this.loginForm(rid, room);
			} catch (e) {
				ef(e, 'room_app.autoJoin');
			}
		}
	}
	// ---- 一時退避（追加仕様 v1.3 §15.8）----
	hibernateState() { // 退避時に暗号化保存する一時情報（平文 pw は保持しているタブのみ）
		const ctx = this.activeCtx();
		return ctx ? { rid: ctx.rid, nb: ctx.nb, uid: ctx.uid, mode: ctx.mode, pw: ctx.plainPw || '' } : { rid: '' };
	}
	hibernateSafe() { // 退避して良いか（転送/共有/モーダル操作が進行中なら延期）
		if (document.querySelector('.ir-mdl')) return false;
		for (const ctx of this.rooms.values()) {
			if (ctx._sharing) return false;
			if (ctx.transfer && (ctx.transfer.in.size || ctx.transfer.out.size)) return false;
			if (ctx.sync && ctx.sync.pumping) return false; // v2.52 §92: pumping は public getter
			if (ctx.cal && ctx.cal.fetches.size) return false; // クリック取得（ビューア）中
		}
		return true;
	}
	async tryResume(hr) { // 退避条目からの自動復帰（rejoin→ダメなら pw で login→さらにダメならログイン画面）
		if (!this.opfsOk) return false;
		const room = await this.readRoom(hr.rid);
		if (!room || room.conflict) return false;
		try {
			const nb = room.nm || hr.nb,
				mode = hr.mode || 'normal',
				ctx = await this.openRoom({ rid: hr.rid, nb, room, uid: hr.uid, mode });
			if (hr.pw) ctx.plainPw = hr.pw; // 作成者は復帰後も pw QR/C 再発行が可能（追加仕様 v1.3）
			location.hash = encodeURIComponent(nb);
			this.view = { t: 'room', rid: hr.rid };
			this.activate(hr.rid);
			let ok = await ctx.session.rejoin().catch(() => false);
			if (!ok && hr.pw) ok = await ctx.session.login({ password: hr.pw, mode, uid: hr.uid }).catch(() => false);
			if (ctx.uid !== ctx.session.uid) { // v2.63 §104: 復帰後に実際にログインした uid へアプリ側の作成者判定を合わせる（ctx と session のズレで特権が残らないようにする）
				ctx.uid = ctx.session.uid;
				ctx._keyCr = await this._crSelfCheck(ctx, ctx.room.claim);
				ctx.session.keyCr = ctx._keyCr;
			}
			if (!ok) {
				this.loginForm(hr.rid, room);
				Toast(t('msg.hiber.fail'));
			} else Toast(t('msg.hiber.ok'));
			return true;
		} catch (e) {
			ef(e, 'room_app.resume');
			return false;
		}
	}
	// ---- 部屋セッション組立て（契約 boot 節 6: RoomSession+HashStore+FileTransfer+各モジュール）----
	async openRoom({ rid, nb, room, uid, mode }) {
		if (this.rooms.has(rid)) return this.rooms.get(rid);
		const cfg = this.cfg,
			ctx = {
				rid, nb, uid, mode, title: RoomApp.unB64((room && room.nm) || nb) || rid, plainPw: '',
				room: Object.assign({ nm: nb, pw: '', pwSalt: '', srvOn: false, cr: '', cg: 0, xorig: false, oa: [], mx: 0 }, room || {}),
			};
			// v2.21 §48: 最終参加時刻（ローカル表示用。ログアウトでも保持）
		AppSettings.setState('lj.' + rid, Date.now()).catch(e => ef(e, 'room_app.lj'));
		// send は session 経由（ミラーは BC 委譲、§9.12）。生成順循環回避の遅延バインド
		ctx.transfer = new FileTransfer({ send: s => (ctx.session ? ctx.session.sendFrame(s) : false), cfg, uid, gHoldMs: mode === 'server' ? (cfg.SRV_G_HOLD_MS || 10000) : (cfg.G_HOLD_MS || 30000) });
		// Q 応答側: 本体差し出し（§9.3。コンテンツアドレス故に保持していれば供給。nf=null）
		ctx.transfer.onNeedBody = async h10 => {
			try {
				const ab = await this.store.get(h10);
				return ab || null;
			} catch (e) {
				ef(e, 'room_app.needBody ' + h10);
				return null;
			}
		};
		// v2.69 §110: nf と応答した参加者は暫く保持者から外す（同じ相手へ何度も聞かない）。
		// 既知の保持者が全員外れても総当り Q（部屋全体へ問い合わせ）で救える。失敗理由診断も残す
		ctx.transfer.onFetchFail = (h10, why) => {
			const m = /([^\s/]+): nf/.exec(String(why || ''));
			if (m && ctx.collection) ctx.collection.decline(h10, m[1]);
			ctx._lastFetchWhy = String(why || '').slice(0, 140);
		};
		ctx.transfer.onFloodHit = (h10, from) => {
			ctx._floodHit = { h: String(h10).slice(0, 8), from: String(from || ''), at: Date.now() }; // 診断: 総当りで誰から拾えたか
		};
		ctx.session = new RoomSession({ rid, room: ctx.room, uid, mode, settings: AppSettings, transfer: ctx.transfer });
		// v2.63 §104: 作成者特権の資格をセッションへ引き渡す（§57 の strict self と同一源）。鍵なし端末は false のまま
		// ＝作成者名でログインしても通常ユーザー。作成直後の doCreate では鍵を振り出した後に openRoom されるのでここで true になる
		ctx._keyCr = await this._crSelfCheck(ctx, ctx.room.claim);
		ctx.session.keyCr = ctx._keyCr;
		ctx.collection = new Collection({ rid, nameB64U: nb, uid, store: this.store, cfg, sendFrame: s => ctx.session.sendFrame(s) });
		ctx.collection.cfg.MAX_IMG_BYTES = +ctx.room.mx > 0 ? +ctx.room.mx : cfg.MAX_IMG_BYTES; // 部屋毎上限（追加仕様。C 受信で共有部側も更新）
		await ctx.collection.loadManifest();
		await ctx.collection.refreshMetas();
		ctx.collection.sweepIfNeeded( // §9.8 部屋起動スイープ（lastSweep は app_state）
			() => (AppSettings.state && AppSettings.state.lastSweep) || 0,
			() => AppSettings.setState('lastSweep', Date.now()).catch(e => ef(e, 'room_app.sweepSet'))
		).catch(e => ef(e, 'room_app.sweepRoom'));
		// v2.58 §99: OPFS 実在分の受信済み化（初期描画を塞がないよう非同期。以降は §90 の巡回で続く）
		Promise.resolve().then(() => this._heldAdopt(ctx, RoomApp.HELD_SCAN_CAP)).catch(e => ef(e, 'room_app.heldAdopt0'));
		ctx.sheet = new SheetRoom({ rid, uid, store: this.store, img: ImgProc, cfg, sendFrame: s => ctx.session.sendFrame(s), transfer: ctx.transfer });
		ctx.sheet.slices.max = mode === 'server' ? (cfg.SRV_SCACHE_MAX || 8) : (cfg.SCACHE_MAX || 64); // サーバーモード低メモリ化 v1.3
		await ctx.sheet.scan().catch(e => ef(e, 'room_app.sheetScan'));
		// 起動時: manifest→シート索引を復元（無変更なら送出なし。§9.7 オフライン再構築）
		await ctx.sheet.rebuild(ctx.collection.manifestEntries()).catch(e => ef(e, 'room_app.sheetRebuild'));
		ctx.sync = new SyncMode({ rid, uid, collection: ctx.collection, transfer: ctx.transfer, session: ctx.session, settings: AppSettings, cfg, store: this.store });
		ctx.sync.onProgress = s => { // §9.9 フッター進捗
			if (ctx.foot) Vw.sT(ctx.foot, t('lbl.sync.footer', { total: s.total, fetched: s.fetched }));
		};
		ctx.sync.onAdopt = (h10, ab) => this.keepAdopt(ctx, h10, ab); // v2.43 §80: サーバー取得分の恒久採用
		ctx.sync.start();
		ctx.offload = new OffloadMode({ uid, collection: ctx.collection, transfer: ctx.transfer, session: ctx.session, getMode: () => ctx.mode }); // v2.43 §80: サーバー委譲
		ctx.offload.onPurged = (h10, r) => {
			this.usageDirty();
			if (ctx.cal) ctx.cal.refresh();
			try {
				if (ctx.sheet) ctx.sheet.broadcastMNow(); // 自保持索引の再周知（他端末から「私の保持」を外す）
			} catch (e) {
				ef(e, 'room_app.offloadM');
			}
		};
		if (mode === 'offload') ctx.offload.scanSoon(2500); // 参加時は roster と他 M 確定待ち
		await this._creatorFlow(ctx).catch(e => ef(e, 'room_app.creatorFlow')); // v2.20 §47: 作成者クレーム検証/鍵自認（全参加経路共通）
		ctx.slices = new SliceCache(mode === 'server' ? (cfg.SRV_SCACHE_MAX || 8) : (cfg.SCACHE_MAX || 64));
		// ---- session フック（契約外・lead 結合設計: hooks 公開プロパティ）----
		ctx.session.hooks = {
			onManifest: list => {
				ctx.collection.onPeers(list); // 保持者追跡 → §5.5 グレースケール判定
				ctx.sync.onManifestUpdate(); // §9.9 未所持キュー再構築
				if (ctx.offload) ctx.offload.scanSoon(); // v2.43 §80: サーバー保持完了の検出
			},
			onM: (p, from) => ctx.sheet.onM(p, from),
			onS: (p, from) => ctx.sheet.onS(p, from),
			onT: (p, from) => ctx.sheet.onT(p, from),
			onX: (p, from) => ctx.collection.onDeleteX(p, from), // §9.5 r 除去
			onJ: (p, from) => { ctx.sync.onManifestUpdate(); if (ctx.offload) ctx.offload.scanSoon(1500); }, // v2.43 §80: md(roster) 変化でも再走査
			onB: (p, from) => ctx.cal && ctx.cal.refresh(),
		};
		// 現行 room_session は M/S/T/X を session.onFrame(p, from, rid) で配線（J/B/C・Q/H/A/G/~chunk は session 内部）。
		// M は同一 gen のページ連投（§7.4）のため、uid 単位でバースト蓄積してから onManifest を 1 回通す。
		const syncRebuildSoon = () => {
			if (ctx._srT) clearTimeout(ctx._srT);
			ctx._srT = setTimeout(() => {
				ctx._srT = 0;
				try { ctx.sync.onManifestUpdate(); } catch (e) { ef(e, 'room_app.syncRebuild'); }
			}, 250);
		};
		ctx.peerMap = new Map(); // h10 -> {uid, idx, cell}（§7.4 sid/p。他端末シートからのサムネイル索引）
		ctx._mBuf = new Map();
		ctx._mTmr = null;
		ctx.attachThumb = it => {
			if (!it || it.thumb) return it;
			const own = ctx.sheet && ctx.sheet.placed && ctx.sheet.placed.get(it.h10);
			let src = own || ctx.peerMap.get(it.h10);
			// v2.53 §94: 対方のサムネイル保持者が不参加なら添付しない=遠隔スライス待ちを解除し、
			// 表示時にローカル生成（bodyOf → OPFS bodies/<h10> をハッシュ一発直取得）で落とす。
			// 本体も無ければ従来どおり空白（参加者が戻れば participants→setItems で復元）。
			if (src && !own && !ctx.collection.online.has(src.uid)) src = null;
			if (src && src.idx != null) it.thumb = { uid: src.uid, idx: src.idx, cell: src.p != null ? src.p : src.cell };
			return it;
		};
		ctx.setItems = () => {
			if (ctx.cal) {
				let its = ctx.collection.roomItems().map(c => ctx.collection.viewEnrich(c)).map(ctx.attachThumb); // v2.24 §51
				if (ctx._tgHashes) its = its.filter(x => ctx._tgHashes.has(x.h10)); // v2.25 §52: タグ絞り込み（索引テーブル準拠）
				ctx.cal.setItems(its);
			}
			if (ctx._tgSkip) ctx._tgSkip = false;
			else this._tagSync(ctx); // v2.25 §52: タグテーブル更新（デバウンス。フィルタ適用由来はスキップ）
		};
		// v2.50 §90: 自らが本体を保持する画像のサムネイル（collage 入力）を定期点検し、
		// 欠けているものを 1 回 3 件ずつ生成・積む。thumb はメモリ常駐（sheet.thumbs）で、
		// 再読込や生成漏れ後は本体所持でも空白/都度生成のままになりうるため。
		// 未所持（サーバー/offload 分）は対象外。1 回の巡回は最大 60 項目（游標で分散）。
		ctx._tscI = 0;
		ctx.thumbScan = async () => {
			if (ctx.dead || (ctx.cal && ctx.cal.dead) || !ctx.sheet || !ctx.collection) return 0;
			await this._heldAdopt(ctx, RoomApp.HELD_TICK_CAP).catch(e => ef(e, 'room_app.heldAdoptT')); // v2.58 §99: 本体実在分の受信済み化を継続（游標で続きを見る）
			const its = ctx.collection.manifest || []; // 10 万規模で roomItems() 確保は重いため manifest 直巡回（d=ゴミ箱フラグ込み）
			const n = its.length;
			if (!n) return 0;
			const BATCH = RoomApp.THUMB_BATCH,
				WALK = 60;
			let made = 0,
				walk = 0;
			while (walk < WALK && made < BATCH) {
				const it = its[ctx._tscI % n];
				ctx._tscI = (ctx._tscI + 1) % n;
				walk++;
				if (!it || it.d || ctx.sheet.thumbs.has(it.h)) continue;
				const body = await this.bodyOf(it.h); // 未取得（サーバー保持/offload）は null → スキップ
				if (!body) continue;
				try {
					const tb = await ImgProc.thumb(body, this.cfg.THUMB_BASE_PX || 128);
					if (tb) {
						ctx.sheet.setThumb(it.h, tb);
						made++;
					}
				} catch (e) {
					ef(e, 'room_app.thumbScan');
				}
			}
			if (made && n <= 5000) {
				// rebuild/setItems は manifest 全体 O(n)。10 万規模で 15 秒ごとに走らせると
				// 重負のため上限付き。大規模では再生成した thumb はメモリに積まれ、
				// 次の共有/部屋操作時の rebuild（§19 末尾処理）でまとめて束ねられる。
				await ctx.sheet.rebuild(ctx.collection.manifestEntries()); // placed/slice 再生成+送出（§9.2 の末尾処理と同形）
				ctx.setItems(); // 添付索引（attachThumb）の更新
			}
			return made;
		};
		ctx._tscT = setInterval(() => {
			ctx.thumbScan().catch(e => ef(e, 'room_app.thumbScanT'));
		}, RoomApp.THUMB_SCAN_MS);
		// v2.52 §92: §66 サムネイル交換の機能スライス（要求/応答を 1 台帳で共有）
		ctx.thumbPull = new ThumbPull({
			collection: ctx.collection,
			sheet: ctx.sheet,
			session: ctx.session,
			cfg: this.cfg,
			setItems: () => ctx.setItems(),
			toast: m => Toast(m),
			err: (e, tag) => ef(e, tag),
		});
		ctx._ingests = []; // M からの meta 取り込み（§9.4: 未所持でも meta は全員で共有→表示・sync 対象）
		ctx._ingestMeta = async e => {
			try {
				const m = await this.store.metaGet(e.h);
				if (!m) {
					const o = { h: e.h, n: e.n, r: e.r || [nb], u: e.u, ts: e.ts, t: e.t, l: e.l, s: e.s, c: e.c, d: null };
					if (Array.isArray(e.tg) && e.tg.length) o.tg = e.tg.slice(0, 16); // v2.19 §46
					await this.store.metaPut(o);
				} else {
					let ch = false;
					if (!(m.r || []).includes(nb)) { (m.r = m.r || []).push(nb); ch = true; } // §9.5 部屋横断: r マージ
					if (Array.isArray(e.tg) && e.tg.length) { // v2.19 §46: タグは加算マージ（union・16 個上限）
						const cur = Array.isArray(m.tg) ? m.tg : (m.tg = []);
						for (const x of e.tg) {
							const tgx = Collection.normTag(x);
							if (tgx && !cur.includes(tgx) && cur.length < 16) { cur.push(tgx); ch = true; }
						}
					}
					if (ch) await this.store.metaPut(m);
				}
			} catch (er) {
				ef(er, 'room_app.ingest ' + e.h);
			}
		};
		ctx.session.onFrame = (p, from) => {
			const hk = ctx.session.hooks;
			if (!hk) return;
			if (p.ir === IR.M) {
				const muid = p.uid || from;
				if (muid && muid !== ctx.session.uid) {
					const buf = ctx._mBuf.get(muid) || { entries: [] };
					for (const e of p.m || []) {
						if (!e || !e.h) continue;
						buf.entries.push(e);
						ctx._ingests.push(ctx._ingestMeta(e));
						const a = String(e.sid || '').split('.');
						if (a.length === 3) ctx.peerMap.set(e.h, { uid: a[1], idx: Number(a[2]), cell: e.p || 0 });
					}
					ctx._mBuf.set(muid, buf);
					clearTimeout(ctx._mTmr);
					ctx._mTmr = setTimeout(async () => {
						const list = [];
						for (const [u, b] of ctx._mBuf) list.push({ uid: u, entries: b.entries });
						ctx._mBuf.clear();
						await Promise.allSettled(ctx._ingests);
						ctx._ingests = [];
						hk.onManifest(list);
						ctx.collection.refreshMetas().then(() => {
							ctx.setItems();
							if (ctx.offload) ctx.offload.scanSoon(); // v2.43 §80: meta 確定後に委譲再評価
							syncRebuildSoon(); // v2.43 §80 修正: meta 反映後にもう一度キュー再構築（onManifestUpdate→自動 pump）
						}).catch(e2 => ef(e2, 'room_app.refreshMetas'));
					}, 400);
				}
				hk.onM(p, from);
			} else if (p.ir === IR.S) hk.onS(p, from);
			else if (p.ir === IR.T) hk.onT(p, from);
			else if (p.ir === IR.X) hk.onX(p, from);
			else if (p.ir === IR.J) {
				hk.onJ(p, from);
				// 新規参加者へ自保持索引を再周知（§9.4。1〜4s 遅延で送信中の M と間引く）
				if (!p.to && p.uid !== ctx.session.uid)
					setTimeout(() => {
						try {
							ctx.sheet.broadcastMNow();
						} catch (e) {
							ef(e, 'room_app.renotify');
						}
					}, 1000 + Math.random() * 3000);
			} else if (p.ir === IR.B) hk.onB(p, from);
			else if (p.ir === IR.TG) this._onTG(ctx, p, from).catch(e => ef(e, 'room_app.TG')); // v2.19 §46
			else if (p.ir === IR.TY) this._onTY(ctx, p).catch(e => ef(e, 'room_app.TY')); // v2.27 §54
			else if (p.ir === IR.P) this._onThumb(ctx, p, from).catch(e => ef(e, 'room_app.thumbP')); // v2.38 §66
		};
		// ---- セッションイベント（§12 Toast/強制ログアウト）----
		ctx.session.on('open', () => {
			if (ctx._offT) {
				clearTimeout(ctx._offT); // §108: 短時間の切断で通知を出さないように取り消す
				ctx._offT = null;
			}
			if (this._busy && this._busy.rid === rid && ctx._loginPend) this.busyStep('busy.auth'); // §108
			this.renderTabs();
			this.paintAuthWait(ctx); // v2.55 §96: 再接続で採決待ちに戻る状態を示す
			if (ctx.cal) ctx.cal.refresh();
		});
		ctx.session.on('close', d => {
			this.renderTabs();
			this.paintAuthWait(ctx); // v2.55 §96: 切断中は帯を引っ込める（offline 継続は §9.7）
			// §108: Wi-Fi 実環境では切断→再接続を数十秒おきに繰り返すことがある。毎回「オフラインです」を
			// 出すと何が起きたか読めないので、3.5 秒以上 offline が続いたときだけ通知する
			if (d && d.unreach) Toast(t('msg.offline') + t('msg.ws.unreach')); // v2.29 §56: 初回から接続不能
			else if (!ctx._offT)
				ctx._offT = setTimeout(() => {
					ctx._offT = null;
					if (!(ctx.session.state || {}).online) Toast(t('msg.offline'));
				}, 3500);
		});
		ctx.session.on('reconn', () => this.renderTabs()); // §108: 「再接続中 n」に更新
		ctx.session.on('recovered', pl => {
			// §108: 切断から数秒以上経って戻ったことだけ伝える（一瞬の再接続は無音）
			if (ctx._offT) {
				clearTimeout(ctx._offT);
				ctx._offT = null;
			}
			Toast(t('msg.ws.recovered') + ' ' + (((pl && pl.down) || 0) / 1000).toFixed(1) + 's');
		});
		ctx.session.on('overs', pl => {
			// v2.68 §109: 1 フレームが大きすぎて送らなかった（送ると接続そのものが飛ぶ）。
			// 黙って捨てると「なぜか反映されない」になるので、10 秒に 1 回だけ表示する
			if (ctx._oversAt && Date.now() - ctx._oversAt < 10000) return;
			ctx._oversAt = Date.now();
			Toast(t('msg.ws.overs') + ' (' + ((pl && pl.len) || 0) + 'B)');
		});
		ctx.session.on('authOk', () => {
			this.usageDirty();
			this.renderTabs();
			this._paintSelf(ctx); // v2.30 §57: 厳格 self 再評価（バッジと作成者設定ボタン）
			if (this.crSelf(ctx)) this.pushC(ctx).catch(() => {}); // v2.63 §104: 鍵自認端末のみ（同名の鍵なしログインは配信しない） // 追加仕様: 作成者は設定(mx 等)を再配信（cg 同一分は受信側で無視・新規参加者は採用）
			if (ctx.sheet) ctx.sheet.broadcastMNow(); // §9.4 自保持索引の周知
			if (ctx.offload) ctx.offload.scanSoon(2000); // v2.43 §80
			setTimeout(() => { try { this._tagAsk(ctx); } catch (e) { ef(e, 'room_app.tagAsk'); } }, 1500 + Math.random() * 1500); // v2.19 §46: 同期時に部屋タグ登録表を取得（遅延で参加直後の roster 確定を待つ）
			ctx.setItems();
			if (this.active === rid) this.renderRoom(rid);
			else this.paintAuthWait(ctx); // v2.55 §96: 認証完了で採決待ち帯を外す（非表示部屋の分）
		});
		ctx.session.on('authFail', reason => {
			Toast(t(reason || 'msg.auth.fail')); // §12
			this.paintAuthWait(ctx); // v2.55 §96: 採決不 OK は retryBox（§34）が本文を差し替えるまでの間も帯を出さない
		});
		ctx.session.on('roomUpdate', r => { // C 反映を ctx.room（共有側）へ同期（追加仕様: mx/srvOn）
			Object.assign(ctx.room, r);
			ctx.collection.cfg.MAX_IMG_BYTES = +ctx.room.mx > 0 ? +ctx.room.mx : this.cfg.MAX_IMG_BYTES;
			this.renderTabs();
			if (ctx._zone) ctx._zone.classList.toggle('ir-srvon', r && (r.srvOn === true || r.srvOn === 'true')); // v2.2 §26: 同期ゾーンの枠線/色をライブ反映
		});
		ctx.session.on('participants', list => {
			const uids = (list || []).map(x => x.uid),
				cur = new Set(uids);
			// v2.71 §112: 一覧から消えた参加者の保持情報をこの場で捨てる。peerHolds /
			// holdersEver / シート索引が残っている間、その幽霊は online 保持者として Q の
			// 標的になり（または総当りの応答待ちになり）、取得が遅延・失敗する。
			for (const uid of ctx._parts || []) if (!cur.has(uid) && uid !== ctx.session.uid) {
				ctx.collection.forgetPeer(uid);
				ctx.sheet.forgetPeer(uid);
				if (ctx.cal) ctx.cal.dropSlices(uid, undefined);
			}
			ctx._parts = cur;
			if (ctx.paintParts) ctx.paintParts(list); // v2.71 §112: 軽いバッジ列を先に描く（重い再計算で遅らせない）
			ctx.collection.setOnline(uids);
			if (ctx._prT) clearTimeout(ctx._prT); // v2.71 §112: M ページ毎の連発で setItems 全再計算が走っていた
			ctx._prT = setTimeout(() => {
				ctx._prT = 0;
				if (ctx.dead) return;
				ctx.setItems(); // v2.53 §94: 参加/退出で添付索引を再計算（不参加解除↔遠隔復帰）
				if (ctx.cal) ctx.cal.refresh(); // 保持者不在グレースケール
			}, 60);
			if (ctx.offload) ctx.offload.scanSoon(1500); // v2.43 §80: サーバー参加/離脱で再評価
			const lw = ctx.session.lastWarn;
			if (lw && !ctx.warned) { // §6.6/§8.3 警告表示
				ctx.warned = true;
				Toast(t(lw.type === 'xorig' ? 'msg.xorig.mismatch' : 'msg.conflict.blocked'));
			}
		});
		ctx.session.on('crLearn', () => { // v2.63 §104: 作成者名を初めて知った時点での表記更新（移譲 Toast は出さない）
			this._paintSelf(ctx);
			this.paintCr(ctx);
		});
		ctx.session.on('cr', pl => { // v2.23 §50: 作成者移譲の受信反映（ヘッダバッジ/サブタブの作り直し）
			if (ctx._crInfo) {
				ctx._crInfo.cr = pl.cr;
				this._paintSelf(ctx); // v2.30 §57: 移譲後も鍵所持+再計算一致でのみ self
			}
			this.paintCr(ctx);
			this.renderRoom(rid);
			Toast(t('msg.key.crchanged'));
		});
		ctx.session.on('crChange', pl => { // v2.62 §103: 作成者交代の可視化（証明なしの宣言は採用していない）
			const who = (pl && pl.to) || '';
			if (pl && pl.proven) {
				ctx._crNote = { txt: t('msg.cr.proven') + ' ' + who, at: Date.now() };
				Toast(t('msg.cr.proven') + ' ' + who);
			} else {
				// 未確認の宣言は採用していないので、uid を文末に足して読みにくくしない（履歴の uid は部屋タブ横の cr 表記で確認できる）
				ctx._crNote = { txt: t('msg.cr.unproven'), at: Date.now(), bad: true, by: who, cg: pl && pl.cg };
				Toast(t('msg.cr.unproven'));
			}
			this.renderTabs();
		});
		ctx.session.on('conflict', () => { // §6.9 部屋再作成
			this.forcedMsg = 'msg.conflict.blocked';
			this.forcedLogout(rid);
		});
		ctx.session.on('srvOff', () => { // §6.8 強制ログアウト・自動再参加しない
			this.forcedMsg = 'msg.srv.kicked';
			this.forcedLogout(rid);
		});
		ctx.session.on('certHint', () => Toast(t('msg.ws.cert'))); // v2.42 §71: 初回 wss 失敗→証明書信頼案内
		ctx.session.on('monthExpire', () => { // §6.7 UTC 月境界
			this.forcedMsg = 'msg.month.expire';
			this.forcedLogout(rid);
		});
		ctx.session.on('mirror', () => this.renderTabs()); // §9.12 ミラータブ
		ctx.session.on('takeover', () => this.renderTabs()); // セッション権継承
		ctx.collection.on('changed', ev => {
			this.usageDirty(); // §9.11 画像変更イベント
			// v2.70 §111: manifest が自房で変わったとき、シート再生成＋M 再周知を
			// 15 秒点検（thumbScan）や UI アップロード経路に頼っていた。API 直接 share などでは
			// 対方に永く届かず、サムネイルが空白/遅延する要因になっていたためここで起こす。
			// 大規模（§90 と同じ 5000 上限）では従来どおり点検に任せて O(n) を乱発しない。
			const ch = ev && (ev.added && ev.added.length || ev.removed && ev.removed.length);
			if (ch && ctx.sheet && ctx.collection.manifest.length <= 5000) {
				if (ctx._mrbT) clearTimeout(ctx._mrbT);
				ctx._mrbT = setTimeout(() => {
					ctx._mrbT = 0;
					if (ctx.dead || !ctx.sheet) return;
					ctx.sheet.rebuild(ctx.collection.manifestEntries())
						.catch(e => ef(e, 'room_app.mrb'))
						.then(() => {
							if (!ctx.dead && this.active === ctx.rid && ctx.cal) ctx.setItems();
						});
				}, 300);
			}
			if (ctx.cal) ctx.setItems();
		});
		ctx.sheet.on('sheets', (uid, idx) => {
			this.usageDirty();
			if (ctx.cal) ctx.cal.dropSlices(uid, idx); // v2.54 §95: soft 反映ではスライスの再交換分を明示的に無効化（旧 data:URL の取り下げ）
			ctx.setItems(); // 相手シート到着でサムネイル再生成（§9.2）
		});
		this.rooms.set(rid, ctx);
		return ctx;
	}
	// v2.58 §99: OPFS に本体が存在する項目は自動的に受信済みへ（manifest 採用=保持者化）。
	// ビューアの自動保存（§9.2）・一括 DL（§9.10）・同期モードの自動取得で bodies/<h10> に残っても
	// manifest 未採用のままなら「未取得」扱いで再取得され、サムネイルも body 生成に落ち続ける（spec §9.9）。
	// metas ∖ mset を上限付きで巡回し、bodies 実在分だけ adopt する。only 指定時はその h10 だけを見る。
	async _heldAdopt(ctx, cap = RoomApp.HELD_SCAN_CAP, only = null) {
		if (!ctx || ctx.dead || !ctx.collection || !this.store) return 0;
		if (!RoomApp.HELD_MODES.includes(ctx.mode)) return 0; // v2.58 §99: normal/offload では採用しない（§41）
		const c = ctx.collection;
		let hs = [];
		if (Array.isArray(only)) hs = only.filter(h => h && !c.mset.has(h) && !c.isTrashed(h));
		else {
			// 游標は ctx._heldCur（metas 増加で再生成）。cap 内だけ進め、次巡回で続きを見る
			if (!ctx._heldCur || ctx._heldCur.n !== c.metas.size) ctx._heldCur = { keys: Array.from(c.metas.keys()), i: 0, n: c.metas.size };
			const cur = ctx._heldCur,
				lim = cap > 0 ? cap : cur.keys.length;
			for (let k = 0; k < lim && k < cur.keys.length; k++) {
				const h = cur.keys[cur.i];
				cur.i = (cur.i + 1) % (cur.keys.length || 1);
				if (!h || c.mset.has(h) || c.isTrashed(h)) continue;
				hs.push(h);
			}
		}
		if (!hs.length) return 0;
		let n = 0;
		for (const h of hs) {
			let held = false;
			try {
				held = await this.store.has(h); // bodies/<h>（HashStore.has。get と違い isEf 確認済み）
			} catch (e) {
				ef(e, 'room_app.heldHas');
			}
			if (!held) continue;
			const meta = c.metas.get(h) || (await this.store.metaGet(h));
			if (meta && c.adopt(meta)) n++; // §9.4 拡散: 保存した時点で保持者
		}
		if (!n) return 0;
		await c.saveManifest().catch(e => ef(e, 'room_app.heldSave')); // §19 manifest 永続化
		if (ctx.sheet) await ctx.sheet.rebuild(c.manifestEntries()).catch(e => ef(e, 'room_app.heldRebuild')); // 自保持索引の再周知（§9.2）
		if (typeof ctx.setItems === 'function' && this.active === ctx.rid) ctx.setItems(); // サムネイル添付を local 経路へ
		this.usageDirty();
		if (ctx.sync) ctx.sync.onManifestUpdate(); // 未取得キューから外す（§9.9）
		return n;
	}
	// v2.13 §40: 取得保持モード — 本文取得完了で OPFS 永続化+manifest 採用（自が保持者化: 以降ローカル優先・他機へも供給可）。
	// v2.14 §41: ab=null は「本文は既にローカル」（ビューア自動保存分などの manifest 採用のみ）。mset 既存は no-op
	async keepAdopt(ctx, h10, ab) {
		try {
			if (!RoomApp.HELD_MODES.includes(ctx.mode)) return; // v2.58 §99: 保持者化は keep/sync/server のみ（§41・normalNoAdopt）
			if (ctx.collection.mset.has(h10)) return;
			if (ab) {
				await this.store.put(ab);
				this.usageDirty();
			}
			const meta = ctx.collection.metas.get(h10) || await this.store.metaGet(h10);
			if (meta && ctx.collection.adopt(meta)) {
				await ctx.collection.saveManifest();
				await ctx.sheet.rebuild(ctx.collection.manifestEntries()); // 変更シートのみ queueBroadcast（§8.6 スロットル）
			}
		} catch (e) {
			ef(e, 'room_app.keepAdopt');
		}
	}
	bodyOf(h10) { // RoomCalendar img.bodyOf 注入（未取得は undefined → 空白）
		return this.store.get(h10).then(ab => (ab ? ImgProc.ab2blob(ab) : null)).catch(() => null);
	}
	activate(rid) {
		this.active = rid;
		this.renderRoom(rid);
	}
	// ---- 部屋ビュー（§5.2: 参加者バー/共有部/カレンダー/フッター）----
	async renderRoom(rid) {
		const ctx = this.rooms.get(rid);
		if (!ctx) {
			this.home();
			return;
		}
		this.view = { t: 'room', rid };
		Vw.rc(this.main);
		this.renderTabs();
		// 参加者バッジ列（部屋名下・参加時刻昇順・サーバーモード参加者に S マーク。追加仕様）
		const pr = Vw.div(this.main, { class: 'ir-parts' });
		Vw.add(pr, 'span', { class: 'ir-parts-lbl' }).textContent = t('lbl.participants');
		ctx.partsEl = Vw.div(pr, { class: 'ir-row' });
		this.paintCr(ctx); // v2.20 §47: 作成者表示（クレーム検証済み/自機署名一致）
		if (ctx._crInfo && ctx.room.cr === ctx.uid && !ctx._crInfo.self) this._paintSelf(ctx); // v2.30 §57: 鍵自認の遅到再評価（badge/設定ボタン）
		ctx.paintParts = list => {
			Vw.rc(ctx.partsEl);
			const ps = (list || ctx.session.state.participants || []).slice().sort((a, b) => (a.t || 0) - (b.t || 0));
			for (const pt of ps) {
				const b = Vw.add(ctx.partsEl, 'span', { class: 'ir-pbadge' + (pt.uid === ctx.uid ? ' me' : '') });
				Vw.add(b, 'span').textContent = pt.uid;
				if (pt.md === 'server') Badge(b, 'ir-ps', 'S');
				if (ctx.room.cr && pt.uid === ctx.room.cr) Badge(b, 'ir-pc', '\u{1F451}'); // v2.33 §60: 作成者バッジ（参加者列の中で明示）
				const tm = Vw.add(b, 'span', { class: 'ir-ptm' }); // v2.34 §61: クリックで参加時刻（別背景）をバッジ内に切り替え表示。再クリックで元へ
				tm.textContent = (pt.t ? new Date(pt.t).toLocaleString() : '?') + (ctx.room.cr && pt.uid === ctx.room.cr ? ' · ' + I18N.t('lbl.cr.role') : '');
				Vw.ael(b, 'click', () => b.classList.toggle('showt'));
				b.title = t('lbl.part.join') + ': ' + (pt.t ? new Date(pt.t).toLocaleString() + ' (' + pt.t + ')' : '?');
			}
		};
		ctx.paintParts();
		// v2.55 §96: online だが未認証（採決応答待ち）の部屋は使える見た目になり、失敗が下流でしか
		// 表面化しない。状態を明示する帯を置く（認証完了で消える／不 OK は retryBox が本文を差し替える）
		ctx.authWait = Vw.div(this.main, { class: 'ir-authwait' });
		this.paintAuthWait(ctx);
		// 作成者専用サブタブ: 画像 ⇄ URL QR ⇄ パスワード QR（追加仕様・作成者のみ表示）
		if (this.crSelf(ctx)) { // v2.63 §104: 鍵を持たない作成者名ログインには QR 系（部屋パスワードを表示し得る）を出さない
			const st = Vw.div(this.main, { class: 'ir-subtabs' });
			for (const [k, key] of [['imgs', 'tab.view.imgs'], ['qrurl', 'tab.view.qrurl'], ['qrpw', 'tab.view.qrpw']]) {
				const b = Vw.btn(st, { class: 'ir-subtab' + ((ctx.sub || 'imgs') === k ? ' on' : '') });
				Vw.sT(b, t(key));
				Vw.click(b, () => {
					ctx.sub = k;
					this.renderRoom(rid);
				});
			}
			if (ctx.sub && ctx.sub !== 'imgs') {
				this.qrPanel(ctx);
				return;
			}
		}
		if (ctx.mode === 'server') this.urlQrBlock(ctx); // サーバーモードは URL QR 常時表示（追加仕様）
		// 同期ゾーン（v2.2 §26: 同期モード時は共有欄〜カレンダーを枠線で囲み色を変える）
		const srv = ctx.room.srvOn === true || ctx.room.srvOn === 'true';
		const zone = Vw.div(this.main, { class: 'ir-seczone' + (srv ? ' ir-srvon' : '') });
		ctx._zone = zone;
		// 共有部（§9.1: ファイル input → share → setThumb → rebuild → M broadcast[スロットル]）
		const sb = Vw.div(zone, { class: 'ir-sec' });
		const up = Vw.div(sb, { class: 'ir-uparea' }); // v2.3 §27: 明色は画像登録エリアのみ
		const fi = Vw.ipt(up, { type: 'file', accept: 'image/*', multiple: 'multiple' });
		Vw.aC(fi, 'ir-file');
		Vw.change(fi, async () => {
			const files = Array.prototype.slice.call(fi.files || []);
			if (!files.length) return;
			fi.disabled = true;
			ctx._sharing = true; // 退避の安全点判定（転送中はリロードしない）
			// v2.48 §88: 複数枚登録は全共有完了後にサムネイル更新・同期処理を 1 回
			let batched = false; // finally から見えるスコープで宣言（try 内だと ReferenceError）
			try {
				let shared = 0;
				// 部屋毎アップロード上限（追加仕様: C 配信で最新化）
				ctx.collection.cfg.MAX_IMG_BYTES = +ctx.room.mx > 0 ? +ctx.room.mx : this.cfg.MAX_IMG_BYTES;
				// §17 大きな画像・形式ポリシー（v1.4）: 非対応形式は即お断り。256MB 超確実も即お断り。
				// 上限超（既定 10MB）は JPEG 縮小変換での共有を確認。
				const MX_HARD = 256 * 1048576;
				try {
					ctx.collection.beginBatch();
					batched = true;
				} catch (e) {
					ef(e, 'room_app.beginBatch');
				}
				const OKM = { 'image/png': 1, 'image/jpeg': 1, 'image/webp': 1, 'image/gif': 1, 'image/bmp': 1, 'image/avif': 1 };
				for (const f of files) {
					const mx = ctx.collection.cfg.MAX_IMG_BYTES;
					let use = f;
					if (!OKM[(f.type || '').toLowerCase()]) {
						Toast(t('msg.share.unsupported', { name: f.name })); // ブラウザ非対応形式 → 上記以前にお断り
						continue;
					}
					if (f.size > MX_HARD) {
						Toast(t('msg.share.tooBig'));
						continue;
					}
					if (f.size > mx) {
						let d = null;
						try {
							d = ImgProc.sniffDims(new Uint8Array(await f.slice(0, 65536).arrayBuffer()), (f.type || '').toLowerCase());
						} catch (e) { /* ヘッダ読めぬものはデコードテストへ委ねる */ }
						if (d && d.w > 0 && d.h > 0 && d.w * d.h * 4 > MX_HARD) {
							Toast(t('msg.share.tooBig')); // デコードで 256MB を明らかに超える寸法 → お断り
							continue;
						}
						if (!window.confirm(t('msg.share.over', { name: f.name, mb: (f.size / 1048576).toFixed(1), lim: Math.round(mx / 1048576) }))) continue;
						const s = await ImgProc.shrink(f); // 縮小+JPEG 再圧縮（失敗=実質非対応）
						if (!s) {
							Toast(t('msg.share.unsupported', { name: f.name }));
							continue;
						}
						use = new File([s.blob], f.name.replace(/\.[^.]*$/, '') + '.jpg', { type: 'image/jpeg' });
					}
					const r = await ctx.collection.share(use, { name: use.name, mime: use.type, defer: true }); // 一括: manifest 保存は末尾 1 回
					if (r.error === 'tooBig') Toast(t('msg.share.tooBig', { limit: Math.round((+ctx.room.mx > 0 ? +ctx.room.mx : this.cfg.MAX_IMG_BYTES) / 1048576) })); // §11 上限（部屋 mx）
					else if (r.error) Toast(t('msg.share.fail'));
					else if (!r.newEntry) { // v2.36 §63: 既に登録済み（同一部屋に再投稿）→ 注意報示 + サムネ 3 秒間志さプ点滅
						Toast(t('msg.dup'));
						for (const th of document.querySelectorAll('.ir-thumb[data-h10="' + r.h10 + '"]')) {
							th.classList.add('ir-dup');
							setTimeout(() => th.classList.remove('ir-dup'), 3200);
						}
					} else {
						shared++;
						try {
							ctx.sheet.setThumb(r.h10, await ImgProc.thumb(use, this.cfg.THUMB_BASE_PX || 128)); // §9.2 コマ（v1.6 §20: 基準 128 contain）
						} catch (e) {
							ef(e, 'room_app.thumb');
						}
					}
				}
				if (shared) {
					await ctx.collection.saveManifest(); // v1.5 §19: 一括共有の manifest 確定（差分行の一括追記）
					await ctx.sheet.rebuild(ctx.collection.manifestEntries()); // 変更シートのみ queueBroadcast→スロットル送出（§8.6）
					Toast(t('msg.share.ok'));
				}
			} catch (e) {
				ef(e, 'room_app.share');
				Toast(t('msg.share.fail'));
			} finally {
				if (batched) ctx.collection.endBatch(); // §88: 全経路で確実に解く（合成 'changed' 発火）
			}
			ctx._sharing = false;
			fi.value = '';
			fi.disabled = false;
		});
		// カレンダー（§5.5。RoomCalendar が窓制御・grayscale・progress 内蔵）
		// v2.0 §24: 日/週/月とサムネサイズはサムネ下のタブ行へ統合（上部ピッカー/モード行は廃止）
		const szBtns = [];
		const mkSzPick = host => {
			const l = Vw.add(host, 'span', { class: 'ir-mut' });
			Vw.sT(l, t('lbl.thumb.size'));
			Vw.sS(l, { margin: '0 6px 0 2px' });
			for (const v of this.cfg.THUMB_OPTS || [32, 64, 96, 128]) {
				const b = Vw.btn(host, { class: 'ir-btn ir-tsz' });
				Vw.sT(b, String(v));
				Vw.tC(b, 'on', v === this.cfg.THUMB_PX);
				Vw.click(b, () => applySz(v));
				szBtns.push([v, b]);
			}
		};
		const applySz = v => {
			this.cfg.THUMB_PX = v;
			this.setCssVars();
			for (const [val, b] of szBtns) Vw.tC(b, 'on', val === v);
			if (ctx.cal) ctx.cal.setThumbPx(v);
			if (this.opfsOk) AppSettings.set('THUMB_PX', v).catch(() => {}); // 永続（次回起動時も同サイズ）
		};
		// v2.25 §52: タグ絞り込み行（IndexedDB のタグ表に基づく。タグ無しでは非表示）
		ctx.tfr = Vw.div(zone, { class: 'ir-tfilter' });
		this._tagPaintFilter(ctx);
		const calHost = Vw.div(zone, {});
		if (!ctx.cal) {
			ctx.cal = new RoomCalendar({ parent: calHost, cfg: this.cfg, collection: ctx.collection, slices: { slicesOf: (u, i, o) => ctx.sheet.slicesOf(u, i, o), thumbOf: h => ctx.sheet.thumbOf(h), setThumb: (h, b) => ctx.sheet.setThumb(h, b) }, // v2.70 §111: 中断（stop）と 128px thumb 使い回しのため slices はアダプタ
			transfer: ctx.transfer, img: { bodyOf: h10 => this.bodyOf(h10) }, keep: ctx.mode === 'keep', afterBody: (h10, ab) => this.keepAdopt(ctx, h10, ab),
				// v2.24 §51: 表示トグル/列設定の永続（ブラウザ保存・全部屋共通）と表示設定ダイアログ
			onCfg: (k, v) => {
					this.cfg[k] = v;
					AppSettings.setNested(k, v).catch(e => ef(e, `room_app.cfgPersist.${k}`));
				},
				onCfgDlg: () => this.viewCfgForm()
			});
			ctx.cal.online = () => { const s = ctx.session && ctx.session.state; return !!(s && s.online && s.authed); }; // v2.21 §48: 接続断で fetch 禁止（表示は OPFS 実在分のみ）
			ctx.cal.sc.max = ctx.mode === 'server' ? (this.cfg.SRV_SCACHE_MAX || 8) : (this.cfg.SCACHE_MAX || 64); // サーバーモード低メモリ化 v1.3
			ctx.cal.onBody = (h10, blob) => this.viewer(h10, blob); // §5.4 ビューア橋渡し
			if (!ctx.cal.listOn) ctx.cal.setMode(this.cfg.CAL_VIEW || 'month'); // v2.24 §51: 復元されたリストモードを踏まない
		} else calHost.appendChild(ctx.cal.root);
		ctx.setItems();
		ctx.cal.refresh();
		const ctrl = Vw.div(this.main, { class: 'ir-ctrlbar' }); // v2.1 §25: 日週月&サムネサイズを左下固定（スマホでも常時表示）
		const btmTab = Vw.div(ctrl, { class: 'ir-calbar' }); // v2.0 §24: 日/週/月タブ（v2.1 で左下固定バー内）
		if (ctx.cal.bar) btmTab.appendChild(ctx.cal.bar); // RoomCalendar のバーを下部へ統合（ハンドラ/on 同期は要素ごと移動）
		ctx.cal.onModeRequest(m => {
			this.cfg.CAL_VIEW = m; // モード永続化（v2.52 §92: ボタン private 直配線の代わりに公式 API）
		});
		const btm = Vw.div(ctrl, { class: 'ir-row ir-botrow' }); // サムネサイズはタブの次の行（§24: 行高ギリギリ・行間 1px）
		mkSzPick(btm);
		// フッター（同期モード時のみ、§9.9）
		ctx.foot = Vw.add(this.main, 'div', { class: 'ir-mut' });
		Vw.sS(ctx.foot, { display: ctx.sync.enabled ? '' : 'none' });
		Vw.sT(ctx.foot, t('lbl.sync.footer', { total: 0, fetched: 0 }));
		if (ctx.mode === 'server') this.serverPanel(ctx); // §5.7
	}

	async serverPanel(ctx) {
		const s = Vw.div(this.main, { class: 'ir-sec' });
		Vw.add(s, 'h4').textContent = t('lbl.participants');
		const pl = Vw.div(s);
		const paintSrv = list => { // サーバーパネル側の参加者一覧（保持数併記・S 明示）
			Vw.rc(pl);
			for (const pt of (list || ctx.session.state.participants || [])) {
				const row = Vw.div(pl, { class: 'ir-row' });
				Vw.add(row, 'span').textContent = pt.uid + (pt.md === 'server' ? ' [S]' : '');
				const hs = ctx.collection.peerHolds.get(pt.uid);
				if (hs) Vw.add(row, 'span', { class: 'ir-mut' }).textContent = hs.size;
			}
		};
		paintSrv(ctx.session.state.participants);
		Vw.add(s, 'h4').textContent = t('lbl.pastParticipants');
		const hl = Vw.div(s);
		try {
			const ab = await OPFS.r(STORAGE.history(ctx.rid));
			const h = ab && ab.byteLength ? JSON.parse(Y.u2s(ab)) : {};
			for (const uid of Object.keys(h || {})) {
				const e = h[uid] || {};
				const row = Vw.div(hl, { class: 'ir-row' });
				Vw.add(row, 'span').textContent = uid;
				Vw.add(row, 'span', { class: 'ir-mut' }).textContent = (e.n || 0) + ' × ' + new Date(e.t || 0).toLocaleString();
			}
		} catch (e) { /* history 未作成 */ }
		// OPFS 使用量: 全体 + この部屋の共有分（bodies+meta+sheet、§9.11）
		Vw.add(s, 'h4').textContent = t('lbl.opfs.total');
		this.usageNow();
		const roomSz = Vw.add(s, 'div', { class: 'ir-mut' });
		Vw.sT(roomSz, t('lbl.opfs.room') + ': …');
		(async () => {
			try {
				const hs = ctx.collection.roomItems().filter(it => !it.trashed).map(it => it.h10);
				const sz = await this.store.sizesOf(hs);
				let sh = 0;
				for (const e of await OPFS.ls(STORAGE.sheet(ctx.rid))) if (e && e.s !== undefined) sh += e.s;
				Vw.sT(roomSz, t('lbl.opfs.room') + ': ' + useLabel((sz.bytes || 0) + sh) + ' (' + (sz.count || 0) + ')');
			} catch (e) {
				Vw.sT(roomSz, t('lbl.opfs.room') + ': -');
			}
		})();
		// 自動ダウンロード（§5.7 ON/OFF・クリア・件数）
		Vw.add(s, 'h4').textContent = t('btn.autodl');
		const ar = Vw.div(s, { class: 'ir-row' });
		const at = Toggle({ parent: ar, label: 'btn.autodl', onChange: on => ctx.sync.autodlEnable(on) });
		at.set(ctx.sync.autodlEnabled());
		const cnt = Vw.add(ar, 'span', { class: 'ir-mut' });
		const paintCnt = () => Vw.sT(cnt, t('lbl.autodl.count') + ': ' + ctx.sync.autodlCount());
		paintCnt();
		const cl = Vw.btn(ar, { class: 'ir-btn warn' }); // クリア（確認ダイアログ付き）
		Vw.sT(cl, t('btn.autodl.clear'));
		Vw.click(cl, async () => {
			if (!window.confirm(t('btn.autodl.clear'))) return;
			await ctx.sync.autodlClear().catch(e => ef(e, 'room_app.autodlClear'));
			Toast(t('msg.autodl.cleared'));
			paintCnt();
		});
	}
	// ---- 一括 DL（§9.10: 分割 ZIP → msg.zip.part({n}) → a[download]）----
	async bulkDl() {
		const ctx = this.activeCtx();
		if (!ctx) return;
		try {
			const bulk = new BulkDL({ collection: ctx.collection, store: this.store, ridNameB64U: ctx.nb, cfg: this.cfg });
			let n = 0;
			await bulk.run(p => {
				n++;
				Toast(t('msg.zip.part', { n }));
				this.dl(p.blob, p.name);
			});
			if (n) Toast(t('msg.dl.ok'), 10000); // v2.2 §26: 一括 DL も完了表示
			this.usageDirty();
			if (n) await this._heldAdopt(ctx, RoomApp.HELD_SCAN_CAP); // v2.58 §99: DL で本体を置いた分も受信済み扱い（§9.10/§9.4）
		} catch (e) {
			ef(e, 'room_app.bulk');
			Toast(t('msg.fetch.fail'));
		}
	}
	// ---- ログアウト系（§12 強制ログアウトは forcedMsg をホーム表示）----
	forcedLogout(rid) { // session 側で leave 済みの想定（monthExpire/conflict/srvOff）
		this.disposeRoom(rid);
		this.home();
	}
	disposeRoom(rid) {
		const ctx = this.rooms.get(rid);
		if (!ctx) return;
		try {
			ctx.session.leave();
			ctx.session.destroy(); // v1.3.1 C1: BC/購読/参照の完全解除（幽霊セッション保持の防止）
		} catch (e) {
			ef(e, 'room_app.leave');
		}
		try {
			if (ctx.transfer) ctx.transfer.destroy(); // v1.3.1 C2: 転送状態・タイマ・待機の解放
			if (ctx._mTmr) clearTimeout(ctx._mTmr); // L5: M バースト遅延
			if (ctx._srT) clearTimeout(ctx._srT); // v2.43 §80
			if (ctx._mrbT) clearTimeout(ctx._mrbT); // v2.70 §111
			if (ctx._tscT) clearInterval(ctx._tscT); // v2.50 §90: サムネイル定期点検の停止
			if (ctx.thumbPull) ctx.thumbPull.dispose(); // v2.52 §92
			if (ctx.peerMap) ctx.peerMap.clear(); // M2
			ctx.sync.dispose();
			if (ctx.offload) ctx.offload.dispose();
			if (ctx.cal) ctx.cal.destroy();
			if (ctx.sheet) ctx.sheet.destroy();
			ctx.slices.releaseAll();
		} catch (e) {
			ef(e, 'room_app.dispose');
		}
		this.rooms.delete(rid);
		if (this.active === rid) this.active = '';
		AppSettings.setState('roomLogin.' + rid, null).catch(e => ef(e, 'room_app.rlClear')); // §11 app_state
		if (RoomApp.hashName() === ctx.nb) location.hash = '';
	}
	logout(rid) {
		if (!rid) return;
		this.disposeRoom(rid);
		this.home();
	}
	// ---- ゴミ箱ビュー（§5.6: 復元/即時物理削除/空にする）----
	trashView() {
		const ctx = this.activeCtx();
		if (!ctx) return;
		const box = this.dlg(t('btn.trash'));
		const top = Vw.div(box, { class: 'ir-row' });
		const list = Vw.div(box);
		const paint = () => {
			Vw.rc(list);
			const items = ctx.collection.trashList();
			if (!items.length) {
				Vw.add(list, 'div', { class: 'ir-mut' }).textContent = t('lbl.trash.empty');
				return;
			}
			for (const it of items) {
				const m = it.meta || {};
				const row = Vw.div(list, { class: 'ir-tr' });
				const info = Vw.div(row, {});
				Vw.add(info, 'b').textContent = RoomApp.unB64(m.n) || m.n || it.h10;
				Vw.add(info, 'div', { class: 'ir-mut' }).textContent =
					t('lbl.meta.ts') + ': ' + new Date(m.ts || 0).toLocaleString() +
					' | ' + t('btn.trash') + ': ' + new Date(m.d || 0).toLocaleString() +
					' | ' + t('lbl.meta.u') + ': ' + (m.u || '') +
					' | ' + t('lbl.meta.r') + ': ' + (m.r || []).map(u => RoomApp.unB64(u) || u).join(', ');
				const ops = Vw.div(row, { class: 'ir-row' });
				const rs = Vw.btn(ops, { class: 'ir-btn' }); // 復元（§9.8 投稿者本人のみ。flags で M 再送出）
				Vw.sT(rs, t('btn.trash.restore'));
				Vw.click(rs, async () => {
					const r = await ctx.collection.restore(it.h10).catch(e => ef(e, 'room_app.restore'));
					if (!r || !r.restored) return;
					if (r.resendM && ctx.session.state.authed) {
						for (const fr of ctx.sheet.mFrames()) ctx.session.sendFrame(fr); // §9.2 M 再 broadcast
						ctx.sheet.markBroadcast();
					}
					paint();
				});
				const pu = Vw.btn(ops, { class: 'ir-btn warn' }); // 削除（即時物理削除）
				Vw.sT(pu, t('btn.trash.purge'));
				Vw.click(pu, async () => {
					if (!window.confirm(t('btn.trash.purge'))) return;
					await ctx.collection.purge(it.h10).catch(e => ef(e, 'room_app.purge'));
					Toast(t('msg.trash.purged'));
					this.usageDirty();
					paint();
				});
			}
		};
		const em = Vw.btn(top, { class: 'ir-btn warn' }); // ゴミ箱を空にする
		Vw.sT(em, t('btn.trash.empty'));
		Vw.click(em, async () => {
			if (!window.confirm(t('btn.trash.empty'))) return;
			await ctx.collection.emptyTrash().catch(e => ef(e, 'room_app.empty'));
			Toast(t('msg.trash.sweep'));
			this.usageDirty();
			paint();
		});
		paint();
	}
	// ---- 本体ビューア（追加仕様: タイトル=ファイル名・サイズ切替・ゴミ箱右端・保存不要(表示で OPFS 確定)・☓ 右上）----
	slStop() {
		// スライドショー停止（状態 + タイマ、v1.8 §22）
		this._slOn = false;
		if (this._slTimer) clearInterval(this._slTimer);
		this._slTimer = 0;
	}
	slArm() {
		if (this._slTimer) clearInterval(this._slTimer);
		this._slTimer = setInterval(() => this.slNext(), this.cfg.SLIDE_MS || 3000);
	}
	async slNext() {
		// 保有画像（meta を持つ非ゴミ箱項目）のみを-ts 降順-に次へ。全画面/slideshow は新ビューアで再開
		if (!this._slOn) return;
		const box = this._vBox;
		if (!box || !box._h10 || !box._mdl || !box._mdl.isConnected) return;
		const seq = this._slSeq || [];
		if (seq.length < 2) return;
		const i = (seq.indexOf(box._h10) + 1 + seq.length) % seq.length;
		const nxt = seq[i];
		if (nxt === box._h10) return;
		const b = await this.bodyOf(nxt).catch(() => null);
		if (!b) {
			this.slStop(); // 実体を取り出せない項目は進めない（保有対象のみ送る仕様の維持）
			return;
		}
		this._fsPend = true;
		this._slPend = true;
		this.viewer(nxt, b);
	}
	async slStep(dir) { // v2.5 §30: キー左右で次へ/戻る（全画面・スライドショー共通。ts 降順シーケンス）
		const box = this._vBox;
		if (!box || !box._h10 || !box._mdl || !box._mdl.isConnected) return;
		const seq = this._slSeq || [];
		if (seq.length < 2) return;
		const start = seq.indexOf(box._h10);
		// v2.8 §34: 隣接項目が実体欠損でも同じ方向の次候補へスキップ（キー送りは送り停止しない。§22 の停止方針はタイマ送りの slNext のみ）
		for (let sc = 1; sc <= seq.length; sc++) {
			const i = ((start + dir * sc) % seq.length + seq.length) % seq.length,
				nxt = seq[i];
			if (nxt === box._h10) continue;
			const b = await this.bodyOf(nxt).catch(() => null);
			if (b) {
				this._fsPend = true;
				this._slPend = this._slOn === true;
				this.viewer(nxt, b);
				return;
			}
		}
	}
	// ================= v2.19 §46: 部屋タグ登録表（一括管理ファイル）=================
	// OPFS に rooms 単位の実ファイル `tagreg/<rid>.json`（{ver,tags:[{t,last,n}]}）。
	// TG フレームで q=照会/reg=一括配布。加算マージ（last=最大・n=max+ローカル再計算なし）、500 件上限で last 古い順に落とす
	_tagReg(rid) {
		return (this._regs && this._regs.get(rid)) || [];
	}
	async _regLoad(ctx) {
		if (!this._regs) this._regs = new Map();
		if (this._regs.has(ctx.rid)) return this._regs.get(ctx.rid);
		// v2.68 §109: 登録表をページ分割で送ると同一部屋への _regLoad が複数同時に走る。
		// 読み込み中のプロミスを共有して常に同じ配列を指すようにする（別配列へマージして
		// 後勝ちで上書きされ、最後のページだけが残り続ける問題を防ぐ）
		if (!this._regsP) this._regsP = new Map();
		if (this._regsP.has(ctx.rid)) return this._regsP.get(ctx.rid);
		const rp = (async () => {
			let tags = [];
			try {
				const p = 'tagreg/' + ctx.rid + '.json';
				if (await OPFS.isEf(p)) {
					const o = JSON.parse(Y.u2s(await OPFS.r(p)));
					if (o && Array.isArray(o.tags)) tags = o.tags.filter(x => x && Collection.normTag(x.t)).map(x => ({ t: Collection.normTag(x.t), last: Number(x.last) || 0, n: Number(x.n) || 0 }));
				}
			} catch (e) {
				ef(e, 'room_app.regLoad');
			}
			tags.sort((a, b) => b.last - a.last);
			this._regs.set(ctx.rid, tags);
			this._regsP.delete(ctx.rid);
			return tags;
		})();
		this._regsP.set(ctx.rid, rp);
		return rp;
	}
	async _regSave(ctx) {
		try {
			await OPFS.w('tagreg/' + ctx.rid + '.json', Y.s2u(JSON.stringify({ ver: 1, ts: Date.now(), tags: this._tagReg(ctx.rid).slice(0, 500) })));
		} catch (e) {
		 ef(e, 'room_app.regSave');
		}
	}
	_tagTouch(ctx, tags) {
		// 使用（画像への付与/クラウドクリック）で last を更新、n を++（新規タグは追加）
		const list = this._tagReg(ctx.rid),
			now = Date.now();
		for (const raw of tags) {
			const t = Collection.normTag(raw);
			if (!t) continue;
			const it = list.find(x => x.t === t);
			if (it) { it.last = now; it.n++; }
			else list.push({ t, last: now, n: 1 });
		}
		list.sort((a, b) => b.last - a.last);
		if (list.length > 500) list.length = 500;
		this._regSave(ctx);
	}
	_tagAnnounce(ctx) {
		// v2.68 §109: 登録表を一括で 1 フレームに詰めるとサーバーの 1 フレーム上限（16 KiB）を
		// 超えて close(1009) → 再接続の繰り返しになる。ページに刻んで別フレームとして送る
		// （受信側は加算マージなので順不同・一部欠落でも壊れない）
		const tags = this._tagReg(ctx.rid).slice(0, TagSync.CAP),
			ps = TagSync.pages(tags, IR.TG_PAGE_BYTES);
		for (let i = 0; i < ps.length; i++) {
			try {
				ctx.session.sendFrame(Protocol.mk(IR.TG, TagSync.push(ctx.session.uid, ps[i], i, ps.length)));
			} catch (e) {
				ef(e, 'room_app.tagAnnounce');
			}
		}
	}
	_tagAsk(ctx) {
		const ps = ((ctx.session.state && ctx.session.state.participants) || []).filter(x => x && x.uid && x.uid !== ctx.session.uid);
		if (!ps.length) return;
		const pick = ps[Math.floor(Math.random() * ps.length)].uid;
		ctx.session.sendFrame(Protocol.mk(IR.TG, TagSync.q(ctx.session.uid, pick))); // v2.52 §92
	}
	async _onTG(ctx, p, from) {
		const me = ctx.session.uid;
		if (p.to && p.to !== me) return; // 宛先指定は自宛のみ処理（ループ防止）
		if (p.q === 1) { // 照合: 自登録表を送り返す（未所持=空）
			await this._regLoad(ctx);
			const tg = this._tagReg(ctx.rid).slice(0, TagSync.CAP), // v2.68 §109: 応答もページ化（応答が大きすぎて接続が落ちるのを防ぐ）
				ps = TagSync.pages(tg, IR.TG_PAGE_BYTES);
			for (let i = 0; i < ps.length; i++) ctx.session.sendFrame(Protocol.mk(IR.TG, TagSync.reply(me, p.uid || from, ps[i], i, ps.length))); // v2.52 §92
			return;
		}
		if (p.reg && Array.isArray(p.reg.tags)) { // 一括受信 → 不足分を自分の配下ファイルへ加算
			const list = await this._regLoad(ctx);
			if (TagSync.merge(list, p.reg.tags)) { // v2.52 §92: 加算マージ規則は tag_sync.js の純関数
				await this._regSave(ctx);
				if (this._tagCloudRep) this._tagCloudRep(); // 開いているビューアのクラウド更新
			}
		}
	}
	async _tagAdd(ctx, h10, raw) {
		const t = Collection.normTag(raw);
		if (!t) return;
		const m = ctx.collection.metas.get(h10);
		const cur = Array.isArray(m && m.tg) ? m.tg : [];
		if (!cur.includes(t)) {
			if (cur.length >= 16) { Toast(I18N.t('msg.tag.limit')); return; }
			await ctx.collection.mergeTags(h10, [t]);
			ctx.sheet.rebuild(ctx.collection.manifestEntries()).then(() => ctx.sheet.broadcastMNow()).catch(e => ef(e, 'room_app.tagRebuild')); // 再構築後 M 全周知（タグのみの変更はシート差分に出ないため強制、§9.4）
		}
		this._tagTouch(ctx, [t]); // last/n 更新（自ファイル）
		this._tagAnnounce(ctx); // 登録表も即周知（同期を待たず反映。加算マージ）
		if (this._tagCloudRep) this._tagCloudRep();
	}

	async viewer(h10, blob) {
		// 同一画像の再クリック無視・別画像表示時は旧ビューアを閉じる（モーダル多重防止、追加仕様 v1.2）
		if (this._vPend === h10) return;
		if (this._vBox && this._vBox._mdl && this._vBox._mdl.isConnected) this._vBox._close();
		this._vPend = h10;
		const ctx = this.activeCtx();
		const meta = await this.store.metaGet(h10).catch(() => null);
		const nm = meta ? RoomApp.unB64(meta.n) || meta.n || '' : '';
		const box = this.dlg(nm || t('lbl.meta.n')); // ハッシュ表示ではなくファイル名をタイトルに（追加仕様
		box.classList.add('ir-vbx'); // v2.81 §122: ビューアモーダルを最大高さに固定（画像ごとの伸縮を止める））
		this._vBox = box;
		// v2.8 §34: 送りキーの取りこぼし防止。リスナは即時登録し、全画面配線(askExit/enterFs/seq)完了までは無視する
		const onFKey = e => {
			if (!box.isConnected) {
				Vw.rel(document, 'keydown', onFKey);
				return;
			}
			if (!box._fsWire || box._fsc) return; // v2.16 §43: 全画面でなくても左右キーで前後切替
			if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
				e.preventDefault();
				const dir = e.key === 'ArrowRight' ? 1 : -1;
				if (box.classList.contains('ir-fs')) {
					if (this._slOn && !this._slPaused) this.slArm();
					this.slStep(dir).catch(er => ef(er, 'room_app.fsStep'));
				} else if (box._navStep) box._navStep(dir).catch(er => ef(er, 'room_app.navKey'));
			}
		};
		Vw.ael(document, 'keydown', onFKey);
		box._onClose = () => {
			this._vBox = null;
			this._vPend = null;
			if (!this._slPend && !this._fsPend) this.slStop(); // slideshow の送器による差し替え時は停止しない（v1.8 §22）
			im.removeAttribute('src'); // デコード済み画像を閉時速やかに解放（低メモリ化 v1.3）
		};
		let ab0 = await blob.arrayBuffer();
		try {
			// 同期/表示経路で OPFS 保存を確定（保存ボタン廃止、追加仕様）
			const putH = await this.store.put(ab0); // v2.58 §99: 内容アドレスで保存 → 本体実在 = 受信済み
			this.usageDirty();
			if (putH && ctx && !ctx.collection.mset.has(putH)) this._heldAdopt(ctx, 1, [putH]).catch(e => ef(e, 'room_app.heldAdoptV')); // 未取得扱いのまま再取得・body 生成落ちを防ぐ
		} catch (e) {
			ef(e, 'room_app.autosave');
		}
		const url = `data:${blob.type || 'image/jpeg'};base64,${Y.a2B(ab0)}`; // サーバー既定 CSP が img-src data: のため objectURL 不可（解放は閉時）
		const wrap = Vw.div(box, { class: 'ir-imgwrap fit' });
		const im = Vw.add(wrap, 'img', { class: 'ir-img', alt: nm });
		im.src = url;
		const szr = Vw.add(box, 'div', { class: 'ir-row' }); // 表示サイズ ⇄ ネイティブサイズ切替（追加仕様）
		Vw.add(szr, 'span', { class: 'ir-mut' }).textContent = t('lbl.view.size');
		const szv = Vw.add(szr, 'span', { class: 'ir-mut' });
		// 表示幅/1/4/1/2/ネイティブ/2倍/4倍。選択中ボタンは .on で示す（追加仕様 v1.2）
		const ZM = [['btn.view.fit', 0], ['btn.view.z4', 0.25], ['btn.view.h2', 0.5], ['btn.view.native', 1], ['btn.view.x2', 2], ['btn.view.x4', 4]];
		const zBtns = [];
		const paintSz = () => {
			if (im.naturalWidth) Vw.sT(szv, `${im.clientWidth}x${im.clientHeight} / ${im.naturalWidth}x${im.naturalHeight}`);
		};
		const setZoom = i => {
			Vw.tC(wrap, 'fit', i === 0);
			Vw.tC(wrap, 'native', i === 3);
			Vw.tC(wrap, 'zoom', i !== 0 && i !== 3);
			im.style.width = i === 0 || i === 3 ? '' : Math.round(im.naturalWidth * ZM[i][1]) + 'px';
			zBtns.forEach((b, j) => Vw.tC(b, 'on', j === i));
			setTimeout(paintSz, 0);
		};
		ZM.forEach(([k, f], i) => {
			const b = Vw.btn(szr, { class: 'ir-btn' });
			Vw.sT(b, t(k));
			Vw.click(b, () => setZoom(i));
			zBtns.push(b);
		});
		im.onload = paintSz;
		setZoom(0);
		// v2.46 §86: 縦長画像でもモーダルの下端（ボタン行等）を画面内に収める。
		// fit 時に「モーダル高さ − 画像以外の行の実測高さ」を --fit-h として指定し、
		// 画像側を縮める（CSS 固定予算 260px は行の増減で溢れていた）。
		const fitNow = () => {
			if (!box.isConnected || !wrap.classList.contains('fit') || box.classList.contains('ir-fs')) return;
			const cs = getComputedStyle(box),
				pad = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth'].reduce((t, k) => t + (parseFloat(cs[k]) || 0), 0);
			let others = 0;
			for (const el of box.children) {
				if (el === wrap || el.classList.contains('ir-fsc')) continue;
				const st = getComputedStyle(el);
				others += el.offsetHeight + (parseFloat(st.marginTop) || 0) + (parseFloat(st.marginBottom) || 0);
			}
			box.style.setProperty('--fit-h', Math.max(160, box.clientHeight - pad - others) + 'px');
		};
		const fitOnResize = () => {
			if (!box.isConnected) return window.removeEventListener('resize', fitOnResize);
			fitNow();
		};
		setTimeout(fitNow, 0);
		im.addEventListener('load', fitNow);
		window.addEventListener('resize', fitOnResize);
		// ---- 全画面表示 & スライドショー（追加仕様 v1.8 §22）----
		box._h10 = h10;
		const fsr = Vw.add(box, 'div', { class: 'ir-row ir-fsrow' });
		const bFs = Vw.btn(fsr);
		Vw.sT(bFs, t('btn.fs'));
		const bSl = Vw.btn(fsr);
		Vw.sT(bSl, t('btn.slide'));
		const heldSeq = () => {
			const cs = ctx && ctx.collection;
			if (!cs) return [h10];
			const list = cs.roomItems()
				.filter(it => it && it.h10 && !it.trashed && cs.metas.has(it.h10)) // 保有画像のみ（v1.8 §22）
				.sort((a, b) => (b.ts || 0) - (a.ts || 0))
				.map(it => it.h10);
			return list.length ? list : [h10];
		};
		const askExit = () => {
			// 解除はタップ → コンファームでのみ確定（v1.8 §22）。v1.9 §23: 確認中は送りタイマをポーズ（継続で再開）
			if (box._fsc) return;
			if (this._slOn && this._slTimer) {
				clearInterval(this._slTimer);
				this._slTimer = 0;
				this._slPaused = true;
			}
			box._fsc = Vw.add(box, 'div', { class: 'ir-fsc' });
			const pn = Vw.add(box._fsc, 'div', { class: 'ir-fsp' });
			Vw.add(pn, 'div').textContent = t(this._slOn ? 'msg.slide.exit' : 'msg.fs.exit');
			const kp = Vw.btn(pn);
			Vw.sT(kp, t('btn.confirm.keep'));
			Vw.click(kp, () => {
				Vw.rm(box._fsc);
				box._fsc = null;
				if (this._slPaused && this._slOn) {
					this._slPaused = false;
					this.slArm();
				}
			});
			const sp = Vw.btn(pn, { class: 'ir-btn warn' });
			Vw.sT(sp, t('btn.confirm.stop'));
			Vw.click(sp, () => {
				Vw.rm(box._fsc);
				box._fsc = null;
				this.slStop();
				Vw.tC(box, 'ir-fs', false);
				setTimeout(fitNow, 0);
				try {
					if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen().catch(() => {});
				} catch (e) { /* 非対応環境は無視（アプリ内オーバーレイが本体） */ }
			});
		};
		const enterFs = slide => {
			Vw.aC(box, 'ir-fs');
			try {
				if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {});
			} catch (e) { /* 拒否/null 不可視はオーバーレイのみで成立 */ }
			this._slSeq = heldSeq(); // v2.5 §30: 全画面のみでも左右キーで送れるよう seq は常時
			if (slide) {
				this._slOn = true;
				this.slArm();
			}
		};
		Vw.click(bFs, () => (box.classList.contains('ir-fs') ? askExit() : enterFs(false)));
		Vw.click(bSl, () => (this._slOn ? askExit() : enterFs(true)));
		let tapTs = 0;
		Vw.ael(wrap, 'click', () => {
			if (box.classList.contains('ir-fs')) {
				askExit(); // 全画面中の画像タップは解除確認
				return;
			}
			const now = Date.now(); // v2.16 §43: 画像中央のダブルクリック/ダブルタップ（クリック間隔 320ms 以内）で全画面
			if (now - tapTs < 320) {
				tapTs = 0;
				enterFs(false);
			} else tapTs = now;
		});
		// v2.5 §30: ←/→ は冒頭登録の onFKey で処理（v2.8 §34 で即時登録化）
		if (this._fsPend) {
			const sl = this._slPend === true;
			this._fsPend = false;
			this._slPend = false;
			enterFs(sl); // slideshow の送器で開き直したセッションを全画面+自動送りで再開
		}
		box._fsWire = true; // v2.8 §34: askExit/enterFs/seq 配線完了（以降のキーは処理）
		// ---- v2.16 §43: 表示領域 3 分割の両端クリックで前後の画像へ（添付データ込みで開き直し）。
		// 単クリック=切替（260ms 遅延でダブルと区別）、同一ゾーン連続クリック=全画面。順は部屋全項目の ts 降順（未保有はそのつど取得）
		const navSeq = () => {
			const cs = ctx && ctx.collection;
			if (!cs) return [h10];
			const list = cs.roomItems()
				.filter(it => it && it.h10 && !it.trashed)
				.sort((a, b) => (b.ts || 0) - (a.ts || 0))
				.map(it => it.h10);
			return list.length ? list : [h10];
		};
		box._navStep = async dir => {
			if (!this._vBox || this._vBox !== box || !box._mdl || !box._mdl.isConnected) return;
			const seq = navSeq(),
				start = seq.indexOf(box._h10);
			if (seq.length < 2 || start < 0) return;
			for (let sc = 1; sc <= seq.length; sc++) { // 取得失敗項目は同じ方向の次候補へ（キー送りと同じ方針）
				const i = ((start + dir * sc) % seq.length + seq.length) % seq.length,
					nxt = seq[i];
				if (nxt === box._h10) continue;
				const b = (await this.bodyOf(nxt).catch(() => null)) || (ctx.cal ? await ctx.cal.fetchBody(nxt) : null);
				if (b) {
					this.viewer(nxt, b); // 通常ビューアのまま開き直し（画像も添付データも切替）
					return;
				}
			}
		};
		let navT = 0, zoneTap = 0;
		const mkZone = side => {
			const z = Vw.add(wrap, 'div', { class: 'ir-navz ' + side });
			Vw.add(z, 'span', { class: 'ir-navz-a' }).textContent = side === 'l' ? '‹' : '›';
			Vw.ael(z, 'click', e => {
				e.stopPropagation();
				if (box.classList.contains('ir-fs')) { // 全画面中は帯タップでも送り（キーと共通の保持 seq）
					if (this._slOn && !this._slPaused) this.slArm();
					this.slStep(side === 'l' ? -1 : 1).catch(er => ef(er, 'room_app.navFs'));
					return;
				}
				const now = Date.now();
				if (navT || now - zoneTap < 320) { // ダブル（2 回目）→ 全画面表示、単独切替は取り消し
					clearTimeout(navT);
					navT = 0;
					zoneTap = 0;
					enterFs(false);
					return;
				}
				zoneTap = now;
				navT = setTimeout(() => {
					navT = 0;
					box._navStep(side === 'l' ? -1 : 1).catch(er => ef(er, 'room_app.navz'));
				}, 300);
			});
		};
		mkZone('l');
		mkZone('r');
		// 画像下は 3 行のみ: 投稿者・部屋 / 投稿日・MimeType / SHA256Sum（追加仕様 v1.2）
		const mb = Vw.add(box, 'div', { class: 'ir-meta3' });
		if (meta) {
			const mrow = pairs => {
				const r = Vw.add(mb, 'div', { class: 'ir-row' });
				pairs.forEach(([k, v], i) => {
					if (i) Vw.add(r, 'span', { class: 'ir-sep' }).textContent = '・';
					Vw.add(r, 'span', { class: 'ir-mut' }).textContent = t(k);
					Vw.add(r, 'span').textContent = v;
				});
			};
			mrow([['lbl.meta.u', meta.u || ''], ['lbl.meta.r', (meta.r || []).map(u => RoomApp.unB64(u) || u).join(', ')]]);
			mrow([['lbl.meta.ts', new Date(meta.ts || 0).toLocaleString()], ['lbl.meta.t', meta.t || '']]);
		}
		const shr = Vw.add(mb, 'div', { class: 'ir-row' });
		Vw.add(shr, 'span', { class: 'ir-mut' }).textContent = t('lbl.meta.sha');
		const shv = Vw.add(shr, 'span', { class: 'ir-sha' });
		shv.textContent = '...';
		(async () => { // 表示中のバイトから SHA-256 をその場で計算（ハッシュ保管は内容アドレス h10 のため、追加仕様 v1.2）
			try {
				const d = await crypto.subtle.digest('SHA-256', ab0);
				shv.textContent = [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
			} catch (e) {
				ef(e, 'room_app.sha');
				shv.textContent = '(N/A)';
			}
			ab0 = null; // SHA 計算まで保持したら即時解放（低メモリ化 v1.3）
		})();
		// ---- v2.19 §46: タグ編集行とタグクラウド（直近使用 10 個=下段、残り=部分一致 10 個まで）----
		{
			const tgs = () => { const mm = ctx.collection.metas.get(h10); return Array.isArray(mm && mm.tg) ? mm.tg : []; };
			const row = Vw.add(mb, 'div', { class: 'ir-row ir-tgrow' });
			Vw.add(row, 'span', { class: 'ir-mut' }).textContent = I18N.t('lbl.tags');
			const chips = Vw.div(row, { class: 'ir-tgchips' });
			const can = !ctx.collection.isTrashed(h10);
			let inp = null;
			if (can) {
				inp = Vw.add(row, 'input', { class: 'ir-tgin', type: 'text', maxlength: '32', placeholder: I18N.t('lbl.tag.ph') });
				inp.autocomplete = 'off';
				const ab2 = Vw.btn(row, { class: 'ir-btn ir-tgadd', type: 'button' });
				Vw.sT(ab2, I18N.t('btn.tag.add'));
				const doAdd = () => { const v = inp.value.trim(); if (v) { inp.value = ''; this._tagAdd(ctx, h10, v); } };
				Vw.click(ab2, doAdd);
				Vw.ael(inp, 'keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doAdd(); } });
				Vw.ael(inp, 'input', () => cloudRep());
			}
			const filt = Vw.add(mb, 'div', { class: 'ir-row ir-tgfilt' });
			const rec = Vw.add(mb, 'div', { class: 'ir-row ir-tgrecent' });
			const mkB = (par, x) => {
				const b = Vw.btn(par, { class: 'ir-tgbtn', type: 'button' });
				b.textContent = '#' + x;
				b.dataset.tg = x;
				Vw.click(b, () => this._tagAdd(ctx, h10, x));
			};
			const cloudRep = () => {
				if (!this._vBox || this._vBox !== box) return;
				Vw.rc(chips);
				for (const x of tgs()) Vw.add(chips, 'span', { class: 'ir-tgchip' }).textContent = '#' + x;
				const list = this._tagReg(ctx.rid);
				Vw.rc(rec);
				for (const it of list.slice(0, 10)) mkB(rec, it.t); // 直近使用順 10 個を下段
				Vw.rc(filt);
				const q = ((inp && inp.value) || '').trim().toLowerCase();
				if (q) for (const it of list.slice(10).filter(x => x.t.toLowerCase().includes(q)).slice(0, 10)) mkB(filt, it.t); // 残りは部分一致 10 個まで
			};
			this._tagCloudRep = cloudRep;
			cloudRep();
			this._regLoad(ctx).then(() => cloudRep()).catch(() => {});
		}
		const ext = (meta && meta.t ? String(meta.t).split('/')[1] : '') || 'jpg';
		const row = Vw.div(box, { class: 'ir-mbtns' });
		const dl = Vw.btn(row, { class: 'ir-btn' }); // DL のみ（保存は自動確定のため廃止、追加仕様）
		Vw.sT(dl, t('btn.dl'));
		Vw.click(dl, () => this.dl(blob, (nm || h10) + '.' + ext, true)); // v2.2 §26
		if (ctx && !ctx.collection.isTrashed(h10)) { // ごみ箱へ（§9.8）。ボタンは右端（追加仕様）
			const tr = Vw.btn(row, { class: 'ir-btn warn ir-trright' });
			Vw.sT(tr, t('btn.trash'));
			Vw.click(tr, async () => {
				const r = await ctx.collection.trash(h10).catch(e => ef(e, 'room_app.trash'));
				if (!r || !r.trashed) return;
				if (r.x) ctx.session.sendFrame(Protocol.mk('X', { h: r.x.h, by: r.x.by }));
				ctx.sheet.rebuild(ctx.collection.manifestEntries()).catch(e => ef(e, 'room_app.rebuild'));
				this.usageDirty();
				box._close();
			});
		}
	}
	// ---- QR ユーティリティ（追加仕様: URL QR / パスワード QR 共通生成）----
	roomUrl(ctx) { // 参加用 URL。v2.15 §42: #<部屋名>:<b64url(実効 WS ベース)> を付け、リンク/QR で接続先も運ぶ
		const base = location.href.split('#')[0].split('?')[0];
		let b64 = '';
		try {
			const ws = wsNorm(getWsBase()) || getWsBase(); // 既定でも実効値を常に同梱（http→ws 正規化、§28 と同じ wsNorm）
			b64 = ws ? Y.B2U(Y.u2B(Y.s2u(ws))) : '';
		} catch (e) { /* ef(e, 'room_app.roomUrl'); */ }
		const cl = this._claimFor(ctx); // v2.20 §47: 3 節目に作成者クレーム（旧クライアントは ws 部以後を無視するため後方互換）
		return `${base}#${encodeURIComponent(ctx.nb)}${b64 || cl ? ':' + (b64 || '') : ''}${cl ? ':' + cl : ''}`;
	}
	// ---- v2.38 §66: 部屋作成後の QR 保存提案（URL QR + パスワード QR の PNG 2 枚）----
	async _qrOffer(ctx, pw) {
		try {
			if (!ctx || !pw) return;
			if (!window.confirm(t('msg.qr.offer'))) return;
			const flat = v => String(v || '').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'room';
			const nm = flat(RoomApp.unB64(ctx.nb) || ctx.nb || ctx.rid);
			for (const pair of [
				[this.roomUrl(ctx), 'imgroom-qr-url-' + nm + '.png'],
				[qrPack(ctx.nb, pw, this._claimFor(ctx)), 'imgroom-qr-pw-' + nm + '.png'],
			]) {
				const r = await QRTool.make(pair[0], { size: this.cfg.QR_SIZE_PX, level: this.cfg.QR_CORRECT_LEVEL });
				if (!r || r.failed) {
					Toast(t('msg.qr.offer.fail'));
					return;
				}
				const cap = QRTool.withCaption(r.canvas, IR.APP_NAME + ' ' + pair[1]); // v2.45 §82: 焼付キャプション
				const b = await QRTool.pngBlob(cap);
				if (!b) {
					Toast(t('msg.qr.offer.fail'));
					return;
				}
				this.dl(b, pair[1]);
			}
			Toast(t('msg.qr.offer.ok'));
		} catch (e) {
			ef(e, 'room_app.qrOffer');
		}
	}
	// ---- v2.38 §66: サムネイルだけ取得（v2.52 §92: 実体は thumb_pull.js の機能スライス。
	// ここは per-ctx サービスへの薄いブリッジのみ。要求/応答の断片台帳は ThumbPull 内部）----
	async _thumbSync() {
		const ctx = this.activeCtx ? this.activeCtx() : null;
		if (ctx && ctx.thumbPull) await ctx.thumbPull.pull();
	}
	async _onThumb(ctx, p, from) {
		if (ctx.thumbPull) await ctx.thumbPull.onRequest(p, from);
	}
	async qrInto(host, text, { size, file, note, secret } = {}) {
		Vw.rc(host);
		// QR 画像と URL/ボタン/説明を横並びにする行。パスワード QR は秘密鍵色系（追加仕様 v1.2）
		const row = Vw.div(host, { class: secret ? 'ir-qrrow ir-secret' : 'ir-qrrow' });
		try {
			const r = await QRTool.make(text, { size: size || this.cfg.QR_SIZE_PX, level: this.cfg.QR_CORRECT_LEVEL, retry: this.cfg.QR_VERIFY_RETRY });
			if (r.failed) {
				Vw.add(host, 'div', { class: 'ir-mut' }).textContent = t('msg.qr.verify.fail');
				return;
			}
			Vw.aC(r.canvas, 'ir-qrimg');
			Vw.add(row, 'div', { class: 'ir-qrpic' }).appendChild(r.canvas);
			const side = Vw.add(row, 'div', { class: 'ir-qrside' });
			const tx = Vw.ipt(side, { type: 'text', readonly: 'readonly' });
			tx.value = r.data || text;
			const rowq = Vw.div(side, { class: 'ir-row' });
			const cp = Vw.btn(rowq, { class: 'ir-btn' });
			Vw.sT(cp, t('btn.copy'));
			Vw.click(cp, () => Vw.copy(tx.value));
			const png = Vw.btn(rowq, { class: 'ir-btn' });
			Vw.sT(png, t('btn.qr.png'));
			Vw.click(png, async () => {
				const cap = QRTool.withCaption(r.canvas, IR.APP_NAME + ' ' + (file || 'qr.png')); // v2.45 §82: 1 行空けて焼付（プロダクト名+ファイル名）
				const b = await QRTool.pngBlob(cap);
				if (b) this.dl(b, file || 'qr.png', true); // v2.2 §26: 「ダウンロードしました」10 秒
			});
			if (note) Vw.add(side, 'div', { class: 'ir-qrnote' }).textContent = note;
		} catch (e) {
			ef(e, 'room_app.qr');
			Vw.add(host, 'div', { class: 'ir-mut' }).textContent = t('msg.qr.verify.fail');
		}
	}
	// v2.7 §33: 「パスワードのみコピー」行。QR パック（TMIWR1:…）ではなく本体だけを書き出す。
	// v2.12 §39: 平文 pw 非保持（未発行）ときはボタンを無効化。メニューでは QR の直下（mkQr の再生成に従属）に配置
	pwCopyRow(host, ctx) {
		const row = Vw.div(host, { class: 'ir-row' });
		const bp = Vw.btn(row, { class: 'ir-btn' });
		Vw.sT(bp, t('btn.copy.pw'));
		const has = !!ctx.plainPw;
		bp.disabled = !has;
		Vw.click(bp, () => {
			if (!ctx.plainPw) {
				Toast(t('msg.qr.needpw'));
				return;
			}
			Vw.copy(ctx.plainPw);
			Toast(t('msg.copied.pw'));
		});
		Vw.add(row, 'span', { class: 'ir-mut' }).textContent = t('qr.pw.note');
	}
	qrPanel(ctx) { // サブタブの QR パネル（qrurl: 部屋 URL / qrpw: 認証 QR。作成者のみ呼ばれる）
		const sec = Vw.div(this.main, { class: 'ir-sec' });
		Vw.add(sec, 'h4').textContent = (ctx.sub === 'qrpw' ? '\ud83d\udd11 ' : '') + (ctx.sub === 'qrpw' ? t('tab.view.qrpw') : t('tab.view.qrurl'));
		if (ctx.sub === 'qrpw') {
			if (!ctx.plainPw) {
				Vw.add(sec, 'div', { class: 'ir-mut' }).textContent = t('msg.qr.needpw');
				return;
			}
			// 秘密鍵色系の独立エリア（URL QR とは明確に区別、追加仕様 v1.2）
			this.qrInto(sec, qrPack(ctx.nb, ctx.plainPw, this._claimFor(ctx)), {
				file: ctx.rid + '.pw.png',
				secret: true,
				note: t('lbl.qr.secret') + ' ' + t('lbl.qr.scan.pw'),
			});
			this.pwCopyRow(sec, ctx); // v2.7 §33: プレフィックス無しのパスワード本体コピー
			return;
		}
		this.qrInto(sec, this.roomUrl(ctx), {
			file: ctx.rid + '.url.png',
			note: t('lbl.qr.scan.url'), // スキャン時の挙動説明（追加仕様 v1.2）
		});
	}
	urlQrBlock(ctx) { // サーバーモード参加者は URL QR 常時表示（追加仕様）。v2.15 §42: 平文 pw 保持時はパスワード QR も同時表示するオプション（部屋単位で記憶）
		const sec = Vw.div(this.main, { class: 'ir-sec' });
		const draw = () => {
			Vw.rc(sec);
			Vw.add(sec, 'h4').textContent = t('lbl.qr.url');
			this.qrInto(Vw.div(sec, {}), this.roomUrl(ctx), {
				size: 160,
				file: ctx.rid + '.url.png',
				note: t('lbl.qr.scan.url'),
			});
			const row = Vw.div(sec, { class: 'ir-row' });
			const cb = Vw.ipt(row, { type: 'checkbox', class: 'ir-chk' });
			cb.checked = !!(AppSettings.state && (AppSettings.state['PWQR.' + ctx.rid] === true || (AppSettings.state.PWQR || {})[ctx.rid] === true)); // v2.9 §35 と同じ二重読み（平坦/ネスト）
			cb.disabled = !ctx.plainPw;
			Vw.add(row, 'span').textContent = t('lbl.qr.pw.always');
			Vw.change(cb, () => {
				const v = cb.checked ? true : null,
					st = AppSettings.state;
				if (st) { // AppSettings は 500ms デバウンスなのでメモリキャッシュを即反映（flush 時の base にも同じ op が入る）
					st.PWQR = st.PWQR || {};
					if (v === null) delete st.PWQR[ctx.rid];
					else st.PWQR[ctx.rid] = true;
					st['PWQR.' + ctx.rid] = v;
				}
				AppSettings.setState('PWQR.' + ctx.rid, v).catch(e => ef(e, 'room_app.pwqr'));
				draw();
			});
			if (cb.checked && ctx.plainPw) {
				this.qrInto(Vw.div(sec, {}), qrPack(ctx.nb, ctx.plainPw, this._claimFor(ctx)), {
					size: 160,
					file: ctx.rid + '.pw.png',
					secret: true,
					note: t('lbl.qr.secret') + ' ' + t('lbl.qr.scan.pw'),
				});
			}
		};
		draw();
	}
	// ---- 作成者メニュー（§5.2: QR 表示/DL・パスワード再発行・oa 管理・srvOn 切替・退室）----
	// v2.24 §51: 表示設定（リスト形式のうちどの要素を表示するか。ブラウザ保存・全部屋共通）
	// v2.25 §52: 参加時・タグデータ取得/変更で IndexedDB のタグ↔ハッシュ表を更新（デバウンス）。
	// 表が消えていても再構築される（TagIndex 側で open 失敗→deleteDatabase→store 再生成）。
	_tagSync(ctx) {
		if (this.dead || !ctx || !ctx.rid) return;
		clearTimeout(ctx._tgT);
		ctx._tgT = setTimeout(() => {
			const items = ctx.collection.roomItems().map(c => ctx.collection.viewEnrich(c));
			Promise.resolve()
				.then(() => this.tagIdx.rebuild(ctx.rid, items))
				.then(() => (ctx._tgSel && ctx._tgSel.size ? this._tagApply(ctx) : null))
				.then(() => this._tagPaintFilter(ctx))
				.catch(e => ef(e, `room_app.tagIdx.${ctx.rid}`));
		}, 500);
	}
	async _tagApply(ctx) {
		try {
			ctx._tgHashes = await this.tagIdx.hashesForTags(ctx.rid, [...(ctx._tgSel || [])]);
		} catch (e) {
			ef(e, 'room_app.tagIdxQuery'); // 永続障害時のみインメモリmeta にフォールバック（§52）
			ctx._tgHashes = this._tagHashesMem(ctx);
		}
		ctx._tgSkip = true;
		ctx.setItems();
	}
	_tagHashesMem(ctx) {
		const sel = [...(ctx._tgSel || [])];
		if (!sel.length) return null;
		const out = new Set();
		for (const x of ctx.collection.roomItems()) {
			for (const tg0 of (x.meta && x.meta.tg) || []) if (sel.includes(tg0)) { out.add(x.h10); break; }
		}
		return out;
	}
	_tagTagsMem(ctx) {
		const m = new Map();
		for (const x of ctx.collection.roomItems()) for (const tg0 of (x.meta && x.meta.tg) || []) m.set(tg0, (m.get(tg0) || 0) + 1);
		return [...m.entries()].map(([tag, n]) => ({ tag, n })).sort((a, b) => b.n - a.n || (a.tag < b.tag ? -1 : 1));
	}
	_tagPaintFilter(ctx) {
		if (!ctx.tfr || !ctx.tfr.isConnected) return Promise.resolve();
		const fin = list => {
			if (!ctx.tfr || !ctx.tfr.isConnected) return;
			Vw.rc(ctx.tfr);
			if (!list.length) return; // タグが一つも無い部屋は行自体を出さない
			Vw.add(ctx.tfr, 'span', { class: 'ir-tflbl' }).textContent = t('lbl.tfilter');
			for (const { tag, n } of list.slice(0, 30)) {
				const b = Vw.btn(ctx.tfr, { class: 'ir-tfchip' + ((ctx._tgSel && ctx._tgSel.has(tag)) ? ' on' : ''), type: 'button' });
				b.dataset.tag = tag;
				Vw.sT(b, `${tag} (${n})`);
				Vw.click(b, () => {
					ctx._tgSel = ctx._tgSel || new Set();
					if (ctx._tgSel.has(tag)) ctx._tgSel.delete(tag);
					else ctx._tgSel.add(tag);
					Promise.resolve(this._tagApply(ctx)).then(() => this._tagPaintFilter(ctx)).catch(e => ef(e, 'room_app.tagApply'));
				});
			}
			if (ctx._tgSel && ctx._tgSel.size) {
				const cl = Vw.btn(ctx.tfr, { class: 'ir-tfclr', type: 'button' });
				Vw.sT(cl, t('btn.tfilter.clear'));
				Vw.click(cl, () => {
					ctx._tgSel = new Set();
					Promise.resolve(this._tagApply(ctx)).then(() => this._tagPaintFilter(ctx)).catch(e => ef(e, 'room_app.tagClear'));
				});
				Vw.add(ctx.tfr, 'span', { class: 'ir-tfcnt', text: t('lbl.tfilter.n', { n: ctx.cal ? ctx.cal.items.length : 0 }) });
			}
		};
		return Promise.resolve()
			.then(() => this.tagIdx.tagsOfRoom(ctx.rid))
			.then(fin)
			.catch(e => {
				ef(e, 'room_app.tagIdxList');
				fin(this._tagTagsMem(ctx));
			});
	}

	// ---- v2.27 §54: タグ同期 — 押した人が全参加者からタグ情報のみ収集（画像本体は動かない）----
	async _tagSyncAsk(ctx) {
		if (!ctx || ctx._tgSyncBusy || !ctx.session.state.authed) return;
		const uid = ctx.session.uid,
			peers = (ctx.session.state.participants || []).filter(x => x && x.uid !== uid);
		if (!peers.length) {
			Toast(t('msg.tgsync.alone'));
			return;
		}
		ctx._tgSyncBusy = true;
		const id = 'y' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36),
			got = new Map();
		for (const pe of peers) got.set(pe.uid, { la: 0, v: new Map() });
		ctx._tgPend = ctx._tgPend || new Map();
		ctx._tgPend.set(id, got);
		ctx.session.sendFrame(Protocol.mk(IR.TY, { k: 'q', id, uid }));
		setTimeout(() => this._tgFinish(ctx, id), 6000); // 応答待ち上限（不達者はおとなしく見切り）
	}
	_tgFinish(ctx, id) {
		const got = (ctx._tgPend || new Map()).get(id);
		if (!got || got._fin) return;
		got._fin = 1;
		ctx._tgPend.delete(id);
		let n = 0;
		for (const e0 of got.values()) {
			for (const [h, tg] of e0.v) n += this._tgMerge(ctx, h, tg);
		}
		ctx._tgSyncBusy = false;
		Toast(t('msg.tgsync.done', { n }));
	}
	_tgMerge(ctx, h, tg) { // union 合成（既知のタグは保持・max16）。増加分を返す
		const m = ctx.collection,
			mm = (m.mget && m.mget(h)) || m.metas.get(h) || {};
		if (!m.metas.has(h)) return 0; // 当該画像を持たない行は無視
		const cur = mm.tg || [],
			add = (tg || []).filter(x => !cur.includes(x));
		if (!add.length) return 0;
		m.setTags(h, cur.concat(add).slice(0, 16)).catch(e => ef(e, 'room_app.tgsyncSet'));
		return add.length;
	}
	async _onTY(ctx, p) {
		if (!ctx.session.state.authed) return;
		if (p.k === 'q') { // 応答はタグ情報のみ（h10+tg）。150 件/断片
			if (!p.uid || p.uid === ctx.session.uid) return;
			const items = [];
			for (const x of ctx.collection.roomItems()) {
				const m0 = x.meta || ctx.collection.metas.get(x.h10) || {};
				if ((m0.tg || []).length) items.push([x.h10, m0.tg]);
			}
			const CH = 150;
			for (let s = 0; ; s++) {
				const seg = items.slice(s * CH, (s + 1) * CH);
				ctx.session.sendFrame(Protocol.mk(IR.TY, { k: 'a', to: p.uid, id: p.id, uid: ctx.session.uid, seq: s, la: seg.length < CH ? 1 : 0, v: seg }));
				if (seg.length < CH) break;
			}
			return;
		}
		if (p.k === 'a' && p.to === ctx.session.uid) {
			const got = (ctx._tgPend || new Map()).get(p.id);
			if (!got || got._fin) return;
			const from = p.uid || '';
			if (!got.has(from)) return; // 招かれざる応答（他リクエスト）は無視
			const e0 = got.get(from);
			for (const [h, tg] of (p.v || [])) e0.v.set(h, tg);
			if (p.la) e0.la = 1;
			if ([...got.values()].every(x => x.la)) this._tgFinish(ctx, p.id);
		}
	}

	// v2.27 §54: ヘルプ（当面はアプリ名とバージョン）
	helpForm() {
		const box = this.dlg(t('btn.help'));
		Vw.add(box, 'div', { class: 'ir-helpname', text: IR.APP_NAME });
		Vw.add(box, 'div', { class: 'ir-mut', text: t('lbl.help.ver') + ' ' + IR.APP_VER });
		Vw.add(box, 'h4').textContent = t('ka.sec'); // v2.64 §105: スリープ抑止の解説（手段と限界を明記）
		Vw.add(box, 'div', { class: 'ir-mut' }).textContent = t('ka.help');
	}

	viewCfgForm() {
		const box = this.dlg(t('btn.vcfg'));
		Vw.add(box, 'div', { class: 'ir-mut' }).textContent = t('lbl.vcfg.cols');
		const cur = { ...RoomCalendar.LIST_DEF, ...(this.cfg.LIST_COLS || {}) };
		for (const k of RoomCalendar.LIST_KEYS) {
			const row = Vw.div(box, { class: 'ir-row' }),
				lb = Vw.add(row, 'label', { class: 'ir-remline' }),
				i = Vw.ipt(lb, { type: 'checkbox', name: 'chk-lc-' + k });
			i.checked = cur[k] !== 0 && cur[k] !== false;
			Vw.add(lb, 'span').textContent = t('col.' + k);
			Vw.ael(i, 'change', () => {
				this.cfg.LIST_COLS = { ...(this.cfg.LIST_COLS || {}), [k]: i.checked };
				AppSettings.setNested(`LIST_COLS.${k}`, i.checked).catch(e => {
					this.cfg.LIST_COLS = { ...this.cfg.LIST_COLS, [k]: !i.checked }; // v2.22 §49 方式: 楽観的メモリは失敗時に戻す
					i.checked = !i.checked;
					ef(e, `room_app.cfgPersist.LC.${k}`);
					Toast(t('err.persist'));
				});
				const a = this.activeCtx();
				if (a && a.cal) a.cal.setCols(this.cfg.LIST_COLS);
			});
		}
		// v2.65 §106: 自動スリープ抑止（§105）はオプション。既定 OFF で、ここで有効化した端末だけが
		// 起動時に帯を出す（ヘッダーの 🔅 でもセッション限定で ON にできる。そちらは今回限り）
		Vw.add(box, 'h4').textContent = t('ka.sec');
		Vw.add(box, 'div', { class: 'ir-mut' }).textContent = t('ka.note.opt');
		const karow = Vw.div(box, { class: 'ir-row' }),
			kalbl = Vw.add(karow, 'label', { class: 'ir-remline' }),
			kai = Vw.ipt(kalbl, { type: 'checkbox', name: 'chk-ka-on' });
		kai.checked = this.cfg.KA_ON === true;
		Vw.add(kalbl, 'span').textContent = t('set.ka.on');
		Vw.ael(kai, 'change', () => {
			this.cfg.KA_ON = kai.checked;
			AppSettings.set('KA_ON', kai.checked).catch(e => {
				this.cfg.KA_ON = !kai.checked; // v2.22 §49 方式: 保存に失敗したら楽観的メモリも戻す
				kai.checked = !kai.checked;
				ef(e, 'room_app.cfgPersist.KA');
				Toast(t('err.persist'));
			});
			// 設定を変えた瞬間から効かせる（ON で帯を出す。OFF で帯・動画・超音波をすべて止める）
			if (kai.checked) this.ka.enable().catch(e => ef(e, 'room_app.ka.cfg'));
			else this.ka.disable();
			this.lblHdr();
		});
		// v2.39 §68: 接続情報（WebSocket URL）はログイン/作成画面だけでなく設定画面からも
		Vw.add(box, 'h4').textContent = t('ws.title');
		Vw.add(box, 'div', { class: 'ir-mut' }).textContent = t('ws.note');
		const winp = Vw.ipt(box, { type: 'text', name: 'ir-wsb2', placeholder: location.origin });
		winp.value = (this.cfg && this.cfg.WSBASE) || '';
		const wrow = Vw.div(box, { class: 'ir-row' });
		const weff = Vw.add(wrow, 'span', { class: 'ir-mut' });
		weff.textContent = getWsBase();
		const wapply = v => {
			const raw = String(v).trim();
			if (/[\s,]/.test(raw)) {
				Toast(t('msg.ws.multi'));
				return;
			}
			if (raw && !wsNorm(raw)) {
				Toast(t('msg.ws.bad'));
				return;
			}
			const norm = raw ? wsNorm(raw) : '';
			if (norm && this.cfg.WS_LAN_ONLY !== false && !wsLanOk(norm)) { // §71: LAN 外拒否
				Toast(t('msg.ws.notlan'));
				return;
			}
			winp.value = norm;
			setWsBase(norm);
			this.cfg.WSBASE = norm;
			AppSettings.set('WSBASE', norm).catch(e => ef(e, 'room_app.wsbaseCfg'));
			weff.textContent = getWsBase();
			Toast(t('msg.ws.set') + ' ' + getWsBase());
		};
		const wsv = Vw.btn(wrow, { class: 'ir-btn' });
		Vw.sT(wsv, t('ws.btn.apply'));
		Vw.click(wsv, () => wapply(winp.value));
		const wdf = Vw.btn(wrow, { class: 'ir-btn' });
		Vw.sT(wdf, t('ws.btn.default'));
		Vw.click(wdf, () => wapply(''));
	}

	roomMenu() {
		const ctx = this.activeCtx();
		if (!this.crSelf(ctx)) return; // 作成者本人のみ（§5.3/§6.2）＋ v2.63 §104: 鍵自認端末のみ（部屋設定の入口は UI でも隠れている二重防御）
		const box = this.dlg(t('btn.room.menu'));
		{ // v2.23 §50: 秘密鍵ダウンロード（作成者のみ。他端末のログインフォームへアップロードして移譲）
			const kR = Vw.div(box, { class: 'ir-row' }),
				kb = Vw.btn(kR, { class: 'ir-btn' });
			Vw.sT(kb, t('btn.key.dl'));
			Vw.click(kb, () => this._keyDl(ctx).catch(e => ef(e, 'room_app.keyDl')));
		}
		// QR（§6.4: 生成→検証→PNG DL。平文 pw は作成/再発行後のセッション中のみ保持）
		let qrBox = null; // v1.9 §23: QR 欄はメニュー末尾（QR とその情報の下に要素を置かない）
		const mkQr = () => {
			if (!ctx.plainPw) {
				Vw.rc(qrBox);
				Vw.add(qrBox, 'div', { class: 'ir-mut' }).textContent = t('msg.qr.needpw');
				this.pwCopyRow(qrBox, ctx); // v2.12 §39: 未発行でもボタンは QR 直下に無効表示
				return;
			}
			this.qrInto(qrBox, qrPack(ctx.nb, ctx.plainPw, this._claimFor(ctx)), { file: ctx.rid + '.png', secret: true, note: t('lbl.qr.secret') });
			this.pwCopyRow(qrBox, ctx); // v2.12 §39: QR の直下（発行で再生成され有効化）
		};
		// パスワード再発行（新 seed 算出 → C 送出、§6.3/§8.3）
		const r1 = Vw.div(box, { class: 'ir-row' });
		const iss = Vw.btn(r1, { class: 'ir-btn' });
		Vw.sT(iss, t('btn.pw.issue'));
		Vw.click(iss, async () => {
			try {
				const pw = await AuthChallenge.newPw(this.cfg.PW_BITS);
				const salt = AuthChallenge.saltNormal();
				const seed = await AuthChallenge.seed(pw, ctx.nb, salt, this.cfg.HASH_ROUNDS); // v2.11 §38: origin 無し
				ctx.plainPw = pw;
				ctx.room.pw = seed;
				ctx.room.pwSalt = salt;
				ctx.room.cg = Date.now();
				await this.pushC(ctx);
				Toast(t('msg.pw.issued'));
				mkQr();
			} catch (e) {
				ef(e, 'room_app.issue');
			}
		});
		// 許可オリジン管理（§6.6。xorig=true の部屋のみ実効）
		Vw.add(box, 'h4').textContent = t('btn.oa.manage');
		const oaBox = Vw.div(box, {});
		const paintOa = () => {
			Vw.rc(oaBox);
			for (const o of (ctx.room.oa || [])) {
				const row = Vw.div(oaBox, { class: 'ir-tr' });
				Vw.add(row, 'span').textContent = RoomApp.unB64(o) || o;
				const del = Vw.btn(row, { class: 'ir-btn warn' });
				Vw.sT(del, '×');
				Vw.click(del, () => {
					ctx.room.oa = (ctx.room.oa || []).filter(x => x !== o);
					pushOa();
				});
			}
		};
		const pushOa = async () => {
			ctx.room.cg = Date.now();
			await this.pushC(ctx);
			Toast(t('msg.oa.updated'));
			paintOa();
		};
		const orow = Vw.div(box, { class: 'ir-row' });
		const oin = Vw.ipt(orow, { type: 'text', placeholder: t('btn.oa.manage') });
		const oadd = Vw.btn(orow, { class: 'ir-btn' });
		Vw.sT(oadd, '+');
		Vw.click(oadd, () => {
			const v = (oin.value || '').trim().replace(/\/+$/, '');
			if (!/^https?:\/\//.test(v)) return;
			ctx.room.oa = ctx.room.oa || [];
			const b = RoomApp.nb(v);
			if (!ctx.room.oa.includes(b)) ctx.room.oa.push(b);
			oin.value = '';
			pushOa();
		});
		paintOa();
		// モード切替（§6.8 作成者専権）。v2.2 §26: ON/OFF トグルの代わりに 同期/通常 のラジオスイッチ
		const r2 = Vw.div(box, { class: 'ir-row' });
		Vw.add(r2, 'span').textContent = t('lbl.mode');
		const srvCur = ctx.room.srvOn === true || ctx.room.srvOn === 'true';
		const rs = Vw.add(r2, 'span', { class: 'ir-rsw' });
		const mkMode = (on, key) => {
			const lb = Vw.add(rs, 'label', { class: 'ir-rw' });
			const ip = Vw.ipt(lb, { type: 'radio', name: 'ir-mode' });
			ip.checked = srvCur === on;
			Vw.add(lb, 'span').textContent = t(key);
			Vw.ael(ip, 'change', async () => {
				if (!ip.checked) return;
				try {
					ctx.room.srvOn = on;
					ctx.room.cg = Date.now();
					await this.pushC(ctx);
					Toast(t(on ? 'msg.srv.on' : 'msg.srv.off'));
					this.renderRoom(ctx.rid); // 同期枠（§26）を即時反映
				} catch (e) {
					ef(e, 'room_app.srvMode');
				}
			});
		};
		mkMode(true, 'mode.sync');
		mkMode(false, 'mode.normal');
		// 退室・タブ閉じる（§5.2）
		const r3 = Vw.div(box, { class: 'ir-row' });
		const lv = Vw.btn(r3, { class: 'ir-btn warn' });
		Vw.sT(lv, t('btn.leave'));
		Vw.click(lv, () => {
			box._close(); // H4: dlg.close() 経由（keydown 解除）
			this.logout(ctx.rid);
		});
		// QR（§6.4）は最終セクション（v1.9 §23: QR+情報の下に表示要素なし）
		Vw.add(box, 'h4').textContent = t('btn.qr');
		qrBox = Vw.div(box, {});
		mkQr();
	}
	// C フレーム送出 + room.json 永続化（§8.3。cg 単調増加、旧い C は受信側無視）
	async pushC(ctx) {
		const o = {
			rid: ctx.rid, uid: ctx.uid, cr: ctx.room.cr, cg: ctx.room.cg,
			pw: ctx.room.pw, pwSalt: ctx.room.pwSalt,
			srvOn: ctx.room.srvOn === true || ctx.room.srvOn === 'true',
			xorig: ctx.room.xorig === true || ctx.room.xorig === 'true',
			oa: ctx.room.oa || [],
			mx: +ctx.room.mx || 0, // 追加仕様: 単一画像上限（bytes）
		};
		// v2.62 §103: cr を新しく宣言する C には seed 知識証明を同封する。証明のない cr 変更は受信側が
		// 採用しない（部屋名だけを知る第三者の takeover で、既存メンバーの room.json の cr が書き換わらない）。
		if (ctx.session && ctx.session.crAttest) {
			const at = await ctx.session.crAttest(o.cr, o.cg);
			if (at) Object.assign(o, at);
		}
		const cl = (ctx.room && ctx.room.claim) || this._claimFor(ctx); // v2.30 §57: 公式 claim 周知（受領側の self 判定基準）
		if (cl) o.claim = cl;
		if (ctx._delSig) { // v2.23 §50: 作成者移譲の証明（旧鍵署名）。移譲直後の初 C 一回だけ同封
			o.del = ctx._delSig;
			delete ctx._delSig;
		}
		if (ctx.session && ctx.session.adoptConfig) { // v2.57 §98: 配信した値を自セッションへも反映（採決に使う seed・J 検知時の C 再周知・§6.8 srvOn 判定が古い値のままにならないため）
			try {
				await ctx.session.adoptConfig(o);
			} catch (e) {
				ef(e, 'room_app.pushC.adopt');
			}
		}
		try {
			ctx.session.sendFrame(Protocol.mk('C', o));
		} catch (e) {
			ef(e, 'room_app.sendC');
		}
		if (!this.opfsOk) return;
		try {
			await OPFS.w(STORAGE.roomFile(ctx.rid), Y.s2u(JSON.stringify({
				rid: ctx.rid, nm: ctx.room.nm, pw: o.pw, pwSalt: o.pwSalt, srvOn: o.srvOn,
				cr: o.cr, cg: o.cg, xorig: o.xorig, oa: o.oa, mx: o.mx || 0, seedV: 2, // v2.11 §38: 現行 seed 方式の版印
			})).buffer);
		} catch (e) {
			ef(e, 'room_app.saveRoom');
		}
	}
}
