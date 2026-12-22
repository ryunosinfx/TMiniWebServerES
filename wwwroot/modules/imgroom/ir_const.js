/** @module modules/imgroom/ir_const.js @version 0.1.0 @see docs/img_room_spec.md */
// ImageRoom 定数（仕様 §11 設定既定値、§8.2 ir 種別、§10 ストレージ相対パス、§7.3 rid）
import { Y, H } from '../../Y.js';

// 仕様 §11 の既定値。user_settings.json とマージされ、AppSettings.cfg が正（本オブジェクトは既定値のみ）
export const CFG = {
	// v2.3 §27: 名前初期値の語彙（createForm でランダム選択）
	names: ['ponta', 'sanae', 'rin', 'tama', 'hana', 'yuki', 'sora', 'hikari', 'kaede', 'konatsu', 'mosuke', 'tsubaki'],
	GRID_COLS: 4,
	GRID_ROWS: 8,
	SLIDE_MS: 3000, // v1.8 §22: スライドショーの 1 枚あたり表示 ms
	WS_LAN_ONLY: true, // v2.42 §71: ws 接続先は LAN アドレス限定（user_settings で無効化可）

	THUMB_PX: 64, // 表示サイズ（v1.6 §20: ピッカーで 32/64/96/128 選択可・user_settings 永続）
	THUMB_BASE_PX: 128, // サムネイル生成・交換・シートコマの基準一辺（v1.6 §20: contain 正方形。小さい画像は長辺 128 まで拡大）
	THUMB_OPTS: [32, 64, 96, 128], // 表示サイズ選択肢（画面上部/下部ピッカー）
	SHEET_FMT: 'image/jpeg',
	SHEET_Q: 0.72,
	// v2.76 §117: 実測で 1 MB の転送時間の 95% 以上が「1 フレーム待つ間隔」だった
	// （8192 素 / 100ms で 1 MB ≒ 13 秒）。素 10240 バイトは base64url で 13654 文字、
	// フレーム全体で約 13.7 KB なので p2p_file の MAX_FRAME(15000)・IR.WS_MAX_BYTES(15360)・
	// サーバーの TMWS_MAX_MSG_SIZE（既定 64 KiB に引き上げ）のすべてに収まる。
	CHUNK_RAW: 10240,
	CHUNK_GAP_MS: 20, // 弱中継／弱端末への詰め込みを防ぐ最小の間隔（0 にしない）
	IN_TRANSFERS: 1,
	OUT_TRANSFERS: 2,
	REQ_TIMEOUT: 8000,
	STALL_MS: 10000,
	MAX_RETRY: 2,
	// v2.75 §116: 保持者が「持っているが送出槽が埋まっている」（A st=busy）と答えた場合、
	// 同じ相手をこの時間まで時間をおいて再試行する。第三者のクリックが 2 人の転送で
	// 即失敗するのを防ぐ（総当りは busy 相手には無応答なので使わない）。
	BUSY_WAIT_MS: 60000,
	THUMB_PASS_MS: 6, // v2.70 §111: サムネイル実体化 1 パスの時間予算（ms）。超過分は次パスへ（スマホで入力が詰まらないため）
	THUMB_REL_PX: 1400, // v2.80 §121: サムネイル実体化を解除する余白（生成側の WIN_PAD_PX より広く持つ）
	// v2.69 §110: 既知の保持者が全員外れたとき、部屋全体へ「誰か持ってない？」と聞く（写しを持つ
	// 参加者が助かる）。応答は Q_FLOOD_JITTER 内でばらす
	Q_FLOOD: 1,
	Q_FLOOD_JITTER: 1400,
	// v2.71 §112: 幽霊保持者（退出済み・スリープ）で取得が詰まらないための設定
	Q_SOFT_MS: 2500, // 既知保持者への Q が無応答のとき、この時刻で総当り Q を並走させる
	PEER_HB_MS: 20000, // 自端末の生存通知 J(hb) 周期（0 で無効）
	PEER_TTL_MS: 150000, // この時間フレームが観測されなかった参加者を一覧から除く（0 で無効）。
	// 隠れタブのタイマ間引き（約 1 分周期）で生存通知が遅れることがあるため、猶予は 2 分超にとる
	SHEET_BCAST_MIN_MS: 30000,
	SHEET_JITTER_MS: 10000,
	TRASH_KEEP_DAYS: 30,
	ZIP_CHUNK_MB: 10,
	// 一時退避（追加仕様 v1.3 §15.8）
	HIBER_AFTER_MS: 12 * 3600 * 1000, // 12h 超で退避→リロード
	HIBER_TTL_MS: 5 * 60 * 1000, // 退避条目の有効期間（5 分）
	HIBER_CHECK_MS: 60 * 1000,
	HIBER_WAIT_MAX_MS: 5 * 60 * 1000, // 安全点待ち上限（超過で強制）
	HIBER_JITTER_MS: 30 * 1000, // 複数タブの同時リロードずらし
	// サーバーモード低メモリ化（追加仕様 v1.3）
	CELL_CAP: 12, // セル/日あたり初期表示上限（v1.5 §19。『+N 件』で cap×4 ずつ展開）
	SCACHE_MAX: 64, // objectURL/base64 スライスキャッシュ上限（通常）
	SRV_SCACHE_MAX: 8, // サーバーモードは厳しめ
	G_HOLD_MS: 30000, // 送信完了 chunks の G 再送保持（通常）
	SRV_G_HOLD_MS: 10000, // サーバーモードは供給数が多いため短縮
	CAL_WINDOW_PAGES: 3,
	CR_PROBE_MS: 2500, // v2.62 §103: 作成者特権（room.json の cr==自 uid）発動前の在室確認窓。応答があれば採決で決着
	CAL_VIRT_ROWS: true, // v2.60 §101: 節内のスロットを行単位の窓化（false で従来どおり全スロット生成）
	MAX_IMG_BYTES: 10 * 1024 * 1024, // 単一画像上限の既定(10MB)。部屋作成時に room.mx(bytes) で上書き可(§追加仕様)
	HASH_ROUNDS: 10,
	PW_BITS: 512,
	CAL_VIEW: 'month',
	LIST_VIEW: false, // v2.24 §51: リスト表示モードのトグル（ブラウザ保存・全部屋共通）
	TAG_BADGES: false, // v2.24 §51: 画像のみモードのサムネイル下タグバッジ（既定非表示）
	LIST_COLS: { th: 1, nm: 1, uid: 1, dt: 1, tg: 1, hs: 1 }, // v2.24 §51: リストで表示する要素（チェックボックス設定・共通）
	QR_SIZE_PX: 256,
	QR_CORRECT_LEVEL: 'H',
	QR_VERIFY_RETRY: 8,
	// v2.64 §105: 自動スリープ（ロック）抑止。ロゴ下の帯状動画と 20kHz 以上のホワイトノイズで
	// 「画面使用中」を示す best-effort 機能。超音波の出力開始は毎回タップを要求し、音量は上限 clamp。
	KA_ON: false, // オプション。既定 OFF（§106）。表示設定で true にした端末だけ起動時に帯を出す（ヘッダー 🔅 で都度 ON 可）
	KA_GAIN: 0.02, // 超音波ノイズの利得（0〜0.06 に clamp。0.06 ≒ -24 dBFS）
	KA_HZ: 20000, // 通過帯域の下限 Hz。20000 未満の指定は受け付けない（可聴域に下げない）
};

