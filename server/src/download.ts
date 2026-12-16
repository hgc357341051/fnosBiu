/**
 * 下载队列：移植 electron/ipc/download/{download-core,download-queue,ffmpeg-processor,utils}。
 * 仅去掉 Electron 依赖：saveDir 读配置/ store，进度广播改为 WebSocket。
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";

import { throttle } from "es-toolkit/compat";
import PQueue from "p-queue";

import { encodeParamsWbi } from "./bili-proxy";
import {
  getConfig,
  requestJson,
  requestStream,
  requestText,
  UserAgent,
  type HandlerResult,
  type RouteContext,
} from "./config";
import { getCookieString } from "./cookie";
import { appSettingsStore, mediaDownloadsStore, userStore } from "./store";
import { broadcastDownload } from "./ws";

/* ---------------------------------- types --------------------------------- */

type MediaDownloadOutputFileType = "audio" | "video";
type MediaDownloadStatus =
  | "waiting"
  | "downloading"
  | "downloadPaused"
  | "merging"
  | "mergePaused"
  | "converting"
  | "convertPaused"
  | "completed"
  | "failed";

interface MediaDownloadChunk {
  type: MediaDownloadOutputFileType;
  name: string;
  start: number;
  end: number;
  done: boolean;
}

interface MediaDownloadInfo {
  outputFileType: MediaDownloadOutputFileType;
  title: string;
  cover?: string;
  bvid?: string;
  cid?: string | number;
  sid?: string | number;
}

interface FullMediaDownloadTask extends MediaDownloadInfo {
  id: string;
  status: MediaDownloadStatus;
  createdTime?: number;
  audioUrl?: string;
  audioCodecs?: string;
  audioBandwidth?: number;
  videoUrl?: string;
  videoResolution?: string;
  videoFrameRate?: string;
  totalBytes?: number;
  audioTotalBytes?: number;
  videoTotalBytes?: number;
  downloadedBytes?: number;
  downloadProgress?: number;
  mergeProgress?: number;
  convertProgress?: number;
  fileName?: string;
  tempDir?: string;
  audioTempPath?: string;
  videoTempPath?: string;
  saveDir?: string;
  savePath?: string;
  chunks?: MediaDownloadChunk[];
  error?: string;
}

interface MediaDownloadTask {
  id: string;
  outputFileType: MediaDownloadOutputFileType;
  title: string;
  bvid?: string;
  cid?: string | number;
  sid?: string | number;
  cover?: string;
  status: MediaDownloadStatus;
  audioCodecs?: string;
  audioBandwidth?: number;
  videoResolution?: string;
  videoFrameRate?: string;
  savePath?: string;
  totalBytes?: number;
  downloadProgress?: number;
  mergeProgress?: number;
  convertProgress?: number;
  createdTime?: number;
  error?: string;
}

/* --------------------------------- helpers -------------------------------- */

const ChunkSize = 10 * 1024 * 1024;
const TempRootDir = path.join(os.tmpdir(), "biu-temp-downloader");
const audioQualitySort = [30257, 30216, 30259, 30260, 30232, 30280, 30250, 30251];

function sortAudio(audio: any[]): any[] {
  return [...audio].sort((a, b) => {
    if (a.bandwidth !== b.bandwidth) return b.bandwidth - a.bandwidth;
    const indexA = audioQualitySort.indexOf(a.id);
    const indexB = audioQualitySort.indexOf(b.id);
    if (indexA === -1) return 1;
    if (indexB === -1) return -1;
    return indexB - indexA;
  });
}

function getStreamAudioBandwidth(type: number): number {
  const map: Record<number, number> = { 0: 128000, 1: 192000, 2: 320000 };
  return map[type] ?? 0;
}

const ensureDir = async (dir: string) => fs.promises.mkdir(dir, { recursive: true });
const removeDirOrFile = async (p: string) => fs.promises.rm(p, { recursive: true, force: true });

function isUrlValid(url?: string): url is string {
  if (!url) return false;
  const deadline = new URLSearchParams(url).get("deadline");
  if (!deadline) return false;
  return Number(deadline) > Math.floor(Date.now() / 1000);
}

const entities: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  quot: '"',
  nbsp: " ",
};

