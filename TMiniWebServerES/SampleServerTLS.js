// ImageRoom TLS 版（spec §71）: SampleServer.js（平文 http/ws）は無変更のまま、
// net→tls の差し替えで同じ中継（静的配信 + /ws/chat/<roomId>）を https/wss で提供する。
// セルフサインド（オレオレ）証明書は起動時に自動生成（SAN に LAN IPv4 を全て含むため
// 端末側は一度信頼設定すれば https と wss が同じ信任で動く）。
// 使い方: (cd TMiniWebServerES && node SampleServerTLS.js [port=8443] [--regen])
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import tls from 'tls';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CDIR = path.join(HERE, 'certs');
const KEY = path.join(CDIR, 'imgrm.key');
const CRT = path.join(CDIR, 'imgrm.crt');
const LAN4 = h => /^(10|127|169\.254)\.|^192\.168\.|^172\.(1[6-9]|2[0-9]|3[01])\./.test(h);
// SAN: loopback + 実在 LAN IPv4（端末が叩くアドレスそのものを通す）+ ホスト名
const sanIPs = () => {
	const out = ['127.0.0.1'];
	for (const list of Object.values(os.networkInterfaces())) for (const a of list || [])
		if (a.family === 'IPv4' && LAN4(a.address) && !out.includes(a.address)) out.push(a.address);
	return out;
};
function ensureCert(regen) {
	fs.mkdirSync(CDIR, { recursive: true });
	const ips = sanIPs();
	if (!regen && fs.existsSync(KEY) && fs.existsSync(CRT)) try {
		const c = new crypto.X509Certificate(fs.readFileSync(CRT)),
			san = c.subjectAltName || '',
			fresh = ips.every(h => san.includes(`IP Address:${h}`)),
			left = (new Date(c.validTo) - Date.now()) / 86400000;
		if (fresh && left > 30) return; // LAN 地址不変かつ有効期間 30 日超は再利用
	} catch (e) {} // 読めなければ再生成
	// 825 日: iOS 系の自己署名最大有効期間に合わせた（それ超は信頼できない）
	const host = os.hostname(),
		san = [...ips.map(h => 'IP:' + h), 'DNS:localhost', 'DNS:' + host, 'DNS:' + host + '.local'].join(',');
	console.log('[TLS] セルフサインド証明書生成（SAN: ' + san + '）');
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '825',
		'-nodes', '-keyout', KEY, '-out', CRT, '-subj', '/CN=ImageRoom-LAN',
		'-addext', 'subjectAltName=' + san], { stdio: 'inherit' });
	try {
		fs.chmodSync(KEY, 0o600);
	} catch (e) {}
}
const raw = process.argv.slice(2);
const port = +(raw.find(a => /^\d{2,5}$/.test(a)) || 8443);
ensureCert(raw.includes('--regen'));
const opts = { key: fs.readFileSync(KEY), cert: fs.readFileSync(CRT) };
net.createServer = handler => tls.createServer(opts, handler); // TMiniWebServerES.js は無変更
// SampleServer.js の argv[2]==='start' 自動起動（平文 8080）を殺し、グローバル配線のみ取る
process.argv = [process.argv[0], process.argv[1], 'tls'];
await import('./SampleServer.js');
const { TMiniWebServerES } = await import('./TMiniWebServerES.js');
new TMiniWebServerES(port, '0.0.0.0', '../wwwroot').start();
console.log(`[TLS] https:${port} / wss:${port}/ws/chat/<roomId>（オレオレ証明書: まずブラウザで https://<LAN-IP>:${port}/ を開いて信頼設定）`);
