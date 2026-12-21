#!/usr/bin/env node
// ImageRoom 常駐ノード（サーバーモード相当のヘッドレスクライアント）。
// ブラウザ版と同じ wire プロトコル（WS エンベロープ + ir フレーム）で部屋に滞在し、
//   ・既存メンバーの認証採決（W→O）に応じる（ノードが唯一の常駐成员でも部屋に入れる）
//   ・自分の保持画像を M で周知し、Q received に応じて本体を配送する（A/H/chunk/G/K）
//   ・他メンバーの M から新着を見つけて自動 DL する（サーバーモードの自動ダウンロード）
//   ・J / J{hb:1} / B で生存と退出を伝える（v2.71 §112 の一覧収束と同じ約束）
//   ・X（削除通知）で本体と索引を捨てる
// 保存は OPFS の代わりにファイルシステム（--data の直下に同じ相対パス体系）。
// 使い方: node nodeClient/ir_node_client.mjs --base http://192.168.2.14:8080 --room 部屋名 --uid SRV1 --pw-env IR_PW --data ./srvdata
//        （ブラウザの QR をそのまま使える: --qr-env IR_QR。部屋名は #<部屋名b64url> と同じ導出で rid 化）
import './ir_node_shim.mjs';
import { parseArgs } from 'node:util';
import { Y, H, B } from '../wwwroot/Y.js';
import { WSClient } from '../wwwroot/modules/ws_client.js';
import { AuthChallenge } from '../wwwroot/modules/auth_challenge.js';
import { FileTransfer } from '../wwwroot/modules/p2p_file.js';
import { Protocol } from '../wwwroot/modules/imgroom/ir_protocol.js';
import { CFG, STORAGE, ridOf, setWsBase, wsUrl, wsNorm, wsLanOk, qrUnpack } from '../wwwroot/modules/imgroom/ir_const.js';
import { NodeStore } from './ir_node_store.mjs';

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
		help: { type: 'boolean' },
	},
});
if (opt.help) {
	console.log(`ImageRoom 常駐ノード（クライアント版サーバーモード、APP_VER ${CFG.APP_VER}）
  --base URL      接続先（http/https/ws/wss。ブラウザで開いているオリジンと同じにする）
  --room 部屋名   部屋名から rid を算出  |  --rid <rid> 直接指定
  --uid ID        ノードのユーザー ID
  --pw-env VAR    部屋パスワードを環境変数から（既定 IR_PW）。--pw は argv に残るため非推奨
  --qr-env VAR    QR 文字列（TMIWR1:…）を環境変数から（部屋名と pw をここから取れる）
  --data DIR      保存ルート（既定 ./srvdata。bodies/<h10>, meta/<h10>.json, rooms/<rid>/…）
  --mode server   既定 server。sync/keep/normal も可（§5.7/§6.7 の salt 規則に沿う）
  --autodl on     既定 on。他メンバーの M に出た未保持画像を自動取得する
  --once          初期同期までで終了（検査用）
  --no-lan-check  WS_LAN_ONLY（LAN アドレス限定）を無効化`);
	process.exit(0);
}

const base = opt.base || process.env.IR_BASE || '';
if (!base) throw Error('--base がありません（例: --base http://192.168.2.14:8080）');
const norm = wsNorm(base);
if (!norm) throw Error('--base が解釈できません: ' + base);
// --base が ws(s) のときは認証 ho/hor に使うオリジン（http(s)://host:port）に正規化する（§6.2）
const originHttp = opt.origin ? opt.origin.replace(/^wss?:\/\//, m => (m === 'wss://' ? 'https://' : 'http://')) : norm.replace(/^wss?:\/\//, m => (m === 'wss://' ? 'https://' : 'http://'));
if (CFG.WS_LAN_ONLY && !opt['no-lan-check'] && !wsLanOk(originHttp)) {
	throw Error(`接続先 ${originHttp} は LAN アドレスではありません（既定では LAN 限定）。使うなら --no-lan-check`);
}
setWsBase(originHttp); // ir_const の location.origin 参照を差し替える（wsUrl がここを見る）

// QR があれば部屋名・パスワードをそこから取る
let nameB64U = '',
	pw = opt.pw || process.env[opt['pw-env'] || 'IR_PW'] || '';
const qrStr = opt.qr || process.env[opt['qr-env'] || 'IR_QR'] || '';
if (qrStr) {
	const u = qrUnpack(qrStr);
	if (!u) throw Error('--qr が TMIWR1: 形式ではありません');
	nameB64U = u.nameB64U;
	if (!pw) pw = u.pw;
}
const uid = opt.uid || 'SRV1';
const mode = opt.mode || 'server';
if (!MODES.includes(mode)) throw Error('--mode が不正: ' + mode);
if (!pw) throw Error('部屋パスワードがありません（--pw-env IR_PW か --qr-env IR_QR を使ってください）');
const dataDir = opt.data || './srvdata';
const autodl = (opt.autodl || 'on') !== 'off';
const allowEmpty = (opt['allow-empty'] || 'on') !== 'off';
let srvOn = (opt['srv-on'] || 'on') !== 'off';
const rounds = Number(opt.rounds) > 0 ? Number(opt.rounds) : CFG.HASH_ROUNDS || 10;

const store = new NodeStore(dataDir);
// rid: --rid 直接、または部屋名（--room）/QR の b64url から §7.3 の式で再計算
let rid = opt.rid || '';
if (!rid) {
	if (!nameB64U && !opt.room) throw Error('--room か --rid か --qr が必要です');
	if (!nameB64U) nameB64U = Y.u2U(enc.encode(opt.room));
	rid = await ridOf(nameB64U);
}
log(`rid=${rid} uid=${uid} mode=${mode} origin=${originHttp} data=${dataDir} autodl=${autodl ? 'on' : 'off'}`);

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