function sanitizeFilename(input?: string, replacement = "_"): string {
  if (!input) return "";
  const decoded = input.replace(/&([a-z0-9]+|#[0-9]{1,6}|#x[0-9a-f]{1,6});/gi, (match, entity) => {
    return entities[entity.toLowerCase()] ?? match;
  });
  const noHtml = decoded.replace(/<[^>]+>/g, "");
  // eslint-disable-next-line no-control-regex
  return noHtml
    .replace(/[\\/:*?"<>|\x00-\x1f\x80-\x9f]/g, replacement)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.$/, "")
    .slice(0, 255);
}

/* ---------------------------- bilibili api helpers ------------------------- */

async function biliHeaders(): Promise<Record<string, string>> {
  const cookie = await getCookieString();
  return {
    "User-Agent": UserAgent,
    Cookie: cookie,
    Referer: "https://www.bilibili.com/",
    Origin: "https://www.bilibili.com",
  };
}

async function getAudioWebStreamUrl(songid: string | number): Promise<any> {
  const mid = userStore.get("mid") || "";
  const vipStatus = userStore.get("vipStatus") || 2;
  return requestJson("https://api.bilibili.com/audio/music-service-c/url", {
    searchParams: { mid, songid, quality: vipStatus ? 3 : 2, privilege: 2, platform: "web" },
    headers: await biliHeaders(),
    timeoutMs: 15_000,
    retries: 2,
  });
}

async function getDashurl(params: Record<string, any>): Promise<any> {
  const wbiParams = await encodeParamsWbi(params);
  return requestJson("https://api.bilibili.com/x/player/wbi/playurl", {
    searchParams: wbiParams,
    headers: await biliHeaders(),
    timeoutMs: 15_000,
    retries: 2,
  });
}

async function getWebInterfaceView(bvid: string): Promise<any> {
  return requestJson("https://api.bilibili.com/x/web-interface/view", {
    searchParams: { bvid },
    headers: await biliHeaders(),
    timeoutMs: 15_000,
    retries: 2,
  });
}

async function getVideoPages(bvid: string) {
  const res = await getWebInterfaceView(bvid);
  return (
    res?.data?.pages?.map((page: any) => ({
      bvid,
      cid: page.cid,
      title: page.part,
      cover: page.first_frame,
    })) ?? []
  );
}

/* --------------------------------- ffmpeg ---------------------------------- */

/**
 * FFmpeg 解析策略 v2（v1.0.7）：
 * 1. BIU_FFMPEG_PATH 环境变量
 * 2. 设置页 appSettings.ffmpegPath（保存时已实测验证）
 * 3. 系统 PATH + 常见二进制目录（/usr/local/bin、/usr/bin、/bin、/opt/bin）
 * 4. 随包内置 ffmpeg-${arch}（amd64/arm64，按 TRIM_SYS_ARCH / process.arch）
 * 5. 旧文件名 ffmpeg-linux / electron 目录（兼容老包）
 *
 * 内置二进制来自 wood3n/biu-ffmpeg-build 的 ffmpeg-minimal 构建
 * （--disable-everything，仅 file 协议 + remux 所需 demuxer/muxer），
 * 仅用于下载完成后容器封装（-c copy），不承担网络下载与转码。
 */

interface ResolvedFfmpeg {
  path: string;
  source: string;
}

let resolvedFfmpeg: ResolvedFfmpeg | null = null;

/** 与 package/cmd/main 的 match_arch 对齐：x86/x86_64/amd64 -> amd64，aarch64/arm64 -> arm64 */
function sysArch(): "amd64" | "arm64" {
  const raw = `${process.env.TRIM_SYS_ARCH ?? ""} ${process.arch}`.toLowerCase();
  if (raw.includes("aarch64") || raw.includes("arm64")) return "arm64";
  return "amd64";
}

function findInPath(name: string): string | null {
  // 服务进程 PATH 可能很精简，额外探测常见二进制目录
  const extraDirs = ["/usr/local/bin", "/usr/bin", "/bin", "/opt/bin"];
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean), ...extraDirs];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const candidate = path.join(dir, name);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** 设置页/环境变量变更后调用，使已缓存的 ffmpeg 解析结果失效 */
export function invalidateFfmpegResolution(): void {
  resolvedFfmpeg = null;
}

export function resolveFfmpeg(): ResolvedFfmpeg {
  if (resolvedFfmpeg) return resolvedFfmpeg;
  const cfg = getConfig();
  const configured = (appSettingsStore.get("appSettings.ffmpegPath") as string | undefined)?.trim();
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const arch = sysArch();
  const candidates: ResolvedFfmpeg[] = [
    { path: cfg.ffmpegPath ?? "", source: "BIU_FFMPEG_PATH 环境变量" },
    { path: configured ?? "", source: "设置页 FFmpeg 路径" },
    { path: findInPath("ffmpeg") ?? "", source: "系统 PATH" },
    { path: path.join(moduleDir, `ffmpeg-${arch}`), source: `应用内置 (${arch})` },
    { path: path.join(moduleDir, "ffmpeg-linux"), source: "应用内置 (legacy)" },
    { path: path.join(moduleDir, "..", "electron", "ffmpeg", "ffmpeg-linux"), source: "应用内置 (electron legacy)" },
  ].filter((c) => c.path && fs.existsSync(c.path));

  for (const candidate of candidates) {
    if (candidate.source.startsWith("应用内置") && process.platform !== "win32") {
      try {
        fs.chmodSync(candidate.path, 0o755);
      } catch (err) {
        console.error(`[download] chmod ffmpeg 失败: ${candidate.path}`, err);
      }
    }
    resolvedFfmpeg = candidate;
    return candidate;
  }
  throw new Error(
    "未找到 ffmpeg：可按顺序尝试 ① 设置页填写 FFmpeg 绝对路径并保存（会实测验证）；" +
      "② 在系统 PATH 安装 ffmpeg；③ 重新安装应用以恢复内置 ffmpeg（当前架构 " +
      `${arch}，内置仅含 amd64）`,
  );
}

export interface FfmpegProbeResult {
  ok: boolean;
  /** 实际使用的二进制路径 */
  path?: string;
  /** 解析来源（环境变量/设置页/系统 PATH/内置） */
  source?: string;
  /** ffmpeg 版本（ffmpeg version 后第一个词） */
  version?: string;
  error?: string;
}

/** 实测验证 ffmpeg 可执行（spawn `ffmpeg -version`，8s 超时）。ffmpeg 的 banner 输出在 stderr。 */
export async function probeFfmpeg(binaryPath?: string): Promise<FfmpegProbeResult> {
  let target: ResolvedFfmpeg;
  try {
    target = binaryPath
      ? { path: binaryPath, source: "指定路径" }
      : resolveFfmpeg();
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  return new Promise<FfmpegProbeResult>((resolve) => {
    const child = spawn(target.path, ["-version"], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let settled = false;
    const finish = (result: FfmpegProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ ok: false, path: target.path, error: "ffmpeg -version 超时（8s）" });
    }, 8_000);
    timer.unref?.();
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (err) => {
      finish({ ok: false, path: target.path, error: `无法执行: ${err.message}` });
    });
    child.on("close", (code) => {
      const version = output.match(/ffmpeg version (\S+)/)?.[1];
      if (code === 0 && version) {
        finish({ ok: true, path: target.path, source: target.source, version });
      } else {
        finish({
          ok: false,
          path: target.path,
          error: `退出码 ${code ?? "异常"}${version ? `（版本 ${version} 可执行但异常退出）` : ""}`,
        });
      }
    });
  });
}

/**
 * 从 ffmpeg stderr 提取真实错误行：过滤 banner（version / built with /
 * configuration: / 库版本行）。v1.0.6 及之前 banner 淹没真实错误、
 * 前端只显示第一行，导致退出码 8 时看不到 "Error opening output file"。
 */
function extractFfmpegError(stderr: string, maxLines = 5): string {
  const noise = /^(ffmpeg version\b|built with\b|configuration:|\s*lib\w+\s+\d|\s+avutil\s|\s*$)/i;
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const real = lines.filter((l) => !noise.test(l));
  return (real.length > 0 ? real : lines).slice(-maxLines).join(" | ");
}

