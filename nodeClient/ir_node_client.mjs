#!/usr/bin/env node
// ImageRoom 常駐ノード（サーバーモード相当のヘッドレスクライアント）。
// ブラウザ版と同じ wire プロトコル（WS エンベロープ + ir フレーム）で部屋に滞在し、
//   ・既存メンバーの認証採決（W→O）に応じる（ノードが唯一の常駐メンバーでも部屋に入れる）
//   ・自分の保持画像を M で周知し、Q received に応じて本体を配送する（A/H/chunk/G/K）
//   ・他メンバーの M から新着を見つけて自動 DL する（サーバーモードの自動ダウンロード）
//   ・J / J{hb:1} / B で生存と退出を伝える（v2.71 §112 の一覧収束と同じ約束）
//   ・X（削除通知）で本体と索引を捨てる
// 保存は OPFS の代わりにファイルシステム（--data の直下に同じ相対パス体系）。
// 使い方: node nodeClient/ir_node_client.mjs --base http://192.168.2.14:8080 --room 部屋名 --uid SRV1 --pw-env IR_PW --data ./srvdata
//        （ブラウザの QR をそのまま使える: --qr-env IR_QR。部屋名は #<部屋名b64url> と同じ導出で rid 化）
//        設定ファイル（接続先・部屋名・ユーザー名・パスワード）: --config ir_node_config.json
//        部屋の新規作成 + 手元への QR 出力: --config に {"create":true}（qr.svg・invite.txt を書き、端末に ASCII QR も出す）
import './ir_node_shim.mjs';
import { parseArgs } from 'node:util';
import { Y, H, B } from '../wwwroot/Y.js';
import { WSClient } from '../wwwroot/modules/ws_client.js';
import { AuthChallenge } from '../wwwroot/modules/auth_challenge.js';
import { FileTransfer } from '../wwwroot/modules/p2p_file.js';
import { Protocol } from '../wwwroot/modules/imgroom/ir_protocol.js';
import { CFG, IR, STORAGE, ridOf, setWsBase, wsUrl, wsNorm, wsLanOk, qrUnpack } from '../wwwroot/modules/imgroom/ir_const.js';
import { NodeStore } from './ir_node_store.mjs';
import { qrPack } from '../wwwroot/modules/imgroom/ir_const.js';
import { qrMatrix, toSvg, toAscii, verifyQr } from './ir_node_qr.mjs';
import { existsSync, chmodSync, readFileSync } from 'node:fs';
import { dirname, resolve, isAbsolute } from 'node:path';

const CREATED = 'created.json'; // 作成モードでつくった部屋の特定情報（部屋名・pw）。再起動時の再利用用
const MODES = ['normal', 'keep', 'sync', 'server'],
	enc = new TextEncoder(),
	dec = new TextDecoder();

function log(...a) {
	console.log(new Date().toISOString().slice(11, 23), ...a);
}

