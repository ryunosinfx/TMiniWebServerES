# ImageRoom 常駐ノード（Node.js 版サーバーモード）

ブラウザ版の **サーバーモード（仕様 §5.7）** と同等の動きをする、画面を持たない常駐クライアントです。
部屋に常に入っておいて、

- 新着画像を **自動ダウンロード** してディスクに常備する
- 自分が保持している画像を **M（索引）** で周知し、他の参加者に **本体を配送** する
- 既存メンバーとして **参加認証の採決（W → O）** に応じる（ブラウザが誰も常在していなくても部屋が立つ）
- **J / J{hb:1} / B** で参加・生存・退出を伝え、**X** で削除を反映する
- プロセスを再起動しても、ディスク上の本体と索引そのままに再参加する

ためのものです。画像の閲覧・投稿・ゴミ箱操作などの UI は引き続きブラウザ版を使います。

## 動作させているもの（再利用している実装）

通信と転送はブラウザ版と **同一のコード** を使っています（wire 互換はそこで保証されます）。

| 再利用 | 役割 |
| --- | --- |
| `wwwroot/modules/ws_client.js` | 接続・ENTER/HB/LEAVE・自動再接続 |
| `wwwroot/modules/imgroom/ir_protocol.js` | `ir` 1 文字フレームの encode/parse |
| `wwwroot/modules/p2p_file.js` | Q/A/H/G/K と `~<h>.<i>.<c>.<b64>` chunk、gzip、再送窓 |
| `wwwroot/modules/auth_challenge.js` | §6.2/§6.3 の認証アトテスト（iterated SHA-256） |
| `wwwroot/Y.js` | b64url / ハッシュ / 圧縮のユーティリティ |
| `wwwroot/modules/imgroom/ir_const.js` | CFG・STORAGE パス・rid 導出・QR 展開 |

ブラウザ側の `room_session.js` / `collection.js` / `hash_store.js`（DOM・OPFS・Canvas 依存）は使わず、
参加者一覧・索引・保存はこのノード内で簡潔に再実装しています。

## 必要環境

- **Node.js 22 以上**（グローバル `WebSocket` / `CompressionStream` / `crypto.subtle` / `btoa` を使います。
  無いものは `ir_node_shim.mjs` が起動時にエラーとして報告します）
- サーバー（Pico）はブラウザ版と同じもの、同じオリジンに接続してください（`W` のアトテストにオリジンが入るため）

## 使い方

```sh
# 部屋名とパスワードを環境変数から（argv にパスワードを残さない）
IR_PW='部屋のパスワード' node nodeClient/ir_node_client.mjs \
  --base http://192.168.2.14:8080 \
  --room 部屋名 \
  --uid SRV1 \
  --pw-env IR_PW \
  --data ./srvdata
```

ブラウザで表示される **QR をそのまま**使えます（部屋名 b64url とパスワードが入っています）:

```sh
IR_QR='TMIWR1:????????:pw…' node nodeClient/ir_node_client.mjs \
  --base https://192.168.2.8:8443 --qr-env IR_QR --uid SRV1 --data /var/lib/imgroom-node
```

主なオプション（`--help` で一覧）:

| オプション | 意味 |
| --- | --- |
| `--base URL` | 接続先（http/https/ws/wss どれも可）。ブラウザで開いているオリジンと同じにする |
| `--room 名前` / `--qr` / `--nm` | 部屋の特定。`--rid` だけでは認証できません（後述） |
| `--uid ID` | ノードの参加者 ID（既定 `SRV1`） |
| `--pw-env VAR` | 部屋パスワードを置いた環境変数名（既定 `IR_PW`） |
| `--data DIR` | 保存ルート（既定 `./srvdata`） |
| `--mode server` | 既定。`sync` / `keep` / `normal` も可（§6.7 のソルト規則に従う） |
| `--autodl on/off` | 自動ダウンロードの ON/OFF（既定 on） |
| `--srv-on on/off` | このノードが `mode=server` の参加を許可するか（既定 on。部屋の `C` で知るまでは暫定値） |
| `--allow-empty on/off` | 採決者が 0 名のときに単独で認証を通すか（既定 on。下述） |
| `--rounds N` | ハッシュ反復数（既定 10 = `CFG.HASH_ROUNDS`。部屋の設定に合わせる） |
| `--no-lan-check` | `WS_LAN_ONLY`（LAN アドレス限定）を無効化 |
| `--once` | 初期同期（自周知＋既存分の自動 DL 完了）までで終了（検査用） |

## 保存されるもの

`--data` の直下に、ブラウザ版の OPFS と同じ相対パス体系で置きます。

```
rooms/<rid>/manifest.<uid>.json   このノードの索引（ブラウザ版と同じ形）
bodies/<h10>                      画像本体（h10 = 10 反復 SHA-256 の b64url・§7.1）
meta/<h10>.json                   本体に添えたメタ（ブラウザ版の jsonl 差分ログとは別体系）
```