// フレーム種別（仕様 §8.2 表と一致）
export const IR = {
	APP_NAME: 'ImageRoom', // v2.27 §54: ヘルプ表示（アプリ名・バージョンは spec ステータスと同期して更新）
	APP_VER: '2.80', // spec ステータス行と同期（§113）
	// v2.68 §109: サーバーは 1 フレーム 16 KiB 超過で close(1009) する（RFC 6455 §7.4.1）。
	// 送出前にこの上限を見る（下の安全値を超えたら送らずに診断する）。TG などの一括配信は
	// ページ化してこの値に収める
	WS_MAX_BYTES: 15 * 1024,
	WS_GUARD_CHARS: 6000, // 実バイト数を測る判定の入口（ASCII 前提の下限。超えたら TextEncoder で測る）
	TG_PAGE_BYTES: 6000, // タグ登録表を 1 フレームに詰める際の目安予算（WS_MAX_BYTES の 2 ページ分以下）
	W: 'W', // 参加要求（認証前可）
	O: 'O', // 認証採決
	C: 'C', // 部屋設定通知
	J: 'J', // 参加告知
	B: 'B', // 退出告知
	M: 'M', // インベントリ manifest（シート索引を含む、§7.4）
	S: 'S', // シート転送開始ヘッダ
	T: 'T', // シート取得要求
	Q: 'Q', // 本体取得要求
	H: 'H', // 本体転送開始ヘッダ
	A: 'A', // 応答ステータス ok|nf|busy
	G: 'G', // chunk 再送要求
	K: 'K', // v2.71 §112: 受信取り下げ（受け手がやめた転送を送出側に伝え、送出枠を空ける）
	X: 'X', // 画像削除通知
	TG: 'g', // タグ登録表（部屋一括管理ファイル）同期: q=照会 / reg=一括（追加仕様 v2.19 §46。ir は 1 文字規約）
	TY: 'y', // v2.27 §54: タグ同期フレーム（q=依頼 / a=断片応答。タグ情報のみ）
	P: 'p', // v2.38 §66: サムネイルのみ取得（q=依頼 / h,i,n,d=断片）→ room_app ルータ
};

// 認証系 ir（認証前に受理/送出可、§8.2）
export const IR_AUTH = ['W', 'O', 'C'];