/** 输出目录可写性写探针：mkdir -p 成功 ≠ 可写（已存在目录可能属主不是应用账号）。 */
function assertDirWritable(dir: string): void {
  const probe = path.join(dir, `.biu-write-test-${process.pid}`);
  try {
    fs.writeFileSync(probe, "");
    fs.unlinkSync(probe);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "";
    throw new Error(
      `下载目录不可写${code ? ` (${code})` : ""}: ${dir} — 请在「应用设置 → 可访问文件」中` +
        `把该目录以读写权限授权给本应用，或在应用设置页改用应用共享目录`,
    );
  }
}

function getAvailableOutputPath(outputPath: string): string {
  if (!fs.existsSync(outputPath)) return outputPath;
  const parsed = path.parse(outputPath);
  const name = parsed.ext ? parsed.name : parsed.base;
  for (let i = 1; i < 10000; i += 1) {
    const next = path.join(parsed.dir, `${name} (${i})${parsed.ext}`);
    if (!fs.existsSync(next)) return next;
  }
  throw new Error("无法找到可用的输出文件名");
}

async function convert({
  outputFileType,
  audioTempPath,
  videoTempPath,
  outputPath,
  onProgress,
  signal,
}: {
  outputFileType: MediaDownloadOutputFileType;
  audioTempPath?: string;
  videoTempPath?: string;
  outputPath: string;
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const binary = resolveFfmpeg().path;
  const finalOutputPath = getAvailableOutputPath(outputPath);
  assertDirWritable(path.dirname(finalOutputPath));
  if (signal?.aborted) throw new Error("Aborted");
  if (outputFileType === "video" && !videoTempPath) throw new Error("视频转换缺少视频临时文件");
  if (outputFileType === "audio" && !audioTempPath) throw new Error("音频转换缺少音频临时文件");

  // 直接 spawn ffmpeg（等价 fluent-ffmpeg 的 remux 参数），避免其 CJS 动态 require
  const args: string[] = [];
  if (outputFileType === "video") {
    args.push("-i", videoTempPath!);
    if (audioTempPath) args.push("-i", audioTempPath);
    args.push(...(audioTempPath ? ["-c:v", "copy", "-c:a", "copy", "-shortest"] : ["-c:v", "copy"]));
  } else {
    args.push("-i", audioTempPath!);
    args.push("-c:a", "copy");
  }
  args.push("-nostats", "-progress", "pipe:1", "-y", finalOutputPath);

  return new Promise<string>((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let durationSec = 0;
    let elapsedSec = 0;
    let settled = false;

    const abort = () => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error("Aborted"));
    };
    signal?.addEventListener("abort", abort, { once: true });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-20_000);
      // ffmpeg 启动时输出 "Duration: HH:MM:SS.xx"
      const match = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (match) {
        durationSec = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
      }
    });

    child.stdout.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (line.startsWith("out_time_ms=")) elapsedSec = Number(line.slice(12)) / 1_000_000;
        else if (line.startsWith("out_time_us=")) elapsedSec = Number(line.slice(12)) / 1_000_000;
        else if (line.startsWith("out_time=")) {
          const parts = line.slice(9).split(":").map(Number);
          if (parts.length === 3) elapsedSec = parts[0] * 3600 + parts[1] * 60 + parts[2];
        }
      }
      if (onProgress && durationSec > 0 && elapsedSec > 0) {
        onProgress(Math.min(100, Math.round((elapsedSec / durationSec) * 100)));
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(new Error(`无法执行 ffmpeg (${binary}): ${err.message}`));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      if (code === 0) resolve(finalOutputPath);
      else {
        // 完整 stderr 进服务日志（app.log），任务错误只带真实错误行（过滤 banner）
        console.error(`[download] ffmpeg 失败 binary=${binary} code=${code}\n${stderr}`);
        reject(new Error(`ffmpeg 退出码 ${code}: ${extractFfmpegError(stderr)}`));
      }
    });
  });
}

/* ------------------------------- DownloadCore ------------------------------ */

class DownloadCore extends EventEmitter {
  public id: string;
  public title: string;
  public cover?: string;
  public createdTime?: number;
  public bvid?: string;
  public cid?: string | number;
  public sid?: string | number;
  public outputFileType: MediaDownloadOutputFileType = "audio";
  public audioUrl?: string;
  public audioCodecs?: string;
  public audioBandwidth?: number;
  public audioTotalBytes = 0;
  public videoUrl?: string;
  public videoResolution?: string;
  public videoFrameRate?: string;
  public videoTotalBytes = 0;
  public totalBytes = 0;
  public downloadedBytes = 0;
  private mergedBytes = 0;
  public downloadProgress = 0;
  public mergeProgress = 0;
  public convertProgress = 0;
  public status: MediaDownloadStatus = "waiting";
  public fileName?: string;
  public saveDir: string;
  public tempDir = TempRootDir;
  public savePath?: string;
  public audioTempPath?: string;
  public videoTempPath?: string;
  public chunks: MediaDownloadChunk[] = [];
  public error?: string;
  public abortSignal?: AbortSignal;
  public chunkQueue?: PQueue;

  constructor(task: FullMediaDownloadTask) {
    super();
    this.id = task.id;
    this.saveDir = (appSettingsStore.get("appSettings.downloadPath") as string) || getConfig().downloadDir;
    Object.assign(this, task);
    if (!this.title?.trim()) this.title = `biu下载-${this.id}`;
  }

