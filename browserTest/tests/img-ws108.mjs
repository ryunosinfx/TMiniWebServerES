// v2.67 §108: スマホ実環境で起きた 2 つの問題への回帰検査（ブラウザ）
//   A) ログインボタンを押してから完了まで画面が変わらない → 進行モーダル（接続/承認/読込・経過秒・中止）
//   B) ログインできるのに ON/OFF を繰り返す → 切断直後は「再接続中」、短時間の切断では通知しない、
//      復帰（タブ復帰・network online）ではバックオフを待たずに再接続、heartbeat と無応答見切り
// サーバー側の接続整理（HTTP と WS の枠分割・PING/無応答解放・CLOSE 応答）は tests/ws-conn108.mjs 側。
// 実行: cd browserTest && PLAYWRIGHT_BROWSERS_PATH=../.playwright-browsers node tests/img-ws108.mjs
//      BROWSER=firefox を付けると Firefox でも同じ検査を通す。
import { launchEngine } from './lib.mjs';

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
const ROOM = 'IR108' + Date.now().toString(36).toUpperCase().slice(-5);
const PW = 'TEST-PW-123';
const { name, browser } = await launchEngine();
const errors = [];
const mk = async label => {
	const c = await browser.newContext({ locale: 'ja-JP', viewport: { width: 900, height: 1300 } });
	const p = await c.newPage();
	p.on('pageerror', e => errors.push(`[${label}] ${e}`));
	p.on('console', m => {
		if (m.type() === 'error') errors.push(`[${label}] console ${m.text().slice(0, 160)}`);
	});
	return p;
};
const checks = {};
const ck = (k, v, note) => {
	checks[k] = !!v;
	console.log('  "' + k + '": ' + !!v);
	if (!v) console.log('CHECKFAIL ' + k + (note ? ' :: ' + note : ''));
};

const A = await mk('A'), B = await mk('B');
await A.goto(BASE + '/img_room.html');
await A.waitForSelector('button:has-text("部屋作成")', { timeout: 20000 });
await A.click('button:has-text("部屋作成")');
await A.fill('input[name="ir-cn"]', ROOM);
await A.fill('input[name="ir-cuid"]', 'PONTA');
await A.fill('input[name="ir-cpw"]', PW);
await A.click('.ir-frm button:has-text("部屋作成")');
await A.waitForSelector('input[type=file]', { timeout: 25000 }); // A は認証済み（B の採決者）

// ---- 1) §108: ログインボタンを押した直後から進行モーダルが出る ----
await B.goto(BASE + '/img_room.html');
await B.waitForSelector('button:has-text("参加")', { timeout: 20000 });
await B.click('button:has-text("参加")');
await B.fill('input[name="ir-nm"]', ROOM);
await B.fill('input[name="ir-uid"]', 'PONKO');
await B.fill('input[name="ir-pw"]', PW);
await B.click('.ir-frm button:has-text("ログイン")');
try {
	await B.waitForSelector('.ir-busy', { timeout: 3000 }); // §108: タップ直後に出る（遅くとも openRoom 前）
} catch (e) {
	console.log('noBusyAtAll108');
}
const busyNow = await B.evaluate(() => {
	const el = document.querySelector('.ir-busy');
	if (!el) return null;
	const step = el.querySelector('.ir-buystep');
	return {
		title: (el.querySelector('.ir-buyttl') || {}).textContent || '',
		step: step ? step.textContent : '',
		k: step ? step.dataset.k : '',
		spinner: !!el.querySelector('.ir-buysp'),
		cancel: [...el.querySelectorAll('button')].map(x => x.textContent),
		hintHidden: (el.querySelector('.ir-buyhint') || {}).hidden,
	};
});
ck('busyShown108', !!busyNow && busyNow.spinner && !!busyNow.cancel.length, JSON.stringify(busyNow));
ck('busyTitle108', !!busyNow && busyNow.title === 'ログインしています', JSON.stringify(busyNow));
ck('busyStepConn108', !!busyNow && busyNow.k === 'busy.conn', JSON.stringify(busyNow));
ck('busyHintHiddenEarly108', !!busyNow && busyNow.hintHidden !== false, JSON.stringify(busyNow));
const stepSeq = [];
for (let i = 0; i < 40; i++) {
	const k = await B.evaluate(() => {
		const el = document.querySelector('.ir-busy .ir-buystep');
		return el ? el.dataset.k || '' : '';
	});
	if (k) stepSeq.push(k);
	await B.waitForTimeout(120);
}
ck('busyStepProgress108', stepSeq.length > 0, JSON.stringify(stepSeq.slice(0, 8)));
await B.waitForFunction(() => {
	const a = window.__IRAPP, c = a.rooms.get(a.active);
	return !!c && c.session.state.authed === true;
}, null, { timeout: 40000 }); // 認証完了（ログイン画面の file input で判定しない）
await B.waitForTimeout(400);
ck('busyGone108', (await B.$$('.ir-busy')).length === 0, 'login 完了でモーダルは消える');

