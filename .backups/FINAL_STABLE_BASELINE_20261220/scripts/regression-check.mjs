import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";

const BASE = "http://127.0.0.1:3000";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dubox_regression_"));

function runFf(args) {
  const res = spawnSync("ffmpeg", ["-y", ...args], { stdio: "pipe" });
  if (res.status !== 0) {
    throw new Error(`ffmpeg failed (${res.status}): ${res.stderr.toString().slice(-400)}`);
  }
}

function measureRmsDb(wavPath, startSec, durSec) {
  const res = spawnSync(
    "ffmpeg",
    [
      "-ss",
      startSec.toFixed(3),
      "-t",
      durSec.toFixed(3),
      "-i",
      wavPath,
      "-af",
      "astats=metadata=1:reset=0",
      "-f",
      "null",
      "-",
    ],
    { stdio: "pipe" }
  );
  const stderr = res.stderr.toString();
  const matches = [...stderr.matchAll(/RMS level dB:\s*(-?\d+(?:\.\d+)?|-inf)/g)];
  if (!matches.length) return -120;
  const last = matches[matches.length - 1][1];
  if (last === "-inf") return -120;
  return Number(last);
}

async function synthEdgeMp3(voice, text, outPath) {
  const tts = new MsEdgeTTS();
  await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const { audioStream } = tts.toStream(text);
  const chunks = [];
  for await (const c of audioStream) {
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  }
  const buf = Buffer.concat(chunks);
  if (buf.length < 300) throw new Error(`Edge TTS empty for ${voice}`);
  fs.writeFileSync(outPath, buf);
}

async function checkStaticStructure() {
  const required = [
    "server.ts",
    "server/downloadEngine.ts",
    "src/data/languages.ts",
    "src/components/CinemaPlayer.tsx",
    "src/components/AdminPanel.tsx",
    "src/components/UrlDownloadModal.tsx",
    ".backups/restore_20261219/server.ts",
  ];
  for (const rel of required) {
    assert.ok(fs.existsSync(rel), `Missing required file: ${rel}`);
  }
  const langTxt = fs.readFileSync("src/data/languages.ts", "utf8");
  for (const lang of [
    "Urdu",
    "Punjabi",
    "Saraiki",
    "Sindhi",
    "Balochi",
    "Pashto",
    "Hindi",
    "Tamil",
    "English",
    "Arabic",
    "Chinese",
    "Japanese",
    "Korean",
    "Turkish",
    "Persian",
  ]) {
    assert.ok(langTxt.includes(lang), `Missing language in languages.ts: ${lang}`);
  }
  console.log("[PASS] Static structure, restore backup, and languages intact");
}

async function checkHttpHealth() {
  for (const route of ["/", "/api/config", "/api/health"]) {
    const r = await fetch(`${BASE}${route}`);
    assert.equal(r.status, 200, `${route} returned HTTP ${r.status}`);
    if (route === "/api/health") {
      const json = await r.json();
      assert.equal(
        json.naturalDubEngine,
        "Natural Human-Like Dubbing Engine",
        `Unexpected naturalDubEngine health field: ${JSON.stringify(json)}`
      );
    }
  }
  console.log("[PASS] HTTP 200 on /, /api/config, /api/health (Natural Human-Like Dubbing Engine active)");
}