  public async start(): Promise<void> {
    try {
      this.status = "downloading";
      this.emitUpdate();
      if (
        (this.outputFileType === "audio" && !isUrlValid(this.audioUrl)) ||
        (this.outputFileType === "video" &&
          (!isUrlValid(this.videoUrl) || (Boolean(this.audioCodecs) && !isUrlValid(this.audioUrl))))
      ) {
        await this.setDownloadUrl();
      }
      await this.setDownloadBytes();

      this.chunks = [];
      if (this.audioTotalBytes > 0) {
        this.splitChunks({ type: "audio", totalSize: this.audioTotalBytes, chunkSize: ChunkSize });
      }
      if (this.outputFileType === "video") {
        this.splitChunks({ type: "video", totalSize: this.videoTotalBytes, chunkSize: ChunkSize });
      }

      this.tempDir = path.join(TempRootDir, this.id);
      if (this.audioTotalBytes > 0) this.audioTempPath = path.join(this.tempDir, "audio.m4s");
      if (this.outputFileType === "video") this.videoTempPath = path.join(this.tempDir, "video.m4s");
      await ensureDir(this.tempDir);

      await this.downloadChunks();
      // @ts-expect-error pause() 会在下载过程中把 status 改为 downloadPaused
      if (this.status === "downloadPaused" || this.abortSignal?.aborted) return;

      await this.mergeChunks();
      // @ts-expect-error pause() 会在合并过程中把 status 改为 mergePaused
      if (this.status === "mergePaused" || this.abortSignal?.aborted) return;

      await this.convertTempFileByFFmpeg();
      this.status = "completed";
      this.emitUpdate();
    } catch (error) {
      if (
        this.status === "downloadPaused" ||
        this.status === "mergePaused" ||
        this.status === "convertPaused" ||
        this.abortSignal?.aborted
      ) {
        return;
      }
      this.logError("download error", error);
      this.status = "failed";
      this.error = error instanceof Error ? error.message : String(error);
      this.emitUpdate();
    }
  }

  public pause(): void {
    switch (this.status) {
      case "downloading":
        this.status = "downloadPaused";
        this.chunkQueue?.clear();
        break;
      case "merging":
        this.status = "mergePaused";
        break;
      case "converting":
        this.status = "convertPaused";
        break;
    }
    this.emitUpdate();
  }

  public async resume(): Promise<void> {
    try {
      switch (this.status) {
        case "downloadPaused":
          await this.start();
          break;
        case "mergePaused":
          await this.mergeChunks();
          if (this.status === "mergePaused" || this.abortSignal?.aborted) return;
          await this.convertTempFileByFFmpeg();
          if (this.status === "convertPaused" || this.abortSignal?.aborted) return;
          this.status = "completed";
          this.emitUpdate();
          break;
        case "convertPaused":
          await this.convertTempFileByFFmpeg();
          if (this.status === "convertPaused" || this.abortSignal?.aborted) return;
          this.status = "completed";
          this.emitUpdate();
          break;
      }
    } catch (error) {
      this.logError("resume error", error);
      this.status = "failed";
      this.error = error instanceof Error ? error.message : String(error);
      this.emitUpdate();
    }
  }

  public async cancel(): Promise<void> {
    this.removeAllListeners();
    this.chunkQueue?.clear();
    this.chunks = [];
    await this.deleteChunkFiles();
    await this.deleteTempFiles();
  }

  private async setDownloadUrl(): Promise<void> {
    if (this.sid) {
      const res = await getAudioWebStreamUrl(this.sid);
      if (res?.data?.cdns?.[0]) {
        const isFlac = res?.data?.type === 3;
        this.audioUrl = res.data.cdns[0];
        this.audioCodecs = isFlac ? "flac" : "aac";
        this.audioBandwidth = getStreamAudioBandwidth(res?.data?.type);
      }
    } else if (this.bvid && this.cid) {
      const dashData = await getDashurl({ bvid: this.bvid, cid: this.cid, fnval: 4048 });
      const audioList = sortAudio(dashData?.data?.dash?.audio ?? []);
      const bestVideoInfo = dashData?.data?.dash?.video?.[0];
      const videoUrl = bestVideoInfo?.baseUrl || bestVideoInfo?.backupUrl?.[0];
      const flacAudio = dashData?.data?.dash?.flac?.audio;
      const dolbyAudio = dashData?.data?.dash?.dolby?.audio?.[0];
      this.audioUrl =
        flacAudio?.baseUrl ||
        flacAudio?.backupUrl?.[0] ||
        dolbyAudio?.baseUrl ||
        dolbyAudio?.backupUrl?.[0] ||
        audioList[0]?.baseUrl ||
        audioList[0]?.backupUrl?.[0];
      this.audioCodecs = flacAudio?.codecs || dolbyAudio?.codecs || audioList[0]?.codecs;
      this.audioBandwidth = flacAudio?.bandwidth || dolbyAudio?.bandwidth || audioList[0]?.bandwidth;
      if (this.outputFileType === "video") {
        this.videoUrl = videoUrl;
        this.videoResolution = `${bestVideoInfo?.width}*${bestVideoInfo?.height}`;
        const frameRate = bestVideoInfo?.frameRate || bestVideoInfo?.frame_rate;
        this.videoFrameRate = frameRate ? String(Math.floor(Number(frameRate))) : "";
      }
    }
    if (this.outputFileType === "audio" && !this.audioUrl) throw new Error("无法获取音频地址");
    if (this.outputFileType === "video" && !this.videoUrl) throw new Error("无法获取视频地址");
  }

  private async setDownloadBytes(): Promise<void> {
    this.totalBytes = 0;
    if (this.audioUrl) {
      const probe = await this.probeMediaSize(this.audioUrl);
      if (!probe.size) throw new Error("无法获取音频文件大小");
      if (probe.size < 1024) {
        throw new Error(
          `音频流异常：CDN 报告大小仅 ${probe.size} 字节（探测方式=${probe.via} ` +
            `Content-Type=${probe.contentType ?? "?"}），内容极可能无效。请重试；持续失败请反馈 app.log`,
        );
      }
      this.audioTotalBytes = probe.size;
      this.totalBytes += probe.size;
    }
    if (this.outputFileType === "video") {
      const probe = await this.probeMediaSize(this.videoUrl!);
      if (!probe.size) throw new Error("无法获取视频文件大小");
      if (probe.size < 1024) {
        throw new Error(`视频流异常：CDN 报告大小仅 ${probe.size} 字节（探测方式=${probe.via}）`);
      }
      this.videoTotalBytes = probe.size;
      this.totalBytes += probe.size;
    }
  }

