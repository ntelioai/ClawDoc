---
name: youtube-notes
description: "Turn a YouTube video into one Markdown notes file (timestamped transcript, TL;DR, key points, explanation, glossary, Q&A) saved in a folder of the user's choice; also answers new questions about a video that already has a notes file and appends them to its Q&A. Use when the user shares a YouTube link and wants notes, a summary, or an explanation, or asks a question about a video they already have notes for."
trigger: /youtube-notes
---

# /youtube-notes

One video, one `.md`. `yt_notes.mjs` does the fetching and writes the file with the
transcript already in it; you fill in the analysis sections. It uses the same approach
as AskAnthony's caption ingest: `yt-dlp` captions as json3, **with timings kept**, so
every key point and transcript paragraph can deep-link to the second it covers.

```bash
node ~/.claude/skills/youtube-notes/yt_notes.mjs "<url>" --out "<folder>"
```

If `node` isn't on PATH inside ClawDoc, run it with ClawDoc's own runtime:
`ELECTRON_RUN_AS_NODE=1 "$CLAWDOC_NODE" ~/.claude/skills/youtube-notes/yt_notes.mjs …`.

Other flags: `--lang ar` (force a caption language), `--cookies-from-browser chrome`
(when YouTube throttles), `--force` (overwrite an existing file). The script prints one
JSON object on stdout; read `status` from it.

**This skill ships inside ClawDoc**, under `skills/youtube-notes/`. On a new machine:
clone ClawDoc, then `node scripts/install-skills.js youtube-notes`. It needs `yt-dlp`
(`brew install yt-dlp`); the script names the install command if it's missing.

## 1. Where the file goes

- If the user named a folder ("save it in Learning/Videos"), pass it as `--out`.
  Relative paths resolve against your working directory, which in ClawDoc is the
  workspace of the open document.
- Otherwise the script uses the saved default. If there is none it exits with
  `status: "need_out"`. Ask the user once which folder to use, and offer to remember it:
  `yt_notes.mjs --set-default-out "<folder>"` (stored in
  `~/.config/youtube-notes/config.json`, never in this repo).
- `yt_notes.mjs --config` shows the current default.

## 2. Run the script and handle the result

| `status` | what to do |
|---|---|
| `written` | Go to step 3 with `path`. |
| `exists` | Notes for this video are already there. Don't overwrite. If the user asked a question, go to **Adding Q&A**. Otherwise tell them where the file is and ask whether to regenerate (`--force`). |
| `need_out` | Ask for the folder (step 1). |
| `no_captions` | The video has no captions. Say so. Offer to work from a transcript the user pastes; never invent one. |
| `error` | Report the message. If it mentions throttling, retry once with `--cookies-from-browser` set to the user's browser (ask which), and suggest saving it in the config as `cookiesFromBrowser`. Don't loop. |

## 3. Fill in the analysis

Read the file, transcript included. For a long video (the JSON's `transcriptChars`
over ~60k), read the transcript in chunks and take notes as you go before writing.
Replace each `<!-- yt-notes:… -->` comment, leave the rest of the file as written.

- **TL;DR**: 2–3 sentences.
- **Key points**: 5–10 bullets, each ending with a timestamp link copied from the
  transcript paragraph it comes from, e.g. `([3:12](https://youtu.be/ID?t=192))`.
  Copy links; don't compute new ones.
- **Explanation**: teach the ideas in plain language: what each one means, why it
  matters, how they connect, and the examples the video uses. For technical videos add
  short code or worked examples where they help, in the language the video uses or
  the one the user works in.
- **Glossary**: jargon and names, one line each. Remove the heading if there is none.
- Add 3–6 topic `tags` to the frontmatter.

Write the analysis in the language the user is chatting in. Keep the transcript, and
anything you quote, in the video's own language: quotes are verbatim substrings of
the transcript, and paraphrase is never put in quotation marks. Anything that isn't
from the video gets marked *(added context)*. Auto-generated captions mishear names;
when unsure of a word, say so rather than guessing.

Finish with the file's path (ClawDoc opens it when clicked) and the TL;DR. No recap of
the steps.

## Adding Q&A to an existing file

When the user asks about a video that already has a notes file:

1. Find it: the user may name it, or search the default folder for the `video_id` in
   the frontmatter.
2. Answer from that file's transcript only. Cite timestamps by copying the paragraph
   links. If the video doesn't cover it, say so; you may add outside context, marked
   *(added context)*.
3. Append under `## Q&A` as `### Q: <question>` followed by the answer. Don't touch the
   other sections. Questions the user typed into the file themselves get answered in
   place.

## Rules

- **One file per video.** Several links → run the script per link, one file each.
- **Never rewrite the transcript section** beyond fixing an obvious caption error the
  user points out.
- **ClawDoc is a public repo.** Notes, folders and cookies config belong on the user's
  machine, never committed back into this skill's folder.
