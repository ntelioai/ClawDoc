#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// yt_notes.mjs — fetch a YouTube video's timed transcript with yt-dlp and write a
// notes .md (frontmatter + empty analysis sections + timestamped transcript).
// The agent driving the youtube-notes skill fills in the analysis sections.
//
//   node yt_notes.mjs <url|id> [--out DIR] [--lang CODE] [--cookies-from-browser NAME]
//                     [--comments N] [--no-comments] [--force]
//   node yt_notes.mjs --set-default-out DIR
//   node yt_notes.mjs --config
//
// stdout is always one JSON object (the agent parses it); diagnostics go to stderr.
// Exit codes: 0 written/exists, 1 error, 2 no output folder, 3 no captions.
//
// No npm dependencies on purpose: the skill is symlinked into ~/.claude/skills and
// run with whatever Node is around (plain node, or ClawDoc's own Electron binary).

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

const CONFIG_PATH = process.env.YT_NOTES_CONFIG
  || path.join(os.homedir(), '.config', 'youtube-notes', 'config.json');

// Transcript paragraphs are cut at the first caption boundary after this many
// seconds. A minute reads as a paragraph and still gives a useful deep link.
const PARAGRAPH_SEC = 60;

// Top comments are kept as a cross-check on the video's claims. Enough to see
// the consensus and the corrections, few enough to fetch in a few seconds.
const DEFAULT_COMMENTS = 20;

class CliError extends Error {
  constructor(msg, code = 1, extra = {}) { super(msg); this.code = code; this.extra = extra; }
}

// ---------- config ----------

function expandHome(p) {
  return p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}

function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { return {}; }
}

function writeConfig(cfg) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n');
}

// ---------- parsing ----------

export function parseVideoId(input) {
  const s = String(input || '').trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  let u;
  try { u = new URL(s.includes('://') ? s : `https://${s}`); } catch { return null; }
  const host = u.hostname.replace(/^www\.|^m\.|^music\./, '');
  if (host === 'youtu.be') return u.pathname.slice(1, 12) || null;
  if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return null;
  const v = u.searchParams.get('v');
  if (v && /^[\w-]{11}$/.test(v)) return v;
  const m = u.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{11})/);
  return m ? m[1] : null;
}

