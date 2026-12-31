// The clickable side of the Discord bot: /nyx posts a menu, each button opens a form, and the
// form ends up in the same executeCommand() the typed slash commands use.

const reply = (data, type = 4) => ({ type, data: { flags: 64, ...data } });
const button = (id, label, style = 2) => ({ type: 2, style, custom_id: `nyx:${id}`, label });
const row = (...components) => ({ type: 1, components });
const select = (id, placeholder, options) => row({ type: 3, custom_id: `nyx:${id}`, placeholder, options: options.map(([label, value]) => ({ label, value })) });

// [id, label, required, multi-line]
const FORMS = {
  ytdlp: { title: 'Download a video', fields: [['url', 'Link', true], ['start_time', 'Clip start, e.g. 00:01:30', false], ['end_time', 'Clip end, e.g. 00:03:00', false]] },
  livestream: { title: 'Record a live stream', fields: [['url', 'Live stream link', true]] },
  m3u8: { title: 'Download an M3U8 stream', fields: [['url', 'M3U8 link', true]] },
  gallerydl: { title: 'Download a gallery', fields: [['url', 'Gallery link', true]] },
  batch: { title: 'Batch download', fields: [['urls', 'Links, one per line', true, true], ['rest', 'Seconds to wait between downloads', false]] },
  splitter: { title: 'Split a video', fields: [['file', 'File path on this computer', true], ['parts', 'Number of parts', true]] },
  concat: { title: 'Join videos', fields: [['files', 'File paths, one per line', true, true], ['output_name', 'Output file name', true]] },
  encoder: { title: 'Re-encode a video', fields: [['file', 'File path on this computer', true]] },
  ia: { title: 'Download from Internet Archive', fields: [['identifier', 'Item identifier', true]], fixed: { action: 'download' } }
};

// Tools that offer choices before starting. Leaving a menu alone keeps the saved defaults.
const CHOICES = {
  ytdlp: [
    ['format', 'Quality (default: your settings)', [['Best', 'bestvideo+bestaudio/best'], ['1080p', 'bestvideo[height<=1080]+bestaudio/best[height<=1080]'], ['720p', 'bestvideo[height<=720]+bestaudio/best[height<=720]'], ['480p', 'bestvideo[height<=480]+bestaudio/best[height<=480]'], ['Audio only', 'bestaudio/best']]],
    ['container', 'File type (default: your settings)', [['MP4', 'mp4'], ['MKV', 'mkv'], ['WebM', 'webm'], ['TS', 'ts']]]
  ],
  livestream: [['quality', 'Quality (default: best)', [['Best', 'best'], ['1080p 60fps', '1080p60'], ['1080p', '1080p'], ['720p 60fps', '720p60'], ['720p', '720p'], ['480p', '480p'], ['Audio only', 'audio_only']]]],
  m3u8: [['codec', 'Re-encode (default: keep as is)', [['Keep as is', 'none'], ['H.264', 'h264'], ['HEVC / H.265', 'hevc'], ['AV1', 'av1']]]]
};

const HOME = reply({
  content: '**nyx-dlp** — what do you want to do?',
  components: [
    row(button('open:ytdlp', 'Download video', 1), button('open:livestream', 'Live stream', 1), button('open:m3u8', 'M3U8', 1), button('open:gallerydl', 'Gallery', 1), button('open:batch', 'Batch', 1)),
    select('tool', 'File tools and Internet Archive', [['Split a video', 'splitter'], ['Join videos', 'concat'], ['Re-encode a video', 'encoder'], ['Internet Archive download', 'ia']]),
    row(button('run:progress', 'Running jobs'), button('run:status', 'Status'), button('run:help', 'All commands'))
  ]
});

const form = (tool) => ({
  type: 9,
  data: {
    custom_id: `nyx:form:${tool}`,
    title: FORMS[tool].title,
    components: FORMS[tool].fields.map(([id, label, required, long]) => ({
      type: 18, label, component: { type: 4, custom_id: id, style: long ? 2 : 1, required: !!required }
    }))
  }
});

const drafts = new Map(); // id -> { tool, options } waiting for Start

function choiceScreen(id, type) {
  const { tool, options } = drafts.get(id);
  return reply({
    content: `**${FORMS[tool].title}**\n<${options.url}>`,
    components: [
      ...CHOICES[tool].map(([key, placeholder, list]) => {
        const menu = select(`set:${id}:${key}`, placeholder, list);
        for (const o of menu.components[0].options) o.default = o.value === (options[key] || (options.encode === false && key === 'codec' ? 'none' : ''));
        return menu;
      }),
      row(button(`start:${id}`, 'Start', 3), button(`cancel:${id}`, 'Cancel'))
    ]
  }, type);
}

// bot: { discordRequest, executeCommand, activeJobs }, stop: runners.stopProc
async function handlePanel(bot, interaction, stop) {
  const answer = (body) => bot.discordRequest(`/interactions/${interaction.id}/${interaction.token}/callback`, 'POST', body);
  const run = async (tool, options, hidden) => {
    await answer({ type: 5, data: hidden ? { flags: 64 } : {} });
    return bot.executeCommand(tool, options, interaction);
  };
  const { data } = interaction;
  if (interaction.type === 2) return answer(HOME);

  const [, action, arg, key] = String(data.custom_id).split(':');
  if (interaction.type === 5) { // submitted form
    const options = { ...FORMS[arg].fixed };
    for (const r of data.components) {
      const c = r.component || r.components[0];
      if (c.value && c.value.trim()) options[c.custom_id] = c.value.trim();
    }
    if (!CHOICES[arg]) return run(arg, options);
    const id = interaction.id;
    drafts.set(id, { tool: arg, options });
    if (drafts.size > 20) drafts.delete(drafts.keys().next().value);
    return answer(choiceScreen(id));
  }

  if (action === 'open') return answer(form(arg));
  if (action === 'tool') return answer(form(data.values[0]));
  if (action === 'run') return run(arg, {}, true);
  if (action === 'stop') {
    const job = [...bot.activeJobs.values()].find(j => j.id === arg);
    if (!job || !job.pid) return answer(reply({ content: 'That job is not running any more.' }));
    job.stopped = true;
    stop(job.pid);
    return answer(reply({ content: `Stopping ${job.command}.` }));
  }

  const draft = drafts.get(arg);
  if (!draft) return answer(reply({ content: 'That menu has expired. Type /nyx again.', components: [] }, 7));
  if (action === 'set') {
    draft.options[key] = data.values[0];
    if (key === 'codec') draft.options.encode = data.values[0] !== 'none';
    return answer(choiceScreen(arg, 7));
  }
  drafts.delete(arg);
  if (action === 'cancel') return answer(reply({ content: 'Cancelled.', components: [] }, 7));
  if (draft.options.codec === 'none') delete draft.options.codec;
  return run(draft.tool, draft.options);
}

const stopButtons = (jobs) => jobs.length ? [row(...jobs.slice(0, 5).map((j, i) => button(`stop:${j.id}`, jobs.length > 1 ? `Stop #${i + 1}` : 'Stop', 4)))] : [];

module.exports = { handlePanel, stopButtons };
