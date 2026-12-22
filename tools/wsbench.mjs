// §117: リレー（SampleServer /ws/chat）を含む実経路の転送速度ベンチ。
// ブラウザを使わず Node だけで測る（アプリと同じ WSClient + FileTransfer を使う）。
//
// 実行例（リレーは先に起動しておく: cd TMiniWebServerES && node ./SampleServer.js start）
//   BENCH_MB=1 node tools/wsbench.mjs            # 製品既定の pacing で 1 MB 転送
//   BENCH_MB=1 BENCH_GAP=100 BENCH_CHUNK=8192 node tools/wsbench.mjs   # 旧 pacing との比較
//   BENCH_MODE=frames BENCH_SIZE=32000 BENCH_N=32 node tools/wsbench.mjs  # 中継だけの測定
//
// 環境:
//   BENCH_BASE  リレーの http(s) URL（既定 http://127.0.0.1:8080）
//   BENCH_MB    転送する素データ MiB（既定 1・gzip 不能な乱数 = JPEG 相当）
//   BENCH_MODE  transfer（既定）/ frames（アプリ層を使わず中継のみ計測）
//   BENCH_CHUNK / BENCH_GAP  p2p_file の CHUNK_RAW / CHUNK_GAP_MS の上書き
//   BENCH_SIZE / BENCH_N     frames モードの 1 フレーム長と本数
//   BENCH_SRV_PID            リレープロセス PID（指定するとサーバーの CPU 時間を添える）
import '../nodeClient/ir_node_shim.mjs';
import { readFileSync } from 'node:fs';
import { Y, H } from '../wwwroot/Y.js';
import { WSClient } from '../wwwroot/modules/ws_client.js';
import { FileTransfer } from '../wwwroot/modules/p2p_file.js';
import { CFG, setWsBase, wsUrl, ridOf } from '../wwwroot/modules/imgroom/ir_const.js';

const BASE = process.env.BENCH_BASE || 'http://127.0.0.1:8080',
	MODE = process.env.BENCH_MODE || 'transfer',
	MB = Number(process.env.BENCH_MB || 1),
	GAP = Number(process.env.BENCH_GAP ?? CFG.CHUNK_GAP_MS ?? 100),
	CHUNK = Number(process.env.BENCH_CHUNK ?? CFG.CHUNK_RAW ?? 8192),
	SIZE = Number(process.env.BENCH_SIZE || 8000),
	NF = Number(process.env.BENCH_N || 131),
	SRV_PID = process.env.BENCH_SRV_PID || '';
setWsBase(BASE);

const cpuOf = () => {
	if (!SRV_PID) return null;
	try {
		const f = readFileSync(`/proc/${SRV_PID}/stat`, 'utf8').split(' ');
		return (Number(f[13]) + Number(f[14])) / 100; // utime+stime（秒）
	} catch {
		return null;
	}
};
const name = 'BENCH' + Date.now().toString(36),
	rid = await ridOf(Y.u2U(new TextEncoder().encode(name)));
const cfg = {
	CHUNK_RAW: CHUNK,
	CHUNK_GAP_MS: GAP,
	IN_TRANSFERS: 1,
	OUT_TRANSFERS: 2,
	REQ_TIMEOUT: 30000,
	STALL_MS: 30000,
	MAX_RETRY: 0,
	Q_FLOOD: 0,
	Q_SOFT_MS: 0,
	HASH_ROUNDS: CFG.HASH_ROUNDS,
};
// 2 ノードを立てる（信封を剥がしてエンジンへ渡す配線は nodeClient と同じ・§8.2）
function mkPeer(uid) {
	return new Promise(res => {
		let nf = 0,
			nb = 0;
		const ws = new WSClient({ url: wsUrl(rid), userId: uid, hbMs: 25000, idleMs: 120000 }),
			tr = MODE === 'transfer' ? new FileTransfer({
				send: str => {
					nf++;
					nb += str.length; // アプリフレーム長の合計（実フレームの概算）
					return ws.send(ws.mk('C', str));
				},
				uid,
				cfg,
			}) : null;
		ws.stats = () => [nf, nb];
		ws.nmsg = 0;
		ws.onOpen = () => res({ ws, tr });
		ws.onMessage = data => {
			ws.nmsg++;
			if (!tr) return;
			let env;
			try {
				env = JSON.parse(data);
			} catch {
				return;
			}
			const m = env && env.msg;
			if (typeof m !== 'string' || !m || env.userId === uid) return;
			tr.feed(m, env.userId);
		};
		ws.connect().catch(() => {});
	});
}
const A = await mkPeer('SRVA'),
	B = await mkPeer('SRVB');
await new Promise(r => setTimeout(r, 500));
const c0 = cpuOf(),
	t0 = Date.now();

if (MODE === 'frames') {
	// アプリ層のプロトコルは一切使わず、中継だけを見る（フレームサイズ依存の固定費測定）
	let sent = 0;
	for (let i = 0; i < NF; i++) if (A.ws.send(A.ws.mk('C', 'x'.repeat(SIZE) + i))) sent++;
	const dl = Date.now() + 20000;
	while (B.ws.nmsg < sent && Date.now() < dl) await new Promise(r => setTimeout(r, 5));
	const ms = Date.now() - t0,
		c1 = cpuOf(),
		mb = (sent * (SIZE + 4)) / 1048576;
	console.log(JSON.stringify({
		mode: 'frames',
		base: BASE,
		size: SIZE,
		frames: sent,
		MB: +mb.toFixed(2),
		ms,
		mbps: +(mb / (ms / 1000)).toFixed(2),
		srvCpu: c0 !== null && c1 !== null ? +(c1 - c0).toFixed(3) : null,
	}));
	process.exit(0);
}

// 圧縮できない 1 MB 級データ（JPEG 相当）を A が保持、B が transfer.fetch で取りに行く
const N = MB * 1024 * 1024,
	body = new Uint8Array(N);
{
	const g = new Uint8Array(65536);
	for (let i = 0; i < N; i += 65536) {
		crypto.getRandomValues(g);
		body.set(g.subarray(0, Math.min(65536, N - i)), i);
	}
}
const h10 = Y.B2U(await H.d(body, cfg.HASH_ROUNDS));
A.tr.onNeedBody = () => ({ ab: body.buffer, n: body.length, t: 'image/jpeg' });
let ab;
try {
	ab = await B.tr.fetch({ h10, holders: ['SRVA'], prio: 9 });
} catch (e) {
	console.log(`FETCH FAIL after ${Date.now() - t0} ms: ${e.message}`);
	console.log('（chunk を大きくしすぎると p2p_file.MAX_FRAME=15000 で差し出しに失敗する）');
	process.exit(1);
}
const ms = Date.now() - t0,
	c1 = cpuOf(),
	[fa, ba] = A.ws.stats();
console.log(JSON.stringify({
	mode: 'transfer',
	base: BASE,
	chunk: cfg.CHUNK_RAW,
	gap: cfg.CHUNK_GAP_MS,
	bytes: ab.byteLength,
	MB: +(ab.byteLength / 1048576).toFixed(2),
	ms,
	mbps: +(ab.byteLength / 1048576 / (ms / 1000)).toFixed(2),
	sentFrames: fa,
	wireMB: +(ba / 1048576).toFixed(2),
	srvCpu: c0 !== null && c1 !== null ? +(c1 - c0).toFixed(3) : null,
}));
process.exit(0);