  /**
   * 探测媒体真实总大小（v1.0.8）。
   * 真机实锤（BV153uM6gEhu）：P2P CDN 节点（mcdn.bilivideo.cn:8082）对 HEAD 返回
   * HTTP 404 + content-length:18（text 错误页），旧逻辑不查状态码直接采信 →
   * 只下载 18 字节 → ffmpeg 报 `moov atom not found`。
   * 顺序：① GET Range bytes=0-0 的 Content-Range（权威）② GET 全量 content-length
   * ③ HEAD（仅 HTTP 200 时采信）。
   */
  private async probeMediaSize(url: string): Promise<{ size: number; contentType?: string; via: string }> {
    const base = { headers: this.getHeaders(), timeoutMs: 10_000, retries: 2, signal: this.abortSignal };
    const pick = (v: string | string[] | undefined): string | undefined =>
      (Array.isArray(v) ? v[0] : v) as string | undefined;
    const parsePositive = (raw?: string): number => {
      const n = Number(raw ?? 0);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };

    // 1) 权威：GET Range bytes=0-0 → Content-Range "bytes 0-0/<total>"
    try {
      const { stream, statusCode, headers } = await requestStream(url, {
        ...base,
        headers: { ...base.headers, Range: "bytes=0-0" },
      });
      stream.destroy();
      const contentType = pick(headers["content-type"]);
      if (statusCode === 206) {
        const total = parsePositive(pick(headers["content-range"])?.split("/")[1]);
        if (total > 0) return { size: total, contentType, via: "content-range" };
      }
      const cl = parsePositive(pick(headers["content-length"]));
      if (statusCode === 200 && cl > 0) return { size: cl, contentType, via: "content-length" };
    } catch {
      /* 兜底继续 */
    }
    // 2) GET 全量响应头（只取 content-length 后立即销毁流）
    try {
      const { stream, statusCode, headers } = await requestStream(url, { ...base, method: "GET" });
      stream.destroy();
      const cl = parsePositive(pick(headers["content-length"]));
      if (statusCode === 200 && cl > 0) return { size: cl, via: "GET-full" };
    } catch {
      /* 兜底继续 */
    }
    // 3) HEAD 兜底：仅 HTTP 200 采信（真机案例 HEAD 会 404 + 假 content-length）
    try {
      const response = await requestText(url, { ...base, method: "HEAD" });
      const cl = parsePositive(pick(response.headers["content-length"]));
      if (response.statusCode === 200 && cl > 0) return { size: cl, via: "HEAD" };
    } catch {
      /* 全部失败 */
    }
    return { size: 0, via: "none" };
  }

  private async convertTempFileByFFmpeg(): Promise<void> {
    if (this.outputFileType === "video" && (!this.videoTempPath || !fs.existsSync(this.videoTempPath))) {
      throw new Error("无法获取视频临时文件");
    }
    this.status = "converting";
    this.emitUpdate();
    const sanitized = sanitizeFilename(this.title);
    this.fileName = `${sanitized}${this.getAudioExt()}`;
    if (this.outputFileType === "video") this.fileName = `${sanitized}${this.getVideoExt()}`;
    await ensureDir(this.saveDir);
    this.savePath = path.join(this.saveDir, this.fileName);
    const finalPath = await convert({
      outputFileType: this.outputFileType,
      audioTempPath: this.audioTempPath,
      videoTempPath: this.videoTempPath,
      outputPath: this.savePath,
      onProgress: (percent) => {
        this.convertProgress = percent;
        this.emitUpdate();
      },
      signal: this.abortSignal,
    });
    this.savePath = finalPath;
    this.fileName = path.basename(finalPath);
    this.emitUpdate();
    await this.deleteTempFiles();
  }

  private async deleteChunkFiles(): Promise<void> {
    await Promise.all(this.chunks.map((chunk) => removeDirOrFile(path.join(this.tempDir, chunk.name))));
  }

  private async deleteTempFiles(): Promise<void> {
    await removeDirOrFile(this.tempDir);
  }

  private getHeaders(): Record<string, string> {
    return { Origin: "https://www.bilibili.com", Referer: "https://www.bilibili.com", "User-Agent": UserAgent };
  }

  private getAudioExt(): string {
    if (this.audioCodecs?.toLowerCase().includes("flac")) return ".flac";
    if (this.audioCodecs?.toLowerCase().includes("mp3")) return ".mp3";
    return ".m4a";
  }

  private getVideoExt(): string {
    return this.audioCodecs?.toLowerCase().includes("flac") ? ".mkv" : ".mp4";
  }

  private splitChunks({ type, totalSize, chunkSize }: { type: MediaDownloadOutputFileType; totalSize: number; chunkSize: number }): void {
    const count = Math.ceil(totalSize / chunkSize);
    for (let i = 0; i < count; i += 1) {
      const start = i * chunkSize;
      const end = Math.min((i + 1) * chunkSize - 1, totalSize - 1);
      this.chunks.push({ type, name: `${type}.part${i + 1}`, start, end, done: false });
    }
  }

  private async processDownload({
    type,
    destPath,
    range,
    offset = 0,
  }: {
    type: MediaDownloadOutputFileType;
    destPath: string;
    range?: { start: number; end: number };
    offset?: number;
  }): Promise<{ statusCode: number; contentType?: string }> {
    const url = type === "audio" ? this.audioUrl : this.videoUrl;
    if (!url) throw new Error(`${type} url 缺失`);
    const headers: Record<string, string> = { ...this.getHeaders() };
    if (range) headers.Range = `bytes=${range.start + offset}-${range.end}`;

    const { stream, statusCode, headers: respHeaders } = await requestStream(url, {
      method: "GET",
      headers,
      signal: this.abortSignal,
      retries: 3,
    });
    stream.on("data", (bf: Buffer) => {
      this.downloadedBytes += bf.length;
      this.downloadProgress = this.totalBytes ? Math.round((this.downloadedBytes / this.totalBytes) * 100) : 0;
      this.emitUpdate();
    });
    await pipeline(stream, fs.createWriteStream(destPath, { flags: offset > 0 ? "a" : "w" }), {
      signal: this.abortSignal,
    });
    const contentType = Array.isArray(respHeaders["content-type"])
      ? respHeaders["content-type"][0]
      : respHeaders["content-type"];
    return { statusCode, contentType };
  }

