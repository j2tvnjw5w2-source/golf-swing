# ゴルフスイング解析

スマホのブラウザで動く、ゴルフスイングの動画解析アプリです。

- 動画から骨格を AI（MediaPipe Pose Landmarker）で読み取り、アドレス・トップ・インパクト・フィニッシュを見つけます。
- テンポ、頭の動き、腰の横ずれ・体重移動（正面）、前傾角・お尻の位置（後方）、腕の伸びなどを目安と比べます。
- 動画はスマホの中だけで処理し、どこにも送りません。記録（場面の写真と数値）もスマホの中に残します。

開く: https://j2tvnjw5w2-source.github.io/golf-swing/

`vendor/mediapipe` と `models` は Google の MediaPipe（Apache License 2.0）です。
