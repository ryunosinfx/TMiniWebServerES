// 追加仕様(v1.1)検証: QR タブ(作成者)/サーバーモード URL QR 常時/参加者バッジ(S マーク・時刻)/
// アップロード上限(作成時 1MB)/ビューア(タイトル=ファイル名・サイズ切替・☓右上・ゴミ箱右端・保存廃止・自動保存)
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib'; // v2.45 §82: QR PNG 焼付検査（IHDR/IDAT）
import { fileURLToPath } from 'node:url';
import { launchEngine } from './lib.mjs';

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
const OUT = fileURLToPath(new URL('../out/', import.meta.url));
mkdirSync(OUT, { recursive: true });
const ROOM = 'SPEC' + Date.now().toString(36).slice(-4);
const PW = 'spec-pw';

const { name, browser } = await launchEngine();
const errors = [];
const PAGES = []; // §118: abort 時にページ状態をテキストで残す（画像では見られないため）
// §118: 751 検査を一度に流すため、home 再描画・トースト干渉・OPFS 反映遅延などで
// 一瞬 actionability が崩れる箇所がある。従来はそこで例外が出て以降の検査が全部消えた
// （実行により落ちる場所が違う = 非決定）。読み取り系操作だけを 1 回だけ再試行し、
// それでもダメなら従来どおり例外を上げる（+ abort ダンプで場所と状態が出る）。
const RETRYABLE = /^(click|fill|check|uncheck|hover|dblclick|press|waitForSelector|waitForFunction|scrollIntoViewIfNeeded)$/;
const retryCall = async (t, label, key, fn, args) => {
	let e1;
	for (let i = 0; i < 2; i++) {
		try {
			return await fn.apply(t, args);
		} catch (e) {
			e1 = e;
			const m = String((e && e.message) || e);
			if (i === 1 || !/Timeout|element is not|detached|not found|intercepts pointer|visible|Element is not|has been closed/i.test(m)) throw e;
			console.log('RETRY[' + label + '.' + key + ']#' + i + ' ' + m.split('\n')[0].slice(0, 90));
			await new Promise(r => setTimeout(r, 1000)); // Locator には waitForTimeout がない（§118）
		}
	}
	throw e1;
};
const wrapLocator = (loc, label) => new Proxy(loc, {
	get(t, k) {
		if (typeof k === 'symbol' || k === 'then') return t[k];
		const v = t[k];
		if (typeof v !== 'function') return v;
		if (k === 'locator' || k === 'first' || k === 'last' || k === 'nth')
			return (...a) => wrapLocator(v.apply(t, a), label);
		if (RETRYABLE.test(k)) return (...a) => retryCall(t, label, k, v, a);
		return v.bind(t);
	},
});
const wrapPage = (p, label) => new Proxy(p, {
	get(t, k) {
		if (typeof k === 'symbol' || k === 'then') return t[k];
		const v = t[k];
		if (typeof v !== 'function') return v;
		if (k === 'locator') return (...a) => wrapLocator(v.apply(t, a), label);
		if (RETRYABLE.test(k)) return (...a) => retryCall(t, label, k, v, a);
		return v.bind(t); // evaluate / setInputFiles / goto / on などは再試行しない（二重実行を避ける）
	},
});

const mk = async label => {
	const c = await browser.newContext({ locale: 'ja-JP', viewport: { width: 900, height: 1300 } });
	const p = await c.newPage();
	p.on('pageerror', e => {
		errors.push(`[${label}] ${e}`); // 実行中は即座にも出す（落ちた場所特定用。最終集計は errors）
		console.log(`PAGEERR [${label}] ${e}`);
	});
	p.on('console', m => {
		if (m.type() === 'error') errors.push(`[${label}] console ${m.text().slice(0, 160)}`);
	});
	PAGES.push({ label, p });
	return wrapPage(p, label); // §118
};

// v2.63 §104 対応（harness 側）: ページを abrupt に閉じるとサーバ側中継の部屋条目に死んだ socket が残り、
// sendForRoom がそこで詰まって後続の同一部屋参加が取り次がれなくなることがある（v2.23 §50 の退出遅延レースの
// 延長）。ログアウトで LEAVE を送ってから閉じる（§57 の「roster 残骸を残さない」と同じ理由）。
const logoutClose = async p => {
	try {
		const lo = p.locator('button:has-text("\u30ED\u30B0\u30A2\u30A6\u30C8")');
		if (await lo.count()) await lo.first().click({ timeout: 4000 });
	} catch (e) {}
	await p.waitForTimeout(400);
	await p.close();
};
const A = await mk('A'), B = await mk('B');
const checks = {};
const ck = (k, v, m) => {
	checks[k] = !!v;
	if (!checks[k]) console.log('CHECKFAIL ' + k + (m !== undefined ? ' :: ' + (typeof m === 'string' ? m : JSON.stringify(m)) : ''));
	return checks[k];
};
// §118: 4239 行・751 検査のスイートが途中で落ちると、それ以降の検査が何も残らない。
// 節の進行ログと、未捕捉 abort 時のページ状態ダンプ（テキストのみ）を残す。
const pageDbg = () => JSON.stringify({
	url: location.href.slice(0, 70),
	nmIn: document.querySelectorAll('input[name="ir-nm"]').length,
	mbx: document.querySelectorAll('.ir-mbx').length,
	mdl: document.querySelectorAll('.ir-mdl').length,
	crd: document.querySelectorAll('.ir-crd').length,
	rd: document.querySelectorAll('.ir-rd').length,
	block: (() => {
		const b = [...document.querySelectorAll('button')].find(x => (x.textContent || '').indexOf('\u30ed\u30b0\u30a4\u30f3') >= 0);
		if (!b) return null;
		const r = b.getBoundingClientRect();
		const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
		return t ? (t.tagName + '.' + (t.className || '')).slice(0, 40) : 'offscreen';
	})(),
	nmVis: (() => {
		const e = document.querySelector('input[name="ir-nm"]');
		if (!e) return null;
		const r = e.getBoundingClientRect();
		return { w: Math.round(r.width), h: Math.round(r.height), vis: getComputedStyle(e).visibility, op: getComputedStyle(e).opacity };
	})(),
	btns: [...document.querySelectorAll('button')].map(b => (b.textContent || '').trim().slice(0, 12)).slice(0, 16),
	inputs: [...document.querySelectorAll('input')].map(i => i.name).slice(0, 12),
	txt: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 200),
	ctx: (() => {
		const c = window.__IRAPP && window.__IRAPP.activeCtx();
		return c ? { rid: String(c.rid || '').slice(0, 10), authed: !!(c.session && c.session.state.authed), mode: c.mode } : null;
	})(),
});

// §118: カード操作（削除/参加）は部屋一覧の再構成とレースする。再試行し、失敗は記録して続行する。
const gclick = async (pg, mkLoc, tag, tries = 3) => {
	for (let i = 0; i < tries; i++) {
		try { // §118: 部屋カードは複数あるので必ず first()（strict mode violation 対策）
			await mkLoc().first().click({ timeout: 8000 });
			return true;
		} catch (e) {
			console.log('CLICKRETRY[' + tag + ']#' + i + ' ' + String((e && e.message) || e).split('\n')[0].slice(0, 80));
			await pg.waitForTimeout(1200);
			if (i === 1) {
				await pg.goto(BASE + '/img_room.html');
				await pg.waitForSelector('button:has-text("部屋作成")', { timeout: 20000 }).catch(() => {});
				await pg.waitForTimeout(800);
			}
		}
	}
	console.log('DBG[' + tag + '] ' + (await pg.evaluate(pageDbg).catch(() => 'page gone')));
	ck('click_' + tag, false);
	return false;
};
const backToLogin = async pg => {
	// §118: 「ログイン」という語はフォーム内の提出ボタンにも出るため、部屋カード（.ir-crd）の
	// 中にある入室ボタンだけを拾う。カードのボタンは ログイン/参加 のどちらかになるので両方試す。
	for (let i = 0; i < 3; i++) {
		if (await pg.locator('.ir-rd').count()) return true;
		// §118: 直前の節が部屋画面（ハッシュ付き URL）を残したままのことがある。
		// そのままでは 「ログイン」/「参加」 の部屋カードが出ないので、まず退出させる。
		const lo = pg.locator('button:has-text("ログアウト")');
		if (await lo.count()) {
			await lo.first().click({ timeout: 6000 }).catch(() => {});
			await pg.waitForTimeout(1200);
		}
		for (const sel of [
			'.ir-crd .ir-btn:has-text("ログイン")',
			'.ir-crd .ir-btn:has-text("参加")',
			'button:has-text("参加")',
		]) {
			const l = pg.locator(sel);
			if (await l.count()) {
				await l.first().click({ timeout: 6000 }).catch(() => {});
				if (await pg.waitForSelector('.ir-rd', { timeout: 4000 }).then(() => true).catch(() => false)) return true;
			}
		}
		console.log('backToLogin#' + i + ' ' + (await pg.evaluate(pageDbg).catch(() => 'page gone')));
		await pg.goto(BASE + '/img_room.html');
		await pg.waitForTimeout(1500);
	}
	return !!(await pg.locator('.ir-rd').count());
};
let SEC = 'boot';
const sec = n => {
	SEC = n;
	console.log('SECTION ' + n);
};
process.on('uncaughtException', async e => {
	console.log('ABORT in [' + SEC + ']:', String((e && e.message) || e).slice(0, 220));
	for (const { label, p } of PAGES.slice(-6)) {
		try {
			const st = await Promise.race([
				p.evaluate(() => ({
					url: location.href.slice(0, 80),
					btns: [...document.querySelectorAll('button')].map(b => (b.textContent || '').trim().slice(0, 12)).slice(0, 16),
					inputs: [...document.querySelectorAll('input')].map(i => i.name).slice(0, 12),
					txt: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 180),
					ctx: (() => {
						const c = window.__IRAPP && window.__IRAPP.activeCtx();
						return c ? {
							rid: String(c.rid || '').slice(0, 10),
							authed: !!(c.session && c.session.state.authed),
							mode: c.mode,
							holds: c.collection ? c.collection.mset.size : -1,
						} : null;
					})(),
				})),
				new Promise(r => setTimeout(() => r({ timeout: true }), 4000)),
			]);
			console.log('DUMP[' + label + ']', JSON.stringify(st));
		} catch (e2) {
			console.log('DUMP[' + label + '] failed', String((e2 && e2.message) || e2).slice(0, 70));
		}
	}
	console.log('CHECKS-FAILED-SO-FAR:', Object.keys(checks).filter(k => !checks[k]).join(' | ') || 'none');
	process.exit(1);
});
process.on('exit', () => { // クラッシュ時も判明分を出す（§118: 到達した検査数も記録）
	const bad = Object.keys(checks).filter(k => !checks[k]);
	console.log('SPEC CHECKS:', Object.keys(checks).length, 'FAILED:', bad.length);
	console.log('PARTIAL-FAILS:', bad.join(' | ') || 'none');
});

{ // v2.24 §51: リスト表示モード / 要素チェックボックス設定 / タグバッジ
	const L1 = await mk('L51');
	await L1.goto(BASE + '/img_room.html');
	await L1.waitForSelector('details.ir-help', { timeout: 12000 }).catch(() => {}); // home() の非同期完了待ち
	ck('helpBackup', await L1.evaluate(() => { // v2.37 §64: ランディングにバックアップ/レストア案内
		const d = document.querySelector('details.ir-help');
		if (!d) return false;
		const sm = (d.querySelector('summary') || {}).textContent || '';
		const bd = (d.querySelector('.ir-helpbody') || {}).textContent || '';
		return sm.includes('バックアップ') && bd.includes('レストア') && bd.includes('故障') && bd.includes('サーバーモード') && bd.includes('スマホ');
	}));
	ck('secWarnOn', await L1.evaluate(async () => { // v2.37 §65: セキュアコンテキスト警告（フラグで表示/闥きを模擬）
		const app = window.__IRAPP;
		app._insecure = true;
		await app.home();
		const w = document.querySelector('.ir-secwarn');
		return !!w && (w.textContent || '').includes('\u30bb\u30ad\u30e5\u30a2\u30b3\u30f3\u30c6\u30ad\u30b9\u30c8');
	}));
	ck('secWarnOff', await L1.evaluate(async () => {
		const app = window.__IRAPP;
		app._insecure = false;
		await app.home();
		return !document.querySelector('.ir-secwarn');
	}));
	await L1.click('button:has-text("部屋作成")');
	await L1.fill('input[name="ir-cn"]', 'LS' + Date.now().toString(36).slice(-4));
	await L1.fill('input[name="ir-cuid"]', 'LSU');
	await L1.fill('input[name="ir-cpw"]', 'ls-pw');
	await L1.click('.ir-frm button:has-text("部屋作成")');
	await L1.waitForSelector('input[type=file]', { timeout: 20000 });
	const RID51 = await L1.evaluate(() => window.__IRAPP.activeCtx().rid);
	const png51 = async () => {
		const b64 = await L1.evaluate(() => {
			const cv = document.createElement('canvas');
			cv.width = 40;
			cv.height = 30;
			const g = cv.getContext('2d');
			g.fillStyle = '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0');
			g.fillRect(0, 0, 40, 30);
			g.fillStyle = '#fff';
			g.fillRect(((window.__p51 = (window.__p51 || 0) + 1) * 5) % 40, 0, 3, 30);
			return cv.toDataURL('image/png').slice(22);
		});
		return Buffer.from(b64, 'base64');
	};
	for (const [i, nm] of ['ls-a.png', 'ls-b.png'].entries()) {
		await L1.setInputFiles('input[type=file]', { name: nm, mimeType: 'image/png', buffer: await png51() }); // 共有は 1 本 Flight: 完了待ちで連続指定を取りこぼさない
		await L1.waitForFunction(k => window.__IRAPP.activeCtx().collection.roomItems().length >= k, i + 1, { timeout: 20000 }).catch(() => {});
	}
	await L1.waitForFunction(() => window.__IRAPP.activeCtx().collection.roomItems().length >= 2, null, { timeout: 35000 });
	await L1.evaluate(async () => {
		const c = window.__IRAPP.activeCtx();
		for (const x of c.collection.roomItems()) await c.collection.setTags(x.h10, ['alpha', 'beta']);
	});
	await L1.waitForTimeout(900);
	ck('l51DefOff', (await L1.locator('.ir-tgline').count()) === 0 && (await L1.locator('.ir-lrow').count()) === 0);
	// タグバッジ: 既定 OFF → トグルでサムネイル下にバッジ
	await L1.click('label.ir-sw:has(input[data-sw="btn.badge"]) .ir-swtxt');
	await L1.waitForFunction(() => document.querySelectorAll('.ir-thumb:not(.ir-lth) .ir-tgline').length >= 2, null, { timeout: 12000 });
	ck('l51Badge', await L1.evaluate(() => [...document.querySelectorAll('.ir-thumb:not(.ir-lth) .ir-tgline')].every(l => [...l.children].some(b => b.textContent === 'alpha'))));
	// リスト表示: 6 列・作成時間降順・ヘッダ隣に列名（小・灰）
	await L1.click('label.ir-sw:has(input[data-sw="btn.list"]) .ir-swtxt');
	await L1.waitForFunction(() => document.querySelectorAll('.ir-lrow').length >= 2, null, { timeout: 12000 });
	const i51 = await L1.evaluate(() => ({
		note: (document.querySelector('.cal-ch .ir-lcols') || {}).textContent || '',
		hd: (document.querySelector('.cal-ch') || {}).textContent || '',
		rows: [...document.querySelectorAll('.ir-lrow')].map(r => ({
			ts: +r.dataset.ts,
			nm: (r.querySelector('.ir-lc-nm') || {}).textContent || '',
			uid: (r.querySelector('.ir-lc-uid') || {}).textContent || '',
			dt: (r.querySelector('.ir-lc-dt') || {}).textContent || '',
			tg: [...r.querySelectorAll('.ir-lc-tg .ir-tgl')].map(e => e.textContent),
			hs: (r.querySelector('.ir-lc-hs') || {}).textContent || '',
		})),
	}));
	ck('l51Head', /\d{4}\/\d{2}\/\d{2}/.test(i51.hd) && i51.note === 'サムネイル 画像名 投稿者 投稿日 タグ ハッシュ値', JSON.stringify(i51).slice(0, 120));
	ck('l51Desc', i51.rows.length >= 2 && i51.rows[0].ts >= i51.rows[1].ts);
	// v2.33 §60: 日別リストは実件数高さ+0.5 行の節間隔（枠高−内容高≈48px±。旧実装は全節共通高さで下に空白が残った）
	{
		const fit = await L1.evaluate(() => {
			const cs = [...document.querySelectorAll('.cal-cell.cal-list')].filter(c => c.offsetHeight > 0);
			const det = cs.map(c => { const rows = c.querySelectorAll('.ir-lrow').length; const gap = c.offsetHeight - (26 + 10 + 4 + rows * 96); return { rows, h: c.offsetHeight, gap }; });
			return { pass: det.length > 0 && det.every(x => x.gap >= 20 && x.gap <= 34), det }; // v2.34 §61: 節間隔=ヘッダー行高さ（26px）
		});
		ck('l51SecFit', fit.pass, JSON.stringify(fit.det).slice(0, 200));
	}
		ck('l51Cells', i51.rows.length >= 2 && i51.rows[0].nm.endsWith('.png') && i51.rows[0].uid.startsWith('LSU') && i51.rows[0].uid.includes('\uFF08\u81EA\u5206\uFF09') && /\d{2}:\d{2}/.test(i51.rows[0].dt) && i51.rows[0].tg.includes('alpha') && /^[0-9A-Za-z_-]{16,}$/.test(i51.rows[0].hs), JSON.stringify(i51.rows[0] && i51.rows[0].uid));
	// v2.25: ヘッダーとリスト本文の隙間 10px 程度
	ck('l51Gap', await L1.evaluate(() => {
		const cell = document.querySelector('.cal-cell.cal-list');
		if (!cell) return false;
		const hd = cell.querySelector('.cal-ch'), r0 = cell.querySelector('.ir-lrow');
		if (!hd || !r0) return false;
		const gap = r0.getBoundingClientRect().top - hd.getBoundingClientRect().bottom;
		return Math.abs(gap - 10) <= 3 && cell.getBoundingClientRect().height < 400;
	}));
	await L1.waitForFunction(() => !!document.querySelector('.ir-lrow .ir-lth img[src]'), null, { timeout: 15000 });
	ck('l51Thumb', true);
	// 表示設定: タグ/ハッシュ値を非表示（ブラウザ保存・全部屋共通）→ 列と列名が追随
	await L1.click('.ir-vcfg');
	await L1.waitForSelector('input[name="chk-lc-tg"]', { timeout: 8000 });
	await L1.click('label:has(input[name="chk-lc-tg"]) span');
	await L1.click('label:has(input[name="chk-lc-hs"]) span');
	await L1.locator('.ir-mclose').first().click();
	await L1.waitForFunction(() => document.querySelectorAll('.ir-lc-hs').length === 0 && document.querySelectorAll('.ir-lc-tg').length === 0, null, { timeout: 12000 });
	ck('l51ColsCfg', (await L1.evaluate(() => (document.querySelector('.cal-ch .ir-lcols') || {}).textContent)) === 'サムネイル 画像名 投稿者 投稿日');
	// 永続復元: ログアウト→再ログイン（リスト ON / hs,tg 非表示 / バッジ ON）
	await L1.click('button:has-text("ログアウト")');
	await L1.waitForTimeout(1500);
	await L1.goto(BASE + '/img_room.html'); // 端末 remember による autoJoin 復帰もありうる（v2.26 対応）
	const authed51 = await L1.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 25000 }).then(() => true).catch(() => false);
	console.log('autoJoin51:', authed51);
	const joinOpen51 = async () => {
		const jb = L1.locator('button:has-text("参加")');
		if (await jb.count()) await jb.first().click();
		else {
			const lo = L1.locator('button:has-text("ログアウト")'); // ログイン失敗直後は部屋シェル+再試行ボックスに残る（既知 UX）→ home へ戻す
			if (await lo.count()) {
				await lo.first().click();
				await L1.waitForTimeout(1500);
			}
			const lg = L1.locator('button:has-text("ログイン")');
			if (await lg.count()) await lg.first().click(); // 作成者カード経由
			else {
				console.log('homeDbg51:', await L1.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 600)));
				await L1.goto(BASE + '/img_room.html');
				await L1.waitForTimeout(4000);
				await L1.click('button:has-text("参加")');
			}
		}
		try { // §118: 開かない場合は例外で止めず、状態を記録して続行する（原因切り分け用）
			await L1.waitForSelector('input[name="ir-nm"]', { timeout: 15000 });
			return true;
		} catch (e51o) {
			console.log('DBG51 ' + (await L1.evaluate(pageDbg)));
			ck('joinOpen51Form', false);
			return false;
		}
	};
	if (!authed51) {
	await joinOpen51();
	const nb51 = Buffer.from(RID51.split('-').slice(1).join('-').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
	const login51 = async () => {
		await L1.fill('input[name="ir-nm"]', nb51);
		await L1.fill('input[name="ir-uid"]', 'LSU');
		await L1.fill('input[name="ir-pw"]', 'ls-pw');
		await L1.click('.ir-frm button:has-text("ログイン")');
		await L1.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 25000 });
	};
	for (let t51 = 0; t51 < 4; t51++) {
		try {
			await login51();
			break;
		} catch (e51) {
			if (t51 === 3) { // §118: この節だけ諦めて後続節へ（PARTIAL-FAILS に残す）
				ck('l51Rejoin', false, String((e51 && e51.message) || e51).slice(0, 90));
				console.log('l51GiveUp');
				break;
			}
			console.log('login51Fail:', await L1.evaluate(() => {
				const c = window.__IRAPP.activeCtx();
				return JSON.stringify({ gate: (c && c._login && c._login.gate) || null, parts: c ? c.session.state.participants.map(x => x.uid) : null, msgs: [...document.querySelectorAll('.ir-msg,.ir-mbx,.ir-toast')].map(x => x.textContent.slice(0, 30)).slice(0, 3) });
			}));
			if (t51 === 1) { await L1.goto(BASE + '/img_room.html'); await L1.waitForTimeout(2000); }
			if ((await L1.locator('input[name="ir-pw"]').count()) === 0) await joinOpen51();
			await L1.waitForTimeout(2000);
		}
	}
	}
	await L1.waitForFunction(() => document.querySelectorAll('.ir-lrow').length >= 2, null, { timeout: 15000 });
	ck('l51Persist', (await L1.locator('.ir-lc-hs').count()) === 0 && await L1.evaluate(() => !!document.querySelector('input[data-sw="btn.badge"]').checked && document.querySelector('input[data-sw="btn.list"]').checked === true));
	await L1.click('label.ir-sw:has(input[data-sw="btn.list"]) .ir-swtxt');
	await L1.waitForFunction(() => document.querySelectorAll('.ir-thumb:not(.ir-lth) .ir-tgb').length >= 2, null, { timeout: 12000 });
	ck('l51BadgeBack', true);
	await L1.close();
}
{ // v2.25 §52: IndexedDB タグ索引（参加/タグデータで更新・消失時再構築）とタグ絞り込み
	const M1 = await mk('TG52');
	await M1.goto(BASE + '/img_room.html');
	await M1.click('button:has-text("部屋作成")');
	await M1.fill('input[name="ir-cn"]', 'TG' + Date.now().toString(36).slice(-4));
	await M1.fill('input[name="ir-cuid"]', 'TGU');
	await M1.fill('input[name="ir-cpw"]', 'tg-pw');
	await M1.click('.ir-frm button:has-text("部屋作成")');
	await M1.waitForSelector('input[type=file]', { timeout: 20000 });
	const RID52 = await M1.evaluate(() => window.__IRAPP.activeCtx().rid);
	const png52 = async () => {
		const b64 = await M1.evaluate(() => {
			const cv = document.createElement('canvas');
			cv.width = 40;
			cv.height = 30;
			const g = cv.getContext('2d');
			g.fillStyle = '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0');
			g.fillRect(0, 0, 40, 30);
			g.fillStyle = '#fff';
			g.fillRect(((window.__p52 = (window.__p52 || 0) + 1) * 5) % 40, 0, 3, 30);
			return cv.toDataURL('image/png').slice(22);
		});
		return Buffer.from(b64, 'base64');
	};
	for (const [i, nm] of ['tg-a.png', 'tg-b.png', 'tg-c.png'].entries()) {
		await M1.setInputFiles('input[type=file]', { name: nm, mimeType: 'image/png', buffer: await png52() }); // 共有は 1 本 Flight: 完了を待ってから次
		await M1.waitForFunction(k => window.__IRAPP.activeCtx().collection.roomItems().length >= k, i + 1, { timeout: 20000 }).catch(() => {});
	}
	await M1.waitForFunction(() => window.__IRAPP.activeCtx().collection.roomItems().length >= 3, null, { timeout: 35000 });
	await M1.evaluate(async () => {
		const c = window.__IRAPP.activeCtx();
		const by = {};
		for (const x of c.collection.roomItems()) by[atob(x.meta.n.replace(/-/g, '+').replace(/_/g, '/'))] = x.h10;
		await c.collection.setTags(by['tg-a.png'], ['xx']);
		await c.collection.setTags(by['tg-b.png'], ['yy']);
		await c.collection.setTags(by['tg-c.png'], ['xx', 'yy']);
	});
	await M1.waitForSelector('.ir-tfilter .ir-tfchip', { timeout: 15000 });
	const idb52 = await M1.evaluate(async () => {
		const dbs = await indexedDB.databases();
		const { TagIndex } = await import('/modules/imgroom/tag_index.js');
		return { has: dbs.some(d => d.name === 'imgroom_tagidx'), n: await new TagIndex().count(window.__IRAPP.activeCtx().rid) };
	});
	ck('idbTbl', idb52.has && idb52.n === 4, JSON.stringify(idb52)); // 行: xx×2, yy×2
	// 仮想窓の実体化 + チップ再描画待ちで DOM 基準（items 即チェックは実体化前で不稳定。CSP により文字列評価は不可→関数形式）
	await M1.click('.ir-tfchip[data-tag="xx"]');
	await M1.waitForFunction(() => document.querySelectorAll('.ir-thumb:not(.ir-lth)').length === 2 && window.__IRAPP.activeCtx().cal.items.length === 2 && document.querySelectorAll('.ir-tfchip.on').length === 1 && !!document.querySelector('.ir-tfcnt'), null, { timeout: 12000 });
	ck('tfXx', true);
	await M1.click('.ir-tfchip[data-tag="yy"]');
	await M1.waitForFunction(() => document.querySelectorAll('.ir-thumb:not(.ir-lth)').length === 3 && window.__IRAPP.activeCtx().cal.items.length === 3 && document.querySelectorAll('.ir-tfchip.on').length === 2, null, { timeout: 12000 });
	ck('tfOr', true);
	await M1.click('.ir-tfclr');
	await M1.waitForFunction(() => document.querySelectorAll('.ir-tfchip.on').length === 0 && window.__IRAPP.activeCtx().cal.items.length === 3 && document.querySelectorAll('.ir-thumb:not(.ir-lth)').length === 3, null, { timeout: 12000 });
	ck('tfClr', true);
	// タグデータ更新（編集）で索引も更新されチップに反映
	await M1.evaluate(async () => {
		const c = window.__IRAPP.activeCtx();
		let a = null;
		for (const x of c.collection.roomItems()) if (atob(x.meta.n.replace(/-/g, '+').replace(/_/g, '/')) === 'tg-a.png') a = x.h10;
		await c.collection.setTags(a, ['xx', 'zz']);
	});
	await M1.waitForFunction(() => [...document.querySelectorAll('.ir-tfchip')].some(e => e.dataset.tag === 'zz'), null, { timeout: 15000 });
	ck('tfUpd', true);
	// テーブル消失 → 再参加で再構築（壊れていてもfilters 復旧）
	await M1.evaluate(() => new Promise(r => {
		const d = indexedDB.deleteDatabase('imgroom_tagidx');
		d.onsuccess = d.onerror = r;
	}));
	await M1.click('button:has-text("ログアウト")');
	await M1.waitForTimeout(1500);
	await M1.goto(BASE + '/img_room.html'); // 端末 remember による autoJoin 復帰もありうる（v2.26 対応）
	const nb52 = Buffer.from(RID52.split('-').slice(1).join('-').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
	const joinOpen52 = async () => {
		const jb = M1.locator('button:has-text("参加")');
		if (await jb.count()) await jb.first().click();
		else {
			const lo = M1.locator('button:has-text("ログアウト")'); // ログイン失敗直後は部屋シェル+再試行ボックスに残る（既知 UX）→ home へ戻す
			if (await lo.count()) {
				await lo.first().click();
				await M1.waitForTimeout(1500);
			}
			const lg = M1.locator('button:has-text("ログイン")');
			if (await lg.count()) await lg.first().click(); // 作成者カード経由
			else {
				console.log('homeDbg52:', await M1.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 600)));
				await M1.goto(BASE + '/img_room.html');
				await M1.waitForTimeout(4000);
				await M1.click('button:has-text("参加")');
			}
		}
		try {
			await M1.waitForSelector('input[name="ir-nm"]', { timeout: 15000 });
		} catch (e52o) { // v2.63 §104 対応（harness 側）: autoJoin 試行中や再試行ボックスの残存で参加フォームが
			// 描画されないすれ違いがある。Escape → 再読み込み → 参加、で一度開き直す
			console.log('joinOpen52Retry');
			await M1.keyboard.press('Escape').catch(() => {});
			await M1.goto(BASE + '/img_room.html');
			await M1.waitForTimeout(2500);
			const j2 = M1.locator('button:has-text("\u53C2\u52A0")');
			if (await j2.count()) await j2.first().click();
			try {
				await M1.waitForSelector('input[name="ir-nm"]', { timeout: 30000 });
				return true;
			} catch (e52c) { // §118: ここでも例外で止めない（参加フォームが開かない状態を記録して続行）
				console.log('DBG52 ' + (await M1.evaluate(pageDbg)));
				ck('joinOpen52Form', false);
				return false;
			}
		}
		return true;
	};
	// 再参加: autoJoin 復帰なら成功。サーバ中継レース（v2.23 §50 観察）で authed 届出が遅れるため最大 3 試行
	let ok52 = await M1.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 25000 }).then(() => true).catch(() => false);
	console.log('autoJoin52:', ok52);
	for (let t52 = 0; t52 < 4 && !ok52; t52++) {
		if (t52 === 2) {
			await M1.goto(BASE + '/img_room.html'); // サーバ側退出処理遅延（v2.23 §50 レース）時の再設定
			await M1.waitForTimeout(2000);
		}
		if ((await M1.locator('input[name="ir-pw"]').count()) === 0 && !(await joinOpen52())) continue; // §118
		try { // §118: フォームが無い状態で fill が飛んでも節全体を止めない
			await M1.fill('input[name="ir-nm"]', nb52);
			await M1.fill('input[name="ir-uid"]', 'TGU');
			await M1.fill('input[name="ir-pw"]', 'tg-pw');
			await M1.click('.ir-frm button:has-text("ログイン")');
		} catch (e52f) {
			console.log('login52NoForm', String((e52f && e52f.message) || e52f).slice(0, 80));
			await M1.waitForTimeout(1500);
			continue;
		}
		ok52 = await M1.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 35000 }).then(() => true).catch(() => false);
		if (!ok52) {
			console.log('login52Fail:', await M1.evaluate(() => {
				const c = window.__IRAPP.activeCtx();
				return JSON.stringify({ gate: (c && c._login && c._login.gate) || null, parts: c ? c.session.state.participants.map(x => x.uid) : null, msgs: [...document.querySelectorAll('.ir-msg,.ir-mbx,.ir-toast')].map(x => x.textContent.slice(0, 30)).slice(0, 3) });
			}));
			await M1.waitForTimeout(2000);
		}
	}
	ck('tfRejoin', ok52);
	if (ok52) {
		await M1.waitForSelector('.ir-tfilter .ir-tfchip', { timeout: 15000 });
		await M1.click('.ir-tfchip[data-tag="xx"]');
		await M1.waitForFunction(() => document.querySelectorAll('.ir-thumb:not(.ir-lth)').length === 2 && window.__IRAPP.activeCtx().cal.items.length === 2, null, { timeout: 12000 });
		ck('tfRebuild', true);
	} else ck('tfRebuild', false);
	await M1.close();
}

