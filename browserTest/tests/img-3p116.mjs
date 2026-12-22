// 3 人参加で 2 人が転送中のとき、3 人目がサムネイルクリックで本体を取得できるかの検査（§116 予定）。
// HOST: 小 1 枚＋大 2 枚を保持。B: 大きいものを取得しつつ自分の大きいものを配信（相互転送で両方を塞ぐ）。
// C: 何もしていない第三者。クリック経路（cal.fetchBody）とそのときの状態（holdersOf/転送槽）を記録する。
const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
import { launchEngine } from './lib.mjs';
const ROOM = 'TR' + Date.now().toString(36).slice(-4).toUpperCase(),
	PW = 'tr116-pw';
const { name, browser } = await launchEngine();
const errors = [];
const checks = {};
const EXPECT = 9; // 下の ck 総数（9 件目: §117 の pacing で落ち着いてからの取得が速いこと）
const ck = (k, v, m) => {
	checks[k] = !!v;
	if (!checks[k]) console.log('CHECKFAIL ' + k + (m !== undefined ? ' :: ' + (typeof m === 'string' ? m : JSON.stringify(m)) : ''));
	return checks[k];
};
process.on('exit', () => console.log('PARTIAL-FAILS:', Object.keys(checks).filter(k => !checks[k]).join(',') || 'none', '| CHECKS', Object.keys(checks).length + '/' + EXPECT));
const mk = async label => {
	const c = await browser.newContext({ locale: 'ja-JP', viewport: { width: 1000, height: 760 } });
	const p = await c.newPage();
	p.__ctx = c;
	p.on('console', m => {
		const tx = m.text();
		if (/fetch|transfer|nf|busy|holders|Q |A |chunk/i.test(tx)) console.log(`[${label}] ${tx.slice(0, 150)}`);
	});
	p.on('pageerror', e => {
		errors.push(`[${label}] ${e}`);
		console.log(`PAGEERR [${label}] ${e}`);
	});
	return p;
};
const authed = () => {
	const c = window.__IRAPP.activeCtx();
	return !!c && c.session.state.authed === true;
};
// 生成サイズを指定できる画像生成ヘルパー（ノイズ画像なので圧縮率は低い）
const prep = async p => p.evaluate(() => {
	window.__mk = (w, h, i, q) => {
		const c = document.createElement('canvas');
		c.width = w;
		c.height = h;
		const g = c.getContext('2d'),
			im = g.createImageData(w, h);
		for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
			const o = (y * w + x) * 4,
				v = (i * 37 + x * 91 + y * 173 + ((x * y) % 17) * 7) & 255;
			im.data[o] = v;
			im.data[o + 1] = (v * 3 + x) & 255;
			im.data[o + 2] = (255 - v + y) & 255;
			im.data[o + 3] = 255;
		}
		g.putImageData(im, 0, 0);
		return new Promise(r => c.toBlob(b => r(b), 'image/jpeg', q));
	};
	window.__b64 = async blob => {
		const u8 = new Uint8Array(await blob.arrayBuffer());
		let s = '';
		for (let k = 0; k < u8.length; k += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(k, k + 0x8000));
		return btoa(s);
	};
});
const up = async (p, specs) => {
	const files = [];
	for (const [w, h, i, q, nm] of specs) {
		const b64 = await p.evaluate(async o => window.__b64(await window.__mk(o.w, o.h, o.i, o.q)), { w, h, i, q });
		files.push({ name: nm, mimeType: 'image/jpeg', buffer: Buffer.from(b64, 'base64') });
	}
	await p.setInputFiles('.ir-file', files);
};
const join = async (p, uid) => {
	await p.goto(BASE + '/img_room.html');
	await p.waitForSelector('button:has-text("参加")', { timeout: 20000 });
	await p.click('button:has-text("参加")');
	await p.fill('input[name="ir-nm"]', ROOM);
	await p.fill('input[name="ir-uid"]', uid);
	await p.fill('input[name="ir-pw"]', PW);
	await p.click('.ir-frm button:has-text("ログイン")');
	await p.waitForFunction(authed, null, { timeout: 60000 });
};
const snap = p => p.evaluate(() => {
	const c = window.__IRAPP.activeCtx(),
		t = c.transfer;
	return {
		mset: c.collection.mset.size,
		ph: [...c.collection.peerHolds].map(([u, s]) => u + ':' + s.size),
		online: [...c.collection.online],
		busyOut: t.busyOut,
		active: t.active,
		qlen: t.queue.length,
		qstate: t.queue.map(x => (x.h10 || '').slice(0, 6) + '/' + (x.state || '?') + '/' + (x.it || 0) + '/' + ((x.holders || []).join('|'))),
		proms: [...(t.proms ? t.proms.keys() : [])].map(h => h.slice(0, 6)),
	};
});
// サムネイルをクリックして本体 Blob が返るまで待つ（onBody のフックを使って測る）
const clickThumb = (p, h) => p.evaluate(async hh => {
	const c = window.__IRAPP.activeCtx();
	const t0 = Date.now();
	const orig = c.cal.onBody;
	const got = await new Promise(res => {
		c.cal.onBody = (h10, blob) => {
			if (h10 === hh) res({ ok: 1, bytes: blob ? blob.size : 0 });
			if (orig) orig(h10, blob);
		};
		const el = document.querySelector('.ir-thumb[data-h10="' + hh + '"]');
		if (!el) return res({ ok: 0, why: 'no thumb element' });
		const oldFail = c.transfer.onFetchFail;
		c.transfer.onFetchFail = (h10, wy) => {
			if (h10 === hh) res({ ok: 0, why: 'fetchFail: ' + wy });
			if (oldFail) oldFail(h10, wy);
		};
		c.cal.fetchBody(hh).then(b => {
			res(b ? { ok: 1, bytes: b.size } : { ok: 0, why: 'fetchBody null（Toast 経路）' });
		}, e => res({ ok: 0, why: String(e && e.message || e) }));
		setTimeout(() => res({ ok: 0, why: 'timeout' }), 60000);
	});
	c.cal.onBody = orig;
	return Object.assign(got, { ms: Date.now() - t0 });
}, h);

