// v2.68 §109: タグ登録表（IR.TG）の一括配信が 1 フレーム上限（サーバー 16 KiB）を超えると
// close(1009) → 再接続の繰り返し（UI では ON/OFF の繰返しに見える）。ページ化で直したことを、
// 実サイズで検査する。あわせて「大きすぎるフレームは送らない」安全弁も検査する。
import { launchEngine } from './lib.mjs';

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
const ROOM = 'TAG109' + Date.now().toString(36).slice(-4).toUpperCase();
const PW = 'tag109-pw';
const NTAG = 500; // TagSync.CAP いっぱいまで詰める（日本語名でバイト数を稼ぐ）

const { name, browser } = await launchEngine();
const errors = [];
const mk = async label => {
	const c = await browser.newContext({ locale: 'ja-JP', viewport: { width: 900, height: 700 } });
	const p = await c.newPage();
	p.on('pageerror', e => {
		errors.push(`[${label}] ${e}`);
		console.log(`PAGEERR [${label}] ${e}`);
	});
	p.on('console', m => {
		if (m.type() === 'error') errors.push(`[${label}] console ${m.text().slice(0, 120)}`);
	});
	return p;
};
const checks = {};
const ck = (k, v, m) => {
	checks[k] = !!v;
	if (!checks[k]) console.log('CHECKFAIL ' + k + (m !== undefined ? ' :: ' + (typeof m === 'string' ? m : JSON.stringify(m)) : ''));
	return checks[k];
};
process.on('exit', () => console.log('PARTIAL-FAILS:', Object.keys(checks).filter(k => !checks[k]).join(',') || 'none'));

const authed = () => {
	const c = window.__IRAPP.activeCtx();
	return !!c && c.session.state.authed === true;
};

// ---- A: 部屋作成 → 登録表を 500 件詰める ----
const A = await mk('A');
await A.goto(BASE + '/img_room.html?wslog=1');
await A.waitForSelector('button:has-text("部屋作成")', { timeout: 20000 });
await A.click('button:has-text("部屋作成")');
await A.fill('input[name="ir-cn"]', ROOM);
await A.fill('input[name="ir-cuid"]', 'TAGEE');
await A.fill('input[name="ir-cpw"]', PW);
await A.click('.ir-frm button:has-text("部屋作成")');
await A.waitForFunction(authed, null, { timeout: 60000 });
const seeded = await A.evaluate(async n => {
	const app = window.__IRAPP,
		c = app.activeCtx(),
		list = await app._regLoad(c); // 内存の登録表を初期化（OPFS tagreg/<rid>.json を読む）
	for (let i = 0; i < n; i++) list.push({ t: 'タグ' + String(i).padStart(4, '0') + 'さくらんぼ', last: Date.now() - i * 1000, n: (i % 30) + 1 });
	await app._regSave(c); // OPFS へ保存（_tagReg はここから読む）
	return app._tagReg(c.rid).length;
}, NTAG);
ck('tag109Seeded', seeded === NTAG, JSON.stringify({ seeded }));

// A の実送出バイト数を記録する（sendFrame → _wsSend のオーナー経路）
await A.evaluate(() => {
	const s = window.__IRAPP.activeCtx().session,
		o = s._wsSend.bind(s),
		TE = new TextEncoder();
	window.__sent = [];
	s._wsSend = x => {
		window.__sent.push(TE.encode(x).length);
		return o(x);
	};
});

// ---- B: 参加 → A へ TG 照合（応答はページ化されて届くはず） ----
const B = await mk('B');
await B.goto(BASE + '/img_room.html?wslog=1');
await B.waitForSelector('button:has-text("参加")', { timeout: 20000 });
await B.click('button:has-text("参加")');
await B.fill('input[name="ir-nm"]', ROOM);
await B.fill('input[name="ir-uid"]', 'TAGER');
await B.fill('input[name="ir-pw"]', PW);
await B.click('.ir-frm button:has-text("ログイン")');
await B.waitForFunction(authed, null, { timeout: 60000 });
await B.waitForTimeout(2500); // 参加直後の自動 announce/ask を待つ
await B.evaluate(() => window.__IRAPP._tagAsk(window.__IRAPP.activeCtx())); // 明示に照合（大きくなる経路）
await B.waitForTimeout(7000);

