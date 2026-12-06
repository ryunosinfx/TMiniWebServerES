// tools/caddy_ca_qr.mjs — Caddy root.crt を端末へ届ける QR 生成器（spec §75）
//
// 流れ:
//   root.crt(PEM) --deflateRaw--> base64url --> URL 文字列 "<base>#d=<payload>"
//   → このリポジトリの受け取りページ wwwroot/landing-ca.html が # を開いて root.crt として DL できる
//   → このスクリプトは同じ URL の QR をコマンドライン（半角ブロック文字）に描画する
//
// 使い方:
//   node tools/caddy_ca_qr.mjs                       # 既定の Caddy root.crt + LAN IP 自動検出
//   node tools/caddy_ca_qr.mjs --crt <path> --base <url> [--level L|M|Q|H] [--plain] [--png out.png] [--quiet]
//
// 注意: 載せるのは公開証明書のみ（root.key / imgrm.key は絶対に入れない）。
// QR 内のフラグメントはサーバーへ送信されない（ブラウザ側だけで見える）。
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = 'wwwroot/landing-ca.html'; // 受け取りページ（静的配信なら /landing-ca.html）

const argv = process.argv.slice(2);
const opt = { level: 'L', quiet: false, plain: false };
for (let i = 0; i < argv.length; i++) {
	const a = argv[i];
	if (a === '--crt') opt.crt = argv[++i];
	else if (a === '--base') opt.base = argv[++i];
	else if (a === '--level') opt.level = argv[++i];
	else if (a === '--png') opt.png = argv[++i];
	else if (a === '--plain') opt.plain = true;
	else if (a === '--quiet') opt.quiet = true;
	else if (a === '--help' || a === '-h') {
		console.log('usage: node tools/caddy_ca_qr.mjs [--crt <path>] [--base <url>] [--level L|M|Q|H] [--plain] [--png <out.png>] [--quiet]');
		process.exit(0);
	} else {
		console.error('unknown arg:', a);
		process.exit(2);
	}
}
// 1) 証明書ファイル解決（Caddy 既定 → macOS Caddy → 本リポジトリ TLS 版の順で探す）
const cand = [
	opt.crt,
	path.join(os.homedir(), '.local/share/caddy/pki/authorities/local/root.crt'),
	path.join(os.homedir(), 'Library/Application Support/Caddy/pki/authorities/local/root.crt'),
	path.join(ROOT, 'TMiniWebServerES/certs/imgrm.crt'),
].filter(Boolean);
const crtPath = cand.find(p => fs.existsSync(p));
if (!crtPath) {
	console.error('certificate not found. try: --crt ~/.local/share/caddy/pki/authorities/local/root.crt');
	process.exit(2);
}
const der0 = fs.readFileSync(crtPath);
if (!der0.toString('latin1').includes('-----BEGIN CERTIFICATE-----')) {
	console.error('not a PEM certificate:', crtPath);
	process.exit(2);
}
// 2) base URL 既定（LAN IPv4 自動 → http://<ip>:8080/landing-ca.html）
if (!opt.base) {
	const lan = /^(10|127|169\.254)\.|^192\.168\.|^172\.(1[6-9]|2[0-9]|3[01])\./;
	const ip = Object.values(os.networkInterfaces()).flat()
		.filter(a => a && a.family === 'IPv4' && !a.internal && lan.test(a.address))
		.map(a => a.address)[0];
	if (!ip) {
		console.error('LAN IPv4 not found — pass --base https://<user>.github.io/<repo>/' + PAGE);
		process.exit(2);
	}
	opt.base = `http://${ip}:8080/landing-ca.html`; // wwwroot 直下の静的配信前提
}
// 3) payload: deflate+base64url（既定）/ 生 PEM の base64url（--plain）
const mode = opt.plain ? 'p' : 'd';
const packed = opt.plain ? der0 : zlib.deflateRawSync(der0, { level: 9 });
const b64u = packed.toString('base64url');
const url = `${opt.base}#${mode}=${b64u}`;
if (b64u.length > 2600) {
	console.error('payload too long for one QR (' + b64u.length + ' chars). Use a smaller cert or --base short url.');
	process.exit(2);
}
// 4) QR 符号化: 実装はアプリと同じ qrcode.es.min.js（data: URL で model を追加 export）
const modSrc = fs.readFileSync(path.join(ROOT, 'wwwroot/modules/qrcode.es.min.js'), 'utf8');
const mod = await import('data:text/javascript;base64,' + Buffer.from(
	modSrc + '\nexport { QRCodeModel, QRErrorCorrectLevel, QRCodeLimitLength };\n').toString('base64'));
const ECL = mod.QRErrorCorrectLevel[opt.level] ?? mod.QRErrorCorrectLevel.L,
	capIdx = { L: 0, M: 1, Q: 2, H: 3 }[opt.level] || 0;
