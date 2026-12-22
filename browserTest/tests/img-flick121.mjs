// §121: スマホで 120 枚をスクロールするとき、変わらない DOM が書き換えられないことを検査する。
// 対象: RoomCal.winPass の可視帯（build/release）と CalView.rewindow/fill の節内行窓スライド。
// 測り方: MutationObserver で .cal-sec 配下の node 追加/除去・<img> の生死・.cal-more の再作成を数え、
//         スクロール sweeps（下り→上り）のあいだの値を検査する。
const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
import { launchEngine } from './lib.mjs';
const ROOM = 'FL' + Date.now().toString(36).slice(-4).toUpperCase(),
	PW = 'fl121-pw';
const { name, browser } = await launchEngine();
const errors = [];
const checks = {};
const EXPECT = 9;
const ck = (k, v, m) => {
	checks[k] = !!v;
	if (!checks[k]) console.log('CHECKFAIL ' + k + (m !== undefined ? ' :: ' + (typeof m === 'string' ? m : JSON.stringify(m)) : ''));
	return checks[k];
};
process.on('exit', () => console.log('PARTIAL-FAILS:', Object.keys(checks).filter(k => !checks[k]).join(' | ') || 'none'));

const c = await browser.newContext({
	locale: 'ja-JP',
	viewport: { width: 390, height: 844 }, // スマホ相当（img-mobile と同じ）
	isMobile: true,
	hasTouch: true,
	deviceScaleFactor: 2,
});
const p = await c.newPage();
p.on('console', m => {
	if (m.type() === 'error') console.log('[console] ' + m.text().slice(0, 140));
});
p.on('pageerror', e => {
	errors.push(String(e && e.message).slice(0, 160));
	console.log('PAGEERR ' + String(e && e.message).slice(0, 160));
});

const t0 = Date.now();
await p.goto(BASE + '/img_room.html');
await p.click('button:has-text("部屋作成")');
await p.fill('input[name="ir-cn"]', ROOM);
await p.fill('input[name="ir-cuid"]', 'FLK');
await p.fill('input[name="ir-cpw"]', PW);
await p.fill('input[name="ir-cmx"]', '20');
await p.click('.ir-frm button:has-text("部屋作成")');
await p.waitForFunction(() => window.__IRAPP && window.__IRAPP.activeCtx() && window.__IRAPP.activeCtx().session.state.authed, null, { timeout: 30000 });

// ---- 120 枚を実画像で共有（同じ日 → 1 節に詰め、行窓が働くようにする）----
const seedMs = Date.now();
const seeded = await p.evaluate(async n => {
	const ctx = window.__IRAPP.activeCtx();
	let ok = 0;
	for (let i = 0; i < n; i++) {
		const cc = document.createElement('canvas');
		cc.width = 240;
		cc.height = 180;
		const g = cc.getContext('2d');
		g.fillStyle = `hsl(${(i * 11) % 360},65%,52%)`;
		g.fillRect(0, 0, 240, 180);
		g.fillStyle = '#fff';
		g.font = 'bold 74px sans-serif';
		g.fillText(String(i + 1), 78, 118);
		const b = await new Promise(r => cc.toBlob(r, 'image/jpeg', 0.62));
		await ctx.collection.share(new File([b], `flk${i}.jpg`, { type: 'image/jpeg' }), { name: `flk${i}.jpg`, mime: 'image/jpeg', defer: true });
		ok++;
	}
	await ctx.collection.saveManifest();
	await ctx.sheet.rebuild(ctx.collection.manifestEntries());
	return ok;
}, 120);
ck('seeded120', seeded === 120, seeded);
console.log('seed ms:', Date.now() - seedMs);

// ---- 節を展開して 120 個の .ir-thumb を並べる ----
for (let i = 0; i < 8; i++) {
	const n = await p.evaluate(() => document.querySelectorAll('.ir-thumb').length);
	if (n >= 120) break;
	const btn = p.locator('.cal-more').first();
	if (!(await btn.count())) break;
	await btn.click({ timeout: 6000 }).catch(() => {});
	await p.waitForTimeout(500);
}
const thumbs = await p.evaluate(() => document.querySelectorAll('.ir-thumb').length);
ck('thumbsMounted', thumbs >= 30, thumbs); // 行窓で実際の DOM 常載数は窓ぶん（120 件から窓を滑らせる）
await p.waitForTimeout(1200);