// ---- 2) 低速でも「時間がかかっている」ヒントと中止ができる ----
const slow = await B.evaluate(() => {
	const a = window.__IRAPP;
	a.showBusy('Z1');
	if (!a._busy) return null;
	a._busy.t0 = Date.now() - 9000;
	a.busyTick();
	const el = document.querySelector('.ir-busy');
	const r = {
		hint: el.querySelector('.ir-buyhint').hidden,
		elap: el.querySelector('.ir-buyel').textContent,
		step: el.querySelector('.ir-buystep').dataset.k,
	};
	a.closeBusy();
	return r;
});
ck('busySlowHint108', !!slow && slow.hint !== true && /9/.test(slow.elap), JSON.stringify(slow));
const cancel = await B.evaluate(() => {
	const a = window.__IRAPP, rid = a.active, ctx = a.rooms.get(rid);
	if (!ctx) return null;
	a.showBusy(rid);
	const s = ctx.session;
	let hit = false;
	const orig = s.cancelLogin.bind(s);
	s.cancelLogin = () => {
		hit = true;
		orig();
	};
	document.querySelector('.ir-busy button').click();
	const r = { hit, pend: !!s._login, toasts: [...document.querySelectorAll('.ir-toast')].map(x => x.textContent) };
	a.closeBusy();
	return r;
});
ck('busyCancel108', !!cancel && cancel.hit && !cancel.pend, JSON.stringify(cancel));

// ---- 3) 切断直後は OFF にせず「再接続中」。戻ったら回復通知 ----
await B.evaluate(() => {
	window.__toasts = [];
	const pick = () => [...document.querySelectorAll('.ir-toast')].forEach(x => {
		const s = x.textContent || '';
		if (!window.__toasts.includes(s)) window.__toasts.push(s);
	});
	setInterval(pick, 200);
});
const ridB = await B.evaluate(() => window.__IRAPP.active);
await B.evaluate(() => {
	const s = window.__IRAPP.rooms.get(window.__IRAPP.active).session;
	s.ws.reconnectMs = [4000, 8000]; // 再接続を遅らせて「再接続中」の窓を見る
	s.ws.ws.close(); // 端末側の切断（Wi-Fi 断）相当。サーバーは気づかないふりをする
});
// サーバーが CLOSE を応答して閉むまで時間がかかる（修正前は応答せず无限待ち）ので、
// close が完了してセッションが「再接続中」になるまで待つ
try {
	await B.waitForFunction(() => {
		const s = window.__IRAPP.rooms.get(window.__IRAPP.active).session;
		return s.state.reconn === true && s.state.online === false;
	}, null, { timeout: 8000 });
} catch (e) {
	console.log('neverReconnState108');
}
const recDiag = await B.evaluate(() => {
	const s = window.__IRAPP.rooms.get(window.__IRAPP.active).session, st = s.state;
	return {
		online: st.online,
		reconn: st.reconn,
		retryN: st.retryN,
		rec: [...document.querySelectorAll('.ir-tab .ir-bdgrec')].map(x => x.textContent),
		ttl: [...document.querySelectorAll('.ir-tab .ir-bdgrec')].map(x => x.title),
		off: [...document.querySelectorAll('.ir-tab .ir-bdgoff')].map(x => x.textContent),
		toasts: window.__toasts.slice(),
	};
});
ck('reconnBadge108', recDiag.rec.length >= 1 && recDiag.off.length === 0 && recDiag.reconn === true, JSON.stringify(recDiag));
ck('closeCodeTitle108', recDiag.ttl.some(x => /code \d{4}/.test(x)), JSON.stringify(recDiag.ttl)); // v2.67 §108: 切断理由が読める
ck('noQuickOfflineToast108', !recDiag.toasts.some(x => x.includes('オフライン')), JSON.stringify(recDiag.toasts));
let back = false;
try {
	await B.waitForSelector('.ir-tab .ir-bdgon', { timeout: 9000 });
	back = true;
} catch (e) {
	console.log('kaNoBack108', await B.evaluate(() => window.__IRAPP.rooms.get(window.__IRAPP.active).session.state));
}
ck('reconnectBack108', back);

