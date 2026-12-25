# github-streamer

GitHub Events API を定期取得して SQLite に貯め、「どの Issue / PR に動きがあったか」を API を使わずに引けるようにする CLI。

## Install

```sh
bun install
./scripts/install.sh
```

`install.sh` は次を行う。

- `~/.local/bin/github-streamer` へ symlink を張る
- `github-streamer init` で設定ファイルを作る（既にあれば何もしない）
- launchd job を登録する（60 秒おきに `sync`）

## Config

`~/.config/github-streamer/config.yaml`（`--config` / `$GITHUB_STREAMER_CONFIG` で変更可）。
`github-streamer init` は、所属しているすべての org の feed を並べた推奨の設定を書き込む。

```yaml
user: octocat
# db: ~/.local/share/github-streamer/events.db
feeds:
  - org: acme         # users/<user>/events/orgs/acme（private を含む org 全体）
  - received: true          # users/<user>/received_events（watch / follow している repo・人）
    repos: ["example-oss/*"]  # この feed で保存する repo。省略すると全部
  - repo: rails/rails       # repos/rails/rails/events
  - issue_events: acme/webapp  # repos/acme/webapp/issues/events（PR のレビュー依頼。下の「レビュー依頼」を参照）
  - path: users/octocat/events
exclude:                    # どの feed から来た event でも保存しない
  - "noisy-org/*"
```

`repos` / `exclude` は保存時に効く。除いた event は DB に入らないため、後から設定を広げても戻らない。
`cursor` / `feeds` / `gaps` は、設定に書かれた feed だけで計算する。

launchd の log は `~/Library/Logs/github-streamer{,.err}.log`。止めるときは `launchctl bootout gui/$(id -u)/com.tomoasleep.github-streamer`。

## Usage

```sh
# 取得。feed を省略すると設定ファイルの feed。X-Poll-Interval 内は skip、変化がなければ 304 で rate limit を消費しない
github-streamer sync [<feed>...]

# 指定時刻以降に新しく観測された event がある Issue / PR の一覧
github-streamer changed --since 2h
github-streamer changed --since 2026-11-18T09:00:00Z --repo acme/webapp --json

# イベント単位の検索
github-streamer search --repo acme/webapp --number 123
github-streamer search --text 不具合 --since 1d
```

`--json` の出力は `{ cursor, feeds, gaps, threads }`（`search` は `threads` の代わりに `events`）。
`feeds` は各 feed を最後に巡回した時刻、`gaps` は取りこぼした可能性のある期間。text 出力では同じ情報を stderr に出す。
`cursor` は次回の `--since` に渡す値。巡回する側は自分の時計ではなく、必ずこの値を保存して次回に渡す
（sync の書き込み中に読むと、自分の時計を cursor にした場合はその分を取りこぼすため）。

PushEvent は PR 番号を持たないため、同じ repo で同じ head branch を持つ PR event を保存済みなら、その PR の更新として扱う。
PR を開いた event などを観測する前の PR には紐づかない。merge / close を観測済みの PR にも紐づけない（同じ branch 名が後から再利用されたときに、終わった PR を「更新あり」としないため）。

`--since` は event の `created_at` ではなく、この tool が初めて観測した時刻（`first_seen_at`）と比べる。
Events API は遅延が 30 秒〜6 時間あり、`created_at` 自体が実際の操作時刻とずれる event もあるため。
前回の応答の `cursor` を `--since` に渡せば、遅れて届いた event も届いた時点で拾える。

DB は `--db` / `$GITHUB_STREAMER_DB` / `~/.local/share/github-streamer/events.db` の順で決まる。
token は `$GITHUB_TOKEN`、なければ `gh auth token` を使う。

## レビュー依頼

Events API の feed にはレビュー依頼（`review_requested`）が出ない（下の「Events API の性質」）。
そこで、`issue_events` に書いた repo は、repo の Issue Events API（`repos/<o>/<r>/issues/events`）も巡回する。
保存するのは `review_requested` と `review_request_removed` だけで、`PullRequestEvent` として保存する（ID は `issue-event-<id>`）。
`closed` や `labeled` などは Events API の feed にも出て、保存すると二重になるので保存しない。