  private async downloadChunks(): Promise<void> {
    this.chunkQueue = new PQueue({ concurrency: 5 });
    this.downloadedBytes = 0;

    for (const chunk of this.chunks) {
      const chunkPath = path.join(this.tempDir, chunk.name);
      let currentSize = 0;
      if (fs.existsSync(chunkPath)) currentSize = fs.statSync(chunkPath).size;
      const expectedSize = chunk.end - chunk.start + 1;

      if (currentSize > expectedSize) {
        await removeDirOrFile(chunkPath);
        currentSize = 0;
      } else if (currentSize === expectedSize) {
        this.downloadedBytes += currentSize;
        chunk.done = true;
        this.emitUpdate();
        continue;
      }
      this.downloadedBytes += currentSize;
      this.chunkQueue.add(() =>
        this.downloadChunk({
          type: chunk.type,
          name: chunk.name,
          start: chunk.start,
          end: chunk.end,
          destPath: chunkPath,
          offset: currentSize,
        }),
      );
    }

    await new Promise<void>((resolve, reject) => {
      const errorHandler = (error: Error) => {
        this.chunkQueue?.clear();
        this.chunkQueue?.off("error", errorHandler);
        reject(error);
      };
      this.chunkQueue?.on("error", errorHandler);
      this.chunkQueue?.onIdle().then(() => {
        this.chunkQueue?.off("error", errorHandler);
        resolve();
      });
    });
  }

  private async downloadChunk({
    type,
    name,
    start,
    end,
    destPath,
    offset = 0,
  }: {
    type: MediaDownloadOutputFileType;
    name: string;
    start: number;
    end: number;
    destPath: string;
    offset?: number;
  }): Promise<void> {
    const res = await this.processDownload({ type, destPath, range: { start, end }, offset });
    const expected = end - start + 1;
    const actual = fs.existsSync(destPath) ? fs.statSync(destPath).size : 0;
    if (actual !== expected) {
      await removeDirOrFile(destPath);
      throw new Error(
        `分块 ${name} 大小异常：预期 ${expected} 字节，实际 ${actual} 字节（HTTP ${res.statusCode} ` +
          `${res.contentType ?? ""}）。CDN 可能不支持 Range 或返回了错误内容，请重试`,
      );
    }
    const idx = this.chunks.findIndex((c) => c.name === name);
    if (idx > -1) this.chunks[idx].done = true;
  }

  private async mergeChunks(): Promise<void> {
    this.status = "merging";
    this.mergedBytes = 0;
    if (this.audioTempPath && fs.existsSync(this.audioTempPath)) this.mergedBytes += fs.statSync(this.audioTempPath).size;
    if (this.videoTempPath && fs.existsSync(this.videoTempPath)) this.mergedBytes += fs.statSync(this.videoTempPath).size;
    this.mergeProgress = this.totalBytes ? Math.round((this.mergedBytes / this.totalBytes) * 100) : 0;
    this.emitUpdate();
    await this.mergeChunkByFileType("audio", this.audioTempPath!);
    await this.mergeChunkByFileType("video", this.videoTempPath!);
    // v1.0.8：ffmpeg 之前先校验合并结果（v1.0.7 真机：HEAD 假大小导致 18B 伪 m4s，
    // ffmpeg 报 moov atom not found 却看不出根因）
    if (this.audioTempPath && this.audioTotalBytes > 0) {
      await this.validateMergedMedia(this.audioTempPath, this.audioTotalBytes, "音频");
    }
    if (this.outputFileType === "video" && this.videoTempPath && this.videoTotalBytes > 0) {
      await this.validateMergedMedia(this.videoTempPath, this.videoTotalBytes, "视频");
    }
    await this.deleteChunkFiles();
    this.chunks = [];
  }

  /** 校验合并后的临时媒体：大小一致 + 文件头魔数（m4s/mp4=ftyp、flac=fLaC、mp3 跳过）。 */
  private async validateMergedMedia(filePath: string, expectedSize: number, kind: string): Promise<void> {
    const st = fs.existsSync(filePath) ? fs.statSync(filePath) : null;
    if (!st || st.size === 0) {
      throw new Error(`${kind}合并文件为空: ${filePath}（下载内容无效，请重试）`);
    }
    if (Math.abs(st.size - expectedSize) > 1024) {
      throw new Error(
        `${kind}合并大小异常: 实际 ${st.size} 字节 / 预期 ${expectedSize} 字节（CDN 内容可能被替换为错误响应）`,
      );
    }
    const head = Buffer.alloc(12);
    const fd = fs.openSync(filePath, "r");
    try {
      fs.readSync(fd, head, 0, 12, 0);
    } finally {
      fs.closeSync(fd);
    }
    const codecs = (this.audioCodecs ?? "").toLowerCase();
    const hexDump = head.toString("hex");
    if (kind === "音频" && codecs.includes("flac")) {
      if (head.subarray(0, 4).toString("latin1") !== "fLaC") {
        throw new Error(`音频数据不是有效的 FLAC（文件头 ${hexDump}），可能收到 CDN 错误响应，请重试`);
      }
    } else if (kind === "音频" && codecs.includes("mp3")) {
      /* mp3 头不固定（ID3/帧同步），跳过魔数校验 */
    } else {
      // m4s / mp4 / m4a：第 5-8 字节为 "ftyp"
      if (head.length >= 8 && head.subarray(4, 8).toString("latin1") !== "ftyp") {
        throw new Error(
          `${kind}数据不是有效的 m4s/mp4（文件头 ${hexDump}），可能收到 CDN 错误响应，请重试；` +
            `持续失败请反馈 app.log`,
        );
      }
    }
  }

  private async mergeChunkByFileType(type: MediaDownloadOutputFileType, destPath: string): Promise<void> {
    const chunks = this.chunks.filter((chunk) => chunk.type === type);
    if (chunks.length === 0 || !destPath) return;
    let startIndex = 0;

    if (fs.existsSync(destPath)) {
      const mergedSize = fs.statSync(destPath).size;
      let accumulated = 0;
      for (let i = 0; i < chunks.length; i += 1) {
        const chunkSize = chunks[i].end - chunks[i].start + 1;
        if (mergedSize >= accumulated + chunkSize) {
          accumulated += chunkSize;
          startIndex = i + 1;
        } else {
          try {
            const fd = fs.openSync(destPath, "r+");
            fs.ftruncateSync(fd, accumulated);
            fs.closeSync(fd);
          } catch {
            await removeDirOrFile(destPath);
            startIndex = 0;
          }
          break;
        }
      }
    }
    if (startIndex >= chunks.length || this.abortSignal?.aborted) return;

    for (let i = startIndex; i < chunks.length; i += 1) {
      if (this.abortSignal?.aborted) return;
      const chunkPath = path.join(this.tempDir, chunks[i].name);
      const readStream = fs.createReadStream(chunkPath);
      readStream.on("data", (dataChunk: Buffer) => {
        this.mergedBytes += dataChunk.length;
        this.mergeProgress = this.totalBytes ? Math.round((this.mergedBytes / this.totalBytes) * 100) : 0;
        this.emitUpdate();
      });
      await pipeline(readStream, fs.createWriteStream(destPath, { flags: "a" }), { signal: this.abortSignal });
    }
  }