// ---- 4) 長い切断では「オフライン」→回復時に「接続を回復しました」 ----
await B.evaluate(() => {
	window.__toasts = []; // §108: ここからの通知だけを見る（前の切断テストの通知は除外）
	const s = window.__IRAPP.rooms.get(window.__IRAPP.active).session;
	s.ws.reconnectMs = [9000]; // 再接続を 9 秒後にして「offline が続く」状況をつくる
	s.ws.ws.close();
});
await B.waitForTimeout(1600);
const earlyToasts = await B.evaluate(() => window.__toasts.slice());
const tl = [];
for (let i = 0; i < 14; i++) {
	tl.push(await B.evaluate(() => {
		const s = window.__IRAPP.rooms.get(window.__IRAPP.active).session;
		return [Math.round(performance.now() / 100) % 1000, s.state.online, s.state.reconn, s.state.retryN, [...document.querySelectorAll('.ir-toast')].map(x => x.textContent.slice(0, 12)), !!window.__IRAPP.rooms.get(window.__IRAPP.active)._offT];
	}));
	await B.waitForTimeout(700);
}
console.log('toastTimeline108 ' + JSON.stringify(tl));
ck('offlineToastNotYet108', !earlyToasts.some(x => x.includes('オフライン')), JSON.stringify(earlyToasts));
await B.waitForTimeout(4200);
const lateToasts = await B.evaluate(() => window.__toasts.slice());
ck('offlineToastSlow108', lateToasts.some(x => x.includes('オフライン')), JSON.stringify(lateToasts));
try {
	await B.waitForSelector('.ir-tab .ir-bdgon', { timeout: 14000 });
} catch (e) {
	console.log('noBackSlow108');
}
await B.waitForTimeout(600);
ck('recoveredToast108', (await B.evaluate(() => window.__toasts.slice())).some(x => x.includes('接続を回復')), JSON.stringify(await B.evaluate(() => window.__toasts.slice())));

// ---- 5) タブ復帰（visibilitychange）でバックオフを待たずに再接続しに行く ----
await B.evaluate(() => {
	const s = window.__IRAPP.rooms.get(window.__IRAPP.active).session;
	s.ws.reconnectMs = [60000]; // 放置すれば 60 秒待つ状況にする
	s.ws.ws.close();
});
// CLOSE の応答で完全に閉じた状態（＝バックオフ待ち）にしてから復帰イベントを見る
await B.waitForFunction(() => {
	const s = window.__IRAPP.rooms.get(window.__IRAPP.active).session;
	return s.state.reconn === true && s.state.online === false && !s.ws.ws;
}, null, { timeout: 9000 });
await B.waitForTimeout(400);
await B.evaluate(() => {
	Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true });
	document.dispatchEvent(new Event('visibilitychange'));
});
await B.waitForTimeout(300);
const nudged = await B.evaluate(() => {
	const s = window.__IRAPP.rooms.get(window.__IRAPP.active).session;
	let hits = 0;
	const orig = s.ws.nudge.bind(s.ws);
	s.ws.nudge = () => {
		hits++;
		return orig();
	};
	Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
	document.dispatchEvent(new Event('visibilitychange'));
	return { hits, timer: !!s.ws.timer, ws: !!s.ws.ws, rs: s.ws.ws ? s.ws.ws.readyState : -1 };
});
ck('nudgeOnVisible108', nudged.hits >= 1 && !nudged.timer, JSON.stringify(nudged));
await B.waitForTimeout(5000); // CLOSE の応答・ handshake を含めて待つ
ck('nudgeReconnected108', await B.evaluate(() => {
	const s = window.__IRAPP.rooms.get(window.__IRAPP.active).session;
	return s.state.online === true && !!document.querySelector('.ir-tab .ir-bdgon');
}));

