export const awaitF = (n = 100) => new Promise(resolve => setTimeout(() => resolve(), n));
// v2.76 §117: デバッグログは既定 OFF。1 フレームに複数回の D()（大きな msg のダンプを含む）が
// 中継のスループットを約 35〜40% 削っていた。TMWS_LOG=on で従来どおりの出力に戻す。L() は常時。
export const STATE = { d: process.env.TMWS_LOG === 'on' };
const L_H = '[log]';
export const L = (m, o, f) => (console.log(`${L_H} ${m}`, o) || (f && typeof f === 'function') ? f(m) : f);
const D_H = '[log]';
export const D = (m, o, f) =>
	STATE.d ? (console.log(`${D_H} ${m}`, o) || (f && typeof f === 'function') ? f(m) : f) : null;
