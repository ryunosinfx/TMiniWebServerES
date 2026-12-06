// ImageRoom TLS e2e（spec §71）: SampleServerTLS.js（オレオレ https/wss）を自前起動し、
// 静的 https 配信・wss での部屋作成/参加（投票認証）・LAN ゲート（wsNotLan）を検証する。
// 平文 8080 の既存スイートと独立。証書エラーは chromium の ignoreHTTPSErrors で信頼設定相当。
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TLS_PORT = 18443;
const TBASE = `https://127.0.0.1:${TLS_PORT}`;
const ROOM = 'IRTLS' + Date.now().toString(36).toUpperCase().slice(-5);
const PW = 'TEST-PW-123';
mkdirSync(path.join(ROOT, 'browserTest/out'), { recursive: true });

const checks = [];
const fails = [];
const ck = (n, v, d) => {
	checks.push(n);
	if (!v) fails.push(n + (d ? ' :: ' + d : ''));
	console.log(`${v ? 'ok ' : 'FAIL'} ${n}${v ? '' : ' ' + (d || '')}`);
};
const httpsGet = url => new Promise(res => {
	const rq = https.get(url, { rejectUnauthorized: false }, r => {
		r.resume();
		res(r.statusCode);
	});
	rq.on('error', () => res(0));
	rq.setTimeout(4000, () => {
		rq.destroy();
		res(0);
	});
});

// ---- TLS サーバー自前起動（certs/ は自動生成・再利用）----
const srv = spawn('node', ['SampleServerTLS.js', String(TLS_PORT)], {
	cwd: path.join(ROOT, 'TMiniWebServerES'),
	stdio: ['ignore', 'pipe', 'pipe'],
});
let srvLog = '';
srv.stdout.on('data', d => {
	srvLog += d;
});
srv.stderr.on('data', d => {
	srvLog += d;
});
const cleanup = () => {
	try {
		srv.kill('SIGKILL');
	} catch (e) {}
};
process.on('exit', cleanup);

let up = 0;
for (let i = 0; i < 30 && !up; i++) {
	await new Promise(r => setTimeout(r, 500));
	up = await httpsGet(`${TBASE}/img_room.html`);
}
ck('tlsStatic200', up === 200, `code=${up} log=${srvLog.slice(0, 200)}`);
if (!up) {
	console.log('TLS-SKIP: サーバー起動失敗（port 競合か openssl 不在）');
	console.log(srvLog.slice(0, 800));
	cleanup();
	process.exit(fails.length ? 1 : 0);
}

const browser = await chromium.launch();
const errors = [];
try {
	// ---- wss での部屋作成→2 端末参加（オレオレ https/wss e2e）----
	const ctxA = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'en-US', viewport: { width: 900, height: 1200 } });
	const pa = await ctxA.newPage();
	pa.on('pageerror', e => errors.push(String(e)));
	await pa.goto(`${TBASE}/img_room.html`, { waitUntil: 'load' });
	await pa.waitForSelector('button:has-text("Create room")', { timeout: 15000 });
	ck('tlsSecureCtx', await pa.evaluate(() => window.isSecureContext === true)); // https で crypto.subtle 有効化（§71 の利点）
	ck('tlsSubtle', await pa.evaluate(() => !!window.crypto?.subtle));
	await pa.click('button:has-text("Create room")');
	await pa.fill('input[name="ir-cn"]', ROOM);
	await pa.fill('input[name="ir-cuid"]', 'TLS-A');
	await pa.fill('input[name="ir-cpw"]', PW);
	await pa.click('.ir-frm button:has-text("Create room")');
	await pa.waitForSelector('input[type=file]', { timeout: 25000 });
	let okA = false;
	for (let i = 0; i < 50 && !okA; i++) {
		okA = await pa.evaluate(() => window.__IRAPP.activeCtx()?.session?.state?.authed === true);
		if (!okA) await new Promise(r => setTimeout(r, 400));
	}
	ck('tlsAuthedA', okA, srvLog.slice(-300));
	const ctxB = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'en-US', viewport: { width: 900, height: 1200 } });
	const pb = await ctxB.newPage();
	pb.on('pageerror', e => errors.push(String(e)));
	await pb.goto(`${TBASE}/img_room.html`, { waitUntil: 'load' });
	await pb.click('button:has-text("Join")');
	await pb.fill('input[name="ir-nm"]', ROOM);
	await pb.fill('input[name="ir-uid"]', 'TLS-B');
	await pb.fill('input[name="ir-pw"]', PW);
	await pb.click('.ir-frm button:has-text("Log in")');
	let okB = false;
	for (let i = 0; i < 50 && !okB; i++) {
		await new Promise(r => setTimeout(r, 400));
		okB = await pb.evaluate(() => window.__IRAPP.activeCtx()?.session?.state?.authed === true);
	}
	ck('tlsAuthedB', okB);
	ck('tlsPeers', await pa.evaluate(() => window.__IRAPP.activeCtx()?.session?.state?.participants?.some(p => p.uid === 'TLS-B') === true));
	// ---- LAN ゲート: LAN 外 WSBASE は拒否（設定画面）----
	await pb.click('button:has-text("View settings")').catch(() => {});
	await pb.waitForSelector('input[name="ir-wsb2"]', { timeout: 8000 });
	await pb.fill('input[name="ir-wsb2"]', 'wss://example.com:443');
	await pb.click('.ir-mdl button:has-text("Apply")');
	ck('wsNotLan', !!(await pb.waitForFunction(() => [...document.querySelectorAll('.ir-toast')].some(e => (e.textContent || '').includes('LAN')), null, { timeout: 8000, polling: 300 }).catch(() => null)));
	ck('wsNotLanUnchanged', await pb.evaluate(() => !window.__IRAPP.cfg.WSBASE));
	// LAN アドレス（127.0.0.1）は受理される
	await pb.fill('input[name="ir-wsb2"]', `ws://127.0.0.1:8080`);
	await pb.click('.ir-mdl button:has-text("Apply")');
	ck('wsLanAccept', await pb.evaluate(() => window.__IRAPP.cfg.WSBASE === 'ws://127.0.0.1:8080'));
	await pb.click('.ir-mdl button:has-text("Site default")'); // 既定（自ページ=wss://…:18443）へ復元
	ck('wsCfgBack', await pb.evaluate(() => window.__IRAPP.cfg.WSBASE === ''));
	ck('tlsPageErrors', errors.length === 0, errors.slice(0, 3).join(' | '));
} finally {
	await browser.close();
	cleanup();
}
console.log(`CHECKS: ${checks.length} / FAILS: ${fails.length ? fails.join(', ') : 'none'}`);
if (fails.length) process.exit(1);