索引のエントリは、相手から受け取った `M` の manifest エントリをそのまま保持しています
（`{h,n,r,u,ts,t,l,s,tg}`。`u` は投稿者で、周知時の保持者がこのノードになります）。

## 認証について（知っておくこと）

- 参加アトテストは §6.3 と同じ式です。ただし **実装では seed（= room.json の pw）を
  `password | 部屋名 b64url | salt` で計算しています**（仕様 §4 の `ridB64U` という表記に対し、
  実コードは `room.nm` を渡しています）。このノードは実コードに合わせているため、
  **部屋名（またはその b64url）が分からないと認証できません**。`--rid` は接続先の確定にしか使いません。
- `--mode server` で参加するには、部屋の **サーバーモード許可 `srvOn`** が ON である必要があります（§6.8、作成者専権）。
  OFF の部屋では既存メンバーの採決が不 OK を返し、ノードは終了します（exit 2）。
- 部屋に他の在席者が **一人もいない** 場合、採決が集まらないため既定では単独で認証を通します（`--allow-empty`）。
  誰かが参加してくるまでの「部屋を空で立たせておく」運用のための緩和で、パスワードを知らない第三者が
  得るものはそのノードのディスク上のデータだけです（読み出しにも同じ認証が必要）。
- 逆に、既存メンバーがこのノードの **採決側** にもなっています。ブラウザが誰も常在していない時間帯でも
  新規参加が認証できるのはこのためです。

## 設定ファイル（JSON）

コマンドが長くなるので、接続先・部屋名・ユーザー名・パスワードは JSON にまとめられます。
`--config` で指定します（**優先順位: CLI > ファイル > 環境変数**）。

```json
// nodeClient/ir_node_config.example.json をコピーして使ってください
{
  "base": "http://192.168.2.14:8080",
  "room": "my-room",
  "uid": "SRV1",
  "pwEnv": "IR_PW",
  "mode": "server",
  "data": "./srvdata",
  "autodl": true,
  "srvOn": true,
  "create": true
}
```

```sh
IR_PW='…' node nodeClient/ir_node_client.mjs --config nodeClient/ir_node_config.json
```

| キー | 対応 CLI | 意味 |
| --- | --- | --- |
| `base` | `--base` | 接続先（ブラウザで開いているオリジンと同じにする） |
| `origin` | `--origin` | 認証 ho/hor に使うオリジン（既定は base を http(s) に正規化） |
| `room` / `nm` / `rid` | `--room` `--nm` `--rid` | 部屋の特定（認証には部屋名か部屋名 b64url が必要） |
| `uid` | `--uid` | ノードの参加者 ID |
| `pw` / `pwEnv` | `--pw` `--pw-env` | 部屋パスワード（`pwEnv` は環境変数名。既定 IR_PW） |
| `qrStr` / `qrEnv` | `--qr` `--qr-env` | QR ペイロードそのもの（既定環境変数 IR_QR） |
| `mode` `data` `autodl` `srvOn` `allowEmpty` `rounds` `lanCheck` `once` | 同名的な CLI | 挙動設定（true/false または on/off） |
| `oa` `mx` `xorig` | — | 作成する部屋の初期値（許可オリジン一覧/最大画像数/許可外オリジンの扱い） |
| `create` `force` `qrOut` `qrAscii` | `--create` `--force` `--qr-out` `--no-qr-ascii` | 部屋作成と QR 出力（次節） |

`data` や `qrOut` の**相対パスは設定ファイルの置き場基準**で解決します（起動時の cwd に左右されません）。

## 部屋を新規作成する（QR と招待メモを手元に）

`"create": true`（または `--create`）で起動すると、このノードが部屋を作ります。
`room` が無ければ部屋名（`ROOM-XXXXXX`）を、`pw`/`pwEnv` が無ければパスワードを自動生成します。

```sh
node nodeClient/ir_node_client.mjs --config ir_node_config.json --create
```

作成時に手元へ出るもの:

| 出力 | 中身 |
| --- | --- |
| `<data>/rooms/<rid>/room.json` | ブラウザ版と同じ部屋記録（`pw` 欄は seed。§6.1） |
| `<data>/rooms/<rid>/qr.svg` | ブラウザが読み取れる QR（ペイロード `TMIWR1:<部屋名b64url>:<パスワード>`・§6.4） |
| `<data>/rooms/<rid>/invite.txt` | 招待メモ（URL `…/img_room.html#<部屋名b64url>`、QR ペイロード、パスワード、rid、許可状態） |
| `<data>/created.json` | 部屋名・パスワードの記録。次回以降の起動で**同じ部屋を再利用**する（0600） |
| 標準出力 | ASCII QR と QR ペイロード（`--no-qr-ascii` / `"qrAscii": false` で抑止） |