// ---- 6) heartbeat(HB) の往復と、無応答接続の見切り（WSClient を直接使う） ----
const hb = await B.evaluate(async () => {
	const m = await import('/modules/ws_client.js');
	const c = new m.WSClient({ url: location.origin.replace(/^http/, 'ws') + '/ws/chat/IR108PROBE', userId: 'probe108', hbMs: 500, idleMs: 1500 });
	const got = [];
	let stale = 0;
	c.onMessage = d => {
		try {
			got.push(JSON.parse(d));
		} catch (e) {}
	};
	c.onStale = () => stale++;
	await c.connect();
	const rx0 = c.lastRx;
	await new Promise(r => setTimeout(r, 1400)); // HB 送出と応答を 2 回分待つ
	const hbGot = got.filter(x => x && x.cmd === 'HB').length;
	c.hbOk = true; // §108: 実アプリでは room_session が HB 応答で立てる印。単体クライアントなので手で立てる
	const advanced = c.lastRx > rx0;
	c.lastRx = Date.now() - 99999; // 応答が止まった状況にする
	const rsBefore = c.ws.readyState,
		before = c.ws; // §108: 張り直し後に別ソケットになっていることを確認するため保持
	await new Promise(r => setTimeout(r, 2600)); // idleMs 超過 → 閉じて再接続へ
	const reconnected = await new Promise(async res => {
		for (let i = 0; i < 16; i++) {
			if (c.ws && c.ws.readyState <= 1 && c.ws !== before) return res(true); // 別ソケットで張り直した
			await new Promise(r2 => setTimeout(r2, 400));
		}
		return res(false);
	});
	const r = { hbGot, advanced, stale, rsBefore, reconnected, rsNow: c.ws ? c.ws.readyState : -1, retryN: c.retryN, hbMs: c.hbMs, idleMs: c.idleMs };
	c.close();
	return r;
});
ck('hbRoundTrip108', hb.hbGot >= 1 && hb.advanced, JSON.stringify(hb));
ck('staleWatchdog108', hb.stale >= 1 && hb.reconnected === true, JSON.stringify(hb));

// ---- 6b) アプリ側セッションで HB 応答が hbOk を立てる（無応答見切りの前提条件） ----
const flag = await B.evaluate(async () => {
	const s = window.__IRAPP.rooms.get(window.__IRAPP.active).session;
	const before = s.ws.hbOk === true;
	s.ws.hbMs = 600; // §108: 次の HB 応答を待って立てる印なので、間隔を短くして確認する
	s.ws._startHB();
	await new Promise(r => setTimeout(r, 1600));
	return { before, after: s.ws.hbOk === true };
});
ck('hbOkFlag108', flag.after === true, JSON.stringify(flag));

// ---- 6c) ?wslog で開閉の時刻順ログが出る（現場の 0.5 秒周期切り分け用） ----
const W = await mk('W');
await W.goto(BASE + '/img_room.html?wslog=1');
await W.waitForSelector('button:has-text("参加")', { timeout: 20000 });
await W.click('button:has-text("参加")');
await W.fill('input[name="ir-nm"]', ROOM);
await W.fill('input[name="ir-uid"]', 'PONKO2');
await W.fill('input[name="ir-pw"]', PW);
await W.click('.ir-frm button:has-text("ログイン")');
await W.waitForFunction(() => {
	const c = window.__IRAPP.activeCtx();
	return !!c && c.session.state.authed === true;
}, null, { timeout: 60000 });
await W.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	c.session.ws.ws.close(); // 切断を1回起こしてログさせる
});
await W.waitForTimeout(2600);
const wlog = await W.evaluate(() => ({
	evs: (window.__IRWSLOG || []).map(x => x.ev + (x.ev === 'close' ? ':' + x.c : '')),
	panel: (document.querySelector('.ir-wslog') || {}).textContent || '',
	cls: !!document.querySelector('.ir-wslog'),
}));
ck('wsLog108', wlog.evs.includes('open') && wlog.evs.some(x => x.startsWith('close:')) && wlog.evs.includes('retry') && wlog.cls && /open/.test(wlog.panel), JSON.stringify(wlog));

