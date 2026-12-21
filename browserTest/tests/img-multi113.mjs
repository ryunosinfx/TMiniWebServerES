// v2.72 §113: 3 台構成での取得詰まりの検査。ビューア・サムネイル・offload が同一 h10 を同時に
// 要求した場合（多重要求）と、直近完了した転送へ再要求した場合（G 再送窓内の `outDone`）に、
// 失敗せず実保持者から取れることを確認する。従来はそれぞれ「取得済み」reject で「保持者が見つかり
// ません」、および A 無応答で 26 秒詰めて失敗していた。
const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
import { launchEngine } from './lib.mjs';
const ROOM = 'MU' + Date.now().toString(36).slice(-4).toUpperCase(),
	PW = 'mu113-pw';
const { name, browser } = await launchEngine();
const errors = [];
const mk = async label => {
	const c = await browser.newContext({ locale: 'ja-JP', viewport: { width: 900, height: 700 } });
	const p = await c.newPage();
	p.__ctx = c;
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
			for (let y = 0; y < h; y += 5) for (let x = 0; x < w; x += 5) {
				const v = (i * 61 + x * 13 + y * 29) % 230;
				g.fillStyle = `rgb(${v},${(v * 2 + i) % 256},${(v * 3 + 30) % 256})`;
				g.fillRect(x, y, 5, 5);
			}
			return new Promise(r => c.toBlob(b => r(b), 'image/jpeg', 0.9));
		};
	});
};
const up = async (p, n, off) => {
	const files = [];
	for (let b0 = 0; b0 < n; b0++) {
		const b64 = await p.evaluate(i => window.__genB(420, 320, i).then(async blob => {
			const u8 = new Uint8Array(await blob.arrayBuffer());
			let s = '';
			for (let k = 0; k < u8.length; k += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(k, k + 0x8000));
			return btoa(s);
		}), off + b0);
		files.push({ name: `m${off + b0}.jpg`, mimeType: 'image/jpeg', buffer: Buffer.from(b64, 'base64') });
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
// 指定 h10 を holders 経由で取得して {ok, ms, why, bytes} を返す（transfer.fetch を直接叩く）
const fetchH = (p, h, holders) => p.evaluate(async o => {
	const c = window.__IRAPP.activeCtx(),
		t = Date.now();
	return c.transfer.fetch({ h10: o.h, holders: o.holders, prio: 5 })
		.then(ab => ({ ok: 1, bytes: ab.byteLength, ms: Date.now() - t }))
		.catch(e => ({ ok: 0, why: e.message, ms: Date.now() - t }));
}, { h, holders });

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
await up(H, 3, 0);
await H.waitForFunction(() => (window.__IRAPP.activeCtx()?.collection?.mset?.size ?? 0) >= 3, null, { timeout: 120000 });
const hs = await H.evaluate(() => [...window.__IRAPP.activeCtx().collection.mset]);
const B = await mk('B');
await join(B, 'BEE');
await gen(B);
await up(B, 2, 60);
await B.waitForFunction(() => (window.__IRAPP.activeCtx()?.collection?.mset?.size ?? 0) >= 2, null, { timeout: 120000 });
const bh = await B.evaluate(() => [...window.__IRAPP.activeCtx().collection.mset]);
const C = await mk('C'); // 3 人目
await join(C, 'CEE');
// 保持者情報が CEE へ届くのを待つ（M 再通知は 1〜4 秒じらき、定期再周知は 30 秒＋じらき）
const tw = Date.now();
let ro = null;
while (Date.now() - tw < 90000) {
	ro = await C.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		return { ps: c.session.state.participants.map(x => x.uid), ph: [...c.collection.peerHolds].map(([u, s]) => u + ':' + s.size) };
	});
	if (ro.ps.length === 3 && ro.ph.some(x => x.startsWith('BEE:')) && ro.ph.some(x => x.startsWith('HOST:'))) break;
	await C.waitForTimeout(1500);
}
ck('mu13RosterPeers', ro.ps.length === 3 && ro.ph.some(x => x.startsWith('BEE:')) && ro.ph.some(x => x.startsWith('HOST:')), JSON.stringify({ ro, waitedMs: Date.now() - tw }));

// ---- 1) 3 人目の通常取得（HOST 保持・BEE 保持）----
const f1 = await fetchH(C, hs[0], ['HOST']);
const f2 = await fetchH(C, bh[0], ['BEE']);
ck('mu13FetchBothHolders', f1.ok && f1.ms < 6000 && f2.ok && f2.ms < 6000, JSON.stringify({ f1, f2 }));

// ---- 2) 同一 h10 の多重要求は失敗せず相乗りする ----
const dup = await C.evaluate(h => {
	const c = window.__IRAPP.activeCtx();
	return Promise.all([0, 1, 2].map(() => c.transfer.fetch({ h10: h, holders: ['HOST'], prio: 5 })
		.then(ab => ({ ok: 1, bytes: ab.byteLength })).catch(e => ({ ok: 0, why: e.message }))));
}, hs[1]);
ck('mu13DupJoin', dup.length === 3 && dup.every(x => x.ok && x.bytes > 1000), JSON.stringify(dup));
ck('mu13DupNoReject', !dup.some(x => /取得済み/.test(x.why || '')), JSON.stringify(dup));

// ---- 3) 直近完了（G 再送窓 30 秒内）への再要求が実在保持者から速く通る ----
const rr = await C.evaluate(async h => {
	const c = window.__IRAPP.activeCtx();
	const a = await c.transfer.fetch({ h10: h, holders: ['HOST'], prio: 5 }).then(() => 1).catch(e => 'first:' + e.message);
	const t = Date.now();
	const b = await c.transfer.fetch({ h10: h, holders: ['HOST'], prio: 5 }).then(() => 1).catch(e => 'second:' + e.message);
	return { a, b, ms: Date.now() - t };
}, hs[2]);
ck('mu13RereqInHold', rr.a === 1 && rr.b === 1 && rr.ms < 10000, JSON.stringify(rr));

// ---- 4) ビューア経由でも開ける（3 人目・他参加者保持の画像）----
await C.waitForFunction(hh => {
	const t = document.querySelector(`.ir-thumb[data-h10="${hh}"]`);
	return !!(t && t.src && t.src.length > 64);
}, bh[1], { timeout: 90000 }).catch(() => {});
const vb = await C.evaluate(h => {
	const c = window.__IRAPP.activeCtx(),
		t = Date.now();
	return c.transfer.fetch({ h10: h, holders: c.collection.holdersOf(h).uids, prio: 9 })
		.then(ab => ({ ok: 1, ms: Date.now() - t, bytes: ab.byteLength })).catch(e => ({ ok: 0, why: e.message, ms: Date.now() - t }));
}, bh[1]);
ck('mu13PeerHeldView', vb.ok && vb.ms < 8000, JSON.stringify(vb));

ck('mu13NoPageErrors', errors.length === 0, errors.slice(0, 3).join(' | '));
console.log(name.toUpperCase() + ' MULTI113 ' + (Object.values(checks).every(Boolean) ? 'OK' : 'FAIL'));
await browser.close();