- `search`: 各 event の `reviewer` に依頼先が入る。user は login、team は `team:<slug>`。`actor` は依頼した人。
  text 出力では `alice -> bob` の形で出す。
- `changed`: 各 PR の `review_requested` / `review_request_removed` に、`--since` 以降に依頼が付いた相手・外れた相手を重複なしで並べる。
  付いた後に外れた相手も `review_requested` に残る（打ち消さない）。今のレビュアーを知りたいときは gh で見る。

限界:

- 設定に書いた repo の依頼しか拾えない。org 全体を 1 回で取る API はない。
- 応答は最大 60 秒キャッシュされる（`Cache-Control: max-age=60`）。
- 1 回の `sync` で最大 10 ページ（1,000 件）まで送る。前回取得した event に届かなければ `gaps` に記録する。
  Events API と違い、Issue Events API は古い event も返すので、巡回が止まっていても 10 ページ以内なら後から取り戻せる。
- 初回の `sync` で取った event（最大 1,000 件）は、`first_seen_at` が初回の `sync` の時刻になる。設定に足した直後の `changed` には、古い依頼がまとめて載る。
- PR 以外の Issue Events（`mentioned`・`subscribed`・project の status の変更など）が増えても ETag が変わるので、200 が返り rate limit を消費する。

2026-11-19 に、PR の動きが多い repo で実測した値:

- 6 本の PR で、PR の timeline の `review_requested` と ID まで一致した。
- 日中は 100 件で 3.5〜5 時間分。60 秒おきだと、ほぼ毎回 200 になる（約 25 リクエスト/時、1 ページ約 1.4MB）。304 は rate limit を消費しない。
- `requested_reviewer` と `requested_team` は、どちらか一方だけが入る。
- team への依頼が、GitHub の自動割り当て（team の review assignment）で数秒後に外され、個人への依頼に置き換わることが多い。
  この場合、`review_requested` には team と個人の両方が、`review_request_removed` には team が並ぶ。

## Events API の性質（2026-11-18 に実測）

- `users/<you>/events/orgs/<org>` は private repo を含む org 全体のイベントを返す。`orgs/<org>/events` は public のみ。
- 1 feed あたり最新 300 件まで（per_page=100 で 3 ページ）。動きの多い org の日中だと約 6 時間分。
  前回取得した event に届かないまま最後のページまで来たら `gaps` に記録し、`changed` / `search` 実行時に stderr へ警告する。
- `If-None-Match` による 304 は rate limit を消費しない。`X-Poll-Interval` 秒が経つまでの `sync` は API を呼ばずに skip する。
  60 秒おき・3 feed で、日中は約 70 リクエスト/時（rate limit を消費する 200 応答のみ）。
- 保存量は 1 event あたり約 8KB（payload の JSON が平均 4.7KB）。
- feed の並びは `created_at` 順でも id 順でもない。PushEvent / CreateEvent などは遅れて現れることがある。
  実測では、push が約 30 時間後の feed に現れた例があった（repo の activity API で push 時刻を確認）。
  `PullRequestEvent:closed` の `created_at` は close 時刻ではなく PR の作成時刻だった。
- `PullRequestEvent` / `PullRequestReviewEvent` の `pull_request` は `number, url, base, head` しか持たない（title / state / labels なし）。
- org feed には `PullRequestReviewEvent:updated`（review の編集）が出ない。
- PR の timeline と比べた結果:
  - feed に出る: comment、review、review comment、opened / merged / closed / labeled
  - 出ない: review_requested、renamed、mentioned（review_requested は `issue_events` で補う）
  - PR branch への push は `PushEvent` として出るが PR 番号を持たないため、head branch が同じ PR に紐づける（「Usage」を参照）

## License

[MIT](LICENSE)
