/** @module wwwroot/modules/locales/ja.js @version 0.1.0 @see docs/img_room_spec.md */
// i18n 日本語パック。契約附表 A 全キー + §12 エラー文言（追加キーは実装報告に記載）。
export default {
	'app.title': 'ImageRoom',
	'hdr.usage': '保存使用量',
	'hdr.mode.normal': '通常',
	'hdr.mode.sync': '同期',
	'hdr.mode.server': 'サーバー',
	'mode.normal.fetch': '通常（都度取得）',
	'mode.normal.keep': '通常（取得保持）',
	'mode.offload': 'サーバー委譲',
	'hdr.lang': '言語',
	'btn.trash': 'ゴミ箱',
	'btn.bulkdl': '一括\nDL',
	'btn.logout': 'ログアウト',
	'btn.login': 'ログイン',
	'btn.create': '部屋作成',
	'btn.qr': 'QR',
	'btn.pw.issue': 'パスワード発行',
	'btn.oa.manage': '許可オリジン管理',
	'btn.srv.toggle': 'サーバーモード切替',
	'lbl.username': 'ユーザー名',
	'lbl.password': 'パスワード',
	'lbl.mode': 'データ取得モード',
	'btn.cal.day': '日', // §5.5 カレンダーモード切替（room_calendar）
	'btn.cal.week': '週',
	'btn.cal.month': '月',
	'msg.auth.waitMembers': 'メンバーの採決を待っています',
	'msg.auth.fail': 'パスワードまたはオリジンが違います', // §12 認証失敗
	'msg.auth.noMember': '認証できません（採決応答なし）', // §12 採決応答なし（再試行ボタン併記）
	'msg.auth.srvDisabled': 'サーバーモードが無効のためログインできません', // §6.8
	'msg.creator.otherAdmin': '別の管理者が部屋を立ち上げているようです', // §12 部屋再作成後の旧参加者
	'msg.room.recreated': '部屋設定が再作成されました。再認証が必要です', // §12 セッション中の cr 不一致
	'msg.conflict.blocked': '部屋が再作成済みのため自動再参加できません', // §12 room.json conflict
	'msg.cr.proven': '作成者が変更されました（この部屋のパスワードで検証済み）', // §103 cr 交代（seed 証明あり）
	'msg.cr.unproven': '別の作成者宣言を検知しました。この部屋のパスワードで検証できないため設定は採用していません', // §103 証明なき cr 宣言
	'lbl.cr.nokey': '（この端末は作成者の鍵を持たないため通常ユーザー）', // §104 鍵なしの作成者名ログイン
	'btn.ka': 'スリープ抑止', // §105 ロゴ下の帯（動画）と超音波による自動スリープ抑止の ON
	'btn.ka.on': 'スリープ抑止: ON（タップで停止）',
	'msg.ka.on': '自動スリープ抑止を ON にしました（ロゴ下に帯を表示。超音波は帯内の「超音波を開始」で開始します）',
	'msg.ka.off': '自動スリープ抑止を OFF にしました（帯の動画と超音波を停止）',
	'ka.on': '画面維持: ON',
	'ka.off': '抑止を OFF',
	'ka.us.off': '超音波: 停止中',
	'ka.us.start': '超音波を開始',
	'ka.us.on': '超音波: 出力中',
	'ka.us.stop': '超音波を停止',
	'ka.vol': '音量',
	'ka.note.best': 'Wake Lock 非対応端末向けの代替（動画・音声）です。効果は端末依存で、端末のロック解除を回避する機能ではありません',
	'ka.note.pet': '超音波は人の耳にはほぼ聞こえませんが、犬・猫などには聞こえます。自分の端末で使う設定です（電池消耗に注意）',
	'ka.note.sr': 'この音声出力レートでは 20kHz 以上を作れません（動画のみで維持します）',
	'ka.note.noplay': 'ループ動画の再生を開始できませんでした（キャンバス表示のみ）',
	'ka.note.noresume': 'この環境では音声出力を開始できませんでした（超音波は使えず、動画のみで維持します）',
	'ka.note.noaudio': 'この環境では AudioContext を使えません（動画のみで維持します）',
	'ka.sec': '自動スリープ抑止',
	'ka.help': 'ロゴ下の帯にループ動画を再生し、必要なら 20kHz 以上のホワイトノイズを小さな音量で流して、スマホの自動スリープを抑止します。対応端末では Wake Lock API を先に使い、タブが非表示の間は動画・音声とも停止します。超音波は人の耳には聞こえませんが犬猫等には聞こえるため、開始と停止は毎回この画面の操作が必要です。電池の消耗はやや大きくなります。',
	'msg.month.expire': 'UTC 月境界に達しました。パスワード再入力で再ログインしてください', // §12 / §6.7
	'msg.offline': 'オフラインモードです', // §9.7 WS 切断
	'msg.fetch.progress': '取得中 {n}/{m}',
	'msg.fetch.fail': '保持者が見つかりません', // §12 A{st:nf}/Q 応答なし 全滅
		'btn.cal.pick': '日付へ移動',
	'lbl.cal.pick': '画像のある日',
	'msg.cal.pick.none': '画像がありません',
	'lbl.cal.more': '+{n} 件',
	'lbl.thumb.size': 'サムネサイズ',
'msg.share.tooBig': '画像が大きすぎます（上限 {limit} MB）',
	'msg.share.unsupported': '「{name}」はこのブラウザがサポートする画像形式ではないため、お断りしました',
	'msg.share.tooBig': '大きすぎる画像です（ブラウザの安全なメモリ上限 256MB を明らかに超えるためお断りしました）',
	'msg.share.over': '「{name}」({mb}MB) は上限 ({lim}MB) を超えています。\n長辺 4096px 以内への縮小と JPEG 再圧縮による変換共有をおこないませんか？\n（デコードできない形式や、メモリ上限を超える大きさは変換前にお断りします）',
	'msg.hiber.ok': '長時間動作のためページを再読み込みしました。自動再参加しました',
	'msg.hiber.fail': '自動再参加に失敗しました。ログインし直してください',
		'btn.thumbs.get': 'サムネ\nだけ取得',
	'msg.thumbs.none': '取得するサムネイルはありません（全員所持済み）',
	'msg.thumbs.start': 'サムネイルだけ取得します…（{n} 件）',
	'msg.thumbs.done': 'サムネイル {n} 件を取得しました',
	'msg.thumbs.fail': 'サムネイルを取得できませんでした（保持者がオフラインかも）',
	'msg.qr.offer': '部屋の URL とパスワードの QR コードを PNG でダウンロードしますか？\nOK: 2 枚保存 / キャンセル: あとで QR タブから',
	'msg.qr.offer.ok': 'QR コード 2 枚をダウンロードしました',
	'msg.qr.offer.fail': 'QR コードを生成できませんでした',
	'msg.sec.warn': '⚠️ セキュアコンテキストではありません（現在 http 直結）: ブラウザの暗号（WebCrypto）と私密保存エリア OPFS が使えなく、部屋の作成/ログイン/写真の保存は動作しません。https（GitHub Pages + wss 終端など）または localhost で利用してください。',
	'msg.dup': 'これはすでに登録済みです。', // v2.36 §63: 同一部屋への再投稿
'msg.share.ok': '共有しました',
	'lbl.trash.empty': 'ゴミ箱は空です',
	'btn.trash.purge': '完全に削除',
	'btn.trash.empty': 'ゴミ箱を空にする',
	'msg.trash.sweep': '期限切れのゴミを削除しました', // §9.8 物理削除
	'lbl.sync.footer': '全 {total} 件中 {fetched} 件取得済み', // §5.7
	'btn.autodl': '自動 DL 台帳',
	'btn.autodl.clear': '台帳をクリア',
	'msg.autodl.cleared': '自動 DL 台帳をクリアしました',
	'lbl.participants': '参加者',
	'lbl.pastParticipants': '過去の参加者',
	'lbl.opfs.total': '合計',
	'lbl.opfs.room': 'この部屋',
	'msg.offline.gray': '保持者が全員不参加のため取得できません', // §5.5 グレースケール
	'msg.zip.part': 'ZIP パート {n}', // §9.10
	'msg.qr.verify.fail': 'QR の検証に失敗しました',
	'msg.scan.cameraUnavail': 'カメラを利用できません', // §6.4
	'scan.cam.hint': 'カメラ映像が QR コードを捉えると自動的に読み取ります',
	'msg.scan.paste': 'QR 画像またはテキストを貼り付けてください', // §6.4 代替入力
	'msg.settings.saved': '設定を保存しました', // §11
	// --- §12 由来の追加キー（ja/en 両方） ---
	'msg.opfs.unavail': 'OPFS 未対応のため共有・保存・認証の永続化は無効です', // §12 OPFS 不存在環境
	'msg.origin.denied': '許可されていないオリジンのため参加できません', // §12 許可外オリジン / §6.6
	'msg.xorig.mismatch': '許可オリジンが異なる部屋設定の更新を無視しました', // §12 xorig 不一致の C
	'msg.h10.mismatch': 'ハッシュ検証に失敗しました（再試行不可）', // §12 h10 検証不一致 toast
	'msg.transfer.chunkFail': 'チャンク転送に失敗しました', // §12 上限超過で転送失敗
	'msg.ts.corrected': '不正な受信時刻（未来 ts）を補正しました', // §12 不正時刻
	'msg.uid.renamed': 'ユーザー ID が衝突したため {uid} に変更しました', // §12 同一 userId 衝突
	'msg.sync.vanished': '同期対象が消滅したため取得を取り消しました', // §12 同期対象の消滅
	'msg.session.mirror': 'この部屋には既に一度参加しています（ミラータブとして表示）', // §9.12 重複ログイン
	'msg.srv.kicked': 'サーバーモードが無効になったためログアウトしました', // §12 サーバー参加中に srvOn=false
	// ---- room_app.js 追加キー（§5 UI 用・実装報告に記載）----
	'lbl.help': 'バックアップと復旧（よくあるお問い合わせ）',
	'txt.help': '<h4>バックアップのとり方（3 つの備え）</h4><ol><li><b>秘密鍵ファイル</b>：部屋画面の「⚙️ 部屋設定」→「秘密鍵をダウンロード（作成者のみ）」。この <code>imgroom-key-*.json</code> が作成者権限の証です（部屋パスワードとあわせて保管）。</li><li><b>部屋 URL とパスワード</b>：部屋名/URL とパスワードを文字で採り、ブラウザに自動入力（記憶 ON）も頼りに。作成者の端末（サーバーモードは URL 常時表示）なら「QR」タブ→「PNG 保存」で QR も残せます。</li><li><b>画像本体</b>：このアプリは「画像を持つ端末」そのものが備えです。1 台以上をログイン時モード「サーバー」で常時稼働（自動 DL で全画像を保持）にするか、「通常（取得保持）/同期」で参加。すぐ取り出したいなら部屋画面（上部）の「一括 DL」で端末の外へ書き出しておきます。</li></ol><h4>状況別のレストア</h4><ul><li><b>スマホを交換した</b>：新しい端末で同じ URL を開き、部屋名＋パスワードでログイン（または QR スキャン）。モードを「同期」「サーバー」にすると他の保持者から画像が自動的に届きます。作成者だった端末は、ログイン画面の「部屋作成者の移譲」→「鍵ファイルを選ぶ」でバックアップした鍵を選ぶと、その端末が作成者権限を引き継ぎます。</li><li><b>サーバーモードの機材を交換した</b>：新機材でモード「サーバー」でログイン（部屋はサーバーモード許可が必要、ON/OFF は作成者の「⚙️ 部屋設定」）。自動 DL のまま稼働させると全画像が自動同期します。参加者一覧で所持枚数が追いついたことを確認してから、旧機材はログアウトしてください。</li><li><b>機材が故障した（データ読み出し可能）</b>：旧機材でアプリを開いてログインし、「一括 DL」で画像を端末の外へ保存。作成者なら「秘密鍵をダウンロード」も忘れずに。上級者向け：同じブラウザ・同じ URL（オリジン）なら、ブラウザプロファイルの File System ディレクトリ（OPFS データ）ごと新環境へコピーしてそのまま引き継ぐこともできます。</li><li><b>機材が故障した（データ読み出し不可）</b>：部屋そのもの（名簿・メタ）は、他の参加者のどれか 1 台から参加し直せば復旧します。画像本体も、他に保持者がいればその端末から再配布されます。<b>最後の保持者まで失うと画像は復旧できません</b>——鍵やパスワードは権限の証明であり、失われた画像本体そのものを取り戻す魔法ではありません。1 点故障を避けるため、サーバーモードのノードを少なくとも 1 台残しておきましょう。</li></ul>',
	'lbl.room.list': '登録済み部屋', // §5.1 ホーム
	'lbl.room.name': '部屋名',
	'btn.join': '参加',
	'btn.retry': '再試行', // §12 採決応答なし
	'btn.leave': '退室', // §5.2
	'btn.close': '閉じる', // §5.4
	'btn.save': '保存',
	'btn.dl': 'DL',
	'btn.copy.pw': 'パスワードのみコピー',
	'msg.copied.pw': 'パスワード本体のみをコピーしました',
	'qr.pw.note': 'QR 内の TMIWR1:… はデータ形式（部屋名:パスワード）で、TMIWR1: はパスワードの一部ではありません。参加画面の「QR 読取」なら部屋名とパスワードが自動入力。手作業の場合は下の「パスワードのみコピー」を使ってください',
	'diag.title': '診断情報:',
	'diag.origin': 'このページのオリジン',
	'diag.mode': 'モード',
	'diag.hint': '違うオリジン（127.0.0.1 と LAN IP・ドメイン・ポートの差異など）では、作成者がクロスオリジン許可を有効化し許可オリジン管理にこのオリジンを登録するか、部屋 URL の QR から同じ URL で参加してください。パスワード発行を部屋メニューで行った場合は新しいパスワード（QR の「パスワードのみコピー」）を使ってください',
	'msg.seed.legacy': 'この部屋の設定は v2.11 より前のクライアントで作られたものです。参加が失敗する場合は、単独で入室 → 部屋メニューの「パスワード発行」で新方式に更新し、新しいパスワードで参加してください',
	'btn.copy': 'コピー',
	'btn.scan': 'QR スキャン', // §5.4
	'btn.qr.png': 'PNG 保存',
	'btn.pw.auto': 'パスワード再作成', // §6.3（v2.2 §26: 既定で自動生成済み→再作成）
	'tab.view.imgs': '画像', // 追加仕様: 部屋ビュー内サブタブ
	'tab.view.qrurl': 'URL QR',
	'tab.view.qrpw': 'パスワード QR',
	'lbl.qr.url': '部屋 URL',
	'lbl.part.join': '参加時刻',
	'lbl.maxmb': 'アップロード上限 (MB)', // 追加仕様: 部屋作成時の単一画像上限
	'btn.view.fit': '表示幅', // 追加仕様: ビューアサイズ切替
	'btn.view.native': 'ネイティブ',
	'btn.view.z4': '1/4',
	'btn.view.h2': '1/2',
	'btn.view.x2': '2倍',
	'btn.view.x4': '4倍',
	'lbl.view.size': 'サイズ',
	'btn.key.pick': '鍵ファイルを選ぶ（作成者移譲）',
	'lbl.key.file': '作成者移譲用の秘密鍵ファイル（任意・これを添えると移譲されます）',
	'btn.key.dl': '秘密鍵をダウンロード（作成者のみ）',
	'msg.key.dl': '秘密鍵ファイルをダウンロードしました',
	'msg.key.none': 'この端末に秘密鍵がありません（作成者端末でダウンロードしてください）',
	'msg.key.bad': '秘密鍵ファイルが無効です（別部屋・壊損・鍵不一致）',
	'msg.key.adopt': '秘密鍵を検証し、この端末が作成者権限を取得しました',
	'msg.key.crchanged': '作成者が移譲されました',
	'msg.qr.auto': 'パスワード QR の読み込み成功のため、そのままログインします',
	'msg.qr.nouid': 'QR を読み込みました。ログイン名を入力してログインしてください',
	'lbl.remember': '最後にログインした部屋とログイン名を記憶する',
	'mode.say.normal': '通常（都度）: 画像はその都度取得します。この端末の OPFS に無い分は他端末/サーバーから転送され、保存は残しません。',
	'mode.say.keep': '通常（保持）: 取得した画像本体をこの端末の OPFS に恒久的に保存します。接続が切れても OPFS に有る画像は表示できます。',
	'mode.say.offload': 'サーバー委譲: 投稿後、サーバーモードの参加者が取得完了したことが確認できたら、この端末の画像データを OPFS から消去します（投稿自体はサーバー経由で部屋に残ります）。',
	'mode.say.sync': '同期: 一覧（インベントリ）をサーバーに保存し、どの端末から同じ名前で参加しても一覧を引き継げます（画像本体は転送）。',
	'mode.say.server': 'サーバー: この部屋はサーバー保存（作成者が有効化）。サーバーから断片を取得します。名前は変更できません。',
	'btn.room.del': '削除',
	'msg.room.del': '永久に削除しますがよいですか？',
	'lbl.room.imgs': '{n} 枚',
	'lbl.cr': '作成者:',
	'lbl.cr.role': '部屋作成者',
	'lbl.key.delegate': '部屋作成者の移譲',
	'lbl.cr.ok': '（署名一致）',
	'lbl.cr.self': '（本人・署名一致）',
	'lbl.cr.bad': '（署名不一致）',
	'msg.cr.keyfail': '作成者鍵の作成に失敗しました（署名なしで運用継続）',
	'lbl.tags': 'タグ',
	'lbl.tag.ph': 'タグ追加…',
	'btn.tag.add': '追加',
	'msg.tag.limit': 'タグは 1 画像につき 16 個まで',
	'lbl.meta.sha': 'SHA256',
	'lbl.qr.scan.url': 'スキャンするとブラウザで ImageRoom が開き、部屋名が入力済みの参加画面になります。WebSocket 接続先の設定も自動的に反映されます（別のドメインの設定がある場合は確認ダイアログが出ます）。参加には部屋パスワードの入力が必要です。',
	'msg.ws.notlan': 'WebSocket サーバーは LAN 内に限ります。接続先は 192.168.x / 10.x / 172.16-31.x / 169.254.x / *.local 等のアドレスにしてください（オレオレ wss 対応は SampleServerTLS.js）', // v2.42 §71
	'msg.ws.cert': 'wss 接続に失敗しました。オレオレ証明書をまだ信頼していません。まずブラウザで https://<サーバー>:<ポート>/ を開いて証明書を信頼し、再読み込みしてください', // v2.42 §71
	'msg.ws.confirm': 'このリンクの WebSocket 接続先は「%to」です。現在の設定「%from」を上書きしますか？',
	'lbl.qr.pw.always': 'パスワード QR コードも同時に表示する',
	'lbl.qr.scan.pw': '参加画面の「QR 読取」で読み取ると、部屋名とパスワードが自動的に入力されます。スマホのカメラでスキャンすると「TMIWR1:部屋名:パスワード」のテキストが表示されます（そのままパスワード欄に貼り付けても自動認識されます）。',
	'lbl.qr.secret': 'この QR には部屋パスワードが平文で埋め込まれています。秘密鍵として取り扱い、信頼できる人に見せる・保存後に表示端末から削除するよう注意してください。',
	'btn.xorig': 'クロスオリジン許可', // §6.6 作成オプション
	'btn.room.menu': '部屋設定', // §5.2 ルームキーメニュー
	'btn.fs': '全画面表示',
	'btn.slide': 'スライドショー',
	'msg.fs.exit': '全画面表示を終了しますか？',
	'msg.slide.exit': 'スライドショーを終了しますか？',
	'btn.confirm.keep': '続ける',
	'btn.confirm.stop': '終了',
	'btn.ws': '接続設定',
	'ws.title': '接続設定（WebSocket URL）',
	'ws.note': '空欄ならこのサイト（既定）に接続します。設定は保存され、次回再接続から有効です',
	'ws.btn.qr': 'QR 表示',
	'ws.btn.scan': 'QR 読取',
	'ws.btn.apply': '適用',
	'ws.btn.default': 'サイト既定',
	'msg.ws.set': 'WebSocket URL を設定しました:',
	'msg.ws.got': 'QR から WebSocket URL を読み込みました',
	'msg.ws.bad': 'WebSocket URL が正しくありません',
	'msg.ws.multi': 'WebSocket URL は 1 つだけ指定できます',
	'btn.trash.ico': '🗑️',
	'msg.dl.ok': 'ダウンロードしました', // v2.2 §26
	'mode.sync': '同期',
	'mode.normal': '通常',
	'btn.trash.restore': '復元', // §5.6
	'lbl.qr.text': 'QR テキスト',
	'lbl.autodl.count': '自動 DL 済み', // §5.7 台帳件数
	'lbl.meta.n': 'ファイル名', // §5.4 メタ
	'lbl.meta.u': '投稿者',
	'lbl.meta.ts': '投稿時刻',
	'lbl.meta.r': '所属部屋',
	'lbl.meta.t': 'MIME',
	'lbl.meta.h': 'ハッシュ',
	'msg.room.created': '部屋を作成しました',
	'msg.room.exists': '同名の部屋が既にあります（ログインしてください）', // §5.3
	'msg.form.nm': '部屋名を入力してください',
	'msg.form.uid': 'ユーザー名を入力してください',
	'msg.share.fail': '共有に失敗しました',
	'msg.trash.purged': '完全削除しました',
	'msg.qr.needpw': 'パスワード平文はこのセッションでの再発行/作成時のみ表示できます', // §6.4
	'msg.pw.issued': '新しいパスワードを発行しました',
	'msg.srv.on': 'サーバーモードを許可しました',
	'msg.srv.off': 'サーバーモード許可を解除しました',
	'msg.oa.updated': '許可オリジンリストを更新しました',
	'btn.list': 'リスト表示',
	'btn.badge': 'タグバッジ',
	'btn.vcfg': '表示設定',
	'lbl.vcfg.cols': 'リスト表示で示す要素（ブラウザ保存・全部屋共通）',
	'col.th': 'サムネイル',
	'col.nm': '画像名',
	'col.uid': '投稿者',
	'col.dt': '投稿日',
	'col.tg': 'タグ',
	'col.hs': 'ハッシュ値',
	'err.persist': '保存に失敗しました',
	'lbl.tfilter': 'タグで絞り込み',
	'btn.tfilter.clear': '絞り込み解除',
	'lbl.tfilter.n': '{n} 件表示',
	'lbl.me': '（自分）',
	'btn.tgsync': 'タグ\n同期',
	'msg.tgsync.done': '{n} 件のタグを参加者から収集しました',
	'msg.tgsync.alone': '他の参加者がいません',
	'btn.help': 'ヘルプ',
	'lbl.help.ver': 'バージョン',
	'msg.ws.unreach': '（Websocketサーバーに接続不能）',
	'msg.qr.redirect': 'リダイレクトしますが良いですか？',
	'btn.key.move': '秘密鍵の移動（ダウンロード）',
};
