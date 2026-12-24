// §122: ビューアモーダルのサイズが画像の縦横比に追従して伸縮しないこと（最大 92% 高に固定）。
// 390×844 のスマホ寸法で、横長・正方形・縦長・小・大の 5 枚を順に開き、枠の実寸を比較する。
// 判定: 枠の高さ・幅・上端が一定、画像が枠の中央に来る（縦方向）、全画面表示は 100vh を取る。
const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
import { launchEngine } from './lib.mjs';
const ROOM = 'MD' + Date.now().toString(36).slice(-4).toUpperCase(),
	PW = 'md122-pw';
const { name, browser } = await launchEngine();
const errors = [];
const checks = {};
const EXPECT = 12;
const ck = (k, v, m) => {
	checks[k] = !!v;
	if (!checks[k]) console.log('CHECKFAIL ' + k + (m !== undefined ? ' :: ' + (typeof m === 'string' ? m : JSON.stringify(m)) : ''));
	return checks[k];
};
process.on('exit', () => console.log('PARTIAL-FAILS:', Object.keys(checks).filter(k => !checks[k]).join(' | ') || 'none'));

const c = await browser.newContext({
	locale: 'ja-JP',
	viewport: { width: 390, height: 844 },
	isMobile: true,
	hasTouch: true,
	deviceScaleFactor: 2,
});
const p = await c.newPage();
p.on('pageerror', e => {
	errors.push(String(e && e.message).slice(0, 160));
	console.log('PAGEERR ' + String(e && e.message).slice(0, 160));
});
const t0 = Date.now();
await p.goto(BASE + '/img_room.html');
await p.click('button:has-text("部屋作成")');
await p.fill('input[name="ir-cn"]', ROOM);
await p.fill('input[name="ir-cuid"]', 'MDL');
await p.fill('input[name="ir-cpw"]', PW);
await p.fill('input[name="ir-cmx"]', '20');
await p.click('.ir-frm button:has-text("部屋作成")');
await p.waitForFunction(() => window.__IRAPP && window.__IRAPP.activeCtx() && window.__IRAPP.activeCtx().session.state.authed, null, { timeout: 30000 });
const specs = [[600, 120], [300, 300], [300, 900], [80, 80], [1200, 1600]];
const seeded = await p.evaluate(async specs => {
	const ctx = window.__IRAPP.activeCtx();
	for (const [w, h] of specs) {
		const cc = document.createElement('canvas');
		cc.width = w;
		cc.height = h;
		const g = cc.getContext('2d');
		g.fillStyle = `hsl(${(w + h) % 360},60%,50%)`;
		g.fillRect(0, 0, w, h);
		const b = await new Promise(r => cc.toBlob(r, 'image/jpeg', 0.6));
		await ctx.collection.share(new File([b], `mdl${w}x${h}.jpg`, { type: 'image/jpeg' }), { name: `mdl${w}x${h}.jpg`, mime: 'image/jpeg', defer: true });
	}
	await ctx.collection.saveManifest();
	await ctx.sheet.rebuild(ctx.collection.manifestEntries());
	return specs.length;
}, specs);
ck('seeded5', seeded === 5, seeded);
await p.waitForTimeout(1200);
const thumbs = await p.evaluate(() => document.querySelectorAll('.ir-thumb').length);
ck('thumbsVisible', thumbs >= 5, thumbs);
const boxStates = [];
for (let i = 0; i < thumbs; i++) {
	await p.locator('.ir-thumb').nth(i).click({ timeout: 8000 });
	await p.waitForFunction(() => document.querySelector('.ir-mbx.ir-vbx img.ir-img'), null, { timeout: 20000 });
	await p.waitForTimeout(700);
	const s = await p.evaluate(() => {
		const bx = document.querySelector('.ir-mbx.ir-vbx'), im = bx.querySelector('img.ir-img'), w = bx.querySelector('.ir-imgwrap');
		const br = bx.getBoundingClientRect(), wr = w.getBoundingClientRect(), ir = im.getBoundingClientRect(),
			vh = window.innerHeight || document.documentElement.clientHeight;
		return {
			box: [Math.round(br.width), Math.round(br.height), Math.round(br.top), Math.round(br.bottom)],
			wrap: [Math.round(wr.width), Math.round(wr.height), Math.round(wr.top), Math.round(wr.bottom)],
			img: [Math.round(ir.width), Math.round(ir.height), Math.round(ir.top)],
			nat: [im.naturalWidth, im.naturalHeight],
			fit: w.classList.contains('fit'),
			vbx: bx.classList.contains('ir-vbx'),
			vh,
			imCenterOff: Math.abs((ir.top + ir.bottom) / 2 - (wr.top + wr.bottom) / 2),
		};
	});
	boxStates.push(s);
	await p.click('.ir-mclose');
	await p.waitForTimeout(400);
}
const hs = boxStates.map(s => s.box[1]), ws = boxStates.map(s => s.box[0]), ts = boxStates.map(s => s.box[2]);
ck('openCount', boxStates.length >= 5, boxStates.length);
ck('allViewerBox', boxStates.every(s => s.vbx && s.fit), boxStates.map(s => [s.vbx, s.fit]));
ck('boxHeightConstant', Math.max(...hs) - Math.min(...hs) <= 2, hs); // §122 本体: 画像ごとの伸縮なし
ck('boxWidthConstant', Math.max(...ws) - Math.min(...ws) <= 2, ws);
ck('boxTopConstant', Math.max(...ts) - Math.min(...ts) <= 2, ts);
ck('boxFitsViewport', boxStates.every(s => s.box[3] <= s.vh + 1 && s.box[2] >= 0), boxStates.map(s => [s.box[3], s.vh]));
ck('imgCenteredVertically', boxStates.every(s => s.imCenterOff <= 2), boxStates.map(s => s.imCenterOff));
ck('aspectKept', boxStates.every(s => Math.abs(s.img[1] - s.img[0] * s.nat[1] / s.nat[0]) <= 1), boxStates.map(s => [s.img, s.nat]));
// ---- 全画面表示は固定高を上書きして画面いっぱい（100vh）----
await p.locator('.ir-thumb').first().click({ timeout: 8000 });
await p.waitForFunction(() => document.querySelector('.ir-mbx.ir-vbx img.ir-img'), null, { timeout: 20000 });
await p.click('button:has-text("全画面表示")');
await p.waitForFunction(() => document.querySelector('.ir-mbx.ir-fs'), null, { timeout: 10000 });
await p.waitForTimeout(500);
const fs = await p.evaluate(() => {
	const bx = document.querySelector('.ir-mbx.ir-fs'), im = bx.querySelector('img.ir-img');
	const br = bx.getBoundingClientRect(), ir = im.getBoundingClientRect();
	return { box: [Math.round(br.width), Math.round(br.height)], img: [Math.round(ir.width), Math.round(ir.height)], vh: window.innerHeight };
});
ck('fsFullViewport', fs.box[0] >= 389 && fs.box[1] >= fs.vh - 1, fs);
ck('noPageErrors', errors.length === 0, errors.slice(0, 2));
const bad = Object.keys(checks).filter(k => !checks[k]);
console.log('CHECKBOXES', JSON.stringify({ hs, ws, ts, imgs: boxStates.map(s => s.img), fs }));
console.log('CHECKS', Object.keys(checks).length - bad.length + '/' + EXPECT, 'ms', Date.now() - t0);
if (!bad.length) console.log('MDL122 OK');
await browser.close();