async function checkNaturalDubEngine() {
  const natMod = await import("../server/naturalDubEngine.ts");
  const normUrdu = natMod.normalizeConversationalTextForTts(
    "Come here, چلو نا? ہم بیت الخلا جا رہے ہیں... او کے!",
    "Urdu"
  );
  assert.ok(normUrdu.includes("،"), `Expected Urdu comma in: ${normUrdu}`);
  assert.ok(normUrdu.includes("؟"), `Expected Urdu question mark in: ${normUrdu}`);
  assert.ok(normUrdu.includes("واش روم"), `Expected everyday 'واش روم' in: ${normUrdu}`);
  assert.ok(normUrdu.includes("اوکے"), `Expected everyday 'اوکے' in: ${normUrdu}`);

  const normHindi = natMod.normalizeConversationalTextForTts(
    "रुको—मैं अभी कॉल करता हूँ, ठीक है?",
    "Hindi"
  );
  assert.ok(normHindi.includes(", ") && !normHindi.includes("،"), `Unexpected comma in Hindi: ${normHindi}`);

  const angry = natMod.buildHumanProsodyOptions({ emotion: "angry" });
  const sad = natMod.buildHumanProsodyOptions({ emotion: "sad" });
  const whisper = natMod.buildHumanProsodyOptions({ emotion: "whisper" });
  const shout = natMod.buildHumanProsodyOptions({ emotion: "shouting" });
  const surprised = natMod.buildHumanProsodyOptions({ emotion: "surprised" });
  const happy = natMod.buildHumanProsodyOptions({ emotion: "happy" });
  assert.ok(angry.volume !== sad.volume && angry.rate !== sad.rate, "Angry/sad prosody should differ");
  assert.ok(Number(String(whisper.volume).replace("%", "")) < 0, "Whisper should be softer");
  assert.ok(Number(String(shout.volume).replace("%", "")) > 0, "Shout should be louder");
  assert.ok(Number(String(surprised.pitch).replace("%", "")) > 0, "Surprised should raise pitch");
  assert.ok(Number(String(happy.pitch).replace("%", "")) > 0, "Happy should brighten pitch");

  const rulesUrdu = natMod.buildNaturalConversationalBlock("Urdu");
  assert.ok(rulesUrdu.includes("میرے ساتھ چلو، ہم واش روم جا رہے ہیں۔"), "Missing Urdu conversational example");

  // Live Edge Neural TTS prosody smoke test (male + female Urdu)
  for (const [voice, emo, line] of [
    ["ur-PK-AsadNeural", "angry", "میرے ساتھ چلو، ہم واش روم جا رہے ہیں۔"],
    ["ur-PK-UzmaNeural", "happy", "اوکے، مجھے اپنا موبائل دو، پلیز!"],
  ]) {
    const tts = new MsEdgeTTS();
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(line, natMod.buildHumanProsodyOptions({ emotion: emo }));
    const chunks = [];
    for await (const c of audioStream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const buf = Buffer.concat(chunks);
    tts.close();
    assert.ok(buf.length > 2000, `Prosody TTS audio too small for ${voice} (${emo}): ${buf.length}`);
  }
  console.log("[PASS] Natural Human-Like Dubbing Engine (normalization, emotion prosody, live Urdu M/F Edge TTS)");
}

async function checkDownloadEngineValidation() {
  // SSRF block via public API endpoint
  for (const badUrl of [
    "http://127.0.0.1:3000/secret.mp4",
    "http://localhost/test.mp4",
    "http://169.254.169.254/latest/meta-data/",
    "file:///etc/passwd",
  ]) {
    const r = await fetch(`${BASE}/api/url-download/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: badUrl }),
    });
    assert.ok(r.status >= 400 && r.status < 500, `SSRF URL was not rejected: ${badUrl} (${r.status})`);
  }

  // Test Range resume & 200 OK fallback directly via temporary HTTP server
  const payload = Buffer.alloc(6 * 1024 * 1024, 0x41);
  for (let i = 0; i < payload.length; i += 4096) payload[i] = i & 0xff;
  let rangeHits = 0;
  let serverMode = "range";
  const srv = http.createServer((req, res) => {
    if (serverMode === "range" && req.headers.range) {
      rangeHits++;
      const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range);
      const start = Number(m[1]);
      const end = Math.min(payload.length - 1, Number(m[2]));
      res.writeHead(206, {
        "Content-Type": "video/mp4",
        "Content-Range": `bytes ${start}-${end}/${payload.length}`,
        "Content-Length": end - start + 1,
      });
      res.end(payload.subarray(start, end + 1));
    } else {
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": payload.length,
      });
      res.end(payload);
    }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const dlMod = await import("../server/downloadEngine.ts");
  try {
    // Filename sanitization
    const cleanName = dlMod.sanitizeDownloadFileName("../../evil:movie?.mp4");
    assert.ok(!cleanName.includes("..") && !cleanName.includes("/"), `Unsafe filename: ${cleanName}`);

    // 1) Multi-range download + cleanup of .parts.json
    const out1 = path.join(TMP, "dl_range.bin");
    const job1 = {
      id: "dl_test_1",
      url: `http://127.0.0.1:${port}/video.mp4`,
      outPath: out1,
      totalBytes: payload.length,
      receivedBytes: 0,
      percent: 0,
      connections: 0,
      speedText: "",
      detail: "",
      cancelled: false,
    };
    await dlMod.runNodeMultiRangeDownload(job1);
    assert.ok(rangeHits >= 2, `Expected multi-range requests, got ${rangeHits}`);
    assert.equal(fs.statSync(out1).size, payload.length);
    assert.ok(Buffer.compare(fs.readFileSync(out1), payload) === 0, "Range downloaded bytes mismatch");
    assert.ok(!fs.existsSync(`${out1}.parts.json`), "Checkpoint file should be cleaned up");

    // 2) Server returning 200 OK instead of 206 falls back cleanly to streaming
    serverMode = "no-range";
    const out2 = path.join(TMP, "dl_stream.bin");
    const job2 = { ...job1, id: "dl_test_2", outPath: out2, receivedBytes: 0, percent: 0 };
    await dlMod.runNodeMultiRangeDownload(job2);
    assert.equal(fs.statSync(out2).size, payload.length);
    assert.ok(Buffer.compare(fs.readFileSync(out2), payload) === 0, "Stream fallback bytes mismatch");
    assert.ok(!fs.existsSync(`${out2}.parts.json`), "Checkpoint file should be cleaned up after fallback");

    console.log("[PASS] Download SSRF block, filename sanitize, multi-range resume & 200 OK stream fallback");
  } finally {
    srv.close();
  }
}

async function runDubScenario(name, buildFn) {
  const { videoPath, lines, durationSec, musicGap, minDuckDb } = await buildFn();
  const buf = fs.readFileSync(videoPath);

  const initRes = await fetch(`${BASE}/api/dub/job/init`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      videoId: `reg_${name}_${Date.now()}`,
      videoTitle: `Regression ${name}`,
      fileName: `${name}.mp4`,
      totalBytes: buf.length,
      targetLanguage: "Urdu",
      targetLanguageNative: "اردو",
      languageCode: "ur",
      durationSec,
      movieSeed: `reg_seed_${name}`,
    }),
  });
  const initJson = await initRes.json();
  assert.equal(initRes.status, 200, `${name} init failed: ${JSON.stringify(initJson)}`);
  const jobId = initJson.jobId;

  const upRes = await fetch(`${BASE}/api/dub/job/${jobId}/chunk?offset=0`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: buf,
  });
  assert.equal(upRes.status, 200, `${name} upload failed`);

  const procRes = await fetch(`${BASE}/api/dub/job/${jobId}/process`, { method: "POST" });
  assert.equal(procRes.status, 200, `${name} process failed`);

  let status;
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1800));
    const stRes = await fetch(`${BASE}/api/dub/job/${jobId}/status`);
    status = await stRes.json();
    if (status.status === "done" || status.status === "ready") break;
    if (status.status === "error") throw new Error(`${name} dub error: ${status.error}`);
  }
  assert.ok(status?.status === "done" || status?.status === "ready", `${name} timed out: ${JSON.stringify(status)}`);

  // Paged download check: meta -> bg -> segments -> ack
  const metaJson = await (await fetch(`${BASE}/api/dub/job/${jobId}/result?part=meta`)).json();
  assert.ok(metaJson.ok && metaJson.meta.hasBg, `${name} missing bg track`);
  const bgJson = await (await fetch(`${BASE}/api/dub/job/${jobId}/result?part=bg&start=0`)).json();
  const segJson = await (await fetch(`${BASE}/api/dub/job/${jobId}/result?part=segments&offset=0&limit=80`)).json();
  await fetch(`${BASE}/api/dub/job/${jobId}/result/ack`, { method: "POST" });

  const segs = segJson.segments || [];
  const bgPath = path.join(TMP, `${name}_bg.mp3`);
  const bgWav = path.join(TMP, `${name}_bg.wav`);
  fs.writeFileSync(bgPath, Buffer.from(bgJson.chunk, "base64"));
  runFf(["-i", bgPath, "-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le", bgWav]);

  // Verify no tiny 0.28s shredded stubs
  const stubs = segs.filter((s) => s.endSec - s.startSec < 0.4);
  assert.equal(stubs.length, 0, `${name} had shredded stub segments: ${JSON.stringify(stubs)}`);
  assert.ok(segs.length >= lines.length - 1, `${name} missed lines: got ${segs.length}, expected ${lines.length}`);

  // Check gender accuracy & sync offset
  let genderOk = 0;
  let genderChecked = 0;
  const syncOffsets = [];
  const speakerIds = new Set(segs.map((s) => s.speakerId));
  for (const line of lines) {
    const match = segs.find(
      (s) => Math.abs(s.startSec - line.startSec) < 1.2 || (s.startSec <= line.startSec + 0.5 && s.endSec >= line.startSec + 0.5)
    );
    if (!match) continue;
    genderChecked++;
    const isFem = match.speakerId.includes("FEMALE");
    if ((line.gender === "female" && isFem) || (line.gender === "male" && !isFem)) genderOk++;
    syncOffsets.push(Math.round((match.startSec - line.startSec) * 1000));
  }

  const spLevels = lines.map((l) => measureRmsDb(bgWav, l.startSec + 0.35, 0.8));
  const musicDb = measureRmsDb(bgWav, musicGap.startSec, musicGap.durSec);
  const avgSpDb = spLevels.reduce((a, b) => a + b, 0) / spLevels.length;
  const duckDb = musicDb - avgSpDb;

  console.log(
    `[PASS] ${name}: segs=${segs.length}/${lines.length}, speakers=[${[...speakerIds].join(",")}], gender=${genderOk}/${genderChecked}, syncMs=[${syncOffsets.join(",")}], spAvg=${avgSpDb.toFixed(1)}dB, music=${musicDb.toFixed(1)}dB, duck=${duckDb.toFixed(1)}dB`
  );
  console.log(
    `  segRanges=[${segs.map((s) => `${s.startSec.toFixed(2)}-${s.endSec.toFixed(2)}:${s.speakerId}(${s.emotion || "natural"})`).join(", ")}] spDbs=[${spLevels.map((d) => d.toFixed(1)).join(", ")}]`
  );
  console.log(`  translated=[${segs.map((s) => s.translatedText).join(" | ")}]`);
  assert.ok(genderOk === genderChecked && genderChecked >= 2, `${name} gender mismatch: ${genderOk}/${genderChecked}`);
  assert.ok(duckDb >= minDuckDb, `${name} ducking too low: ${duckDb.toFixed(1)}dB < ${minDuckDb}dB`);
}