const { values: opt } = parseArgs({
	options: {
		base: { type: 'string' }, // http(s)://host:port または ws(s)://…（ブラウザと同じオリジン）
		origin: { type: 'string' }, // 認証 ho/hor に使うオリジン（既定は --base を http(s) に正規化）
		room: { type: 'string' }, // 部屋名（rid はここから算出、QR の #<部屋名b64url> と同じ）
		rid: { type: 'string' }, // 既知の rid を直接指定（接続先確定用。認証には部屋名 b64url も必要）
		nm: { type: 'string' }, // 部屋名の b64url（QR が無いとき用。seed はこれで作る）
		uid: { type: 'string' },
		pw: { type: 'string' }, // 部屋パスワード（argv に残るので --pw-env を推奨）
		'pw-env': { type: 'string' }, // 環境変数名（既定 IR_PW）
		qr: { type: 'string' }, // QR 文字列 TMIWR1:<部屋名b64url>:<pw>
		'qr-env': { type: 'string' }, // 環境変数名（既定 IR_QR）
		mode: { type: 'string' }, // server（既定）/ sync / keep / normal
		data: { type: 'string' }, // 保存ルート（既定 ./srvdata）
		autodl: { type: 'string' }, // on（既定）/ off
		'allow-empty': { type: 'string' }, // 採決者が 0 名のときに単独認証可（on/off、既定 on）
		'srv-on': { type: 'string' }, // サーバーモード許可とみなす（on/off、既定 on。C で知るまで暫定）
		rounds: { type: 'string' }, // ハッシュ反復数（既定 CFG.HASH_ROUNDS=10）
		'no-lan-check': { type: 'boolean' }, // LAN 限定チェック（WS_LAN_ONLY）を無効化
		once: { type: 'boolean' }, // 初期同期（自周知＋既存分の自動 DL 完了）まで待って終了
		config: { type: 'string' }, // JSON 設定ファイル（接続先・部屋名・ユーザー名・パスワードなど）
		create: { type: 'boolean' }, // 部屋を新規作成（部屋名・パスワードが無ければ自動生成）
		force: { type: 'boolean' }, // 手元に room.json があっても作り直す
		'qr-out': { type: 'string' }, // QR/招待メモの出力先（既定 rooms/<rid>/qr.svg と invite.txt）
		'no-qr-ascii': { type: 'boolean' }, // 端末に QR を印刷しない
		help: { type: 'boolean' },
	},
});
if (opt.help) {
	console.log(`ImageRoom 常駐ノード（クライアント版サーバーモード、APP_VER ${IR.APP_VER}）
  --base URL      接続先（http/https/ws/wss。ブラウザで開いているオリジンと同じにする）
  --room 部屋名   部屋名から rid を算出  |  --rid <rid> 直接指定
  --uid ID        ノードのユーザー ID
  --pw-env VAR    部屋パスワードを環境変数から（既定 IR_PW）。--pw は argv に残るため非推奨
  --qr-env VAR    QR 文字列（TMIWR1:…）を環境変数から（部屋名と pw をここから取れる）
  --data DIR      保存ルート（既定 ./srvdata。bodies/<h10>, meta/<h10>.json, rooms/<rid>/…）
  --mode server   既定 server。sync/keep/normal も可（§5.7/§6.7 の salt 規則に沿う）
  --autodl on     既定 on。他メンバーの M に出た未保持画像を自動取得する
  --once          初期同期までで終了（検査用）
  --no-lan-check  WS_LAN_ONLY（LAN アドレス限定）を無効化
  --config F      JSON 設定ファイル（CLI > ファイル > 環境変数の順）。例:
                    { "base":"http://192.168.2.14:8080", "room":"部屋名", "uid":"SRV1",
                      "pwEnv":"IR_PW", "data":"./srvdata", "mode":"server", "create":true }
  --create        部屋を新規作成。--room が無ければ部屋名を、--pw/IR_PW が無ければパスワードを作る。
                  作成時、QR（qr.svg）と招待メモ（invite.txt: URL・QR ペイロード・pw）を手元に書き、
                  端末に ASCII QR も出す（--no-qr-ascii で抑止、--qr-out で出力先）
  --force         手元に room.json があっても作成し直す
  --qr-out P      QR/招待メモの出力先（既定 <data>/rooms/<rid>/qr.svg と invite.txt）`);
	process.exit(0);
}