  private logError(title: string, error: unknown): void {
    console.error(`[download] ${title} id=${this.id} title=${this.title}`, error, {
      status: this.status,
      bvid: this.bvid,
      sid: this.sid,
      totalBytes: this.totalBytes,
      downloadedBytes: this.downloadedBytes,
      tempDir: this.tempDir,
      savePath: this.savePath,
    });
  }

  private emitUpdate(): void {
    this.emit("update", {
      id: this.id,
      status: this.status,
      audioCodecs: this.audioCodecs,
      audioBandwidth: this.audioBandwidth,
      videoResolution: this.videoResolution,
      videoFrameRate: this.videoFrameRate,
      totalBytes: this.totalBytes,
      downloadedBytes: this.downloadedBytes,
      downloadProgress: this.downloadProgress,
      mergeProgress: this.mergeProgress,
      convertProgress: this.convertProgress,
      savePath: this.savePath,
      error: this.error,
    });
  }
}

/* ------------------------------- DownloadQueue ----------------------------- */

class DownloadQueue {
  private queue = new PQueue({ concurrency: 3 });
  private taskMap = new Map<string, DownloadCore>();
  private controllerMap = new Map<string, AbortController>();
  private pendingUpdates = new Map<string, MediaDownloadTask>();
  private flushUpdates: () => void;

  constructor() {
    this.flushUpdates = throttle(() => {
      if (this.pendingUpdates.size > 0) {
        this.broadcast({ type: "update", data: Array.from(this.pendingUpdates.values()) });
        this.pendingUpdates.clear();
      }
    }, 500);
    this.restoreQueue();
  }

  private broadcast({ type, data }: { type: "full" | "update"; data?: any[] }): void {
    const payload = type === "full" ? this.getTaskList() : data ?? [];
    broadcastDownload({ syncType: type, data: payload });
    this.persistState();
  }

  /** 与 electron 版不同：持久化不 abort 控制器，避免中断正在进行的下载 */
  private persistState(): void {
    try {
      const tasksObject: Record<string, FullMediaDownloadTask> = {};
      this.taskMap.forEach((core, id) => {
        tasksObject[`downloads.${id}`] = this.serialize(core);
      });
      mediaDownloadsStore.store = tasksObject;
    } catch (err) {
      console.error("[download] 持久化任务失败:", err);
    }
  }

  private serialize(core: DownloadCore): FullMediaDownloadTask {
    const pauseStatus = (status: MediaDownloadStatus): MediaDownloadStatus => {
      if (status === "downloading" || status === "waiting") return "downloadPaused";
      if (status === "merging") return "mergePaused";
      if (status === "converting") return "convertPaused";
      return status;
    };
    return {
      id: core.id,
      outputFileType: core.outputFileType,
      title: core.title,
      cover: core.cover,
      createdTime: core.createdTime,
      bvid: core.bvid,
      cid: core.cid,
      sid: core.sid,
      audioUrl: core.audioUrl,
      audioCodecs: core.audioCodecs,
      audioBandwidth: core.audioBandwidth,
      videoUrl: core.videoUrl,
      videoResolution: core.videoResolution,
      videoFrameRate: core.videoFrameRate,
      totalBytes: core.totalBytes,
      audioTotalBytes: core.audioTotalBytes,
      videoTotalBytes: core.videoTotalBytes,
      downloadedBytes: core.downloadedBytes,
      downloadProgress: core.downloadProgress,
      mergeProgress: core.mergeProgress,
      convertProgress: core.convertProgress,
      status: pauseStatus(core.status),
      fileName: core.fileName,
      tempDir: core.tempDir,
      saveDir: core.saveDir,
      savePath: core.savePath,
      audioTempPath: core.audioTempPath,
      videoTempPath: core.videoTempPath,
      chunks: core.chunks,
      error: core.error,
    };
  }

  private restoreQueue(): void {
    const downloads = mediaDownloadsStore.store;
    if (downloads && Object.keys(downloads).length > 0) {
      Object.values(downloads).forEach((task: any) => {
        try {
          const core = new DownloadCore(task);
          this.taskMap.set(task.id, core);
        } catch (err) {
          console.error(`[download] 恢复任务 ${task?.id} 失败:`, err);
        }
      });
      this.broadcast({ type: "full" });
    }
  }

  public addTask(mediaInfo: MediaDownloadInfo): string {
    const id = randomUUID();
    const controller = new AbortController();
    const taskData: FullMediaDownloadTask = {
      id,
      outputFileType: mediaInfo.outputFileType,
      title: mediaInfo.title,
      cover: mediaInfo.cover,
      bvid: mediaInfo.bvid,
      cid: mediaInfo.cid,
      sid: mediaInfo.sid,
      createdTime: Date.now(),
      status: "waiting",
    };
    const core = new DownloadCore(taskData);
    core.abortSignal = controller.signal;
    this.taskMap.set(id, core);
    this.controllerMap.set(id, controller);
    this.queueTask(core);
    this.broadcast({ type: "full" });
    return id;
  }

  public addTasks(mediaInfos: MediaDownloadInfo[]): string[] {
    return mediaInfos.map((info) => this.addTask(info));
  }

  private async ensureVideoPages(core: DownloadCore): Promise<void> {
    if (core.bvid && !core.cid) {
      const pages = await getVideoPages(core.bvid);
      if (pages.length > 0) {
        if (pages.length === 1) {
          core.cid = pages[0].cid;
        } else {
          pages.forEach((page) =>
            this.addTask({
              outputFileType: core.outputFileType,
              bvid: core.bvid,
              cid: page.cid,
              title: page.title,
              cover: page.cover,
            }),
          );
          await this.cancelTask(core.id);
        }
      } else {
        throw new Error("无法获取视频分集信息");
      }
    }
  }

