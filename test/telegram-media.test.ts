import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigSchema } from '../src/adapters/outbound/config-schema.js';
import { Media } from '../src/adapters/outbound/media.js';
import { Telegram } from '../src/adapters/outbound/telegram.js';
import { ProcessMessage } from '../src/application/use-cases/process-message.js';
import type { AgentPort, ConversationStore, GooglePort } from '../src/application/ports.js';

test('Telegram returns transcripts for videos and forwarded audio while direct audio remains a request', async () => {
  const config = ConfigSchema.parse({ telegram: { token: 'test-only' } });
  let extractedMime = '';
  class TestMedia extends Media {
    async download() {
      return Buffer.from('test media');
    }
    async extract(_buffer: Buffer, _filename: string, mime: string) {
      extractedMime = mime;
      return { text: 'Exact transcript', images: [] };
    }
  }
  class TestTelegram extends Telegram {
    async call(method: string, body: any) {
      assert.equal(method, 'getFile');
      assert.equal(body.file_id, 'file');
      return { file_path: 'media/file' };
    }
  }
  const telegram = new TestTelegram(config, new TestMedia(config));
  const file = { file_id: 'file' };
  const cases = [
    { message: { video: file }, only: true, mime: 'video/mp4' },
    {
      message: { video: file, forward_origin: { type: 'channel' } },
      only: true,
      mime: 'video/mp4',
    },
    { message: { video_note: file }, only: true, mime: 'video/mp4' },
    { message: { voice: file }, only: false, mime: 'audio/ogg' },
    { message: { audio: file }, only: false, mime: 'audio/mpeg' },
    { message: { audio: file, caption: '/transcribir' }, only: true, mime: 'audio/mpeg' },
    {
      message: {
        text: '/transcribir@zero_bot',
        reply_to_message: { document: { ...file, mime_type: 'audio/flac' } },
      },
      only: true,
      mime: 'audio/flac',
    },
    {
      message: { voice: file, caption: '/transcribir', reply_to_message: { video: file } },
      only: true,
      mime: 'audio/ogg',
    },
    {
      message: { voice: file, forward_origin: { type: 'hidden_user' } },
      only: true,
      mime: 'audio/ogg',
    },
    { message: { audio: file, forward_origin: { type: 'user' } }, only: true, mime: 'audio/mpeg' },
    { message: { audio: file, forward_date: 123 }, only: true, mime: 'audio/mpeg' },
    { message: { reply_to_message: { audio: file } }, only: true, mime: 'audio/mpeg' },
    { message: { external_reply: { video: file } }, only: true, mime: 'video/mp4' },
    {
      message: { document: { ...file, mime_type: 'video/quicktime' } },
      only: true,
      mime: 'video/quicktime',
    },
    {
      message: { document: { ...file, mime_type: 'audio/flac' }, forward_origin: { type: 'user' } },
      only: true,
      mime: 'audio/flac',
    },
  ];
  for (const { message, only, mime } of cases) {
    const result = await telegram.input(
      { caption: 'Caption is not spoken audio', ...message },
      'media-test',
      new AbortController().signal,
    );
    assert.equal(result.transcriptionOnly, only, JSON.stringify(message));
    assert.equal(extractedMime, mime);
    assert.equal(
      result.text,
      only ? 'Exact transcript' : 'Caption is not spoken audio\n\nExact transcript',
    );
    assert.deepEqual(result.images, []);
  }
  const missing = await telegram.input(
    { text: '/transcribir', reply_to_message: { photo: [{ file_id: 'must-not-download' }] } },
    'media-test',
    AbortSignal.timeout(1000),
  );
  assert.equal(missing.transcriptionOnly, true);
  assert.match(missing.serviceReply!, /Responde a un audio/);
});