const H = await mk('HOST');
await H.goto(BASE + '/img_room.html');
await H.waitForSelector('button:has-text("部屋作成")', { timeout: 20000 });
await H.click('button:has-text("部屋作成")');
await H.fill('input[name="ir-cn"]', ROOM);
await H.fill('input[name="ir-cuid"]', 'HOST');
await H.fill('input[name="ir-cpw"]', PW);
await H.click('.ir-frm button:has-text("部屋作成")');
await H.waitForFunction(authed, null, { timeout: 60000 });
await prep(H);
await up(H, [[300, 240, 1, 0.85, 'small.jpg'], [1400, 1000, 5, 0.9, 'big1.jpg'], [1400, 1000, 9, 0.9, 'big2.jpg']]);
await H.waitForFunction(() => (window.__IRAPP.activeCtx()?.collection?.mset?.size ?? 0) >= 3, null, { timeout: 120000 });
const hs = await H.evaluate(() => [...window.__IRAPP.activeCtx().collection.mset]);
const sizes = await H.evaluate(() => [...window.__IRAPP.activeCtx().collection.metas.values()].map(m => m.s || m.size || 0));
console.log('HOST metas', JSON.stringify(hs.map(h => h.slice(0, 6))), 'sizes', JSON.stringify(sizes));

const B = await mk('BEE');
await join(B, 'BEE');
await prep(B);
await up(B, [[1300, 950, 21, 0.9, 'b-big.jpg']]); // B が配信側にもなる材料
await B.waitForFunction(() => (window.__IRAPP.activeCtx()?.collection?.mset?.size ?? 0) >= 1, null, { timeout: 120000 });
const C = await mk('CEE'); // 第三者
await join(C, 'CEE');
await prep(C);
const w0 = Date.now();
let cv = null;
while (Date.now() - w0 < 90000) {
	cv = await C.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		return { ps: c.session.state.participants.map(x => x.uid), ph: [...c.collection.peerHolds].map(([u, s]) => u + ':' + s.size) };
	});
	if (cv.ps.length === 3 && cv.ph.some(x => x.startsWith('HOST:')) && cv.ph.some(x => x.startsWith('BEE:'))) break;
	await C.waitForTimeout(1500);
}
ck('tp116ThreeSeeEachOther', cv.ps.length === 3 && cv.ph.length === 2, JSON.stringify(cv));
const hSmall = hs[0],
	hBig1 = hs[1],
	hBig2 = hs[2];