  /** p-queue 的 signal 在暂停/取消/分集展开时会以 AbortError 拒绝 add() 返回的
   *  Promise；不接住就会成为 unhandled rejection，Node 22 默认直接终止整个服务。 */
  private enqueue(core: DownloadCore, task: () => Promise<void>): void {
    this.queue.add(task, { signal: core.abortSignal }).catch((err: unknown) => {
      if ((err as { name?: string })?.name === "AbortError") return;
      console.error(`[download] 队列任务异常 (${core.id}):`, err);
    });
  }

  private queueTask(core: DownloadCore): void {
    this.enqueue(core, async () => {
      await this.ensureVideoPages(core);
      // 多分集展开时 ensureVideoPages 会取消父任务；被移除后绝不能再 start。
      if (!this.taskMap.has(core.id)) return;
      core.removeAllListeners("update");
      core.on("update", (updateData) => {
        this.pendingUpdates.set(core.id, updateData);
        this.flushUpdates();
      });
      await core.start();
    });
  }

  public pauseTask(id: string): void {
    const controller = this.controllerMap.get(id);
    if (controller) {
      controller.abort();
      this.controllerMap.delete(id);
    }
    this.taskMap.get(id)?.pause();
  }

  public resumeTask(id: string): void {
    const core = this.taskMap.get(id);
    if (!core) return;
    const controller = new AbortController();
    core.abortSignal = controller.signal;
    this.controllerMap.set(id, controller);
    this.enqueue(core, async () => {
      await this.ensureVideoPages(core);
      if (!this.taskMap.has(core.id)) return;
      core.removeAllListeners("update");
      core.on("update", (updateData) => {
        this.pendingUpdates.set(core.id, updateData);
        this.flushUpdates();
      });
      await core.resume();
    });
  }

  public retryTask(id: string): void {
    const controller = this.controllerMap.get(id);
    if (controller) {
      controller.abort();
      this.controllerMap.delete(id);
    }
    const core = this.taskMap.get(id);
    if (!core) return;
    core.status = "waiting";
    core.error = undefined;
    core.downloadProgress = 0;
    core.mergeProgress = 0;
    core.convertProgress = 0;
    const next = new AbortController();
    core.abortSignal = next.signal;
    this.controllerMap.set(id, next);
    this.queueTask(core);
    this.broadcast({ type: "full" });
  }

  public getTaskList(): MediaDownloadTask[] {
    return Array.from(this.taskMap.values()).map((core) => ({
      id: core.id,
      outputFileType: core.outputFileType,
      title: core.title,
      bvid: core.bvid,
      cid: core.cid,
      sid: core.sid,
      cover: core.cover,
      audioCodecs: core.audioCodecs,
      audioBandwidth: core.audioBandwidth,
      videoResolution: core.videoResolution,
      videoFrameRate: core.videoFrameRate,
      savePath: core.savePath,
      status: core.status,
      totalBytes: core.totalBytes,
      downloadProgress: core.downloadProgress,
      mergeProgress: core.mergeProgress,
      convertProgress: core.convertProgress,
      createdTime: core.createdTime,
      error: core.error,
    }));
  }

  public async cancelTask(id: string): Promise<void> {
    this.pendingUpdates.delete(id);
    const controller = this.controllerMap.get(id);
    if (controller) {
      controller.abort();
      this.controllerMap.delete(id);
    }
    const core = this.taskMap.get(id);
    if (core) {
      await core.cancel();
      this.taskMap.delete(id);
    }
    this.broadcast({ type: "full" });
  }

  public async clearTasks(): Promise<void> {
    this.pendingUpdates.clear();
    this.controllerMap.forEach((c) => c.abort());
    this.controllerMap.clear();
    await Promise.all(Array.from(this.taskMap.values()).map((core) => core.cancel()));
    this.taskMap.clear();
    mediaDownloadsStore.clear();
    this.broadcast({ type: "full" });
  }

  /** 优雅退出：abort 全部任务并按暂停态落盘 */
  public shutdown(): void {
    this.taskMap.forEach((core) => core.removeAllListeners());
    this.pendingUpdates.clear();
    this.controllerMap.forEach((c) => c.abort());
    this.controllerMap.clear();
    this.persistState();
  }
}

let queue: DownloadQueue | null = null;
export function getDownloadQueue(): DownloadQueue {
  if (!queue) queue = new DownloadQueue();
  return queue;
}

/* --------------------------------- routes ---------------------------------- */

function validMediaInfo(body: any): body is MediaDownloadInfo {
  return (
    body &&
    (body.outputFileType === "audio" || body.outputFileType === "video") &&
    typeof body.title === "string" &&
    (body.bvid || body.cid || body.sid)
  );
}

export async function handleDownloadRoute(ctx: RouteContext): Promise<HandlerResult | null> {
  const q = getDownloadQueue();

  if (ctx.method === "GET" && ctx.pathname === "/api/downloads") {
    return { body: q.getTaskList() };
  }
  if (ctx.method === "POST" && ctx.pathname === "/api/downloads") {
    if (!validMediaInfo(ctx.body)) return { status: 400, body: { error: "任务参数不合法" } };
    return { body: { id: q.addTask(ctx.body) } };
  }
  if (ctx.method === "POST" && ctx.pathname === "/api/downloads/batch") {
    if (!Array.isArray(ctx.body) || !ctx.body.every(validMediaInfo)) {
      return { status: 400, body: { error: "批量任务参数不合法" } };
    }
    return { body: { ids: q.addTasks(ctx.body) } };
  }
  const actionMatch = ctx.pathname.match(/^\/api\/downloads\/([^/]+)\/(pause|resume|cancel|retry)$/);
  if (ctx.method === "POST" && actionMatch) {
    const id = decodeURIComponent(actionMatch[1]);
    const action = actionMatch[2];
    if (action === "pause") q.pauseTask(id);
    else if (action === "resume") q.resumeTask(id);
    else if (action === "cancel") await q.cancelTask(id);
    else if (action === "retry") q.retryTask(id);
    return { body: { ok: true } };
  }
  if (ctx.method === "DELETE" && ctx.pathname === "/api/downloads") {
    await q.clearTasks();
    return { body: { ok: true } };
  }
  return null;
}
