# my-english-note

My English study site (GitHub Pages + Firebase).

## Data rules

- **Text** (words, 표현, 해리포터, diary) lives in Firebase and syncs through the site. Add and edit it only in the site. Never commit text data here. Backup files (`english-note-backup-*.json`) are git-ignored.
- **MP3** files live only in this repo, in `audio/`. They never go to Firebase.

## Adding an MP3

1. Put the file in `audio/` (e.g. `audio/p052_m.mp3`), then commit and push.
2. In the site, open the phrase → 고치기 → 음성 파일, type the file name (`p052_m.mp3`) for 남 or 여, and save.