- QR は生成後に**復号して原文一致まで検証**します（ブラウザ版 §6.4 と同じ検証を Node で実行。ログに `復号検証 OK`）。
- `invite.txt`・`created.json` にはパスワードが平文で入るため、書き出し後に **権限 600** にしています。
- 以降の起動で同じ `--config`/`--data` を使うと「このノードが作成済みの部屋を再利用」して同じ rid・同じパスワードで入ります
  （別の部屋にしたいときは `room` を書くか、`--data` を変えてください）。
- 参加者が増えるとノードは部屋設定 `C`（`srvOn`・`mx`・`oa` と seed 知識証明付き・§6.8/§103）を配信します。
  **作成時は `srvOn`（サーバーモード許可）が既定 ON** になります（ブラウザ版の作成は既定 OFF）。

## 常駐設定の例（systemd）

```ini
# /etc/systemd/system/imgroom-node.service
[Unit]
Description=ImageRoom resident node (server mode)
After=network-online.target

[Service]
Type=simple
Environment=IR_PW=部屋のパスワード
WorkingDirectory=/srv/imgroom-node
ExecStart=/usr/bin/node /srv/imgroom-node/nodeClient/ir_node_client.mjs --config /etc/imgroom-node.json
Restart=always
RestartSec=5
Nice=10

[Install]
WantedBy=multi-user.target
```

停止は `SIGTERM`/`SIGINT` で構いません。退出前に `B`（退出告知）を送るので、
他の参加者の一覧は数 ms で収束します（v2.71 §112）。

## できないこと・制限

- **スライス（シート）の生成と配送（`S`/`T`）には応答しません**。分割画像の一部分だけを取りたい要求は
  元の投稿者（ブラウザ）が担います。本体（`Q`→`H`+chunk）の配送が主目的です。
- **サムネイルを作りません**（Canvas が無いため）。ノードだけが保持している画像のサムネイルは、
  ブラウザ側が本体を受けてローカル生成します（§111 の挙動どおり）。
- 自動 DL で「送出枠が満杯（`A st=busy`）」と返された場合は、同じ保持者を最大 60 秒まで再試行します（§116）。
  再試行で失敗した画像はその時点ではスキップされ、次の `M` 周知で改めて取得しに行きます。
- 削除は **`X` 通知を受けたときだけ** 本体を捨てます。ディスク上のファイルを直接消しても索引は更新されます
  （次回起動時に `bodies/` を見直すため）が、相手の一覧には次回周知まで残ります。
- 部屋設定 `C` は §103 の seed 知識証明（`crat`）付きで配信します（§115）。ただし**作成者鍵（§47 の鍵組・
  クレーム）は持ちません**。ノードが出す QR はクレーム無し（`TMIWR1:<部屋名>:<pw>`）で、鍵で保護された部屋の
  作成・パスワード再発行・クレーム付き QR の発行はブラウザ版で行ってください。
- 部屋の `srvOn` を ON にした **直後に参加した** ブラウザ側のコピーが古いと、その端末がノードの再参加を
  `salt.srvOn` で deny することがあります（`C` の反映待ち。部屋の更新または再読込で収束します）。

## 検査

`browserTest/tests/img-node114.mjs` が、ブラウザを実際に動かしながら次を確認しています
（このテストが Node 子プロセスとして本ノードを起動します）:

1. `srvOn` OFF の部屋で `mode=server` 参加が採決で拒否され、exit 2 になる
2. 許可 ON 後に認証され、参加者一覧に `SRV1/server` として現れる
3. 他メンバーの `M` から未保持画像を自動 DL して `bodies/` に常備する
4. `X` 通知で本体と索引が消える（削除済みは他参加者からも取れなくなる）
5. 新規ブラウザ参加者の認証採決をノードが行う
6. 作成者が退室した後も、ブラウザがノードから本体を取得できる
7. 全ブラウザを閉じてノード単独で部屋を立て、再起動後も保持が残り、そこへ参加した端末がノードから取得できる

```sh
cd browserTest && PLAYWRIGHT_BROWSERS_PATH=../.playwright-browsers node tests/img-node114.mjs
```

`browserTest/tests/img-conf115.mjs` は §115 の検査です（16 検査すべて OK）。JSON 設定から部屋を作り、
`qr.svg`（生成後に jsQR で復号検証）と `invite.txt` が出ること、その URL からブラウザがログイン画面の
部屋名プリフィルを経て参加できること（採決はノードが行う）、ノードの `C` がブラウザに反映されること
（`srvOn=true`・`cr=SRV1`）、自動 DL と M 周知、再起動時に同じ部屋を再利用して保持を引き継ぎ、
その本体をブラウザがノードから取れること（約 0.55 s）までを確認します。

```sh
cd browserTest && PLAYWRIGHT_BROWSERS_PATH=../.playwright-browsers node tests/img-conf115.mjs
```