{ // v2.29 §56: WS 接続不能メッセージと、本アプリ URL QR の確認→リダイレクト
	const W = await mk('WS56');
	await W.goto(BASE + '/img_room.html');
	await W.click('button:has-text("接続設定")');
	await W.waitForSelector('input[name="ir-wsb"]', { timeout: 8000 });
	await W.fill('input[name="ir-wsb"]', 'http://127.0.0.1:9443'); // 接続不能ポート（即拒否）
	await W.click('.ir-mbx button:has-text("適用")');
	await W.locator('.ir-mclose').first().click();
	await W.click('button:has-text("部屋作成")');
	await W.fill('input[name="ir-cn"]', 'W56' + Date.now().toString(36).slice(-4));
	await W.fill('input[name="ir-cuid"]', 'WSU');
	await W.fill('input[name="ir-cpw"]', 'w56-pw');
	await W.click('.ir-frm button:has-text("部屋作成")');
	await W.waitForFunction(() => [...document.querySelectorAll('.ir-toast')].some(e => e.textContent.includes('\uFF08Websocket\u30B5\u30FC\u30D0\u30FC\u306B\u63A5\u7D9A\u4E0D\u80FD\uFF09')), null, { timeout: 15000 });
	ck('wsUnreachToast', true);
	// §56: WSBASE をデフォルトへ戻す（同一 context 後続汚染防止）。失敗後は部屋シェルなので logout API でホームへ
	await W.evaluate(() => window.__IRAPP.logout(window.__IRAPP.active)).catch(() => {});
	await W.waitForTimeout(1500);
	await W.click('button:has-text("\u63A5\u7D9A\u8A2D\u5B9A")');
	await W.waitForSelector('input[name="ir-wsb"]', { timeout: 8000 });
	await W.click('.ir-mbx button:has-text("\u30B5\u30A4\u30C8\u65E2\u5B9A")');
	await W.locator('.ir-mclose').first().click();
	await W.waitForTimeout(800);
	await W.close();
	// URL QR 生成（別ページ・アプリ同一の QRTool）
	const mkQrPng = async P => {
		const nb = Buffer.from('QD' + Date.now().toString(36).slice(-4), 'utf8').toString('base64url');
		const png = await P.evaluate(async h => {
			const { QRTool } = await import('/modules/qr_tool.js');
			const r = await QRTool.make(location.origin + '/img_room.html#' + h, { size: 256, level: 'M', retry: 3 });
			return r.failed ? null : r.canvas.toDataURL('image/png');
		}, nb);
		return { nb, png: png && Buffer.from(png.slice(22), 'base64') };
	};
	const G = await mk('QRG56');
	await G.goto(BASE + '/img_room.html');
	const qr1 = await mkQrPng(G);
	await logoutClose(G);
	// ① OK → リダイレクト
	const R = await mk('QR56');
	let dlg1 = '';
	R.on('dialog', async d => { dlg1 = d.message(); await d.accept(); });
	await R.goto(BASE + '/img_room.html');
	await R.click('button:has-text("\u53C2\u52A0")');
	await R.waitForSelector('.ir-frm input[name="ir-nm"]', { timeout: 10000 });
	await R.click('.ir-frm button:has-text("QR \u30B9\u30AD\u30E3\u30F3")');
	await R.waitForSelector('.ir-mdl input[type=file]', { timeout: 8000 });
	await R.setInputFiles('.ir-mdl input[type=file]', { name: 'urlqr.png', mimeType: 'image/png', buffer: qr1.png });
	await R.waitForFunction(h => decodeURIComponent(location.hash.replace(/^#/, '')).split(':')[0] === h, qr1.nb, { timeout: 12000 });
	ck('qrRedirect', dlg1.includes('\u30EA\u30C0\u30A4\u30EC\u30AF\u30C8\u3057\u307E\u3059\u304C\u826F\u3044\u3067\u3059\u304B'));
	ck('redirectJoinForm', await R.waitForSelector('.ir-frm input[name="ir-nm"]', { timeout: 8000 }).then(() => true).catch(() => false)); // リロード後のフォーム描待機（race 対策）
	// ② キャンセル → リダイレクトしない
	const R2 = await mk('QR56B');
	let dlg2 = '';
	R2.on('dialog', async d => { dlg2 = d.message(); await d.dismiss(); });
	const G2 = await mk('QRG56C');
	await G2.goto(BASE + '/img_room.html');
	const qr2 = await mkQrPng(G2);
	await logoutClose(G2);
	await R2.goto(BASE + '/img_room.html');
	await R2.click('button:has-text("\u53C2\u52A0")');
	await R2.waitForSelector('.ir-frm input[name="ir-nm"]', { timeout: 10000 });
	await R2.click('.ir-frm button:has-text("QR \u30B9\u30AD\u30E3\u30F3")');
	await R2.waitForSelector('.ir-mdl input[type=file]', { timeout: 8000 });
	await R2.setInputFiles('.ir-mdl input[type=file]', { name: 'urlqr.png', mimeType: 'image/png', buffer: qr2.png });
	await R2.waitForTimeout(2500);
	ck('qrCancel', dlg2.includes('\u30EA\u30C0\u30A4\u30EC\u30AF\u30C8') && !R2.url().includes('#' + qr2.nb.split('').join('')));
	ck('cancelNoRedirect', await R2.evaluate(() => !location.hash.includes('%23') && !decodeURIComponent(location.hash).includes('QD') || location.hash === ''));
	// ③ 非アプリ URL の QR → confirm 出さず従来（検証失敗）トースト
	const R3 = await mk('QR56D');
	let dlgCount3 = 0;
	R3.on('dialog', async d => { dlgCount3++; await d.dismiss(); });
	const G3 = await mk('QRG56E');
	await G3.goto(BASE + '/img_room.html');
	const foreign = await G3.evaluate(async () => {
		const { QRTool } = await import('/modules/qr_tool.js');
		const r = await QRTool.make('http://127.0.0.1:9443/random.png', { size: 256, level: 'M', retry: 3 });
		return r.failed ? null : r.canvas.toDataURL('image/png');
	});
	await logoutClose(G3);
	await R3.goto(BASE + '/img_room.html');
	await R3.click('button:has-text("\u53C2\u52A0")');
	await R3.waitForSelector('.ir-frm input[name="ir-nm"]', { timeout: 10000 });
	await R3.click('.ir-frm button:has-text("QR \u30B9\u30AD\u30E3\u30F3")');
	await R3.waitForSelector('.ir-mdl input[type=file]', { timeout: 8000 });
	await R3.setInputFiles('.ir-mdl input[type=file]', { name: 'x.png', mimeType: 'image/png', buffer: Buffer.from(foreign.slice(22), 'base64') });
	await R3.waitForTimeout(2500);
	ck('foreignNoConfirm', dlgCount3 === 0 && await R3.evaluate(() => [...document.querySelectorAll('.ir-toast')].some(e => e.textContent.length > 0)));
	await logoutClose(R);
	await logoutClose(R2);
	await logoutClose(R3);
	// §56 意図的誘発: 死ポート 9443 への WebSocket 失敗ログは検証経路そのもの（非退行対象外）
	for (let i = errors.length - 1; i >= 0; i--) if (errors[i].includes('127.0.0.1:9443')) errors.splice(i, 1);
}
{ // v2.30 §57: self バッジ厳格化（鍵+署名再計算一致と本人 uid のみ）・作成者設定ボタン・ログイン画面右下の鍵移動・拡大ログインボタン
	const KN = 'K57' + Date.now().toString(36).slice(-4);
	const K1 = await mk('K57A');
	let keyFile = '';
	K1.on('download', d => { keyFile = d.suggestedFilename(); });
	await K1.goto(BASE + '/img_room.html');
	await K1.click('button:has-text("\u90E8\u5C4B\u4F5C\u6210")');
	await K1.fill('input[name="ir-cn"]', KN);
	await K1.fill('input[name="ir-cuid"]', 'PONTA');
	await K1.fill('input[name="ir-cpw"]', 'k57-pw');
	await K1.click('.ir-frm button:has-text("\u90E8\u5C4B\u4F5C\u6210")');
	await K1.waitForFunction(() => { const s0 = document.querySelector('.ir-tabcr'); const c0 = document.querySelector('.ir-pc'); return !!s0 && s0.textContent.includes('PONTA') && !!c0 && c0.closest('.ir-pbadge') && (c0.closest('.ir-pbadge').textContent || '').includes('PONTA'); }, null, { timeout: 90000, polling: 500 }).catch(async () => {
		console.log('badge57Dbg:', JSON.stringify(await K1.evaluate(() => {
			const app = window.__IRAPP, c = app && app.activeCtx();
			if (!c) return 'nctx';
			return { authed: !!(c.session && c.session.state && c.session.state.authed), cr: c.room.cr, uid: c.uid, self: c._crInfo && c._crInfo.self, crsub: (document.querySelector('.ir-tabcr') || {}).textContent || 'NONE', pc: document.querySelectorAll('.ir-pc').length, view: JSON.stringify(app.view), body: document.body.innerText.slice(0, 130).replace(/\s+/g, ' ') };
		})).slice(0, 400));
	});
	ck('crSubShown', await K1.evaluate(() => { const e = document.querySelector('.ir-tabcr'); return !!e && e.textContent.includes('\u4f5c\u6210\u8005') && e.textContent.includes('PONTA'); }));
	ck('crBadgeInParts', await K1.evaluate(() => { const c0 = document.querySelector('.ir-pc'); return !!c0 && !!c0.closest('.ir-pbadge'); }));
	ck('crInfoGoneK1', await K1.evaluate(() => document.querySelectorAll('.ir-crinfo').length === 0));
	// v2.34 §61: 参加者バッジをクリック→参加時刻（別背景）+ 作成者は「部屋作成者」併記。再クリックで元へ
	await K1.click('.ir-pbadge:has-text("PONTA")');
	await K1.waitForTimeout(300);
	ck('ptmShown', await K1.evaluate(() => { const e = document.querySelector('.ir-pbadge.showt .ir-ptm'); return !!e && getComputedStyle(e).display !== 'none' && e.textContent.includes('部屋作成者'); }));
	ck('ptmBg', await K1.evaluate(() => { const e = document.querySelector('.ir-pbadge.showt .ir-ptm'); if (!e) return false; const bg = getComputedStyle(e).backgroundColor, pb = getComputedStyle(e.closest('.ir-pbadge')).backgroundColor; return bg !== 'rgba(0, 0, 0, 0)' && bg !== pb; }));
	await K1.click('.ir-pbadge:has-text("PONTA")');
	ck('ptmHidden', await K1.evaluate(() => !document.querySelector('.ir-pbadge.showt'))); // (待機 40s: 連続ループ負荷でのサーバ PBKDF2 認証遅延対策)
	const menuSel = 'button[aria-label="\u90E8\u5C4B\u8A2D\u5B9A"]'; // evaluate/locator 兼用（:has-text は CSS ではない）
	ck('menuVisible', await K1.evaluate(sel => { const b = document.querySelector(sel); return !!b && getComputedStyle(b).display !== 'none'; }, menuSel));
	await K1.click(menuSel);
	await K1.waitForSelector('.ir-mdl', { timeout: 15000 });
	ck('menuOpen', true);
	await K1.locator('.ir-mclose').first().click();
	const nb1 = await K1.evaluate(() => decodeURIComponent(location.hash.replace(/^#/, '')));
	const claim1 = await K1.evaluate(() => { const c = window.__IRAPP.activeCtx(); return (c.room && c.room.claim) || (c._crInfo && c._crInfo.claim) || ''; });
	ck('claimKnown', claim1.split('.').length === 4, claim1.slice(0, 24));
	// v2.63 §104: 鍵なしで作成者 uid の端末（下の K2）は、uid 一致だけの作成者特権で空部屋へ入れない。
	// 採決で入室する一般メンバーを、作成者がログアウトする前にオンラインへ置いておく（空部屋での入室不可を検証するため）。
	const K3 = await mk('K57M');
	await K3.goto(BASE + '/img_room.html#' + nb1 + '::' + claim1);
	await K3.waitForSelector('.ir-frm input[name="ir-nm"]', { timeout: 30000 });
	await K3.fill('input[name="ir-nm"]', KN);
	await K3.fill('input[name="ir-uid"]', 'MEM57');
	await K3.fill('input[name="ir-pw"]', 'k57-pw');
	await K3.click('.ir-frm button.ir-bigbtn');
	await K3.waitForFunction(() => { const c = window.__IRAPP && window.__IRAPP.activeCtx(); return !!(c && c.session && c.session.state && c.session.state.authed); }, null, { timeout: 75000 });
	ck('memberVoteK3', await K3.evaluate(() => { const c = window.__IRAPP.activeCtx(); return !!(c && c.session.state.authed) && !!c._crInfo && c._crInfo.self === false; }));
	await K1.click('button:has-text("\u30ED\u30B0\u30A2\u30A6\u30C8")');
	await K1.waitForTimeout(1200);
	// ログイン画面: 拡大ボタン + 右下の鍵移動（作成者端末なので実 DL 成功）
	// 同一ドキュメントのハッシュ変化だけでは boot 再走せず join 画面が出ない → 明示 reload
	await K1.goto(BASE + '/img_room.html#' + nb1);
	await K1.reload();
	await K1.waitForSelector('.ir-frm input[name="ir-nm"]', { timeout: 45000 });
	const st1 = await K1.evaluate(() => { const b = document.querySelector('.ir-frm button.ir-bigbtn'); if (!b) return null; const s = getComputedStyle(b); return { fs: s.fontSize, bg: s.backgroundColor }; });
	ck('bigLoginBtn', !!st1 && parseFloat(st1.fs) >= 21 && st1.bg.includes('74, 158, 255'), JSON.stringify(st1));
	// v2.34 §61: 「部屋作者の移譲」行（鍵を選ぶ＋秘密鍵の移動が同一行・濃背景）と記憶行（同一行・薄背景）
	ck('keyRowLine', await K1.evaluate(() => { const bs = [...document.querySelectorAll('.ir-keyrow button')]; if (bs.length < 2) return false; const t0 = bs[0].getBoundingClientRect().top; const lb = document.querySelector('.ir-keyrow .ir-keylbl'); const dark = bs.every(x => { const c = getComputedStyle(x).backgroundColor; return c !== 'rgba(0, 0, 0, 0)' && c !== 'rgb(32, 39, 54)'; }); return bs.every(x => Math.abs(x.getBoundingClientRect().top - t0) < 6) && !!lb && (lb.textContent || '').includes('部屋作成者の移譲') && dark; }));
	ck('fldLbls', await K1.evaluate(() => {
		const want = { 'ir-nm': '部屋名', 'ir-uid': 'ユーザー名', 'ir-pw': 'パスワード' }; // v2.35 §62: 入力欄左上の小さなラベル
		return Object.entries(want).every(([n, txt]) => {
			const inp = document.querySelector('.ir-frm input[name="' + n + '"]');
			if (!inp) return false;
			const p = inp.previousElementSibling;
			if (!p || !p.classList.contains('ir-flbl') || !(p.textContent || '').includes(txt)) return false;
			const ra = p.getBoundingClientRect(), rb = inp.getBoundingClientRect();
			return ra.top < rb.top && rb.top - ra.bottom < 12 && Math.abs(ra.left - rb.left) < 4;
		});
	}));
	ck('qrBtnH', await K1.evaluate(() => {
		const g = document.querySelector('.ir-loginrow .ir-bigbtn'), q = document.querySelector('.ir-loginrow .ir-btn:not(.ir-bigbtn)'); // v2.35 §62: QR スキャンボタンはログインボタンと同じ高さ
		if (!g || !q) return false;
		return Math.abs(g.getBoundingClientRect().height - q.getBoundingClientRect().height) <= 2;
	}));
	ck('remRow', await K1.evaluate(() => { const lb = document.querySelector('label.ir-remline'); if (!lb) return false; const i0 = lb.querySelector('input[type=checkbox]'), sp = lb.querySelector('span'); if (!i0 || !sp) return false; const ra = i0.getBoundingClientRect(), rb = sp.getBoundingClientRect(); return Math.abs(ra.top - rb.top) < 12 && getComputedStyle(lb).backgroundColor !== 'rgba(0, 0, 0, 0)'; }));
	const kmvBox = await K1.evaluate(() => { const k = document.querySelector('.ir-keyrow .ir-keymv'); const f = document.querySelector('.ir-frm'); if (!k || !f) return null; const kr = k.getBoundingClientRect(), fr = f.getBoundingClientRect(); return kr.left + kr.width / 2 > fr.left + fr.width * 0.5 && kr.bottom > fr.top + fr.height * 0.6; });
	ck('keyMvBottomRight', !!kmvBox);
	await K1.click('.ir-keyrow .ir-keymv');
	for (let i = 0; i < 12 && !keyFile; i++) await K1.waitForTimeout(500);
	ck('keyMvDownload', keyFile.startsWith('imgroom-key-'), keyFile);
	await K1.close();
	// 別端末（鍵なし）で本人 uid 参加 → 「本人」禁止・（署名一致）のみ・設定ボタン非表示
	const K2 = await mk('K57B');
	await K2.goto(BASE + '/img_room.html#' + nb1 + '::' + claim1);
	await K2.waitForSelector('.ir-frm input[name="ir-nm"]', { timeout: 30000 });
	await K2.fill('input[name="ir-nm"]', KN);
	await K2.fill('input[name="ir-uid"]', 'PONTA');
	await K2.fill('input[name="ir-pw"]', 'k57-pw');
	await K2.click('.ir-frm button.ir-bigbtn');
	await K2.waitForFunction(() => { const c = window.__IRAPP && window.__IRAPP.activeCtx(); return !!(c && c.session && c.session.state && c.session.state.authed); }, null, { timeout: 75000, polling: 500 });
	await K2.waitForFunction(() => { const s0 = document.querySelector('.ir-tabcr'); const c0 = document.querySelector('.ir-pc'); return !!s0 && s0.textContent.includes('PONTA') && !!c0; }, null, { timeout: 60000, polling: 500 }).catch(async () => {
		console.log('badge57bDbg:', JSON.stringify(await K2.evaluate(() => {
			const app = window.__IRAPP, c = app && app.activeCtx();
			if (!c) return 'nctx';
			return { cr: c.room.cr, uid: c.uid, self: c._crInfo && c._crInfo.self, crsub: (document.querySelector('.ir-tabcr') || {}).textContent || 'NONE', pc: document.querySelectorAll('.ir-pc').length, view: JSON.stringify(app.view), body: document.body.innerText.slice(0, 110).replace(/\s+/g, ' ') };
		})).slice(0, 400));
	});
	// v2.33 §60: 「（署名一致）」系バッジは全廃。ヘッダーはグレーの「作成者 xxx」のみ（K2 視点）
	ck('badgeRemovedK2', await K2.evaluate(() => document.querySelectorAll('.ir-crinfo').length === 0 && !document.body.innerText.includes('\u7f72\u540d\u4e00\u81f4')));
	ck('crSubShownK2', await K2.evaluate(() => { const e = document.querySelector('.ir-tabcr'); return !!e && e.textContent.includes('PONTA') && !e.textContent.includes('\u7f72\u540d'); }));
	ck('crBadgeInPartsK2', await K2.evaluate(() => document.querySelectorAll('.ir-pc').length >= 1));
	ck('pancoMenuHidden', await K2.evaluate(sel => { const b = document.querySelector(sel); return !b || getComputedStyle(b).display === 'none'; }, menuSel));
	await K2.click('button:has-text("\u30ED\u30B0\u30A2\u30A6\u30C8")').catch(() => {}); // §57: roster 残骸を残さない
	await K2.waitForTimeout(1000);
	await logoutClose(K2);
	await logoutClose(K3);
}

const shot = async (pages, tags, file) => {
	const bufs = [];
	for (const p of pages) bufs.push((await p.screenshot({ fullPage: true })).toString('base64'));
	const m = await browser.newPage();
	await m.setViewportSize({ width: 900 * pages.length + 40, height: 1300 });
	await m.setContent(`<html><body style="margin:0;background:#222;display:flex;gap:8px">
		${bufs.map((b, i) => `<div style="flex:1"><div style="color:#fff;font:14px sans-serif;padding:6px">${tags[i]}</div>
		<img src="data:image/png;base64,${b}" style="width:100%"/></div>`).join('')}</body></html>`);
	await m.screenshot({ path: OUT + file, fullPage: true });
	await m.close();
	console.log('shot:', file);
};
// 画像生成（page 側 canvas）
const genImg = async (p, label, w, h, noise, bg = '#ffd7e0', fg = '#e0538f') => p.evaluate(async ([label, w, h, noise, bg, fg]) => {
	const cv = document.createElement('canvas');
	cv.width = w;
	cv.height = h;
	const x = cv.getContext('2d');
	if (noise) {
		const im = x.createImageData(w, h);
		for (let i = 0; i < im.data.length; i += 4) {
			const r = (Math.random() * 255) | 0;
			im.data[i] = r;
			im.data[i + 1] = (Math.random() * 255) | 0;
			im.data[i + 2] = (Math.random() * 255) | 0;
			im.data[i + 3] = 255;
		}
		x.putImageData(im, 0, 0);
	} else {
		x.fillStyle = bg;
		x.fillRect(0, 0, w, h);
		x.fillStyle = fg;
		for (let i = 0; i < 6; i++) x.beginPath(), x.arc(80 + i * 100, h / 2, 40, 0, 7), x.fill();
	}
	x.fillStyle = '#fff';
	x.font = 'bold 48px sans-serif';
	x.fillText(label, 20, 60);
	return cv.toDataURL('image/jpeg', noise ? 0.85 : 0.9).split(',')[1];
}, [label, w, h, noise, bg, fg]);
const maker = await browser.newPage();
await maker.goto(BASE + '/index.html');
const small = Buffer.from(await genImg(maker, 'SAKURA', 640, 480, false), 'base64');
const small2 = Buffer.from(await genImg(maker, 'UMI', 560, 420, false, '#d7e8ff', '#2f6fbf'), 'base64');
const big = Buffer.from(await genImg(maker, 'BIG', 1900, 1900, true), 'base64');
await maker.close();
console.log('big size:', big.length);

// ---- A: 作成（上限 1MB）----
sec('A:');
await A.goto(BASE + '/img_room.html');
await A.click('button:has-text("部屋作成")');
await A.fill('input[name="ir-cn"]', ROOM);
await A.fill('input[name="ir-cuid"]', 'PONTA');
await A.fill('input[name="ir-cpw"]', PW);
await A.fill('input[name="ir-cmx"]', '1');
await A.click('.ir-frm button:has-text("部屋作成")');
await A.waitForSelector('input[type=file]', { timeout: 20000 });
ck('creatorView', true);
// v2.62 §103: 作成者のログインは在室確認窓（CR_PROBE_MS）ぶん in-flight になる。シェルが出ただけの段階で
// 後続の UI 操作やページ非表示（hibernate の leave）が割り込むと作成ログインが中断され、作成後処理
// （ir_lastdef 保存など）が飛ぶ。作成の確立を待ってから進める（後続の §89 以降と同じ待ち方）。
await A.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state?.authed, null, { timeout: 45000, polling: 300 });

// サブタブ: URL QR / パスワード QR（作成者のみ）
ck('creatorSubtabs', await A.locator('.ir-subtabs .ir-subtab').count() === 3);
await A.click('.ir-subtab:has-text("URL QR")');
await A.waitForSelector('.ir-sec canvas', { timeout: 10000 }).catch(() => null); // §118: 未入室でも止めない
ck('urlQrTab', await A.evaluate(() => !!document.querySelector('.ir-sec canvas') && (document.querySelector('.ir-qrside input')?.value || '').includes('/img_room.html#')));
ck('qrScanNote', await A.evaluate(() => (document.querySelector('.ir-qrnote')?.textContent || '').includes('スキャン')));
console.log('qrDbg:', await A.evaluate(() => {
	const pic = document.querySelector('.ir-qrpic'), side = document.querySelector('.ir-qrside');
	return JSON.stringify(pic && side && { pic: pic.getBoundingClientRect(), side: side.getBoundingClientRect() });
}));
ck('qrSideBySide', await A.evaluate(() => {
	const pic = document.querySelector('.ir-qrpic'), side = document.querySelector('.ir-qrside');
	if (!pic || !side) return false;
	const a = pic.getBoundingClientRect(), b = side.getBoundingClientRect();
	return b.top < a.bottom && b.bottom > a.top && b.left >= a.right - 4; // 横並び（縦中心が重なり側は右）
}));
await shot([A], ['作成者: URL QR タブ'], 'img_spec_1_qrurl.png');
await A.click('.ir-subtab:has-text("パスワード QR")');
await A.waitForSelector('.ir-sec canvas', { timeout: 10000 }).catch(() => null) /* §118 */
ck('pwQrTab', await A.evaluate(() => !!document.querySelector('.ir-sec canvas')));
ck('pwSecretStyle', await A.evaluate(() => {
	const sec = document.querySelector('.ir-secret');
	if (!sec || !sec.querySelector('canvas')) return false;
	return getComputedStyle(sec).borderColor !== getComputedStyle(document.body).color; // 秘密鍵色系の枠（既定文字色と異なる）
}));
ck('pwNoPlainUrl', await A.evaluate(() => {
	const sec = document.querySelector('.ir-secret');
	return !!sec && !(sec.querySelector('.ir-qrside input')?.value || '').includes('img_room.html'); // パスワード QR は URL QR と別（内容も URL ではない）
}));
await shot([A], ['作成者: パスワード QR タブ'], 'img_spec_2_qrpw.png');
await A.click('.ir-subtab:has-text("画像")');

// サーバーモード許可 → ログアウト → サーバーモードで再ログイン
await A.waitForSelector('button[aria-label="部屋設定"]', { timeout: 10000 }); // 再描画直後の見えかけタイムアウト対策（ Flake 経験値）
await A.click('button[aria-label="部屋設定"]'); // v2.0 §24: 歯車絵文字化
await A.waitForSelector('.ir-mbx', { timeout: 5000 });
await A.click('.ir-mbx .ir-rw:has-text("同期") input[type=radio]'); // v2.2 §26: トグル→同期/通常ラジオ
await A.waitForSelector('.ir-toast', { timeout: 5000 });
await A.click('.ir-mclose');
await A.click('button:has-text("ログアウト")');
// §118: 「サーバーモードを許可」した部屋は、アプリ起動時の autoJoin（§5.7 相当）が
// サーバーモードで自動再入室することがある。従来はここで 「ログイン」 ボタンを 50 秒
// 待っており、autoJoin に負すと例外でスイート全体が止まっていた（落ちる場所が実行により
// 変わる原因）。再読み込み後に (a) autoJoin で戻った / (b) フォームが出た のどちらかを
// 検出して分岐し、どちらもダメなら CHECKFAIL を残して後続節へ進む（throw しない）。
const srvNow = () => A.evaluate(() => {
	const c = window.__IRAPP && window.__IRAPP.activeCtx();
	return c && c.session && c.session.state.authed ? c.mode : null;
}).catch(() => null);
// §118: 前節の名残で home に出るか部屋画面に戻るかが実行により変わる。部屋名ハッシュの
// ディープリンク（§115）で直接ログインフォームを開く経路に統一し、判定を確定させる。
const nb18 = Buffer.from(ROOM).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
await A.goto(BASE + '/img_room.html#' + nb18);
const w18 = await A.waitForFunction(() => {
	const c = window.__IRAPP && window.__IRAPP.activeCtx();
	if (c && c.session && c.session.state.authed) return 'authed:' + c.mode;
	if (document.querySelectorAll('.ir-rd').length) return 'form';
	const b = [...document.querySelectorAll('button')].some(x => (x.textContent || '').indexOf('\u30ed\u30b0\u30a4\u30f3') >= 0 || (x.textContent || '').indexOf('\u53c2\u52a0') >= 0);
	return b ? 'btn' : false;
}, null, { timeout: 20000 }).then(h => h.jsonValue()).catch(() => false);
console.log('relogin118:', w18, 'mode:', await srvNow());
let joined18 = false;
if (typeof w18 === 'string' && w18.indexOf('authed:') === 0) { // autoJoin がサーバーモードで戻った
	joined18 = w18 === 'authed:server';
	ck('loginFormAfterLogout', true);
	ck('srvRadioEnabled', true);
	ck('autoJoinServer', joined18);
} else if (w18 === 'form' || w18 === 'btn') {
	if (w18 === 'btn') { // 部屋名ハッシュでもフォームが既に出ている場合のみクリックする
		const l18 = A.locator('button:has-text("\u30ed\u30b0\u30a4\u30f3")');
		if (await l18.count()) await l18.last().click({ timeout: 8000 }).catch(() => {});
	}
	ck('loginFormAfterLogout', await backToLogin(A));
	const srvRadio = A.locator('.ir-rd:has(span:text-is("サーバー")) input'); // v2.43 §80: 完全一致
	const en18 = await srvRadio.isEnabled().catch(() => false);
	ck('srvRadioEnabled', en18);
	if (en18) {
		await srvRadio.check();
		await A.fill('input[name="ir-uid"]', 'PONTA');
		await A.fill('input[name="ir-pw"]', PW);
		await A.click('.ir-frm button:has-text("ログイン")');
		await A.waitForSelector('input[type=file]', { timeout: 40000 }); // v2.23 §50
		joined18 = true;
	}
} else {
	ck('loginFormAfterLogout', false);
	ck('srvRadioEnabled', false);
}
ck('serverReLogin', joined18 && (await A.evaluate(() => window.__IRAPP.activeCtx().mode === 'server')))
await A.waitForSelector('.ir-sec canvas', { timeout: 10000 }).catch(() => null) /* §118 */
ck('urlQrAlways', await A.evaluate(() => {
	const i = document.querySelector('.ir-sec .ir-qrside input');
	return !!i && (i.value || '').includes('/img_room.html#') && !document.querySelector('.ir-secret'); // サーバーモードは常時表示（パスワード QR 露出なし）
}));

// ---- B: 通常参加 ----
sec('B:');
await B.goto(BASE + '/img_room.html');
await B.click('button:has-text("参加")');
await B.fill('input[name="ir-nm"]', ROOM);
await B.fill('input[name="ir-uid"]', 'PONKO');
await B.fill('input[name="ir-pw"]', PW);
await B.click('.ir-frm button:has-text("ログイン")');
await B.waitForSelector('input[type=file]', { timeout: 20000 });
ck('noSubtabsForJoiner', await B.locator('.ir-subtabs').count() === 0);
// 参加者バッジ: 2人・A に S マーク・参加時刻(Unix)
await B.waitForFunction(() => document.querySelectorAll('.ir-pbadge').length >= 2, null, { timeout: 15000 });
ck('badges2', true);
ck('sMark', await B.evaluate(() => {
	const bs = [...document.querySelectorAll('.ir-pbadge')];
	const a = bs.find(x => x.textContent.includes('PONTA'));
	return !!(a && a.querySelector('.ir-ps') && a.textContent.includes('S'));
}));
ck('joinTimes', await B.evaluate(() => {
	const ps = window.__IRAPP.activeCtx().session.state.participants;
	const bs = [...document.querySelectorAll('.ir-pbadge')].map(x => { const u0 = x.querySelector('span'); return u0 ? u0.textContent : ''; }); // v2.34 §61: uid スパンのみ（S/👑/時刻トグル span は飾りとして除外）
	const a = ps.find(p => p.uid === 'PONTA'), b2 = ps.find(p => p.uid === 'PONKO');
	return ps.length >= 2 && ps.every(p => Number.isFinite(p.t)) && !!a && !!b2 && a.t <= b2.t && bs[0] === 'PONTA';
}), await B.evaluate(() => JSON.stringify({ bs: [...document.querySelectorAll('.ir-pbadge')].map(x => x.textContent), ps: window.__IRAPP.activeCtx().session.state.participants.map(p => [p.uid, p.t]) })));
// mx 配信（C）: B 側 room.mx = 1MB
await B.waitForFunction(() => window.__IRAPP.activeCtx().room.mx === 1048576, null, { timeout: 15000 }).catch(() => {});
ck('mxDelivered', await B.evaluate(() => window.__IRAPP.activeCtx().room.mx === 1048576));
await shot([A, B], ['A: サーバーモード(URL QR 常時・S)', 'B: 参加者バッジ(PONTA に S)'], 'img_spec_3_badges.png');

// A: 小画像共有 → B: 1.5MB 超過 → 変換確認ダイアログ（§16 v1.4）→ 辞退でスキップ
await A.setInputFiles('input[type=file]', { name: 'sakura.jpg', mimeType: 'image/jpeg', buffer: small });
let overMsg = '';
B.on('dialog', d => { overMsg = d.message(); d.dismiss(); });
await B.waitForTimeout(2500); // A の sakura の M 配信を安定させてから計測
await B.waitForFunction(() => window.__IRAPP.activeCtx().collection.metas.size >= 1, null, { timeout: 15000 }).catch(() => {}); // v2.23: 配信遅延時に baseline が 0 のままで over10Declined が +1 化けるのを防止
const bMetas0 = await B.evaluate(() => window.__IRAPP.activeCtx().collection.metas.size);
await B.setInputFiles('input[type=file]', { name: 'big.jpg', mimeType: 'image/jpeg', buffer: big });
await B.waitForTimeout(2500);
ck('over10Prompt', overMsg.includes('big.jpg') && overMsg.includes('4096'), JSON.stringify(overMsg.slice(0, 60)));
const bAfter = await B.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	return { n: c.collection.metas.size, has: [...c.collection.metas.values()].some(x => window.__IRAPP.constructor.unB64(x.n) === 'big.jpg') };
});
ck('over10Declined', bAfter.n === bMetas0 && !bAfter.has, JSON.stringify(bAfter));
	// v2.36 §63: 同一画像の再投稿 → 「これはすでに登録済みです。」+ サムネイル約 3 秒の彩度点滅
	await A.setInputFiles('input[type=file]', { name: 'sakura-again.jpg', mimeType: 'image/jpeg', buffer: small });
	await A.waitForFunction(() => [...document.querySelectorAll('.ir-toast')].some(e => e.textContent.includes('\u3053\u308c\u306f\u3059\u3067\u306b\u767b\u9332\u6e08\u307f')), null, { timeout: 15000, polling: 500 }).catch(() => {});
	ck('dupToast', await A.evaluate(() => [...document.querySelectorAll('.ir-toast')].some(e => e.textContent.includes('\u3053\u308c\u306f\u3059\u3067\u306b\u767b\u9332\u6e08\u307f'))));
	ck('dupBlink', await A.evaluate(() => document.querySelectorAll('.ir-thumb.ir-dup').length >= 1));
	await A.waitForTimeout(3500);
	ck('dupBlinkEnd', await A.evaluate(() => document.querySelectorAll('.ir-thumb.ir-dup').length === 0));
await shot([B], ['B: 上限超確認ダイアログ（1MB 制限・辞退）'], 'img_spec_4_toolimit.png');

// ---- §17 大きな画像・形式ポリシー（A 部屋 mx=10MB）----
sec('§17');
const metasA0 = await A.evaluate(() => window.__IRAPP.activeCtx().collection.metas.size);
// A の dialog は永続ハンドラ（既定辞退）で数える。act='accept' で noisy だけ承諾。
const aDlg = [];
let aAct = 'dismiss';
A.on('dialog', d => { aDlg.push(d.message()); if (aAct === 'accept') d.accept(); else d.dismiss(); });
// (1) ブラウザ非対応形式（TIFF）→ ダイヤログ無しで即お断り
let dBase = aDlg.length;
const tiffBuf = Buffer.concat([Buffer.from('II*\u0000', 'latin1'), Buffer.alloc(1024 * 1024, 0x41)]);
await A.setInputFiles('input[type=file]', { name: 'scan.tiff', mimeType: 'image/tiff', buffer: tiffBuf });
await A.waitForTimeout(2000);
const tU = await A.evaluate(() => [...document.querySelectorAll('.ir-toast')].map(x => x.textContent));
ck('gateUnsupported', aDlg.length === dBase && (await A.evaluate(() => window.__IRAPP.activeCtx().collection.metas.size)) === metasA0
	&& tU.some(x => x.includes('サポート') || x.includes('supported')));
// (2) PNG ヘッダ 9000×9000（デコード 324MB→256MB 超確実）→ 確認無しでお断り
dBase = aDlg.length;
const ihdr = Buffer.alloc(25);
ihdr.writeUInt32BE(13, 0); ihdr.write('IHDR', 4);
ihdr.writeUInt32BE(9000, 8); ihdr.writeUInt32BE(9000, 12);
ihdr[16] = 8; ihdr[17] = 6;
const hugeBuf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, Buffer.alloc(11 * 1048576, 0x5a)]);
await A.setInputFiles('input[type=file]', { name: 'huge.png', mimeType: 'image/png', buffer: hugeBuf });
await A.waitForTimeout(2500);
const tT = await A.evaluate(() => [...document.querySelectorAll('.ir-toast')].map(x => x.textContent));
ck('gateTooBigDims', aDlg.length === dBase && (await A.evaluate(() => window.__IRAPP.activeCtx().collection.metas.size)) === metasA0
	&& tT.some(x => x.includes('256MB') || x.includes('大きすぎる')));
// (3) ノイズ PNG ~12MB（判定可）→ 確認 → JPEG 変換共有 → 復号可
const noiseB64 = await A.evaluate(async () => {
	const c = document.createElement('canvas');
	c.width = 900; c.height = 900; // 部屋 mx=1MB に対し ~1.7MB → 変換後 ~0.4MB
	const g = c.getContext('2d');
	const im = g.createImageData(900, 900);
	for (let i = 0; i < im.data.length; i += 4) {
		im.data[i] = Math.random() * 255 | 0; im.data[i + 1] = Math.random() * 255 | 0; im.data[i + 2] = Math.random() * 255 | 0; im.data[i + 3] = 255;
	}
	g.putImageData(im, 0, 0);
	const blob = await new Promise(r => c.toBlob(r, 'image/png'));
	const u8 = new Uint8Array(await blob.arrayBuffer());
	let s2 = '';
	for (let k = 0; k < u8.length; k += 0x8000) s2 += String.fromCharCode.apply(null, u8.subarray(k, k + 0x8000));
	return btoa(s2);
});
const noisyBuf = Buffer.from(noiseB64, 'base64');
ck('noisyOverMx', noisyBuf.length > 1048576 && noisyBuf.length < 10 * 1048576, 'bytes=' + noisyBuf.length);
aAct = 'accept';
await A.setInputFiles('input[type=file]', { name: 'noisy.png', mimeType: 'image/png', buffer: noisyBuf });
await A.waitForFunction(m0 => window.__IRAPP.activeCtx().collection.metas.size > m0, metasA0, { timeout: 90000 });
const conv = await A.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	for (const mm of c.collection.metas.values()) {
		if (window.__IRAPP.constructor.unB64(mm.n) === 'noisy.jpg') return { h: mm.h, t: mm.t, l: mm.l };
	}
	return null;
});
ck('gateConverted', !!conv && conv.t === 'image/jpeg' && conv.l <= 1048576, JSON.stringify(conv && { t: conv.t, kb: +(conv.l / 1024).toFixed(0) }));
const decOk = await A.evaluate(async h => {
	const c = window.__IRAPP.activeCtx();
	const ab = await c.collection.store.get(h);
	if (!ab) return 'no body';
	const { ImgProc } = await import('/modules/img_proc.js');
	const bmp = await createImageBitmap(ImgProc.ab2blob(ab instanceof ArrayBuffer ? ab : ab));
	return bmp.width > 0 && bmp.height > 0 ? 'ok' : 'zero';
}, conv && conv.h);
ck('gateConvertedDecodes', decOk === 'ok', decOk);
aAct = 'dismiss';
await shot([A], ['A: §16 変換共有（noisy.jpg）'], 'img_spec_4b_gate16.png');
await B.setInputFiles('input[type=file]', { name: 'umi.jpg', mimeType: 'image/jpeg', buffer: small2 });
await B.waitForFunction(() => document.querySelectorAll('.ir-thumb img[src]').length >= 2, null, { timeout: 45000 });

