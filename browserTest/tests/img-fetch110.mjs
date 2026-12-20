// v2.69 §110: 既知の保持者が応答しない／nf を返す場合に、部屋全体への問い合わせ（総当り Q）で
// 取得できること、および失敗理由を分けて表示することの検査。
const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
import { launchEngine } from './lib.mjs';
const ROOM = 'FCH' + Date.now().toString(36).slice(-4).toUpperCase(), PW = 'fch-pw';
const { name, browser } = await launchEngine();
const errors = [];
const mk = async label => {
	const c = await browser.newContext({ locale: 'ja-JP', viewport: { width: 900, height: 700 } });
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
const gen = async p => {
	await p.evaluate(() => {
		window.__genB = (w, h, i) => {
			const c = document.createElement('canvas');
			c.width = w;
			c.height = h;
			const g = c.getContext('2d');
			for (let y = 0; y < h; y += 6) for (let x = 0; x < w; x += 6) {
				const v = (i * 57 + x * 11 + y * 17) % 220;
				g.fillStyle = `rgb(${v},${(v * 3 + i) % 256},${(v * 2 + 40) % 256})`;
				g.fillRect(x, y, 6, 6);
			}
			g.fillStyle = '#000';
			g.font = '18px sans-serif';
			g.fillText('IMG' + i, 8, 26);
			return new Promise(r => c.toBlob(b => r(b), 'image/png'));
		};
	});
};
const openImg = async (p, h, ms = 30000) => {
	// 指定 h10 のサムネイルを開いて、画像が出たか／トースト文を返す
	await closeMbx(p); // 前の試行のモーダル／トーストを残さない（判定の取り違え防止）
	await p.evaluate(hh => {
		const t = document.querySelector(`.ir-thumb[data-h10="${hh}"]`);
		if (t) t.click();
	}, h);
	const t0 = Date.now();
	while (Date.now() - t0 < ms) {
		const st = await p.evaluate(() => {
			const mbx = document.querySelector('.ir-mbx'),
				im = mbx ? mbx.querySelector('.ir-img') : null;
			return { img: !!(im && im.src && im.src.length > 64), toasts: [...document.querySelectorAll('.ir-toast')].map(x => x.textContent.trim()).filter(Boolean) };
		});
		if (st.img || st.toasts.length) return st;
		await p.waitForTimeout(500);
	}
	return { img: false, toasts: [] };
};
const closeMbx = async p => {
	await p.keyboard.press('Escape'); // ビューアを閉じる（ボタン押下は誤操作リスクがある）
	await p.evaluate(() => {
		document.querySelectorAll('.ir-toast').forEach(x => x.remove());
	});
	await p.waitForTimeout(400);
};

// ---- HOST: 部屋作成 + 3 画像 ----
const H = await mk('H');
await H.goto(BASE + '/img_room.html');
await H.waitForSelector('button:has-text("部屋作成")', { timeout: 20000 });
await H.click('button:has-text("部屋作成")');
await H.fill('input[name="ir-cn"]', ROOM);
await H.fill('input[name="ir-cuid"]', 'HOST');
await H.fill('input[name="ir-cpw"]', PW);
await H.click('.ir-frm button:has-text("部屋作成")');
await H.waitForFunction(authed, null, { timeout: 60000 });
await gen(H);
const files = [];
for (let b0 = 0; b0 < 3; b0++) {
	const b64 = await H.evaluate(i => window.__genB(200, 150, i).then(async blob => {
		const u8 = new Uint8Array(await blob.arrayBuffer());
		let s = '';
		for (let k = 0; k < u8.length; k += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(k, k + 0x8000));
		return btoa(s);
	}), b0);
	files.push({ name: `f${b0}.png`, mimeType: 'image/png', buffer: Buffer.from(b64, 'base64') });
}
await H.setInputFiles('.ir-file', files);
await H.waitForFunction(() => (window.__IRAPP.activeCtx()?.collection?.metas?.size ?? 0) >= 3, null, { timeout: 120000 });
const hs = await H.evaluate(() => [...window.__IRAPP.activeCtx().collection.mset]);
ck('fchUploaded', hs.length === 3, JSON.stringify({ n: hs.length }));

// ---- G1: 参加 → 画像[0] を取得しておく（写しを持つ）→ 以後 M を周知しない ----
const G = await mk('G');
await G.goto(BASE + '/img_room.html');
await G.waitForSelector('button:has-text("参加")', { timeout: 20000 });
await G.click('button:has-text("参加")');
await G.fill('input[name="ir-nm"]', ROOM);
await G.fill('input[name="ir-uid"]', 'CARRIER');
await G.fill('input[name="ir-pw"]', PW);
await G.click('.ir-frm button:has-text("ログイン")');
await G.waitForFunction(authed, null, { timeout: 60000 });
try {
	await G.waitForFunction(() => document.querySelectorAll('.ir-thumb[data-h10]').length >= 3, null, { timeout: 120000 });
} catch (e) {
	console.log('G_STUCK', JSON.stringify(await G.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		return { authed: c.session.state.authed, metas: c.collection.metas.size, mset: c.collection.mset.size, peers: [...c.collection.peerHolds].map(x => x[0] + ':' + x[1].size), th: document.querySelectorAll('.ir-thumb').length, any: document.querySelectorAll('.ir-thumb')[0] ? document.querySelectorAll('.ir-thumb')[0].outerHTML.slice(0, 120) : null, items: c.items ? c.items.length : -1, toasts: [...document.querySelectorAll('.ir-toast')].map(x => x.textContent.slice(0, 30)), view: document.querySelector('.ir-grid') ? 'grid' : (document.querySelector('.ir-home') ? 'home' : '?') };
	})));
	throw e;
}
await G.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	c.transfer.cfg.REQ_TIMEOUT = 3000; // 検査時間短縮（設定値）
	c.sheet.broadcastMNow = () => {}; // 写しを持っても周知しない（＝総当りでしか救えない状態にする）
});
const o0 = await openImg(G, hs[0]);
ck('fchCarrierGot', o0.img, JSON.stringify(o0));
ck('fchCarrierHolds', await G.evaluate(async h => !!(await window.__IRAPP.store.get(h)), hs[0])); // 写しが OPFS に在ることが総当りの前提
await closeMbx(G);
await G.waitForTimeout(1500);