async function buildAudioScene({ name, mode, lines, durationSec, musicGap }) {
  const inputs = [];
  const filterParts = [];
  // Music bed (gentle harmonic chord)
  filterParts.push(
    `aevalsrc=0.14*sin(2*PI*220*t)+0.09*sin(2*PI*330*t)+0.06*sin(2*PI*440*t):s=24000:d=${durationSec}[music]`
  );
  // Scream/SFX marker in the middle gap so we verify preservation
  filterParts.push(
    `aevalsrc=0.35*sin(2*PI*920*t)*(1+0.25*sin(2*PI*14*t)):s=24000:d=${musicGap.durSec},adelay=${Math.round(
      musicGap.startSec * 1000
    )}|${Math.round(musicGap.startSec * 1000)},apad=whole_dur=${durationSec}[sfx]`
  );

  for (let i = 0; i < lines.length; i++) {
    const mp3 = path.join(TMP, `${name}_l${i}.mp3`);
    await synthEdgeMp3(lines[i].voice, lines[i].text, mp3);
    inputs.push("-i", mp3);
    const delayMs = Math.round(lines[i].startSec * 1000);
    if (mode === "stereo_panned") {
      const pan = lines[i].pan || "pan=stereo|c0=0.8*c0|c1=0.2*c0";
      filterParts.push(`[${i}:a]${pan},adelay=${delayMs}|${delayMs},apad=whole_dur=${durationSec}[d${i}]`);
    } else {
      filterParts.push(`[${i}:a]adelay=${delayMs}|${delayMs},apad=whole_dur=${durationSec}[d${i}]`);
    }
  }

  const mixInputs = [
    mode === "stereo_panned" ? "[music_st]" : "[music]",
    mode === "stereo_panned" ? "[sfx_st]" : "[sfx]",
    ...lines.map((_, i) => `[d${i}]`),
  ];
  if (mode === "stereo_panned") {
    filterParts.push("[music]pan=stereo|c0=c0|c1=0.9*c0[music_st]");
    filterParts.push("[sfx]pan=stereo|c0=0.9*c0|c1=c0[sfx_st]");
  }
  filterParts.push(`${mixInputs.join("")}amix=inputs=${mixInputs.length}:normalize=0[aout]`);

  const wavPath = path.join(TMP, `${name}.wav`);
  runFf([
    ...inputs,
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "[aout]",
    "-ar",
    "24000",
    "-ac",
    mode === "stereo_panned" ? "2" : "1",
    "-c:a",
    "pcm_s16le",
    wavPath,
  ]);
  const videoPath = path.join(TMP, `${name}.mp4`);
  runFf([
    "-f",
    "lavfi",
    "-i",
    `color=c=black:s=320x240:d=${durationSec}:r=15`,
    "-i",
    wavPath,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-shortest",
    videoPath,
  ]);
  return { videoPath, lines, durationSec, musicGap };
}

