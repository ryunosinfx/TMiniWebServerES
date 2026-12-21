// wwwroot のブラウザ用モジュール（Y.js / p2p_file.js / auth_challenge.js / ws_client.js など）を
// Node で動かすための最小 shim。ブラウザ API を「実行時にだけ」触るモジュールに合わせて、
// 読み込み前にグローバルを生やしておく（Y.js はモジュールスコープで crypto.subtle を取るが、
// Node 22+ は crypto をグローバルに提供しているためそのままでよい）。
// window は btoa/atob のみ参照される（Y.a2B / Y.u2B / Y.B2a）。self は uuid 用。
if (typeof globalThis.self === 'undefined') globalThis.self = globalThis;
if (typeof globalThis.window === 'undefined') {
	globalThis.window = {
		btoa: (...a) => btoa(...a),
		atob: (...a) => atob(...a),
	};
}
// wwwroot/const.js はモジュールスコープで location.origin を読む（WS_URL の既定値生成用）。
// 実接続先は ir_const.setWsBase() で上書きするので、ここはプレースホルダでよい。
if (typeof globalThis.location === 'undefined') globalThis.location = { origin: 'http://127.0.0.1:8080', href: 'http://127.0.0.1:8080/' };
// 圧縮（p2p_file の gzip/gunzip は CompressionStream/DecompressionStream を使う）。Node 22+ に既定で在る
// が、無い環境では明示エラーにする（黙って転送が壊れるのが最悪なので）。
if (typeof globalThis.CompressionStream !== 'function' || typeof globalThis.DecompressionStream !== 'function') {
	throw Error('この Node では CompressionStream/DecompressionStream が使えません（Node 22 以上で実行してください）');
}
if (typeof globalThis.WebSocket !== 'function') {
	throw Error('この Node では WebSocket グローバルが使えません（Node 22 以上で実行してください）');
}
export const shimOk = true;
