// Setup.md → setup.html 自動生成（spec §73）
// セットアップガイドの HTML 版。landing.html と同じ見た目（style ブロックを流用）で、
// bash/ini コードブロックには 📁 ワンクリックコピー（pre.cmd）を付与する。
// 正は Setup.md のまま。変更後に `node tools/setup_html.mjs` で再生成する。
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGETS = (process.argv.length > 2 ? process.argv.slice(2) : ['Setup.md|setup.html', 'CertTrust.md|CertTrust.html'])
	.map(a => a.split('|'));
const landing = fs.readFileSync(path.join(ROOT, 'landing.html'), 'utf8');
const style = (landing.match(/<style>[\s\S]*?<\/style>/) || [''])[0];
const esc = x => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const inline = t => esc(t)
	.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, u) => {
		const base = u.replace(/^\.\//, '').replace(/\.md$/, '.html'),
			cand = [base, base.toLowerCase()].map(c => path.join(ROOT, c)).find(f => fs.existsSync(f));
		return `<a href="${cand ? './' + path.relative(ROOT, cand) : u}">${t}</a>`;
	})
	.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
	.replace(/`([^`]+)`/g, '<code>$1</code>');
const tally = txt => { // 「A2.1 見出し」→ 丁符 + 残り
	const m = /^([0-9]+|[A-Z][0-9]*(?:\.[0-9]+)*)(?:[.．\s　]|$)(.*)$/.exec(txt);
	if (!m) return txt;
	return `<span class="tally">${m[1]}</span>${m[2]}`;
};
function build(mdSrc) {
const out = [];
let list = null; // 'ul' | 'ol' | null
let quote = [];
const closeList = () => {
	if (list) {
		out.push(`</${list}>`);
		list = null;
	}
};
const closeQuote = () => {
	if (quote.length) {
		out.push(`<div class="warnbox">${quote.join('<br>')}</div>`);
		quote = [];
	}
};
const z = { title: '' };
const lines = mdSrc.split('\n');
for (let i = 0; i < lines.length; i++) {
	const raw = lines[i];
	const l = raw.trimEnd();
	if (/^```/.test(l.trim())) { // フェンス
		closeList();
		closeQuote();
		const lang = l.trim().slice(3).trim();
		const buf = [];
		i++;
		while (i < lines.length && !/^```/.test(lines[i].trim())) {
			buf.push(lines[i]);
			i++;
		}
		const cls = /^(bash|sh|ini|powershell)$/i.test(lang) ? ' class="cmd"' : '';
		out.push(`<pre${cls}>${esc(buf.join('\n'))}</pre>`);
		continue;
	}
	if (/^#{1,4}\s/.test(l)) {
		closeList();
		closeQuote();
		const lv = (l.match(/^#+/) || ['#'])[0].length;
		const txt = l.slice(lv).trim();
		if (lv === 1) { z.title = txt; continue; } // h1 はタイトル抽出のみ（重複出力しない）
		out.push(`<h${lv}>${tally(txt)}</h${lv}>`);
		continue;
	}
	if (/^---+\s*$/.test(l)) {
		closeList();
		closeQuote();
		out.push('<hr>');
		continue;
	}
	if (/^>\s?/.test(l)) {
		closeList();
		quote.push(inline(l.replace(/^>\s?/, '')));
		continue;
	}
	if (/^\|/.test(l)) { // テーブル（ヘッダ + 仕切り + 行）
		closeList();
		closeQuote();
		const tbl = [];
		while (i < lines.length && /^\|/.test(lines[i].trimEnd())) {
			tbl.push(lines[i].trim());
			i++;
		}
		i--;
		const rows = tbl.filter(r => !/^\|[\s|:-]+\|?$/.test(r));
		out.push('<table>');
		rows.forEach((r, ri) => {
			const cells = r.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => inline(c.trim()));
			const tag = ri === 0 ? 'th' : 'td';
			out.push(`<tr>${cells.map(c => `<${tag}>${c}</${tag}>`).join('')}</tr>`);
		});
		out.push('</table>');
		continue;
	}
	const ul = /^-\s+(.*)$/.exec(l);
	const ol = /^\d+\.\s+(.*)$/.exec(l);
	if (ul || ol) {
		const want = ul ? 'ul' : 'ol';
		if (list !== want) {
			closeList();
			out.push(`<${want}>`);
			list = want;
		}
		out.push(`<li>${inline((ul || ol)[1])}</li>`);
		continue;
	}
	closeList();
	closeQuote();
	if (l === '') continue;
	out.push(`<p>${inline(l)}</p>`);
}
closeList();
closeQuote();
return { body: out.join('\n'), title: z.title };
}

for (const [mdName, htmlName] of TARGETS) {
const md = fs.readFileSync(path.join(ROOT, mdName), 'utf8');
const { body, title } = build(md);
const html = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}（ImageRoom）</title>
${style}
</head>
<body>
	<h1>${esc(title)}</h1>
	<p class="sub"><a href="./landing.html">← ランディングへ</a> · 正（ソース）は <a href="./${mdName}">${mdName}</a>。この HTML 版は <code>node tools/setup_html.mjs</code> で自動生成（各コマンド欄右上 📋 でコピー可）</p>
${body}
	<footer>ImageRoom · ${esc(title)}（HTML 版・自動生成）</footer>
<script>
// 各 pre.cmd に 📋（ワンクリックコピー）。https 以外では textarea フォールバック
document.querySelectorAll('pre.cmd').forEach(function (p) {
	const txt = p.innerText;
	const b = document.createElement('button');
	b.type = 'button';
	b.className = 'copybtn';
	b.textContent = '\\ud83d\\udccb';
	b.setAttribute('aria-label', 'ブロックをコピー');
	const fb = function () {
		const ta = document.createElement('textarea');
		ta.value = txt;
		ta.style.position = 'fixed';
		ta.style.opacity = '0';
		document.body.appendChild(ta);
		ta.select();
		let ok = false;
		try {
			ok = document.execCommand('copy');
		} catch (e) {
			ok = false;
		}
		ta.remove();
		return ok;
	};
	const mark = function (ok) {
		b.textContent = ok ? '\\u2705' : '\\u26a0\\ufe0f';
		setTimeout(function () {
			b.textContent = '\\ud83d\\udccb';
		}, 1600);
	};
	b.addEventListener('click', function () {
		if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(txt).then(function () {
			mark(true);
		}, function () {
			mark(fb());
		});
		else mark(fb());
	});
	p.appendChild(b);
});
</script>
</body>
</html>
`;
fs.writeFileSync(path.join(ROOT, htmlName), html, 'utf8');
console.log(htmlName + ':', (html.length / 1024).toFixed(1), 'KB · pre.cmd:', (html.match(/<pre class="cmd">/g) || []).length, '· table:', (html.match(/<table>/g) || []).length);
}