export function decodeXmlEntities(str) {
  if (!str) return str;
  return str
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// `>>` speaker markers and [music]-style tags are display furniture, not speech.
// The tag match is bounded so a real bracketed phrase survives.
function cleanCaptionText(text) {
  return text
    .replace(/\[[^\]]{0,40}\]/g, ' ')
    .replace(/>>+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Ported from AskAnthony's server/ingest/transcript.mjs, which exists because a
// flattened transcript has no timings and therefore no deep links.
export function segmentsFromJson3(json) {
  const out = [];
  for (const e of (json.events ?? []).filter((ev) => ev.segs)) {
    if (e.tStartMs == null) continue;
    const text = cleanCaptionText(decodeXmlEntities(e.segs.map((s) => s.utf8 ?? '').join('')));
    if (!text) continue; // auto-captions emit empty padding events
    const startSec = e.tStartMs / 1000;
    const endSec = e.dDurationMs != null ? (e.tStartMs + e.dDurationMs) / 1000 : null;
    out.push({ startSec, endSec, text });
  }
  for (let i = 0; i < out.length; i++) {
    const next = out[i + 1]?.startSec;
    if (out[i].endSec == null || out[i].endSec <= out[i].startSec) {
      out[i].endSec = next ?? out[i].startSec + 3;
    }
    // On ASR tracks dDurationMs is time ON SCREEN; rolling captions overlap the
    // next line by ~3s, which would push every timestamp early.
    if (next != null && out[i].endSec > next) out[i].endSec = next;
  }
  return out.filter((s) => s.endSec > s.startSec);
}

export function paragraphs(segments, maxSec = PARAGRAPH_SEC) {
  const out = [];
  let cur = null;
  for (const s of segments) {
    if (!cur || s.startSec - cur.startSec >= maxSec) {
      cur = { startSec: s.startSec, parts: [] };
      out.push(cur);
    }
    cur.parts.push(s.text);
  }
  return out.map((p) => ({ startSec: p.startSec, text: p.parts.join(' ').replace(/\s+/g, ' ').trim() }));
}

// Prefer the speaker's own words: a manual track or the `-orig` ASR track in the
// video's language. Never take a machine translation when the original exists.
export function chooseTrack(info, want) {
  const manual = { ...(info.subtitles || {}) };
  delete manual.live_chat;
  const auto = info.automatic_captions || {};
  const mk = Object.keys(manual);
  const ak = Object.keys(auto);
  const pick = (kind, key) => (key ? { kind, key, language: key.replace(/-orig$/, '') } : null);
  const starts = (keys, l) => keys.find((k) => k === l || k.startsWith(`${l}-`));

  if (want) {
    return pick('manual', starts(mk, want))
      || pick('auto', ak.includes(`${want}-orig`) ? `${want}-orig` : null)
      || pick('auto', ak.includes(want) ? want : null);
  }
  const orig = info.language ? info.language.split('-')[0] : null;
  return (orig && pick('manual', starts(mk, orig)))
    || (orig && pick('auto', ak.includes(`${orig}-orig`) ? `${orig}-orig` : null))
    || pick('auto', ak.find((k) => k.endsWith('-orig')))
    || (orig && pick('auto', ak.includes(orig) ? orig : null))
    || pick('manual', starts(mk, 'en'))
    || pick('manual', mk[0])
    || pick('auto', ak.includes('en') ? 'en' : ak[0]);
}

// ---------- formatting ----------

export function clock(sec) {
  const t = Math.floor(sec);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

// Keeps letters of any script, so an Arabic title stays readable in the filename.
export function slug(s, max = 60) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
}

function isoDate(yyyymmdd) {
  return /^\d{8}$/.test(yyyymmdd || '')
    ? `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`
    : null;
}

export function fileNameFor(info) {
  const date = isoDate(info.upload_date) || new Date().toISOString().slice(0, 10);
  const parts = [date, slug(info.channel || info.uploader, 30), slug(info.title)].filter(Boolean);
  return `${parts.join('-')}.md`;
}

// Markdown-safe line for a quoted block: neutralise characters that would turn
// the text into a heading, list, HTML or a closed quote, and keep URLs bare so
// they still autolink.
function quoteLine(line) {
  return line
    .replace(/</g, '&lt;')
    .replace(/^(\s*)([#>+\-*]|\d+[.)])(\s)/, '$1\\$2$3');
}

// Each line becomes its own quoted line, with a hard break, so the author's
// line layout (link lists, timestamps) survives rendering.
export function quoteBlock(text, indent = '') {
  const lines = String(text || '').replace(/\r\n?/g, '\n').trim().split('\n');
  return lines.map((l) => (l.trim() ? `${indent}> ${quoteLine(l.trimEnd())}  ` : `${indent}>`)).join('\n');
}

function compactCount(n) {
  if (n == null) return null;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '')}K`;
  return String(n);
}

// Top-level comments only, pinned first, then by likes. Replies are dropped:
// the point is a broad read of the audience, not one thread.
export function topComments(info, limit = DEFAULT_COMMENTS) {
  return (info.comments || [])
    .filter((c) => (c.parent ?? 'root') === 'root' && String(c.text || '').trim())
    .sort((a, b) => (b.is_pinned ? 1 : 0) - (a.is_pinned ? 1 : 0) || (b.like_count ?? 0) - (a.like_count ?? 0))
    .slice(0, limit);
}

function renderComments(comments, note) {
  if (note) return `_${note}_`;
  if (!comments.length) return '_No comments._';
  return comments.map((c, i) => {
    const meta = [
      `**${(c.author || 'unknown').replace(/[*_`]/g, '')}**`,
      c.like_count != null ? `${compactCount(c.like_count)} likes` : null,
      c.is_pinned ? 'pinned' : null,
      c.author_is_uploader ? 'creator' : null,
    ].filter(Boolean).join(' · ');
    return `${i + 1}. ${meta}\n${quoteBlock(c.text, '   ')}`;
  }).join('\n\n');
}

export function buildMarkdown(info, track, paras, { comments = [], commentsNote = null } = {}) {
  const id = info.id;
  const q = (v) => JSON.stringify(v ?? ''); // JSON strings are valid YAML double-quoted scalars
  const front = [
    '---',
    `title: ${q(info.title)}`,
    `channel: ${q(info.channel || info.uploader)}`,
    `url: https://www.youtube.com/watch?v=${id}`,
    `video_id: ${q(id)}`,
    `published: ${isoDate(info.upload_date) || 'unknown'}`,
    `duration: ${q(info.duration != null ? clock(info.duration) : '')}`,
    `captions: ${track.kind === 'auto' ? 'auto-generated' : 'manual'}`,
    `caption_language: ${q(track.language)}`,
    `notes_created: ${new Date().toISOString().slice(0, 10)}`,
    'tags: []',
    '---',
  ].join('\n');

  const transcript = paras
    .map((p) => `**[${clock(p.startSec)}](https://youtu.be/${id}?t=${Math.floor(p.startSec)})** ${p.text}`)
    .join('\n\n');

  // The yt-notes comments mark what the agent fills in; the skill tells it to
  // replace each one.
  return `${front}

# ${info.title}

## TL;DR

<!-- yt-notes:tldr -->

## Key points

<!-- yt-notes:key-points -->

## Explanation

<!-- yt-notes:explanation -->

### Glossary

<!-- yt-notes:glossary -->

## Links & resources

<!-- yt-notes:links -->

## What commenters say

<!-- yt-notes:comments-review -->

## Q&A

<!-- Add questions here, then ask Claude to answer them from the transcript. -->

## Description

${info.description && info.description.trim() ? quoteBlock(info.description) : '_No description._'}

## Top comments

${renderComments(comments, commentsNote)}

## Transcript

${transcript}
`;
}

// ---------- yt-dlp ----------

async function ytdlp(args) {
  try {
    const r = await exec('yt-dlp', ['--no-update', '--no-playlist', ...args], { maxBuffer: 1 << 27 });
    return { stdout: r.stdout, stderr: r.stderr ?? '', ok: true };
  } catch (e) {
    if (e.code === 'ENOENT') {
      throw new CliError('yt-dlp is not installed or not on PATH. Install it with `brew install yt-dlp` (macOS), `pipx install yt-dlp`, or `winget install yt-dlp`.');
    }
    // e.message repeats the command line and stderr; use it only when stderr is empty.
    return { stdout: e.stdout ?? '', stderr: e.stderr || e.message || '', ok: false };
  }
}

function blockedHint(stderr) {
  if (/429|Too Many Requests|confirm you.re not a bot|Sign in to confirm/i.test(stderr)) {
    return ' YouTube is throttling this IP. Wait a while, or pass --cookies-from-browser chrome (or safari/firefox) so yt-dlp uses your logged-in browser session.';
  }
  return '';
}

function lastLines(s, n = 4) {
  return s.trim().split('\n').filter(Boolean).slice(-n).join(' | ');
}

async function fetchInfo(videoId, cookieArgs) {
  const r = await ytdlp([...cookieArgs, '--skip-download', '--dump-single-json', `https://www.youtube.com/watch?v=${videoId}`]);
  if (!r.ok || !r.stdout.trim()) {
    throw new CliError(`yt-dlp could not read video ${videoId}: ${lastLines(r.stderr)}.${blockedHint(r.stderr)}`);
  }
  return JSON.parse(r.stdout);
}

async function fetchJson3(videoId, track, cookieArgs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-notes-'));
  try {
    const esc = track.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const r = await ytdlp([
      ...cookieArgs, '--skip-download',
      track.kind === 'auto' ? '--write-auto-subs' : '--write-subs',
      '--sub-langs', `^${esc}$`, '--sub-format', 'json3',
      '-o', path.join(dir, '%(id)s'), `https://www.youtube.com/watch?v=${videoId}`,
    ]);
    // Check for the file before trusting stderr: yt-dlp prints 429 warnings for a
    // throttled player client and then succeeds through another one.
    const file = fs.readdirSync(dir).find((f) => f.endsWith('.json3'));
    if (!file) {
      throw new CliError(`No caption file came back for ${videoId} (${track.key}): ${lastLines(r.stderr)}.${blockedHint(r.stderr)}`);
    }
    return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Comments come from a second, separate call so a failure (comments disabled,
// throttling, a slow extractor) never costs the user their transcript.
async function fetchComments(videoId, cookieArgs, limit) {
  const r = await ytdlp([
    ...cookieArgs, '--skip-download', '--write-comments', '--dump-single-json',
    '--extractor-args', `youtube:comment_sort=top;max_comments=${limit * 2},${limit * 2},0,0`,
    `https://www.youtube.com/watch?v=${videoId}`,
  ]);
  if (!r.ok || !r.stdout.trim()) {
    return { comments: [], note: `Comments could not be fetched: ${lastLines(r.stderr, 2) || 'unknown error'}` };
  }
  try {
    const info = JSON.parse(r.stdout);
    if (info.comments == null) return { comments: [], note: 'Comments are turned off for this video.' };
    return { comments: topComments(info, limit), note: null };
  } catch {
    return { comments: [], note: 'Comments could not be parsed.' };
  }
}

// ---------- main ----------

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--force') opts.force = true;
    else if (a === '--no-comments') opts.comments = '0';
    else if (a === '--config') opts.showConfig = true;
    else if (['--out', '--lang', '--cookies-from-browser', '--set-default-out', '--comments'].includes(a)) {
      if (argv[i + 1] == null) throw new CliError(`${a} needs a value`);
      opts[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[++i];
    } else if (a.startsWith('--')) throw new CliError(`Unknown option ${a}`);
    else opts._.push(a);
  }
  return opts;
}

async function main(argv) {
  const opts = parseArgs(argv);
  const cfg = readConfig();

  if (opts.setDefaultOut) {
    const out = path.resolve(expandHome(opts.setDefaultOut));
    writeConfig({ ...cfg, out });
    return { status: 'config_saved', config: CONFIG_PATH, out };
  }
  if (opts.showConfig) return { status: 'config', config: CONFIG_PATH, ...cfg };

  const input = opts._[0];
  if (!input) throw new CliError('Usage: yt_notes.mjs <url|id> [--out DIR] [--lang CODE] [--cookies-from-browser NAME] [--comments N] [--no-comments] [--force]');
  const commentLimit = opts.comments != null ? Number(opts.comments) : DEFAULT_COMMENTS;
  if (!Number.isInteger(commentLimit) || commentLimit < 0) throw new CliError(`--comments needs a whole number, got ${opts.comments}`);
  const videoId = parseVideoId(input);
  if (!videoId) throw new CliError(`Not a YouTube video URL or id: ${input}`);

  const outArg = opts.out || cfg.out;
  if (!outArg) {
    throw new CliError('No output folder. Pass --out DIR, or save a default with --set-default-out DIR.', 2, { status: 'need_out' });
  }
  const outDir = path.resolve(expandHome(outArg));

  const browser = opts.cookiesFromBrowser || process.env.YT_NOTES_COOKIES_FROM || cfg.cookiesFromBrowser;
  const cookieArgs = browser ? ['--cookies-from-browser', browser] : [];

  const info = await fetchInfo(videoId, cookieArgs);
  const target = path.join(outDir, fileNameFor(info));
  if (fs.existsSync(target) && !opts.force) {
    return { status: 'exists', path: target, videoId, title: info.title };
  }

  const track = chooseTrack(info, opts.lang);
  if (!track) {
    throw new CliError(`Video ${videoId} has no captions${opts.lang ? ` in "${opts.lang}"` : ''}.`, 3, { status: 'no_captions', videoId, title: info.title });
  }
  const segments = segmentsFromJson3(await fetchJson3(videoId, track, cookieArgs));
  if (!segments.length) {
    throw new CliError(`Captions for ${videoId} (${track.key}) were empty.`, 3, { status: 'no_captions', videoId, title: info.title });
  }
  const paras = paragraphs(segments);
  const { comments, note: commentsNote } = commentLimit > 0
    ? await fetchComments(videoId, cookieArgs, commentLimit)
    : { comments: [], note: 'Comments were not fetched (--no-comments).' };
  const md = buildMarkdown(info, track, paras, { comments, commentsNote });

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(target, md);
  return {
    status: 'written',
    path: target,
    videoId,
    title: info.title,
    channel: info.channel || info.uploader,
    duration: info.duration != null ? clock(info.duration) : null,
    captionLanguage: track.language,
    captions: track.kind === 'auto' ? 'auto-generated' : 'manual',
    paragraphs: paras.length,
    transcriptChars: paras.reduce((n, p) => n + p.text.length, 0),
    descriptionChars: (info.description || '').trim().length,
    comments: comments.length,
    ...(commentsNote ? { commentsNote } : {}),
  };
}

// Compare real paths: the skill is usually run through a ~/.claude/skills symlink,
// and Node resolves the main module's symlink in import.meta.url but not in argv.
const self = fileURLToPath(import.meta.url);
const invoked = process.argv[1] ? fs.realpathSync(path.resolve(process.argv[1])) : '';
if (invoked === self) {
  main(process.argv.slice(2)).then(
    (result) => { process.stdout.write(JSON.stringify(result, null, 2) + '\n'); },
    (err) => {
      const code = err instanceof CliError ? err.code : 1;
      process.stderr.write(`yt_notes: ${err.message}\n`);
      process.stdout.write(JSON.stringify({ status: 'error', error: err.message, ...(err.extra || {}) }, null, 2) + '\n');
      process.exit(code);
    },
  );
}
