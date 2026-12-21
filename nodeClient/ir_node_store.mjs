// OPFS の代わりにファイルシステムへ同じ相対パスで保存する層（仕様 §10 のレイアウトを踏襲）。
// ブラウザ側は 'imgroom' ハッシュルート直下、本クライアントは --data で指定したディレクトリ直下に
// rooms/<rid>/room.json・manifest.<uid>.json・autodl.json・bodies/<h10>・meta/… を置く（デバッグしやすい）。
import { mkdir, readFile, writeFile, rename, rm, readdir, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { STORAGE } from '../wwwroot/modules/imgroom/ir_const.js';

const enc = new TextEncoder(),
	dec = new TextDecoder();

export class NodeStore {
	constructor(root) {
		this.root = resolve(root);
		this.tmpN = 0;
	}
	// '..' での脱出と絶対パスを弾く（呼び出し側は STORAGE の組み立て文字列だけを渡す）
	p(rel) {
		const r = rel.replace(/^\/+/, ''),
			full = resolve(this.root, r);
		if (full !== this.root && !full.startsWith(this.root + sep)) throw Error('NodeStore: 範囲外のパス ' + rel);
		return full;
	}
	async isEf(rel) {
		try {
			return (await stat(this.p(rel))).isFile();
		} catch {
			return false;
		}
	}
	async read(rel) {
		return new Uint8Array(await readFile(this.p(rel)));
	}
	async readText(rel) {
		return dec.decode(await this.read(rel));
	}
	async readJson(rel, dflt) {
		try {
			return JSON.parse(await this.readText(rel));
		} catch {
			return dflt;
		}
	}
	// アトomic 書き換え（途中でクラッシュしても古いファイルを保持する）
	async write(rel, data) {
		const full = this.p(rel);
		await mkdir(dirname(full), { recursive: true });
		const tmp = `${full}.tmp${process.pid}${this.tmpN++}`;
		await writeFile(tmp, data instanceof Uint8Array ? data : typeof data === 'string' ? enc.encode(data) : data);
		await rename(tmp, full);
		return full;
	}
	async writeJson(rel, obj) {
		return this.write(rel, JSON.stringify(obj));
	}
	async del(rel) {
		try {
			await rm(this.p(rel), { force: true });
			return true;
		} catch (e) {
			return false;
		}
	}
	async list(rel) {
		try {
			return (await readdir(this.p(rel))).sort();
		} catch {
			return [];
		}
	}
	async mkdirp(rel) {
		await mkdir(this.p(rel), { recursive: true });
	}
	// 自端末が保持している本体 h10 一覧（bodies/ のファイル名 = h10）
	async heldH10() {
		return (await this.list(`${STORAGE.bodies}/`)).filter(n => !n.includes('.tmp'));
	}
}