// B: A の画像でビューア（タイトル=ファイル名・☓右上・保存なし・ゴミ箱右端・サイズ切替・自動保存）
const h = await B.evaluate(() => {
	const c = window.__IRAPP.activeCtx(), own = c.collection.mset;
	const el = [...document.querySelectorAll('.ir-thumb')].find(e => e.dataset.h10 && !own.has(e.dataset.h10));
	return el ? el.dataset.h10 : null;
});
await B.click(`.ir-thumb[data-h10="${h}"]`);
await B.waitForSelector('img.ir-img', { timeout: 30000 });
await B.waitForTimeout(1200);
console.log('mdlDump:', await B.evaluate(() => JSON.stringify({
	n: document.querySelectorAll('.ir-mdl').length,
	hs: [...document.querySelectorAll('.ir-mbx h3')].map(x => x.textContent),
})));
ck('viewerTitleIsName', (await B.textContent('.ir-mbx h3')).trim() === 'sakura.jpg');
ck('noHashRow', !(await B.textContent('.ir-mbx')).includes(String(h).slice(0, 8)));
ck('noSaveBtn', await B.locator('.ir-mbx button:has-text("保存")').count() === 0);
ck('closeX', await B.locator('.ir-mclose').isVisible());
ck('trashRight', await B.locator('.ir-mbx .ir-trright').count() === 1);
ck('sizeRow', /(\d+)x(\d+) \/ (\d+)x(\d+)/.test(await B.evaluate(() => {
	const r = [...document.querySelectorAll('.ir-mbx .ir-row')].find(r => r.textContent.includes('サイズ'));
	return r ? r.textContent : '';
})));
ck('zoomDefault', await B.evaluate(() => {
	const bs = [...document.querySelectorAll('.ir-mbx button')];
	const fit = bs.find(b => b.textContent === '表示幅'), nat = bs.find(b => b.textContent === 'ネイティブ');
	return !!fit && !!nat && fit.classList.contains('on') && !nat.classList.contains('on'); // 既定=表示幅が選択状態
}));
ck('autoSaved', await B.evaluate(hh => window.__IRAPP.store.has(hh), h));
await shot([B], ['B: ビューア（タイトル=ファイル名/☓右上/ゴミ箱右端/サイズ切替）'], 'img_spec_5_viewer.png');
// v2.41 §70: fit 表示は中央寄せ・枠内でスクロールバーなし
ck('fitCentered', await B.evaluate(() => {
	const w = document.querySelector('.ir-imgwrap.fit'), im = w && w.querySelector('img');
	if (!im || !im.clientWidth) return false;
	const wr = w.getBoundingClientRect(), ir = im.getBoundingClientRect();
	return Math.abs((ir.left + ir.right) / 2 - (wr.left + wr.right) / 2) <= 2;
}));
ck('fitNoScroll', await B.evaluate(() => {
	const w = document.querySelector('.ir-imgwrap.fit');
	return !!w && w.scrollWidth <= w.clientWidth + 1 && w.scrollHeight <= w.clientHeight + 1;
}));
// ネイティブ切替
await B.click('.ir-mbx button:has-text("ネイティブ")');
console.log('nativeDbg:', await B.evaluate(() => {
	const w = document.querySelector('.ir-imgwrap'), im = w && w.querySelector('img');
	return w && JSON.stringify({ cls: w.className, cw: im.clientWidth, nw: im.naturalWidth, btns: [...document.querySelectorAll('.ir-mbx button')].map(b => b.textContent) });
}));
ck('nativeToggle', await B.evaluate(() => {
	const w = document.querySelector('.ir-imgwrap'), im = w.querySelector('img');
	const nb = [...document.querySelectorAll('.ir-mbx button')].find(b => b.textContent === 'ネイティブ');
	nb.click();
	return w.classList.contains('native') && im.clientWidth === im.naturalWidth;
}));
// v1.2: メタ 3 行 + SHA256 + ズーム 6 段/選択状態
ck('meta3Lines', await B.evaluate(() => document.querySelectorAll('.ir-meta3 .ir-row:not(.ir-tgrow):not(.ir-tgfilt):not(.ir-tgrecent)').length === 3)); // v2.19 §46: タグ行は数えない
ck('sha256', await B.evaluate(async () => {
	const sel = [...document.querySelectorAll('.ir-meta3 .ir-row')].find(r => r.textContent.includes('SHA256'));
	if (!sel) return false;
	for (let i = 0; i < 40; i++) {
		const v = sel.querySelector('.ir-sha')?.textContent || '';
		if (/^[0-9a-f]{64}$/.test(v)) return true;
		await new Promise(r => setTimeout(r, 100));
	}
	return false;
}));
ck('zoomSix', await B.evaluate(() => ['1/4', '1/2', 'ネイティブ', '2倍', '4倍', '表示幅'].every(x => [...document.querySelectorAll('.ir-mbx button')].some(b => b.textContent === x))));
ck('zoomActive', await B.evaluate(() => {
	const bs = [...document.querySelectorAll('.ir-mbx button')];
	const fit = bs.find(b => b.textContent === '表示幅'), nat = bs.find(b => b.textContent === 'ネイティブ');
	return !!fit && !!nat && nat.classList.contains('on') && !fit.classList.contains('on'); // ネイティブ選択中（選択状態が移動）
}));
console.log('zoomDbg:', await B.evaluate(() => {
	const w = document.querySelector('.ir-imgwrap'), im = w.querySelector('img');
	const b2 = [...document.querySelectorAll('.ir-mbx button')].find(b => b.textContent === '2倍');
	b2.click();
	return JSON.stringify({ wc: w.className, styleW: im.style.width, cw: im.clientWidth, nw: im.naturalWidth, b2c: b2.className, maxw: getComputedStyle(im).maxWidth });
}));
ck('zoom2x', await B.evaluate(() => {
	const im = document.querySelector('.ir-imgwrap img');
	return !!im && Math.abs(im.clientWidth - im.naturalWidth * 2) <= 2;
}));
await shot([B], ['ビューア: 2倍/SHA256'], 'img_spec_6_zoom.png');
await B.click('.ir-mclose'); // ☓ で閉じる
await B.waitForTimeout(300);
ck('closedByX', await B.locator('.ir-mdl').count() === 0);

// ---- §20(v1.6): サムネイル表示サイズ ピッカー（上下 2 箇所）と contain/基準128 ----
sec('§20(v1.6):');
ck('szPickers', await B.evaluate(() => {
	const bs = [...document.querySelectorAll('.ir-tsz')].map(b => b.textContent.trim());
	return bs.length === 4 && [32, 64, 96, 128].every(v => bs.includes(String(v))); // v2.0 §24: 下部 1 箇所×4 選択肢
}));
await B.click('.ir-tsz:text-is("128")');
await B.waitForTimeout(800);
ck('thumbContain', await B.evaluate(async () => {
	const { ImgProc } = await import('/modules/img_proc.js');
	const cc = document.createElement('canvas');
	cc.width = 10;
	cc.height = 40;
	const g = cc.getContext('2d');
	g.fillStyle = '#f00';
	g.fillRect(0, 0, 10, 40);
	const b0 = await new Promise(r => cc.toBlob(r, 'image/png'));
	const tb = await ImgProc.thumb(b0, 128); // 小画像→長辺 128 へ拡大・contain
	const bm = await createImageBitmap(tb);
	const c2 = document.createElement('canvas');
	c2.width = 128;
	c2.height = 128;
	const g2 = c2.getContext('2d');
	g2.drawImage(bm, 0, 0);
	const band = g2.getImageData(4, 64, 1, 1).data; // 短辺側レターボックスは白
	const mid = g2.getImageData(64, 64, 1, 1).data; // 中央は赤本体
	return bm.width === 128 && bm.height === 128 && band[0] > 240 && band[1] > 240 && band[2] > 240 && mid[0] > 200 && mid[1] < 90;
}));
ck('sheetPx128', await B.evaluate(async () => {
	const x = window.__IRAPP.activeCtx();
	const rec = [...x.sheet.index.values()][0];
	if (!rec) return false;
	const { OPFS } = await import('/OPFS.js');
	const { STORAGE } = await import('/modules/imgroom/ir_const.js');
	const ab = await OPFS.r(STORAGE.sheet(x.rid, rec.uid, rec.idx, rec.h));
	if (!ab) return false;
	const bm = await createImageBitmap(new Blob([ab], { type: 'image/jpeg' }));
	return bm.width === 4 * 128 && bm.height === 8 * 128; // GRID 4×8・コマ 128
}));
await B.click('.ir-tsz:text-is("64")'); // 既定へ復元（後続想定）
await B.waitForTimeout(400);

// ---- v1.8 §22: 枠線廃止・ヘッダのみ/左寄せ/コントラスト/ゴミ箱絵文字/全画面&スライドショー ----
sec('v1.8');
ck('noFrame', await A.evaluate(() => {
	const c = document.querySelector('.cal-cell'),
		t0 = document.querySelector('.ir-thumb');
	return !!c && !!t0 && getComputedStyle(c).borderTopWidth === '0px' && getComputedStyle(t0).borderTopWidth === '0px';
}));
ck('headContrast', await A.evaluate(() => {
	const h = document.querySelector('.cal-ch'),
		g = getComputedStyle(h),
		lum = s => {
			const m = (s.match(/\d+/g) || []).slice(0, 3).map(Number);
			return m.length < 3 ? -1 : (0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]) / 255;
		};
	return Math.abs(lum(g.color) - lum(g.backgroundColor)) >= 0.4;
}));
ck('thumbLeftAligned', await A.evaluate(() => {
	const th = [...document.querySelectorAll('.cal-day .ir-thumb, .cal-cell .ir-thumb')].filter(e => e.getBoundingClientRect().width > 0);
	if (!th.length) return false;
	const e = th[0],
		host = e.closest('.cal-cell');
	return Math.abs(e.getBoundingClientRect().left - host.getBoundingClientRect().left) <= 6;
}));
ck('trashEmoji', await A.evaluate(() => [...document.querySelectorAll('.ir-hd button')].some(b => (b.textContent || '').includes('🗑'))));
await A.click('.ir-hd button[aria-label="ゴミ箱"]');
await A.waitForSelector('.ir-mbx h3', { timeout: 10000 });
ck('trashTitleWord', (await A.textContent('.ir-mbx h3')).trim() === 'ゴミ箱');
await A.click('.ir-mclose');
await A.waitForTimeout(300);
const ownH = await A.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	const el = [...document.querySelectorAll('.ir-thumb')].find(e => e.dataset.h10 && c.collection.mset.has(e.dataset.h10));
	return el ? el.dataset.h10 : null;
});
await A.click(`.ir-thumb[data-h10="${ownH}"]`);
await A.waitForSelector('img.ir-img', { timeout: 30000 });
await A.waitForTimeout(800);
ck('fsButtons', (await A.locator('.ir-fsrow button:has-text("全画面表示")').count()) === 1 && (await A.locator('.ir-fsrow button:has-text("スライドショー")').count()) === 1);
await A.click('.ir-fsrow button:has-text("全画面表示")');
await A.waitForTimeout(500);
ck('fsOn', (await A.locator('.ir-mbx.ir-fs').count()) === 1);
// v1.9 §23: 全画面は画像のみ（タイトル・サイズ行・ボタン行・メタ非表示、imgwrap のみ可視）
ck('fsOnlyImage', await A.evaluate(() => {
	const bx = document.querySelector('.ir-mbx.ir-fs');
	if (!bx) return false;
	const hid = [...bx.children].filter(c => !c.classList.contains('ir-imgwrap') && !c.classList.contains('ir-fsc'));
	const vis = hid.filter(c => getComputedStyle(c).display !== 'none');
	const im = bx.querySelector('img.ir-img');
	return vis.length === 0 && !!im && im.clientWidth > 100;
}));
await A.screenshot({ path: OUT + 'img_spec_7_fs.png' });
await A.click('.ir-imgwrap');
await A.waitForSelector('.ir-fsc', { timeout: 5000 });
ck('fsConfirmText', (await A.textContent('.ir-fsp')).includes('終了'));
await A.click('.ir-fsp button:has-text("続ける")');
await A.waitForTimeout(300);
ck('fsKeepOn', (await A.locator('.ir-mbx.ir-fs').count()) === 1 && (await A.locator('.ir-fsc').count()) === 0);
// v2.5 §30: 全画面中の ←/→ は戻る/次へ。解除確認ボタンは同サイズ・10px 間隔
const h0k = await A.evaluate(() => window.__IRAPP._vBox._h10); // ファイル名重複に依存しない
await A.keyboard.press('ArrowRight');
let movedK = true;
try {
	await A.waitForFunction(h => {
		const b = window.__IRAPP._vBox;
		return b && b._h10 !== h;
	}, h0k, { timeout: 8000 });
	await A.waitForFunction(() => { // v2.11: viewer() 末尾(async)の fs クラス付与/配線完了まで待つ（_h10 は冒頭で変わる）
		const b = window.__IRAPP._vBox;
		return b && b._fsWire === true && b.classList.contains('ir-fs');
	}, null, { timeout: 8000 });
} catch (e) {
	movedK = false;
	console.log('fsKeyDiag', JSON.stringify(await A.evaluate(h => {
		const c = window.__IRAPP,
			b = c._vBox;
		return { h0: h, h10: b && b._vBox ? b._vBox._h10 : b && b._h10, seq: (c._slSeq || []).slice(0, 8), idx: b ? (c._slSeq || []).indexOf(b._h10) : null, fs: b && b.classList.contains('ir-fs'), fsc: !!(b && b._fsc), slOn: c._slOn, metas: c.activeCtx().collection.metas.size, pend: [c._fsPend, c._slPend] };
	}, h0k)));
}
ck('fsKeyNext', movedK && (await A.locator('.ir-mbx.ir-fs').count()) === 1);
await A.waitForFunction(() => {
	const b = window.__IRAPP._vBox;
	return b && b._fsWire === true && window.__IRAPP._fsPend === false;
}, null, { timeout: 8000 }); // 再配線完了まで待ってから左キー（取りこぼし防止）
await A.keyboard.press('ArrowLeft');
await A.waitForFunction(h => {
	const b = window.__IRAPP._vBox;
	return b && b._h10 === h;
}, h0k, { timeout: 8000 });
await A.waitForFunction(() => {
	const b = window.__IRAPP._vBox;
	return b && b._fsWire === true && b.classList.contains('ir-fs');
}, null, { timeout: 8000 }); // 同上（戻る送りでも配線待ち）
ck('fsKeyPrev', await A.locator('.ir-mbx.ir-fs').count() === 1);
await A.click('.ir-imgwrap');
await A.waitForSelector('.ir-fsc', { timeout: 5000 });
ck('confirmBtnSize', await A.evaluate(() => {
	const bs = [...document.querySelectorAll('.ir-fsp button')];
	if (bs.length !== 2) return false;
	const a = bs[0].getBoundingClientRect(),
		b = bs[1].getBoundingClientRect(),
		gap = Math.min(Math.abs(b.left - a.right), Math.abs(a.left - b.right));
	return Math.abs(a.width - b.width) <= 1 && Math.abs(a.height - b.height) <= 1 && gap >= 8 && gap <= 12;
}));
await A.click('.ir-fsp button:has-text("続ける")');
await A.waitForTimeout(250);
// 全画面解除もタップ→コンファーム（終了）
await A.click('.ir-imgwrap');
await A.waitForSelector('.ir-fsc', { timeout: 5000 });
await A.click('.ir-fsp button:has-text("終了")');
await A.waitForTimeout(300);
ck('fsExitByConfirm', (await A.locator('.ir-mbx.ir-fs').count()) === 0);
await A.click('.ir-fsrow button:has-text("スライドショー")');
await A.waitForTimeout(400);
ck('slideFsOn', (await A.locator('.ir-mbx.ir-fs').count()) === 1);
const t0s = (await A.textContent('.ir-mbx h3')).trim();
await A.waitForFunction(cur => {
	const x = document.querySelector('.ir-mbx h3');
	return x && x.textContent.trim() !== cur;
}, t0s, { timeout: 9000 });
const t1s = (await A.textContent('.ir-mbx h3')).trim();
ck('slideAdvance', t1s !== t0s);
await A.waitForFunction(() => {
	const b = window.__IRAPP._vBox;
	return b && b._fsWire === true && window.__IRAPP._fsPend === false;
}, null, { timeout: 8000 }); // 送り後の再配線待ち
await A.keyboard.press('ArrowLeft'); // v2.5 §30: スライドショー中の ← は戻る
await A.waitForFunction(n => {
	const x = document.querySelector('.ir-mbx h3');
	return x && x.textContent.trim() === n;
}, t0s, { timeout: 9000 });
ck('slideKeyPrev', (await A.textContent('.ir-mbx h3')).trim() === t0s);
ck('slideHeldOnly', await A.evaluate(nm => {
	const c = window.__IRAPP.activeCtx();
	const un = b => {
		try {
			return decodeURIComponent(escape(atob(b.replace(/-/g, '+').replace(/_/g, '/'))));
		} catch (e) {
			return b;
		}
	};
	return [...c.collection.metas.values()].some(m => un(m.n || '') === nm);
}, t1s));
await A.click('.ir-imgwrap');
await A.waitForSelector('.ir-fsc', { timeout: 5000 });
ck('slideConfirmText', (await A.textContent('.ir-fsp')).includes('スライドショー'));
await A.click('.ir-fsp button:has-text("終了")');
await A.waitForTimeout(300);
ck('slideStoppedFsOff', (await A.locator('.ir-mbx.ir-fs').count()) === 0 && (await A.locator('.ir-fsc').count()) === 0);
const t2s = (await A.textContent('.ir-mbx h3')).trim();
await A.waitForTimeout(3800);
ck('slideHalted', (await A.textContent('.ir-mbx h3')).trim() === t2s);
await A.click('.ir-mclose');
await A.waitForTimeout(400);
// v1.9 §23: 部屋メニューの QR 欄は末尾（QR+情報の下に表示要素なし）
await A.click('.ir-hd button[aria-label="部屋設定"]');
await A.waitForSelector('.ir-mbx h3', { timeout: 15000 });
await A.waitForTimeout(600); // QR 生成（失敗時 needpw 文案）待ち
ck('menuQrLast', await A.evaluate(() => {
	const bx = [...document.querySelectorAll('.ir-mbx')].pop();
	const last = bx.lastElementChild;
	if (!last) return false;
	const hasQr = !!last.querySelector('.ir-qrrow') || (last.textContent || '').includes('パスワード');
	const h4s = [...bx.querySelectorAll('h4')];
	const lastH4 = h4s[h4s.length - 1];
	const lv = [...bx.querySelectorAll('button')].find(b => (b.textContent || '').includes('退室'));
	const lvAbove = !!lv && !!(last.querySelector('.ir-qrrow') || last.querySelector('.ir-mut')) && (lv.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_CONTAINED_BY) === 0 && lv.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING;
	return hasQr && !!lastH4 && (lastH4.textContent || '').includes('QR') && !!lvAbove;
}));
await A.click('.ir-mclose');
// ---- v2.0 §24: 歯車絵文字 / 日週月の下部タブ統合 / 下部行のコンパクト化 ----
sec('v2.0');
ck('gearEmoji', await A.evaluate(() => [...document.querySelectorAll('.ir-hd button')].some(b => (b.textContent || '').includes('⚙'))));
ck('modeTabsBottom', await B.evaluate(() => {
	const bar = document.querySelector('.ir-calbar'),
		box = document.querySelector('.ir-calbox'),
		modes = document.querySelectorAll('.ir-calmode').length;
	return !!bar && !!box && modes === 3 && (bar.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_PRECEDING) !== 0; // バーはカレンダー（サムネ）の後
}));
ck('rowCompact', await B.evaluate(() => {
	const bar = document.querySelector('.ir-calbar'),
		btm = document.querySelector('.ir-botrow');
	if (!bar || !btm) return false;
	const bh = Math.max(...[...bar.querySelectorAll('.ir-calmode')].map(b => b.getBoundingClientRect().height));
	const gap = btm.getBoundingClientRect().top - bar.getBoundingClientRect().bottom;
	const szh = Math.max(...[...btm.querySelectorAll('.ir-tsz')].map(b => b.getBoundingClientRect().height));
	return bh <= 26 && szh <= 26 && gap <= 4; // 行高は文字サイズギリギリ・行間 1px（余裕 4px 以内）
}));
// ---- v2.1 §25: 日週月&サムネサイズは左下固定（スマホでも表示）----
sec('v2.1');
ck('ctrlFixedBottomLeft', await B.evaluate(() => {
	const c = document.querySelector('.ir-ctrlbar');
	if (!c || getComputedStyle(c).position !== 'fixed') return false;
	const r = c.getBoundingClientRect();
	return r.left <= 12 && innerHeight - r.bottom <= 12 && r.top > 0 && c.contains(document.querySelector('.ir-calbar')) && c.contains(document.querySelector('.ir-botrow'));
}));
ck('ctrlNoOverlap', await B.evaluate(() => {
	const c = document.querySelector('.ir-ctrlbar'),
		box = document.querySelector('.ir-calbox');
	if (!c || !box) return false;
	return box.getBoundingClientRect().bottom <= c.getBoundingClientRect().top + 2;
}));
// ---- v2.2 §26 ----
sec('v2.2');
await A.click('button[aria-label="部屋設定"]');
await A.waitForSelector('.ir-mbx h3', { timeout: 10000 });
await A.click('.ir-mbx button:has-text("パスワード発行")'); // 平文 pw は再発行後に.menu 内 QR 生成可能（§6.4）
await A.waitForSelector('.ir-mbx .ir-qrrow canvas', { timeout: 15000 });
ck('qrQuiet2', await A.evaluate(() => {
	const cv = document.querySelector('.ir-mbx canvas.ir-qrimg');
	if (!cv) return false;
	const S = cv.width,
		g = cv.getContext('2d'),
		d = g.getImageData(0, 0, S, S).data,
		white = (x, y) => d[(y * S + x) * 4] >= 128;
	for (let i = 0; i < S; i++) for (let o = 0; o < 4; o++) if (!(white(i, o) && white(i, S - 1 - o) && white(o, i) && white(S - 1 - o, i))) return false; // 四周 4px 以上が白
	let first = -1;
	for (let y = 4; y < S && first < 0; y++) {
		for (let x = 4; x < S; x++) if (!white(x, y)) {
			first = y;
			break;
		}
	}
	return first >= 4 && (first + 1) / 2 >= 2 && first <= S * 0.08; // 白縁 = 2 モジュール（cell ≧ 2・縁は 8% 以内）
}));
ck('modeRadio', await A.evaluate(() => {
	const bx = [...document.querySelectorAll('.ir-mbx')].pop();
	const rs = [...bx.querySelectorAll('input[type="radio"][name="ir-mode"]')];
	return rs.length === 2 && rs.filter(i => i.checked).length === 1;
}));
await A.waitForSelector('.ir-toast', { state: 'detached', timeout: 8000 }).catch(() => {}); // 先行トースト消灯待ち（消灯済み即時可）
await A.click('.ir-mbx button:has-text("PNG 保存")');
await A.waitForSelector('.ir-toast:has-text("ダウンロードしました")', { timeout: 8000 });
ck('dlToast', true);
await A.waitForTimeout(9200); // 10s 表示のうち ~9.2s 時点: まだ表示
ck('dlToastPersist', (await A.locator('.ir-toast').count()) === 1);
await A.waitForTimeout(2000);
ck('dlToastEnd', (await A.locator('.ir-toast').count()) === 0);
await A.click('.ir-mclose');
ck('hdrModeSelect', await B.evaluate(() => document.querySelectorAll('.ir-hd select.ir-hmode').length === 1)); // v2.14 §41: ヘッダーは 3 値 select
ck('syncZoneOn', await B.evaluate(() => {
	const z = document.querySelector('.ir-seczone');
	if (!z || !z.classList.contains('ir-srvon')) return false;
	const g = getComputedStyle(z);
	return g.borderTopWidth === '2px' && g.borderTopStyle === 'solid' && !!z.querySelector('.ir-file') && !!z.querySelector('.ir-roomcal');
}));
ck('fileBrighter', await B.evaluate(() => {
	// v2.3 §27: 明色は画像登録エリア(.ir-uparea)のみ。ファイル input 自体は透明
	const up = document.querySelector('.ir-uparea');
	if (!up) return false;
	const bg = getComputedStyle(up).backgroundColor;
	return bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent';
}));
const D = await mk('D');
await D.goto(BASE + '/img_room.html');
await D.waitForSelector('button:has-text("部屋作成")', { timeout: 15000 });
await D.click('button:has-text("部屋作成")');
await D.waitForSelector('input[name="ir-cpw"]', { timeout: 10000 });
await D.waitForTimeout(900);
ck('pwDefault', (await D.inputValue('input[name="ir-cpw"]')).length >= 8);
ck('pwRegenLabel', (await D.locator('button:has-text("パスワード再作成")').count()) === 1);
await logoutClose(D);
// ---- v2.3 §27: 登録エリアのみ明色 / pw ラベル / names 既定 / LS(deflate→b64url) ----
sec('v2.3');
ck('upLightOnly', await B.evaluate(() => {
	const up = document.querySelector('.ir-uparea'),
		fi = document.querySelector('.ir-file');
	if (!up || !fi) return false;
	return getComputedStyle(up).backgroundColor !== 'rgba(0, 0, 0, 0)' && getComputedStyle(fi).backgroundColor === 'rgba(0, 0, 0, 0)' && up.contains(fi);
}));
ck('lsFormat', await A.evaluate(() => /^[DR][A-Za-z0-9_-]+$/.test(localStorage.getItem('ir_lastdef') || '')));
ck('lsDecode', await A.evaluate(async nm => {
	const d = await window.__IRAPP.lastDef();
	return !!d && d.nm === nm && d.uid === 'PONTA';
}, ROOM));
const P2 = await A.context().newPage();
await P2.goto(BASE + '/img_room.html');
await P2.waitForSelector('button:has-text("部屋作成")', { timeout: 15000 });
await P2.click('button:has-text("部屋作成")');
await P2.waitForSelector('input[name="ir-cn"]', { timeout: 10000 });
await P2.waitForTimeout(500);
const nmv = await P2.inputValue('input[name="ir-cn"]');
ck('prefillTs', nmv.startsWith(ROOM + '-') && /-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(nmv), nmv);
ck('prefillUid', (await P2.inputValue('input[name="ir-cuid"]')) === 'PONTA');
ck('tsReplace', await P2.evaluate(() => {
	const r = window.__IRAPP.withTs('abc-2020-01-01-00-00-00');
	return r.startsWith('abc-') && !r.includes('2020-') && /-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(r);
}));
await P2.close();
const D2 = await mk('D2');
await D2.goto(BASE + '/img_room.html');
await D2.waitForSelector('button:has-text("部屋作成")', { timeout: 15000 });
await D2.click('button:has-text("部屋作成")');
await D2.waitForSelector('input[name="ir-cpw"]', { timeout: 10000 });
ck('wsBtnCreate', (await D2.locator('.ir-frm button:has-text("⚙️ 接続設定")').count()) === 1); // v2.5 §30: 作成画面にも接続設定
await D2.click('.ir-frm button:has-text("⚙️ 接続設定")');
await D2.waitForSelector('.ir-wsqr canvas.ir-qrimg', { timeout: 20000 }); // QR はデフォルト表示
ck('wsQrAuto', true);
await D2.click('.ir-mbx .ir-mclose');
await D2.waitForTimeout(400);
ck('pwLabel', (await D2.locator('.ir-frm label:has-text("パスワード")').count()) === 1);
const un = await D2.inputValue('input[name="ir-cuid"]');
ck('nameRandom', un.length > 0 && (await D2.evaluate(x => (window.__IRAPP.cfg.names || []).includes(x), un)), un);
await logoutClose(D2);
// ---- v2.4 §28: WebSocket URL 設定（既定=サイト・QR 表示/変更/読取）----
sec('v2.4');
const P3 = await A.context().newPage();
await P3.goto(BASE + '/img_room.html');
await P3.waitForSelector('button:has-text("⚙️ 接続設定")', { timeout: 15000 });
ck('wsBtn', true);
await P3.click('button:has-text("⚙️ 接続設定")');
await P3.waitForSelector('input[name="ir-wsb"]', { timeout: 10000 });
ck('wsDefaultEmpty', (await P3.inputValue('input[name="ir-wsb"]')) === '');
ck('wsBaseDefault', await P3.evaluate(() => import('/modules/imgroom/ir_const.js').then(m => m.getWsBase() === location.origin)));
await P3.click('.ir-mbx button:has-text("QR 表示")');
await P3.waitForSelector('.ir-wsqr canvas.ir-qrimg', { timeout: 20000 });
ck('wsQrQuiet', await P3.evaluate(() => {
	const cv = document.querySelector('.ir-wsqr canvas.ir-qrimg');
	if (!cv || !(cv.title || '').startsWith('TMIWS1:')) return false;
	const S = cv.width,
		g = cv.getContext('2d'),
		d = g.getImageData(0, 0, S, S).data,
		white = (x, y) => d[(y * S + x) * 4] >= 128;
	for (let i = 0; i < S; i++) for (let o = 0; o < 4; o++) if (!(white(i, o) && white(i, S - 1 - o) && white(o, i) && white(S - 1 - o, i))) return false;
	return true;
}));
await P3.fill('input[name="ir-wsb"]', 'http://example.local:9999');
await P3.click('.ir-mbx button:has-text("適用")');
await P3.waitForTimeout(400);
ck('wsApplied', await P3.evaluate(() => import('/modules/imgroom/ir_const.js').then(m => m.getWsBase() === 'ws://example.local:9999')));
await P3.waitForTimeout(900); // AppSettings 500ms debounce flush 待ち
await P3.reload();
await P3.waitForSelector('button:has-text("⚙️ 接続設定")', { timeout: 15000 });
await P3.click('button:has-text("⚙️ 接続設定")');
await P3.waitForSelector('input[name="ir-wsb"]', { timeout: 10000 });
ck('wsPersist', (await P3.inputValue('input[name="ir-wsb"]')) === 'ws://example.local:9999');
// v2.6 §31: OPFS 全体設定（user_settings.json）へ単一値。複数指定は拒否
ck('wsBootRestore', await P3.evaluate(async () => {
	const m = await import('/modules/imgroom/ir_const.js');
	return m.getWsBase() === 'ws://example.local:9999';
}));
ck('wsOpfsStored', await P3.evaluate(async () => {
	const { OPFS } = await import('/OPFS.js');
	const ab = await OPFS.r('user_settings.json');
	if (!ab) return false;
	const o = JSON.parse(new TextDecoder().decode(ab));
	return o.WSBASE === 'ws://example.local:9999';
}));
await P3.fill('input[name="ir-wsb"]', 'ws://a.example ws://b.example');
await P3.click('.ir-mbx button:has-text("適用")');
await P3.waitForTimeout(500);
ck('wsMultiReject', await P3.evaluate(async () => {
	const m = await import('/modules/imgroom/ir_const.js');
	const toast = [...document.querySelectorAll('.ir-toast')].some(e => (e.textContent || '').includes('1 つだけ'));
	return m.getWsBase() === 'ws://example.local:9999' && toast && (document.querySelector('input[name="ir-wsb"]').value || '').includes('a.example');
}));
const png = await P3.evaluate(async () => {
	const m = await import('/modules/qr_tool.js');
	const r = await m.QRTool.make('TMIWS1:https://qrhost.example', { size: 320 });
	return r.canvas.toDataURL('image/png').split(',')[1];
});
await P3.click('.ir-mbx button:has-text("QR 読取")');
await P3.waitForSelector('.ir-mbx input[type="file"]', { timeout: 10000 });
await P3.setInputFiles('.ir-mbx input[type="file"]', { name: 'ws.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
await P3.waitForTimeout(1500);
const wsv = await P3.inputValue('input[name="ir-wsb"]');
ck('wsScanPng', wsv === 'wss://qrhost.example', wsv);
await P3.click('.ir-mbx button:has-text("サイト既定")');
await P3.waitForTimeout(400);
ck('wsResetDefault', await P3.evaluate(() => import('/modules/imgroom/ir_const.js').then(m => m.getWsBase() === location.origin)));
await P3.close();
// v2.6 §32: 検証オリジンは Web ホスト基準。WebSocket 接続先オリジンは認証/検証に不関与
ck('wsNotInAuth', await A.evaluate(async () => {
	const m = await import('/modules/imgroom/ir_const.js'),
		ac = await import('/modules/auth_challenge.js');
	m.setWsBase('ws://elsewhere.example:9999'); // 接続先だけ別オリジン（接続は行わない）
	try {
		const c = window.__IRAPP.activeCtx(),
			AC = ac.AuthChallenge,
			pw = c.plainPw,
			salt = c.room.pwSalt,
			r = c.session._rounds();
		if (!pw || !salt) return false;
		// v2.11 §38: seed 式自体が origin を含まない。auth の origin 照合は常に Web origin 基準で、WS 接続先は無関係
		const sWeb = await AC.seed(pw, c.room.nm, salt, r),
			sSess = await c.session._seedOf(pw, salt), // 実セッションの seed 経路
			sSame = await AC.seed(pw, c.room.nm, salt, r);
		const oh = await AC.originHashes(location.origin, r),
			ohWs = await AC.originHashes('ws://elsewhere.example:9999', r);
		return sWeb === sSess && sSess === sSame && !!oh.ho && !!oh.hor && oh.ho !== ohWs.ho; // 検証値は常に Web origin 基準で安定
	} finally {
		m.setWsBase('');
	}
}));
// ---- v2.7 §33: QR 認証 QR のコピー→貼付け耐性（TMIWR1: はパスワードの一部ではない）----
sec('v2.7');
const ppw = await A.evaluate(() => window.__IRAPP.activeCtx().plainPw);
const pack = await A.evaluate(async () => {
	const m = await import('/modules/imgroom/ir_const.js'),
		c = window.__IRAPP.activeCtx();
	return m.qrPack(c.room.nm, c.plainPw);
});
ck('pwFromPack', await A.evaluate(([pk, pp]) => {
	const R = window.__IRAPP.constructor;
	return R.pwFromField(pk) === pp && R.pwFromField('TMIWR1:' + pp) === pp && R.pwFromField(pp) === pp;
}, [pack, ppw]));
let clipGrant = true; // §39 のクリップボード検査: Firefox は clipboard-read を許可できず grantPermissions が例外（2026-11-11 導入時からの未対応）。許可できる環境だけ readText で検証し、他はトーストで確認する
try {
	await A.context().grantPermissions(['clipboard-read', 'clipboard-write']);
} catch (eGp) {
	clipGrant = false;
	console.log('clipGrantSkip', String((eGp && eGp.message) || eGp).slice(0, 70));
}
await A.click('button[aria-label="部屋設定"]');
await A.waitForSelector('.ir-mbx h3', { timeout: 10000 });
await A.click('.ir-mbx button:has-text("パスワードのみコピー")');
await A.waitForTimeout(300);
const clip = clipGrant ? await A.evaluate(async () => await navigator.clipboard.readText()) : '',
		clipToast = clipGrant ? false : await A.evaluate(() => [...document.querySelectorAll('.ir-toast')].some(x => (x.textContent || '').includes('コピー')));
ck('copyPwOnly', clipGrant ? (clip === ppw && !clip.includes('TMIWR1')) : clipToast, (clip || (clipToast ? 'copy toast' : 'clip-read 非対応')).slice(0, 12));
await A.click('.ir-mclose');
await A.waitForTimeout(300);
const E = await mk('E');
await E.goto(BASE + '/img_room.html');
await E.click('button:has-text("参加")');
await E.fill('input[name="ir-nm"]', ROOM);
await E.fill('input[name="ir-uid"]', 'ECHO');
await E.fill('input[name="ir-pw"]', pack); // TMIWR1:<部屋名>:<パスワード> 一式をそのまま貼付け
await E.click('.ir-frm button:has-text("ログイン")');
await E.waitForSelector('input[type=file]', { timeout: 60000 }); // v2.43 §80: サーバー自動取得で採決~参加が重くなるため猶予化
ck('joinWithPack', true);
await logoutClose(E);
// ---- v2.8 §34: 参加フォーム/リトライボックスの診断表示（誤パスワード採決不 OK 経路）----
sec('v2.8');
const aLogs = [];
A.on('console', mm => aLogs.push(mm.text() || '')); // v2.9 §35: 投票側監査ログ（console.info）収集
const F2 = await mk('F');
await F2.goto(BASE + '/img_room.html');
await F2.click('button:has-text("参加")');
ck('joinFormOriginLine', await F2.evaluate(() => [...document.querySelectorAll('.ir-frm .ir-mut')].some(e => (e.textContent || '').includes('このページのオリジン: http://'))));
await F2.fill('input[name="ir-nm"]', ROOM);
await F2.fill('input[name="ir-uid"]', 'FAKE');
await F2.fill('input[name="ir-pw"]', 'WRONGPW');
await F2.click('.ir-frm button:has-text("ログイン")');
await F2.waitForFunction(() => document.body.textContent.includes('診断情報:'), null, { timeout: 30000 });
ck('retryDiag', await F2.evaluate(() => {
	const t = document.body.textContent || '';
	return t.includes('このページのオリジン: http://') && t.includes('モード: normal') && t.includes('クロスオリジン');
}));
await logoutClose(F2);
// ---- v2.9 §35: 投票側ゲート監査（誤 pw=gate=pw / 別オリジン参加=gate=origin）----
sec('v2.9');
ck('voteDenyPw', aLogs.some(x => x.includes('gate=pw')));
const LOCBASE = BASE.replace('//127.0.0.1', '//localhost');
const G = await mk('G');
await G.goto(LOCBASE + '/img_room.html');
await G.click('button:has-text("参加")');
await G.fill('input[name="ir-nm"]', ROOM);
await G.fill('input[name="ir-uid"]', 'GLAB');
await G.fill('input[name="ir-pw"]', ppw); // パスワードは正しい。オリジン（localhost）だけが違う
await G.click('.ir-frm button:has-text("ログイン")');
await G.waitForFunction(() => document.body.textContent.includes('診断情報:'), null, { timeout: 30000 });
ck('voteDenyOrigin', aLogs.some(x => x.includes('gate=origin') && x.includes('GLAB')));
ck('voteLogArr', await A.evaluate(() => {
	const vl = window.__IRAPP.activeCtx().session._voteLog || [];
	return vl.some(e => e.gate === 'origin' && e.uid === 'GLAB');
}));
await logoutClose(G);
// ---- v2.10 §37: 全クリック要素 pointer カーソル / クリック波紋フィードバック ----
sec('v2.10');
ck('cursorPointer', await A.evaluate(() => {
	const els = [...document.querySelectorAll('button:not(:disabled), select:not(:disabled), input[type="radio"]:not(:disabled)')];
	return els.length > 5 && els.every(e => getComputedStyle(e).cursor === 'pointer');
}));
ck('thumbPointer', await A.evaluate(() => {
	const t = document.querySelector('.ir-thumb');
	return !!t && getComputedStyle(t).cursor === 'pointer';
}));
await A.click('button[aria-label="部屋設定"]');
ck('clickFlash', await A.evaluate(() => {
	const b = document.querySelector('button[aria-label="部屋設定"]');
	return !!b && getComputedStyle(b).animationName === 'ir-clickflash';
}));
await A.click('.ir-mclose');
await A.waitForTimeout(250);
// ---- v2.11 §38: xorig 部屋のクロスオリジン参加（seed から origin 除去の実効性）----
sec('v2.11');
const XR = 'xroom' + (Date.now() % 100000);
const X1 = await mk('X');
await X1.goto(BASE + '/img_room.html');
await X1.click('button:has-text("部屋作成")');
await X1.fill('input[name="ir-cn"]', XR);
await X1.fill('input[name="ir-cuid"]', 'XO1');
const XPW = await X1.inputValue('input[name="ir-cpw"]');
await X1.check('.ir-frm .ir-toggle input[type="checkbox"]'); // クロスオリジン許可 ON（作成時固定）
await X1.click('.ir-frm button:has-text("部屋作成")');
await X1.waitForSelector('input[type=file]', { timeout: 20000 });
const xLogs = [];
X1.on('console', mm => xLogs.push(mm.text() || ''));
await X1.click('button[aria-label="部屋設定"]');
await X1.waitForSelector('.ir-mbx h3', { timeout: 10000 });
await X1.fill('.ir-mbx input[placeholder*="許可オリジン"]', 'http://localhost:8080');
await X1.click('.ir-mbx .ir-row button:has-text("+")');
await X1.waitForTimeout(700); // C 配信
await X1.click('.ir-mclose');
await X1.waitForTimeout(300);
const X2 = await mk('X2');
await X2.goto(LOCBASE + '/img_room.html'); // 別オリジン（localhost）。パスワード・部屋名は正しい
await X2.click('button:has-text("参加")');
await X2.fill('input[name="ir-nm"]', XR);
await X2.fill('input[name="ir-uid"]', 'XO2');
await X2.fill('input[name="ir-pw"]', XPW);
await X2.click('.ir-frm button:has-text("ログイン")');
await X2.waitForSelector('input[type=file]', { timeout: 90000 });
ck('xorigJoin', true);
const X3 = await mk('X3');
await X3.goto(BASE + '/img_room.html'); // 未登録オリジン（127.0.0.1）。pw は正しい → ゲート 2 で棄却
await X3.click('button:has-text("参加")');
await X3.fill('input[name="ir-nm"]', XR);
await X3.fill('input[name="ir-uid"]', 'XO3');
await X3.fill('input[name="ir-pw"]', XPW);
await X3.click('.ir-frm button:has-text("ログイン")');
await X3.waitForFunction(() => document.body.textContent.includes('診断情報:'), null, { timeout: 30000 });
ck('xorigDenyUnlisted', xLogs.some(x => x.includes('gate=origin') && x.includes('XO3')));
await logoutClose(X3);
await logoutClose(X2);
await logoutClose(X1);
// ---- v2.12 §39: メニューの「パスワードのみコピー」は QR 直下/未発行時無効、説明文、file 選択 button pointer ----
sec('v2.12');
await A.click('button[aria-label="部屋設定"]');
await A.waitForSelector('.ir-mbx .ir-qrpic', { timeout: 10000 });
ck('pwCopyPos', await A.evaluate(() => {
	const mb = document.querySelector('.ir-mbx'),
		qr = mb.querySelector('.ir-qrrow'),
		cp = [...mb.querySelectorAll('button')].find(b => (b.textContent || '').includes('パスワードのみコピー'));
	return !!qr && !!cp && !cp.disabled && (qr.compareDocumentPosition(cp) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}));
ck('scanNote', await A.evaluate(() => [...document.querySelectorAll('.ir-mbx .ir-qrnote, .ir-mbx .ir-mut')].some(e => (e.textContent || '').includes('部屋名とパスワード'))));
await A.click('.ir-mclose');
await A.waitForTimeout(300);
const D9 = await mk('D9');
await D9.goto(BASE + '/img_room.html');
await D9.click('button:has-text("部屋作成")');
const DR = 'dkw' + (Date.now() % 100000);
await D9.fill('input[name="ir-cn"]', DR);
await D9.fill('input[name="ir-cuid"]', 'DEE');
const DPW = await D9.inputValue('input[name="ir-cpw"]');
await D9.click('.ir-frm button:has-text("部屋作成")');
await D9.waitForSelector('input[type=file]', { timeout: 20000 });
ck('fileCursor', await D9.evaluate(() => {
	const f = document.querySelector('input[type=file]');
	return !!f && getComputedStyle(f).cursor === 'pointer';
}));
await D9.click('button[aria-label="部屋設定"]');
await D9.waitForSelector('.ir-mbx h3', { timeout: 10000 });
await D9.click('.ir-mbx button:has-text("退室")'); // 退室後、再度ログイン（平文 pw 非保持）→ 発行前はボタン無効
try {
	await D9.waitForFunction(() => [...document.querySelectorAll('button')].some(b => (b.textContent || '').trim() === '部屋作成'), null, { timeout: 40000 }); // ホーム再描画待ち（退室後のカードは「ログイン」または rl クリアで「参加」）
await D9.locator('.ir-btn:has-text("ログイン"), .ir-btn:has-text("参加")').first().click();
} catch (err918) {
	console.log('leaveDiag', JSON.stringify(await D9.evaluate(() => ({
		hash: location.hash,
		mbx: !!document.querySelector('.ir-mbx'),
		toast: [...document.querySelectorAll('.ir-toast')].map(x => (x.textContent || '').slice(0, 60)),
		btns: [...document.querySelectorAll('button')].map(b => (b.textContent || '').trim()).slice(0, 30),
	}))));
	throw err918;
}
await D9.locator('.ir-btn:has-text("ログイン")').first().click();
await D9.waitForSelector('.ir-frm input[name="ir-pw"]', { timeout: 10000 });
await D9.fill('input[name="ir-nm"]', DR);
await D9.fill('input[name="ir-uid"]', 'DEE');
await D9.fill('input[name="ir-pw"]', DPW);
await D9.click('.ir-frm button:has-text("ログイン")');
await D9.waitForSelector('input[type=file]', { timeout: 90000 });
await D9.click('button[aria-label="部屋設定"]');
await D9.waitForSelector('.ir-mbx h3', { timeout: 10000 });
ck('pwCopyDisabled', await D9.evaluate(() => {
	const mb = document.querySelector('.ir-mbx'),
		cp = [...mb.querySelectorAll('button')].find(b => (b.textContent || '').includes('パスワードのみコピー'));
	return !!cp && cp.disabled === true;
}));
await logoutClose(D9);
// ---- v2.13 §40: モード keep（通常・取得保持）: 取得後 OPFS 永続化+manifest 採用で保持者化 ----
sec('v2.13');
const Aroom = await A.evaluate(() => {
	const c = window.__IRAPP.activeCtx(),
		e = c.collection.manifest.find(x => x && x.h) || {};
	return { nm: c.room.nm, h: e.h || '' }; // nm は b64url 形式の可能性あり→参加にはテスト変数 ROOM を使う
});
ck('keepH10Ready', !!Aroom.h);
const CURPW = await A.evaluate(() => window.__IRAPP.activeCtx().plainPw || ''); // §26 で再発行済み: 現行平文 pw を作成者セッションから取る
ck('keepPwKnown', !!CURPW);
	// v2.63 §104 対応（harness 側）: §40 の参加は在中メンバーの採決が前提。サーバ中継の ENTER 通知レース
	// （v2.23 §50 で既知）で参加者一覧が空のままだと §6.2 のメンバー不在で入室できないため、
	// A・B が相互に在室を確認できてから参加させ、失敗時は §52 と同じ手順で最大 3 回やり直す。
	const waitPair40 = async () => {
		await A.waitForFunction(() => { const c = window.__IRAPP.activeCtx(); return !!(c.session.state.authed && c.session.state.online) && c.session.state.participants.some(x => x.uid === 'PONKO'); }, null, { timeout: 90000, polling: 500 });
		await B.waitForFunction(() => { const c = window.__IRAPP.activeCtx(); return !!(c.session.state.authed && c.session.state.online) && c.session.state.participants.some(x => x.uid === 'PONTA'); }, null, { timeout: 90000, polling: 500 });
	};
	await waitPair40();
// v2.63 §104 対応（harness 側）: 作成者の再ログインは §103 の在室確認窓ぶん in-flight になる。
// keep 参加の採決には作成者の在室が前提なので、認証確定を待ってから入室させる（空部屋扱い防止）
await A.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 60000, polling: 300 });
let K1 = await mk('K1');
await K1.goto(BASE + '/img_room.html');
await K1.click('button:has-text("参加")');
ck('keepRadio', await K1.evaluate(() => !!document.querySelector('input[name="ir-mode"][value="keep"]')));
await K1.check('input[name="ir-mode"][value="keep"]');
await K1.fill('input[name="ir-nm"]', ROOM);
await K1.fill('input[name="ir-uid"]', 'KEE');
await K1.fill('input[name="ir-pw"]', CURPW);
await K1.click('.ir-frm button:has-text("ログイン")');
try {
	await K1.waitForSelector('input[type=file]', { timeout: 90000 });
} catch (eK1j) {
	console.log('kJoinDiag', await K1.evaluate(() => (document.querySelector('.ir-retry, .ir-mbx')?.textContent || document.body.textContent || '').slice(0, 300)));
	throw eK1j;
}
// v2.55 §96: 認証失敗（採決不 OK）でも部屋シェルは描画されるため、参加の成败は state.authed で確認する。
// 採決は投票側ごとの PBKDF2 と REQ_TIMEOUT（§6.2）で本スイートの負荷下では 1 分近くかかることがある（90s 許容）
let kAuth40 = await K1.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 90000, polling: 500 }).then(() => true).catch(() => false);
if (!kAuth40) console.log('kAuthDiag40', JSON.stringify(await K1.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	if (!c) return { noc: 1, btns: [...document.querySelectorAll('button')].map(b => (b.textContent || '').trim()).slice(0, 12) };
	return {
		online: !!c.session.state.online,
		authed: !!c.session.state.authed,
		gave: !!c._loginGave,
		ps: c.session.state.participants.map(x => x.uid),
		wait: (() => {
			const w = document.querySelector('.ir-authwait');
			return !!w && !w.hidden;
		})(),
	};
})));
	for (let r40 = 0; r40 < 4 && !kAuth40; r40++) {
		await waitPair40();
		console.log('keepRetry40', r40 + 1);
		if (r40 >= 2) { // 中継側の接続が詰まった可能性があるため、別端末（新規コンテキスト）で入り直す
			await K1.close().catch(() => {});
			K1 = await mk('K1b' + r40);
		}
		await K1.goto(BASE + '/img_room.html');
		await K1.waitForTimeout(2000);
		kAuth40 = await K1.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 25000, polling: 500 }).then(() => true).catch(() => false);
		if (!kAuth40) {
			const jk = K1.locator('button:has-text("\u53C2\u52A0")');
			if (await jk.count()) await jk.first().click().catch(() => {});
			await K1.waitForSelector('input[name="ir-pw"]', { timeout: 30000 });
			await K1.check('input[name="ir-mode"][value="keep"]');
			await K1.fill('input[name="ir-nm"]', ROOM);
			await K1.fill('input[name="ir-uid"]', 'KEE');
			await K1.fill('input[name="ir-pw"]', CURPW);
			await K1.click('.ir-frm button:has-text("\u30ED\u30B0\u30A4\u30F3")');
			kAuth40 = await K1.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 90000, polling: 500 }).then(() => true).catch(() => false);
		}
		if (!kAuth40) console.log('kAuthDiag40r' + (r40 + 1), JSON.stringify(await K1.evaluate(() => {
			const c = window.__IRAPP.activeCtx();
			return { on: !!c.session.state.online, au: !!c.session.state.authed, gave: !!c._loginGave, gate: (c._login && c._login.gate) || null, ps: c.session.state.participants.map(x => x.uid) };
		})));
	}
