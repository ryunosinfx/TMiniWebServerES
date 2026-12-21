// Node で QR を作る（ブラウザ版と同じ qrcode.es.min.js / jsQR を使う）。
// ライブラリの DOM 側（SvgQRCode）は使わず、makeCode が内部で作る QRCodeModel だけを取り出して
// 自前で SVG / 端末用 ASCII / RGBA ビットマップに展開する（§6.4 の「生成→復号→照合」を canvas 無しで再現）。
import { SvgQRCode } from '../wwwroot/modules/qrcode.es.min.js';
import { jsQR } from '../wwwroot/modules/jsQR/jsQR.es.min.nosjis.js';

// QRErrorCorrectLevel（このバンドルの内部値。復号検証で実証するので直書きでよい）
const LV = { L: 1, M: 0, Q: 3, H: 2 };

// テキストからモジュール行列（getModuleCount/isDark）を作る
export function qrMatrix(text, level = 'H') {
	const q = new SvgQRCode({ title: '' }, '', 256, 256, '#000000', '#ffffff', LV[level] ?? LV.H);
	let md = null;
	q.drawer = { draw(m) { md = m; } }; // DOM 描画の代わりにモデルを拾う
	q.makeImage = () => {}; // elm への書き込みはしない
	q.makeCode(String(text));
	if (!md || typeof md.getModuleCount !== 'function') throw Error('QR: モデルが取得できません');
	return md;
}

export function toSvg(md, cell = 8, quiet = 4) {
	const n = md.getModuleCount(),
		sz = (n + quiet * 2) * cell;
	let d = '';
	for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
		if (!md.isDark(r, c)) continue;
		const x = (c + quiet) * cell,
			y = (r + quiet) * cell;
		d += `M${x} ${y}h${cell}v${cell}h-${cell}z`;
	}
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${sz}" height="${sz}" viewBox="0 0 ${sz} ${sz}" ` +
		`shape-rendering="crispEdges"><rect width="${sz}" height="${sz}" fill="#ffffff"/><path d="${d}" fill="#000000"/></svg>\n`;
}

// 端末表示用（モジュール 1 行 = 1 行、横 2 文字。画面から読み取れるサイズの想定）
export function toAscii(md, quiet = 2) {
	const n = md.getModuleCount();
	const blank = '  '.repeat(quiet + n + quiet),
		rows = [];
	for (let r = 0; r < n; r++) {
		let s = '';
		for (let i = 0; i < quiet; i++) s += '  ';
		for (let c = 0; c < n; c++) s += md.isDark(r, c) ? '██' : '  ';
		for (let i = 0; i < quiet; i++) s += '  ';
		rows.push(s);
	}
	return [blank, ...rows, blank].join('\n');
}

// jsQR 検証用 RGBA（白黒 + 静穏域）
export function toRgba(md, scale = 4, quiet = 4) {
	const n = md.getModuleCount(),
		sz = (n + quiet * 2) * scale,
		buf = new Uint8ClampedArray(sz * sz * 4);
	for (let y = 0; y < sz; y++) for (let x = 0; x < sz; x++) {
		const r = Math.floor(y / scale) - quiet,
			c = Math.floor(x / scale) - quiet,
			dark = r >= 0 && r < n && c >= 0 && c < n && md.isDark(r, c);
		const v = dark ? 0 : 255,
			i = (y * sz + x) * 4;
		buf[i] = buf[i + 1] = buf[i + 2] = v;
		buf[i + 3] = 255;
	}
	return { data: buf, width: sz, height: sz };
}

// 生成→復号→原文一致（§6.4 と同じ検証を Node で行う。この jsQR ビルドは Promise を返す）
export async function verifyQr(text, level = 'H', scale = 4) {
	const md = qrMatrix(text, level),
		{ data, width, height } = toRgba(md, scale, 4),
		got = await jsQR(data, width, height, { inversionAttempts: 'never' });
	return { ok: !!(got && got.data === text), decoded: got ? got.data || null : null, modules: md.getModuleCount() };
}
