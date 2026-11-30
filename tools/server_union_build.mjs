// tools/server_union_build.mjs — Node.js 用 Union（全内包単一ファイル）ビルド
// サーバーライブラリ一式 + SampleServer + wwwroot の平坦ファイル（デモ一式）を
// 1 ファイルに統合・minify して TMiniWebServerES/SampleServer.union.js に生成する。
// 生成物は CWD 非依存で静的デモを配信し、読み込まれた側で 1 回だけ自動起動する
// （SSH ターミナルでコピペ 1 回 → 起動用。node REPL へ paste でも動く）。
// 使い方: npm run build-union → npm run server-union（または paste）
// 依存は tools/deps/ に隔離（rollup/terser）。imgroom_bundle_lib.mjs と同じパターン。
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFile, writeFile, readdir } from 'node:fs/promises';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const DEPS = join(HERE, 'deps', 'node_modules');

const rollup = await import(pathToFileURL(join(DEPS, 'rollup', 'dist', 'rollup.js')).href);
const { minify } = await import(pathToFileURL(join(DEPS, 'terser', 'main.js')).href);

const input = join(ROOT, 'TMiniWebServerES', 'SampleServer.js');
// CJS 形式 (.cjs) の理由:
//  1) node REPL へ静的 import を paste すると SyntaxError（新 Node では import 文不可、
//     require なら paste で動く）
//  2) ルート package.json が type:module なので .js だと require 版が実行できない
//  3) heredoc でファイル展開して `node xxx.cjs` しても CWD/型設定に依存しない
const output = join(ROOT, 'TMiniWebServerES', 'SampleServer.union.cjs');
const wwwrootDir = join(ROOT, 'wwwroot');

// wwwroot の直下（平坦）ファイルのみ同梱。
// modules/css/one 等のサブディレクトリは ImageRoom 系（巨大・専用 all-in-one あり）のため対象外。
const MIME = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.txt': 'text/plain; charset=utf-8',
};
const files = (await readdir(wwwrootDir, { withFileTypes: true }))
	.filter(e => e.isFile())
	.map(e => e.name)
	.sort();
const assets = [];
for (const f of files) {
	const ext = f.slice(f.lastIndexOf('.'));
	if (!MIME[ext]) {
		console.warn(`skip (unsupported type): wwwroot/${f}`);
		continue;
	}
	assets.push(['/' + f, MIME[ext], await readFile(join(wwwrootDir, f), 'utf8')]);
}

// エントリ（SampleServer.js）への注入コード。
// TMWS / TMiniWebServerES / HttpStatusCode / startSampleServer は SampleServer.js
// の import・定義済みバインディングをそのまま参照する（rollup が同一スコープへ統合）。
// 資産テーブルは minify 後に生テキストとして差し込む（terser は文字列リテラル内で
// 改行できず、チャンク join は圧縮で単一文字列へ畳まれるため、行分割を自作で保証する）。
// 差し込み用プレースホルダ名は mangling から保護する。
const inject = `
// ===== union 部（自動生成）: wwwroot 平坦ファイルの組み込み配信と単一起動 =====
const __U = __UNION_ASSETS__;
for (const [p, t, c] of __U) TMWS.route(p, 'GET', async cl => {
	await cl.writeResponse(c, HttpStatusCode.OK, { 'Content-Type': t });
});
if (!__U.some(a => a[0] === '/')) TMWS.route('/', 'GET', async cl => {
	const i = __U.find(a => a[0] === '/index.html');
	if (i) await cl.writeResponse(i[2], HttpStatusCode.OK, { 'Content-Type': i[1] });
});
if (globalThis.__tmwsUnionStarted !== true) {
	globalThis.__tmwsUnionStarted = true;
	startSampleServer(); // 既定 port 8080。fs 静的は wwwroot があればフォールバックで効く
}
// ===== union 部ここまで =====
`;

// 資産テーブルの生ソース生成（1 行 500 字 + エスケープ余裕でコピペ耐性行長に収める）
const CHUNK = 500;
const tableSrc =
	'[\n' +
	assets
		.map(([p, t, c]) => {
			const strs = [];
			for (let i = 0; i < c.length; i += CHUNK) strs.push(JSON.stringify(c.slice(i, i + CHUNK)));
			const body =
				strs.length === 1
					? strs[0]
					: '[\n\t\t' + strs.join(',\n\t\t') + ',\n\t].join("")';
			return `\t[${JSON.stringify(p)},${JSON.stringify(t)},\n\t\t${body}]`;
		})
		.join(',\n') +
	'\n]';

// argv 'start' 判定の起動は union の単一起動へ統一するため除去する（二重 listen 防止）。
// また entry の export を消す: CJS の `exports.x =` 代入は node REPL paste で
// 'exports is not defined' 例外になるため、union では export 自体を作らない。
const stripArgvStart = code => {
	const stripped = code.replace(
		/if \(process && Array\.isArray\(process\.argv\)[^\n]*\n\s*startSampleServer\(\);?/m,
		'// union: 起動は注入部の単一ガードに統一'
	);
	if (stripped === code) throw new Error('union: SampleServer.js の argv 起動行が見つからない（ソース変更の確認）');
	const noExport = stripped.replace(/^export (const startSampleServer\b)/m, '$1');
	if (noExport === stripped) throw new Error('union: SampleServer.js の export startSampleServer が見つからない（ソース変更の確認）');
	return noExport;
};

const BUILTINS = new Set(['net', 'fs', 'path']);
const bundle = await rollup.rollup({
	input,
	external: id => BUILTINS.has(id),
	plugins: [
		{
			name: 'union-inject',
			transform(code, id) {
				if (!id.endsWith('SampleServer.js')) return null;
				const stripped = stripArgvStart(code);
				if (stripped === code) throw new Error('union: SampleServer.js の argv 起動行が見つからない（ソース変更の確認）');
				return stripped + inject;
			},
		},
	],
	onwarn(w, def) {
		if (w.code === 'CIRCULAR_DEPENDENCY') return;
		def(w);
	},
});
const { output: [chunk] } = await bundle.generate({ format: 'cjs', sourcemap: false });

const min = await minify(chunk.code, {
	module: false, // CJS として解釈
	ecma: 2020,
	mangle: { reserved: ['__UNION_ASSETS__'] },
	compress: { ecma: 2020, passes: 2 },
	// コピペ耐性: beautify で文単位に改行を入れ、超長行を避ける（名前の短縮と圧縮は有効なまま）
	format: { beautify: true, indent_level: 0, max_line_len: 1200, comments: false },
});
if (min.error) throw new Error('terser: ' + min.error);
if (!min.code.includes('__UNION_ASSETS__'))
	throw new Error('union: プレースホルダ __UNION_ASSETS__ が minify 後コードに見つからない');
const code = min.code.replace('__UNION_ASSETS__', tableSrc);

const banner =
	'/* TMiniWebServerES UNION build (Node.js, 1 file CJS: server + SampleServer + wwwroot flat assets). ' +
	'GENERATED by tools/server_union_build.mjs — canonical source is TMiniWebServerES/*.js + wwwroot/ (edit those, then rebuild). */\n';
await writeFile(output, banner + code, 'utf8');
const kb = n => (n / 1024).toFixed(1) + 'KB';
console.log(`built: TMiniWebServerES/SampleServer.union.cjs (${kb(code.length)}, assets: ${assets.length} files ${kb(assets.reduce((s, a) => s + a[2].length, 0))})`);