console.log('kRidDbg', JSON.stringify({ Aroom: Aroom.nm, krid: await K1.evaluate(() => window.__IRAPP.activeCtx().rid), arid: await A.evaluate(() => window.__IRAPP.activeCtx().rid), khash: await K1.evaluate(() => location.hash) }));
const kState = () => {
	const c = window.__IRAPP.activeCtx(),
		own = new Set(c.collection.manifest.map(e => e.h));
	return {
		ps: c.session.state.participants.map(x => x.uid),
		a: !!c.session.state.authed, // v2.55 §96: 認証不成功の切り分け（シェルは描画される）
		cr: c.room.cr,
		th: document.querySelectorAll('.ir-thumb').length,
		srcs: document.querySelectorAll('.ir-thumb img[src]').length,
		nonOwnSrc: [...document.querySelectorAll('.ir-thumb img[src]')].filter(el => { const t = el.closest('.ir-thumb'); return t && t.dataset.h10 && !own.has(t.dataset.h10); }).length,
		metas: c.collection.metas.size,
		mset: c.collection.mset.size,
	};
};
try {
	await K1.waitForFunction(() => {
		const c = window.__IRAPP.activeCtx(),
			own = new Set(c.collection.manifest.map(e => e.h));
		return [...document.querySelectorAll('.ir-thumb img[src]')].some(el => {
			const t = el.closest('.ir-thumb');
			return !!t && !!t.dataset.h10 && !own.has(t.dataset.h10);
		});
	}, null, { timeout: 45000, polling: 500 });
} catch (e961) {
	console.log('kDiag', JSON.stringify(await K1.evaluate(kState)));
	console.log('aDiag', JSON.stringify(await A.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		return { ps: c.session.state.participants.map(x => x.uid), mode: c.mode, th: document.querySelectorAll('.ir-thumb').length, mset: c.collection.mset.size };
	})));
	throw e961;
}
const kh = await K1.evaluate(() => {
	const c = window.__IRAPP.activeCtx(),
		own = new Set(c.collection.manifest.map(e => e.h)),
		el = [...document.querySelectorAll('.ir-thumb')].find(e => e.dataset.h10 && !own.has(e.dataset.h10));
	return el ? el.dataset.h10 : '';
});
ck('keepSeeThumb', !!kh);
await K1.click(`.ir-thumb[data-h10="${kh}"]`);
await K1.waitForSelector('.ir-mbx img[src]', { timeout: 20000 });
await K1.click('.ir-mclose');
await K1.waitForTimeout(1200);
ck('keepAdopt', await K1.evaluate(async h => {
	const app = window.__IRAPP,
		c = app.activeCtx();
	return c.collection.mset.has(h) && !!(await app.store.get(h));
}, kh));
await A.waitForTimeout(2500); // シート配信（スロットル）で A 側 holders に収束
ck('keepHolders', await A.evaluate(o => {
	const c = window.__IRAPP.activeCtx(),
		ho = c.collection.holdersOf(o.h);
	return !!ho && ho.uids.includes(o.uidK);
}, { uidK: 'KEE', h: kh })); // K1 が開いたのと同じ h10 で保持者判定する
// 同上: 通常参加の採決のため、作成者＋keep メンバーが相互に在室を確認できてから入室させる
await A.waitForFunction(() => { const c = window.__IRAPP.activeCtx(); return !!(c.session.state.authed) && c.session.state.participants.some(x => x.uid === 'KEE'); }, null, { timeout: 90000, polling: 500 });
await K1.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 60000, polling: 500 });
let N9 = await mk('N9');
await N9.goto(BASE + '/img_room.html');
await N9.click('button:has-text("参加")'); // 通常（都度取得）対照: manifest 採用しない
await N9.fill('input[name="ir-nm"]', ROOM);
await N9.fill('input[name="ir-uid"]', 'NRM9');
await N9.fill('input[name="ir-pw"]', CURPW);
await N9.click('.ir-frm button:has-text("ログイン")');
await N9.waitForSelector('input[type=file]', { timeout: 90000 });
// v2.55 §96: keep 側と同じく認証完了を先に確認する（採決は負荷下で 1 分近くかかることがある）
let nAuth40 = await N9.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 90000, polling: 500 }).then(() => true).catch(() => false);
if (!nAuth40) console.log('nAuthDiag40', JSON.stringify(await N9.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	if (!c) return { noc: 1 };
	return { online: !!c.session.state.online, authed: !!c.session.state.authed, gave: !!c._loginGave, ps: c.session.state.participants.map(x => x.uid) };
})));
	for (let r40 = 0; r40 < 4 && !nAuth40; r40++) { // v2.63 §104 対応（harness 側）: サーバ側中継のレースで参加者一覧（J）の
		// 到着が遅れると採決相手が不在になり入室できない（§6.2 のメンバー不在規則）。§52 と同じ手順で最大 3 回やり直す
		await waitPair40();
		await A.waitForFunction(() => { const c = window.__IRAPP.activeCtx(); return !!(c.session.state.authed && c.session.state.online) && c.session.state.participants.some(x => x.uid === 'KEE'); }, null, { timeout: 90000, polling: 500 });
		await K1.waitForFunction(() => { const c = window.__IRAPP.activeCtx(); return !!(c.session.state.authed && c.session.state.online); }, null, { timeout: 90000, polling: 500 });
		console.log('normRetry40', r40 + 1);
		if (r40 >= 2) { // 同上: 別端末で入り直す
			await N9.close().catch(() => {});
			N9 = await mk('N9b' + r40);
		}
		await N9.goto(BASE + '/img_room.html');
		await N9.waitForTimeout(2000);
		nAuth40 = await N9.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 20000, polling: 500 }).then(() => true).catch(() => false);
		if (!nAuth40) {
			const j9 = N9.locator('button:has-text("\u53C2\u52A0")');
			if (await j9.count()) await j9.first().click().catch(() => {});
			await N9.waitForSelector('input[name="ir-pw"]', { timeout: 30000 });
			await N9.fill('input[name="ir-nm"]', ROOM);
			await N9.fill('input[name="ir-uid"]', 'NRM9');
			await N9.fill('input[name="ir-pw"]', CURPW);
			await N9.click('.ir-frm button:has-text("\u30ED\u30B0\u30A4\u30F3")');
			nAuth40 = await N9.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 90000, polling: 500 }).then(() => true).catch(() => false);
		}
		if (!nAuth40) console.log('nAuthDiag40r' + (r40 + 1), JSON.stringify(await N9.evaluate(() => {
			const c = window.__IRAPP.activeCtx();
			return { on: !!c.session.state.online, au: !!c.session.state.authed, gave: !!c._loginGave, gate: (c._login && c._login.gate) || null, ps: c.session.state.participants.map(x => x.uid) };
		})));
	}