// ---- 1) 誰も転送していない状態で C がクリック（基準値）----
const base0 = await clickThumb(C, hSmall);
ck('tp116IdleClickOk', base0.ok === 1 && base0.bytes > 0, JSON.stringify(base0));
console.log('IDLE CLICK', JSON.stringify(base0));

// ---- 2) HOST↔BEE が大きいものを送り合っている途中で C がクリック ----
// BEE は HOST の big1 を取得し、HOST は BEE の b-big を取得する（双方向で OUT 槽を使う）
const bF = B.evaluate(h => window.__IRAPP.activeCtx().cal.fetchBody(h).then(b => (b ? b.size : 0)).catch(e => 'ERR ' + e.message), hBig1);
const hF = H.evaluate(h => window.__IRAPP.activeCtx().cal.fetchBody(h).then(b => (b ? b.size : 0)).catch(e => 'ERR ' + e.message), (await B.evaluate(() => [...window.__IRAPP.activeCtx().collection.mset]))[0]);
await new Promise(r => setTimeout(r, 2500)); // 転送が走ったところ
const busySnapH = await snap(H),
	busySnapB = await snap(B);
console.log('BUSY HOST', JSON.stringify(busySnapH));
console.log('BUSY BEE ', JSON.stringify(busySnapB));
ck('tp116TransferActuallyBusy', busySnapH.busyOut >= 1 || busySnapB.busyOut >= 1 || busySnapH.active >= 1 || busySnapB.active >= 1,
	JSON.stringify({ h: busySnapH.busyOut, b: busySnapB.busyOut, ha: busySnapH.active, ba: busySnapB.active }));
const cClick = await clickThumb(C, hBig2); // C が HOST 保持の別画像を取りに行く
console.log('C CLICK WHILE BUSY', JSON.stringify(cClick), 'C snap', JSON.stringify(await snap(C)));
ck('tp116BusyClickOk', cClick.ok === 1 && cClick.bytes > 0 && cClick.ms < 45000, JSON.stringify(cClick));
// 受信側でハッシュ照合は走るが、「切り詰められずに全文来ている」ことも見ておく
// （metas のサイズは投稿時の元データで、取り込み時に数 % 変わるため厳密一致は求めない）
ck('tp116BusyClickBytesSane', Math.abs(cClick.bytes - sizes[2]) / sizes[2] < 0.05, JSON.stringify({ got: cClick.bytes, meta: sizes[2] }));
const both = await Promise.all([bF, hF]);
console.log('EXCHANGE RESULT', JSON.stringify(both));
ck('tp116ExchangeOk', both.every(x => typeof x === 'number' && x > 0), JSON.stringify(both));
// 落ち着いたら同じ要求がすぐ通るか（失敗が残らないか）
const again = await clickThumb(C, hBig1);
console.log('C CLICK AFTER', JSON.stringify(again));
ck('tp116AfterSettleOk', again.ok === 1 && again.bytes > 0, JSON.stringify(again));
// §117: 送出間隔 20ms・chunk 10240 で、1.1 MB の単独取得は数秒で終わる（旧 pacing なら 15 秒前後）
ck('tp116AfterSettleFast', again.ok === 1 && again.ms < 8000, JSON.stringify(again));
ck('tp116NoPageErrors', errors.length === 0, errors.slice(0, 3).join(' | '));
console.log('TIMINGS', JSON.stringify({ idleMs: base0.ms, busyMs: cClick.ms, afterMs: again.ms, sizes }));
await browser.close();
