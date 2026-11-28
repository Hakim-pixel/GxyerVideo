import { execFile } from "child_process";
import * as cheerio from "cheerio";

export interface FolderItem {
  id: string;
  url: string;
  title: string;
  thumbnail?: string;
}

export interface ExtractedVideo {
  success: boolean;
  isFolder?: boolean;
  folderTitle?: string;
  folderItems?: FolderItem[];
  title?: string;
  videoUrl?: string;
  type?: "hls" | "mp4" | "webm" | "iframe";
  thumbnail?: string;
  duration?: number;
  author?: string;
  formats?: Array<{
    format_id?: string;
    url: string;
    resolution?: string;
    quality?: string;
    ext?: string;
  }>;
  iframeUrl?: string;
  headers?: Record<string, string>;
  source?: "yt-dlp" | "direct-html" | "hls-regex" | "iframe-fallback" | "folder";
  error?: string;
}

// ─── Helpers ───────────────────────────────────────────────────────────────

// Fetch dengan retry otomatis saat EAI_AGAIN / DNS transient error
async function fetchWithRetry(
  url: string,
  init: Omit<RequestInit, "signal"> = {},
  retries = 3
): Promise<Response> {
  for (let i = 1; i <= retries; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(12000) });
      return res;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient = /EAI_AGAIN|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed/i.test(msg);
      if (i < retries && isTransient) {
        await new Promise((r) => setTimeout(r, 800 * i));
        continue;
      }
      throw err;
    }
  }
  throw new Error("Max retries exceeded");
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// Unpack Dean Edwards eval(function(p,a,c,k,e,d)...) packer
function unpackJs(packed: string): string {
  try {
    const match = packed.match(
      /eval\(function\(p,a,c,k,e,[rd]\)[\s\S]*?return p;?\}\s*\(([\s\S]*?)\)\)/
    );
    if (!match) return "";
    const argsString = match[1];
    const parts = argsString.match(/'((?:\\.|[^'])*)',\s*(\d+),\s*(\d+),\s*'((?:\\.|[^'])*)'/);
    if (!parts) return "";
    let payload = parts[1];
    const radix = parseInt(parts[2], 10);
    const count = parseInt(parts[3], 10);
    const symtab = parts[4].split("|");
    if (symtab.length < count) return "";
    const dec = (c: number): string =>
      (c < radix ? "" : dec(Math.floor(c / radix))) +
      ((c = c % radix) > 35 ? String.fromCharCode(c + 29) : c.toString(36));
    for (let i = count - 1; i >= 0; i--) {
      const key = dec(i);
      const val = symtab[i] || key;
      if (key !== val) payload = payload.replace(new RegExp(`\\b${key}\\b`, "g"), val);
    }
    return payload;
  } catch {
    return "";
  }
}

// Follow URL shortener redirects (t.co, bit.ly, dsb.)
async function resolveRedirects(url: string): Promise<string> {
  if (!/t\.co|bit\.ly|tinyurl\.com|ow\.ly|short\.link|rb\.gy|is\.gd/i.test(url)) return url;
  try {
    const res = await fetch(url, {
      method: "HEAD",
      redirect: "follow",
      headers: { "User-Agent": UA },
      signal: AbortSignal.timeout(8000),
    });
    return res.url || url;
  } catch {
    return url;
  }
}

// ─── Folder extractor ──────────────────────────────────────────────────────