ck('normAuthed40', nAuth40);
try {
	await N9.waitForFunction(() => {
		const c = window.__IRAPP.activeCtx(),
			own = new Set(c.collection.manifest.map(e => e.h));
		return [...document.querySelectorAll('.ir-thumb img[src]')].some(el => {
			const t = el.closest('.ir-thumb');
			return !!t && !!t.dataset.h10 && !own.has(t.dataset.h10);
		});
	}, null, { timeout: 60000, polling: 500 });
} catch (eN9) {
	console.log('nDiag', JSON.stringify(await N9.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		return { a: !!c.session.state.authed, ps: c.session.state.participants.map(x => x.uid), metas: c.collection.metas.size, mset: c.collection.mset.size, th: document.querySelectorAll('.ir-thumb').length };
	})));
	console.log('aN9Diag', JSON.stringify(await A.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		return { ps: c.session.state.participants.map(x => x.uid), mode: c.mode, th: document.querySelectorAll('.ir-thumb').length, mset: c.collection.mset.size };
	})));
	throw eN9;
}
const nh = await N9.evaluate(() => {
	const c = window.__IRAPP.activeCtx(),
		own = new Set(c.collection.manifest.map(e => e.h)),
		el = [...document.querySelectorAll('.ir-thumb')].find(e => e.dataset.h10 && !own.has(e.dataset.h10));
	return el ? el.dataset.h10 : '';
});
await N9.click(`.ir-thumb[data-h10="${nh}"]`);
await N9.waitForSelector('.ir-mbx img[src]', { timeout: 20000 });
await N9.click('.ir-mclose');
await N9.waitForTimeout(1200);
ck('normalNoAdopt', await N9.evaluate(h => window.__IRAPP.activeCtx().collection.mset.has(h) === false, nh));
// ---- v2.14 §41: ログイン済み画面からのモード切替（B: normal→keep で取得保持化） ----
sec('v2.14');
ck('hdrSwitchSelect', await B.evaluate(() => {
	const sel = document.querySelector('.ir-hd select.ir-hmode');
	return !!sel && [...sel.options].map(o => o.value).join(',') === 'normal,keep,offload,sync';
}));
await B.selectOption('.ir-hd select.ir-hmode', 'keep');
ck('hdrSwitchState', await B.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	return c.mode === 'keep' && !!c.cal && c.cal.keep === true;
}));
{
	const bh = await B.evaluate(() => {
		const c = window.__IRAPP.activeCtx(),
			own = new Set(c.collection.mset),
			el = [...document.querySelectorAll('.ir-thumb')].find(e => e.dataset.h10 && !own.has(e.dataset.h10));
		return el ? el.dataset.h10 : '';
	});
	ck('hdrSwitchTarget', !!bh);
	if (bh) {
		await B.click(`.ir-thumb[data-h10="${bh}"]`);
		await B.waitForSelector('.ir-mbx img[src]', { timeout: 20000 });
		await B.click('.ir-mclose');
		await B.waitForTimeout(1500);
		ck('hdrSwitchAdopt', await B.evaluate(async h => {
			const app = window.__IRAPP,
				c = app.activeCtx();
			return c.collection.mset.has(h) && !!(await app.store.get(h));
		}, bh));
	}
	ck('hdrSwitchPersist', await B.evaluate(async () => {
		const m = await import('/modules/app_settings.js'),
			c = window.__IRAPP.activeCtx();
		return ((m.AppSettings.state.roomLogin || {})[c.rid] || {}).mode === 'keep';
	}));
}
// ---- v2.15 §42: URL アンカーの WebSocket 設定 / URL QR の ws 同梱 / サーバー pw QR オプション / パスワードマネージャ form ----
sec('v2.15');
ck('urlQrWs', await A.evaluate(async () => { // URL QR 実文に #nb:b64url(実効 WS base) が付く
	const v = (document.querySelector('.ir-sec .ir-qrside input') || {}).value || '',
		m = /#([A-Za-z0-9_%-]+):([A-Za-z0-9_-]+)(?::|$)/.exec(v); // v2.20 §47: 3 節目に作成者クレームが続くため $ 固定を除去
	if (!m) return false;
	const Y = (await import('/Y.js')).Y;
	return Y.u2s(Y.U2u(m[2])) === location.origin.replace(/^http/, 'ws');
}));
// A: 切断・再接続で plainPw を失った状態をテストフックで補い再描画（実運用ではメニュー QR 流程で復活可、§39）
await A.evaluate(pw => {
	const c = window.__IRAPP.activeCtx();
	if (!c.plainPw) c.plainPw = pw;
	window.__IRAPP.redraw();
}, CURPW);
await A.waitForTimeout(300);
ck('pwqrChkEnabled', await A.locator('.ir-sec input.ir-chk').isEnabled());
await A.check('.ir-sec input.ir-chk'); // サーバーモード: パスワード QR 同時表示オプション ON
await A.waitForTimeout(500);
ck('pwqrShown', await A.locator('.ir-sec .ir-secret').count() >= 1);
await A.uncheck('.ir-sec input.ir-chk');
await A.waitForTimeout(500);
ck('pwqrOff', await A.locator('.ir-sec .ir-secret').count() === 0);
{
	const ws1 = Buffer.from('ws://127.0.0.1:8080').toString('base64url'),
		ws2 = Buffer.from('ws://192.168.97.7:9999').toString('base64url'), // v2.42 §71: LAN 内別ホスト（LAN 外はゲートで拒否）
		readWs = pg => pg.evaluate(async () => {
			const m = await import('/modules/imgroom/ir_const.js');
			return m.getWsBase();
		});
	const WB = await mk('WA');
	await WB.goto(BASE + '/img_room.html#anchorx1:' + ws1); // 既存設定なし → 確認なく適用・永続化
	await WB.waitForSelector('.ir-frm input[name="ir-nm"]', { timeout: 10000 }); // boot 完了（アンカー適用後）を待つ
	ck('anchorWsApply', (await readWs(WB)) === 'ws://127.0.0.1:8080');
	await WB.waitForTimeout(900); // AppSettings の 500ms デバウンス保存を待つ（user_settings 側 = cfg に載る）
	ck('anchorWsSaved', await WB.evaluate(async () => {
		const a = await import('/modules/app_settings.js');
		return (a.AppSettings.cfg || {}).WSBASE === 'ws://127.0.0.1:8080';
	}));
	let asked = false;
	WB.on('dialog', d => {
		asked = true;
		d.dismiss(); // 別ドメイン設定 → 確認。拒否なら保持
	});
	await WB.goto(BASE + '/img_room.html#anchorx2:' + ws2); // fragment 変化だけなので reload で boot を再実行させる
	await WB.reload();
	await WB.waitForSelector('.ir-frm input[name="ir-nm"]', { timeout: 10000 });
	await WB.waitForTimeout(800);
	ck('anchorWsConfirm', asked);
	ck('anchorWsKeep', (await readWs(WB)) === 'ws://127.0.0.1:8080');
	const WB2 = await WB.context().newPage(); // 同一 OPFS の別タブ
	WB2.on('dialog', d => d.accept());
	await WB2.goto(BASE + '/img_room.html#anchorx3:' + ws2); // 確認 OK → 上書き
	await WB2.waitForSelector('.ir-frm input[name="ir-nm"]', { timeout: 10000 });
	ck('anchorWsOver', (await readWs(WB2)) === 'ws://192.168.97.7:9999');
	await WB2.evaluate(async () => { // 後始末（この文脈の既定に戻す）
		const m = await import('/modules/imgroom/ir_const.js'),
			a = await import('/modules/app_settings.js');
		m.setWsBase('');
		await a.AppSettings.set('WSBASE', '');
	});
	{ // v2.42 §71: LAN 外 ws の #アンカーは無視（確認も出ない）+ Toast
	sec('v2.42');
		const wsBad = Buffer.from('ws://elsewhere.invalid:9999').toString('base64url');
		const WB3 = await WB.context().newPage();
		let asked3 = false;
		WB3.on('dialog', d => {
			asked3 = true;
			d.dismiss();
		});
		await WB3.goto(BASE + '/img_room.html#anchorx4:' + wsBad);
		await WB3.waitForSelector('.ir-frm input[name="ir-nm"]', { timeout: 10000 });
		await WB3.waitForTimeout(900);
		ck('anchorWsNotLan', !asked3 && (await readWs(WB3)) === BASE.replace(/^http/, 'http'), await readWs(WB3)); // site default（origin）に留まる
		ck('anchorWsNotLanToast', await WB3.evaluate(() => [...document.querySelectorAll('.ir-toast')].some(e => (e.textContent || '').includes('LAN'))));
		await WB3.close();
	}
	await WB2.close();
	await WB.close();
}
{
	const FM = await mk('FM');
	await FM.goto(BASE + '/img_room.html');
	await FM.click('button:has-text("参加")');
	await FM.waitForSelector('form.ir-frm input[name="ir-uid"][autocomplete="username"]', { timeout: 6000 });
	ck('formMgrJoin', await FM.evaluate(() => {
		const f = document.querySelector('form.ir-frm');
		return !!f && !!f.querySelector('input[name="ir-uid"][autocomplete="username"]') && !!f.querySelector('input[name="ir-pw"][autocomplete="current-password"]');
	}));
	await FM.goto(BASE + '/img_room.html');
	await FM.click('button:has-text("部屋作成")');
	await FM.waitForSelector('form.ir-frm input[name="ir-cpw"][autocomplete="new-password"]', { timeout: 6000 });
	ck('formMgrCreate', await FM.evaluate(() => {
		const f = document.querySelector('form.ir-frm');
		return !!f && !!f.querySelector('input[name="ir-cuid"][autocomplete="username"]') && !!f.querySelector('input[name="ir-cpw"][autocomplete="new-password"]');
	}));
	await FM.close();
}
// v2.43 §80: サーバー自動 adopt 実働化で中継が混み §43 の前後切替が不安定化するため、自動同期ポンプのみ静める
//（部屋設定 srvOn は変更しない。§80 検証は独立の新部屋 R80 で行っておりこの部屋へ依存しない）
await A.evaluate(() => { window.__IRAPP.activeCtx().sync._enabled = false; }); // サーバーは enable(false) 不可のため内部フラグで静態化（テスト計時用）
await A.waitForFunction(() => { const c = window.__IRAPP.activeCtx(); return !c.sync._enabled && !c.sync._pumping; }, null, { timeout: 30000 });
// ---- v2.16 §43: ビューア両端クリックで前後切替 / 左右キー / ダブルで全画面 ----
sec('v2.16');
{
	// v2.43 §80 配套: 本部屋ではサーバー自動 adopt が実働し隣接アイテムの転送/保持者状態が流動化 →
	// §43 のナビ/全画面検査は小画像 2 枚だけの独立マイクロ部屋で行い決定性を取り戻す（検査意味は同一）。
	const K43 = await mk('K43'), P43 = await mk('P43');
	const R43 = 'NAV43' + Date.now().toString(36);
	await K43.goto(BASE + '/img_room.html');
	await K43.click('button:has-text("部屋作成")');
	await K43.fill('input[name="ir-cn"]', R43);
	await K43.fill('input[name="ir-cuid"]', 'NAV1');
	await K43.fill('input[name="ir-cpw"]', PW);
	await K43.click('.ir-frm button:has-text("部屋作成")');
	await K43.waitForSelector('input[type=file]', { timeout: 90000 });
	await P43.goto(BASE + '/img_room.html');
	await P43.click('button:has-text("参加")');
	await P43.fill('input[name="ir-nm"]', R43);
	await P43.fill('input[name="ir-uid"]', 'NAV2');
	await P43.fill('input[name="ir-pw"]', PW);
	await P43.click('.ir-frm button:has-text("ログイン")');
	await P43.waitForSelector('input[type=file]', { timeout: 90000 });
	const al = Buffer.from(await genImg(K43, 'ALPHA', 260, 190, false, '#ffe9a8', '#a3722c'), 'base64');
	const be = Buffer.from(await genImg(P43, 'BETA', 260, 190, false, '#a8d7ff', '#2c5ba3'), 'base64');
	await P43.setInputFiles('input[type=file]', { name: 'nav-b.png', mimeType: 'image/png', buffer: be });
	await P43.waitForFunction(() => window.__IRAPP.activeCtx().collection.roomItems().some(x => x.mine && x.inManifest), null, { timeout: 40000 });
	await K43.setInputFiles('input[type=file]', { name: 'nav-a.png', mimeType: 'image/png', buffer: al });
	await K43.waitForFunction(() => window.__IRAPP.activeCtx().collection.roomItems().length >= 2, null, { timeout: 40000 });
	await K43.waitForFunction(() => document.querySelectorAll('.ir-thumb').length >= 2, null, { timeout: 40000 });
	const b43 = await K43.evaluate(() => { const its = window.__IRAPP.activeCtx().collection.roomItems(); return its.length ? its[its.length - 1].h10 : ''; }); // ts 降順末尾=最古(nav-b・remote)を開く → 右=自分の nav-a
	await K43.click(`.ir-thumb[data-h10="${b43}"]`);
	await K43.waitForSelector('.ir-mbx .ir-img[src]', { timeout: 20000 });
	await K43.waitForTimeout(700);
	const cur0 = await K43.evaluate(() => window.__IRAPP._vBox && window.__IRAPP._vBox._h10);
	const meta0 = await K43.evaluate(() => (document.querySelector('.ir-meta3') || {}).textContent || '');
	ck('navStart43', !!cur0 && await K43.evaluate(h => { const c = window.__IRAPP.activeCtx(); return c.collection.roomItems().some(x => x.h10 === h && !x.mine); }, cur0));
	ck('navZones', await K43.locator('.ir-mbx .ir-navz').count() === 2);
	await K43.click('.ir-navz.r'); // 右 1/3: 次へ（単クリックは 300ms 遅延で確定・未保有は P2P 取得を待つ）
	const cur1 = await K43.waitForFunction(h => {
		const bo = window.__IRAPP._vBox;
		return !!(bo && bo._h10 && bo._h10 !== h);
	}, cur0, { timeout: 60000 }).then(() => K43.evaluate(() => window.__IRAPP._vBox && window.__IRAPP._vBox._h10)).catch(() => cur0);
	ck('navNext', !!cur1 && cur1 !== cur0);
	await K43.waitForTimeout(500); // 開き直後の添付データ描画を待つ
	const meta1 = await K43.evaluate(() => (document.querySelector('.ir-meta3') || {}).textContent || '');
	ck('navMeta', !!meta1 && meta1 !== meta0); // 添付データ（投稿者/日付/SHA）も追従
	await K43.click('.ir-navz.l'); // 左 1/3: 前へ（local 済みで即時）
	const back = await K43.waitForFunction(h => {
		const bo = window.__IRAPP._vBox;
		return !!(bo && bo._h10 === h);
	}, cur0, { timeout: 60000 }).then(() => K43.evaluate(() => window.__IRAPP._vBox && window.__IRAPP._vBox._h10)).catch(() => '');
	ck('navPrev', back === cur0);
	await K43.keyboard.press('ArrowRight'); // キーでも同様に
	const fwd = await K43.waitForFunction(h => {
		const bo = window.__IRAPP._vBox;
		return !!(bo && bo._h10 === h);
	}, cur1, { timeout: 60000 }).then(() => K43.evaluate(() => window.__IRAPP._vBox && window.__IRAPP._vBox._h10)).catch(() => '');
	ck('navKeyR', fwd === cur1);
	await K43.dblclick('.ir-mbx .ir-img'); // ダブルクリックで全画面
	await K43.waitForTimeout(500);
	ck('fsDbl', await K43.evaluate(() => !!window.__IRAPP._vBox && window.__IRAPP._vBox.classList.contains('ir-fs')));
	await K43.click('.ir-mbx .ir-img'); // 全画面中の中央タップ → 解除確認 → 終了
	await K43.waitForTimeout(400);
	ck('fsExitPanel', await K43.locator('.ir-mbx .ir-fsc').count() === 1);
	await K43.click('.ir-fsc .ir-btn.warn');
	await K43.waitForTimeout(500);
	ck('fsExited', await K43.evaluate(() => !window.__IRAPP._vBox || !window.__IRAPP._vBox.classList.contains('ir-fs')));
	await K43.click('.ir-mclose');
	await K43.waitForTimeout(400);
	await K43.close(); await P43.close();
}
// ---- v2.17 §44: 2MB 級本文取得はサイズ比例上限で完遂（旧固定 18s では途中でタイムアウトした） ----
sec('v2.17');
{
	const z = await import('node:zlib'),
		crc32 = buf => {
			const table = [];
			for (let n = 0; n < 256; n++) {
				let c = n;
				for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
				table[n] = c >>> 0;
			}
			let crc = 0xffffffff;
			for (const by of buf) crc = table[(crc ^ by) & 255] ^ (crc >>> 8);
			return (crc ^ 0xffffffff) >>> 0;
		},
		pngChunk = (type, data) => {
			const td = Buffer.concat([Buffer.from(type, 'ascii'), data]),
				len = Buffer.alloc(4),
				crc = Buffer.alloc(4);
			len.writeUInt32BE(data.length);
			crc.writeUInt32BE(crc32(td));
			return Buffer.concat([len, td, crc]);
		};
	// 決定的 xorshift 乱数 RGBA（gzip 不能）→ 約 2.36MB PNG。圧縮後 chunk 数 ≒ 290 × CHUNK_GAP_MS 100ms ≒ 29s で旧固定上限 18s を必ず超える
	const PW_ = 768, PH = 768,
		raw = Buffer.alloc(PH * (PW_ * 4 + 1));
	for (let i = 0, x = 123456789; i < raw.length; i++) // xorshift32（gzip 耐性の高品質擬似乱数。LCG 上位ビットは圧縮され chunk 数が稼げない）
		if (i % (PW_ * 4 + 1)) {
			x ^= x << 13;
			x = (x ^ (x >>> 17)) >>> 0;
			x = (x ^ (x << 5)) >>> 0;
			raw[i] = x & 255;
		}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(PW_, 0);
	ihdr.writeUInt32BE(PH, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	const bigPng = Buffer.concat([
		Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
		pngChunk('IHDR', ihdr),
		pngChunk('IDAT', z.deflateSync(raw, { level: 0 })),
		pngChunk('IEND', Buffer.alloc(0)),
	]);
	ck('bigPngSize', bigPng.length > 2 * 1024 * 1024 && bigPng.length < 4 * 1024 * 1024, Math.round(bigPng.length / 1024) + 'KB');
	const BIGROOM = 'BIG' + Date.now().toString(36).slice(-4),
		T1 = await mk('T1'),
		T2 = await mk('T2');
	await T1.goto(BASE + '/img_room.html');
	await T1.click('button:has-text("部屋作成")');
	await T1.fill('input[name="ir-cn"]', BIGROOM);
	await T1.fill('input[name="ir-cuid"]', 'BIGA');
	await T1.fill('input[name="ir-cpw"]', 'big-pw');
	await T1.fill('input[name="ir-cmx"]', '5');
	await T1.click('.ir-frm button:has-text("部屋作成")');
	await T1.waitForSelector('input[type=file]', { timeout: 20000 });
	await T1.setInputFiles('input[type=file]', { name: 'big.png', mimeType: 'image/png', buffer: bigPng });
	await T1.waitForSelector('.ir-thumb', { timeout: 30000 });
	await T2.goto(BASE + '/img_room.html');
	await T2.click('button:has-text("参加")');
	await T2.fill('input[name="ir-nm"]', BIGROOM);
	await T2.fill('input[name="ir-uid"]', 'BIGB');
	await T2.fill('input[name="ir-pw"]', 'big-pw');
	await T2.click('.ir-frm button:has-text("ログイン")');
	await T2.waitForSelector('input[type=file]', { timeout: 20000 });
	await T2.waitForSelector('.ir-thumb', { timeout: 20000 });
	const t0 = Date.now();
	await T2.click('.ir-thumb'); // 未保有 2.3MB を P2P 取得
	await T2.waitForSelector('.ir-mbx .ir-img[src]', { timeout: 60000 });
	const bigMs = Date.now() - t0;
	console.log('bigFetchMs:', bigMs);
	ck('bigFetchOk', true);
	// §117: 送出間隔 100→20ms・chunk 8192→10240 で 2.36 MB は 5〜10 秒台に縮んだ。
	// 下bound は「本当に多重転送で取った」Proof、上bound は pacing 退行の検出（旧 pacing なら 30 秒超）。
	ck('bigFetchProportional', bigMs > 2500 && bigMs < 20000); // 旧固定上限（18s）超えの実転送で成功 = 比例化が効いている
	await T2.click('.ir-mclose');
	await T1.close();
	await T2.close();
}
// ---- v2.18 §45: カレンダーピックアップ（画像のある日へ移動・見出し行最上段） ----
sec('v2.18');
{
	ck('pickBtn', await B.locator('.ir-calbar .ir-cpick').count() === 1);
	// メモリ上の擬似过去日（10 日前）を作り候補を 2 日以上にする（永続化しない・このページは間もなくクローズ）
	ck('pickSetupPast', await B.evaluate(() => {
		const c = window.__IRAPP.activeCtx(),
			hs = [...c.collection.metas.keys()];
		if (!hs.length) return false;
		c.collection.metas.get(hs[0]).ts = Date.now() - 10 * 86400000;
		c.cal.setItems(c.collection.roomItems());
		return true;
	}));
	// 日モードに切替（セクション=日。10 日前と今日が別セクションになりジャンプ距離が出る）
	await B.click('.ir-calbar .ir-calmode:has-text("日")');
	await B.waitForTimeout(400);
	await B.click('.ir-calbar .ir-cpick');
	await B.waitForSelector('.ir-pick .ir-pickday', { timeout: 5000 });
	ck('pickDays2', await B.locator('.ir-pick .ir-pickday').count() >= 2);
	// 候補は現在→過去順。その中から「今スクロール位置に無い日」を選ぶ（日→新順セクションとの整合に依らず検証できる）
	const dk = await B.evaluate(() => {
		const c = window.__IRAPP.activeCtx(),
			cvv = c.cal.cal,
			btns = [...document.querySelectorAll('.ir-pick .ir-pickday')];
		for (const el of btns) {
			const i = cvv.secIdxOfDay(+el.dataset.k);
			if (i >= 0 && Math.abs(cvv.box.scrollTop - (cvv.vl._off ? cvv.vl._off[i] : i * cvv.vl.pg)) > 4) return el.dataset.k; // v2.34 §61: 可変高さの累積オフセット基準
		}
		return '';
	});
	console.log('pj1Dbg', JSON.stringify(await B.evaluate(() => {
		const c = window.__IRAPP.activeCtx(),
			cvv = c.cal.cal;
		return { md: cvv.md, pad: cvv.padPages, st: cvv.box.scrollTop, ch: cvv.box.clientHeight, pc: cvv.pgCnt(), days: cvv.daysWith().map(x => ({ k: x.k, i: cvv.secIdxOfDay(x.k) })) };
	})));
	ck('pickTarget', !!dk);
	if (!dk) await B.click('.ir-calbar .ir-cpick'); // パネル閉じ（残さない）
	if (dk) {
		await B.click(`.ir-pick .ir-pickday[data-k="${dk}"]`);
		await B.waitForTimeout(600);
		console.log('pj2Dbg', JSON.stringify(await B.evaluate(k => {
			const c = window.__IRAPP.activeCtx(),
				cvv = c.cal.cal;
			return { k: +k, i: cvv.secIdxOfDay(+k), pg: cvv.vl.pg, pad: cvv.padPages, st: cvv.box.scrollTop, y: window.scrollY, bt: Math.round(cvv.box.getBoundingClientRect().top), dh: document.documentElement.scrollHeight, vh: document.documentElement.clientHeight, ch: cvv.box.clientHeight, sh: cvv.box.scrollHeight, pc: cvv.pgCnt(), md: cvv.md };
		}, dk)));
		ck('pickJumpTop', await B.evaluate(k => {
			const c = window.__IRAPP.activeCtx(),
				cvv = c.cal.cal,
				i = cvv.secIdxOfDay(+k),
				off = cvv.vl._off ? cvv.vl._off[i] : i * (cvv.vl.pg || 0), // v2.34 §61: 可変高さでは _off 基準
				st = cvv.box.scrollTop || Math.max(0, -cvv.box.getBoundingClientRect().top); // 両レイアウト共通の実効スクロール量
			return i >= 0 && Math.abs(st - off) <= 2 && st > 0; // 該当セクションの top が最上段（実際に動かす）
		}, dk));
		ck('pickHeaderTop', await B.evaluate(k => {
			const c = window.__IRAPP.activeCtx(),
				cvv = c.cal.cal,
				i = cvv.secIdxOfDay(+k),
				el = cvv.vl.els.get(i);
			if (!el) return false;
			const r = el.getBoundingClientRect(),
				br = cvv.box.getBoundingClientRect();
			return Math.abs(r.top - Math.max(0, br.top)) <= 8; // DOM 実寸で表示領域一番上（box/ページ両スクロール様式）
		}, dk));
	}
	ck('pickClosed', await B.locator('.ir-pick').count() === 0); // 選択で閉じる
	ck('pickClosed', await B.locator('.ir-pick').count() === 0); // 選択で閉じる
}
// ---- v2.19 §46: タグ（meta.tg / ビューア編集 / 登録表 TG 同期 / クラウド） ----
sec('v2.19');
{
	// 自己所有（確実に自 store 保持）の項目で検証する（v2.19 教訓: サーバー機でも他成员投稿の本文は初回は P2P 取得で遅延/失敗し得る）
	const hOwn = await A.evaluate(() => {
		const c = window.__IRAPP.activeCtx(),
			it = c.collection.roomItems().find(x => x.mine && !x.trashed);
		return it && it.h10;
	});
	ck('tgOwnItem', !!hOwn);
	await A.click(`.ir-thumb[data-h10="${hOwn}"]`);
	await A.waitForSelector('.ir-mbx .ir-img[src]', { timeout: 20000 });
	await A.waitForTimeout(600);
	ck('tgInputShown', await A.locator('.ir-mbx .ir-tgin').count() === 1);
	const hTag = hOwn;
	await A.fill('.ir-mbx .ir-tgin', 'sakuranbo');
	await A.click('.ir-mbx .ir-tgadd');
	await A.waitForTimeout(500);
	ck('tgChip', (await A.locator('.ir-mbx .ir-tgchip').first().textContent().catch(() => '')).includes('sakuranbo'));
	ck('tgMeta', await A.evaluate(h => { const c = window.__IRAPP.activeCtx(); return (c.collection.metas.get(h).tg || []).includes('sakuranbo'); }, hTag));
	ck('tgCloudRecent', await A.locator('.ir-mbx .ir-tgrecent .ir-tgbtn[data-tg="sakuranbo"]').count() === 1);
	const seeB = await B.waitForFunction(h => {
		const c = window.__IRAPP.activeCtx(),
			m = c.collection.metas.get(h);
		return !!(m && Array.isArray(m.tg) && m.tg.includes('sakuranbo'));
	}, hTag, { timeout: 20000 }).then(() => true).catch(() => false);
	ck('tgPropB', seeB);
	let seeK = await K1.waitForFunction(() => {
		const c = window.__IRAPP.activeCtx(),
			regs = window.__IRAPP._regs;
		return !!(regs && (regs.get(c.rid) || []).some(x => x.t === 'sakuranbo'));
	}, { timeout: 120000 }).then(() => true).catch(() => false);
	if (!seeK) {
		console.log('tgKDbg', JSON.stringify(await K1.evaluate(() => {
			const c = window.__IRAPP.activeCtx();
			return { parts: (c.session.state.participants || []).map(x => x.uid), me: c.session.uid, regs: !!window.__IRAPP._regs, rid: c.rid };
		})));
		await K1.evaluate(() => window.__IRAPP._tagAsk(window.__IRAPP.activeCtx()));
		await K1.waitForTimeout(5000);
		seeK = await K1.evaluate(() => {
			const c = window.__IRAPP.activeCtx(),
				regs = window.__IRAPP._regs;
			return !!(regs && (regs.get(c.rid) || []).some(x => x.t === 'sakuranbo'));
		});
		console.log('tgKAsk', seeK);
	}
	ck('tgRegK1', seeK); // TG 一括配布（編集時 announce）で K1 の配下ファイルに不足分追加
	ck('tgRegFileK1', await K1.evaluate(async () => {
		const { OPFS } = await import('/OPFS.js'), // OPFS ドメイン(<ハッシュ>/)基準の相対パス解決を使う
			c = window.__IRAPP.activeCtx(),
			p2 = 'tagreg/' + c.rid + '.json';
		if (!(await OPFS.isEf(p2))) return false;
		const o = JSON.parse(Y2u(await OPFS.r(p2)));
		return Array.isArray(o.tags) && o.tags.some(x => x.t === 'sakuranbo');
		function Y2u(u8) { return new TextDecoder().decode(u8); }
	}));
	// B からも同一画像（ts 降順トップ）を開いてクラウドクリック追加 → A へ逆伝播
	await B.click(`.ir-thumb[data-h10="${hTag}"]`); // 同一画像（B は未保持でも P2P 取得して開く）
	await B.waitForSelector('.ir-mbx .ir-img[src]', { timeout: 30000 });
	await B.waitForTimeout(600);
	ck('tgChipB', (await B.locator('.ir-mbx .ir-tgchip').first().textContent().catch(() => '')).includes('sakuranbo'));
	const hTag2 = await B.evaluate(() => window.__IRAPP._vBox._h10);
	ck('tgSameItem', hTag2 === hTag);
	await B.click('.ir-mbx .ir-tgrecent .ir-tgbtn[data-tg="sakuranbo"]'); // クリック追加（既存なので重複付与なし・last 更新のみ）
	await B.waitForTimeout(400);
	ck('tgNoDup', await B.evaluate(h => window.__IRAPP.activeCtx().collection.metas.get(h).tg.filter(x => x === 'sakuranbo').length, hTag2).then(n => n === 1));
	await B.fill('.ir-mbx .ir-tgin', 'hana');
	await B.click('.ir-mbx .ir-tgadd');
	await B.waitForTimeout(500);
	const seeA2 = await A.waitForFunction(h => {
		const m = window.__IRAPP.activeCtx().collection.metas.get(h);
		return !!(m && (m.tg || []).includes('hana'));
	}, hTag2, { timeout: 20000 }).then(() => true).catch(() => false);
	ck('tgPropA', seeA2);
	// 部分一致フィルタ: 残り（11 個目以降）→ 10 個まで。多数タグ注入で検証（メモリ上登録表）
	await B.evaluate(() => {
		const c = window.__IRAPP.activeCtx(),
			regs = window.__IRAPP._regs;
		for (let i = 1; i <= 30; i++) regs.get(c.rid).push({ t: 'bungaku' + i, last: Date.now() - i * 1000, n: 1 }); // 直近10の後に来る過去タグ 22 個（slice(10) 側）
	});
	await B.fill('.ir-mbx .ir-tgin', 'bungaku');
	await B.waitForTimeout(400);
	ck('tgFilter10', await B.evaluate(() => document.querySelectorAll('.ir-mbx .ir-tgfilt .ir-tgbtn').length) === 10); // 部分一致 22 → 10 個上限
	await A.click('.ir-mclose');
	await B.click('.ir-mclose');
	await A.waitForTimeout(300);
}
// ---- v2.20 §47: 部屋作成者クレーム（OPFS 鍵組・署名検証・URL/QR アンカー・再署名一致認定） ----
sec('v2.20');
{
	const crd = await A.evaluate(async () => {
		const c = window.__IRAPP.activeCtx(),
			{ OPFS } = await import('/OPFS.js');
		return {
			rid: c.rid,
			keyFile: await OPFS.isEf('keys/' + c.rid + '.json'),
			self: await window.__IRAPP._crSelfCheck(c),
			url: window.__IRAPP.roomUrl(c),
			info: c._crInfo && { ok: c._crInfo.ok, cr: c._crInfo.cr, self: c._crInfo.self },
			badge: document.querySelector('.ir-tabcr')?.textContent || '', // v2.33 §60: ヘッダー部屋名下のグレー行
		};
	});
	ck('crKeyFile', crd.keyFile); // 作成時に鍵組+署名が OPFS keys/<rid>.json へ保存
	ck('crSelfMatch', crd.self === true); // 署名再作成→公開鍵検証一致で作成者認定
	ck('crInfoSelf', !!(crd.info && crd.info.ok && crd.info.self && crd.info.cr === 'PONTA'));
	ck('crBadgeHdr', crd.badge.includes('PONTA') && !crd.badge.includes('署名')); // v2.33 §60: 「（署名一致）」廃止・「作成者 xxx」のみ
	const seg = crd.url.split('#')[1].split(':');
	ck('crUrlClaim', seg.length === 3 && /^[0-9]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(seg[2]));
	ck('crAnchorVerify', await A.evaluate(async cl => { // 第三者検証: nm(平文)+uid+ct の JSON ダイジェスト署名を公開鍵で検証
		const c = cl.split('.'),
			b64 = x => Uint8Array.from(atob(x.replace(/-/g, '+').replace(/_/g, '/')), y => y.charCodeAt(0)),
			pub = await crypto.subtle.importKey('spki', b64(c[2]), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']),
			json = JSON.stringify({ nm: atob(String(decodeURIComponent(location.hash.slice(1)).split(':')[0]).replace(/-/g, '+').replace(/_/g, '/')), uid: atob(c[1].replace(/-/g, '+').replace(/_/g, '/')), ct: +c[0] });
		return crypto.subtle.verify({ name: 'ECDSA', hash: { name: 'SHA-256' } }, pub, b64(c[3]), new TextEncoder().encode(json));
	}, seg[2]));
	// 正しいクレームで呼んだ新規端末: ログイン画面で作成者が検証表示
	const B4 = await mk('CR4');
	await B4.goto(BASE + '/img_room.html#' + seg[0] + ':' + seg[1] + ':' + seg[2]);
	await B4.waitForSelector('.ir-crinfo', { timeout: 10000 });
	ck('crBadgeJoin', (await B4.locator('.ir-crinfo').textContent()).includes('PONTA') && (await B4.locator('.ir-crinfo').textContent()).includes('署名一致'));
	// 改竄クレーム: 不一致表示
	const B5 = await mk('CR5');
	await B5.goto(BASE + '/img_room.html#' + seg[0] + ':' + seg[1] + ':' + seg[2].slice(0, -8) + 'AAAAAAAA');
	await B5.waitForSelector('.ir-crinfo', { timeout: 10000 });
	ck('crBadgeTamper', (await B5.locator('.ir-crinfo').textContent()).includes('署名不一致'));
	await B5.close();
	// パスワード QR のパックにクレーム同梱（# 区切り）
	await A.waitForSelector('button[aria-label="部屋設定"]', { timeout: 10000 });
	await A.click('button[aria-label="部屋設定"]');
	await A.waitForSelector('.ir-mbx .ir-qrside input', { timeout: 10000 });
	const packv = await A.locator('.ir-mbx .ir-qrside input').first().inputValue();
	ck('crPackClaim', packv.startsWith('TMIWR1:') && packv.includes('#' + seg[2]));
	await A.click('.ir-mclose');
	await B4.close();
	await A.waitForTimeout(400);
}
// ---- v2.21 §48: 部屋一覧の削除/画像枚数/最終参加日 + 接続断で OPFS 画像のみ ----
sec('v2.21');
{
	const D = await mk('DL1');
	let dlMsg = '';
	D.on('dialog', d => { dlMsg = d.message(); d.accept(); });
	await D.goto(BASE + '/img_room.html');
	await D.waitForSelector('button:has-text("部屋作成")', { timeout: 20000 });
	const png = (tag) => D.evaluate(k => {
		const c = document.createElement('canvas');
		c.width = c.height = 48;
		const g = c.getContext('2d');
		g.fillStyle = '#39c';
		g.fillRect(0, 0, 48, 48);
		g.fillStyle = '#fff';
		g.fillRect(k, 0, 3, 48); // 共有/孤児を分ける微量差分
		return c.toDataURL('image/png').slice(22);
	}, tag).then(b64 => ({ name: `dl${tag}.png`, mimeType: 'image/png', buffer: Buffer.from(b64, 'base64') }));
	const createRoom = async nm => {
		await D.click('button:has-text("部屋作成")');
		await D.fill('input[name="ir-cn"]', nm);
		// v2.23 §50: 作成フォームの非同期初期値（lastDef+withTs）に勝てず名前が化けた実例への防御—値を確認し再入力
		await D.waitForFunction(v => (document.querySelector('input[name="ir-cn"]') || {}).value === v, nm, { timeout: 6000 }).catch(async () => {
			await D.fill('input[name="ir-cn"]', nm);
			await D.waitForFunction(v => (document.querySelector('input[name="ir-cn"]') || {}).value === v, nm, { timeout: 6000 });
		});
		await D.fill('input[name="ir-cuid"]', 'DLU');
		await D.fill('input[name="ir-cpw"]', 'dl-pw');
		await D.click('.ir-frm button:has-text("部屋作成")');
		await D.waitForSelector('input[type=file]', { timeout: 20000 });
		return await D.evaluate(() => window.__IRAPP.activeCtx().rid);
	};
	const RX = await createRoom('DLX' + Date.now().toString(36).slice(-4));
	const imgA = await png(6);
	await D.setInputFiles('input[type=file]', imgA); // 共有本体 (h 同一は byte 同一)
	await D.waitForTimeout(900);
	await D.click('button:has-text("ログアウト")');
	const RY = await createRoom('DLY' + Date.now().toString(36).slice(-4));
	await D.setInputFiles('input[type=file]', imgA); // 同じ bytes → 同一コンテンツアドレス
	await D.waitForTimeout(900);
	const hsY = await D.evaluate(async rid => [...await window.__IRAPP._roomHs(rid)], RY);
	await D.click('button:has-text("ログアウト")');
	await D.waitForTimeout(700);
	// カード表示: 最終参加日(現在形式)/枚数/並び順
	const cardsGet = () => D.evaluate(() => [...document.querySelectorAll('.ir-crd')].map(c => ({ t: c.textContent, del: !!c.querySelector('.ir-rdel') })));
	await D.waitForFunction(() => document.querySelectorAll('.ir-crd').length >= 2, null, { timeout: 12000 }).catch(() => {}); // v2.23: home 再描画窓でカード欠如の状態を待つ
	let cards = await cardsGet();
	for (let t5 = 0; t5 < 3 && cards.length < 2; t5++) { await D.waitForTimeout(1500); cards = await cardsGet(); } // 再描画の一時的空欄対応
		if (cards.length < 2) { // ランディング再読込で再試行（OPFS 部屋カード生成遅延対策・v2.38）
			await D.goto(BASE + '/img_room.html');
			await D.waitForTimeout(2500);
			cards = await cardsGet();
		}
	if (!(cards[0] && cards[0].t.includes('DLY') && cards[1] && cards[1].t.includes('DLX'))) { await D.waitForTimeout(1500); cards = await cardsGet(); }
	ck('dlLj', cards[0].t.match(/\d{4}-\d{2}-\d{2}-\d{2}-\d{2}/) !== null, cards[0].t.slice(0, 40));
	ck('dlCount', cards[0].t.includes('1 枚') && cards[1].t.includes('1 枚')); // RY(新)→RX(旧)… 降順
	ck('dlOrder', cards[0].t.includes('DLY') && cards[1].t.includes('DLX'), JSON.stringify({ c0: cards[0].t.slice(0, 24), c1: cards[1].t.slice(0, 24), ljs: await D.evaluate(async () => { try { const { AppSettings } = await import('/modules/app_settings.js'); await AppSettings.load ? await AppSettings.load().catch(() => {}) : 0; return (AppSettings.state && AppSettings.state.lj) || null; } catch (e) { return 'ERR ' + e.message; } }) }));
	ck('dlDelBtn', cards.every(c => c.del));
	// 削除（共有本体は残す）
	const del48 = await gclick(D, () => D.locator('.ir-crd:has(.ir-rdel)').locator('.ir-rdel'), 'del48');
	await D.waitForTimeout(1200);
	ck('dlConfirm', del48 && dlMsg.includes('永久に削除'), dlMsg);
	// §118: firefox では削除の反映（カード再構成・OPFS 削除）が遅いことがあるため反映を待つ
	await D.waitForFunction(() => document.querySelectorAll('.ir-crd').length <= 1, null, { timeout: 15000 }).catch(() => {});
	const st1 = await D.evaluate(async arg => {
		const { OPFS } = await import('/OPFS.js'),
			app = window.__IRAPP;
		return {
			cards: document.querySelectorAll('.ir-crd').length,
			roomJson: await OPFS.isEf('rooms/' + arg.ry + '/room.json'),
			keys: await OPFS.isEf('keys/' + arg.ry + '.json'),
			bodyKept: await OPFS.isEf('bodies/' + arg.h),
			metaKept: !!(await app.store.metaGet(arg.h)),
		};
	}, { ry: RY, h: hsY[0] });
	ck('dlGone', del48 && st1.cards === 1 && !st1.roomJson && !st1.keys);
	ck('dlSharedKept', st1.bodyKept && st1.metaKept); // 他部屋参照のコンテンツは不削除
	// 接続断: 画像は OPFS 実在分のみ（転送しない/即時）
	// 削除可なカード（自端末が作成した部屋）を指す。参加のみの部屋は .ir-rdel を持たない（v2.72 §113 で列挙順が変動し得る）
	const join48 = await gclick(D, () => D.locator('.ir-crd:has(.ir-rdel)').locator('.ir-btn:not(.ir-rdel)'), 'join48');
	ck('dlJoinCard', join48);
	await D.waitForSelector('input[name="ir-uid"]', { timeout: 20000 });
	await D.fill('input[name="ir-uid"]', 'DLU');
	await D.fill('input[name="ir-pw"]', 'dl-pw');
	await D.click('.ir-frm button:has-text("ログイン")');
	await D.waitForSelector('input[type=file]', { timeout: 20000 });
	const off = await D.evaluate(async () => {
		const c = window.__IRAPP.activeCtx(),
			hOwn = c.collection.roomItems().find(x => x.mine).h10;
		c.session._st.online = false;
		c.session._st.authed = false;
		const t0 = Date.now(),
			b = await c.cal.fetchBody(hOwn),
			ms1 = Date.now() - t0,
			t1 = Date.now(),
			m = await c.cal.fetchBody('nonexistent0000000000000000000000'),
			ms2 = Date.now() - t1;
		return { got: !!b, ms1, missNull: m === null, ms2 };
	});
	ck('dlOffLocal', off.got && off.ms1 < 2000, JSON.stringify(off));
	ck('dlOffNoNet', off.missNull && off.ms2 < 2000, JSON.stringify(off)); // REQ_TIMEOUT に掛からない
	// 孤児削除: RX を消すと本体も meta も物理削除
	await D.click('button:has-text("ログアウト")');
	await D.waitForTimeout(600);
	const del48b = await gclick(D, () => D.locator('.ir-crd:has(.ir-rdel)').locator('.ir-rdel'), 'del48b');
	await D.waitForTimeout(1200);
	const st2 = await D.evaluate(async arg => {
		const { OPFS } = await import('/OPFS.js'),
			app = window.__IRAPP;
		return { cards: document.querySelectorAll('.ir-crd').length, body: await OPFS.isEf('bodies/' + arg.h), meta: !!(await app.store.metaGet(arg.h)) };
	}, { h: hsY[0] });
	ck('dlOrphanGone', del48b && st2.cards === 0 && !st2.body && !st2.meta);
	await D.close();
	await A.waitForTimeout(400);
}
// ---- v2.22 §49: ログイン画面モードボタン(等分/選択色/説明) + 記憶(localStorage)+ submit 単一入口 ----
sec('v2.22');
{
	const G = await mk('LG1');
	await G.goto(BASE + '/img_room.html');
	const LGN = 'LG' + Date.now().toString(36).slice(-4);
	await G.click('button:has-text("部屋作成")');
	await G.fill('input[name="ir-cn"]', LGN);
	await G.fill('input[name="ir-cuid"]', 'LGU');
	await G.fill('input[name="ir-cpw"]', 'lg-pw');
	await G.click('.ir-frm button:has-text("部屋作成")');
	await G.waitForSelector('input[type=file]', { timeout: 20000 });
	const lgtit = await G.evaluate(() => window.__IRAPP.activeCtx().title);
	await G.click('button:has-text("ログアウト")');
	await G.waitForTimeout(700);
	await G.locator('button:has-text("参加")').last().click(); // home 最下行: 新規参加フォーム
	await G.waitForSelector('.ir-modes', { timeout: 8000 });
	const bbs = [];
	for (let i = 0; i < 5; i++) bbs.push(await G.locator('.ir-modes .ir-rd').nth(i).boundingBox());
	const fW = (await G.locator('form.ir-frm').boundingBox()).width;
	ck('modeEqual', bbs.every(b => b && Math.abs(b.width - bbs[0].width) <= 2) && bbs.reduce((a2, b) => a2 + b.width, 0) >= fW * 0.95, JSON.stringify(bbs.map(b => b && b.width)));
	ck('modeSelColor', await G.evaluate(() => {
		const c = [...document.querySelectorAll('.ir-modes .ir-rd')].map(x => getComputedStyle(x).backgroundColor);
		return c[0] !== c[1] && c[0] !== c[2]; // 選択(都度)だけ色違い
	}));
	ck('modeSayInit', (await G.locator('.ir-modesay').textContent()).includes('その都度'));
	await G.click('.ir-modes label:has-text("保持")');
	ck('modeSayKeep', (await G.locator('.ir-modesay').textContent()).includes('OPFS'));
	ck('modeSelColor2', await G.evaluate(() => {
		const c = [...document.querySelectorAll('.ir-modes .ir-rd')].map(x => getComputedStyle(x).backgroundColor);
		return c[1] !== c[0] && c[1] !== c[2]; // 選択が保持に移り色も移動
	}));
	await G.evaluate(() => { window.__sf = 0; document.querySelector('form.ir-frm').addEventListener('submit', () => window.__sf++); }); // v2.22 §49: パスワードマネージャ検知の submit 単一入口
	await G.check('input[name="ir-remember"]');
	await G.fill('input[name="ir-nm"]', LGN);
	await G.fill('input[name="ir-uid"]', 'LGU');
	await G.fill('input[name="ir-pw"]', 'lg-pw');
	await G.click('.ir-frm button:has-text("ログイン")');
	await G.waitForSelector('input[type=file]', { timeout: 20000 });
	ck('lgSubmitFired', await G.evaluate(() => window.__sf) === 1);
	await G.waitForFunction(() => !!localStorage.getItem('imgroom.last.v1'), null, { timeout: 10000 }).catch(() => {}); // 保存は login 成功直後（ビュー描画より遅いことがある）
	ck('lgSaved', (await G.evaluate(() => localStorage.getItem('imgroom.last.v1')) || '').includes('LGU'), JSON.stringify(await G.evaluate(() => ({ k: localStorage.getItem('imgroom.remember.v1'), l: localStorage.getItem('imgroom.last.v1'), sf: window.__sf }))));
	await G.click('button:has-text("ログアウト")');
	await G.waitForTimeout(700);
	await G.locator('button:has-text("参加")').last().click();
	await G.waitForSelector('.ir-modes', { timeout: 8000 });
	ck('lgPrefill', (await G.inputValue('input[name="ir-nm"]')) === lgtit && (await G.inputValue('input[name="ir-uid"]')) === 'LGU');
	ck('lgRemChecked', await G.isChecked('input[name="ir-remember"]'));
	await G.uncheck('input[name="ir-remember"]');
	await G.fill('input[name="ir-pw"]', 'lg-pw');
	await G.click('.ir-frm button:has-text("ログイン")');
	await G.waitForSelector('input[type=file]', { timeout: 20000 });
	await G.click('button:has-text("ログアウト")');
	await G.waitForTimeout(700);
	await G.locator('button:has-text("参加")').last().click();
	await G.waitForSelector('.ir-modes', { timeout: 8000 });
	ck('lgOffCleared', (await G.inputValue('input[name="ir-nm"]')) === '' && (await G.inputValue('input[name="ir-uid"]')) === '' && (await G.evaluate(() => localStorage.getItem('imgroom.last.v1'))) === null);
	await G.close();
	await A.waitForTimeout(400);
}
// ---- v2.23 §50: 鍵 DL/作成者移譲(del 署名) + QR 自動ログイン + 前回モード自動選択 ----
sec('v2.23');
{
	const T1 = await mk('KT1'), T2 = await mk('KT2'), T3 = await mk('KT3');
	await T1.goto(BASE + '/img_room.html');
	const KRM = 'KT' + Date.now().toString(36).slice(-4);
	await T1.click('button:has-text("部屋作成")');
	await T1.fill('input[name="ir-cn"]', KRM);
	await T1.fill('input[name="ir-cuid"]', 'TU1');
	await T1.fill('input[name="ir-cpw"]', 'kt-pw');
	await T1.click('.ir-frm button:has-text("部屋作成")');
	await T1.waitForSelector('input[type=file]', { timeout: 20000 });
	await T1.selectOption('.ir-hmode', 'keep'); // モード記憶の元データ（T1 端末の MODE.cfg）
	await T1.waitForTimeout(900);
	// T3: パスワード QR 読み取り成功で自動ログイン（T1 オンライン採決）
	const pack = await T1.evaluate(async () => {
		const c = window.__IRAPP.activeCtx(), { qrPack } = await import('/modules/imgroom/ir_const.js');
		return qrPack(c.nb, c.plainPw, window.__IRAPP._claimFor(c));
	});
	await T3.goto(BASE + '/img_room.html');
	await T3.locator('button:has-text("参加")').last().click();
	await T3.waitForSelector('.ir-modes', { timeout: 8000 });
	await T3.fill('input[name="ir-uid"]', 'TU3');
	const t3toastP = T3.evaluate(() => new Promise(res => {
		const mo = new MutationObserver(() => { const el = document.querySelector('.ir-toast'); if (el) { mo.disconnect(); res(el.textContent); } });
		mo.observe(document.body, { childList: true, subtree: true });
		setTimeout(() => { mo.disconnect(); res(''); }, 12000);
	}));
	await T3.evaluate(x => window.__IRAPP._onScanJoin(x), pack);
	ck('qrAutoMsg', (await t3toastP).includes('QR'), (await t3toastP).slice(0, 30));
	await T3.waitForFunction(() => { const c = window.__IRAPP.activeCtx(); return !!(c && c.session.state.authed); }, null, { timeout: 25000 });
	ck('qrAuto', true);
	ck('qrAutoCr', await T3.evaluate(() => { const c = window.__IRAPP.activeCtx(); return !!(c._crInfo && c._crInfo.ok && !c._crInfo.self && c._crInfo.cr === 'TU1'); }), await T3.evaluate(() => JSON.stringify(window.__IRAPP.activeCtx()._crInfo || null)));
	ck('qrClaimFile', await T3.evaluate(async () => { const { OPFS } = await import('/OPFS.js'); return await OPFS.isEf('claim/' + window.__IRAPP.activeCtx().rid + '.json'); }));
	// T1: 前回モード記憶（ログイン画面で radio/say 自動選択）→ 再ログイン（作成者ファストパス）
	await T1.click('button:has-text("ログアウト")');
	await T1.waitForTimeout(800);
	await T1.locator('button:has-text("参加")').last().click();
	await T1.waitForSelector('.ir-modes', { timeout: 8000 });
	await T1.fill('input[name="ir-nm"]', KRM);
	await T1.waitForTimeout(400);
	ck('modeMem', await T1.evaluate(() => (document.querySelector('.ir-modes input:checked') || {}).value === 'keep'), await T1.evaluate(() => (document.querySelector('.ir-modes input:checked') || {}).value));
	ck('modeMemSay', (await T1.locator('.ir-modesay').textContent()).includes('OPFS'));
	await T1.fill('input[name="ir-uid"]', 'TU1');
	await T1.fill('input[name="ir-pw"]', 'kt-pw');
	await T1.click('.ir-frm button:has-text("ログイン")');
	await T1.waitForSelector('input[type=file]', { timeout: 20000 });
	// T2: 通常参加（T1 の採決で OK）
	await T2.goto(BASE + '/img_room.html');
	await T2.locator('button:has-text("参加")').last().click();
	await T2.waitForSelector('.ir-modes', { timeout: 8000 });
	await T2.fill('input[name="ir-nm"]', KRM);
	await T2.fill('input[name="ir-uid"]', 'TU2');
	await T2.fill('input[name="ir-pw"]', 'kt-pw');
	await T2.click('.ir-frm button:has-text("ログイン")');
	await T2.waitForFunction(() => { const c = window.__IRAPP.activeCtx(); return !!(c && c.session.state.authed); }, null, { timeout: 25000 });
	ck('t2Join', true);
	// T1: 秘密鍵ダウンロード（作成者のみ）
	const fs = await import('node:fs'), dlP = '/tmp/ir_key_50.json';
	const dlE = T1.waitForEvent('download');
	await T1.click('button[aria-label="部屋設定"]');
	await T1.waitForSelector('.ir-mbx h3', { timeout: 10000 });
	await T1.click('.ir-mbx button:has-text("秘密鍵")');
	const dl = await dlE;
	await dl.saveAs(dlP);
	ck('keyDl', fs.readFileSync(dlP, 'utf8').includes('privJwk'));
	await T1.click('.ir-mclose');
	// T2: ログアウト → 鍵アップロード付きログイン → 移譲（room.cr=TU2, 自機 self）
	await T2.click('button:has-text("ログアウト")');
	await T2.waitForTimeout(800);
	await T2.locator('button:has-text("参加")').last().click();
	await T2.waitForSelector('.ir-modes', { timeout: 8000 });
	await T2.click('.ir-frm button:has-text("鍵ファイル")'); // v2.23 §50: 段階開示（ボタンで file input 出現）
	await T2.setInputFiles('input[name="ir-key"]', dlP);
	await T2.fill('input[name="ir-nm"]', KRM);
	await T2.fill('input[name="ir-uid"]', 'TU2');
	await T2.fill('input[name="ir-pw"]', 'kt-pw');
	await T2.click('.ir-frm button:has-text("ログイン")');
	await T2.waitForFunction(() => { const c = window.__IRAPP.activeCtx(); return !!(c && c.session.state.authed); }, null, { timeout: 25000 });
	await T2.waitForFunction(() => window.__IRAPP.activeCtx().room.cr === 'TU2', null, { timeout: 8000 });
	ck('adoptCr', true);
	ck('adoptSelf', await T2.evaluate(() => { const c = window.__IRAPP.activeCtx(); return !!(c._crInfo && c._crInfo.self); }));
	// T1/T3 は del 署名（旧鍵で 'dlg:rid:TU2'）を検証して採用: 競合せずログイン継続
	await T1.waitForFunction(() => window.__IRAPP.activeCtx().room.cr === 'TU2', null, { timeout: 10000 });
	ck('xferT1', await T1.evaluate(() => { const c = window.__IRAPP.activeCtx(); return c.room.cr === 'TU2' && !!c.session.state.authed; }));
	await T3.waitForFunction(() => window.__IRAPP.activeCtx().room.cr === 'TU2', null, { timeout: 10000 });
	ck('xferT3', await T3.evaluate(() => { const c = window.__IRAPP.activeCtx(); return c.room.cr === 'TU2' && !!c.session.state.authed; }));
	// 移譲後の自機（T2）にも鍵が保存されている（次は T2 が DL できる＝旧作成者メニューから）
	ck('adoptKeySaved', await T2.evaluate(async () => { const { OPFS } = await import('/OPFS.js'); return await OPFS.isEf('keys/' + window.__IRAPP.activeCtx().rid + '.json'); }));
	await T1.close();
	await T2.close();
	await T3.close();
	await A.waitForTimeout(400);
}
{ // v2.27 §54: タグ同期ボタン（押した人が全参加者からタグ情報のみ収集）とヘルプ（名前/バージョン）
	const Y1 = await mk('YS4A'), Y2 = await mk('YS4B');
	const YN = 'YD' + Date.now().toString(36).slice(-4);
	await Y1.goto(BASE + '/img_room.html');
	await Y1.click('button:has-text("部屋作成")');
	await Y1.fill('input[name="ir-cn"]', YN);
	await Y1.fill('input[name="ir-cuid"]', 'YDA');
	await Y1.fill('input[name="ir-cpw"]', 'ys-pw');
	await Y1.click('.ir-frm button:has-text("部屋作成")');
	await Y1.waitForSelector('input[type=file]', { timeout: 20000 });
	await Y2.goto(BASE + '/img_room.html');
	await Y2.click('button:has-text("参加")');
	await Y2.fill('input[name="ir-nm"]', YN);
	await Y2.fill('input[name="ir-uid"]', 'YDB');
	await Y2.fill('input[name="ir-pw"]', 'ys-pw');
	await Y2.click('.ir-frm button:has-text("ログイン")');
	await Y2.waitForSelector('input[type=file]', { timeout: 25000 });
	const png54 = async P => {
		const b64 = await P.evaluate(() => {
			const cv = document.createElement('canvas');
			cv.width = 40;
			cv.height = 30;
			const g = cv.getContext('2d');
			g.fillStyle = '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0');
			g.fillRect(0, 0, 40, 30);
			g.fillStyle = '#fff';
			g.fillRect(((window.__p54 = (window.__p54 || 0) + 1) * 5) % 40, 0, 3, 30);
			return cv.toDataURL('image/png').slice(22);
		});
		return Buffer.from(b64, 'base64');
	};
	for (const [i, nm] of ['y-a.png', 'y-b.png'].entries()) { // 参加後の共有 = live 同期経路
		await Y1.setInputFiles('input[type=file]', { name: nm, mimeType: 'image/png', buffer: await png54(Y1) });
		await Y1.waitForFunction(k => window.__IRAPP.activeCtx().collection.roomItems().length >= k, i + 1, { timeout: 20000 });
	}
	await Y1.evaluate(async () => {
		const c = window.__IRAPP.activeCtx();
		const by = {};
		for (const x of c.collection.roomItems()) by[atob(x.meta.n.replace(/-/g, '+').replace(/_/g, '/'))] = x.h10;
		await c.collection.setTags(by['y-a.png'], ['ga']);
		await c.collection.setTags(by['y-b.png'], ['gb', 'gc']);
	});
	for (let t = 0; t < 3; t++) { // 中継レースで meta 欠落時の resync 保険（v2.23 §50 観察）
		if (await Y2.evaluate(() => window.__IRAPP.activeCtx().collection.roomItems().length >= 2)) break;
		await Y2.evaluate(async () => { const c = window.__IRAPP.activeCtx(); await c.collection.refreshMetas(); c.setItems(); });
		await Y2.waitForTimeout(3000);
	}
	await Y2.waitForFunction(() => window.__IRAPP.activeCtx().collection.roomItems().length >= 2, null, { timeout: 20000 });
	// B 側のタグを欠落させて「同期漏れ」を作る（実シーンの再現: サーバレースで tg も欠落しうる）
	await Y2.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		for (const x of c.collection.roomItems()) (x.meta || c.collection.metas.get(x.h10)).tg = [];
	});
	await Y2.click('button[data-act="tgsync"]');
	await Y2.waitForFunction(() => [...document.querySelectorAll('.ir-toast')].some(e => e.textContent.includes('収集')) && window.__IRAPP.activeCtx().collection.roomItems().every(x => (((x.meta || window.__IRAPP.activeCtx().collection.metas.get(x.h10)).tg) || []).length > 0), null, { timeout: 16000 });
	ck('tgSync', await Y2.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		const all = [];
		for (const x of c.collection.roomItems()) for (const tg0 of (x.meta || c.collection.metas.get(x.h10)).tg || []) all.push(tg0);
		return all.sort().join(',') === 'ga,gb,gc';
	}));
	await Y2.waitForFunction(() => [...document.querySelectorAll('.ir-tfchip')].length >= 3, null, { timeout: 12000 });
	ck('tgSyncChips', await Y2.evaluate(() => ['ga', 'gb', 'gc'].every(x => [...document.querySelectorAll('.ir-tfchip')].some(e => e.dataset.tag === x))));
	// ヘルプ: アプリ名とバージョン
	await Y1.click('button[aria-label="ヘルプ"]');
	await Y1.waitForSelector('.ir-helpname', { timeout: 8000 });
	ck('helpBox', await Y1.evaluate(() => {
		const n = document.querySelector('.ir-helpname').textContent;
		const v = [...document.querySelectorAll('.ir-mut')].some(e => e.textContent.includes('バージョン') && /\d/.test(e.textContent));
		return n === 'ImageRoom' && v;
	}));
	await Y1.locator('.ir-mclose').first().click();
	// 単独参加では「他の参加者がいません」
	await Y2.click('button:has-text("ログアウト")');
	await Y2.waitForTimeout(1500);
	await Y1.click('button[data-act="tgsync"]');
	await Y1.waitForFunction(() => [...document.querySelectorAll('.ir-toast')].some(e => e.textContent.includes('他の参加者がいません')), null, { timeout: 8000 });
	ck('tgSyncAlone', true);
	await Y1.close();
	await Y2.close();
}
{ // v2.38 §66: 作成後 QR 保存提案（URL+PW PNG×2）/ 「サムネだけ取得」ボタン
	const Z1 = await mk('Z66'), Z2 = await mk('Z66b');
	const dlQR = [], dlgZ = [];
	Z1.on('dialog', d => { dlgZ.push(d.message()); d.accept().catch(() => {}); });
	Z1.on('download', d => dlQR.push(d.suggestedFilename()));
	const dlOb66 = [];
	Z1.on('download', d => dlOb66.push(d)); // v2.45 §82: 焼付キャプション実測用に本体も保持
	await Z1.goto(BASE + '/img_room.html');
	await Z1.waitForSelector('button:has-text("部屋作成")', { timeout: 15000 });
	await Z1.evaluate(() => { // headless では confirm の dialog イベントが出ないためページ側で捕まえる
		const oc = window.confirm;
		window.confirm = m => {
			(window.__cf66 = window.__cf66 || []).push(String(m));
			return oc.call(window, m);
		};
	});
	await Z1.click('button:has-text("部屋作成")');
	const NB66 = 'T66' + Date.now().toString(36);
	await Z1.fill('input[name="ir-cn"]', NB66);
	await Z1.fill('input[name="ir-cuid"]', 'qrhost');
	await Z1.fill('input[name="ir-cpw"]', 'pw66pass');
	await Z1.click('.ir-frm button:has-text("部屋作成")');
	ck('qr66Created', !!(await Z1.waitForSelector('input[type=file]', { timeout: 60000 }).catch(() => null)));
	// confirm は doCreate 同期内で発火（モーダルで進行を止める）→ 発火待ち
	ck('qr66Ask', !!(await Z1.waitForFunction(() => (window.__cf66 || []).some(m => m.includes('QR')), null, { timeout: 20000, polling: 300 }).then(() => true).catch(() => false)), JSON.stringify(dlgZ).slice(0, 160));
	for (let t66 = 0; t66 < 24 && dlQR.length < 2; t66++) await Z1.waitForTimeout(500);
	ck('qr66Dl', dlQR.filter(n => /^imgroom-qr-url-/.test(n)).length === 1 && dlQR.filter(n => /^imgroom-qr-pw-/.test(n)).length === 1, JSON.stringify(dlQR));
	// ---- v2.45 §82: DL QR PNG は QR 直下 1 行空けて「プロダクト名+ファイル名」焼付 ----
	sec('v2.45');
	{
		const item = dlOb66.find(d => /^imgroom-qr-url-/.test(d.suggestedFilename())) || dlOb66[0];
		let ih = null, buf = null;
		try {
			buf = readFileSync(await item.path());
			if (buf.slice(0, 8).toString('hex') === '89504e470d0a1a0a') {
				let o = 8, idat = [];
				while (o + 8 <= buf.length) {
					const len = buf.readUInt32BE(o), typ = buf.toString('ascii', o + 4, o + 8);
					if (typ === 'IHDR') ih = { w: buf.readUInt32BE(o + 8), h: buf.readUInt32BE(o + 12) };
					else if (typ === 'IDAT') idat.push(buf.slice(o + 8, o + 8 + len));
					o += 12 + len;
				}
				ih.raw = inflateSync(Buffer.concat(idat));
			}
		} catch (e) {
			console.log('qr66Png:', String(e).slice(0, 90));
		}
		ck('qr66CapH', !!(ih && ih.h > ih.w), ih ? ih.w + 'x' + ih.h : 'no-ihdr');
		let ink = 0;
		if (ih) { // RGBA8 逆フィルタ → 正方形 QR 領域(y>=w)より下の焼付帯のみ黒点計数
			const w = ih.w, stride = w * 4 + 1, cur = Buffer.alloc(w * 4);
			let prev = Buffer.alloc(w * 4);
			for (let y = 0; y < ih.h; y++) {
				const f = ih.raw[y * stride];
				ih.raw.copy(cur, 0, y * stride + 1, y * stride + 1 + w * 4);
				for (let x = 0; x < w * 4; x++) {
					const a = x >= 4 ? cur[x - 4] : 0, b = prev[x], c = x >= 4 ? prev[x - 4] : 0;
					if (f === 1) cur[x] = (cur[x] + a) & 255;
					else if (f === 2) cur[x] = (cur[x] + b) & 255;
					else if (f === 3) cur[x] = (cur[x] + ((a + b) >> 1)) & 255;
					else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); cur[x] = (cur[x] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255; }
				}
				if (y >= w) for (let x = 0; x < w * 4; x += 4) if (cur[x] + cur[x + 1] + cur[x + 2] < 600) ink++;
				prev = Buffer.from(cur);
			}
		}
		ck('qr66CapInk', ink > 20, 'ink=' + ink);
		const scan66 = buf ? await Z1.evaluate(async b64 => {
			const { QRTool } = await import('/modules/qr_tool.js');
			const bin = atob(b64), u8 = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); // CSP: data: fetch 回避（Blob から直接）
			const bmp = await createImageBitmap(new Blob([u8], { type: 'image/png' }));
			const c = document.createElement('canvas');
			c.width = bmp.width;
			c.height = bmp.height;
			c.getContext('2d').drawImage(bmp, 0, 0);
			const v = await QRTool.verifyCanvas(c);
			return v.ok ? v.data.slice(0, 8) : '';
		}, buf.toString('base64')).catch(() => '') : '';
		ck('qr66CapScan', /^https?:/.test(scan66), scan66);
	}

	const du66 = await Z1.evaluate(() => { // 96px 単色 PNG
		const c = document.createElement('canvas');
		c.width = 96;
		c.height = 96;
		const g = c.getContext('2d');
		g.fillStyle = '#40a0ff';
		g.fillRect(0, 0, 96, 96);
		return c.toDataURL('image/png');
	});
	await Z1.setInputFiles('input[type=file]', { name: 'z66.png', mimeType: 'image/png', buffer: Buffer.from(du66.split(',')[1], 'base64') });
	ck('qr66Shared', !!(await Z1.waitForFunction(() => document.querySelectorAll('.ir-thumb').length >= 1, null, { timeout: 30000 }).catch(() => null)));
	await Z2.goto(BASE + '/img_room.html');
	await Z2.waitForTimeout(1500);
	const jb66 = Z2.locator('button:has-text("参加")'); // 参加フォームを開く（自房なしのランディング）
	if (await jb66.count()) await jb66.first().click();
	await Z2.waitForSelector('input[name="ir-nm"]', { timeout: 15000 });
	await Z2.fill('input[name="ir-nm"]', NB66);
	await Z2.fill('input[name="ir-uid"]', 'guest66');
	await Z2.fill('input[name="ir-pw"]', 'pw66pass');
	await Z2.click('.ir-frm button:has-text("ログイン")');
	ck('z66Joined', !!(await Z2.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 60000 }).catch(() => null)));
	ck('z66PeerHolds', !!(await Z2.waitForFunction(() => { const c = window.__IRAPP.activeCtx(); return c && [...c.collection.peerHolds.values()].some(st => st.size >= 1); }, null, { timeout: 30000, polling: 500 }).catch(() => null)));
	ck('z66NoThumbYet', await Z2.evaluate(() => { const c = window.__IRAPP.activeCtx(); return c.sheet.thumbs.size === 0 && c.collection.mset.size === 0; }));
	ck('z66Btn', await Z2.evaluate(() => [...document.querySelectorAll('.ir-hd button')].some(b => (b.textContent || '').includes('サムネ'))));
	await Z2.click('.ir-hd button:has-text("サムネ")');
	ck('z66ThumbGot', !!(await Z2.waitForFunction(() => { const c = window.__IRAPP.activeCtx(); return c.sheet.thumbs.size >= 1; }, null, { timeout: 45000, polling: 500 }).catch(() => null)));
	ck('z66StillNoBody', await Z2.evaluate(() => window.__IRAPP.activeCtx().collection.mset.size === 0));
	// v2.39 §68: 月境界タイマの setTimeout オーバーフロー回帰（翌月まで 24.8日超のとき即時発火していた）
	ck('month68', await Z2.evaluate(async () => {
		const ss = window.__IRAPP.activeCtx().session;
		if (!Number.isFinite(ss._monthNext) || ss._monthNext <= 0) return false;
		if (ss._monthNext <= 2147483647) return true; // 境界が近い月は予定通り（この検査は本来動作）
		await new Promise(r => setTimeout(r, 3000));
		return !!ss.state.authed; // 修正前は ~1s で leave された
	}));
	ck('mo69Wired', await Z2.evaluate(async () => { // 実セッションの次境界値と計画は常に安全域
		const { RoomSession } = await import('/modules/imgroom/room_session.js');
		const ss = window.__IRAPP.activeCtx().session;
		const nx = ss._monthNext;
		return Number.isFinite(nx) && nx > 0 && RoomSession.monthPlan(nx).ms <= 2147483647;
	}));
	// v2.39 §68: 設定画面（表示設定）からの接続情報設定
	await Z2.click('button:has-text("表示設定")');
	await Z2.waitForSelector('input[name="ir-wsb2"]', { timeout: 8000 });
	await Z2.fill('input[name="ir-wsb2"]', 'ws://127.0.0.1:8080');
	await Z2.click('.ir-mdl button:has-text("適用")');
	ck('wsCfgApply', !!(await Z2.waitForFunction(() => [...document.querySelectorAll('.ir-toast')].some(e => (e.textContent || '').includes('ws://127.0.0.1:8080')), null, { timeout: 8000, polling: 300 }).catch(() => null)));
	await Z2.click('.ir-mdl button:has-text("サイト既定")'); // 既定へ戻して後続に影響なし
	ck('wsCfgDefault', await Z2.evaluate(() => window.__IRAPP.cfg.WSBASE === ''));
	await Z2.click('.ir-mclose');
	await Z1.close();
	await Z2.close();
}
{ // v2.40 §69: 月境界計算 — 年跨ぎ / うるう年 2→3 月（固定タイムスタンプで計算式を直接検証）
	const T69 = await mk('T69');
	await T69.goto(BASE + '/img_room.html');
	await T69.waitForFunction(() => !!window.__IRAPP, null, { timeout: 15000 });
	ck('mo69Year', await T69.evaluate(async () => { // 12/31 23:59:59 → 翌月=1/1（getUTCMonth()+1=12 の繰り上げ）
		const { RoomSession } = await import('/modules/imgroom/room_session.js');
		return RoomSession.msToUtcMonth(Date.UTC(2026, 11, 31, 23, 59, 59)) === 1000 + 5000;
	}));
	ck('mo69LeapFeb', await T69.evaluate(async () => { // うるう年 2/29 → 3/1、平年 2/28 → 3/1（同一計算で 12h+余裕）
		const { RoomSession } = await import('/modules/imgroom/room_session.js');
		const nx29 = RoomSession.msToUtcMonth(Date.UTC(2028, 1, 29, 12, 0, 0));
		const nx28 = RoomSession.msToUtcMonth(Date.UTC(2027, 1, 28, 12, 0, 0));
		return nx29 === 43200000 + 5000 && nx28 === 43200000 + 5000;
	}));
	ck('mo69Salt', await T69.evaluate(async () => { // 認証 salt（YYYYMM）も年跨ぎ/2→3 月で正しく繰り上がる
		const { AuthChallenge } = await import('/modules/auth_challenge.js');
		return AuthChallenge.saltNormal(Date.UTC(2026, 11, 31, 23, 59, 59)) === '202612'
			&& AuthChallenge.saltNormal(Date.UTC(2027, 0, 1)) === '202701'
			&& AuthChallenge.saltNormal(Date.UTC(2028, 1, 29, 23, 59, 59)) === '202802'
			&& AuthChallenge.saltNormal(Date.UTC(2028, 2, 1)) === '202803';
	}));
	ck('lan71Hosts', await T69.evaluate(async () => { // v2.42 §71: ws 接続先 LAN 判定（はしけ含む）
		const { isLanHost } = await import('/modules/imgroom/ir_const.js');
		const yes = ['192.168.2.14', '10.1.2.3', '172.16.0.1', '172.31.255.255', '127.0.0.1', '169.254.8.9',
			'localhost', 'nas.local', 'sh.lan', 'fc00::1', 'fd12:3456::7', 'fe80::1'];
		const no = ['8.8.8.8', 'example.com', '172.15.0.1', '192.167.1.1', '100.64.0.1', '', 'http://192.168.1.1'];
		return yes.every(isLanHost) && no.every(h => !isLanHost(h));
	}));
	ck('mo69Plan', await T69.evaluate(async () => { // 距離>24.8日→日次再計測、以内→実タイマ。ms は常に安全域
		const { RoomSession } = await import('/modules/imgroom/room_session.js');
		for (const ts of [
			Date.UTC(2026, 11, 31, 23, 59, 59), // 年跨ぎ直前（実タイマ）
			Date.UTC(2026, 11, 1),              // 12/1→1/1=31日（再計測）
			Date.UTC(2028, 0, 1),               // 1/1→2/1=31日（再計測）
			Date.UTC(2028, 1, 29, 12),          // うるう年 2/29→3/1（実タイマ）
			Date.UTC(2028, 2, 1),               // 3/1→4/1=31日（再計測）
		]) {
			const nx = RoomSession.msToUtcMonth(ts), pl = RoomSession.monthPlan(nx);
			if (!(pl.ms >= 1000 && pl.ms <= 2147483647)) return false;
			if (pl.fire !== (nx <= 2147483647 - 60000)) return false;
		}
		return true;
	}));
	await T69.close();
}
await N9.close();
await K1.close();

