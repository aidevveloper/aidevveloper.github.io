# my-korean-note

My Korean study site (GitHub Pages + Firebase). A copy of `my-english-note` with its own data.

## Data rules

- Same Firebase project and login as my-english-note, but the data lives apart: `users/{uid}/langs/ko/...`
  (my-english-note uses `users/{uid}/...`), and browser keys start with `koreanNote.`. The two never mix.
- **Text** lives in Firebase and syncs through the site. Never commit text data here. Backups (`korean-note-backup-*.json`) are git-ignored.
- **MP3** files live only in this repo, in `audio/`. They never go to Firebase.

## Adding an MP3

1. Put the file in `audio/` (e.g. `audio/p001_m.mp3`), then commit and push.
2. In the site, open the phrase → 고치기 → 음성 파일, type the file name for 남 or 여, and save.

## Book topics (시사용어)

`seed-audio.json` holds the 42 book topics in 538 pieces of 1-2 sentences (with English), each with `audio/kNNN_cc_m.mp3` /
`kNNN_cc_f.mp3` (edge-tts: ko-KR-InJoonNeural / ko-KR-SunHiNeural). They go into Expressions (source "Book") on the
first login. The photos (`pictures/`) are git-ignored and never pushed.
