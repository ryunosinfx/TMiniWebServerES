// img-ca.mjs — §75/§76: root.crt QR フラグメント配布（caddy_ca_qr.mjs + landing-ca.html）の e2e
// 静的サーバー（既定 8080）が使えなければ自前で起動。暗号化(e)/名前(n)/同一挙動 QR 画像を検証。
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { chromium } from 'playwright';
import { jsQR } from '../../wwwroot/modules/jsQR/jsQR.es.min.nosjis.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const CRT = path.join(ROOT, 'TMiniWebServerES/certs/imgrm.crt');
const BASE = 'http://127.0.0.1:8080/landing-ca.html';
const fails = [];
const check = (name, ok, note) => {
	console.log(`${ok ? 'CHECKPASS' : 'CHECKFAIL'}: ${name}${note ? ' — ' + note : ''}`);
	if (!ok) fails.push(name);
};
const running = await new Promise(res => {
	http.get(BASE, r => {
		r.resume();
		res(true);
	}).on('error', () => res(false));
});
let srv = null;
if (!running) {
	srv = spawn(process.execPath, ['TMiniWebServerES/SampleServer.js', 'start'], { cwd: ROOT, stdio: 'ignore' });
	await new Promise(r => setTimeout(r, 1500));
}
if (!fs.existsSync(CRT)) {
	console.log('TLS-SKIP: certs/imgrm.crt がないため省略（node SampleServerTLS.js で生成可）');
	if (srv) srv.kill();
	process.exit(0);
}
const pem = fs.readFileSync(CRT),
	packed = zlib.deflateRawSync(pem, { level: 9 }),
	nameB = s => Buffer.from(s, 'utf8').toString('base64url'),
	payloadD = '#d=' + packed.toString('base64url') + '&n=' + nameB('myca.crt'),
	payloadP = '#p=' + Buffer.from(pem).toString('base64url') + '&n=' + nameB('plain.crt'),
	fpr = crypto.createHash('sha256').update(pem).digest('hex').toUpperCase().match(/../g).join(':');