export async function extractFolder(targetUrl: string): Promise<ExtractedVideo | null> {
  try {
    if (!/\/f\/[a-zA-Z0-9_\-]+/i.test(targetUrl)) return null;

    const res = await fetchWithRetry(targetUrl, {
      headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,*/*;q=0.9" },
    });
    if (!res.ok) return null;
    const html = await res.text();
    const $ = cheerio.load(html);
    const folderTitle = $("title").text().replace(/^[^\w\s]+/, "").trim() || "Folder Video";

    const items: FolderItem[] = [];
    $("article.drive-file-card, article").each((_, el) => {
      const card = $(el);
      const link = card.find('a[href*="/d/"]').first();
      const href = link.attr("href") || "";
      const match = href.match(/\/d\/([a-zA-Z0-9_\-]+)/);
      if (!match) return;
      const id = match[1];
      const fullUrl = new URL(href, targetUrl).href;
      const thumbnail = card.find("img").attr("src");
      const title =
        card.find(".file-name").text().trim() ||
        link.attr("aria-label") ||
        `Video ${items.length + 1}`;
      items.push({ id, url: fullUrl, title, thumbnail });
    });

    if (items.length === 0) {
      const seen = new Set<string>();
      $('a[href*="/d/"]').each((_, el) => {
        const href = $(el).attr("href") || "";
        const match = href.match(/\/d\/([a-zA-Z0-9_\-]+)/);
        if (!match || seen.has(match[1])) return;
        seen.add(match[1]);
        const fullUrl = new URL(href, targetUrl).href;
        const title = $(el).text().trim() || $(el).attr("aria-label") || `Video ${items.length + 1}`;
        items.push({ id: match[1], url: fullUrl, title, thumbnail: $(el).find("img").attr("src") });
      });
    }

    if (items.length > 0) {
      return { success: true, isFolder: true, folderTitle, folderItems: items, source: "folder" };
    }
    return null;
  } catch (err) {
    console.error("Folder extraction error:", err);
    return null;
  }
}

// ─── Filecoster / Vidoy extractor ─────────────────────────────────────────

export async function extractFilecoster(targetUrl: string): Promise<ExtractedVideo | null> {
  try {
    if (!/filecoster\.com|filecoaster\.com|vidoy\.(com|net|asia)/i.test(targetUrl)) return null;

    const baseOrigin = new URL(targetUrl).origin;
    const referer = baseOrigin + "/";

    // Helper: proxy URL — selalu lewat proxy agar referer/origin headers terkirim dengan benar
    const proxy = (raw: string, ref: string) =>
      `/api/proxy?url=${encodeURIComponent(raw)}&referer=${encodeURIComponent(ref)}`;

    // Helper: find media URL in HTML string
    const findMedia = (html: string) =>
      html.match(/<source\s+src=["']([^"']+)["']/i) ||
      html.match(/file\s*:\s*["'](https?:\/\/[^"']+\.(?:m3u8|mp4)[^"']*)["']/i) ||
      html.match(/https?:\/\/[a-zA-Z0-9.\-_]*overfetch\.video\/[^\s"'<>]+/i) ||
      html.match(/https?:\/\/[^"'<>\s]+\.(?:mp4|m3u8)[^"'<>\s]*/i);

    // Step 1: Halaman awal
    const res1 = await fetchWithRetry(targetUrl, {
      headers: { "User-Agent": UA, Accept: "text/html,*/*;q=0.9", "Accept-Language": "id,en;q=0.9" },
    });
    if (!res1.ok) return null;
    const html1 = await res1.text();

    const titleMatch = html1.match(/<title>(.*?)<\/title>/i);
    const title = titleMatch ? titleMatch[1].replace(/\s*[-|].*$/, "").trim() : "Video";
    const thumbMatch =
      html1.match(/class=["']thumbnail["'][^>]*src=["']([^"']+)["']/i) ||
      html1.match(/src=["']([^"']+\.(?:jpg|jpeg|png|webp))["']/i);
    const thumbnail = thumbMatch ? thumbMatch[1] : undefined;

    // Coba langsung dapat video dari halaman 1
    const direct1 = findMedia(html1);
    if (direct1) {
      const raw = direct1[1] || direct1[0];
      return {
        success: true, title, thumbnail, source: "direct-html",
        videoUrl: proxy(raw, referer),
        type: raw.includes(".m3u8") ? "hls" : "mp4",
      };
    }

    // Cari URL embed/iframe internal
    const srcMatch =
      html1.match(/var\s+SRC\s*=\s*['"]([^'"]+)['"]/i) ||
      html1.match(/['"](\/ip[a-zA-Z0-9_\-?&=.]+)['"]/i) ||
      html1.match(/['"](\/embed\/[a-zA-Z0-9_\-?&=.]+)['"]/i) ||
      html1.match(/<iframe[^>]+src=["']([^"']+\/(?:ip|embed)[^"']+)["']/i);

    if (!srcMatch) return null;
    const ipUrl = new URL(srcMatch[1], targetUrl).href;

    // Step 2: Halaman embed
    const res2 = await fetchWithRetry(ipUrl, {
      headers: { "User-Agent": UA, Referer: targetUrl, Origin: baseOrigin },
    });
    if (!res2.ok) return null;
    const html2 = await res2.text();

    // Coba langsung dari embed
    const direct2 = findMedia(html2);
    if (direct2) {
      const raw = direct2[1] || direct2[0];
      return {
        success: true, title, thumbnail, source: "direct-html",
        videoUrl: proxy(raw, ipUrl),
        type: raw.includes(".m3u8") ? "hls" : "mp4",
      };
    }

    // Cari stream.php atau media URL lain
    const streamMatch =
      html2.match(/playerPath\s*=\s*["']([^"']+)["']/i) ||
      html2.match(/rel=["']prefetch["']\s+href=["']([^"']+)["']/i) ||
      html2.match(/href=["'](https?:\/\/[^"']*stream\.php[^"']*)["']/i) ||
      html2.match(/source\s*:\s*["'](https?:\/\/[^"']+)["']/i);

    if (!streamMatch) return null;
    const streamUrl = streamMatch[1].replace(/\\u0026/g, "&").replace(/&amp;/g, "&");

    // Jika URL sudah berupa media langsung
    if (/\.(mp4|m3u8|webm)/.test(streamUrl)) {
      return {
        success: true, title, thumbnail, source: "direct-html",
        videoUrl: proxy(streamUrl, ipUrl),
        type: streamUrl.includes(".m3u8") ? "hls" : "mp4",
      };
    }

    // Step 3: Fetch stream.php
    const res3 = await fetchWithRetry(streamUrl, {
      headers: { "User-Agent": UA, Referer: ipUrl },
    });
    if (!res3.ok) return null;
    const html3 = await res3.text();

    const direct3 = findMedia(html3);
    if (!direct3) return null;
    const raw3 = direct3[1] || direct3[0];

    return {
      success: true, title, thumbnail, source: "direct-html",
      videoUrl: proxy(raw3, referer),
      type: raw3.includes(".m3u8") ? "hls" : "mp4",
    };
  } catch (err) {
    console.error("Filecoster extraction error:", err);
    return null;
  }
}

// ─── Videy / Streamtape / Doodstream extractors ────────────────────────────

export async function extractVidey(targetUrl: string): Promise<ExtractedVideo | null> {
  try {
    if (!/videy\.co/i.test(targetUrl)) return null;
    const u = new URL(targetUrl);
    const id = u.searchParams.get("id") || targetUrl.match(/\/(?:e|v)\/([a-zA-Z0-9]+)/)?.[1];

    const res = await fetchWithRetry(targetUrl, {
      headers: { "User-Agent": UA, Accept: "text/html,*/*;q=0.9" },
    });
    if (res.ok) {
      const html = await res.text();
      const match =
        html.match(/<source[^>]+src=["']([^"']+\.mp4[^"']*)["']/i) ||
        html.match(/https?:\/\/cdn\.videy\.co\/[^\s"'<>]+\.mp4[^\s"'<>]*/i);
      if (match) {
        const raw = match[1] || match[0];
        return {
          success: true,
          title: id ? `Videy - ${id}` : "Videy Video",
          videoUrl: `/api/proxy?url=${encodeURIComponent(raw)}&referer=${encodeURIComponent("https://videy.co/")}`,
          type: "mp4",
          source: "direct-html",
        };
      }
    }

    if (id) {
      const cdnUrl = `https://cdn.videy.co/${id}.mp4`;
      return {
        success: true,
        title: `Videy - ${id}`,
        videoUrl: `/api/proxy?url=${encodeURIComponent(cdnUrl)}&referer=${encodeURIComponent("https://videy.co/")}`,
        type: "mp4",
        source: "direct-html",
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function extractStreamtape(targetUrl: string): Promise<ExtractedVideo | null> {
  try {
    if (!/streamtape\.(com|to|net|xyz)|strtapeadblock/i.test(targetUrl)) return null;
    const res = await fetchWithRetry(targetUrl, {
      headers: { "User-Agent": UA, Accept: "text/html,*/*;q=0.9" },
    });
    if (!res.ok) return null;
    const html = await res.text();
    const title = html.match(/<meta\s+name=["']og:title["']\s+content=["']([^"']+)["']/i)?.[1] || "Streamtape Video";

    // Pola robotlink / norobotlink Streamtape
    const linkMatch = html.match(/getElementById\(['"](?:no)?robotlink['"]\)\.innerHTML\s*=\s*['"]([^'"]+)['"]\s*\+\s*\(['"]([^'"]+)['"]\)\.substring\((\d+)\)/i);
    if (linkMatch) {
      const part1 = linkMatch[1];
      const part2 = linkMatch[2].substring(parseInt(linkMatch[3], 10));
      const rawPath = part1 + part2;
      const fullUrl = rawPath.startsWith("//") ? `https:${rawPath}&stream=1` : `${rawPath}&stream=1`;
      return {
        success: true,
        title,
        videoUrl: `/api/proxy?url=${encodeURIComponent(fullUrl)}&referer=${encodeURIComponent(new URL(targetUrl).origin + "/")}`,
        type: "mp4",
        source: "direct-html",
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function extractDoodstream(targetUrl: string): Promise<ExtractedVideo | null> {
  try {
    if (!/dood\.(watch|to|so|la|ws|pm|wf|re|yt|li)|ds2play\.com|myvidplay\.com/i.test(targetUrl)) return null;
    const origin = new URL(targetUrl).origin;
    const res = await fetchWithRetry(targetUrl, {
      headers: { "User-Agent": UA, Referer: origin + "/" },
    });
    if (!res.ok) return null;
    const html = await res.text();
    const passMatch = html.match(/\/pass_md5\/([^'"]+)/i);
    if (!passMatch) return null;

    const passUrl = `${origin}/pass_md5/${passMatch[1]}`;
    const res2 = await fetchWithRetry(passUrl, {
      headers: { "User-Agent": UA, Referer: targetUrl },
    });
    if (!res2.ok) return null;
    const baseMedia = (await res2.text()).trim();
    if (!baseMedia.startsWith("http")) return null;

    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let rand = "";
    for (let i = 0; i < 10; i++) rand += chars[Math.floor(Math.random() * chars.length)];
    const token = passMatch[1].split("/").pop() || "";
    const finalUrl = `${baseMedia}${rand}?token=${token}&expiry=${Date.now()}`;
    const title = html.match(/<title>(.*?)<\/title>/i)?.[1]?.replace(/\s*[-|].*$/, "").trim() || "Doodstream Video";

    return {
      success: true,
      title,
      videoUrl: `/api/proxy?url=${encodeURIComponent(finalUrl)}&referer=${encodeURIComponent(origin + "/")}`,
      type: "mp4",
      source: "direct-html",
    };
  } catch {
    return null;
  }
}

// ─── yt-dlp extractor ──────────────────────────────────────────────────────

export async function extractWithYtDlp(targetUrl: string): Promise<ExtractedVideo | null> {
  // Tidak tersedia di Vercel serverless
  if (process.env.VERCEL || process.env.NEXT_PUBLIC_VERCEL_ENV) return null;

  return new Promise((resolve) => {
    const child = execFile(
      "python",
      ["-m", "yt_dlp", "--dump-single-json", "--no-warnings", "--no-playlist", targetUrl],
      { timeout: 18000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) { resolve(null); return; }
        try {
          const data = JSON.parse(stdout);
          const title = data.title || "Video";
          const thumbnail = data.thumbnail || data.thumbnails?.[0]?.url;
          const duration = data.duration;
          const author = data.uploader || data.channel;
          let videoUrl = data.url;
          let type: "hls" | "mp4" | "webm" = "mp4";
          if (videoUrl?.includes(".m3u8") || data.protocol?.includes("m3u8")) type = "hls";
          else if (videoUrl?.includes(".webm") || data.ext === "webm") type = "webm";

          const playableFormats: Array<{ format_id?: string; url: string; resolution?: string; quality?: string; ext?: string }> = [];
          if (Array.isArray(data.formats)) {
            for (const f of data.formats) {
              if (f.url && (f.vcodec !== "none" || f.protocol?.includes("m3u8"))) {
                playableFormats.push({
                  format_id: f.format_id,
                  url: f.url,
                  resolution: f.resolution || (f.height ? `${f.height}p` : undefined),
                  quality: f.format_note,
                  ext: f.ext,
                });
              }
            }
          }

          if (!videoUrl && playableFormats.length > 0) {
            const best = playableFormats[playableFormats.length - 1];
            videoUrl = best.url;
            if (videoUrl.includes(".m3u8")) type = "hls";
          }

          if (videoUrl) {
            resolve({ success: true, title, videoUrl, type, thumbnail, duration, author, formats: playableFormats.slice(-5), source: "yt-dlp" });
            return;
          }
        } catch { /* parse failed */ }
        resolve(null);
      }
    );
    child.on("error", () => resolve(null));
  });
}

// ─── HTML scraper fallback ─────────────────────────────────────────────────

export async function extractWithHtmlParser(targetUrl: string): Promise<ExtractedVideo | null> {
  try {
    const res = await fetchWithRetry(targetUrl, {
      headers: { "User-Agent": UA, Accept: "text/html,*/*;q=0.9", "Accept-Language": "id,en;q=0.9" },
    });
    if (!res.ok) return null;
    const html = await res.text();
    const $ = cheerio.load(html);

    const title =
      $('meta[property="og:title"]').attr("content") || $("title").text().trim() || "Video Player";
    const thumbnail =
      $('meta[property="og:image"]').attr("content") || $('link[rel="image_src"]').attr("href");

    const directVideo = $("video source").attr("src") || $("video").attr("src");
    if (directVideo) {
      const fullUrl = new URL(directVideo, targetUrl).href;
      return { success: true, title, videoUrl: fullUrl, type: fullUrl.includes(".m3u8") ? "hls" : "mp4", thumbnail, source: "direct-html" };
    }

    const m3u8Regex = /https?:\/\/[^"'\s<>]+\.m3u8[^"'\s<>]*/i;
    const mp4Regex = /https?:\/\/[^"'\s<>]+\.mp4[^"'\s<>]*/i;
    const scripts = $("script").map((_, el) => $(el).html() || "").get().join("\n");

    let match = scripts.match(m3u8Regex);
    if (match) return { success: true, title, videoUrl: match[0], type: "hls", thumbnail, source: "hls-regex" };

    const unpacked = unpackJs(scripts);
    if (unpacked) {
      match = unpacked.match(m3u8Regex) || unpacked.match(mp4Regex);
      if (match) return { success: true, title, videoUrl: match[0], type: match[0].includes(".m3u8") ? "hls" : "mp4", thumbnail, source: "hls-regex" };
    }

    match = scripts.match(mp4Regex);
    if (match) return { success: true, title, videoUrl: match[0], type: "mp4", thumbnail, source: "direct-html" };

    const iframeSrc = $("iframe").first().attr("src");
    if (iframeSrc && !iframeSrc.includes("google") && !iframeSrc.includes("ad")) {
      const fullIframe = new URL(iframeSrc, targetUrl).href;
      return { success: true, title, iframeUrl: fullIframe, type: "iframe", thumbnail, source: "iframe-fallback" };
    }

    return null;
  } catch {
    return null;
  }
}

// ─── Master extraction function ────────────────────────────────────────────

export async function extractVideo(url: string): Promise<ExtractedVideo> {
  let trimmed = url.trim();
  if (!trimmed) return { success: false, error: "URL tidak boleh kosong." };

  // Resolve URL shortener (t.co, bit.ly, dll.)
  trimmed = await resolveRedirects(trimmed);

  // Link video langsung
  if (trimmed.match(/\.(mp4|webm|mkv)(\?.*)?$/i)) {
    return { success: true, title: "Direct Video Stream", videoUrl: trimmed, type: trimmed.includes(".webm") ? "webm" : "mp4", source: "direct-html" };
  }
  if (trimmed.match(/\.m3u8(\?.*)?$/i)) {
    return { success: true, title: "Direct HLS Stream", videoUrl: trimmed, type: "hls", source: "direct-html" };
  }

  const isFilecoster = /filecoster\.com|filecoaster\.com|vidoy\.(com|net|asia)/i.test(trimmed);

  // 1. Folder
  const folderResult = await extractFolder(trimmed);
  if (folderResult?.isFolder) return folderResult;

  // 2. Filecoster dedicated extractor
  const filecosterResult = await extractFilecoster(trimmed);
  if (filecosterResult?.videoUrl) return filecosterResult;

  // 2b. Videy, Streamtape, Doodstream dedicated extractors
  const videyResult = await extractVidey(trimmed);
  if (videyResult?.videoUrl) return videyResult;

  const streamtapeResult = await extractStreamtape(trimmed);
  if (streamtapeResult?.videoUrl) return streamtapeResult;

  const doodResult = await extractDoodstream(trimmed);
  if (doodResult?.videoUrl) return doodResult;

  // 3. yt-dlp (lokal saja)
  const ytdlpResult = await extractWithYtDlp(trimmed);
  if (ytdlpResult?.videoUrl) return ytdlpResult;

  // 4. HTML scraper (skip untuk Filecoster — sudah ada dedicated extractor di atas)
  if (!isFilecoster) {
    const htmlResult = await extractWithHtmlParser(trimmed);
    if (htmlResult) return htmlResult;
  }

  // 5. Untuk Filecoster yang gagal: tampilkan error, BUKAN iframe (yang ada iklan)
  if (isFilecoster) {
    return {
      success: false,
      error:
        "Gagal mengekstrak video dari Filecoster. URL mungkin sudah kadaluwarsa atau strukturnya berubah. Coba refresh halaman Filecoster dan paste link baru.",
    };
  }

  // 6. Untuk situs lain: sandboxed iframe masih berguna
  return {
    success: true,
    title: "Sandboxed Player View",
    iframeUrl: trimmed,
    type: "iframe",
    source: "iframe-fallback",
  };
}