test('video uses the configured extraction service before STT and direct audio bypasses extraction', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zero-media-test-'));
  const requests: string[] = [];
  const video = Buffer.from('video bytes sent unchanged');
  const wav = Buffer.from('RIFF test WAV bytes');
  let extractionStatus = 200;
  let extractedAudio = wav;
  const received: { mime: string; buffer: Buffer }[] = [];
  const server = createServer(async (req, res) => {
    requests.push(req.url!);
    assert.equal(req.method, 'POST');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = await new Response(Buffer.concat(chunks), {
      headers: { 'Content-Type': req.headers['content-type']! },
    }).formData();
    if (req.url === '/video/extract/audio') {
      const file = body.get('file') as File;
      assert.equal(file.name, 'clip.mp4');
      assert.equal(file.type, 'video/mp4');
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), video);
      res.writeHead(extractionStatus, { 'Content-Type': 'audio/wav' });
      res.end(extractedAudio);
      return;
    }
    assert.equal(req.url, '/configured-stt?output=json');
    assert.equal(body.has('model'), false);
    assert.equal(body.has('provider'), false);
    const file = body.get('audio_file') as File;
    received.push({ mime: file.type, buffer: Buffer.from(await file.arrayBuffer()) });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ text: 'Verbatim STT result.' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const config = ConfigSchema.parse({
    dataDir: dir,
    media: {
      asrUrl: base + '/configured-stt?output=json',
      asrModel: 'whisper-base',
      asrWhisperProvider: 'hailo',
      audioExtractionUrl: base + '/video/extract/audio',
      maxBytes: 100,
    },
  });
  const media = new Media(config);
  const signal = new AbortController().signal;
  const extractVideo = () => media.extract(video, 'clip.mp4', 'video/mp4', 'video', signal);
  try {
    assert.deepEqual(await extractVideo(), { text: 'Verbatim STT result.', images: [] });
    assert.deepEqual(requests, ['/video/extract/audio', '/configured-stt?output=json']);
    assert.deepEqual(received, [{ mime: 'audio/wav', buffer: wav }]);
    assert.deepEqual(await media.extract(wav, 'audio.wav', 'audio/wav', 'audio', signal), {
      text: 'Verbatim STT result.',
      images: [],
    });
    assert.deepEqual(requests, [
      '/video/extract/audio',
      '/configured-stt?output=json',
      '/configured-stt?output=json',
    ]);
    assert.deepEqual(received[1], received[0]);

    extractionStatus = 503;
    await assert.rejects(extractVideo, /Audio extraction returned HTTP 503/);
    extractionStatus = 200;
    extractedAudio = Buffer.alloc(0);
    await assert.rejects(extractVideo, /returned no audio/);
    extractedAudio = Buffer.alloc(101);
    await assert.rejects(extractVideo, /size limit/);
    assert.equal(received.length, 2, 'Failed extraction must not call STT');
    assert.equal(
      requests.filter((path) => path === '/video/extract/audio').length,
      4,
      'Failed extraction must not be retried',
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('transcription replies bypass commands, the agent, conversation storage and voice synthesis', async () => {
  function unused<T extends object>(): T {
    return new Proxy({} as T, {
      get(_target, key) {
        throw new Error(`Transcription must not access ${String(key)}`);
      },
    });
  }
  const config = ConfigSchema.parse({ telegram: { token: 'test-only' } });
  for (const text of ['Exact transcript', '/clean', '/nuevo']) {
    class TranscriptMedia extends Media {
      async download() {
        return Buffer.from('audio');
      }
      async extract() {
        return { text, images: [] };
      }
    }
    class TranscriptTelegram extends Telegram {
      async call(method: string) {
        assert.equal(method, 'getFile');
        return { file_path: 'audio.ogg' };
      }
    }
    const telegram = new TranscriptTelegram(config, new TranscriptMedia(config));
    const process = new ProcessMessage(
      config,
      unused<ConversationStore>(),
      unused<AgentPort>(),
      unused<GooglePort>(),
      telegram,
      '',
    );
    assert.deepEqual(
      await process.execute(
        {
          id: 'media',
          session: 'test',
          status: 'running',
          payload: {
            kind: 'telegram',
            message: { voice: { file_id: 'audio' }, caption: '/transcribir' },
          },
        },
        { session: 'test', jobId: 'media', signal: new AbortController().signal },
      ),
      { output: text, voice: false },
    );
  }
});

test('Telegram uploads generated images as original files with correct MIME, extension and reply target', async () => {
  const config = ConfigSchema.parse({ telegram: { token: 'test-only' }, media: { maxBytes: 20 } });
  let calls = 0;
  class ImageTelegram extends Telegram {
    async call(method: string, body: FormData, signal?: AbortSignal) {
      calls++;
      assert.equal(method, 'sendDocument');
      assert.equal(body.get('chat_id'), '-123');
      assert.deepEqual(JSON.parse(String(body.get('reply_parameters'))), {
        message_id: 42,
        allow_sending_without_reply: true,
      });
      const file = body.get('document') as File;
      assert.equal(file.type, expectedMime);
      assert.equal(file.name, `image.${expectedExtension}`);
      assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes);
      assert(signal);
    }
  }
  const telegram = new ImageTelegram(config, new Media(config));
  const signal = new AbortController().signal;
  const bytes = new Uint8Array([1, 2, 3]);
  let expectedMime = '',
    expectedExtension = '';
  for (const [mime, extension] of [
    ['image/png', 'png'],
    ['image/jpeg', 'jpg'],
    ['image/webp', 'webp'],
    ['image/gif', 'gif'],
  ] as const) {
    expectedMime = mime;
    expectedExtension = extension;
    await telegram.sendImage('-123', { data: bytes, mimeType: mime }, signal, 42);
  }
  await assert.rejects(
    telegram.sendImage('-123', { data: new Uint8Array(21), mimeType: 'image/png' }, signal),
    /size limit/,
  );
  await assert.rejects(
    telegram.sendImage('-123', { data: bytes, mimeType: 'image/png' }, AbortSignal.abort()),
    /abort/i,
  );
  assert.equal(calls, 4);
});

test('ClipSE Whisper uploads native audio with its file API and language hint', async (t) => {
  const config = ConfigSchema.parse({
    media: {
      asrProvider: 'clipse-whisper',
      asrUrl: 'http://whisper.test/transcribe',
      speech: { stt: 'default', sttLanguage: 'es-ES', tts: 'default', ttsLanguage: '', voice: '' },
    },
  });
  assert.equal(ConfigSchema.parse({}).media.asrProvider, 'legacy');
  const audio = Buffer.from('test native OGG bytes');
  let result: unknown = { text: 'Texto de ClipSE', segments: [], language: 'es' };
  let status = 200;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls++;
    assert.equal(url, config.media.asrUrl);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    const form = options.body as FormData;
    assert.equal(form.has('audio_file'), false);
    assert.equal(form.get('model'), config.media.asrModel || null);
    assert.equal(form.get('provider'), config.media.asrWhisperProvider || null);
    const file = form.get('file') as File;
    assert.equal(file.name, 'audio.ogg');
    assert.equal(file.type, 'audio/ogg; codecs=opus');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), audio);
    assert.equal(form.get('language'), config.media.speech!.sttLanguage === 'es-ES' ? 'es' : null);
    return Response.json(result, { status });
  });
  const media = new Media(config);
  const signal = new AbortController().signal;
  assert.equal(await media.transcribe(audio, 'audio/ogg; codecs=opus', signal), 'Texto de ClipSE');
  for (const language of ['', 'auto']) {
    config.media.speech!.sttLanguage = language;
    assert.equal(
      await media.transcribe(audio, 'audio/ogg; codecs=opus', signal),
      'Texto de ClipSE',
    );
  }
  for (const [provider, model] of [
    ['faster-whisper', 'large-v3-turbo'],
    ['hailo', 'whisper-base'],
  ] as const) {
    config.media.asrWhisperProvider = provider;
    config.media.asrModel = model;
    assert.equal(
      await media.transcribe(audio, 'audio/ogg; codecs=opus', signal),
      'Texto de ClipSE',
    );
  }
  result = null;
  await assert.rejects(
    media.transcribe(audio, 'audio/ogg; codecs=opus', signal),
    /returned no text/,
  );
  status = 422;
  await assert.rejects(media.transcribe(audio, 'audio/ogg; codecs=opus', signal), /HTTP 422/);
  assert.equal(calls, 7, 'Failed requests must not be replayed');
});