const ad = await A.evaluate(() => ({
	sent: (window.__sent || []).slice(),
	log: (window.__IRWSLOG || []).map(x => x.ev + (x.ev === 'close' ? ':' + x.c : '')),
	online: window.__IRAPP.activeCtx().session.state.online,
}));
const big = ad.sent.filter(x => x >= 16384);
ck('tag109NoOversizeFrame', big.length === 0, JSON.stringify({ max: Math.max(0, ...ad.sent), n: ad.sent.length }));
ck('tag109Paged', ad.sent.filter(x => x > 300).length >= 2, JSON.stringify(ad.sent.filter(x => x > 300).slice(0, 12)));
ck('tag109NoKick', !ad.log.some(x => x.startsWith('close:')), JSON.stringify(ad.log));
ck('tag109OnlineA', ad.online === true, JSON.stringify(ad.online));
const bd = await B.evaluate(() => {
	const app = window.__IRAPP,
		c = app.activeCtx();
	return {
		online: c.session.state.online,
		reg: ((app._regs && app._regs.get(c.rid)) || []).length,
		log: (window.__IRWSLOG || []).map(x => x.ev + (x.ev === 'close' ? ':' + x.c : '')),
	};
});
ck('tag109OnlineB', bd.online === true, JSON.stringify(bd));
ck('tag109Merged', bd.reg >= NTAG - 20, JSON.stringify(bd)); // 全ページが届いて加算マージされている
ck('tag109BNoKick', !bd.log.some(x => x.startsWith('close:')), JSON.stringify(bd.log));

// ---- 安全弁: 1 フレームが上限を超えるなら送らない（接続は落ちない）----
const gd = await A.evaluate(async () => {
	const { Protocol } = await import('/modules/imgroom/ir_protocol.js'),
		{ IR } = await import('/modules/imgroom/ir_const.js'),
		s = window.__IRAPP.activeCtx().session,
		huge = { uid: s.uid, reg: { tags: [{ t: 'あ'.repeat(9000), last: 1, n: 1 }] } }; // 1 件で約 27 KB
	s.sendFrame(Protocol.mk(IR.TG, huge));
	await new Promise(r => setTimeout(r, 1500));
	return {
		cap: IR.WS_MAX_BYTES,
		online: s.state.online,
		overs: (window.__IRWSLOG || []).filter(x => x.ev === 'overs').map(x => x.l),
		log: (window.__IRWSLOG || []).map(x => x.ev + (x.ev === 'close' ? ':' + x.c : '')),
	};
});
ck('tag109Guard', gd.overs.length >= 1 && gd.overs[0] > gd.cap, JSON.stringify(gd));
ck('tag109GuardAlive', gd.online === true && !gd.log.some(x => x.startsWith('close:')), JSON.stringify(gd));

// ---- M（manifest）ページも 16 KiB に収まるよう刻まれていること（純関数で実測） ----
const mp = await B.evaluate(async () => {
	const { mPagePages } = await import('/modules/imgroom/sheet_room.js'),
		entries = [];
	for (let i = 0; i < 300; i++)
		entries.push({ h: 'h' + String(i).padStart(4, '0'), n: 'ながいファイルめい' + 'あ'.repeat(28) + i, r: 1, u: 1, ts: Date.now(), t: 'image/png', l: 40000, s: 40000, c: 3, tg: Array.from({ length: 8 }, (_, k) => 'タグ' + k + 'さくらんぼ') });
	const pages = mPagePages(entries, new Map()),
		TE = new TextEncoder();
	const sizes = pages.map(x => TE.encode(JSON.stringify(x)).length);
	return { n: pages.length, max: Math.max(0, ...sizes), over: sizes.filter(x => x >= 16384).length, total: pages.reduce((a, b) => a + b.length, 0) };
});
ck('tag109MPages', mp.over === 0 && mp.total === 300 && mp.n >= 3, JSON.stringify(mp));

console.log('ENGINE', name);
console.log('CHECKS', JSON.stringify(checks));
const bad = Object.entries(checks).filter(e => !e[1]);
console.log(bad.length ? 'TAG109 INCOMPLETE' : 'TAG109 OK');
await browser.close();
process.exit(bad.length ? 1 : 0);
