// v2.67 §108: テストサーバーの接続整理に関する検査（ブラウザ不要・Node のみ）
//   1) HTTP 並列取得の実 WebSocket 追い出し（スマホの ON/OFF 繰返しの直接原因）が起きないこと
//   2) HTTP 側の MAX_CONN 整理は従来通り効くこと（§80/§85 の依存を壊さない）
//   3) サーバー側 keepalive PING で、応答のないゾンビ WS を解放し、生きている WS は維持すること
//      （および TMWS_MAX_WS を超えた WS が最後に受信した古い順で切られること）
//   4) アプリ側 heartbeat（HB）にサーバーが自接続へ応答を返すこと
// 使い方: node tests/ws-conn108.mjs   （設定違いで自分自身を子プロセスとして 2 度起動する）
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../wwwroot', import.meta.url));

const arg = process.argv[2];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const checks = {};
const ck = (k, v, note) => {
	checks[k] = !!v;
	console.log('  "' + k + '": ' + !!v);
	if (!v) console.log('CHECKFAIL ' + k + (note ? ' :: ' + note : ''));
};

function serve(port, env) {
	const p = spawn(process.execPath, [fileURLToPath(import.meta.url), '--serve', String(port)], {
		env: { ...process.env, ...env },
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	p.stdout.on('data', () => {});
	p.stderr.on('data', d => process.stderr.write('[srv ' + port + '] ' + d));
	return p;
}

// keep-alive を保ったままぶら下がる HTTP クライアント（ページ読込の並列取得の模擬）
function httpHold(port, n, ms = 1200) {
	return new Promise(res => {
		let closed = 0,
			done = 0;
		for (let i = 0; i < n; i++) {
			const s = net.connect(port, '127.0.0.1', () => {
				s.write('GET /img_room.html HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n');
			});
			s.on('close', () => {
				closed++;
				if (++done === n) res({ closed });
			});
			s.on('error', () => {});
			s.on('data', () => {});
		}
		setTimeout(() => res({ closed, timeout: true }), ms + 2600);
	});
}

// PONG を返さない WebSocket（スリープで切れたのに残るゾンビ接続の模擬）を直接ソケットで組み立てる
function zombieWS(port, path) {
	return new Promise(res => {
		const s = net.connect(port, '127.0.0.1', () => {
			s.write(
				`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
				`Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
			);
		});
		let buf = Buffer.alloc(0),
			upgraded = false,
			pings = 0,
			t0 = Date.now();
		const fin = r => res(Object.assign({ pings, ms: Date.now() - t0 }, r));
		s.on('data', d => {
			buf = Buffer.concat([buf, d]);
			if (!upgraded) {
				const i = buf.indexOf('\r\n\r\n');
				if (i < 0) return;
				if (!buf.subarray(0, i).toString().includes('101')) return fin({ badHandshake: buf.subarray(0, i).toString().slice(0, 40) });
				upgraded = true;
				buf = buf.subarray(i + 4);
			}
			for (;;) {
				if (buf.length < 2) return;
				const op = buf[0] & 0x0f;
				let len = buf[1] & 0x7f,
					hdr = 2;
				if (len === 126) {
					if (buf.length < 4) return;
					len = buf.readUInt16BE(2);
					hdr = 4;
				} else if (len === 127) {
					if (buf.length < 10) return;
					len = Number(buf.readBigUInt64BE(2));
					hdr = 10;
				}
				if (buf.length < hdr + len) return;
				buf = buf.subarray(hdr + len);
				if (op === 9) pings++; // PING を無視し続ける（PONG を返さない）
				if (op === 8) return fin({ closedByServer: true });
			}
		});
		s.on('close', () => fin({ socketClosed: true }));
		s.on('error', () => fin({ err: true }));
		setTimeout(() => fin({ stillOpen: true }), 9000);
	});
}

async function openWS(port, path) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
	const got = [];
	let closed = null;
	ws.addEventListener('open', () => got.push({ open: 1, at: Date.now() }));
	ws.addEventListener('message', ev => got.push({ msg: String(ev.data).slice(0, 120) }));
	ws.addEventListener('close', ev => {
		closed = { code: ev.code, at: Date.now() };
	});
	await new Promise(r => {
		const t = setTimeout(() => r(), 4000);
		ws.addEventListener('open', () => {
			clearTimeout(t);
			r();
		});
	});
	return { ws, got, closed: () => closed };
}

async function main() {
	// ---- A: MAX_CONN=4 の HTTP 枠の中に WS がいて追い出されないか ----
	const A = 8095,
		srvA = serve(A, { TMWS_MAX_CONN: '4' });
	await sleep(900);
	const a = await openWS(A, '/ws/chat/IR108A');
	if (!a.ws || a.ws.readyState !== 1) {
		ck('wsOpen108', false, 'A サーバーで WS が開けない');
		srvA.kill();
		process.exit(1);
	}
	ck('wsOpen108', true);
	const burst = [];
	for (let r = 0; r < 3; r++) burst.push(await httpHold(A, 12));
	ck('wsSurvivesHttpBurst108', a.ws.readyState === 1, `readyState=${a.ws.readyState} closed=${JSON.stringify(a.closed())}`);
	ck('httpLruStillActive108', burst.some(b => b.closed > 0), JSON.stringify(burst));
	try {
		a.ws.close();
	} catch (e) {}
	srvA.kill();

	// ---- B: keepalive PING（700ms 間隔・2000ms 無応答で見切り）でゾンビ解放／生存維持 ----
	const B = 8096,
		srvB = serve(B, { TMWS_WS_PING_MS: '700', TMWS_WS_STALE_MS: '2000' });
	await sleep(900);
	// B-1 PONG を返さない接続はサーバー側で閉じられる（巡回は最短 5 秒間隔なので、PING 送信前に
	// 無応答判定で切れることもある。どちらの経路でも「枠が空く」ことが目的）
	const z = await zombieWS(B, '/ws/chat/IR108Z');
	ck('zombieReaped108', (z.closedByServer || z.socketClosed) && z.ms < 8000, JSON.stringify(z));
	// B-2 Node の WebSocket（PING に自動 PONG）は同じ条件でも生き続ける
	const b = await openWS(B, '/ws/chat/IR108B');
	const t0 = Date.now();
	await sleep(4200);
	ck('liveWsKept108', b.ws.readyState === 1 && !b.closed(), `readyState=${b.ws.readyState} closed=${JSON.stringify(b.closed())} ms=${Date.now() - t0}`);
	// B-3 アプリ側 heartbeat（HB）へサーバーが自接続だけへ応答を返す
	let hb = null;
	b.ws.addEventListener('message', ev => {
		try {
			const o = JSON.parse(String(ev.data));
			if (o && o.cmd === 'HB') hb = o;
		} catch (e) {}
	});
	b.ws.send(JSON.stringify({ cmd: 'HB', userId: 'probe108', msg: '', at: 12345 }));
	await sleep(700);
	ck('hbReplied108', !!hb && hb.at === 12345, JSON.stringify(hb));
	try {
		b.ws.close();
	} catch (e) {}
	srvB.kill();

	// ---- C: PING が実際に送られているか / WS 上限 TMWS_MAX_WS が効くか ----
	const C = 8097,
		srvC = serve(C, { TMWS_WS_PING_MS: '4000', TMWS_WS_STALE_MS: '120000', TMWS_MAX_WS: '2' });
	await sleep(900);
	const zc = await zombieWS(C, '/ws/chat/IR108C'); // 9 秒生存する（stale 120 秒）ので PING を数えられる
	ck('wsPingSent108', zc.pings >= 1 && !zc.closedByServer, JSON.stringify(zc));
	const c1 = await openWS(C, '/ws/chat/IR108X1'),
		c2 = await openWS(C, '/ws/chat/IR108X2'),
		c3 = await openWS(C, '/ws/chat/IR108X3');
	await sleep(5600); // 巡回（5 秒）で MAX_WS=2 を超えた 1 本が切れるはず
	const cut = [c1, c2, c3].filter(x => x.ws.readyState !== 1);
	ck('wsCapReap108', cut.length >= 1 && [c1, c2, c3].some(x => x.ws.readyState === 1), `cut=${cut.length} states=${[c1, c2, c3].map(x => x.ws.readyState).join(',')}`);
	for (const c of [c1, c2, c3])
		try {
			c.ws.close();
		} catch (e) {}
	srvC.kill();

	const bad = Object.entries(checks).filter(e => !e[1]);
	console.log(JSON.stringify({ checks, fails: bad.map(e => e[0]) }));
	console.log(bad.length ? 'WS108 INCOMPLETE' : 'WS108 OK');
	process.exit(bad.length ? 1 : 0);
}

// モジュール下部で分岐する（この上の const は TDZ なので分岐より前に置いてはいけない）
if (arg === '--serve') { // 子プロセス: 渡された port で起動（env で上限・keepalive を変える）
	const { TMiniWebServerES } = await import('../../TMiniWebServerES/TMiniWebServerES.js');
	await import('../../TMiniWebServerES/SampleServer.js'); // /ws/chat/<roomId> ルート登録
	const port = Number(process.argv[3]);
	new TMiniWebServerES(port, '127.0.0.1', ROOT).start();
	console.log('SERVE_READY ' + port);
	setInterval(() => {}, 1 << 30);
} else await main();