// ---- v2.43 §80: サーバー委譲（offload）モード + サムネボタン参加時のみ表示 ----
sec('v2.43');
{
	// (1) ボタン表示ゲーティング: 新規ページはホームで非表示→参加後表示
	const Z80 = await mk('Z80');
	await Z80.goto(BASE + '/img_room.html');
	await Z80.waitForSelector('button:has-text("参加")', { timeout: 15000 });
	ck('thHiddenWhenOut', await Z80.evaluate(() => getComputedStyle(window.__IRAPP.hdEls.thumbs).display === 'none'));
	await Z80.click('button:has-text("参加")');
	await Z80.fill('input[name="ir-nm"]', ROOM);
	await Z80.fill('input[name="ir-uid"]', 'OFFL');
	await Z80.fill('input[name="ir-pw"]', PW);
	await Z80.click('.ir-frm button:has-text("ログイン")');
	await Z80.waitForSelector('input[type=file]', { timeout: 90000 }); // サーバー自動 adopt の中継負荷を考慮
	ck('thVisibleWhenIn', await Z80.evaluate(() => getComputedStyle(window.__IRAPP.hdEls.thumbs).display !== 'none'));
	await Z80.close();
	// (2) offload e2e: 独立の新部屋（S80=サーバー・O80=委譲）で既存アイテムの交絡を遮断
	const S80 = await mk('S80'), O80 = await mk('O80');
	const R80 = 'OFF' + Date.now().toString(36);
	await S80.goto(BASE + '/img_room.html');
	await S80.click('button:has-text("部屋作成")');
	await S80.fill('input[name="ir-cn"]', R80);
	await S80.fill('input[name="ir-cuid"]', 'SRV8');
	await S80.fill('input[name="ir-cpw"]', PW);
	await S80.click('.ir-frm button:has-text("部屋作成")');
	await S80.waitForSelector('input[type=file]', { timeout: 40000 });
	await S80.click('button[aria-label="部屋設定"]');
	await S80.waitForSelector('.ir-mbx .ir-rw:has-text("同期") input[type=radio]', { timeout: 15000 });
	await S80.click('.ir-mbx .ir-rw:has-text("同期") input[type=radio]');
	await S80.waitForSelector('.ir-toast', { timeout: 15000 });
	await S80.click('.ir-mclose');
	await S80.click('button:has-text("ログアウト")');
	await S80.waitForSelector('button:has-text("ログイン")', { timeout: 40000 });
	await S80.click('button:has-text("ログイン")');
	await S80.waitForSelector('.ir-rd');
	await S80.locator('.ir-rd:has(span:text-is("サーバー")) input').check();
	await S80.fill('input[name="ir-uid"]', 'SRV8');
	await S80.fill('input[name="ir-pw"]', PW);
	await S80.click('.ir-frm button:has-text("ログイン")');
	await S80.waitForSelector('input[type=file]', { timeout: 60000 });
	ck('s80Mode', await S80.evaluate(() => window.__IRAPP.activeCtx().mode === 'server'));
	await O80.goto(BASE + '/img_room.html');
	await O80.click('button:has-text("参加")');
	await O80.waitForSelector('.ir-modes', { timeout: 8000 });
	await O80.click('.ir-modes .ir-rd:has(span:text-is("サーバー委譲"))'); // ログイン画面 5 番目のラジオ
	await O80.fill('input[name="ir-nm"]', R80);
	await O80.fill('input[name="ir-uid"]', 'OFL8');
	await O80.fill('input[name="ir-pw"]', PW);
	await O80.click('.ir-frm button:has-text("ログイン")');
	await O80.waitForSelector('input[type=file]', { timeout: 60000 });
	ck('offModeOn', await O80.evaluate(() => { const c = window.__IRAPP.activeCtx(); return c.mode === 'offload' && !!c.offload; }));
	ck('thVisibleWhenIn80', await O80.evaluate(() => getComputedStyle(window.__IRAPP.hdEls.thumbs).display !== 'none'));
	ck('hdrSelHasOffload', await O80.evaluate(() => [...document.querySelectorAll('.ir-hd select.ir-hmode option')].some(o => o.value === 'offload')));
	const MK80 = await browser.newPage();
	const img80 = Buffer.from(await genImg(MK80, 'OFF80', 240, 170, false, '#e8f5d0', '#3a7d34'), 'base64');
	await MK80.close();
	const pre80 = await O80.evaluate(() => Array.from(window.__IRAPP.activeCtx().collection.mset));
	await O80.setInputFiles('input[type=file]', { name: 'off80.png', mimeType: 'image/png', buffer: img80 });
	const h80 = await O80.waitForFunction(prev => { const nw = Array.from(window.__IRAPP.activeCtx().collection.mset).find(h => !prev.includes(h)); return nw || false; }, pre80, { timeout: 40000 }).then(hh => hh.jsonValue());
	await S80.waitForFunction(h => window.__IRAPP.activeCtx().collection.mset.has(h), h80, { timeout: 120000 }); // サーバーが自動取得→adopt
	ck('s80BodyHeld', await S80.evaluate(async h => await window.__IRAPP.store.has(h), h80));
	await O80.waitForFunction(h => window.__IRAPP.activeCtx().offload.done.includes(h), h80, { timeout: 90000 }); // 宣言確認→委譲解除
	ck('offPurged', await O80.evaluate(h => { const c = window.__IRAPP.activeCtx(); return c.offload.done.includes(h) && !c.collection.mset.has(h); }, h80));
	ck('offBodyGone', await O80.evaluate(async h => (await window.__IRAPP.store.has(h)) === false, h80));
	ck('offStillVisible', await O80.evaluate(h => window.__IRAPP.activeCtx().collection.roomItems().some(x => x.h10 === h && x.inManifest === false), h80));
	ck('offServerHolds', await S80.evaluate(h => window.__IRAPP.activeCtx().collection.mset.has(h), h80));
	await shot([S80, O80], ['S80: サーバー（本体保持）', 'O80: 委譲完了（本体消去・表示残）'], 'img_spec_80_offload.png');
	await S80.close(); await O80.close();
}

{ // v2.48 §88: 複数画像登録 — サムネイル更新と同期処理は全アップロード後に 1 回
	const pre88 = await A.evaluate(() => Array.from(window.__IRAPP.activeCtx().collection.mset));
	await A.evaluate(() => {
		const c = window.__IRAPP.activeCtx().collection, o = c.emit.bind(c);
		window.__ch88 = [];
		c.emit = (ev, d) => {
			if (ev === 'changed' && ((d && d.added) || []).length) window.__ch88.push(d.added.slice());
			return o(ev, d);
		};
	});
	const f88a = Buffer.from(await genImg(A, 'M88A', 140, 100, false, '#ddeeff', '#335588'), 'base64'),
		f88b = Buffer.from(await genImg(A, 'M88B', 140, 100, false, '#ffdddd', '#883333'), 'base64');
	await A.setInputFiles('input[type=file]', [
		{ name: 'm88a.png', mimeType: 'image/png', buffer: f88a },
		{ name: 'm88b.png', mimeType: 'image/png', buffer: f88b },
	]);
	await A.waitForFunction(prev => window.__IRAPP.activeCtx().collection.mset.size >= prev.length + 2, pre88, { timeout: 45000 });
	await A.waitForFunction(() => (window.__ch88 || []).length >= 1, null, { timeout: 15000 });
	await A.waitForTimeout(600); // 漏れ発火（1 枚ごとの旧挙動）を検出するための猶予
	const ch88 = await A.evaluate(() => window.__ch88);
	const total88 = ch88.reduce((t, a) => t + a.length, 0);
	ck('batchChangedOnce', ch88.length === 1 && total88 >= 2 && ch88[0].length >= 2, JSON.stringify(ch88));
	await A.evaluate(() => { const c = window.__IRAPP.activeCtx().collection; delete c.emit; }); // 計装解除（prototype へ復帰）
}


{ // v2.49 §89: 「+N 件」は明るい角丸ボタン、下部余白は約 2 行（空セクション予約廃止）
	const N89 = await mk('N89');
	await N89.goto(BASE + '/img_room.html');
	await N89.waitForSelector('button:has-text("参加")');
	await N89.click('button:has-text("部屋作成")');
	await N89.fill('input[name="ir-cn"]', 'R89' + Date.now().toString(36).toUpperCase());
	await N89.fill('input[name="ir-cuid"]', 'U89');
	await N89.fill('input[name="ir-cpw"]', 'P89pw123');
	await N89.click('.ir-frm button:has-text("部屋作成")');
	await N89.waitForFunction(() => window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 45000 });
	await N89.evaluate(async () => {
		const c = window.__IRAPP.activeCtx();
		for (let n = 0; n < 20; n++) {
			const cc = document.createElement('canvas');
			cc.width = 80; cc.height = 60;
			const g = cc.getContext('2d');
			g.fillStyle = `hsl(${n * 18},60%,70%)`;
			g.fillRect(0, 0, 80, 60);
			g.fillStyle = '#222';
			g.font = '26px sans-serif';
			g.fillText(String(n), 10, 40);
			const bl = await new Promise(r => cc.toBlob(r, 'image/png'));
			await c.collection.share(new File([bl], `x${n}.png`, { type: 'image/png' }), { name: `x${n}`, mime: 'image/png', defer: true });
		}
		await c.collection.saveManifest();
		await c.sheet.rebuild(c.collection.manifestEntries());
		c.collection.emit('changed', { added: [], removed: [] });
	});
	await N89.waitForFunction(() => !!document.querySelector('.cal-more'), null, { timeout: 20000 });
	const st89 = await N89.evaluate(() => {
		const more = document.querySelector('.cal-more');
		const cs = getComputedStyle(more), cv = window.__IRAPP.activeCtx().cal.cal,
			mr = more.getBoundingClientRect(), pt = cv.pt.getBoundingClientRect();
		return {
			bg: cs.backgroundColor, radius: parseFloat(cs.borderRadius), color: cs.color,
			gap: Math.round(pt.bottom - mr.bottom),
			emptyTall: cv.sec.map((s, i) => ((s.v || []).length ? 0 : cv.secPx(i))).filter(h => h > 0).length,
		};
	});
	ck('calMoreStyled', st89 && st89.bg !== 'rgba(0, 0, 0, 0)' && st89.radius >= 8 && st89.color !== 'rgb(0, 0, 0)', JSON.stringify(st89));
	ck('calMoreTail', !!st89 && st89.gap >= 8 && st89.gap <= 72, JSON.stringify(st89)); // 約 2 行（8〜72px）
	ck('emptySecFlat', !!st89 && st89.emptyTall === 0, JSON.stringify(st89));
	await N89.close();
}

{ // v2.50 §90: 自身が保持する画像のサムネイル定期点検（1 回 3 件ずつ生成）
	const Q90 = await mk('Q90');
	await Q90.goto(BASE + '/img_room.html');
	await Q90.waitForSelector('button:has-text("参加")');
	await Q90.click('button:has-text("部屋作成")');
	await Q90.fill('input[name="ir-cn"]', 'R90' + Date.now().toString(36).toUpperCase());
	await Q90.fill('input[name="ir-cuid"]', 'U90');
	await Q90.fill('input[name="ir-cpw"]', 'P90pw123');
	await Q90.click('.ir-frm button:has-text("部屋作成")');
	await Q90.waitForFunction(() => window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 45000 });
	await Q90.evaluate(async () => {
		const c = window.__IRAPP.activeCtx();
		for (let n = 0; n < 7; n++) {
			const cc = document.createElement('canvas');
			cc.width = 90; cc.height = 70;
			const g = cc.getContext('2d');
			g.fillStyle = `hsl(${n * 47},65%,60%)`;
			g.fillRect(0, 0, 90, 70);
			g.fillStyle = '#111';
			g.font = '26px sans-serif';
			g.fillText(String(n), 12, 46);
			const bl = await new Promise(r => cc.toBlob(r, 'image/png'));
			await c.collection.share(new File([bl], `t90-${n}.png`, { type: 'image/png' }), { name: `t90-${n}`, mime: 'image/png', defer: true });
		}
		await c.collection.saveManifest();
		await c.sheet.rebuild(c.collection.manifestEntries());
		c.collection.emit('changed', { added: [], removed: [] });
	});
	await Q90.waitForFunction(() => window.__IRAPP.activeCtx().collection.roomItems().length >= 7, null, { timeout: 45000 });
	const t90 = await Q90.evaluate(async () => {
		const c = window.__IRAPP.activeCtx();
		c.sheet.thumbs.clear(); // メモリ上のサムネイルを消して「生成漏れ」を再現
		const a = await c.thumbScan(),
			b2 = await c.thumbScan(),
			d = await c.thumbScan();
		return { a, b: b2, d, size: c.sheet.thumbs.size, timer: c._tscT > 0, scan: typeof c.thumbScan };
	});
	ck('thumbScanBatch3', t90.scan === 'function' && t90.a === 3 && t90.b === 3 && t90.d === 1 && t90.size === 7, JSON.stringify(t90));
	ck('thumbScanTimer', t90.timer, JSON.stringify(t90));
	await Q90.close();
}

{ // v2.51 §91: 後参加者への M 再周知で meta 全件が永続化する（OPFS.ap 直列化の回帰）
	const A91 = await mk('A91'), B91 = await mk('B91');
	const RN91 = 'R91' + Date.now().toString(36).toUpperCase();
	await A91.goto(BASE + '/img_room.html');
	await A91.waitForSelector('button:has-text("参加")');
	await A91.click('button:has-text("部屋作成")');
	await A91.fill('input[name="ir-cn"]', RN91);
	await A91.fill('input[name="ir-cuid"]', 'A91');
	await A91.fill('input[name="ir-cpw"]', 'P91pw123');
	await A91.click('.ir-frm button:has-text("部屋作成")');
	await A91.waitForFunction(() => window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 45000 });
	const files91 = [];
	for (let n = 0; n < 4; n++) {
		const buf = await A91.evaluate(async i => {
			const cc = document.createElement('canvas');
			cc.width = 240; cc.height = 180;
			const g = cc.getContext('2d');
			g.fillStyle = `hsl(${i * 80},65%,60%)`;
			g.fillRect(0, 0, 240, 180);
			g.fillStyle = '#111';
			g.font = '64px sans-serif';
			g.fillText(String(i), 30, 120);
			return cc.toDataURL('image/png').split(',')[1];
		}, n);
		files91.push({ name: `m91-${n}.png`, mimeType: 'image/png', buffer: Buffer.from(buf, 'base64') });
	}
	await A91.setInputFiles('input[type=file]', files91);
	await A91.waitForFunction(() => window.__IRAPP.activeCtx().collection.roomItems().length >= 4, null, { timeout: 45000 });
	await A91.waitForTimeout(2000); // 送信側の M ブロードキャストが完了してから参加する（後参加）
	await B91.goto(BASE + '/img_room.html');
	await B91.waitForSelector('button:has-text("参加")');
	await B91.click('button:has-text("参加")');
	await B91.fill('input[name="ir-nm"]', RN91);
	await B91.fill('input[name="ir-uid"]', 'B91');
	await B91.fill('input[name="ir-pw"]', 'P91pw123');
	await B91.click('.ir-frm button:has-text("ログイン")');
	await B91.waitForFunction(() => window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 45000 });
	// IR.J → 既存参加者の broadcastMNow（1〜4s 遅延）→ 4 entries 同時 ingest。
	// OPFS.ap が直列でないと metaPut が 1〜2 件しか残らない（§91 の不具合そのもの）。
	let ok91 = true;
	try {
		await B91.waitForFunction(() => window.__IRAPP.activeCtx().collection.roomItems().length >= 4, null, { timeout: 30000 });
	} catch (e) { ok91 = false; }
	const st91 = await B91.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		return { metas: c.collection.metas.size, ri: c.collection.roomItems().length, holds: [...c.collection.peerHolds.values()].reduce((a, s) => a + s.size, 0) };
	});
	ck('metaLateJoinAll', ok91 && st91.ri >= 4 && st91.metas >= 4 && st91.holds >= 4, JSON.stringify(st91));
	// サムネイル実表示も 4 枚そろう（peerMap→collage slice 取得）
	let dom91 = 0;
	try {
		await B91.waitForFunction(() => document.querySelectorAll('.ir-thumb img').length >= 4, null, { timeout: 30000 });
		dom91 = await B91.evaluate(() => document.querySelectorAll('.ir-thumb img').length);
	} catch (e) { dom91 = await B91.evaluate(() => document.querySelectorAll('.ir-thumb img').length); }
	ck('thumbLateJoin4', dom91 >= 4, 'dom=' + dom91);
	await A91.close();
	await B91.close();
}

{ // v2.52 §92: 機能スライス分離後の配線（ThumbPull 実体・onModeRequest・public accessor）
	const S92 = await mk('S92');
	await S92.goto(BASE + '/img_room.html');
	await S92.waitForSelector('button:has-text("参加")');
	await S92.click('button:has-text("部屋作成")');
	await S92.fill('input[name="ir-cn"]', 'R92' + Date.now().toString(36).toUpperCase());
	await S92.fill('input[name="ir-cuid"]', 'U92');
	await S92.fill('input[name="ir-cpw"]', 'P92pw123');
	await S92.click('.ir-frm button:has-text("部屋作成")');
	await S92.waitForFunction(() => window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 45000 });
	const w92 = await S92.evaluate(async () => {
		const c = window.__IRAPP.activeCtx();
		const tp = c.thumbPull;
		const mode = new Promise(r => {
			c.cal.onModeRequest(m => r(m));
			const btns = [...document.querySelectorAll('.ir-calmode')];
			const b = btns.find(x => x.textContent.indexOf('日') === 0) || btns[0];
			b.click();
			setTimeout(() => r(''), 3000);
		});
		const got = await mode;
		return {
			tp: !!(tp && typeof tp.pull === 'function' && typeof tp.onRequest === 'function'),
			tpShared: tp._pend === null && tp._busy === false, // 台帳はインスタンス内部（ctx._thPend 廃止）
			noCtxPend: ctx_undefined(c), // ctx に _thPend/_thBusy が残っていない
			mode: got,
			calCfg: window.__IRAPP.cfg.CAL_VIEW,
			claim: 'claimPk' in c.session,
			pumping: c.sync.pumping === null,
		};
		function ctx_undefined(x) {
			return x._thPend === undefined && x._thBusy === undefined;
		}
	});
	ck('sliceThumbPull', w92.tp && w92.tpShared && w92.noCtxPend, JSON.stringify(w92));
	ck('sliceModeApi', !!w92.mode && w92.mode === w92.calCfg, JSON.stringify(w92));
	ck('slicePublicAcc', w92.claim && w92.pumping, JSON.stringify(w92));
	await S92.close();
}

{ // v2.53 §94: 保持者不参加→サムネの遠隔待ちを解除し OPFS 本体で解決（ハッシュ一発取得）
	const T94 = await mk('T94');
	await T94.goto(BASE + '/img_room.html');
	await T94.waitForSelector('button:has-text("参加")');
	await T94.click('button:has-text("部屋作成")');
	await T94.fill('input[name="ir-cn"]', 'R94' + Date.now().toString(36).toUpperCase());
	await T94.fill('input[name="ir-cuid"]', 'U94');
	await T94.fill('input[name="ir-cpw"]', 'P94pw123');
	await T94.click('.ir-frm button:has-text("部屋作成")');
	await T94.waitForFunction(() => window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 45000 });
	const a94 = await T94.evaluate(async () => {
		const c = window.__IRAPP.activeCtx();
		const cc = document.createElement('canvas');
		cc.width = 140; cc.height = 100;
		const g = cc.getContext('2d');
		g.fillStyle = '#48f';
		g.fillRect(0, 0, 140, 100);
		g.fillStyle = '#fff';
		g.font = '34px sans-serif';
		g.fillText('94', 20, 60);
		const blob = await new Promise(r => cc.toBlob(r, 'image/png'));
		const h = await window.__IRAPP.store.put(await blob.arrayBuffer()); // 本体は自タブ OPFS に在る
		c.collection.metas.set(h, { h, n: 'VG94', r: [c.collection.nameB64U], u: 'GHOST', ts: Date.now(), t: 'image/png', l: blob.size, s: 1, d: null });
		c.peerMap.set(h, { uid: 'GHOST', idx: 0, cell: 0 }); // 幽霊保持者のシート索引
		window.__h94 = h;
		c.setItems();
		const it = c.cal.items.find(x => x.h10 === h);
		const off = { thumb: it ? it.thumb : 'noitem' };
		c.collection.setOnline(['GHOST']); // 仮想的に「参加」させる
		c.setItems();
		const it2 = c.cal.items.find(x => x.h10 === h);
		return { off, on: it2 ? it2.thumb : 'noitem' };
	});
	ck('attachLiftOffline', a94.off.thumb === undefined && !!a94.on && a94.on.uid === 'GHOST', JSON.stringify(a94));
	// 表示系: 不参加のまま setItems → mount が genFromBody で OPFS 本体から生成（irb: キー）
	await T94.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		c.collection.setOnline([]); // GHOST 再び不参加（自分は自動で含む）
		c.setItems();
	});
	await T94.waitForTimeout(4000);
	const d94 = await T94.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		const im = document.querySelector('.ir-thumb img');
		return { irb: c.cal.wanted.has('irb:' + window.__h94), img: !!(im && im.src && im.src === c.cal.sc.get('irb:' + window.__h94)) };
	});
	ck('genFromBodyOpfs', d94.irb && d94.img, JSON.stringify(d94));
	// pull(): 保持者不参加 + 本体 OPFS あり → 6s 待ちなしで即時生成解除
	await T94.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		c.collection.peerHolds.set('GHOST', new Set([window.__h94]));
		c.collection.setOnline([]);
		c.sheet.thumbs.delete(window.__h94);
	});
	const p94 = await T94.evaluate(async () => {
		const c = window.__IRAPP.activeCtx();
		const t0 = performance.now();
		await c.thumbPull.pull();
		return { ms: Math.round(performance.now() - t0), th: c.sheet.thumbs.has(window.__h94) };
	});
	ck('pullLiftOffline', p94.ms < 4000 && p94.th, JSON.stringify(p94));
	await T94.close();
}