// ---- P: 後に参加した「スマホ」。HOST は応答しない（スリープ相当）----
const P = await mk('P');
await P.goto(BASE + '/img_room.html?wslog=1');
await P.waitForSelector('button:has-text("参加")', { timeout: 20000 });
await P.click('button:has-text("参加")');
await P.fill('input[name="ir-nm"]', ROOM);
await P.fill('input[name="ir-uid"]', 'PHONE');
await P.fill('input[name="ir-pw"]', PW);
await P.click('.ir-frm button:has-text("ログイン")');
await P.waitForFunction(authed, null, { timeout: 60000 });
await P.waitForFunction(() => document.querySelectorAll('.ir-thumb[data-h10]').length >= 3, null, { timeout: 120000 });
const view = await P.evaluate(hs => {
	const c = window.__IRAPP.activeCtx();
	c.transfer.cfg.REQ_TIMEOUT = 3000;
	c.transfer.cfg.STALL_MS = 4000;
	c.transfer.cfg.Q_FLOOD_JITTER = 200;
	return { peers: [...c.collection.peerHolds].map(([u, s]) => ({ u, n: s.size })), mine: c.collection.mset.size };
}, hs);
ck('fchViewHasHost', view.peers.some(x => x.u === 'HOST' && x.n >= 3), JSON.stringify(view));
await H.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	c.transfer._onQ = () => {}; // 応答しない端末に見立てる（スリープ相当）
});
const of1 = await openImg(P, hs[0]);
const fh = await P.evaluate(() => window.__IRAPP.activeCtx()._floodHit || null);
ck('fchFloodRescued', of1.img, JSON.stringify(of1));
ck('fchFloodDiag', !!fh && fh.from === 'CARRIER', JSON.stringify({ fh, why: await P.evaluate(() => window.__IRAPP.activeCtx()._lastFetchWhy || '') }));
await closeMbx(P);

// ---- 誰も持っていない画像: 理由つきメッセージ（nf 系）----
await H.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	delete c.transfer._onQ; // 復元して nf を返させる
	const orig = c.transfer.onNeedBody;
	c.transfer.onNeedBody = async (h10, from) => {
		const ab = await orig(h10, from);
		return h10 === window.__nfH ? null : ab; // 指定画像だけ非保持を装う
	};
});
await H.evaluate(h => {
	window.__nfH = h;
}, hs[1]);
await P.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	c.collection.declined && c.collection.declined.clear();
});
const of2 = await openImg(P, hs[1], 40000);
const dec = await P.evaluate(h => {
	const c = window.__IRAPP.activeCtx(), d = c.collection.declined && c.collection.declined.get(h);
	return { has: !!d, host: !!(d && d.get('HOST')), why: c._lastFetchWhy || '' };
}, hs[1]);
ck('fchNfPruned', dec.has && dec.host, JSON.stringify(dec));
ck('fchNfMessage', of2.toasts.some(x => x.includes('保持していません') || x.includes('No participant holds')), JSON.stringify(of2));
ck('fchNfNoImage', !of2.img, JSON.stringify(of2));

// ---- 全保持者が無応答: スリープ系のメッセージ ----
await H.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	c.transfer._onQ = () => {};
});
const of3 = await openImg(P, hs[2], 40000);
ck('fchSilentMessage', of3.toasts.some(x => x.includes('スリープ') || x.includes('not responding')), JSON.stringify({ of3, why: await P.evaluate(() => window.__IRAPP.activeCtx()._lastFetchWhy || '') }));

console.log('ENGINE', name);
console.log('CHECKS', JSON.stringify(checks));
const bad = Object.entries(checks).filter(e => !e[1]);
console.log(bad.length ? 'FETCH110 INCOMPLETE' : 'FETCH110 OK');
await browser.close();
process.exit(bad.length ? 1 : 0);