try {
  await checkStaticStructure();
  await checkHttpHealth();
  await checkNaturalDubEngine();
  await checkDownloadEngineValidation();

  await runDubScenario("STEREO_PANNED", async () => {
    const built = await buildAudioScene({
      name: "stereo_panned",
      mode: "stereo_panned",
      durationSec: 20,
      musicGap: { startSec: 8.8, durSec: 1.4 },
      lines: [
        {
          voice: "en-US-AndrewNeural",
          gender: "male",
          startSec: 1.0,
          text: "Where did you hide the documents last night?",
          pan: "pan=stereo|c0=0.95*c0|c1=0.25*c0",
        },
        {
          voice: "en-US-AvaNeural",
          gender: "female",
          startSec: 5.0,
          text: "I left them inside the blue locker before I ran out.",
          pan: "pan=stereo|c0=0.25*c0|c1=0.95*c0",
        },
        {
          voice: "en-US-AndrewNeural",
          gender: "male",
          startSec: 11.2,
          text: "Wait right here while I check the hallway outside.",
          pan: "pan=stereo|c0=0.95*c0|c1=0.25*c0",
        },
        {
          voice: "en-US-AvaNeural",
          gender: "female",
          startSec: 15.2,
          text: "Hurry back quickly because I hear someone coming.",
          pan: "pan=stereo|c0=0.25*c0|c1=0.95*c0",
        },
      ],
    });
    return { ...built, minDuckDb: 35 };
  });

  await runDubScenario("MONO", async () => {
    const built = await buildAudioScene({
      name: "mono",
      mode: "mono",
      durationSec: 20,
      musicGap: { startSec: 8.8, durSec: 1.4 },
      lines: [
        {
          voice: "en-US-AndrewNeural",
          gender: "male",
          startSec: 1.0,
          text: "Please open the gate before the storm gets worse.",
        },
        {
          voice: "en-US-AvaNeural",
          gender: "female",
          startSec: 5.0,
          text: "I am trying to find the right key in my bag.",
        },
        {
          voice: "en-US-AndrewNeural",
          gender: "male",
          startSec: 11.2,
          text: "Stay close to me and do not look back now.",
        },
        {
          voice: "en-US-AvaNeural",
          gender: "female",
          startSec: 15.2,
          text: "Thank you for saving us from that terrible place.",
        },
      ],
    });
    return { ...built, minDuckDb: 50 };
  });

  await runDubScenario("MULTI_SPEAKER_2M_1F", async () => {
    const built = await buildAudioScene({
      name: "multi_2m_1f",
      mode: "mono",
      durationSec: 20,
      musicGap: { startSec: 9.2, durSec: 1.2 },
      lines: [
        {
          voice: "en-US-AndrewNeural",
          gender: "male",
          startSec: 1.0,
          text: "We need to leave this station in five minutes.",
        },
        {
          voice: "en-US-BrianNeural",
          gender: "male",
          startSec: 5.0,
          text: "Relax brother, I already parked the car around back.",
        },
        {
          voice: "en-US-AvaNeural",
          gender: "female",
          startSec: 11.5,
          text: "Both of you stop arguing and grab the suitcases.",
        },
        {
          voice: "en-US-BrianNeural",
          gender: "male",
          startSec: 15.5,
          text: "Alright, let us go before the security guards notice.",
        },
      ],
    });
    return { ...built, minDuckDb: 50 };
  });

  console.log("\nALL REGRESSION CHECKS PASSED");
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