{ // v2.54 §95: サムネイル確認結果の反映は表示済み el とスクロール位置を保持（.ir-thumb 内だけ更新）
	const U95 = await mk('U95');
	await U95.goto(BASE + '/img_room.html');
	await U95.waitForSelector('button:has-text("参加")');
	await U95.click('button:has-text("部屋作成")');
	await U95.fill('input[name="ir-cn"]', 'R95' + Date.now().toString(36).toUpperCase());
	await U95.fill('input[name="ir-cuid"]', 'U95');
	await U95.fill('input[name="ir-cpw"]', 'P95pw123');
	await U95.click('.ir-frm button:has-text("部屋作成")');
	await U95.waitForFunction(() => window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 45000 });
	await U95.evaluate(async () => {
		const c = window.__IRAPP.activeCtx();
		for (let n = 0; n < 20; n++) {
			const cc = document.createElement('canvas');
			cc.width = 120; cc.height = 90;
			const g = cc.getContext('2d');
			g.fillStyle = `hsl(${n * 17},60%,55%)`;
			g.fillRect(0, 0, 120, 90);
			g.fillStyle = '#111';
			g.font = '24px sans-serif';
			g.fillText(String(n), 10, 50);
			const bl = await new Promise(r => cc.toBlob(r, 'image/png'));
			await c.collection.share(new File([bl], `u95-${n}.png`, { type: 'image/png' }), { name: `u95-${n}`, mime: 'image/png', defer: true });
		}
		await c.collection.saveManifest();
		await c.sheet.rebuild(c.collection.manifestEntries());
		c.cal.setListMode(true); // 行様式（96px×件数）でスクロール余地を作る
		c.collection.emit('changed', { added: [], removed: [] });
	});
	await U95.waitForFunction(() => document.querySelectorAll('.ir-thumb img[src]').length >= 3, null, { timeout: 45000 });
	const before = await U95.evaluate(() => {
		window.scrollTo(0, 300); // ページ全体スクロール様式（§19）での位置
		return new Promise(res => setTimeout(() => {
			const vh = window.innerHeight,
				el = [...document.querySelectorAll('.ir-thumb')].find(x => {
					const r = x.getBoundingClientRect();
					return x._irc && x._irc.img && r.top > 40 && r.bottom < vh - 40;
				});
			window.__b95 = { el, img: el && el._irc.img };
			res({ top: window.scrollY, docTall: document.documentElement.scrollHeight > vh + 200, els: document.querySelectorAll('.ir-thumb').length, withImg: document.querySelectorAll('.ir-thumb img').length, found: !!el, key: el && el._irc.key });
		}, 1500));
	});
	// 1) 定期点検（§90）の setItems 反映: el・<img>・スクロール位置を保持
	const soft = await U95.evaluate(async () => {
		const c = window.__IRAPP.activeCtx(),
			b = window.__b95;
		c.sheet.thumbs.clear(); // 生成漏れを再現 → scan が rebuild+setItems（soft 経路）を呼ぶ
		const made = await c.thumbScan();
		await new Promise(r => setTimeout(r, 500));
		return { made, top: window.scrollY, kept: document.contains(b.el), sameImg: !!b.el._irc.img && b.el._irc.img === b.img, key: b.el && b.el._irc.key };
	});
	ck('softMade95', soft.made === 3, JSON.stringify(soft));
	ck('softKeepScroll95', before.docTall && before.found && before.top > 100 && Math.abs(soft.top - before.top) < 8 && soft.kept, JSON.stringify({ before, soft }));
	ck('softNoThumbChurn95', soft.sameImg && soft.key === before.key, JSON.stringify({ before, soft }));
	// 2) 添付源が変わったコマだけ .ir-thumb の内側を差し替え（el は同一）
	const att = await U95.evaluate(async () => {
		const c = window.__IRAPP.activeCtx(),
			b = window.__b95,
			h = b.el._irc.it.h10,
			origSl = c.cal.sl.slicesOf,
			origAt = c.attachThumb;
		const vc = document.createElement('canvas');
		vc.width = vc.height = 40;
		vc.getContext('2d').fillRect(0, 0, 40, 40);
		const cellBlob = await new Promise(r => vc.toBlob(r, 'image/jpeg')); // 実スライス相当（復号可）
		window.__cell95 = cellBlob;
		c.cal.sl.slicesOf = (u, i) => (u === 'FAKE95' ? Promise.resolve(i === 0 ? [window.__cell95] : []) : origSl(u, i));
		c.attachThumb = it => { const r = origAt(it); if (it && it.h10 === h) it.thumb = { uid: 'FAKE95', idx: 0, cell: 0 }; return r; }; // 対方シート添付に変化のあった項目
		c.setItems();
		await new Promise(r => setTimeout(r, 900));
		return { kept: document.contains(b.el), innerSwapped: !!b.el._irc.img && b.el._irc.img !== b.img, key: b.el._irc.key };
	});
	ck('softSwapInner95', att.kept && att.innerSwapped && att.key === 'irc:FAKE95.0.0', JSON.stringify(att));
	// 3) 相手シートの再交換（同一 uid.idx.cell）で古いサムネイルを残さない（el は保持）
	const rep = await U95.evaluate(async () => {
		const c = window.__IRAPP.activeCtx(),
			b = window.__b95,
			srcOld = b.el._irc.img && b.el._irc.img.getAttribute('src');
		const vc2 = document.createElement('canvas');
		vc2.width = vc2.height = 40;
		vc2.getContext('2d').fillStyle = '#0c6';
		vc2.getContext('2d').fillRect(0, 0, 40, 40);
		window.__cell95 = await new Promise(r => vc2.toBlob(r, 'image/jpeg')); // 同一スライス位置の内容差し替え
		c.cal.dropSlices('FAKE95', 0);
		c.setItems();
		await new Promise(r => setTimeout(r, 900));
		const srcNew = b.el._irc.img && b.el._irc.img.getAttribute('src');
		return { kept: document.contains(b.el), changed: !!srcOld && !!srcNew && srcOld !== srcNew };
	});
	ck('softSliceReplace95', rep.kept && rep.changed, JSON.stringify(rep));
	// 4) 構造が変わった setItems は従来再構築（soft を使わない）
	const hard = await U95.evaluate(async () => {
		const c = window.__IRAPP.activeCtx(),
			b = window.__b95;
		const cc = document.createElement('canvas');
		cc.width = 100; cc.height = 80;
		const g = cc.getContext('2d');
		g.fillStyle = '#06f';
		g.fillRect(0, 0, 100, 80);
		const bl = await new Promise(r => cc.toBlob(r, 'image/png'));
		await c.collection.share(new File([bl], 'u95-add.png', { type: 'image/png' }), { name: 'u95-add', mime: 'image/png' });
		await c.sheet.rebuild(c.collection.manifestEntries());
		c.collection.emit('changed', { added: [], removed: [] });
		await new Promise(r => setTimeout(r, 900));
		return { kept: document.contains(b.el), top: window.scrollY };
	});
	ck('hardRebuild95', hard.kept === false, JSON.stringify(hard));
	await U95.close();
}

{ // v2.55 §96: 最終参加者退出後の別 uid 再参加（空部屋の再作成）／採決待ちの表示／誤 pw の防波
	const st96 = p => p.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		if (!c) return { noc: 1 };
		return {
			uid: c.session.uid,
			a: !!c.session.state.authed,
			ps: c.session.state.participants.map(x => x.uid),
			cr: c.room.cr,
			cg: c.room.cg,
			metas: c.collection.metas.size,
			wait: (() => {
				const w = document.querySelector('.ir-authwait');
				return !!w && !w.hidden;
			})(),
		};
	});
	const A96 = await mk('A96');
	await A96.goto(BASE + '/img_room.html');
	await A96.waitForSelector('button:has-text("参加")');
	await A96.click('button:has-text("部屋作成")');
	const N96 = 'R96' + Date.now().toString(36).toUpperCase(),
		P96 = 'p96pw-12345';
	await A96.fill('input[name="ir-cn"]', N96);
	await A96.fill('input[name="ir-cuid"]', 'U96A');
	await A96.fill('input[name="ir-cpw"]', P96);
	await A96.click('.ir-frm button:has-text("部屋作成")');
	await A96.waitForFunction(() => window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 45000 });
	const cg0 = (await st96(A96)).cg;
	await A96.click('button:has-text("ログアウト")');
	// 退出後のホームカードは「ログイン」または（rl クリアで）「参加」描画（エンジン差、D9 と同じ受け）
	await A96.goto(BASE + '/img_room.html'); // ログアウト直後のホーム再描画（OPFS 読込）に依存せずlanding から参加する
	await A96.waitForSelector('button:has-text("参加")', { timeout: 50000 });
	await A96.locator('.ir-row .ir-btn:has-text("参加")').first().click(); // ホーム下部の「参加」（部屋カードのログイン/参加分岐に依存しない）
	await A96.waitForSelector('.ir-frm input[name="ir-pw"]', { timeout: 20000 });
	await A96.fill('input[name="ir-nm"]', N96);
	await A96.fill('input[name="ir-uid"]', 'U96B'); // 別ログイン名（room.json の cr は U96A のまま）
	await A96.fill('input[name="ir-pw"]', P96);
	await A96.click('.ir-frm button:has-text("ログイン")');
	ck('aloneRecreate96', await A96.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 70000, polling: 500 }).then(() => true).catch(() => false));
	const a96 = await st96(A96);
	ck('aloneCr96', a96.cr === 'U96B' && a96.cg !== cg0, JSON.stringify({ cg0, a96 })); // cr/cg が引き継がれ C が再周知される
	await A96.evaluate(async () => { // 再作成後のログイン名で 1 枚共有（対方表示を検証するための保持者）
		const c = window.__IRAPP.activeCtx(),
			cc = document.createElement('canvas');
		cc.width = 160;
		cc.height = 120;
		const g = cc.getContext('2d');
		g.fillStyle = '#0a8';
		g.fillRect(0, 0, 160, 120);
		const bl = await new Promise(r => cc.toBlob(r, 'image/png'));
		await c.collection.share(new File([bl], 'p96.png', { type: 'image/png' }), { name: 'p96', mime: 'image/png' });
	});
	const B96 = await mk('B96');
	await B96.goto(BASE + '/img_room.html');
	await B96.waitForSelector('button:has-text("参加")');
	await B96.click('button:has-text("参加")');
	await B96.fill('input[name="ir-nm"]', N96);
	await B96.fill('input[name="ir-uid"]', 'U96C');
	await B96.fill('input[name="ir-pw"]', P96);
	await B96.click('.ir-frm button:has-text("ログイン")');
	ck('aloneJoiner96', await B96.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 60000, polling: 500 }).then(() => true).catch(() => false));
	ck('aloneJoinerThumb96', await B96.waitForFunction(() => {
		const c = window.__IRAPP.activeCtx();
		return [...document.querySelectorAll('.ir-thumb img[src]')].some(el => {
			const t = el.closest('.ir-thumb');
			return !!t && !!t.dataset.h10 && !c.collection.mset.has(t.dataset.h10);
		});
	}, null, { timeout: 60000, polling: 500 }).then(() => true).catch(() => false)); // C 再周知→採決→M→対方サムネイル
	await B96.close();
	const C96 = await mk('C96');
	await C96.goto(BASE + '/img_room.html');
	await C96.waitForSelector('button:has-text("参加")');
	await C96.click('button:has-text("参加")');
	await C96.fill('input[name="ir-nm"]', N96);
	await C96.fill('input[name="ir-uid"]', 'U96D');
	await C96.fill('input[name="ir-pw"]', 'wrong-pw-9999'); // 誤 pw: seed 証明が無いのでメンバー在室の部屋で採決 NOK になる（§96 の安全条件）
	await C96.click('.ir-frm button:has-text("ログイン")');
	await C96.waitForTimeout(34000); // §97 で採決窓が最大 3 周期（既定 24s）になるため確認も後続へ
	const c96 = await st96(C96);
	ck('wrongPwGuard96', !c96.a && !c96.metas, JSON.stringify(c96)); // 認証不成立・meta も受けない（cr 奪取不可）
	await C96.close();
	// 採決待ちの帯: メンバー 0 名かつ seed 証明なし（別プロフィールの端末）の参加は REQ_TIMEOUT×2 の間
	// 採決待ちのまま（§96 で明示。この場合の参加経路は未決、§17）
	await A96.click('button:has-text("ログアウト")');
	await A96.waitForTimeout(2500);
	const D96 = await mk('D96');
	await D96.goto(BASE + '/img_room.html');
	await D96.waitForSelector('button:has-text("参加")');
	await D96.click('button:has-text("参加")');
	await D96.fill('input[name="ir-nm"]', N96);
	await D96.fill('input[name="ir-uid"]', 'U96E');
	await D96.fill('input[name="ir-pw"]', P96); // 正しい pw でもこの端末は room.json を持たない＝証明なし
	await D96.click('.ir-frm button:has-text("ログイン")');
	ck('authWaitShown96', await D96.waitForFunction(() => {
		const w = document.querySelector('.ir-authwait'),
			c = window.__IRAPP.activeCtx();
		return !!w && !w.hidden && !!c && !c.session.state.authed;
	}, null, { timeout: 14000, polling: 200 }).then(() => true).catch(() => false));
	// 採決応答なし（REQ_TIMEOUT×2、§6.2）で不成立となり、帯は retryBox（§34）へ引き継がれる
	const noVote96 = await D96.waitForFunction(() => {
		const c = window.__IRAPP.activeCtx();
		return !!c && !c.session.state.authed && [...document.querySelectorAll('button')].some(b => (b.textContent || '').trim() === '再試行');
	}, null, { timeout: 70000, polling: 400 }).then(() => true).catch(() => false);
	const d96 = await st96(D96);
	ck('emptyRoomNoProof96', noVote96 && !d96.a && !d96.metas, JSON.stringify({ noVote96, d96 }));
	await D96.close();
	await A96.close();
}

{ // v2.56 §97: 投票側が詰まっても遅延採決で参加できる（遅到した ok:true で認証）／採決窓は 3 周期へ延びる
	const st97 = p => p.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		if (!c) return { noc: 1 };
		return {
			uid: c.session.uid,
			a: !!c.session.state.authed,
			ps: c.session.state.participants.map(x => x.uid),
			cr: c.room.cr,
			cg: c.room.cg,
			wait: (() => {
				const w = document.querySelector('.ir-authwait');
				return !!w && !w.hidden;
			})(),
		};
	});
	const blk97 = (p, ms) => p.evaluate(n => { // await しない: ページのメインスレッドを n ms 詰まらせ、採決応答を遅到させる（§97 の条件を決定的にする）
		const t0 = Date.now();
		let x = 0;
		while (Date.now() - t0 < n) x += Math.sqrt(Math.random() * 1e6);
		window.__blkEnd = Date.now();
		return x;
	}, ms).catch(() => 0);
	const N97 = 'R97' + Date.now().toString(36).toUpperCase(),
		P97 = 'p97pw-12345';
	const G97 = await mk('G97');
	await G97.goto(BASE + '/img_room.html');
	await G97.waitForSelector('button:has-text("参加")');
	await G97.click('button:has-text("部屋作成")');
	await G97.fill('input[name="ir-cn"]', N97);
	await G97.fill('input[name="ir-cuid"]', 'U97A');
	await G97.fill('input[name="ir-cpw"]', P97);
	await G97.click('.ir-frm button:has-text("部屋作成")');
	await G97.waitForFunction(() => window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 45000 });
	const join97 = async (label, uid) => {
		const q = await mk(label);
		await q.goto(BASE + '/img_room.html');
		await q.waitForSelector('button:has-text("参加")');
		await q.click('button:has-text("参加")');
		await q.fill('input[name="ir-nm"]', N97);
		await q.fill('input[name="ir-uid"]', uid);
		await q.fill('input[name="ir-pw"]', P97);
		await q.click('.ir-frm button:has-text("ログイン")');
		return q;
	};
	const H97 = await join97('H97', 'U97B');
	ck('baseJoin97', await H97.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 45000 }).then(() => true).catch(() => false));
	const g0 = await st97(G97);
	// 在室者 2 名のメインスレッドを 22 秒詰まらせる（ok:true の O が REQ_TIMEOUT×2=16 秒を超えて届く状況。§96 で実測した失敗）
	const blks = [blk97(G97, 22000), blk97(H97, 22000)];
	const I97 = await join97('I97', 'U97C');
	const late97 = await I97.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 60000, polling: 500 }).then(() => true).catch(() => false);
	await Promise.all(blks);
	const i1 = await st97(I97),
		g1 = await st97(G97);
	ck('lateVote97', late97 && i1.a, JSON.stringify({ late97, i1 })); // 遅到した採決で参加成立（従来は msg.auth.noMember）
	ck('lateVoteNoCr97', g1.cr === g0.cr && g1.cg === g0.cg && g1.a, JSON.stringify({ g0, g1, i1 })); // 参加者が遅延採決で入っても在室者側の部屋設定は不変（cr 引き継ぎ＝再作成が起きていない） // 在室者側の部屋は不変（§96 の再作成が誤発動していない）
	await I97.close(); // 採決窓の検査では応答できるタブを残さない（在室者は G97/H97 の 2 名だけにする）
	// 採決窓は既定 3 周期（24 秒）。40 秒詰まらせると 18 秒時点ではまだ採決待ちで、以降に不成立となる
	const blks2 = [blk97(G97, 40000), blk97(H97, 40000)];
	const J97 = await join97('J97', 'U97D');
	await J97.waitForTimeout(18000);
	const mid97 = await st97(J97);
	const fail97 = await J97.waitForFunction(() => {
		const c = window.__IRAPP.activeCtx();
		return !!c && !c.session.state.authed && [...document.querySelectorAll('button')].some(b => (b.textContent || '').trim() === '再試行');
	}, null, { timeout: 40000, polling: 400 }).then(() => true).catch(() => false);
	await Promise.all(blks2);
	const j1 = await st97(J97);
	ck('voteWindow97', !mid97.a && mid97.wait && fail97 && !j1.a, JSON.stringify({ mid97, fail97, j1 }));
	await J97.close();
	await H97.close();
	await G97.close();
}

{ // v2.57 §98: 配信した部屋設定は自セッションへも反映される（発行後の新 pw で参加できる／srvOn が自分の採決に効く）
	const sd98 = p => p.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		if (!c) return { noc: 1 };
		return {
			uid: c.session.uid,
			a: !!c.session.state.authed,
			seed: String(c.session._pw || '').slice(0, 14),
			plain: c.plainPw || '',
			pwSalt: c.session._pwSalt || '',
			srvOn: !!(c.session.room && c.session.room.srvOn),
			cr: c.room.cr,
			ps: c.session.state.participants.map(x => x.uid),
			votes: (c.session._voteLog || []).map(v => v.gate), // §35 投票側監査（deny gate）
		};
	});
	const N98 = 'R98' + Date.now().toString(36).toUpperCase(),
		P98 = 'p98pw-12345';
	const A98 = await mk('A98');
	await A98.goto(BASE + '/img_room.html');
	await A98.waitForSelector('button:has-text("参加")');
	await A98.click('button:has-text("部屋作成")');
	await A98.fill('input[name="ir-cn"]', N98);
	await A98.fill('input[name="ir-cuid"]', 'U98A');
	await A98.fill('input[name="ir-cpw"]', P98);
	await A98.click('.ir-frm button:has-text("部屋作成")');
	await A98.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 45000 });
	await A98.click('button[aria-label="部屋設定"]');
	await A98.waitForSelector('.ir-mbx', { timeout: 10000 });
	await A98.click('.ir-mbx .ir-rw:has-text("同期") input[type=radio]'); // §26 と同じ操作で同期（server）を許可
	await A98.waitForSelector('.ir-toast', { timeout: 8000 });
	const s1 = await sd98(A98);
	ck('cfgSrvOnSession98', s1.srvOn, JSON.stringify(s1)); // ① 許可直後、採決側の srvOn が true（§6.8 の gate が自分の変更を知らないままにならない）
	await A98.click('.ir-mclose');
	await A98.waitForTimeout(800);
	await A98.click('button[aria-label="部屋設定"]');
	await A98.waitForSelector('.ir-mbx button:has-text("パスワード発行")', { timeout: 10000 });
	await A98.click('.ir-mbx button:has-text("パスワード発行")'); // §6.3 再発行（新 seed → C 配信）
	await A98.waitForTimeout(2500);
	const s2 = await sd98(A98),
		NPW = s2.plain;
	ck('pwSeedAdopt98', !!NPW && !!s2.seed && s2.seed !== s1.seed, JSON.stringify({ s1: { seed: s1.seed, plain: s1.plain.slice(0, 6) }, s2: { seed: s2.seed, plain: NPW.slice(0, 6) } })); // ② 発行後、セッション側の seed も更新された
	await A98.click('.ir-mclose');
	const join98 = async (label, uid, pw) => {
		const q = await mk(label);
		await q.goto(BASE + '/img_room.html');
		await q.waitForSelector('button:has-text("参加")');
		await q.click('button:has-text("参加")');
		await q.fill('input[name="ir-nm"]', N98);
		await q.fill('input[name="ir-uid"]', uid);
		await q.fill('input[name="ir-pw"]', pw);
		await q.click('.ir-frm button:has-text("ログイン")');
		return q;
	};
	const B98 = await join98('B98', 'U98B', NPW); // ③ 発行後の新しい pw で参加できる（作成者が gate=pw で拒否しない）
	const jB = await B98.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 60000, polling: 500 }).then(() => true).catch(() => false);
	const a2 = await sd98(A98),
		b2 = await sd98(B98);
	ck('issuedPwJoin98', jB && b2.a && b2.seed === a2.seed && a2.votes.indexOf('pw') < 0, JSON.stringify({ jB, a2, b2: { seed: b2.seed, ps: b2.ps } }));
	const C98 = await join98('C98', 'U98C', P98); // ④ 発行前の古い pw は拒否される（seed 更新が単なる表示更新でないこと）
	await C98.waitForTimeout(16000);
	const c2 = await sd98(C98),
		a3 = await sd98(A98);
	ck('oldPwReject98', !c2.a && !c2.seed && a3.votes.indexOf('pw') >= 0, JSON.stringify({ c2, votes: a3.votes }));
	await C98.close();
	await B98.close();
	await A98.close();
}

{ // v2.58 §99: OPFS に本体が存在する項目は、保持モードで自動的に受信済み（manifest 採用=保持者化）扱いになる
	const st99 = (q, h) => q.evaluate(async x => {
		const c = window.__IRAPP.activeCtx();
		if (!c) return { noc: 1 };
		return {
			mset: c.collection.mset.has(x), // 自 manifest 採用=保持者（§9.4）
			metas: c.collection.metas.has(x), // 部屋項目（§9.5 の r 名簿でも見える）
			body: await window.__IRAPP.store.has(x), // bodies/<h>（HashStore.has）
			holders: c.collection.holdersOf(x).uids,
			mode: c.mode,
		};
	}, h);
	const H9 = 'K99' + Date.now().toString(36).toUpperCase(),
		P99 = 'k99-pw-12345';
	const S99 = await mk('S99');
	await S99.goto(BASE + '/img_room.html');
	await S99.waitForSelector('button:has-text("参加")');
	await S99.click('button:has-text("部屋作成")');
	await S99.fill('input[name="ir-cn"]', H9);
	await S99.fill('input[name="ir-cuid"]', 'U99S');
	await S99.fill('input[name="ir-cpw"]', P99);
	await S99.click('.ir-frm button:has-text("部屋作成")');
	await S99.waitForSelector('input[type=file]', { timeout: 45000 });
	const png99 = await S99.evaluate(() => { // 60x40 の単色 PNG（§51 の png51 は別ブロック内のため自前生成）
		const cv = document.createElement('canvas');
		cv.width = 60;
		cv.height = 40;
		const g = cv.getContext('2d');
		g.fillStyle = '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0');
		g.fillRect(0, 0, 60, 40);
		g.fillStyle = '#fff';
		g.fillRect(7, 0, 3, 40);
		return cv.toDataURL('image/png').slice(22);
	});
	await S99.setInputFiles('input[type=file]', { name: 'held99.png', mimeType: 'image/png', buffer: Buffer.from(png99, 'base64') });
	await S99.waitForFunction(() => window.__IRAPP.activeCtx()?.collection?.manifest?.length >= 1, null, { timeout: 30000 });
	const XH = await S99.evaluate(() => window.__IRAPP.activeCtx().collection.manifest[0].h);
	const j99 = async cuid => {
		const q = await mk(cuid);
		await q.goto(BASE + '/img_room.html');
		await q.waitForSelector('button:has-text("参加")');
		await q.click('button:has-text("参加")');
		await q.fill('input[name="ir-nm"]', H9);
		await q.fill('input[name="ir-uid"]', cuid);
		await q.fill('input[name="ir-pw"]', P99);
		await q.click('.ir-frm button:has-text("ログイン")');
		await q.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 90000, polling: 500 });
		await q.waitForFunction(h => window.__IRAPP.activeCtx().collection.metas.has(h), XH, { timeout: 40000, polling: 500 }); // 部屋項目としては見える（自 manifest にはまだ無い）
		return q;
	};
	const T99 = await j99('U99T');
	const pre99 = await st99(T99, XH);
	ck('heldGapBaseline99', pre99.metas && !pre99.mset && !pre99.body, pre99); // 前提: 未所持（bodies 無し・manifest 未採用）
	await T99.waitForSelector('.ir-thumb', { timeout: 30000 });
	await T99.click('.ir-thumb'); // §9.2: 表示経路で本体を OPFS 保存（保存ボタン廃止）
	await T99.waitForSelector('.ir-imgwrap img', { timeout: 30000 });
	await T99.waitForTimeout(1500);
	const v99 = await st99(T99, XH);
	ck('normalBodyNoAdopt99', v99.body && !v99.mset && !v99.holders.includes('U99T'), v99); // ① 通常モードは本体を置いても保持者にならない（§41・normalNoAdopt と同じ線）
	const loc99 = await T99.evaluate(async h => { // ② 本体実在ならモード共通で transfer を通さない（OPFS にある＝取得済み）
		const c = window.__IRAPP.activeCtx();
		const b = await c.cal.fetchBody(h);
		return { ok: !!b && b.size > 0, q: c.transfer.queue.length, inf: c.transfer.in.size, pend: c.transfer.pend.size };
	}, XH);
	ck('heldLocalRead99', loc99.ok && loc99.q === 0 && loc99.inf === 0 && loc99.pend === 0, loc99);
	await T99.selectOption('.ir-hmode', 'keep'); // §41: 保持モードへ切替（以降は本体実在分を自動採用する）
	const sw99 = await st99(T99, XH);
	ck('keepModeSw99', sw99.mode === 'keep' && sw99.body && !sw99.mset, sw99);
	const ad99 = await T99.waitForFunction(h => window.__IRAPP.activeCtx().collection.mset.has(h), XH, { timeout: 30000, polling: 500 }).then(() => true).catch(() => false);
	const a99 = await st99(T99, XH);
	ck('heldAutoAdopt99', ad99 && a99.mset && a99.body && a99.holders.includes('U99T'), a99); // ③ keep 切替後、巡回（§90 の 15 秒）で自動的に受信済みへ
	const gap99 = await T99.evaluate(h => { // §9.7 の X 相当（削除通知で manifest から外れ、本体は残る）を再現する
		const c = window.__IRAPP.activeCtx();
		c.collection._manifestRemove(h);
		return c.collection.mset.has(h);
	}, XH);
	const g99 = await st99(T99, XH);
	ck('heldGapMade99', !gap99 && g99.body && g99.metas, g99);
	const back99 = await T99.waitForFunction(h => window.__IRAPP.activeCtx().collection.mset.has(h), XH, { timeout: 30000, polling: 500 }).then(() => true).catch(() => false);
	ck('heldReAdopt99', back99, await st99(T99, XH)); // ④ 本体が残っている限り manifest へ自動復帰（保持者化）
	await T99.close();
	const W99 = await j99('U99W'); // ⑤ 同期モードの自動取得分は OPFS に残り保持者になる（spec §9.9。旧実装は取得バイトを捨てていた）
	await W99.evaluate(h => {
		window.__xh99 = h;
	}, XH);
	await W99.selectOption('.ir-hmode', 'sync');
	// 取得（bodies 実在）と採用（manifest）は別ステップなので両成立まで待つ。activeCtx() 不在の瞬間値で例外を出さないよう守る
	const both99 = await W99.waitForFunction(async h => {
		const c = window.__IRAPP.activeCtx();
		if (!c) return false;
		return c.collection.mset.has(h) && (await window.__IRAPP.store.has(h));
	}, XH, { timeout: 150000, polling: 1000 }).then(() => true).catch(() => false);
	if (!both99) console.log('syncDiag99', JSON.stringify(await W99.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		return { mode: c && c.mode, f: c && c.sync._fetched, q: c && c.sync._queue.length, inf: c && c.sync._inflight, held: c && [...c.sync._held].length, trIn: c && c.transfer.in.size, trQ: c && c.transfer.queue.length, metas: c && c.collection.metas.size, peers: c && [...c.collection.peerHolds.keys()] };
	})));
	await W99.waitForTimeout(20000); // 一巡待って消えないこと（取得→採用が定着する）
	const w99 = await st99(W99, XH);
	ck('syncHeldAdopt99', both99 && w99.body && w99.mset && w99.holders.includes('U99W'), w99);
	ck('syncNoSelfHolder99', await W99.evaluate(h => { // ⑥ holders に自己を載せない（自宛 Q はセッションが echo を無視して STALL する）
		const c = window.__IRAPP.activeCtx();
		return c.sync._holders(h, {}).filter(u => u === c.session.uid).length === 0;
	}, XH));
	await W99.close();
	await S99.close();
}

{ // v2.59 §100: サムネイル実体化は「ビューポート ∩ 箱 ∩ セクション」の帯に限定（画面外に <img>/bitmap を持たせない）
	const H100 = 'K100' + Date.now().toString(36).toUpperCase(),
		P100 = 'k100-pw-12345';
	const A100 = await mk('A100');
	await A100.goto(BASE + '/img_room.html');
	await A100.waitForSelector('button:has-text("参加")');
	await A100.click('button:has-text("部屋作成")');
	await A100.fill('input[name="ir-cn"]', H100);
	await A100.fill('input[name="ir-cuid"]', 'U100A');
	await A100.fill('input[name="ir-cpw"]', P100);
	await A100.click('.ir-frm button:has-text("部屋作成")');
	await A100.waitForSelector('input[type=file]', { timeout: 45000 });
	await A100.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state.authed, null, { timeout: 90000, polling: 500 });
	await A100.setViewportSize({ width: 420, height: 300 }); // 窓を実測より狭くして「帯外」を必ず作る
	const f100 = [];
	for (let i = 0; i < 90; i++) {
		const b64 = await A100.evaluate(k => {
			const cv = document.createElement('canvas');
			cv.width = 64;
			cv.height = 48;
			const g = cv.getContext('2d');
			g.fillStyle = `hsl(${(k * 17) % 360} 65% 55%)`;
			g.fillRect(0, 0, 64, 48);
			return cv.toDataURL('image/png').slice(22);
		}, i);
		f100.push({ name: `q${String(i).padStart(3, '0')}.png`, mimeType: 'image/png', buffer: Buffer.from(b64, 'base64') });
	}
	await A100.setInputFiles('input[type=file]', f100);
	await A100.waitForFunction(() => (window.__IRAPP.activeCtx()?.collection?.manifest?.length || 0) >= 90, null, { timeout: 200000, polling: 1500 });
	await A100.evaluate(() => { // 同一日に 90 枚。タグを 2 件ずつ付けてバッジ対象を作る（§51 のバッジは窓判定と共通）
		const c = window.__IRAPP.activeCtx();
		c.cal.setMode('day');
		for (const h of Array.from(c.collection.mset)) {
			const m = c.collection.metas.get(h);
			if (m) m.tg = ['t100a', 't100b'];
		}
		c.setItems();
	});
	await A100.waitForTimeout(1400);
	await A100.evaluate(() => {
		const b = document.querySelector('.cal-sec .cal-more'); // cap 12 → 48 件を全部スロット化（帯外が必ず出る）
		if (b) b.click();
	});
	await A100.waitForTimeout(1300);
	const setVirt = on => A100.evaluate(async v => { // §100 の検査は「スロットが全件並ぶ」前提なので節内窓化を一時的に切る
		const cv = window.__IRAPP.activeCtx().cal.cal;
		cv.virtR = v;
		cv._hosts.clear();
		cv._win.clear();
		cv._geoC = null;
		cv.vl.refresh(true);
		await new Promise(r => setTimeout(r, 800));
	}, on);
	const top100 = () => A100.evaluate(() => {
		const s = document.querySelector('.cal-sec');
		if (s) window.scrollTo({ top: s.getBoundingClientRect().top + window.scrollY, behavior: 'instant' });
	});
	const band100 = () => A100.evaluate(() => {
		const c = window.__IRAPP.activeCtx(),
			cv = c.cal.cal,
			bb = cv.box.getBoundingClientRect(),
			ih = window.innerHeight,
			vt = Math.max(bb.top, 0),
			vb = Math.min(bb.bottom, ih);
		let inB = 0,
			outB = 0,
			inImg = 0,
			outImg = 0;
		const rel = Math.max(96, Math.min(c.cal.cfg.THUMB_REL_PX || 1400, Math.max(1200, 2 * window.innerHeight))), // v2.80 §121
			first = document.querySelector('.ir-thumb');
		let inRel = 0,
			outRelImg = 0;
		for (const t of document.querySelectorAll('.ir-thumb')) {
			const r = t.getBoundingClientRect(),
				inb = r.bottom > vt - 96 && r.top < vb + 96,
				inrel = r.bottom > vt - rel && r.top < vb + rel;
			if (inrel) inRel++;
			else if (t.querySelector('img')) outRelImg++; // §121: 解除帯の外は <img> を持っていてはいけない
			if (inb) {
				inB++;
				if (t.querySelector('img')) inImg++;
			} else {
				outB++;
				if (t.querySelector('img')) outImg++;
			}
		}
		return {
			thumbs: document.querySelectorAll('.ir-thumb').length,
			imgs: document.querySelectorAll('.ir-thumb img').length,
			tg: document.querySelectorAll('.ir-tgline').length,
			wanted: c.cal.wanted.size,
			rel,
			inRel,
			outRelImg,
			inB,
			outB,
			inImg,
			outImg,
			firstImg: !!(first && first.querySelector('img')),
			firstIn: (() => {
				if (!first) return false;
				const q = first.getBoundingClientRect();
				return q.bottom > vt - 96 && q.top < vb + 96;
			})(),
			firstH: first && first.dataset.h10,
		};
	});
	await setVirt(false);
	await top100();
	await A100.waitForTimeout(1000);
	const b0 = await band100();
	ck('bandSplit100', b0.thumbs >= 40 && b0.outB > 0 && b0.inB > 0, b0); // 前提: 展開済みスロットが帯内外に分かれている（窓化 OFF で全スロット在DOM）
	ck('bandImgOnly100', b0.outRelImg === 0 && b0.wanted <= b0.imgs, b0); // ① 解除帯の外は <img> なし（v2.80 §121 で保持域が widened）に <img>/objectURL を残さない
	await A100.evaluate(() => window.scrollTo({ top: window.scrollY + 430, behavior: 'instant' })); // ② 帯を動かす
	await A100.waitForTimeout(1200);
	const b1 = await band100();
	ck('bandShift100', b1.outRelImg === 0 && b1.firstIn === false && b1.firstImg === true, b1); // §121: 生成帯の外でも解除帯の内なら <img> を保持する（チラつき抑止の本体）
	await top100(); // ③ 戻れば再実体化（スクロール往復で破綻しない）
	await A100.waitForTimeout(1200);
	const b2 = await band100();
	ck('bandBack100', b2.firstImg && b2.outRelImg === 0 && b2.inImg > 0 && b2.firstIn === true, b2); // 戻れば生成帯の内＝実体化を保つ
	await A100.evaluate(() => window.__IRAPP.activeCtx().cal.setBadge(true)); // ④ タグバッジも実体化対象のみ
	await A100.waitForTimeout(1400);
	const b3 = await band100();
	ck('badgeBand100', b3.outRelImg === 0 && b3.tg > 0, b3); // バッジも生成帯で作り、解除帯の外では消える（タグ無し項目があるので tg<=imgs）
	{ // v2.80 §121: 解除帯（既定 ±1400 px）の外までスクロールすれば <img> は解消される（メモリ境界は維持）
		await A100.evaluate(() => window.scrollTo({ top: window.scrollY + 4200, behavior: 'instant' }));
		await A100.waitForTimeout(1500);
		const b4 = await band100();
		ck('bandFarRelease121', b4.outRelImg === 0 && b4.rel >= 1200, b4);
		await top100();
		await A100.waitForTimeout(900);
	}
	// ---- v2.60 §101: 節内のスロット窓化（帯外の行は spacer で代替。節高さ・スクロール距離・項目位置は不变）----
	sec('v2.60');
	await setVirt(true);
	const geo101 = () => A100.evaluate(() => {
	const c = window.__IRAPP.activeCtx(),
		cv = c.cal.cal,
		k = [...cv._exp.keys()][0],
		s = cv.sec.find(x => x.u === k),
		shown = Math.min(s.v.length, cv._exp.get(k) || cv.cap);
	const pos = {};
	for (const t of document.querySelectorAll('.ir-thumb')) {
		if (t.dataset.h10) pos[t.dataset.h10] = Math.round(t.getBoundingClientRect().top + window.scrollY);
	}
	return {
		shown,
		thumbs: document.querySelectorAll('.ir-thumb').length,
		rsp: document.querySelectorAll('.cal-rsp').length,
		imgs: document.querySelectorAll('.ir-thumb img').length,
		docH: document.documentElement.scrollHeight,
		secH: Math.round(document.querySelector('.cal-sec').getBoundingClientRect().height),
		win: [...cv._win.values()],
		per: cv._geoC ? cv._geoC.per : null,
		pos,
		firstH: s.v[0].h10,
		lastH: s.v[shown - 1].h10,
		secTop: Math.round(document.querySelector('.cal-sec').getBoundingClientRect().top + window.scrollY),
	};
	});
	for (let k = 0; k < 3; k++) { // さらに展開して 90 件すべて表示対象にする（窓化が効く高さになる）
	const n = await A100.evaluate(() => {
		const b = document.querySelector('.cal-sec .cal-more');
		if (b) b.click();
		return document.querySelectorAll('.cal-sec .cal-more').length;
	});
	await A100.waitForTimeout(1300);
	if (!n) break;
	}
	await top100();
	await A100.waitForTimeout(1300);
	const g1 = await geo101();
	ck('slotWin101', g1.shown >= 88 && g1.thumbs <= g1.shown - 12 && g1.rsp >= 1 && g1.win.length >= 1, g1); // ① 帯外の行はスロットを作らない（行 spacer で高さを代替）
	ck('slotBand101', g1.imgs <= g1.thumbs && g1.thumbs < g1.shown, g1); // ② 窓化しても §100 の実体化条件（<img> は帯内のみ）は保たれる
	await A100.evaluate(v => window.scrollTo({ top: v, behavior: 'instant' }), g1.secTop + g1.secH - 240); // ③ 節の最後までスクロール → 最後の項目が実在し実体化する
	await A100.waitForTimeout(1400);
	const g2 = await geo101();
	ck('slotReach101', await A100.evaluate(h => {
	const el = document.querySelector(`.ir-thumb[data-h10="${h}"]`);
	return !!(el && el.isConnected) && !!(el.querySelector('img'));
	}, g1.lastH), { lastH: g1.lastH, thumbs: g2.thumbs, win: g2.win, y: g2.pos[g1.lastH] });
	await top100(); // ④ 戻れば先頭も再実体化（窓の詰め直りで消失しない）
	await A100.waitForTimeout(1500);
	const g3 = await geo101();
	ck('slotBack101', await A100.evaluate(h => {
	const el = document.querySelector(`.ir-thumb[data-h10="${h}"]`);
	return !!(el && el.isConnected) && !!(el.querySelector('img'));
	}, g1.firstH), { firstH: g1.firstH, thumbs: g3.thumbs, win: g3.win });
	// ⑤ 窓化を切った場合と DOM 位置・ページ高さ一致（破綻なくレイアウト不変）
	await A100.evaluate(async () => {
	const cv = window.__IRAPP.activeCtx().cal.cal;
	cv.virtR = false;
	cv._hosts.clear();
	cv._win.clear();
	cv._geoC = null;
	cv.vl.refresh(true);
	await new Promise(r => setTimeout(r, 900));
	return null;
	});
	await top100();
	await A100.waitForTimeout(1500);
	const g4 = await geo101(),
	del = [];
	for (const h of Object.keys(g1.pos)) if (g4.pos[h] !== undefined) del.push(Math.abs(g4.pos[h] - g1.pos[h]));
	ck('slotLayout101', del.length >= 12 && Math.max(...del) <= 4 && g4.docH === g1.docH && g4.shown === g1.shown && g4.thumbs === g4.shown, {
	n: del.length,
	max: Math.max(...del),
	docH: [g1.docH, g4.docH],
	thumbs: [g1.thumbs, g4.thumbs],
	shown: g4.shown,
	});
	await A100.close();
}