let model = null;
for (let tN = 1; tN <= 40; tN++) {
	if (mod.QRCodeLimitLength[tN - 1][capIdx] < url.length) continue;
	model = new mod.QRCodeModel(tN, ECL);
	model.addData(url);
	model.make();
	break;
}
if (!model) {
	console.error('no QR version fits this URL (max 40). shorten --base or use --plain=false.');
	process.exit(2);
}
// 5) ラウンドトリップ自己検証（jsQR: 同じ画像化 → 復号 → 一致確認）
const { jsQR } = await import(new URL('../wwwroot/modules/jsQR/jsQR.es.min.nosjis.js', import.meta.url).href);
const n = model.getModuleCount();
const rasterize = (S, MG) => {
	const W = (n + MG * 2) * S,
		data = new Uint8ClampedArray(W * W * 4).fill(255);
	for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (model.isDark(r, c))
		for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
			const px = (((MG + r) * S + y) * W + (MG + c) * S + x) * 4;
			data[px] = data[px + 1] = data[px + 2] = 0;
		}
	return { data, W };
};
{
	const { data, W } = rasterize(4, 8),
		res = await jsQR(data, W, W);
	if (!res || res.data !== url) {
		console.error('FATAL: QR round-trip verification failed', res ? `(decoded ${res.data.length} chars)` : '(not decoded)');
		process.exit(1);
	}
}
// 6) 端末 QR 描画（▄▀█ 半ブロック・2 モジュール/行）
const drawTerm = () => {
	const MG = 4,
		lines = [];
	const ch = (t, b) => (!t && !b ? ' ' : t && !b ? '▀' : !t && b ? '▄' : '█');
	for (let r = -MG; r < n + MG; r += 2) {
		let row = '';
		for (let c = -MG; c < n + MG; c++) {
			const t = r >= 0 && r < n && c >= 0 && c < n && model.isDark(r, c),
				b = r + 1 >= 0 && r + 1 < n && c >= 0 && c < n && model.isDark(r + 1, c);
			row += ch(t, b);
		}
		// テーマに依らず黒地黒模様に固定（bg=白・fg=黒）
		lines.push('\x1b[47;30m' + row + '\x1b[0m');
	}
	return lines;
};
// 7) 任意: PNG 出力（グレースケール 8bit・自前チャンク）
if (opt.png) {
	const S = 8,
		MG = 4,
		W = (n + MG * 2) * S,
		raw = Buffer.alloc((W + 1) * W); // フィルタ 0 行
	for (let r = 0; r < W; r++) {
		const mr = Math.floor(r / S) - MG;
		raw[r * (W + 1)] = 0;
		for (let c = 0; c < W; c++) {
			const mc = Math.floor(c / S) - MG,
				dark = mr >= 0 && mr < n && mc >= 0 && mc < n && model.isDark(mr, mc);
			raw[r * (W + 1) + 1 + c] = dark ? 0 : 255;
		}
	}
	const crcT = [];
	for (let i = 0; i < 256; i++) {
		let c = i;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		crcT[i] = c;
	}
	const crc32 = b => {
		let c = 0xffffffff;
		for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	},
		chunk = (type, body) => {
			const len = Buffer.alloc(4),
				t = Buffer.from(type, 'ascii'),
				crc = Buffer.alloc(4);
			len.writeUInt32BE(body.length);
			crc.writeUInt32BE(crc32(Buffer.concat([t, body])));
			return Buffer.concat([len, t, body, crc]);
		},
		ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(W, 0);
	ihdr.writeUInt32BE(W, 4);
	ihdr[8] = 8;
	ihdr[9] = 0; // グレースケール
	fs.writeFileSync(opt.png, Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr),
		chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
		chunk('IEND', Buffer.alloc(0)),
	]));
}
// 8) 概要出力
let x5 = null;
try {
	x5 = new crypto.X509Certificate(der0);
} catch { /* 非 X.509 でも DL は通す */ }
if (!opt.quiet) {
	console.log('cert     :', crtPath, `(${der0.length} B PEM → ${mode === 'd' ? 'deflate ' + packed.length + ' B' : 'raw'} → b64url ${b64u.length})`);
	if (x5) console.log('subject  :', x5.subject.replace(/\n/g, ' '), '\nvalidity :', x5.validFrom, '→', x5.validTo);
	console.log('PEM SHA-256 (ページ指紋と一致):', crypto.createHash('sha256').update(der0).digest('hex').toUpperCase().match(/../g).join(':'));
	console.log('QR       :', 'version', Math.round((n - 17) / 4), `(${n}×${n})`, 'level', opt.level, url.length + ' chars');
	if (opt.png) console.log('png      :', path.resolve(opt.png));
	console.log('\n─── scan me ───');
	console.log(drawTerm().join('\n'));
	if ((process.stdout.columns || 80) < n + 8) console.log('(this terminal is narrower than the QR — open the URL below, or use --png)');
}
console.log('\nURL (copy):', url);