// ---- 観察開始 ----
await p.evaluate(() => {
	const sec = document.querySelector('.cal-sec');
	const root = sec && sec.parentElement ? sec.parentElement : document.body;
	const M = { thumbAdd: 0, thumbRm: 0, imgAdd: 0, imgRm: 0, rspAdd: 0, rspRm: 0, moreRm: 0, moreAdd: 0, attr: 0, otherAdd: 0, otherRm: 0 };
	window.__MUT = M;
	const isCls = (n, cls) => n && n.nodeType === 1 && n.classList && n.classList.contains(cls);
	window.__MO = new MutationObserver(ms => {
		for (const m of ms) {
			if (m.type === 'attributes') {
				M.attr++;
				continue;
			}
			for (const n of m.addedNodes) {
				if (n.nodeType !== 1) continue;
				if (isCls(n, 'ir-thumb')) M.thumbAdd++;
				else if (isCls(n, 'cal-rsp')) M.rspAdd++;
				else if (isCls(n, 'cal-more')) M.moreAdd++;
				else M.otherAdd++;
				if (n.tagName === 'IMG') M.imgAdd++;
				else if (n.querySelectorAll) M.imgAdd += n.querySelectorAll('img').length;
			}
			for (const n of m.removedNodes) {
				if (n.nodeType !== 1) continue;
				if (isCls(n, 'ir-thumb')) M.thumbRm++;
				else if (isCls(n, 'cal-rsp')) M.rspRm++;
				else if (isCls(n, 'cal-more')) M.moreRm++;
				else M.otherRm++;
				if (n.tagName === 'IMG') M.imgRm++;
				else if (n.querySelectorAll) M.imgRm += n.querySelectorAll('img').length;
			}
		}
	});
	window.__MO.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'style', 'class'] });
});
// ウォームアップ（節頭までスクロールして帯を落ち着かせる）
await p.evaluate(() => {
	const s = document.querySelector('.cal-sec');
	window.scrollTo(0, (s ? s.getBoundingClientRect().top + window.scrollY : 0) - 6);
});
await p.waitForTimeout(900);
await p.evaluate(() => {
	for (const k of Object.keys(window.__MUT)) window.__MUT[k] = 0;
	window.__MO.takeRecords();
});

// ---- スクロールスイープ（下り → 上り）----
const samples = [];
let minLive = 1e9,
	maxLive = 0;
const live = () => p.evaluate(() => document.querySelectorAll('.cal-ih img').length);
const sweep = async (steps, dy) => {
	for (let i = 0; i < steps; i++) {
		await p.evaluate(d => window.scrollBy(0, d), dy);
		await new Promise(r => setTimeout(r, 140)); // 80 ms スロットルで 1 回/pass
		if (i % 8 === 7) {
			const v = await live();
			samples.push(v);
			if (v < minLive) minLive = v;
			if (v > maxLive) maxLive = v;
		}
	}
};
await sweep(55, 120);
await sweep(30, -120);
const M = await p.evaluate(() => ({ ...window.__MUT }));
const finalLive = await live();
console.log('FLICK121', JSON.stringify({ thumbs, samples, minLive, maxLive, finalLive, ...M }));

// 判定は「絶対量」ではなく不変条件にする（窓機構は本来、出入りした分だけノードを作る）。
ck('liveStable', maxLive >= 12 && minLive >= Math.round(maxLive * 0.65), { minLive, maxLive, samples });
ck('noWinPassImgRelease', M.imgRm <= M.thumbRm + 6, { imgRm: M.imgRm, thumbRm: M.thumbRm }); // §121-B
ck('noItemNodeChurn', M.thumbRm <= 300, M.thumbRm); // §121-A（全再構築なら 10 倍になる）
ck('noMoreBtnChurn', M.moreRm === 0, M.moreRm);
ck('spacerChurnBounded', M.rspAdd + M.rspRm <= 20, [M.rspAdd, M.rspRm]); // 高さは style 更新だけ
ck('addsBounded', M.thumbAdd <= 320, M.thumbAdd);
ck('noPageErrors', errors.length === 0, errors.slice(0, 2));
const bad = Object.keys(checks).filter(k => !checks[k]);
console.log('CHECKS', Object.keys(checks).length - bad.length + '/' + EXPECT, 'ms', Date.now() - t0);
if (!bad.length) console.log('FLICK121 OK');
await browser.close();