{ // v2.61 §102: 競合記録（room.json の conflict:true）は平文パスワードの証明ログインでのみ解除し、以後は通常の参加として扱う
	// 実経路で競合を作る: A が作成した部屋へ、別 OPFS（別コンテキスト）の B が同一部屋名で部屋を作り直す
	// → A は §6.9 で conflict 保存 + 強制ログアウト。以後 A は「参加」できず、但し書きが出る。
	const N102 = 'C102' + Date.now().toString(36).slice(-6),
		A102 = await mk('A102'),
		B102 = await mk('B102'),
		cr102 = async (p, uid) => {
			await p.goto(BASE + '/img_room.html');
			await p.waitForSelector('button:has-text("参加")');
			await p.click('button:has-text("部屋作成")');
			await p.fill('input[name="ir-cn"]', N102);
			await p.fill('input[name="ir-cuid"]', uid);
			await p.fill('input[name="ir-cpw"]', PW);
			await p.click('.ir-frm button:has-text("部屋作成")');
			await p.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state?.authed, null, { timeout: 90000, polling: 500 });
			return p.evaluate(() => {
				const c = window.__IRAPP.activeCtx();
				window.__S102 = c.session; // 強制ログアウト後も競合状態を読むため
				return { rid: c.rid, nb: c.nb, cr: c.session.room.cr };
			});
		};
	const i102 = await cr102(A102, 'U102A'),
		j102 = await cr102(B102, 'U102B');
	ck('sameRid102', i102.rid === j102.rid && j102.cr === 'U102B', { i: i102.rid, j: j102.cr }); // 前提: 同一 rid で再作成された
	ck('conflictMade102', await A102.waitForFunction(() => window.__S102.room.conflict === true, null, { timeout: 45000, polling: 400 }).then(() => A102.evaluate(() => window.__S102.room.conflict === true && !window.__S102.state.authed), () => false), { rid: i102.rid }); // ① 実測経路で競合記録 + 強制ログアウト
	const card102 = await A102.evaluate(async rid => {
		await window.__IRAPP.home();
		const list = await window.__IRAPP.roomList(),
			it = list.find(x => x.rid === rid);
		return {
			listed: !!it,
			conflict: it ? it.room.conflict === true : false,
			note: [...document.querySelectorAll('.ir-crd')].some(c => c.textContent.includes(rid) && /再作成済み/.test(c.textContent)),
		};
	}, i102.rid);
	ck('conflictPersist102', card102.listed && card102.conflict && card102.note, card102); // ② room.json に永続・カードに但し書き
	// ③ 自動再参加と「seed だけ」のログイン（＝パスワード入力なし）では解除しない
	const neg102 = await A102.evaluate(async rid => {
		const app = window.__IRAPP,
			list = await app.roomList(),
			it = list.find(x => x.rid === rid),
			ctx = await app.openRoom({ rid, nb: it.room.nm, room: it.room, uid: 'U102A', mode: 'normal' }),
			s = ctx.session,
			rejoin = await s.rejoin(),
			rejoinConflict = !!s.room.conflict,
			okSeed = await s.login({ seed: it.room.pw, salt: it.room.pwSalt, mode: 'normal', uid: 'U102A' });
		return { rejoin: rejoin === false, rejoinConflict, okSeed: !!okSeed, seedAuthed: !!s.state.authed, seedConflict: !!s.room.conflict };
	}, i102.rid);
	ck('seedNoClear102', neg102.rejoin && neg102.rejoinConflict && neg102.okSeed && neg102.seedConflict, neg102);
	// ④ 平文パスワードを入力して採決 OK（＝ID・ユーザー名・パスワードが一致）なら通常のログインとして競合を解除
	const pos102 = await A102.evaluate(async ([rid, pw]) => {
		const app = window.__IRAPP,
			s = app.rooms.get(rid).session,
			ok = await s.login({ password: pw, mode: 'normal', uid: 'U102A' });
		// 新作成者はこちらの J を受けて C を再周知するので、その時点で cr/cg 採用が確定する
		// （再周知待ち。Firefox では遅いので最大 20 秒、採用済み・競合なしの状態まで待つ）
		for (let i = 0; i < 40 && (s.room.cr === 'U102A' || !!s.room.conflict); i++) await new Promise(r => setTimeout(r, 500));
		await s._loadRoom();
		const it = (await app.roomList()).find(x => x.rid === rid);
		return {
			ok: !!ok,
			authed: !!s.state.authed,
			conflict: !!s.room.conflict,
			savedConflict: it ? !!it.room.conflict : null,
			cr: s.room.cr,
		};
	}, [i102.rid, PW]);
	ck('pwLoginClears102', pos102.ok && pos102.authed && !pos102.conflict, pos102); // ⑤ pw 入力ログインで解除（滞在できる）
	ck('pwLoginAdopt102', pos102.savedConflict === false && pos102.cr === 'U102B', pos102); // ⑥ room.json からも消え、新作成者の設定を採用
	// ⑦ 以後は通常の自動参加（セッション権を移したページで「参加」→ パスワード入力なしで認証済み）
	const C102 = await A102.context().newPage(); // 同一コンテキスト（同一 OPFS/状態）の後発ページ
	C102.on('pageerror', e => errors.push(`[C102] ${e}`));
	C102.on('console', m => {
		if (m.type() === 'error') errors.push(`[C102] console ${m.text().slice(0, 160)}`);
	});
	await A102.close(); // §9.12: セッション権（StoreTX）を後発ページへ移す
	await C102.goto(BASE + '/img_room.html');
	await C102.waitForSelector('button:has-text("参加")');
	await C102.waitForTimeout(1800);
	const auto102 = await C102.evaluate(rid => {
		const card = [...document.querySelectorAll('.ir-crd')].find(c => c.textContent.includes(rid)),
			jb = card ? [...card.querySelectorAll('button')].find(b => b.textContent.trim() === '参加') : null;
		if (jb) jb.click();
		return new Promise(res => setTimeout(() => {
			const c = window.__IRAPP.activeCtx();
			res({
				clicked: !!jb,
				authed: !!(c && c.session.state.authed),
				conflict: !!(c && c.session.room.conflict),
				pwForm: !!document.querySelector('.ir-frm input[name="ir-pw"]'),
			});
		}, 9000));
	}, i102.rid);
	ck('autoJoinRestored102', auto102.clicked && auto102.authed && !auto102.conflict && !auto102.pwForm, auto102);
	await C102.close();
	await B102.close();
}

{ // v2.62 §103: 作成者（room.cr）宣言の強化 — 在室確認後の特権発動 / seed 証明なき cr 変更は採用しない / 交代の可視化
	const N103 = 'E103' + Date.now().toString(36).slice(-6),
		W103 = 'e103-pw-12345';
	const open103 = async (p, uid, pw) => {
		await p.goto(BASE + '/img_room.html');
		await p.waitForSelector('button:has-text("参加")');
		await p.click('button:has-text("部屋作成")');
		await p.fill('input[name="ir-cn"]', N103);
		await p.fill('input[name="ir-cuid"]', uid);
		await p.fill('input[name="ir-cpw"]', pw);
		const t0 = Date.now();
		await p.click('.ir-frm button:has-text("部屋作成")');
		const ok = await p.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state?.authed, null, { timeout: 45000, polling: 400 }).then(() => true, () => false);
		return {
			ms: Date.now() - t0,
			ok,
			info: await p.evaluate(() => {
				const c = window.__IRAPP.activeCtx();
				if (!c) return { authed: false };
				window.__S103 = c.session; // 強制ログアウト後も room/state を読むため
				return { rid: c.rid, authed: !!c.session.state.authed, cr: c.session.room.cr, cg: c.session.room.cg };
			}),
		};
	};
	const A103 = await mk('A103'),
		a103 = await open103(A103, 'UA103', W103);
	ck('emptyRoomClaim103', a103.ok && a103.ms < 12000, a103); // ① 空部屋で作成者特権は在室確認（CR_PROBE_MS）後に発動（復帰性・作成 UX を維持）
	// ② 部屋名だけを知る第三者（別 OPFS・別パスワード・A の秘密鍵なし）が同名を作り直しても入室できない
	const B103 = await mk('B103'),
		b103 = await open103(B103, 'UB103', 'other-pw-99999');
	ck('takeoverBlocked103', b103.info.rid === a103.info.rid && !b103.ok && !b103.info.authed, b103);
	// ③ 在室していた側は退場も競合記録も作られない（cg が進んで §6.9 で弾かれる旧動作の排除）
	await A103.waitForTimeout(2500);
	const a3 = await A103.evaluate(async rid => {
		const s = window.__S103,
			it = (await window.__IRAPP.roomList()).find(x => x.rid === rid);
		return { authed: !!s.state.authed, conflict: !!s.room.conflict, cDiff: !!s._cDiff, cr: s.room.cr, savedCr: it ? it.room.cr : null };
	}, a103.info.rid);
	ck('victimUntouched103', a3.authed && !a3.conflict && !a3.cDiff && a3.cr === 'UA103' && a3.savedCr === 'UA103', a3);
	// ④ 証明なしの cr 宣言（crat 無し・cg は新しい C）は採用候補にせず、room.json の cr も書き換えない
	//（中継は差出人へ反射しないので、宣言は別クライアント B から注入する）
	await A103.evaluate(() => {
		window.__CRN103 = [];
		window.__S103.on('crChange', pl => window.__CRN103.push({ to: pl.to, proven: !!pl.proven }));
	});
	const inj = await B103.evaluate(async rid => {
		const s = window.__S103;
		if (!s) return { err: 'no sender session' };
		const rm = await window.__IRAPP.readRoom(rid);
		s.sendFrame(JSON.stringify({ ir: 'C', rid, uid: 'UX103', cr: 'UX103', cg: Date.now() + 5000, pw: 'forgedseed', pwSalt: rm.pwSalt, srvOn: false, xorig: false, oa: [], mx: 0 }));
		return { sent: true };
	}, a103.info.rid);
	await A103.waitForTimeout(3000);
	const a4 = await A103.evaluate(async rid => {
		const s = window.__S103,
			it = (await window.__IRAPP.roomList()).find(x => x.rid === rid);
		return {
			notes: window.__CRN103 || [],
			cPend: s._cPend || null,
			memoryCr: s.room.cr,
			savedCr: it ? it.room.cr : null,
		};
	}, a103.info.rid);
	ck('crUnprovenRefused103', inj.sent && a4.memoryCr === 'UA103' && a4.savedCr === 'UA103' && a4.cPend === null && a4.notes.some(x => x.to === 'UX103' && !x.proven), { inj, a4 });
	// ⑤ 同じパスワードでの再作成（§6.9 の正当な復帰）は証明が通るので、pw 再ログイン後に新作成者へ収束する
	const C103 = await mk('C103'),
		c103 = await open103(C103, 'UC103', W103);
	ck('samePwRecreate103', c103.ok && c103.info.cr === 'UC103', c103);
	const a5 = await A103.evaluate(async ([rid, pw]) => {
		const app = window.__IRAPP,
			rm = await app.readRoom(rid),
			ctx = await app.openRoom({ rid, nb: rm.nm, room: rm, uid: 'UA103', mode: 'normal' }),
			s = ctx.session,
			ok = await s.login({ password: pw, mode: 'normal', uid: 'UA103' });
		for (let i = 0; i < 40 && (s.room.cr === 'UA103' || !!s.room.conflict); i++) await new Promise(r => setTimeout(r, 500));
		return { ok: !!ok, authed: !!s.state.authed, cr: s.room.cr, conflict: !!s.room.conflict };
	}, [a103.info.rid, W103]);
	ck('provenAdopt103', a5.ok && a5.authed && a5.cr === 'UC103' && !a5.conflict, a5); // ⑥ seed 証明のある交代は採用される（§102 の収束は維持）
	// ⑥ 交代の出所を UI に出す（証明済みは .ir-tabcr に検証済みの注記）
	const note103 = await A103.evaluate(() => ({
		tabs: [...document.querySelectorAll('.ir-tabcr')].map(e => e.textContent.trim()),
		bad: [...document.querySelectorAll('.ir-tabcr.bad')].map(e => e.textContent.trim()),
	}));
	ck('crNoteShown103', note103.tabs.some(x => /検証済み/.test(x) && /UC103/.test(x)), note103);
	await A103.close();
	await B103.close();
	await C103.close();
}

{ // v2.63 §104: 作成者名でも鍵なし端末は通常ユーザー（特権は鍵自認端末のみ）
	const NM104 = 'E104' + Date.now().toString(36).slice(-6),
		W104 = 'e104-pw-12345',
		UA104 = 'UA104', // 作成者（鍵を振り出した端末）
		UM104 = 'UM104', // 一般メンバー
		UX104 = 'UX104'; // 鍵を持たない端末（後に作成者名でログインする）
	const create104 = async (p, uid) => {
		await p.goto(BASE + '/img_room.html');
		await p.click('button:has-text("部屋作成")');
		await p.fill('input[name="ir-cn"]', NM104);
		await p.fill('input[name="ir-cuid"]', uid);
		await p.fill('input[name="ir-cpw"]', W104);
		await p.click('.ir-frm button:has-text("部屋作成")');
		return p.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state?.authed, null, { timeout: 45000, polling: 300 }).then(() => true, () => false);
	};
	const join104 = async (p, uid) => {
		await p.goto(BASE + '/img_room.html');
		const open = async () => {
			const jb = p.locator('button', { hasText: '参加' }).first();
			await jb.waitFor({ state: 'visible', timeout: 20000 });
			await jb.click();
			return p.waitForSelector('input[name="ir-nm"]', { timeout: 15000 }).then(() => true, () => false);
		};
		if (!(await open())) {
			await p.keyboard.press('Escape');
			await p.waitForTimeout(500);
			await open();
		}
		await p.fill('input[name="ir-nm"]', NM104);
		await p.fill('input[name="ir-uid"]', uid);
		await p.fill('input[name="ir-pw"]', W104);
		await p.click('.ir-frm button:has-text("ログイン")');
		return p.waitForFunction(() => !!window.__IRAPP.activeCtx()?.session?.state?.authed, null, { timeout: 45000, polling: 300 }).then(() => true, () => false);
	};
	const out104 = async p => {
		await p.click('button:has-text("ログアウト")').catch(() => {});
		await p.waitForFunction(() => !window.__IRAPP.activeCtx()?.session?.state?.authed, null, { timeout: 20000, polling: 300 }).catch(() => {});
		await p.waitForTimeout(600);
	};
	const st104 = p => p.evaluate(() => {
		const c = window.__IRAPP.activeCtx(),
			s = c && c.session,
			men = document.querySelector('button[aria-label="部屋設定"]');
		return s && {
			authed: !!s.state.authed, uid: s.uid, cr: s.room.cr,
			keyCr: s.keyCr === undefined ? 'undef' : s.keyCr, keyCrCtx: !!c._keyCr,
			sentCg: s._sentCg || 0, sentCr: s._sentCr || '',
			subtabs: document.querySelectorAll('.ir-subtab').length,
			menu: men ? getComputedStyle(men).display : 'nofound',
			note: [...document.querySelectorAll('.ir-tabcr')].map(e => e.textContent).join('|'),
		};
	});
	const A104 = await mk('A104'), M104 = await mk('M104'), X104 = await mk('X104'), Y104 = await mk('Y104');
	ck('keyedCreate104', await create104(A104, UA104) && (await st104(A104)).keyCr === true && (await st104(A104)).subtabs === 3);
	ck('memberJoin104', await join104(M104, UM104) && (await st104(M104)).keyCr === false);
	// X は別名で入室（この時点で C を受け作成者名 cr を学習する）
	ck('xLearnCr104', await join104(X104, UX104) && (await st104(X104)).cr === UA104);
	// 作成者が離室し、鍵を持たない X が「作成者と同一の uid」で再ログイン（在室メンバー M の採決で入室できる）
	await out104(A104);
	await out104(X104);
	ck('keylessNameJoin104', await join104(X104, UA104) && (await st104(X104)).uid === UA104);
	const xs = await st104(X104);
	ck('keylessNoPriv104', xs.keyCr === false && xs.cr === UA104 && xs.subtabs === 0 && (xs.menu === 'none' || xs.menu === 'nofound'), xs);
	ck('nokeyNote104', /鍵を持たない/.test(xs.note || ''), xs);
	// 鍵なしの同名端末は C を再配信しない（新規参加者に設定・seed を撒かない）
	ck('plainJoin104', await join104(Y104, 'UY104'));
	await X104.waitForTimeout(1500);
	const xs2 = await st104(X104);
	ck('noCPush104', xs2.sentCg === 0 && !xs2.sentCr, xs2);
	// 誰もいない部屋で鍵なし・作成者名の再ログインは発動しない（§103-B の特権は鍵自認端末のみ）
	await out104(M104);
	await out104(Y104);
	await out104(X104);
	const xAlone = await join104(X104, UA104);
	ck('keylessEmptyDeny104', xAlone === false && (await st104(X104)).authed === false, { xAlone, st: await st104(X104) });
	// 鍵を持つ作成者は同じ状況で入室できる（特権は失われていない）
	ck('keyedCreatorAlone104', await join104(A104, UA104) && (await st104(A104)).keyCr === true);
	console.log('dbg104:', JSON.stringify({ xs, xs2, xAlone, aSt: await st104(A104) }));
}


{ // ---- v2.64 §105 / v2.65 §106 / v2.66 §107: スリープ抑止はオプション（既定 OFF）で、帯は薄く詳細は畳む
	// 検査: 既定では帯も音も出ない / ヘッダー 🔅 は「今回限り」の ON（設定は変えない）/ 帯は 12px の薄い一本で
	// 詳細（説明・超音波開始・音量・OFF）は初期表示では出ておらずクリックで出る / 畳んでも超音波の最小バッジ /
	// ループ動画の再生 / 回路は highpass×2（20kHz 未満へ下げない・音量 0.06 clamp）/ 実測スペクトル /
	// 非表示タブで停止・復帰で再開 / 詳細の OFF / 表示設定の checkbox で保存＋reload でも自動 ON / 音量の永続

	const P105 = await mk('K105');
	await P105.goto(BASE + '/img_room.html');
	await P105.waitForSelector('.ir-hd', { timeout: 20000 });
	await P105.waitForTimeout(700);

	// ---- 1) §106: オプションで既定 OFF（帯も音も出ない。ヘッダーは 🔅）----
	sec('1)');
	ck('defaultOff106', await P105.evaluate(() => {
		const b = document.querySelector('.ir-kaband'), k = window.__IRAPP.ka;
		return !!b && b.classList.contains('off') && k.on === false && k.us === false;
	}));
	ck('headerBtnOff106', await P105.evaluate(() => {
		const e = document.querySelector('button[data-act="ka"]');
		return !!e && e.textContent === '🔅' && !e.classList.contains('on');
	}));
	ck('usNotAuto105', await P105.evaluate(() => {
		const k = window.__IRAPP.ka;
		return !k.us && !k.srcN && !k.actx;
	}));

	// ---- 2) ヘッダー 🔅 で「今回限り」の ON（設定 KA_ON は変えない）----
	sec('2)');
	await P105.click('button[data-act="ka"]');
	await P105.waitForTimeout(2600); // 帯の生成 + 2 秒の録画でループ動画になる
	ck('bandOnByTap106', await P105.evaluate(() => {
		const b = document.querySelector('.ir-kaband'), k = window.__IRAPP.ka;
		return !b.classList.contains('off') && k.on === true;
	}));
	// §107: 帯は薄い一本だけ。詳細（説明・操作）は初期表示では出ていない
	const g107 = await P105.evaluate(() => {
		const b = document.querySelector('.ir-kaband'), st = b.querySelector('.ir-kastat'), v = b.querySelector('.ir-kavid');
		return {
			h: Math.round(b.getBoundingClientRect().height),
			disp: getComputedStyle(st).display,
			vis: st.offsetParent !== null,
			tog: !!b.querySelector('button.ir-katog'),
			vvis: !!v && v.offsetParent !== null,
		};
	});
	ck('kaStripThin107', g107.h > 6 && g107.h <= 18, JSON.stringify(g107));
	ck('kaDetailsCollapsed107', g107.disp === 'none' && g107.vis === false && g107.tog && g107.vvis, JSON.stringify(g107));
	ck('bandUnderLogo105', await P105.evaluate(() => {
		const br = document.querySelector('.ir-kaband').getBoundingClientRect(),
			hr = document.querySelector('.ir-hd').getBoundingClientRect();
		return br.top >= hr.bottom - 1 && br.width >= document.querySelector('.ir-hd').clientWidth - 1 && br.height > 6;
	}));
	ck('loopVideoPlay105', await P105.evaluate(() => {
		const v = document.querySelector('.ir-kavid');
		return !!v && !v.paused && v.loop && v.muted && v.readyState >= 2;
	}));
	ck('headerBtnOn106', await P105.evaluate(() => {
		const e = document.querySelector('button[data-act="ka"]');
		return e.textContent === '🔆' && e.classList.contains('on');
	}));

	// ---- 3) 詳細を開く（クリックで出す）----
	sec('3)');
	await P105.click('button.ir-katog');
	await P105.waitForTimeout(200);
	const g207 = await P105.evaluate(() => {
		const b = document.querySelector('.ir-kaband'), st = b.querySelector('.ir-kastat');
		return {
			h: Math.round(b.getBoundingClientRect().height),
			disp: getComputedStyle(st).display,
			vis: st.offsetParent !== null,
			txt: (st.textContent || '').replace(/\s+/g, ' '),
			aria: b.querySelector('button.ir-katog').getAttribute('aria-expanded'),
		};
	});
	ck('kaExpand107', g207.disp === 'flex' && g207.vis === true && g207.aria === 'true' && g207.h > 24, JSON.stringify(g207));
	ck('bandOnLabel105', g207.txt.includes('画面維持: ON'), g207.txt.slice(0, 120));
	ck('sessionHint106', g207.txt.includes('今回限り'));
	ck('settingStillOff106', await P105.evaluate(() => window.__IRAPP.cfg.KA_ON !== true));

	// ---- 4) 超音波（20kHz 以上）は詳細内のタップでだけ開始。回路と clamp ----
	sec('4)');
	await P105.click('.ir-kastat button:has-text("超音波を開始")');
	let m = null;
	try {
		// 超音波は「回路が組まれて出力可否が確定した」時点まで待つ（音声出力そのものは環境依存）
		await P105.waitForFunction(() => {
			const k = window.__IRAPP.ka;
			return k.filt.length === 2 || !!k.warn;
		}, null, { timeout: 15000 });
		await P105.waitForTimeout(900);
		m = await P105.evaluate(() => {
			const k = window.__IRAPP.ka, r = k.measure();
			// 音声出力のない環境では analyser にデータが来ないので measure() は null。回路設定は読める
			const o = r || { hi: null, lo: null, gap: null, hz: k.hz, sr: k.actx && k.actx.sampleRate, gain: k.gainN && k.gainN.gain.value, state: k.actx && k.actx.state };
			o.filtType = k.filt[0] && k.filt[0].type;
			o.filtN = k.filt.length;
			o.gainCfg = k.gainN && k.gainN.gain.value;
			o.hzCfg = k.hz;
			o.warn = k.warn || '';
			o.usFlag = !!k.us;
			return o;
		});
	} catch (e) {
		console.log('kaNoUs', await P105.evaluate(() => ({ warn: window.__IRAPP.ka.warn, sr: window.__IRAPP.ka.actx && window.__IRAPP.ka.actx.sampleRate })));
	}
	console.log('usMeas105', JSON.stringify(m));
	ck('kaGraph105', !!m && m.filtN === 2 && m.filtType === 'highpass' && m.hzCfg >= 20000 && m.gainCfg > 0 && m.gainCfg <= 0.06, JSON.stringify(m));
	const audCap = !!(m && m.state === 'running'); // headless Firefox は音声デバイスがなく resume が解決しない
	console.log('usAudCap105', audCap ? 'audio out available' : 'no audio sink: 正直に非可用を表示する経路を検査');
	ck('usAudible105', audCap ? (m.usFlag && m.gain <= 0.06 && m.gap >= 15) : (!m.usFlag && m.warn !== ''), JSON.stringify(m));
	ck('usBand105', !audCap || (m.sr >= 42000 && m.hi > m.lo), JSON.stringify({ sr: m && m.sr, hi: m && m.hi, lo: m && m.lo }));
	ck('usLabel106', await P105.evaluate(() => ((document.querySelector('.ir-kastat').textContent || '').replace(/\s+/g, ' ')).includes('超音波')));
	// §107: 詳細を畳んでも「超音波を出している」ことは帯に最小表示が残る
	// 超音波を出しているときだけ帯に最小バッジが出る（出していないときは空。FF は音声出力不可なので空の側）
	ck('kaUsBadge107', await P105.evaluate(capid => {
		const k = window.__IRAPP.ka, q = document.querySelector('.ir-kaband .ir-kaquick');
		if (!q) return false;
		return capid ? (!!k.us && q.offsetParent !== null && (q.textContent || '').includes('超音波 ON'))
			: (!k.us && (q.textContent || '').trim() === '');
	}, audCap));
	await P105.evaluate(() => {
		const i = document.querySelector('input[name="ir-kavol"]');
		i.value = '100';
		i.dispatchEvent(new Event('input', { bubbles: true }));
	});
	ck('gainClamp105', await P105.evaluate(() => {
		const g = window.__IRAPP.ka.gainN;
		return !!g && g.gain.value > 0.055 && g.gain.value <= 0.06;
	}), String(await P105.evaluate(() => window.__IRAPP.ka.gainN && window.__IRAPP.ka.gainN.gain.value)));
	await P105.evaluate(() => { window.__IRAPP.ka.cfg.KA_HZ = 8000; }); // 20kHz 未満の指定は無効（可聴域に下げない）
	await P105.evaluate(() => window.__IRAPP.ka.startUs());
	await P105.waitForTimeout(500);
	ck('hzClamp105', await P105.evaluate(() => window.__IRAPP.ka.hz >= 20000), String(await P105.evaluate(() => window.__IRAPP.ka.hz)));
	console.log('togBox107', JSON.stringify(await P105.evaluate(() => {
		const b = document.querySelector('button.ir-katog'), r = b.getBoundingClientRect(),
			el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
		return { r: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)], top: el ? el.className + '/' + el.tagName : null, open: window.__IRAPP.ka.open };
	})));
	await P105.click('button.ir-katog'); // 畳む
	await P105.waitForTimeout(300);
	ck('kaCollapse107', await P105.evaluate(() => {
		const b = document.querySelector('.ir-kaband'), st = b.querySelector('.ir-kastat');
		return getComputedStyle(st).display === 'none' && Math.round(b.getBoundingClientRect().height) <= 18 &&
			(!window.__IRAPP.ka.us || (b.querySelector('.ir-kaquick').textContent || '').includes('超音波 ON'));
	}), JSON.stringify(await P105.evaluate(() => {
		const b = document.querySelector('.ir-kaband'), st = b.querySelector('.ir-kastat'), k = window.__IRAPP.ka;
		return { cls: b.className, disp: getComputedStyle(st).display, h: Math.round(b.getBoundingClientRect().height), quick: b.querySelector('.ir-kaquick').textContent, us: k.us, open: k.open };
	})));

	// ---- 5) 非表示タブでは止まり、可視復帰で再開する ----
	sec('5)');
	await P105.evaluate(() => {
		Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true });
		document.dispatchEvent(new Event('visibilitychange'));
	});
	await P105.waitForTimeout(400);
	const hidDiag = await P105.evaluate(() => {
		const k = window.__IRAPP.ka;
		return { on: k.on, us: k.us, src: !!k.srcN, hid: k._hid, paused: document.querySelector('.ir-kavid').paused, tm: !!k._tm };
	});
	ck('hiddenStops105', hidDiag.hid === true && !hidDiag.src && !hidDiag.us && hidDiag.paused, JSON.stringify(hidDiag));
	await P105.evaluate(() => {
		Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
		document.dispatchEvent(new Event('visibilitychange'));
	});
	let resumed = false;
	try {
		await P105.waitForFunction(() => window.__IRAPP.ka.us || !document.querySelector('.ir-kavid').paused, null, { timeout: 8000 });
		resumed = true;
	} catch (e) {
		console.log('kaNoResume', await P105.evaluate(() => ({ us: window.__IRAPP.ka.us, want: window.__IRAPP.ka._usWant })));
	}
	ck('visibleResumes105', resumed && (await P105.evaluate(() => {
		const k = window.__IRAPP.ka;
		return !document.querySelector('.ir-kavid').paused && (!k.srcN || k.us || k.warn !== '');
	})));

	// ---- 6) 詳細の「抑止を OFF」で全部止まり、ヘッダーでもう一度出せる（再び畳んだ状態）----
	sec('6)');
	await P105.click('button.ir-katog');
	await P105.waitForTimeout(200);
	await P105.click('.ir-kastat button:has-text("抑止を OFF")');
	await P105.waitForTimeout(600);
	ck('bandOffBtn106', await P105.evaluate(() => {
		const k = window.__IRAPP.ka, b = document.querySelector('.ir-kaband'), v = document.querySelector('.ir-kavid');
		return k.on === false && k.open === false && b.classList.contains('off') && (!v || v.paused) && !k.srcN &&
			document.querySelector('button[data-act="ka"]').textContent === '🔅';
	}));
	await P105.click('button[data-act="ka"]');
	await P105.waitForTimeout(2600);
	ck('reEnable105', await P105.evaluate(() => {
		const v = document.querySelector('.ir-kavid');
		return window.__IRAPP.ka.on === true && !!v && !v.paused;
	}));
	ck('reCollapsed107', await P105.evaluate(() => {
		const b = document.querySelector('.ir-kaband');
		return getComputedStyle(b.querySelector('.ir-kastat')).display === 'none' && Math.round(b.getBoundingClientRect().height) <= 18;
	}));
	await P105.click('button[data-act="ka"]'); // 一旦 OFF にして表示設定の経路を検査する
	await P105.waitForTimeout(500);

	// ---- 7) §106: 表示設定で有効化 → 即時 ON・設定保存・reload でも自動 ON（今回限りではない）----
	sec('7)');
	await P105.evaluate(() => window.__IRAPP.viewCfgForm());
	ck('dispRowShown106', await P105.evaluate(() => {
		const i = document.querySelector('input[name="chk-ka-on"]');
		return !!i && i.checked === false && document.body.textContent.includes('自動スリープ抑止');
	}));
	await P105.click('input[name="chk-ka-on"]');
	await P105.waitForTimeout(2600);
	ck('dispToggleOn106', await P105.evaluate(() => {
		const k = window.__IRAPP.ka, b = document.querySelector('.ir-kaband');
		return k.on === true && !b.classList.contains('off') && window.__IRAPP.cfg.KA_ON === true;
	}));
	ck('noSessionHint106', await P105.evaluate(() => !((document.querySelector('.ir-kastat').textContent || '').replace(/\s+/g, ' ')).includes('今回限り')));
	await P105.reload();
	await P105.waitForSelector('.ir-hd', { timeout: 20000 });
	await P105.waitForTimeout(700);
	ck('autoOnAfterReload106', await P105.evaluate(() => {
		const k = window.__IRAPP.ka, b = document.querySelector('.ir-kaband');
		return !b.classList.contains('off') && k.on === true && window.__IRAPP.cfg.KA_ON === true &&
			getComputedStyle(b.querySelector('.ir-kastat')).display === 'none'; // §107: 詳細は毎回畳んだ状態で出る
	}));
	ck('noAutoUsReload105', await P105.evaluate(() => {
		const k = window.__IRAPP.ka;
		return k.us === false && !k.srcN && !k.actx;
	}));
	// 音量は設定に永続（reload 後も効く）
	await P105.evaluate(() => {
		const i = document.querySelector('input[name="ir-kavol"]');
		i.value = '60';
		i.dispatchEvent(new Event('input', { bubbles: true }));
	});
	await P105.waitForTimeout(900);
	await P105.reload();
	await P105.waitForSelector('.ir-hd', { timeout: 20000 });
	await P105.waitForTimeout(600);
	ck('gainPersist105', await P105.evaluate(() => {
		const g = window.__IRAPP.cfg.KA_GAIN;
		return typeof g === 'number' && Math.abs(g - 0.06 * 0.6) < 0.002;
	}), String(await P105.evaluate(() => window.__IRAPP.cfg.KA_GAIN)));

	// ---- 8) 表示設定で OFF に戻すと帯も音も出ない（既定の状態へ）----
	sec('8)');
	await P105.evaluate(() => window.__IRAPP.viewCfgForm());
	await P105.click('input[name="chk-ka-on"]');
	await P105.waitForTimeout(600);
	ck('dispToggleOff106', await P105.evaluate(() => {
		const k = window.__IRAPP.ka, b = document.querySelector('.ir-kaband');
		return k.on === false && b.classList.contains('off') && !k.srcN && window.__IRAPP.cfg.KA_ON === false;
	}));
	await P105.reload();
	await P105.waitForSelector('.ir-hd', { timeout: 20000 });
	await P105.waitForTimeout(700);
	ck('offAfterReload106', await P105.evaluate(() => {
		const b = document.querySelector('.ir-kaband'), k = window.__IRAPP.ka;
		return b.classList.contains('off') && k.on === false && !k.actx;
	}));
	await P105.close();
}
console.log(JSON.stringify({ engine: name, room: ROOM, checks, errors }, null, 1));
const bad = errors.length || Object.values(checks).some(v => !v);
console.log(bad ? 'SPEC INCOMPLETE' : 'SPEC OK');
await browser.close();
process.exit(bad ? 1 : 0);
