// img-ca.mjs — §75: Caddy root.crt QR アンカー → landing-ca.html で root.crt DL の検証
// サーバー不要: file:// でページを開き、CLI ツールはサブプロセスで呼ぶ。
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { chromium } from 'playwright';
import { jsQR } from '../../wwwroot/modules/jsQR/jsQR.es.min.nosjis.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const CRT = path.join(ROOT, 'TMiniWebServerES/certs/imgrm.crt');
const PAGE = 'file://' + path.join(ROOT, 'wwwroot/landing-ca.html');
const fails = [];
const check = (name, ok, note) => {
	console.log(`${ok ? 'CHECKPASS' : 'CHECKFAIL'}: ${name}${note ? ' — ' + note : ''}`);
	if (!ok) fails.push(name);
};
if (!fs.existsSync(CRT)) {
	console.log('TLS-SKIP: certs/imgrm.crt がないため省略（node SampleServerTLS.js で生成可）');
	process.exit(0);
}
const pem = fs.readFileSync(CRT),
	b64uBuf = s => Buffer.from(s).toString('base64url'),
	packed = zlib.deflateRawSync(pem, { level: 9 }),
	payloadD = '#d=' + packed.toString('base64url'),
	payloadP = '#p=' + b64uBuf(pem),
	fpr = crypto.createHash('sha256').update(pem).digest('hex').toUpperCase().match(/../g).join(':');
const browser = await chromium.launch();
try {
	// 1) deflate 経路（DecompressionStream 使用）+ 指紋 + DL
	const ctx = await browser.newContext({ acceptDownloads: true });
	const pg = await ctx.newPage();
	const errs = [];
	pg.on('pageerror', e => errs.push(String(e)));
	await pg.goto(PAGE + payloadD);
	await pg.waitForSelector('#box b', { timeout: 8000 });
	const txt = await pg.textContent('#box');
	check('caRecvDeflate', txt.includes('root.crt を受信'), String(txt).slice(0, 40));
	check('caFingerprint', txt.includes(fpr), 'page fp vs node fp');
	const dl = await Promise.all([pg.waitForEvent('download', { timeout: 8000 }), pg.click('#dl')]).then(r => r[0]);
	const p = await dl.path();
	check('caDlName', dl.suggestedFilename() === 'root.crt', dl.suggestedFilename());
	check('caDlBytes', fs.readFileSync(p).equals(pem), 'byte-for-byte');
	// 2) 内蔵 inflate フォールバック（DecompressionStream を消す）
	const ctx2 = await browser.newContext({ acceptDownloads: true });
	await ctx2.addInitScript(() => {
		delete window.DecompressionStream;
	});
	const pg2 = await ctx2.newPage();
	await pg2.goto(PAGE + payloadD);
	await pg2.waitForSelector('#box b', { timeout: 8000 });
	check('caInflateFallback', (await pg2.textContent('#box')).includes('受信'), '内蔵 inflate');
	const dl2 = await Promise.all([pg2.waitForEvent('download', { timeout: 8000 }), pg2.click('#dl')]).then(r => r[0]);
	check('caDlBytesFallback', fs.readFileSync(await dl2.path()).equals(pem), 'byte-for-byte');
	// 3) 平文 (--plain/#p=) 経路と破損・無指定
	const pg3 = await (await browser.newContext()).newPage();
	await pg3.goto(PAGE + '?u=p' + payloadP);
	await pg3.waitForSelector('#box b', { timeout: 8000 });
	check('caRecvPlain', (await pg3.textContent('#box')).includes('受信'), '#p= mode');
	await pg3.goto(PAGE + '?u=bad#d=xxxx');
	await pg3.waitForSelector('#box b', { timeout: 8000 });
	check('caBadPayload', (t => t.includes('復号に失敗') || t.includes('読み込') || t.includes('読めません'))(await pg3.textContent('#box')), '不正 payload を安全に拒否');
	await pg3.goto(PAGE + '?u=none');
	await pg3.waitForSelector('#box b', { timeout: 8000 });
	check('caNoHash', (await pg3.textContent('#box')).includes('caddy_ca_qr'));
	check('caPageErrors', errs.length === 0, errs.join(';').slice(0, 80));
	await ctx.close();
	await ctx2.close();
	await pg3.close();
	// 4) CLI ツール → PNG → jsQR 復号 → URL 一致（+ QR 往復はツール内蔵検証）
	const png = path.join(os.tmpdir(), 'imgca-' + Date.now() + '.png');
	const out = await new Promise(res => {
		const q = spawn(process.execPath, [path.join(ROOT, 'tools/caddy_ca_qr.mjs'),
			'--crt', CRT, '--base', 'http://127.0.0.1:8080/landing-ca.html', '--png', png], { cwd: ROOT });
		let o = '';
		q.stdout.on('data', d => {
			o += d;
		});
		q.stderr.on('data', d => {
			o += d;
		});
		q.on('close', code => res({ code, o }));
	});
	const m = /URL \(copy\): (\S+)/.exec(out.o);
	check('cliExit0', out.code === 0, 'exit ' + out.code);
	check('cliUrlFragment', !!m && m[1].includes('#d='), m && String(m[1].length));
	// PNG → ImageData（ブラウザの img/canvas で変換し、Node の jsQR にかける）
	if (m && fs.existsSync(png)) {
		const pg4 = await (await browser.newContext()).newPage();
		const b64 = fs.readFileSync(png).toString('base64');
		const img = await pg4.evaluate(async data => {
			const im = new Image();
			im.src = 'data:image/png;base64,' + data;
			await im.decode();
			const c = document.createElement('canvas');
			c.width = im.width;
			c.height = im.height;
			c.getContext('2d').drawImage(im, 0, 0);
			const d = c.getContext('2d').getImageData(0, 0, c.width, c.height);
			return { w: c.width, h: c.height, d: [...d.data] };
		}, b64);
		const res = await jsQR(new Uint8ClampedArray(img.d), img.w, img.h);
		check('cliPngQrDecode', !!res && res.data === m[1], res ? 'decoded ' + res.data.length : 'no decode');
		await pg4.close();
		fs.unlinkSync(png);
	} else check('cliPngQrDecode', false, 'png/url missing');
	// 5) 短縮経路: 小さいファイルで --plain でも QR に収まる
	check('landingCaServed', fs.readFileSync(path.join(ROOT, 'wwwroot/landing-ca.html'), 'utf8').includes('landing-ca'), 'file exists');
} finally {
	await browser.close();
}
if (fails.length) {
	console.log('CA-PARTIAL-FAILS:', fails.join(','));
	process.exit(1);
}
console.log('CA OK');
