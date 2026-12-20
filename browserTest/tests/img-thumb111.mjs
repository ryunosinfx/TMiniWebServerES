// v2.70 §111: サムネイルの高速化（同一シートの切出しは 1 回／128px thumb の使い回し）と
// ユーザー操作での中断（描画世代が変わったら走っている解像作業をやめる）の検査。
const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
import { launchEngine } from './lib.mjs';
const ROOM = 'TH11' + Date.now().toString(36).slice(-4).toUpperCase(), PW = 'th11-pw';
const { name, browser } = await launchEngine();
const errors = [];
const mk = async (label, w, h) => {
	const c = await browser.newContext({ locale: 'ja-JP', viewport: { width: w, height: h } });
	const p = await c.newPage();
	p.on('pageerror', e => {
		errors.push(`[${label}] ${e}`);
		console.log(`PAGEERR [${label}] ${e}`);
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
const visImgs = p => p.evaluate(() => document.querySelectorAll('.ir-thumb img[src]').length);

// ---- HOST: 12 画像（1 シート 32 マスに収まる）----
const H = await mk('H', 1000, 760);
await H.goto(BASE + '/img_room.html');
await H.waitForSelector('button:has-text("部屋作成")', { timeout: 20000 });
await H.click('button:has-text("部屋作成")');
await H.fill('input[name="ir-cn"]', ROOM);
await H.fill('input[name="ir-cuid"]', 'HOST');
await H.fill('input[name="ir-cpw"]', PW);
await H.click('.ir-frm button:has-text("部屋作成")');
await H.waitForFunction(authed, null, { timeout: 60000 });
await H.evaluate(() => {
	window.__genB = (w, h, i) => {
		const c = document.createElement('canvas');
		c.width = w;
		c.height = h;
		const g = c.getContext('2d');
		for (let y = 0; y < h; y += 6) for (let x = 0; x < w; x += 6) {
			const v = (i * 71 + x * 13 + y * 5) % 230;
			g.fillStyle = `rgb(${v},${(v * 2 + i * 3) % 256},${(v + 90) % 256})`;
			g.fillRect(x, y, 6, 6);
		}
		g.fillStyle = '#000';
		g.font = '16px sans-serif';
		g.fillText('T' + i, 6, 22);
		return new Promise(r => c.toBlob(b => r(b), 'image/png'));
	};
});
const files = [];
for (let b0 = 0; b0 < 12; b0 += 6) {
	const b64s = await H.evaluate(async from => {
		const out = [];
		for (let i = from; i < from + 6 && i < 12; i++) {
			const u8 = new Uint8Array(await (await window.__genB(220, 170, i)).arrayBuffer());
			let s = '';
			for (let k = 0; k < u8.length; k += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(k, k + 0x8000));
			out.push(btoa(s));
		}
		return out;
	}, b0);
	for (let k = 0; k < b64s.length; k++) files.push({ name: `t${b0 + k}.png`, mimeType: 'image/png', buffer: Buffer.from(b64s[k], 'base64') });
}
await H.setInputFiles('.ir-file', files);
await H.waitForFunction(() => (window.__IRAPP.activeCtx()?.collection?.metas?.size ?? 0) >= 12, null, { timeout: 180000 });

// ---- PHONE: 390×844 のビューア ----
const P = await mk('P', 390, 844);
await P.goto(BASE + '/img_room.html');
await P.waitForSelector('button:has-text("参加")', { timeout: 20000 });
await P.click('button:has-text("参加")');
await P.fill('input[name="ir-nm"]', ROOM);
await P.fill('input[name="ir-uid"]', 'PHONE');
await P.fill('input[name="ir-pw"]', PW);
await P.click('.ir-frm button:has-text("ログイン")');
await P.waitForFunction(authed, null, { timeout: 60000 });
try {
	await P.waitForFunction(() => {
		const c = window.__IRAPP.activeCtx();
		return !!(c && c.cal && c.cal.img && c.cal.sl && c.sheet);
	}, null, { timeout: 60000 }); // 部屋ビュー生成待ち（cal は renderRoom で作られる）
} catch (e) {
	console.log('P_CAL_STUCK', JSON.stringify(await P.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		return { ctx: !!c, authed: c && c.session.state.authed, cal: !!(c && c.cal), sheet: !!(c && c.sheet), img: !!(c && c.cal && c.cal.img), sl: !!(c && c.cal && c.cal.sl), view: c && c.view ? c.view.t : null, sub: c && c._sub ? c._sub : null, thumbs: document.querySelectorAll('.ir-thumb').length, cls: [...new Set([...document.querySelectorAll('[class]')].map(e => String(e.className).split(' ')[0]))].slice(0, 18) };
	})));
	throw e;
}
await P.evaluate(() => {
	const c = window.__IRAPP.activeCtx(),
		sh = c.sheet;
	window.__slRuns = 0; // 32 セル分解の実行数
	window.__stops = []; // buildThumb が渡した中断判定
	const o2 = sh.slices2.bind(sh);
	sh.slices2 = (u, i, o) => {
		window.__slRuns++;
		return o2(u, i, o);
	};
	const os = sh.slicesOf.bind(sh);
	sh.slicesOf = (u, i, o) => {
		if (o && typeof o.stop === 'function') window.__stops.push(o.stop);
		return os(u, i, o);
	};
	window.__bodyCalls = []; // 本体デコード（シート索引がない経路）の実行履歴
	const ob = c.cal.img.bodyOf.bind(c.cal.img);
	c.cal.img.bodyOf = h10 => {
		window.__bodyCalls.push(String(h10));
		return ob(h10);
	};
});
const t0 = Date.now();
let got = 0;
while (Date.now() - t0 < 45000) {
	got = await visImgs(P);
	if (got >= 8) break;
	await P.waitForTimeout(1000);
}
ck('th11ThumbsFast', got >= 8, JSON.stringify({ got, ms: Date.now() - t0 }));
ck('th11NoPageErrorsEarly', errors.length === 0, JSON.stringify(errors.slice(0, 2)));
// 同一シートの切出しは 1 回（旧: 可視コマ数だけ 32 セル分解が走っていた）
const runs1 = await P.evaluate(() => window.__slRuns);
await P.waitForTimeout(2500);
const runs2 = await P.evaluate(() => window.__slRuns);
ck('th11SliceShared', runs2 <= 2, JSON.stringify({ runs1, runs2, cells: await P.evaluate(() => window.__IRAPP.activeCtx().sheet.cells.size) }));
// ユーザー操作（サムネサイズ変更）で世代が進み、走っていた作業の中断判定が true になる
const stopsBefore = await P.evaluate(() => window.__stops.map(f => f()));
await P.evaluate(() => window.__IRAPP.activeCtx().cal.setThumbPx(96));
await P.waitForTimeout(1200);
const stopped = await P.evaluate(() => window.__stops.map(f => f()));
ck('th11CancelOnAction', stopsBefore.length > 0 && stopped.includes(true) && stopped.filter(Boolean).length > stopsBefore.filter(Boolean).length, JSON.stringify({ before: stopsBefore, after: stopped }));
// 描き直し後もサムネイルは揃う（中断が空白残りにつながらない）
let got2 = 0;
for (let i = 0; i < 20 && got2 < 6; i++) {
	got2 = await visImgs(P);
	if (got2 < 6) await P.waitForTimeout(1000);
}
ck('th11RedrawOk', got2 >= 6, JSON.stringify({ got2 }));
// シート索引が無い経路（本体から遅延生成）: 128px thumb の使い回しでデコードを繰り返さない。
// 本体を持つ HOST 側で検証する（ PHONE には本体が無いのでこの経路に意味がない）
const genInfo = await H.evaluate(async () => {
	const c = window.__IRAPP.activeCtx();
	window.__thumbOf = [];
	window.__bodyCalls = [];
	const ot = c.sheet.thumbOf.bind(c.sheet);
	c.sheet.thumbOf = h => {
		window.__thumbOf.push(String(h));
		return ot(h);
	};
	const ob = c.cal.img.bodyOf.bind(c.cal.img);
	c.cal.img.bodyOf = h10 => {
		window.__bodyCalls.push(String(h10));
		return ob(h10);
	};
	c.cal.sl.slicesOf = async () => []; // シート切出なし（＝genFromBody 経路）へ固定
	c.sheet.thumbs.clear();
	c.cal.sc.releaseAll();
	for (const el of c.cal.mounts.values()) {
		const t = el._irc ? el : el.querySelector ? el.querySelector('.ir-thumb') : null;
		if (t) c.cal.releaseThumb(t);
	}
	for (let k = 0; k < 3; k++) {
		c.cal._gen++;
		c.cal.schedulePass(0);
		await new Promise(r => setTimeout(r, 2500));
	}
	const tm = {};
	for (const h of window.__thumbOf) tm[h] = (tm[h] || 0) + 1;
	return { maxThumbOf: Math.max(0, ...Object.values(tm)), thumbOfRuns: window.__thumbOf.length, bodyCalls: window.__bodyCalls.length, thumbs: c.sheet.thumbs.size, imgs: document.querySelectorAll('.ir-thumb img[src]').length };
});
ck('th11BodyDecodeReuse', genInfo.maxThumbOf <= 1 && genInfo.bodyCalls <= 1, JSON.stringify(genInfo)); // 3 パス回っても 128px 化は 1 回
ck('th11GenThumbCached', genInfo.thumbs >= 6, JSON.stringify(genInfo));
ck('th11GenImgs', genInfo.imgs >= 6, JSON.stringify(genInfo));
ck('th11NoLeak', await P.evaluate(() => {
	const s = window.__IRAPP.activeCtx().sheet;
	return (s._slp ? s._slp.size : 0) === 0;
}));
ck('th11NoPageErrors', errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log('ENGINE', name);
console.log('CHECKS', JSON.stringify(checks));
const bad = Object.entries(checks).filter(e => !e[1]);
console.log(bad.length ? 'THUMB111 INCOMPLETE' : 'THUMB111 OK');
await browser.close();
process.exit(bad.length ? 1 : 0);