// ---- 設定解決（CLI > --config JSON > 環境変数）----
let CF = {};
if (opt.config) {
	if (!existsSync(opt.config)) throw Error('--config のファイルがありません: ' + opt.config);
	CF = JSON.parse(readFileSync(opt.config, 'utf8'));
	if (!CF || typeof CF !== 'object') throw Error('--config はオブジェクトでありません');
	// 設定ファイル内の相対パスは「ファイルの置き場」基準で読む（起動時の cwd に左右されない）
	if (CF.data && !isAbsolute(CF.data)) CF.data = resolve(dirname(opt.config), CF.data);
	if (CF.qrOut && !isAbsolute(CF.qrOut)) CF.qrOut = resolve(dirname(opt.config), CF.qrOut);
}
const sv = (cli, key, dflt = '') => (cli !== undefined && cli !== '' ? String(cli) : CF[key] === undefined ? dflt : String(CF[key]));
const bv = (cli, key, dflt = false) => {
	const v = cli !== undefined ? cli : CF[key];
	if (v === undefined) return dflt;
	return !(v === false || String(v) === 'off' || +v === 0);
};
const base = sv(opt.base, 'base') || process.env.IR_BASE || '';
if (!base) throw Error('--base がありません（例: --base http://192.168.2.14:8080）');
const norm = wsNorm(base);
if (!norm) throw Error('--base が解釈できません: ' + base);
// --base が ws(s) のときは認証 ho/hor に使うオリジン（http(s)://host:port）に正規化する（§6.2）
const originHttp = (sv(opt.origin, 'origin') || norm).replace(/^wss?:\/\//, m => (m === 'wss://' ? 'https://' : 'http://'));
if (CFG.WS_LAN_ONLY && !opt['no-lan-check'] && CF.lanCheck !== false && !wsLanOk(originHttp)) {
	throw Error(`接続先 ${originHttp} は LAN アドレスではありません（既定では LAN 限定）。使うなら --no-lan-check`);
}
setWsBase(originHttp); // ir_const の location.origin 参照を差し替える（wsUrl がここを見る）

// QR があれば部屋名・パスワードをそこから取る
let nameB64U = '',
	nmRaw = sv(opt.room, 'room');
let pw = sv(opt.pw, 'pw') || process.env[sv(opt['pw-env'], 'pwEnv', 'IR_PW')] || '';
const qrStr = sv(opt.qr, 'qrStr') || process.env[sv(opt['qr-env'], 'qrEnv', 'IR_QR')] || '';
if (qrStr) {
	const u = qrUnpack(qrStr);
	if (!u) throw Error('--qr が TMIWR1: 形式ではありません');
	nameB64U = u.nameB64U;
	if (!pw) pw = u.pw;
}
const uid = sv(opt.uid, 'uid', 'SRV1');
const mode = sv(opt.mode, 'mode', 'server');
if (!MODES.includes(mode)) throw Error('--mode が不正: ' + mode);
const dataDir = sv(opt.data, 'data', './srvdata');
const autodl = bv(opt.autodl, 'autodl', true);
const allowEmpty = bv(opt['allow-empty'], 'allowEmpty', true);
let srvOn = bv(opt['srv-on'], 'srvOn', true);
const rounds = Number(sv(opt.rounds, 'rounds') || CFG.HASH_ROUNDS || 10) || CFG.HASH_ROUNDS || 10;
const wantCreate = bv(opt.create, 'create', false),
	force = bv(opt.force, 'force', false),
	qrOut = sv(opt['qr-out'], 'qrOut'),
	qrAscii = !(opt['no-qr-ascii'] || CF.qrAscii === false);
opt.once = bv(opt.once, 'once', false); // 下の処理共通で見るので解決値を戻す

const store = new NodeStore(dataDir);
// 部屋名 b64url（QR > --nm/設定 > --room）と rid を §7.3 の式で決める
if (!nameB64U) {
	const nmv = opt.nm || CF.nm;
	if (nmv) nameB64U = nmv;
	else if (nmRaw) nameB64U = Y.u2U(enc.encode(nmRaw));
}
// 作成モードで部屋名が未指定なら、このノードが前に作成した部屋（created.json）を再利用する。
// これが無いと再起動のたびに新しい部屋名で作ってしまい、保持データから離れてしまう。
let reused = false; // このノードが以前作成した部屋に戻る経路（作成し直しではない）
if (wantCreate && !nameB64U && !nmRaw && !sv(opt.rid, 'rid')) {
	const prev = await store.readJson(CREATED, null);
	if (prev && prev.nm) {
		reused = true;
		nameB64U = prev.nm;
		nmRaw = prev.nmRaw || '';
		if (!pw) pw = prev.pw || '';
		log('このノードが作成済みの部屋を再利用:', nmRaw || nameB64U, '（' + CREATED + '）');
	}
}
if (wantCreate) {
	if (!nameB64U) {
		nmRaw = 'ROOM-' + rndName(6);
		nameB64U = Y.u2U(enc.encode(nmRaw));
		log('部屋名を作りました:', nmRaw);
	}
	if (!pw) {
		pw = await AuthChallenge.newPw(CFG.PW_BITS);
		log('パスワードを生成しました（invite.txt に平文で保存します）');
	}
}
let rid = sv(opt.rid, 'rid');
if (!rid) {
	if (!nameB64U) throw Error('部屋が特定できません（--room / --nm / --qr / --rid を与えるか、"create": true で作成）');
	rid = await ridOf(nameB64U);
}
if (!pw) throw Error('部屋パスワードがありません（--pw / 設定の "pw" / "pwEnv" で指定するか、"create": true で自動生成）');

// 手元の部屋記録（ブラウザ版 room.json と同じ形。pw 欄には seed が入る・§6.1）
let room = await store.readJson(STORAGE.roomFile(rid), null);
if (wantCreate && !reused) {
	if (room && !force) throw Error(`手元に部屋記録があります（${STORAGE.roomFile(rid)}）。作り直すなら --force`);
	room = {
		rid, nm: nameB64U, pw: '', pwSalt: AuthChallenge.saltNormal(),
		srvOn: opt['srv-on'] === undefined && CF.srvOn === undefined ? true : srvOn, // 作成時は既定 ON（§6.8）
		cr: uid, cg: Date.now(), xorig: CF.xorig === true, oa: Array.isArray(CF.oa) ? CF.oa : [], mx: Number(CF.mx) || 0,
	};
	await store.writeJson(STORAGE.roomFile(rid), room); // pw(seed) は下で計算して書き戻す
	const cinfo = { rid, nm: nameB64U, nmRaw, pw, at: Date.now() }; // 再起動時に同じ部屋へ戻すため（pw 平文・600）
	await store.writeJson(CREATED, cinfo);
	try {
		chmodSync(store.p(CREATED), 0o600); // pw 平文なので他者読取不可に
	} catch (e) {
		log('chmod に失敗', CREATED, e.message);
	}
	log('部屋を作成しました:', store.p(STORAGE.roomFile(rid)), 'nm=' + nameB64U);
}
if (room && opt['srv-on'] === undefined && CF.srvOn === undefined) srvOn = room.srvOn === true; // 採決側 srvOn も部屋記録に合わせる
log(`rid=${rid} uid=${uid} mode=${mode} origin=${originHttp} data=${dataDir} autodl=${autodl ? 'on' : 'off'}${wantCreate ? ' create=on' : ''}`);

// ---- 認証材料（§6.2/§6.3/§6.7）----
// 実装（room_app 作成・room_session再参加）は seed = seedSaltedHash(password|**部屋名 b64url**|salt)
// で計算する（§4 の表記 ridB64U に対して実コードは nm を渡している。相互運用は実コードに合わせる）。
// server モードでは seed のソルトを現在 UTC 月に固定するため、§6.7 の免除で再ログインが不要になる。
if (!nameB64U && opt.nm) nameB64U = opt.nm;
if (!nameB64U) throw Error('認証には部屋名 b64url が必要です（--room か --qr か --nm を指定してください。--rid だけでは通りません）');
const saltJoin = mode === 'server' ? AuthChallenge.saltServer() : AuthChallenge.saltNormal();
const saltSeed = mode === 'server' ? AuthChallenge.saltNormal() : saltJoin;
const seed = await AuthChallenge.seed(pw, nameB64U, saltSeed, rounds);
log('nm=' + nameB64U.slice(0, 24) + ' seedSalt=' + saltSeed + ' joinSalt=' + saltJoin);
const { ho, hor } = await AuthChallenge.originHashes(originHttp, rounds);
if (wantCreate && room) {
	room.pw = seed; // 作成時に計算した seed を保管（ブラウザ版 doCreate と同じ・§6.1）
	await store.writeJson(STORAGE.roomFile(rid), room);
}

// ---- 手元への QR 出力（§6.4 のペイロード。作成時、または --qr-out 指定時）----
if ((wantCreate && !reused) || qrOut) await emitQr(); // 再利用時に QR を毎度書き直す必要は無い
async function emitQr() {
	const payload = qrPack(nameB64U, pw),
		link = originHttp + '/img_room.html#' + encodeURIComponent(nameB64U),
		lvl = CFG.QR_CORRECT_LEVEL || 'H',
		md = qrMatrix(payload, lvl),
		n = md.getModuleCount(),
		cell = Math.max(2, Math.round((CFG.QR_SIZE_PX || 256) / (n + 8))),
		dir = qrOut ? (/\.(svg|txt)$/i.test(qrOut) ? dirname(qrOut) : qrOut) : `rooms/${rid}`,
		svgPath = /\.txt$/i.test(qrOut || '') ? qrOut : dir + '/qr.svg',
		txtPath = /\.txt$/i.test(qrOut || '') ? qrOut : dir + '/invite.txt';
	const mem = await store.readJson(STORAGE.roomFile(rid), null) || room || {};
	await store.write(svgPath, toSvg(md, cell, 4));
	await store.write(txtPath, [
		'ImageRoom 招待（APP_VER ' + IR.APP_VER + '）',
		'  部屋名     : ' + (nmRaw || unB64(nameB64U) || nameB64U),
		'  rid        : ' + rid,
		'  接続先     : ' + originHttp,
		'  URL        : ' + link,
		'  QR ペイロード: ' + payload,
		'  パスワード  : ' + pw,
		'  作成時刻   : ' + new Date(mem.cg || Date.now()).toISOString(),
		'  サーバーモード許可: ' + (mem.srvOn ? 'ON' : 'OFF') + '（§6.8。ブラウザの部屋設定メニューでも変更可）',
		'',
		'注意: このファイルにはパスワードが平文で入っています（権限 600）。',
		'ブラウザでは QR を読み込むか、URL を開いてこのパスワードを入力してください。',
	].join('\n') + '\n');
	for (const f of [svgPath, txtPath]) {
		try {
			chmodSync(store.p(f), 0o600); // pw を含むので他者読取不可にしておく
		} catch (e) {
			log('chmod に失敗', f, e.message);
		}
	}
	const v = await verifyQr(payload, lvl); // 生成→復号→原文一致（§6.4 と同じ検証を Node で）
	log(`QR を書きました ${store.p(svgPath)}（${n}x${n}・cell ${cell}px・復号検証 ${v.ok ? 'OK' : 'NG'}` + (v.ok ? '' : ` 復号=${v.decoded}`) + '）');
	log('招待メモ ' + store.p(txtPath) + '  URL ' + link);
	if (qrAscii) {
		console.log('\nこの QR をブラウザで読み取ってください:\n');
		console.log(toAscii(md, 2));
		console.log('\nQR ペイロード: ' + payload + '\n');
	}
}
function unB64(u) {
	try {
		return dec.decode(Y.U2u(u));
	} catch {
		return '';
	}
}
function rndName(len = 6) {
	const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
	let s = '';
	const b = crypto.getRandomValues(new Uint8Array(len));
	for (let i = 0; i < len; i++) s += A[b[i] % A.length];
	return s;
}

// ---- ローカル状態（manifest.<uid>.json に相当）----
const manifest = await store.readJson(STORAGE.manifest(rid, uid), []);
const entries = new Map(); // h10 -> manifest entry（ peers の M から得たもの含む）
for (const e of manifest) if (e && e.h) entries.set(e.h, e);
const known = new Map(); // h10 -> {u: 最終 announced uid, ts}
const held = new Set(await store.heldH10());
const peerHolds = new Map(); // uid -> Set(h10)
const roster = new Map(); // uid -> {t, md, ls}
let gen = 0, // M/J の世代（再参加で増やす）
	jGen = Date.now(),
	joinedAt = Date.now(),
	authed = false;
log(`保持 ${held.size} 件・manifest ${entries.size} 件`);
const saveManifest = async () => {
	const mine = [...entries.values()].filter(e => held.has(e.h));
	await store.writeJson(STORAGE.manifest(rid, uid), mine);
};

// ---- 転送エンジン（ブラウザと同一実装。wire 互換はここで保証される）----
const transfer = new FileTransfer({
	uid,
	gHoldMs: mode === 'server' ? CFG.SRV_G_HOLD_MS || 10000 : undefined,
	cfg: Object.assign({}, CFG, {
		// サーバーモード低メモリ化（§11 の SRV_*）: 再送窓を短く、送出枠は browser と同じ運用
		CHUNK_GAP_MS: CFG.CHUNK_GAP_MS,
		Q_FLOOD_JITTER: CFG.Q_FLOOD_JITTER,
	}),
	send: s => wsSend(s),
});
transfer.onNeedBody = async (h10, fromUid) => {
	if (!held.has(h10)) { // 非保持（§8.2 の nf）
		log('Q に nf を返す（非保持）', h10, fromUid || '');
		return 'nf';
	}
	try {
		const u8 = await store.read(`${STORAGE.bodies}/${h10}`),
			e = entries.get(h10) || {};
		return { ab: new Uint8Array(u8).buffer, n: e.n, t: e.t }; // gzip はエンジン自動（§8.4）。Node の Buffer はプール共有なのでコピーする
	} catch (err) {
		log('onNeedBody 読み出し失敗', h10, err.message);
		return 'nf';
	}
};
// ---- 送出 ----
let ws = null;
const wsSend = s => {
	const str = typeof s === 'string' ? s : JSON.stringify(s);
	if (!ws || !ws.send(ws.mk('C', str))) return false; // アプリ層は chat（cmd C）で流す（§8.2）
	return true;
};
const frame = (ir, o = {}) => wsSend(Protocol.mk(ir, o));

// ---- 認証: 参加側（W 送出 → O 採決収集）----
let anonce = AuthChallenge.newAnonce(),
	vote = null;
const seenAnonce = new Set(); // 採決側としての重複 W 対策（§6.2）
async function sendW(again) {
	const at = await AuthChallenge.at({ ho, seed, hor, uid, salt: saltJoin, anonce }, rounds);
	frame('W', { uid, mode, salt: saltJoin, anonce, ho, hor, at });
	log(again ? 'W 再送（採決待ち）' : 'W 送出（認証開始）', 'salt=' + saltJoin);
}
function startAuth() {
	vote = { anonce, got: new Set(), nok: new Set(), need: new Set(), t0: Date.now() };
	sendW(false);
	setTimeout(() => { // 採決が遅いメンバーへ W をもう一度（§97 の遅延採決窓と同じ考え方）
		if (authed || !vote) return;
		if (!vote.got.size && !vote.need.size) { // 誰も名乗りません＝部屋に在席者がいない
			if (allowEmpty) return authOk('採決者 0 名（部屋に他の在席者がいないため単独認証）');
			return fail('既存メンバーの採決が得られませんでした');
		}
		sendW(true);
	}, CFG.REQ_TIMEOUT || 8000);
	setTimeout(() => {
		if (authed) return;
		const v = vote;
		vote = null;
		if (!v) return;
		if (v.nok.size) return fail('採決が不 OK（パスワード・ソルト・オリジンのいずれかが不一致）');
		if (v.got.size) return authOk('採決 OK: ' + [...v.got].join(','));
		if (allowEmpty) return authOk('採決者 0 名（部屋に他の在席者がいないため単独認証）');
		fail('既存メンバーの採決が得られませんでした');
	}, (CFG.REQ_TIMEOUT || 8000) * 3);
}
function maybeEndVote() {
	if (!vote || authed) return;
	if (vote.nok.size) return fail('既存メンバーの採決が不 OK');
	if (!vote.got.size) return;
	for (const u of vote.need) if (!vote.got.has(u)) return; // まだ待っている在席者がいる
	authOk('全採決 OK（' + [...vote.got].join(',') + '）を即時受信');
}
function fail(why) {
	log('認証失敗:', why);
	shutdown(2);
}
function authOk(why) {
	authed = true;
	joinedAt = Date.now();
	log('認証 OK —', why);
	frame('J', { uid, gen: jGen, grid: [CFG.GRID_COLS || 4, CFG.GRID_ROWS || 8], md: mode }); // §6.5 名乗り
	roster.set(uid, { t: joinedAt, md: mode, ls: Date.now() });
	if (room) sendC(false); // 部屋設定を配る（作成した／手元に room.json がある）
	announce(); // 自保持を周知（§7.4）
	startTimers();
	if (opt.once) onceProbe();
}

// ---- 認証: 採決側（既存メンバーとして W に O を返す）----
async function voteFor(p, from) {
	if (!p.anonce || seenAnonce.has(p.anonce)) return; // 重複 W は処理しない（§6.2）
	seenAnonce.add(p.anonce);
	if (seenAnonce.size > 256) seenAnonce.delete(seenAnonce.values().next().value); // 記憶は直近のみ
	let ok = false,
		why = '';
	if (!MODES.includes(p.mode)) {
		why = 'mode';
	} else if (p.mode === 'server') {
		if (!srvOn) {
			why = 'salt.srvOn';
		} else if (!/^\d{8}$/.test(p.salt || '') || +p.salt > +AuthChallenge.saltServer()) why = 'salt.fmt';
	} else if (p.salt !== AuthChallenge.saltNormal()) why = 'salt.month';
	if (!why) {
		const hh = await AuthChallenge.originHashes(originHttp, rounds);
		if (hh.ho !== p.ho || hh.hor !== p.hor) {
			why = 'origin';
			log('採決 deny origin 不一致（相手は別オリジンで計算）', p.uid);
		}
	}
	if (!why) {
		const at = await AuthChallenge.at({ ho: p.ho, seed, hor: p.hor, uid: p.uid, salt: p.salt, anonce: p.anonce }, rounds);
		if (at !== p.at) {
			why = 'pw';
		} else ok = true;
	}
	frame('O', { to: p.uid, anonce: p.anonce, ok });
	log(`採決 ${p.uid} mode=${p.mode} → ${ok ? 'OK' : '不 OK（' + why + '）'}`);
}

// ---- 生存・退出（§6.5 / v2.71 §112）----
let hbT = 0,
	ttlT = 0,
	mT = 0;
function startTimers() {
	hbT = setInterval(() => {
		frame('J', { uid, gen: jGen, grid: [CFG.GRID_COLS || 4, CFG.GRID_ROWS || 8], md: mode, hb: 1 });
	}, CFG.PEER_HB_MS || 20000);
	ttlT = setInterval(() => { // 観測の途切れた参加者を一覧から落とす（幽霊保持者対策）
		const now = Date.now(),
			ttl = CFG.PEER_TTL_MS || 150000;
		for (const [u, x] of roster) {
			if (u === uid) continue;
			if (now - (x.ls || x.t || now) > ttl) {
				roster.delete(u);
				dropPeer(u);
				log('TTL で参加者を除去（フレーム観測なし）', u);
			}
		}
	}, 10000);
	mT = setInterval(() => announce(), (CFG.SHEET_BCAST_MIN_MS || 30000) + Math.floor(Math.random() * (CFG.SHEET_JITTER_MS || 10000)));
}
function dropPeer(u) {
	peerHolds.delete(u);
}

// ---- 部屋設定 C（§6.1/§6.8: 作成者が設定と seed を配る。§103 の seed 知識証明を添える）----
async function sendC(again) {
	if (!room || !authed) return;
	const o = {
		rid, uid, cr: room.cr, cg: +room.cg || 0, pw: seed, pwSalt: room.pwSalt || saltSeed,
		srvOn, xorig: room.xorig === true, oa: room.oa || [], mx: +room.mx || 0,
	};
	const an = 'cr:' + rid + ':' + o.cr + ':' + o.cg;
	try {
		const crat = await AuthChallenge.at({ ho, seed, hor, uid: o.cr, salt: o.pwSalt, anonce: an }, rounds);
		Object.assign(o, { ho, hor, anonce: an, cratSalt: o.pwSalt, crat }); // 検証側が再計算して照合する（§103）
	} catch (e) {
		log('C の attest 生成に失敗', e.message);
	}
	frame('C', o);
	log('C 配信' + (again ? '（新参加者へ）' : '') + ' srvOn=' + (srvOn ? 'on' : 'off') + ' cr=' + o.cr);
}

// ---- M 周知（§7.4: 1 ページ 64 件。sheets 索引は自が配送するスライス）----
function mPages() {
	const list = [...entries.values()].filter(e => held.has(e.h));
	const pages = [];
	for (let i = 0; i < list.length; i += 64) pages.push(list.slice(i, i + 64));
	return pages.length ? pages : [[]];
}
function announce() {
	if (!authed) return;
	const pages = mPages();
	pages.forEach(m => frame('M', { uid, gen, sheets: [], m }));
	log(`M 周知 ${held.size} 件（${pages.length} ページ）gen=${gen}`);
}

// ---- 自動ダウンロード（サーバーモードの職責: 部屋の新着を自 bodies に常備する）----
let dlQueue = [],
	dlBusy = false,
	dlDone = 0,
	dlFail = 0;
function queueAutodl() {
	if (!autodl || !authed) return;
	for (const [u, hs] of peerHolds) {
		if (u === uid) continue;
		for (const h of hs) {
			if (held.has(h) || dlQueue.some(q => q.h10 === h)) continue;
			dlQueue.push({ h10: h, holders: holdersOf(h) });
		}
	}
	pumpDl();
}
function dropHolds(h) { // 索引は暫定値。「nf」を返した相手の索引は外して数え直す（§7.4）
	peerHolds.forEach(s => s.delete(h));
}
function holdersOf(h) {
	const out = [];
	for (const [u, hs] of peerHolds) if (u !== uid && hs.has(h)) out.push(u);
	return out;
}
async function pumpDl() {
	if (dlBusy || !dlQueue.length) return;
	dlBusy = true;
	while (dlQueue.length) {
		const q = dlQueue.shift();
		if (held.has(q.h10)) continue;
		if (!q.holders.length) q.holders = holdersOf(q.h10);
		if (!q.holders.length) {
			dlFail++;
			log('自動 DL 断念（保持者が一覧上いない）', q.h10);
			continue;
		}
		const t0 = Date.now();
		try {
			const ab = await transfer.fetch({ h10: q.h10, holders: q.holders, prio: 0 });
			const u8 = new Uint8Array(ab);
			const chk = Y.B2U(await H.d(u8, rounds)); // h10 はコンテンツハッシュ（§7.1）
			if (chk !== q.h10) {
				dlFail++;
				log('自動 DL 検証不一致', q.h10, '←', chk);
				continue;
			}
			await store.write(`${STORAGE.bodies}/${q.h10}`, u8);
			const e = entries.get(q.h10) || { h: q.h10 };
			await store.writeJson(STORAGE.meta + '/' + q.h10 + '.json', e);
			entries.set(q.h10, e);
			held.add(q.h10);
			dlDone++;
			log(`自動 DL 完了 ${q.h10} (${u8.length} B, ${Date.now() - t0} ms) 保持 ${held.size} 件`);
			await saveManifest();
			announce(); // 保持者として自己索引を更新（§7.4）
		} catch (err) {
			dlFail++;
			log('自動 DL 失敗', q.h10, err.message);
			if (String(err.message || '').includes('nf')) dropHolds(q.h10); // 相手が手元に無い: 索引から外し、次周知を待つ
		}
	}
	dlBusy = false;
	onceProbe();
}

// ---- 受信ルーティング（§8.5: p2p 系はエンジンへ、残りはここで処理）----
let nMsg = 0;
function onMsg(data) {
	let env;
	try {
		env = JSON.parse(data);
	} catch {
		return;
	}
	if (!env || typeof env !== 'object') return;
	const msg = env.msg;
	if (typeof msg !== 'string' || !msg) return; // ENTER/LEAVE/HB など信封のみ（§108）
	const from = env.userId;
	if (from === uid) return; // 自前反射は無視（中継は broadcast）
	nMsg++;
	if (transfer.feed(msg, from)) return; // Q/H/A/G/K/~chunk（§8.2/§8.6）
	const p = Protocol.parse(msg);
	if (!p) return;
	switch (p.ir) {
		case 'W':
			if (from) voteFor(p, from);
			break;
		case 'O': // 採決（参加側の受信）
			if (vote && p.anonce === vote.anonce && (!p.to || p.to === uid)) {
				vote.got.add(from);
				if (p.ok !== true) {
					vote.nok.add(from);
					log('採決で不 OK を受けた', from, '（パスワード／ソルト／オリジン／サーバーモード許可のいずれかが不一致。部屋側の決定なので理由は来ない）');
				}
				maybeEndVote(); // 既知メンバーの採決が揃った時点で即時通過する（待機窓を待たない）
			}
			break;
		case 'C': // 部屋設定（作成者からの配信。§6.8 の srvOn をここから知る）
			if (typeof p.srvOn === 'boolean') {
				if (p.srvOn !== srvOn) log('srvOn を部屋の告知に合わせる', srvOn, '→', p.srvOn);
				srvOn = p.srvOn;
			}
			break;
		case 'J': {
			const now = Date.now();
			if (p.hb && !p.to) { // 生存通知（v2.71 §112）
				const x = roster.get(p.uid);
				if (x) x.ls = now;
				break;
			}
			if (!authed && vote && p.uid !== uid) vote.need.add(p.uid); // 採決窓に見えた在席者は必須採決者（§6.2 の need と同じ）
			if (p.to) { // 名乗り折返し。me が相手の自己情報（uid は折返しの対象者）なので me を採用する
				const who = (p.me && p.me.uid) || (p.to === uid ? p.uid : '');
				if (who && who !== uid) {
					const x = roster.get(who) || { t: (p.me && +p.me.at) || (p.at && +p.at) || now };
					x.md = (p.me && p.me.md) || p.md || x.md;
					x.ls = now;
					roster.set(who, x);
					log('参加者を認知（折返し）', who, x.md || '');
				}
				break;
			}
			const isNew = !roster.has(p.uid);
			roster.set(p.uid, { t: isNew ? now : roster.get(p.uid).t, md: p.md, ls: now });
			if (isNew) {
				log('参加者増', p.uid, p.md || '', '— 自己紹介と自索引を再周知');
				frame('J', { to: p.uid, uid: p.uid, at: now, me: { uid, md: mode } }); // 名乗り折返し（§6.5）
				frame('J', { uid, gen: jGen, grid: [CFG.GRID_COLS || 4, CFG.GRID_ROWS || 8], md: mode });
				if (room) sendC(true); // 新参加者へ部屋設定を再配信（ブラウザ版と同じ）
				setTimeout(() => announce(), 1000 + Math.floor(Math.random() * 3000)); // 新参加者へ M（§9.4）
			}
			break;
		}
		case 'B':
			if (roster.delete(p.uid)) {
				dropPeer(p.uid);
				log('退出（B）', p.uid, '— 一覧から除去');
			}
			break;
		case 'M': {
			if (!p.uid || !Array.isArray(p.m)) break;
			// p.m は manifest エントリ列。p.sheets はスライス索引（本ノードは v1 では配送しない）
			const s = peerHolds.get(p.uid) || new Set();
			peerHolds.set(p.uid, s);
			for (const e of p.m) {
				if (!e || !e.h) continue;
				const old = entries.get(e.h);
				entries.set(e.h, Object.assign({}, old || {}, e));
				known.set(e.h, { u: p.uid, ts: Date.now() });
				s.add(e.h);
			}
			if (Array.isArray(p.sheets) && p.sheets.length) { // 相手のスライスを記憶（将来の配送用）
				for (const sh of p.sheets) if (sh && sh.id) known.set('sheet:' + sh.id, { u: p.uid, ts: Date.now() });
			}
			queueAutodl();
			break;
		}
		case 'X': // 削除通知（§9.9）: 索引と本体を捨てる
			if (p.h) {
				if (entries.delete(p.h)) {
					held.delete(p.h);
					peerHolds.forEach(s => s.delete(p.h));
					store.del(`${STORAGE.bodies}/${p.h}`).then(() => saveManifest()).catch(e => log('X 削除でファイル消去に失敗', p.h, e.message));
					store.del(`${STORAGE.meta}/${p.h}.json`).catch(() => {});
					log('X で削除', p.h, '— 保持', held.size, '件');
				}
			}
			break;
		default:
			break; // S/T/p/y/g などはブラウザ側の責務（ノードは v1 では応答しない、README に記載）
	}
}

// ---- 接続 ----
function connect() {
	ws = new WSClient({ url: wsUrl(rid), userId: uid, hbMs: 25000, idleMs: 60000 });
	ws.onOpen = () => {
		log('接続');
		authed = false;
		jGen = Date.now();
		gen++;
		startAuth();
	};
	ws.onMessage = d => {
		try {
			onMsg(d);
		} catch (e) {
			log('受信処理で例外', e && e.message);
		}
	};
	ws.onClose = info => {
		log('切断', 'code=' + (info && info.code) + (info && info.reason ? ' ' + info.reason : ''), info && info.intentional ? '（意図的）' : '（再接続する）');
		authed = false;
		clearInterval(hbT);
		clearInterval(ttlT);
		clearInterval(mT);
	};
	ws.onRetry = (n, d) => log(`再接続 ${n} 回目（${d} ms 後）`);
	ws.connect().catch(() => {});
}

// ---- --once: 初期同期（自周知＋既存分の自動 DL）まで待つ ----
let onceSeen = 0;
function onceProbe() {
	if (!opt.once || authed !== true) return;
	const pending = [...peerHolds.values()].reduce((a, s) => a + [...s].filter(h => !held.has(h)).length, 0);
	if (pending > 0 || dlBusy) return;
	onceSeen++;
	if (onceSeen < 2) return;
	log(`初期同期完了（DL ${dlDone} 件・失敗 ${dlFail} 件・受信 ${nMsg} 帧）→ --once なので終了`);
	shutdown(0);
}
if (opt.once) setInterval(onceProbe, 2000); // 取得物が無い場合も --once は収束判定を受ける
let shutting = false;
async function shutdown(code) {
	if (shutting) return;
	shutting = true;
	try {
		if (authed) frame('B', { uid }); // v2.71 §112: 退出告知（一覧を即座に収束させる）
		if (ws) ws.leave();
		await saveManifest();
	} catch (e) {}
	clearInterval(hbT);
	clearInterval(ttlT);
	clearInterval(mT);
	log(`終了（DL ${dlDone} 件・失敗 ${dlFail} 件・保持 ${held.size} 件・受信 ${nMsg} 帧）`);
	setTimeout(() => process.exit(code || 0), 120);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
connect();
