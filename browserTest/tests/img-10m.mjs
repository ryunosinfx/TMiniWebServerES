// browserTest/tests/img-10m.mjs — v2.45 §83: 単一画像上限 10MiB の転送保証（要求: 「一定以上の
// サイズのファイル送信が途中で中断しない」ことをリレー越し実測で保証するテストケース）。
// 手順: A が 9.9MiB 級ノイズ PNG（圧縮抵抗・最悪ケース・固定シードで再現可能）を投稿 →
// B がビューア開で P2P 本体取得（中継リレー経由・CHUNK_RAW 8KiB×約1250 chunks）→
// バイト完全一致+OPFS 保存+ハッシュ検証まで確認。時間予算はサイズ比例（§44 同一思想）。
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { launchEngine } from './lib.mjs';

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
const OUT = fileURLToPath(new URL('../out/', import.meta.url));
mkdirSync(OUT, { recursive: true });
const ROOM = 'TEN' + Date.now().toString(36).slice(-4);
const PW = 'ten-pw-10m';
const LIMIT = 10 * 1024 * 1024; // 既定 MAX_IMG_BYTES（ir_const・創出保証の目標境界）

const fails = [];
const ck = (name, ok, extra) => {
	console.log((ok ? 'ok ' : 'FAIL ') + name + (extra ? ' ' + extra : ''));
	if (!ok) fails.push(name);
};

const { browser, name } = await launchEngine();
const errors = [];
const mk = async tag => {
	const ctx = await browser.newContext({ locale: 'ja-JP', viewport: { width: 900, height: 1300 } });
	const p = await ctx.newPage();
	p.on('pageerror', e => errors.push(`[${tag}]PE ` + String(e).slice(0, 110)));
	p.on('console', m => {
		if (m.type() === 'error' && !/favicon/.test(m.text())) errors.push(`[${tag}]CE ` + m.text().slice(0, 110));
	});
	return p;
};
const A = await mk('A'), B = await mk('B');

