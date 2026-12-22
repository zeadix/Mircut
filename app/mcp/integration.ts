import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { tools } from "./catalog";

const script = fileURLToPath(new URL("../../mircut.py", import.meta.url));
const models = process.env.MIRCUT_TEST_MODELS === "1";
test(
  "stdio MCP editing, preview, conflicts, local files and export",
  { timeout: 150000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "mircut test "));
    const client = new Client({ name: "mircut-integration", version: "1" });
    t.after(async () => {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    });
    function generate(...args: string[]) {
      execFileSync("ffmpeg", ["-loglevel", "error", "-nostdin", ...args], {
        cwd: dir,
      });
    }
    generate(
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:duration=4:rate=30",
      "-f",
      "lavfi",
      "-i",
      models
        ? "flite=text='Welcome to the beach. Today we will visit the island.',apad=pad_dur=4"
        : "sine=frequency=550:duration=4",
      "-t",
      "4",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "coast.mp4",
    );
    generate(
      "-f",
      "lavfi",
      "-i",
      "aevalsrc=sin(440*2*PI*t)*lt(mod(t\\,0.5)\\,0.08):d=5",
      "music.wav",
    );
    await client.connect(
      new StdioClientTransport({
        command: process.platform === "win32" ? "python" : "python3",
        args: [script, "mcp", "--debug", "--root", dir],
        stderr: "inherit",
      }),
    );
    const called = new Set<string>();
    async function invoke(
      name: string,
      args: Record<string, unknown> = {},
      error = false,
    ) {
      called.add(name);
      const response = await client.callTool({ name, arguments: args });
      const block = (
        response.content as { type: string; text?: string; data?: string }[]
      )[0];
      assert.equal(
        !!response.isError,
        error,
        name + " " + block.text?.slice(0, 250),
      );
      if (error) return block.text;
      if (block.type === "image") return Buffer.from(block.data!, "base64");
      return JSON.parse(block.text!);
    }
    const list = (await client.listTools()).tools;
    assert.deepEqual(
      list.map((tool) => tool.name).sort(),
      [...tools.keys()].sort(),
    );
    const prompts = (await client.listPrompts()).prompts;
    assert.equal(prompts.length, 8);
    for (const { name } of prompts) {
      const msg = (await client.getPrompt({ name })).messages[0].content;
      assert.ok(msg.type === "text" && msg.text.includes("draft_apply"));
    }
    assert.deepEqual((await invoke("media_scan")).paths, [
      "coast.mp4",
      "music.wav",
    ]);
    await invoke("media_scan", { directory: ".." }, true);
    if (process.platform !== "win32") {
      symlinkSync(tmpdir(), join(dir, "escape"));
      await invoke("media_scan", { directory: "escape" }, true);
    }
    const initial = await invoke("timeline_get");
    const { revision } = initial;
    await invoke("marker_add", { label: "unversioned", t: 0 }, true);
    await invoke("project_save", { revision, path: "../escape.json" }, true);
    await invoke(
      "media_import",
      { revision, paths: ["coast.mp4", "missing.mp4"], append: true },
      true,
    );
    assert.equal((await invoke("timeline_get")).pending, null);
    const imported = await invoke("media_import", {
      revision,
      paths: ["coast.mp4", "music.wav"],
      append: true,
    });
    const first = imported.draft_id;
    await invoke("media_probe", { path: "coast.mp4" });
    await invoke("media_waveform", { path: "music.wav" });
    await invoke("export_presets");
    const local = (await invoke("model_status")).result;
    await invoke("encoders");
    assert.equal(imported.summary.assets, 2);
    assert.equal(imported.summary.clips, 2);
    assert.equal((await invoke("timeline_get")).summary.clips, 0);
    assert.equal((await invoke("timeline_get")).pending, first);
    const shot = imported.result[0],
      song = imported.result[1];
    const snapshot = await invoke("timeline_get", { draft_id: first });
    const clip_id = snapshot.document.clips.find(
      (c: { asset: { asset_id: string } }) => c.asset.asset_id === shot.id,
    ).id;
    let draft_id = first;
    async function stage(tool: string, args: Record<string, unknown>) {
      const reply = await invoke(tool, { draft_id, ...args });
      assert.ok(reply.draft_id);
      draft_id = reply.draft_id;
      return reply;
    }
    await stage("canvas_set", { width: 320, height: 180 });
    await invoke("draft_apply", { draft_id: first, confirm: true }, true);
    await invoke("draft_apply", { draft_id, confirm: false }, true);
    await invoke("marker_add", { revision, t: 1, label: "another" }, true);
    await invoke("export_start", { revision, path: "before.mp4" }, true);
    assert.ok(
      (await invoke("beat_detect", { draft_id, path: "music.wav" })).result
        .beats.length,
    );
    assert.equal(
      (await invoke("shot_review", { draft_id, classify: models })).result
        .length,
      1,
    );
    const pick = await invoke("highlight_extract", {
      draft_id,
      clip_id,
      length: 15,
    });
    assert.ok(pick.result.samples > 0);
    if (models) {
      const status = (await invoke("model_status", { draft_id })).result;
      assert.ok(status.voices.length);
      const recognition = await invoke("subtitle_generate", {
        draft_id,
        language: "en",
        model: "ggml-base.bin",
      });
      assert.ok(recognition.result.cues.length);
    }
    await invoke("scopes", { draft_id, t: 1 });
    // Synthetic bars have no identifiable person. A failed track must not change the draft.
    await invoke("face_follow", { draft_id, clip_id, person: 999 }, true);
    if (!local.stems.available)
      await invoke("audio_separate", { draft_id, clip_id }, true);
    if (
      local.models.some(
        (m: { id: string; engineAvailable: boolean }) =>
          m.id.startsWith("rvm_") && !m.engineAvailable,
      )
    )
      await invoke("matting", { draft_id, clip_id, smooth_frames: 3 }, true);
    await stage("matting_clear", { clip_id });
    const original = [[clip_id, snapshot.summary.ticks]];
    await stage("shots_arrange", { expected: original, order: original });
    await stage("shots_append", { asset_ids: [shot.id] });
    const cut = await stage("rough_cut", {
      prompt: "剪成3秒",
      seconds: 3,
      highlights: true,
      mode: "beat",
      music_id: song.id,
    });
    assert.ok(
      cut.plan.total_ticks > 0 && cut.plan.total_ticks < snapshot.summary.ticks,
    );
    assert.equal(cut.plan.order.length, 2);
    assert.equal(cut.plan.beats_aligned, 1);
    const png = await invoke("preview_frame", { draft_id, tick: 2 });
    assert.equal(png.toString("ascii", 1, 4), "PNG");
    await invoke("cover_export", { draft_id, tick: 3, path: "cover.png" });
    await invoke(
      "cover_export",
      { draft_id, tick: 3, path: "cover.png" },
      true,
    );
    const applied = await invoke("draft_apply", { draft_id, confirm: true });
    assert.ok(applied.applied);
    await invoke("project_create", { revision: applied.revision }, true);
    const undone = await invoke("undo", { revision: applied.revision });
    assert.equal(undone.summary.clips, 0);
    const redone = await invoke("redo", { revision: undone.revision });
    assert.deepEqual(redone.summary, applied.summary);
    const split = await invoke("clip_split", {
      revision: redone.revision,
      clip_id,
      pos: 12,
    });
    assert.ok(split.summary.clips > redone.summary.clips);
    await invoke("draft_discard", { draft_id: split.draft_id });
    assert.deepEqual((await invoke("timeline_get")).summary, redone.summary);
    const subtitles = await invoke("subtitle_replace", {
      revision: redone.revision,
      mixdown: true,
      cues: [{ start: 0, end: cut.plan.total_ticks, text: "今天去海边。" }],
    });
    draft_id = subtitles.draft_id;
    await invoke("subtitle_export", { draft_id, path: "sub.srt" });
    assert.match(readFileSync(join(dir, "sub.srt"), "utf8"), /海边/);
    await invoke(
      "voice_generate",
      { draft_id, voice: "unknown-test-voice" },
      true,
    );
    assert.equal((await invoke("timeline_get")).pending, draft_id);
    if (models) {
      await stage("voice_generate", { voice: "piper-zh_CN-huayan-medium" });
      await stage("audio_mix", { enable: true });
      assert.ok(
        readdirSync(dir).some((f) => f.startsWith("mircut-generated-")),
      );
    }
    await invoke("draft_discard", { draft_id });
    assert.ok(!readdirSync(dir).some((f) => f.startsWith("mircut-generated-")));
    const captionEdit = await invoke("subtitle_replace", {
      revision: redone.revision,
      mixdown: true,
      cues: [
        { start: 0, end: 12, text: "开场" },
        { start: 16, end: 40, text: "保留这一句" },
      ],
    });
    draft_id = captionEdit.draft_id;
    assert.equal(
      (await stage("transcript_cut", { lines: [0], gaps: [] })).summary.cues,
      1,
    );
    await invoke("draft_discard", { draft_id });

    const extra = await invoke("track_create", {
      revision: redone.revision,
      kind: "file",
      name: "补充",
    });
    draft_id = extra.draft_id;
    const track_id = extra.result.id;
    await stage("track_reorder", { from_idx: 0, to_idx: 1 });
    const copy = (
      await stage("clip_duplicate", { clip_id, track_id, start: 0 })
    ).result;
    const move = { clip_id: copy, new_track_id: track_id, new_start: 10 };
    await stage("clip_move", move);
    await stage("clips_move", { entries: [{ ...move, new_start: 0 }] });
    await stage("clip_range", {
      clip_id: copy,
      timeline_start_secs: 0,
      duration_secs: 1,
      source_in_secs: 0,
    });
    await stage("clip_trim", {
      clip_id: copy,
      edge: "right",
      new_start: 0,
      new_duration: 25,
      ripple: false,
    });
    await stage("clip_speed", { clip_id: copy, speed: 1.1 });
    await stage("auto_chroma_key", { clip_id: copy });
    await stage("clip_freeze", { clip_id: copy, pos: 8, freeze_secs: 0.5 });
    const placed = await stage("clip_add", {
      asset_id: shot.id,
      track_id,
      start: 120,
    });
    await stage("audio_detach", { clip_id: placed.result });
    await stage("clips_remove", { clip_ids: [placed.result], ripple: false });
    await stage("clip_scenes", { clip_id });
    await stage("media_remove", { asset_id: song.id });
    assert.ok(readdirSync(dir).includes("music.wav"));
    await stage("article_to_video", { text: "海风很轻。回家啦。" });
    await invoke("draft_discard", { draft_id });
    // Verify that precise operations compose in one draft and can be dropped as a unit.
    const marker = await invoke("marker_add", {
      revision: redone.revision,
      t: 3,
      label: "开场",
    });
    draft_id = marker.draft_id;
    await stage("crop", { clip_id, anchor: 0.4 });
    await stage("clip_audio", { clip_id, volume: 0.5 });
    const right_clip_id = cut.plan.order[1][0];
    await stage("transition_add", {
      left_clip_id: clip_id,
      right_clip_id,
      kind: "dissolve",
      duration_secs: 0.2,
    });
    await stage("transition_remove", { left_clip_id: clip_id });
    await stage("clip_roll", {
      left_id: clip_id,
      right_id: right_clip_id,
      delta: 1,
    });
    await stage("marker_set", { t: 3, label: "起点", color: "#aaddee" });
    await stage("marker_remove", { t: 3 });
    await stage("media_meta", { asset_id: shot.id, tags: ["海边"] });
    await stage("clip_fx", {
      clip_id,
      patch: {
        grade: { brightness: 0.1 },
        enter: { kind: "Fade", dur_secs: 0.2 },
      },
    });
    await stage("keyframe_set", { clip_id, prop: "opacity", t: 1, value: 0.8 });
    await stage("keyframe_remove", { clip_id, prop: "opacity", t: 1 });
    await stage("chroma_key", {
      clip_id,
      color: "#00ff00",
      similarity: 0.1,
      blend: 0.2,
    });
    const text = await stage("text_add", {
      start: 0,
      text: { content: "旅行" },
    });
    await stage("text_set", {
      clip_id: text.result,
      text: { content: "出发" },
    });
    const track = (
      await stage("track_create", { kind: "file", name: "字幕层" })
    ).result;
    assert.equal(track.name, "字幕层");
    await stage("track_media", { track_id: track.id, audio_on: false });
    await stage("track_rename", { track_id: track.id, name: "补充画面" });
    await stage("track_flags", { track_id: track.id, locked: true });
    await invoke("track_remove", { draft_id, track_id: track.id }, true);
    const reviewed = await invoke("timeline_get", { draft_id });
    assert.equal(
      reviewed.document.clips.find((c: { id: string }) => c.id === clip_id).fx
        .grade.brightness,
      0.1,
    );
    assert.equal(
      reviewed.document.clips.find((c: { id: string }) => c.id === text.result)
        .text.content,
      "出发",
    );
    const overlay = {
      id: "poster",
      start: 0,
      end: 10,
      x: 0.5,
      y: 0.5,
      path: "cover.png",
      scale: 0.5,
      rotate: 0,
      opacity: 1,
    };
    await stage("image_overlay_add", { overlay });
    await stage("image_overlay_set", {
      index: 0,
      overlay: { ...overlay, scale: 0.7 },
    });
    await stage("image_overlay_remove", { index: 0 });
    const title = {
      id: "title",
      text: "出发",
      start: 0,
      end: 10,
      x: 0.5,
      y: 0.5,
      font_size: 24,
      color: "#ffffff",
      bold: true,
    };
    await stage("text_overlay_add", { overlay: title });
    await stage("text_overlay_set", {
      index: 0,
      overlay: { ...title, text: "再见" },
    });
    await stage("text_overlay_remove", { index: 0 });
    await stage("subtitle_import", { path: "sub.srt" });
    const expected = (await invoke("timeline_get", { draft_id })).document
      .subtitles.cues;
    await stage("subtitle_edit", {
      expected,
      next: [{ ...expected[0], text: "新的一天" }],
    });
    await stage("subtitle_style", {
      style: { font_size: 24, color: "#ffffff", bold: true },
    });
    await invoke("draft_discard", { draft_id });
    assert.deepEqual((await invoke("timeline_get")).summary, redone.summary);
    const path = "demo.json";
    const saved = await invoke("project_save", {
      revision: redone.revision,
      path,
    });
    await invoke("project_save", { revision: saved.revision, path }, true);
    const empty = await invoke("project_create", { revision: saved.revision });
    const invalid = JSON.parse(readFileSync(join(dir, path), "utf8"));
    invalid.assets[0].path = "../escape.mp4";
    writeFileSync(join(dir, "invalid.json"), JSON.stringify(invalid));
    await invoke(
      "project_open",
      { revision: empty.revision, path: "invalid.json" },
      true,
    );
    const opened = await invoke("project_open", {
      revision: empty.revision,
      path,
    });
    assert.deepEqual(opened.summary, applied.summary);
    const job = await invoke("export_start", {
      revision: opened.revision,
      path: "result.mp4",
      width: 320,
      height: 180,
      fps: 30,
    });
    let status = job;
    for (let i = 0; i < 150 && status.state === "running"; i++) {
      await sleep(100);
      status = await invoke("export_status", { job_id: job.job_id });
    }
    assert.equal(status.state, "done", JSON.stringify(status));
    const length = execFileSync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "csv=p=0",
      join(dir, "result.mp4"),
    ]);
    assert.ok(Math.abs(Number(length) - 3) < 0.2);
    await invoke(
      "export_start",
      { revision: opened.revision, path: "result.mp4" },
      true,
    );
    const next = await invoke("export_start", {
      revision: opened.revision,
      path: "cancel.mp4",
    });
    status = await invoke("export_cancel", { job_id: next.job_id });
    for (let i = 0; i < 100 && status.state === "running"; i++) {
      await sleep(100);
      status = await invoke("export_status", { job_id: next.job_id });
    }
    assert.equal(status.state, "cancelled");
    assert.ok(!readdirSync(dir).includes("cancel.mp4"));
    // Re-import the actual files so extension filtering, container selection,
    // stream detection and the MCP allowlist cannot silently drift apart.
    const video = ["avi", "m4v", "ts", "m2ts", "mpg", "flv", "wmv", "3gp"];
    const outputs = [...video, "opus", "aac", "aiff", "ac3", "wma"];
    const paths: string[] = [];
    for (const ext of outputs) {
      const path = "demo." + ext.toUpperCase();
      const task = await invoke("export_start", { revision: opened.revision, path });
      let progress = task;
      for (let i=0; i<150 && progress.state==="running"; i++) {
        await sleep(100);
        progress = await invoke("export_status", { job_id: task.job_id });
      }
      assert.equal(progress.state, "done", JSON.stringify(progress));
      paths.push(path);
    }
    const scanned = await invoke("media_scan");
    for (const path of paths) assert.ok(scanned.paths.includes(path), path);
    const again = await invoke("media_import", {revision: opened.revision, paths});
    assert.equal(again.result.length, outputs.length);
    for (const [i, asset] of again.result.entries()) {
      assert.equal(asset.has_video, video.includes(outputs[i]), asset.path);
      assert.ok(asset.has_audio, asset.path);
      assert.ok(asset.duration_secs > 2 && asset.duration_secs < 4, asset.path);
    }
    await invoke("draft_discard", {draft_id: again.draft_id});
    await invoke("export_start", {revision: opened.revision,path:"wrong.flv",vcodec:"libx265"},true);
    assert.ok(!readdirSync(dir).includes("wrong.flv"));
    const optional = new Set([
      "matting",
      "audio_separate",
      ...(models ? [] : ["subtitle_generate", "audio_mix"]),
    ]);
    assert.deepEqual(
      [...tools.keys()].filter(
        (name) => !called.has(name) && !optional.has(name),
      ),
      [],
    );
    t.diagnostic(
      "MCP tool names exercised (includes error paths): " +
        called.size +
        "/" +
        tools.size,
    );
  },
);
