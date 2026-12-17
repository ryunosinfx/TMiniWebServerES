// v2.67 §108: テストサーバーの接続整理に関する検査（ブラウザ不要・Node のみ）
//   1) HTTP 並列取得の実 WebSocket 追い出し（スマホの ON/OFF 繰返しの直接原因）が起きないこと
//   2) HTTP 側の MAX_CONN 整理は従来通り効くこと（§80/§85 の依存を壊さない）
//   3) サーバー側 keepalive PING で、応答のないゾンビ WS を解放し、生きている WS は維持すること
//      （および TMWS_MAX_WS を超えた WS が最後に受信した古い順で切られること）
//   4) アプリ側 heartbeat（HB）にサーバーが自接続へ応答を返すこと
// 使い方: node tests/ws-conn108.mjs   （設定違いで自分自身を子プロセスとして 2 度起動する）
//         node tests/ws-conn108.mjs --probe http://192.168.2.14:8080
//           ↑ 起動中のサーバーへ実際に接続して「§108 の修正が入っているか / WS が HTTP 枠に
//             混ざって追い出されないか / CLOSE に応答が返るか」を調べる（ブラウザ不要）
//         node tests/ws-conn108.mjs --idle http://192.168.2.14:8080 60
//           ↑ 何も送らない接続が何秒もつか（プロキシ/NAT/ルーターの idle timeout 測定）。
//             PONG を返す版と返さない版の両方を測り、切れ方も区別する
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls'; // v2.67 §108 追補3: https/wss（Caddy 等が前にいる構成）も probe 対象に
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
function httpHold(port, n, ms = 1200, host = '127.0.0.1', secure = false) {
	return new Promise(res => {
		let closed = 0,
			done = 0;
		for (let i = 0; i < n; i++) {
			const s = rawConn(host, port, secure),
				hello = () => {
					s.write(`GET /img_room.html HTTP/1.1\r\nHost: ${host}\r\nConnection: keep-alive\r\n\r\n`);
				};
			s.on('connect', hello); // Caddy 等が前にいると plain は 400 になるので TLS 版が必要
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

async function openWS(port, path, host = '127.0.0.1', secure = false) {
	const ws = new WebSocket(`${secure ? 'wss' : 'ws'}://${host}:${port}${path}`);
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

// ---- 稼働中サーバーへのプローブ（原因切り分け用）----
function rawConn(host, port, secure) {
	// https/wss 相手には TLS（自己署名でも通す。検証 off は検査専用だからで、結果にもその旨を出す）
	return secure
		? tls.connect({ host, port, rejectUnauthorized: false })
		: net.connect(port, host);
}
function isSecureOrigin(origin) {
	return /^https:|^wss:/.test(String(origin));
}
function probeRaw(host, port, path, secure, ms = 26000) {
	// 素の TCP（TLS 可）で WS handshake → (1) サーバー PING が届くか (2) CLOSE を送り返答が来るかを測る
	return new Promise(res => {
		const key = randomBytes(16).toString('base64');
		const s = rawConn(host, port, secure),
			hello = () => {
			s.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
				`Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
		};
		s.on('connect', hello); // TLS は握手完了後、net でも発火する
		let buf = Buffer.alloc(0),
			up = false,
			pingMs = 0,
			echoMs = 0,
			t0 = Date.now();
		const fin = r => {
			try {
				s.destroy();
			} catch (e) {}
			res(Object.assign({ pingMs, echoMs, ms: Date.now() - t0 }, r));
		};
		const sendClose = () => {
			const mask = randomBytes(4),
				pl = Buffer.from([0x03, 0xe8]), // 1000
				pm = Buffer.from(pl);
			for (let i = 0; i < pm.length; i++) pm[i] ^= mask[i % 4];
			s.write(Buffer.concat([Buffer.from([0x88, 0x80 | pm.length]), mask, pm])); // クライアントは mask 必須
		};
		s.on('data', d => {
			buf = Buffer.concat([buf, d]);
			if (!up) {
				const i = buf.indexOf('\r\n\r\n');
				if (i < 0) return;
				if (!buf.subarray(0, i).toString().includes('101')) return fin({ badHandshake: buf.subarray(0, i).toString().split('\r\n')[0] });
				up = true;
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
				if (op === 9 && !pingMs) {
					pingMs = Date.now() - t0;
					if (echoMs || pingMs > ms) return fin({});
				}
				if (op === 8) {
					if (!echoMs) echoMs = Date.now() - t0;
					return fin({ serverSentClose: true });
				}
			}
		});
		s.on('close', () => fin({ socketClosed: true }));
		s.on('error', () => fin({ err: true }));
		setTimeout(() => {
			if (up && !echoMs) sendClose(); // PING を確認できたら CLOSE を送って応答を測る
			setTimeout(() => fin(up ? {} : { noHandshake: true }), 6000);
		}, Math.min(ms, 13000));
	});
}

async function probe(origin) {
	const u = new URL(/:\/\//.test(origin) ? origin : 'http://' + origin), // scheme 付きはそのまま、無ければ http:// を補う
		secure = isSecureOrigin(u.protocol + '//'),
		host = u.hostname,
		port = Number(u.port || (secure ? 443 : 80)),
		rid = 'PROBE' + Date.now().toString(36).toUpperCase().slice(-5);
	if (secure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // 自己署名 wss 用（このプロセス限定）
	console.log('probe -> ' + (secure ? 'wss' : 'ws') + '://' + host + ':' + port + ' /ws/chat/' + rid +
		(secure ? '（TLS 検証 off。前に Caddy 等がいてもそのまま調べられる）' : ''));
	const raw = await probeRaw(host, port, '/ws/chat/' + rid, secure);
	ck('probeHandshake108', !raw.badHandshake && !raw.noHandshake, JSON.stringify(raw));
	ck('probePingSent108', raw.pingMs > 0, JSON.stringify(raw)); // §108 の keepalive が入っていれば届く
	ck('probeCloseEcho108', raw.echoMs > 0, JSON.stringify(raw)); // §108 の CLOSE 応答が入っていれば返る
	// ページ読込相当の並列 HTTP で WS が追い出されないか（§108 前はここで WS が死ぬ）
	const ws = await openWS(port, '/ws/chat/' + rid, host, secure);
	if (!ws.ws || ws.ws.readyState !== 1) {
		ck('probeWsOpens108', false, JSON.stringify(ws.closed()));
	} else {
		let burst = [];
		for (let r = 0; r < 3; r++) burst.push(await httpHold(port, 12, 900, host, secure));
		ck('probeWsSurvivesBurst108', ws.ws.readyState === 1, `readyState=${ws.ws.readyState} closed=${JSON.stringify(ws.closed())}`);
		try {
			ws.ws.close();
		} catch (e) {}
	}
	console.log('PROBE ' + JSON.stringify(raw));
	console.log(raw.pingMs > 0 && raw.echoMs > 0 ? 'PROBE: §108 適用済み（WS は別枠・keepalive・CLOSE 応答あり）' : 'PROBE: §108 の修正が効いていない（旧コードで起動している／別プロセス・プロキシ経由の可能性）');
	const bad = Object.entries(checks).filter(e => !e[1]);
	process.exit(bad.length ? 1 : 0);
}

function idleProbe(origin, maxSecs, pong, secure) {
	// 何も送らないまま（サーバーの PING には PONG を返す）何秒もつかを測る。
	// プロキシ/NAT/ルーターの idle timeout を確かえる手段。閉じ方が CLOSE フレームなら
	// アプリ（サーバー）側、裸の TCP クローズなら途中の装置側の仕業と区別できる。
	const u = new URL(/:\/\//.test(origin) ? origin : 'http://' + origin),
		host = u.hostname,
		port = Number(u.port || (u.protocol === 'https:' || u.protocol === 'wss:' ? 443 : 80));
	return new Promise(res => {
		const key = randomBytes(16).toString('base64'),
			t0 = Date.now();
		let buf = Buffer.alloc(0),
			up = false,
			pings = 0,
			pongs = 0,
			closedBy = null;
		const s = rawConn(host, port, secure),
			hello = () => {
				s.write(`GET /ws/chat/IDLEPROBE HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\n` +
					`Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
			};
		s.on('connect', hello);
		s.on('data', d => {
			buf = Buffer.concat([buf, d]);
			if (!up) {
				const i = buf.indexOf('\r\n\r\n');
				if (i < 0) return;
				if (!buf.subarray(0, i).toString().includes('101')) return done('handshakeFailed');
				up = true;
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
				const pl = buf.subarray(hdr, hdr + len);
				buf = buf.subarray(hdr + len);
				if (op === 9) {
					pings++;
					if (pong) { // PONG を返す（ブラウザは自動でやる。返さない場合はサーバーの見切りを発動させる）
						const m = randomBytes(4),
							pm = Buffer.from(pl);
						for (let i = 0; i < pm.length; i++) pm[i] ^= m[i % 4];
						s.write(Buffer.concat([Buffer.from([0x8a, 0x80 | pm.length]), m, pm]));
						pongs++;
					}
				}
				if (op === 8) return done('closeFrame:' + (len >= 2 ? pl.readUInt16BE(0) : '?'));
			}
		});
		const done = how => {
			try {
				s.destroy();
			} catch (e) {}
			res({ host, port, survivedMs: Date.now() - t0, pings, pongs, closedBy: how });
		};
		s.on('close', () => done('tcpClose'));
		s.on('error', () => done('tcpError'));
		setTimeout(() => done('stillOpen'), maxSecs * 1000);
	});
}

async function idle(origin, secs) {
	const secure = isSecureOrigin(origin);
	if (secure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
	const a = await idleProbe(origin, secs, true, secure);
	console.log('IDLE(pong)   ' + JSON.stringify(a));
	const b = await idleProbe(origin, Math.min(secs, 75), false, secure);
	console.log('IDLE(noPong) ' + JSON.stringify(b));
	console.log(a.pings > 0
		? 'サーバーが PING を送っているので途中のプロキシ/NAT の idle タイマはリセットされ続ける（生存 ' + a.survivedMs + 'ms）'
		: 'サーバーの PING が見当たららない（TMWS_WS_PING_MS=0 か、§108 前のサーバーコードで起動している）');
	console.log(b.closedBy && b.closedBy.startsWith('closeFrame')
		? 'PONG を返さない接続はサーバー側（アプリ層）で見切られた: ' + b.closedBy
		: 'PONG なしの生存 ' + b.survivedMs + 'ms（途中の装置が裸 TCP を切った場合は tcpClose/tcpError になる）');
}

async function cap(origin, n = 10) {
	// 今そのサーバーで WebSocket 枠がどれくらい埋まっているかを間接的に測る（TMWS_MAX_WS 飽和の検証）。
	// 部屋を分けて n 本張り、3 秒後に何本生きていて、切られた本数とコードを出す。
	const u = new URL(/:\/\//.test(origin) ? origin : 'http://' + origin),
		secure = isSecureOrigin(u.protocol + '//'),
		host = u.hostname,
		port = Number(u.port || (secure ? 443 : 80));
	if (secure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
	const socks = [],
		dropped = [];
	for (let i = 0; i < n; i++) {
		const ws = new WebSocket(`${secure ? 'wss' : 'ws'}://${host}:${port}/ws/chat/CAPTEST${i}`),
			rec = { i, open: false };
		ws.addEventListener('open', () => {
			rec.open = true;
		});
		ws.addEventListener('close', ev => dropped.push({ i, code: ev.code }));
		ws.addEventListener('error', () => {});
		socks.push(ws);
		await sleep(120); // 同時に張ると accept 時点の sweep で混むので少しずらす
	}
	await sleep(3000);
	const alive = socks.filter(x => x.readyState === 1).length;
	socks.forEach(x => {
		try {
			x.close();
		} catch (e) {}
	});
	console.log('CAP ' + JSON.stringify({ target: host + ':' + port, n, alive, dropped: dropped.length, codes: dropped.map(x => x.code) }));
	console.log(dropped.length === 0
		? '追加した ' + n + ' 本は全部生存 → WS 枠に空きがある（TMWS_MAX_WS 飽和ではない）'
		: dropped.length + ' 本が切れた → 枠が埋まっている可能性（TMWS_MAX_WS / TMWS_MAX_CONN を上げるか、半開き接続が溜まっていないか確認）');
}

// モジュール下部で分岐する（この上の const は TDZ なので分岐より前に置いてはいけない）
if (arg === '--cap') await cap(process.argv[3] || 'http://127.0.0.1:8080', Number(process.argv[4] || 10));
else if (arg === '--idle') await idle(process.argv[3] || 'http://127.0.0.1:8080', Number(process.argv[4] || 40));
else if (arg === '--probe') await probe(process.argv[3] || 'http://127.0.0.1:8080');
else if (arg === '--serve') { // 子プロセス: 渡された port で起動（env で上限・keepalive を変える）
	const { TMiniWebServerES } = await import('../../TMiniWebServerES/TMiniWebServerES.js');
	await import('../../TMiniWebServerES/SampleServer.js'); // /ws/chat/<roomId> ルート登録
	const port = Number(process.argv[3]);
	new TMiniWebServerES(port, '127.0.0.1', ROOT).start();
	console.log('SERVE_READY ' + port);
	setInterval(() => {}, 1 << 30);
} else await main();