// OPFS 相対パス（'imgroom' ハッシュルート直下、仕様 §10）
export const STORAGE = {
	rooms: 'rooms',
	bodies: 'bodies',
	meta: 'meta',
	userFile: 'user_settings.json',
	stateFile: 'app_state.json',
	roomFile: rid => `rooms/${rid}/room.json`,
	manifest: (rid, uid) => `rooms/${rid}/manifest.${uid}.json`,
	history: rid => `rooms/${rid}/history.json`,
	autodl: rid => `rooms/${rid}/autodl.json`,
	sheet: (rid, uid, idx, h) => `rooms/${rid}/sheet/${uid}_${idx}.s${CFG.THUMB_BASE_PX || 96}.${h}`, // v1.6 §20: 基準 px を文件名に焼き込み（px 変更で旧シート失効）
	sheetDir: rid => `rooms/${rid}/sheet`,
	sheetIdx: (rid, uid) => `rooms/${rid}/sheetidx.${uid}.json`, // 群指紋（v1.5 §19: 起動時 collage 再計算スキップ判定）
};

// 仕様 §7.3:
// rid = Y.B2U(H.d(部屋名, 4) 先頭16文字 + '-' + Y.B2U(部屋名b64url 先頭16文字))
export const ridOf = async nameB64U => {
	const h4 = await H.d(Y.U2u(nameB64U), 4); // 部屋名バイト列を 4 回スクラム（b64url 文字列返却）
	return h4.slice(0, 16) + '-' + Y.B2U(nameB64U.slice(0, 16));
};

// 仕様 §9.6/§5.1: QR 経由での部屋指定は #<部屋名b64url>。rid はここで再計算
// v2.4 §28: WebSocket ベース URL は既定このサイト。上書きは AppSettings('WSBASE') 永続（wsNorm で正規化）
export const WS_PREFIX = 'TMIWS1:';
let wsBase = '';
export const setWsBase = v => {
	wsBase = typeof v === 'string' ? v.trim().replace(/\/+$/, '') : '';
};
export const getWsBase = () => wsBase || location.origin;
export const wsNorm = raw => { // http→ws / https→wss。ws(s) はそのまま。不正は ''
	try {
		const s = (raw || '').trim();
		if (!/^(wss?|https?):\/\//i.test(s)) return '';
		const u = new URL(s),
			p = u.protocol === 'wss:' || u.protocol === 'ws:' ? u.protocol : u.protocol === 'https:' ? 'wss:' : 'ws:';
		return (p + '//' + u.host + u.pathname).replace(/\/+$/, '');
	} catch (e) {
		return '';
	}
};
// v2.42 §71: システム特性上 ws サーバーは LAN 内（オレオレ wss 前提）。接続先 host の LAN 判定
export const isLanHost = h => {
	h = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
	if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.lan')) return true;
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
	if (m) {
		const a = +m[1], b = +m[2];
		return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31);
	}
	if (/^f[cd][0-9a-f]{2}:/i.test(h)) return true; // IPv6 ULA fc00::/7
	if (/^fe[89ab][0-9a-f]:/i.test(h)) return true; // IPv6 link-local fe80::/10
	return false; // ホスト名は .local/.lan（mDNS の LAN 前提）のみ可
};
export const wsLanOk = base => {
	try {
		return isLanHost(new URL(base).hostname);
	} catch (e) {
		return false;
	}
};
export const wsUrl = rid => `${getWsBase()}/ws/chat/${rid}`;

// 仕様 §6.4 QR ペイロード: TMIWR1:<ridB64U の代わりに部屋名b64url>:<password>（ASCII のみ）
export const QR_PREFIX = 'TMIWR1:';
export const qrPack = (nameB64U, pw, claim) => `${QR_PREFIX}${nameB64U}:${pw}${claim ? '#' + claim : ''}`; // v2.20 §47: クレーム(#ct.cr.pk.sg)を同梱
export const qrUnpack = s => {
	if (!s || !s.startsWith(QR_PREFIX)) return null;
	const rest = s.slice(QR_PREFIX.length);
	const i = rest.indexOf(':');
	if (i < 1) return null;
	let pwPart = rest.slice(i + 1),
		claim = '';
	const j = pwPart.indexOf('#'); // pw は b64url（# を含まない、§6.3 newPw）
	if (j >= 0) {
		claim = pwPart.slice(j + 1);
		pwPart = pwPart.slice(0, j);
	}
	return { nameB64U: rest.slice(0, i), pw: pwPart.replace(/ +$/, ''), claim }; // 末尾スペースは検証ループ由来なので除去（§6.4）
};
// v2.20 §47: 部屋作成者クレーム。`<ct>.<crB64U>.<pkB64U>.<sgB64U>`（ct=作成時刻 ms、cr=参加者名 b64url(utf8)、
// pk=SPKI 公開鍵 b64url、sg=RSA-SHA256(JSON 文字列 {nm,uid,ct}) の SHA-256 ダイジェストを秘密鍵で署名した b64url）
export const claimMake = ({ ct, cr, pk, sg }) => `${ct}.${cr}.${pk}.${sg}`;
export const claimParse = s => {
	if (!s || typeof s !== 'string') return null;
	const a = s.split('.');
	if (a.length !== 4 || !/^\d{1,20}$/.test(a[0])) return null;
	for (const x of a.slice(1)) if (!x || !/^[A-Za-z0-9_-]+$/.test(x)) return null;
	return { ct: +a[0], cr: a[1], pk: a[2], sg: a[3] };
};