// ---- 6d) §109: 大きなタグ表でも接続が落ちない（ページ化と送出前の大きさ検査） ----
const tg = await B.evaluate(async () => {
	const app = window.__IRAPP,
		c = app.activeCtx(),
		{ Protocol } = await import('/modules/imgroom/ir_protocol.js'),
		{ IR } = await import('/modules/imgroom/ir_const.js'),
		{ TagSync } = await import('/modules/imgroom/tag_sync.js');
	if (!app._regs) app._regs = new Map();
	const tags = [];
	for (let i = 0; i < 300; i++) tags.push({ t: 'タグ' + String(i).padStart(4, '0') + 'さくらんぼ', last: Date.now() - i, n: (i % 20) + 1 });
	app._regs.set(c.rid, tags);
	const s = c.session,
		o = s._wsSend.bind(s),
		TE = new TextEncoder();
	let overs = 0;
	const sizes = [];
	s.on('overs', () => overs++);
	s._wsSend = x => {
		if (!s._wsTooBig(x)) sizes.push(TE.encode(x).length); // 送出を止めたフレームは実送出に数えない
		return o(x);
	};
	app._tagAnnounce(c); // 大きな登録表を一括周知（ページ化されているかを見る）
	await new Promise(r => setTimeout(r, 1500));
	s.sendFrame(Protocol.mk(IR.TG, TagSync.push(s.uid, [{ t: 'あ'.repeat(9000), last: 1, n: 1 }]))); // 上限超過を意図的に（送ってはならない）
	await new Promise(r => setTimeout(r, 1500));
	return {
		cap: IR.WS_MAX_BYTES,
		mx: sizes.length ? Math.max(...sizes) : 0,
		pages: sizes.filter(x => x > 300).length,
		overs,
		online: s.state.online,
		authed: s.state.authed,
	};
});
ck('tgPaged109', tg.mx > 0 && tg.mx < 16384 && tg.pages >= 2, JSON.stringify(tg));
ck('tgGuard109', tg.overs >= 1 && tg.online === true && tg.authed === true, JSON.stringify(tg));

// ---- 7) スマホ画面（390x844）でもモーダルとバッジが収まる ----
const mc = await browser.newContext({ locale: 'ja-JP', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
const M = await mc.newPage();
M.on('pageerror', e => errors.push(`[M] ${e}`));
await M.goto(BASE + '/img_room.html');
await M.waitForSelector('button:has-text("参加")', { timeout: 20000 });
await M.click('button:has-text("参加")');
await M.fill('input[name="ir-nm"]', ROOM);
await M.fill('input[name="ir-uid"]', 'PONKO2');
await M.fill('input[name="ir-pw"]', PW);
await M.click('.ir-frm button:has-text("ログイン")');
try {
	await M.waitForSelector('.ir-busy', { timeout: 4000 });
} catch (e) {
	console.log('noBusyMobile108');
}
const mob = await M.evaluate(() => {
	const el = document.querySelector('.ir-busy'),
		card = el && el.querySelector('.ir-buycard'),
		r = card ? card.getBoundingClientRect() : null,
		btn = el && el.querySelector('.ir-busy button'),
		br = btn ? btn.getBoundingClientRect() : null;
	return { has: !!el, w: r && Math.round(r.width), bottom: r && Math.round(r.bottom), btnTop: br && Math.round(br.top), btnH: br && Math.round(br.height), vw: innerWidth, vh: innerHeight };
});
ck('busyFitsMobile108', mob.has && mob.w > 0 && mob.w <= mob.vw && mob.bottom <= mob.vh && mob.btnTop <= mob.vh, JSON.stringify(mob));
await M.waitForFunction(() => {
	const a = window.__IRAPP,
		c2 = a.rooms.get(a.active);
	return !!c2 && c2.session.state.authed === true;
}, null, { timeout: 40000 });
await M.evaluate(() => {
	const s = window.__IRAPP.rooms.get(window.__IRAPP.active).session;
	s.ws.reconnectMs = [4000, 8000];
	s.ws.ws.close();
});
await M.waitForFunction(() => window.__IRAPP.rooms.get(window.__IRAPP.active).session.state.reconn === true, null, { timeout: 9000 });
const mbadge = await M.evaluate(() => {
	const el = document.querySelector('.ir-tab .ir-bdgrec');
	if (!el) return null;
	const r = el.getBoundingClientRect();
	return { txt: el.textContent, w: Math.round(r.width), h: Math.round(r.height), inTab: !!el.closest('.ir-tab') };
});
ck('reconnBadgeMobile108', !!mbadge && mbadge.inTab && mbadge.w > 20 && mbadge.h > 8, JSON.stringify(mbadge));
try {
	await M.waitForSelector('.ir-tab .ir-bdgon', { timeout: 12000 });
	ck('reconnectBackMobile108', true);
} catch (e) {
	ck('reconnectBackMobile108', false);
}
await mc.close();

await A.close();
await B.close();
console.log(JSON.stringify({ engine: name, checks, errors }, null, 1));
const bad = Object.entries(checks).filter(e => !e[1]);
if (bad.length) console.log('PARTIAL-FAILS: ' + bad.map(e => e[0]).join(', '));
console.log(bad.length ? 'SPEC108 INCOMPLETE' : 'SPEC108 OK');
if (errors.length) console.log('PAGE ERRORS: ' + errors.slice(0, 8).join(' | '));
await browser.close();
process.exit(bad.length || errors.length ? 1 : 0);