test('Telegram model choices are tappable commands and selection removes the keyboard', async () => {
  const config = ConfigSchema.parse({ telegram: { token: 'test-only' } });
  const calls: any[] = [];
  class ChoiceTelegram extends Telegram {
    async call(method: string, body: any) {
      assert.equal(method, 'sendMessage');
      calls.push(body);
      return true;
    }
  }
  const telegram = new ChoiceTelegram(config, new Media(config));
  await telegram.send('1', 'Choose a model', undefined, 42, ['/model sol', '/model default']);
  assert.deepEqual(calls[0].reply_markup, {
    keyboard: [[{ text: '/model sol' }], [{ text: '/model default' }]],
    resize_keyboard: true,
    one_time_keyboard: true,
    selective: true,
  });
  assert.equal(calls[0].reply_parameters.message_id, 42);
  await telegram.send('1', 'Selected Sol', undefined, 43, []);
  assert.deepEqual(calls[1].reply_markup, { remove_keyboard: true, selective: true });
});

test('Telegram explains missing transcription instead of failing voice messages', async () => {
  const config = ConfigSchema.parse({
    telegram: { token: 'test-only' },
    media: { asrProvider: 'none' },
  });
  class TestMedia extends Media {
    async download() {
      return Buffer.from('test media');
    }
  }
  class TestTelegram extends Telegram {
    async call() {
      return { file_path: 'media/file' };
    }
  }
  const telegram = new TestTelegram(config, new TestMedia(config));
  const result = await telegram.input(
    { chat: { type: 'private' }, voice: { file_id: 'file' } },
    'job-none',
    new AbortController().signal,
  );
  assert.equal(result.text, '');
  assert.equal(result.transcriptionOnly, true);
  assert.match(result.serviceReply || '', /transcripción/);
});
