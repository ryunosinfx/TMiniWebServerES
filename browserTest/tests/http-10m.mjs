// browserTest/tests/http-10m.mjs — v2.45 §84: HTTP サーバーの 10MiB 送出保証 + 省メモリ/リーク検査。
// TMiniWebServerES の静的配信（writeResponseFromFile → U.rfNode の 4KiB チャンク配信）で
// 9.9MiB を複数回送出してもメモリが安定し、接続/fd/Promise の残留が無いことを検証する。
// メモリ測定のため self を --expose-gc で再 exec する。サーバーは同一プロセス（in-process 起動）。
import { spawnSync } from 'node:child_process';
import { createHash as sha } from 'node:crypto';
import { get as httpGet } from 'node:http';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TMiniWebServerES } from '../../TMiniWebServerES/TMiniWebServerES.js';
import { TMiniWebServerUtil as U } from '../../TMiniWebServerES/TMiniWebServerUtil.js';

if (typeof global.gc !== 'function') {
	const r = spawnSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: 'inherit' });
	process.exit(r.status === null ? 1 : r.status);
}

const PORT = 8123;
const ROOT = fileURLToPath(new URL('../.http10/', import.meta.url));
const SIZE = 9944075; // img-10m と同一境界の実測サイズ（10MiB=10485760 の 94.8%）
const fails = [];
const ck = (name, ok, extra) => {
	console.log((ok ? 'ok ' : 'FAIL ') + name + (extra ? ' ' + extra : ''));
	if (!ok) fails.push(name);
};
const mb = n => (n / 1024 / 1024).toFixed(1);
const sample = () => {
	global.gc();
	global.gc();
	const m = process.memoryUsage();
	return { rss: m.rss, heap: m.heapUsed, ext: m.external };
};
const fdCount = () => {
	try {
		return readdirSync('/proc/self/fd').length;
	} catch {
		return -1;
	}
};

// ---- フィクスチャ（決定的 PRNG・9.9MiB）----
mkdirSync(ROOT, { recursive: true });
{
	let s = 0x84b1a5 | 0;
	const rnd = () => {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const b = Buffer.alloc(SIZE);
	for (let i = 0; i < SIZE; i++) b[i] = (rnd() * 256) | 0;
	writeFileSync(ROOT + 'ten.bin', b);
}
const want = sha('sha256').update(readFileSync(ROOT + 'ten.bin')).digest('hex');

/** 1 GET → {status, len, sha, ms} */
const get10 = url => new Promise((res, rej) => {
	const t0 = Date.now();
	const req = httpGet(url, r => {
		const bufs = [];
		let n = 0;
		r.on('data', d => {
			bufs.push(d);
			n += d.length;
		});
		r.on('end', () => {
			const buf = Buffer.concat(bufs);
			res({ status: r.statusCode, len: n, sha: sha('sha256').update(buf).digest('hex'), ms: Date.now() - t0 });
		});
		r.on('error', rej);
	});
	req.on('error', rej);
});

const server = new TMiniWebServerES(PORT, '127.0.0.1', ROOT);
await server.start();

// ---- 1. 送出保証（24 回逐次 GET・毎回ハッシュ一致）----
let first = null, bad = 0, totMs = 0, mid = null, q24 = null;
const base = sample(), fd0 = fdCount();
for (let i = 1; i <= 48; i++) { // 48 送出: リークなら線形成長、確保プールならプラトーで判別
	const r = await get10(`http://127.0.0.1:${PORT}/ten.bin`);
	if (!first) first = r;
	if (!(r.status === 200 && r.len === SIZE && r.sha === want)) bad++;
	totMs += r.ms;
	if (i === 4) mid = sample();
	if (i === 24) q24 = sample();
}
ck('http10Ok', first && first.status === 200 && first.len === SIZE && first.sha === want, first ? first.ms + 'ms 初回' : '');
ck('http10All', bad === 0, `48 回中 不一致 ${bad}`);
const end = sample();
console.log('avg seconds:', (totMs / 48 / 1000).toFixed(2), 'rss base=' + mb(base.rss) + ' @4=' + mb(mid.rss) + ' @24=' + mb(q24.rss) + ' @48=' + mb(end.rss));
ck('http10HeapStable', end.heap - mid.heap < 8 * 1024 * 1024, `Δheap=${mb(end.heap - mid.heap)}MB`);
// リーク判定: 後半(24→48)増分が前半(4→24)以下(≦8MB フロア)なら飽和＝アロケーションプール確保。
// 線形成長は FAIL。絶対上限(150MB)も持つ。
ck('http10RssPlateau', end.rss - q24.rss <= Math.max(8 * 1024 * 1024, q24.rss - mid.rss), `前半Δ=${mb(q24.rss - mid.rss)}MB 後半Δ=${mb(end.rss - q24.rss)}MB`);
ck('http10RssBound', end.rss - base.rss < 150 * 1024 * 1024, `48 送出 Δrss=${mb(end.rss - base.rss)}MB`);

// ---- 2. 省メモリ（6 並列でも全体ファイル常駐が無いこと: 4KiB チャンク配信）----
const pre = sample();
await Promise.all([...Array(6)].map(() => get10(`http://127.0.0.1:${PORT}/ten.bin`)));
const post = sample();
ck('http10ChunkedLowMem', post.rss - pre.rss < 32 * 1024 * 1024, `6 並列 Δrss=${mb(post.rss - pre.rss)}MB（全体readなら 60MB+ 級）`);

// ---- 3. 切断競合（送出中の client abort で fd/接続が残留しない）----
const aborted = [];
for (let i = 0; i < 3; i++) {
	const p = new Promise(res => {
		const req = httpGet(`http://127.0.0.1:${PORT}/ten.bin`, r => {
			let n = 0;
			r.on('data', d => {
				n += d.length;
				if (n > 1024 * 1024) {
					r.destroy();
					req.destroy(); // 1MB 読み出し時点で両側破壊
					res(n);
				}
			});
			r.on('close', () => res(n));
			r.on('error', () => res(n));
		});
		req.on('error', () => res(0));
	});
	aborted.push(p);
}
await Promise.all(aborted);
let connsLeft = -1;
for (let t = 0; t < 20; t++) {
	await new Promise(r => setTimeout(r, 250));
	connsLeft = server._conns ? Object.keys(server._conns).length : 0;
	if (connsLeft === 0) break;
}
ck('http10AbortNoConnLeak', connsLeft === 0, 'server._conns=' + connsLeft);
const fd1 = fdCount();
ck('http10NoFdLeak', fd0 < 0 || fd1 <= fd0 + 6, `fd ${fd0} → ${fd1}`);

// ---- 4. rfNode open 失敗ハング（§84 修正の回帰固定: Promise が必ず完了する）----
const hang = await Promise.race([
	U.readFile(ROOT + '/nope-not-here.bin', 4096, () => {}).then(() => 'resolved'),
	new Promise(r => setTimeout(() => r('hung'), 2000)),
]);
ck('rfNodeErrResolves', hang === 'resolved', hang);

// ---- 5. 404 応答（存在しないファイルは即 404・handler 残留なし）----
const nf = await get10(`http://127.0.0.1:${PORT}/nope.bin`);
ck('http10NotFound', nf.status === 404, String(nf.status));

await new Promise(r => server.stop ? (server.stop(), setTimeout(r, 200)) : r());
console.log(JSON.stringify({ port: PORT, size: SIZE, fails }, null, 1));
if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
if (fails.length) {
	console.log('HTTP10 INCOMPLETE');
	process.exit(1);
}
console.log('HTTP10 OK');
process.exit(0);