const cli = args => new Promise(res => {
	const q = spawn(process.execPath, [path.join(ROOT, 'tools/caddy_ca_qr.mjs'), '--crt', CRT, '--base', BASE, ...args], { cwd: ROOT });
	let o = '';
	q.stdout.on('data', d => {
		o += d;
	});
	q.stderr.on('data', d => {
		o += d;
	});
	q.on('close', code => res({ code, o }));
	q.stdin.end(); // 非 TTY: 対話プロンプトは自動スキップされること
});
// data: URL 画像をブラウザで ImageData 化 → Node jsQR で復号
const decodeImg = async (browser, src) => {
	const pg = await (await browser.newContext()).newPage();
	const img = await pg.evaluate(async data => {
		const im = new Image();
		im.src = data;
		await im.decode();
		const c = document.createElement('canvas');
		c.width = im.width;
		c.height = im.height;
		const x = c.getContext('2d');
		x.drawImage(im, 0, 0);
		const d = x.getImageData(0, 0, c.width, c.height);
		return { w: c.width, h: c.height, d: [...d.data] };
	}, src);
	await pg.close();
	return await jsQR(new Uint8ClampedArray(img.d), img.w, img.h);
};
const browser = await chromium.launch();
try {
	// 1) deflate + 名前パラメータ + 同一挙動 QR 画像
	const ctx = await browser.newContext({ acceptDownloads: true });
	const pg = await ctx.newPage();
	const errs = [];
	pg.on('pageerror', e => errs.push(String(e)));
	await pg.goto(BASE + payloadD);
	await pg.waitForSelector('#box b', { timeout: 8000 });
	const txt = await pg.textContent('#box');
	check('caRecvDeflate', txt.includes('myca.crt を受信'), String(txt).slice(0, 30));
	check('caFingerprint', txt.includes(fpr), 'page fp vs node fp');
	const dl = await Promise.all([pg.waitForEvent('download', { timeout: 8000 }), pg.click('#dl')]).then(r => r[0]);
	check('caDlName', dl.suggestedFilename() === 'myca.crt', dl.suggestedFilename());
	check('caDlBytes', fs.readFileSync(await dl.path()).equals(pem), 'byte-for-byte');
	// 表示 QR = 現在 URL そのもの（＝同じ挙動）
	await pg.waitForSelector('#qrhost img', { timeout: 8000 });
	const href = pg.url(),
		src = await pg.getAttribute('#qrhost img', 'src');
	check('caQrIsPng', src.startsWith('data:image/png'), src.slice(0, 22));
	const dec = await decodeImg(browser, src);
	check('caQrSameUrl', !!dec && dec.data === href, dec ? dec.data.length + ' chars' : 'no decode');
	// 2) 内蔵 inflate フォールバック（e でなく d）
	const ctx2 = await browser.newContext({ acceptDownloads: true });
	await ctx2.addInitScript(() => {
		delete window.DecompressionStream;
	});
	const pg2 = await ctx2.newPage();
	await pg2.goto(BASE + payloadD);
	await pg2.waitForSelector('#box b', { timeout: 8000 });
	check('caInflateFallback', (await pg2.textContent('#box')).includes('受信'), '内蔵 inflate');
	const dl2 = await Promise.all([pg2.waitForEvent('download', { timeout: 8000 }), pg2.click('#dl')]).then(r => r[0]);
	check('caDlBytesFallback', fs.readFileSync(await dl2.path()).equals(pem), 'byte-for-byte');
	// 3) 平文 (--plain/#p=) と破損・無指定・エラー
	const pg3 = await (await browser.newContext()).newPage();
	await pg3.goto(BASE + '?u=p' + payloadP);
	await pg3.waitForSelector('#box b', { timeout: 8000 });
	check('caRecvPlain', (await pg3.textContent('#box')).includes('plain.crt'), '#p= mode');
	await pg3.goto(BASE + '?u=bad#d=xxxx');
	await pg3.waitForSelector('#box b', { timeout: 8000 });
	check('caBadPayload', (t => t.includes('復号に失敗') || t.includes('読めません'))(await pg3.textContent('#box')), '不正 payload を安全に拒否');
	await pg3.goto(BASE + '?u=none');
	await pg3.waitForSelector('#box b', { timeout: 8000 });
	check('caNoHash', (await pg3.textContent('#box')).includes('caddy_ca_qr'));
	check('caPageErrors', errs.length === 0, errs.join(';').slice(0, 80));
	await ctx.close();
	await ctx2.close();
	await pg3.close();
	// 4) CLI: passphrase 対話なし（非 TTY 既定）→ d / --pass → e / --name 反映
	const plain = await cli(['--quiet']);
	const mP = /URL \(copy\): (\S+)/.exec(plain.o);
	check('cliNoPromptDefault', plain.code === 0 && !!mP && mP[1].includes('#d=') && mP[1].includes('&n='), 'exit ' + plain.code);
	const enc = await cli(['--pass', 'pw123', '--name', 'enc.crt', '--quiet']);
	const mE = /URL \(copy\): (\S+)/.exec(enc.o);
	check('cliEncMode', enc.code === 0 && !!mE && mE[1].includes('#e=') && mE[1].includes('&n='), 'exit ' + enc.code);
	// 5) e 経路: passphrase 誤 → 拒否、正 → 受信・DL・QR 画像
	if (mE) {
		const pg4 = await (await browser.newContext({ acceptDownloads: true })).newPage();
		await pg4.goto(mE[1]);
		await pg4.waitForSelector('#pw', { timeout: 8000 });
		await pg4.fill('#pw', 'wrong');
		await pg4.click('#go');
		await pg4.waitForFunction(() => document.getElementById('perr').textContent.includes('passphrase'), null, { timeout: 8000 });
		check('caEncWrongPass', true, '誤 passphrase 拒否');
		await pg4.fill('#pw', 'pw123');
		await pg4.click('#go');
		await pg4.waitForSelector('#box b.ok', { timeout: 10000 });
		check('caEncRecv', (await pg4.textContent('#box')).includes('enc.crt を受信'));
		const dl4 = await Promise.all([pg4.waitForEvent('download', { timeout: 8000 }), pg4.click('#dl')]).then(r => r[0]);
		check('caEncDl', fs.readFileSync(await dl4.path()).equals(pem) && dl4.suggestedFilename() === 'enc.crt', dl4.suggestedFilename());
		await pg4.waitForSelector('#qrhost img', { timeout: 8000 });
		const dec4 = await decodeImg(browser, await pg4.getAttribute('#qrhost img', 'src'));
		check('caEncQrSameUrl', !!dec4 && dec4.data === pg4.url(), 'e モードでも同一 URL QR');
		await pg4.close();
	}
	// 6) CLI PNG（旧来フロー）も復号可能
	const png = path.join(os.tmpdir(), 'imgca-' + Date.now() + '.png');
	const withPng = await cli(['--png', png, '--quiet']);
	const mU = /URL \(copy\): (\S+)/.exec(withPng.o);
	if (mU && fs.existsSync(png)) {
		const dec5 = await decodeImg(browser, 'data:image/png;base64,' + fs.readFileSync(png).toString('base64'));
		check('cliPngQrDecode', !!dec5 && dec5.data === mU[1], dec5 ? 'decoded ' + dec5.data.length : 'no decode');
		fs.unlinkSync(png);
	} else check('cliPngQrDecode', false, 'png/url missing');
} finally {
	await browser.close();
	if (srv) srv.kill();
}
if (fails.length) {
	console.log('CA-PARTIAL-FAILS:', fails.join(','));
	process.exit(1);
}
console.log('CA OK');