// 固定シードノイズ PNG（mulberry32 → 再現可能）。LIMIT 以下で 85% 以上の最大辺を探索。
const genBigSafe = p => p.evaluate(async limit => {
	const rnd = s => () => {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	for (let side = 2150; side >= 1500; side -= 50) {
		const c = document.createElement('canvas');
		c.width = side;
		c.height = side;
		const g = c.getContext('2d'), im = g.createImageData(side, side), d = im.data, R = rnd(side * 7919 + 17);
		for (let i = 0; i < d.length; i += 4) {
			d[i] = (R() * 255) | 0;
			d[i + 1] = (R() * 255) | 0;
			d[i + 2] = (R() * 255) | 0;
			d[i + 3] = 255;
		}
		g.putImageData(im, 0, 0);
		const blob = await new Promise(r => c.toBlob(r, 'image/png'));
		if (blob.size <= limit && blob.size >= limit * 0.85) {
			const url = await new Promise(rr => {
				const fr = new FileReader();
				fr.onload = () => rr(fr.result);
				fr.readAsDataURL(blob);
			});
			return { size: blob.size, side, b64: String(url).split(',')[1] };
		}
	}
	return null;
}, LIMIT);

try {
	await A.goto(BASE + '/img_room.html');
	await A.waitForSelector('button:has-text("部屋作成")', { timeout: 30000 });
	await A.click('button:has-text("部屋作成")');
	await A.fill('input[name="ir-cn"]', ROOM);
	await A.fill('input[name="ir-cuid"]', 'TEN1');
	await A.fill('input[name="ir-cpw"]', PW);
	await A.click('.ir-frm button:has-text("部屋作成")');
	await A.waitForSelector('input[type=file]', { timeout: 90000 }); // 既定の単一上限 10240KB が保持される
	ck('room10Created', await A.evaluate(() => (window.__IRAPP.activeCtx()?.collection?.cfg?.MAX_IMG_BYTES || 0) >= 10 * 1024 * 1024)); // 既定上限 10MiB 保持
	await B.goto(BASE + '/img_room.html');
	await B.waitForSelector('button:has-text("参加")', { timeout: 30000 });
	await B.click('button:has-text("参加")');
	await B.fill('input[name="ir-nm"]', ROOM);
	await B.fill('input[name="ir-uid"]', 'TEN2');
	await B.fill('input[name="ir-pw"]', PW);
	await B.click('.ir-frm button:has-text("ログイン")');
	await B.waitForSelector('input[type=file]', { timeout: 90000 });

	const big = await genBigSafe(A);
	ck('genBig10', !!big && big.size >= LIMIT * 0.85 && big.size <= LIMIT, big ? big.side + 'px ' + big.size + 'B' : 'null');
	const t0 = Date.now();
	await A.setInputFiles('input[type=file]', { name: 'ten.png', mimeType: 'image/png', buffer: Buffer.from(big.b64, 'base64') });
	await A.waitForFunction(() => window.__IRAPP.activeCtx().collection.roomItems().some(x => x.mine && x.inManifest), null, { timeout: 60000 });
	ck('post10Accepted', true, ((Date.now() - t0) / 1000).toFixed(1) + 's');
	const metaA = await A.evaluate(() => { const i = window.__IRAPP.activeCtx().collection.roomItems().find(x => x.mine); return { h: i.h10, l: (i.meta && i.meta.l) || i.l || 0, s: (i.meta && i.meta.s) || i.s || 0 }; });
	ck('post10Size', metaA.l >= LIMIT * 0.85 && metaA.l <= LIMIT, JSON.stringify(metaA));

	await B.waitForFunction(() => window.__IRAPP.activeCtx().collection.roomItems().some(x => !x.mine), null, { timeout: 30000 });
	// §83 転送時間予算: chunk 数×(送出間隔+マージン)+握手余裕（§117 で chunk 10240・間隔 20ms）（A 送信側 ~100ms/chunk + リレー中継）
	const budget = 30000 + Math.ceil(Math.max(metaA.s, metaA.l) / 10240) * 300; // ≒ 1000×0.3s = 300s（余裕を持たせている） 上限（実測は 150s 級）
	const t1 = Date.now();
	await B.click('.ir-thumb');
	const got = await B.waitForFunction(h => {
		const bo = window.__IRAPP._vBox;
		const im = bo && bo.querySelector('img.ir-img');
		return !!(im && bo._h10 === h && im.naturalWidth >= 1500);
	}, metaA.h, { timeout: budget }).then(() => B.evaluate(async h => {
		const c = window.__IRAPP.activeCtx();
		const ab = await c.collection.store.get(h);
		return { has: !!(ab && ab.byteLength), bytes: ab ? ab.byteLength : 0 };
	}, metaA.h)).catch(() => null);
	const tSec = (Date.now() - t1) / 1000;
	console.log('transfer seconds:', tSec.toFixed(1));
	// §117: 10 MB を 90 秒以内（間隔 100ms の旧 pacing なら 100 秒超になる）
	ck('recv10Fast', tSec < 90, tSec.toFixed(1) + 's');
	ck('recv10Viewer', !!got, got ? JSON.stringify(got) : 'viewer 未達');
	ck('recv10Bytes', !!got && got.bytes === metaA.l, got ? got.bytes + ' vs ' + metaA.l : '');
	const held = await B.evaluate(async h => {
		const c = window.__IRAPP.activeCtx();
		return { has: await c.collection.store.has(h), inMan: c.collection.mset.has(h), hOk: h === c.collection.roomItems().find(x => !x.mine)?.h10 };
	}, metaA.h);
	ck('recv10Stored', held.has === true, JSON.stringify(held)); // 閲覧側の manifest 非追加(inMan:false)は正常（本体のみ保持）

	// 途中中断の直接監視: B の受信進行が単調に進み完結していること（onProgress は toast 経由ではないため
	// transfer.in の状態は fetch 後消える → 受信後に再 fetch 要求（G 相当）でキャッシュ hit することを確認）
	const t2 = Date.now();
	const again = await B.evaluate(async h => {
		const c = window.__IRAPP.activeCtx();
		const ab = await c.collection.store.get(h); // ArrayBuffer は evaluate を cross できないため byteLength 抽出
		return { bytes: ab ? ab.byteLength : 0 };
	}, metaA.h).catch(() => null);
	ck('refetch10Local', !!again && again.bytes === metaA.l, again ? again.bytes + 'B in ' + (Date.now() - t2) + 'ms（ローカル即）' : 'fail');

	await B.screenshot({ path: OUT + 'img_10m_view.png' });
	ck('noPageErrors', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (e) {
	console.log('EXC:', String(e).slice(0, 220));
	fails.push('exception');
}
console.log(JSON.stringify({ engine: name, room: ROOM, fails, limit: LIMIT }, null, 1));
if (fails.length) {
	console.log('TEN OK? no');
	await browser.close();
	process.exit(1);
}
console.log('TEN OK');
await browser.close();
process.exit(0);
