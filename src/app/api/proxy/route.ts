import { NextRequest, NextResponse } from "next/server";

export const maxDuration = 25;

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  let targetUrl = searchParams.get("url");
  const referer = searchParams.get("referer");
  const isDownload = searchParams.get("download") === "1";
  const rawFilename = searchParams.get("filename") || "video.mp4";

  if (!targetUrl) {
    return new NextResponse("URL parameter is required", { status: 400 });
  }

  // Prevent recursive /api/proxy?url=/api/proxy...
  while (targetUrl.startsWith("/api/proxy?url=")) {
    const decoded = decodeURIComponent(targetUrl.replace("/api/proxy?url=", ""));
    targetUrl = decoded.split("&")[0];
  }

  try {
    const range = req.headers.get("range");
    const headers: Record<string, string> = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      "Accept": "video/webm,video/mp4,video/*;q=0.9,application/octet-stream;q=0.8,*/*;q=0.5",
      "Accept-Language": "id,en-US;q=0.9,en;q=0.8",
      "Accept-Encoding": "identity",
      "Sec-Fetch-Dest": "video",
      "Sec-Fetch-Mode": "no-cors",
      "Sec-Fetch-Site": "cross-site",
    };

    if (referer) {
      headers["Referer"] = referer;
      try {
        headers["Origin"] = new URL(referer).origin;
      } catch { /* ignore bad referer */ }
    }
    if (range) {
      headers["Range"] = range;
    }

    // Retry otomatis jika CDN upstream membalas 429/502/503/504 atau error jaringan transient
    const fetchUpstream = async (): Promise<Response> => {
      let lastRes: Response | null = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (req.signal.aborted) {
          throw new Error("Client aborted");
        }
        try {
          const res = await fetch(targetUrl, {
            headers,
            signal: req.signal,
            cache: "no-store",
          });
          if (![429, 500, 502, 503, 504].includes(res.status) || attempt === 3) {
            return res;
          }
          lastRes = res;
          // Tutup body sebelum retry agar koneksi tidak menumpuk
          await res.body?.cancel().catch(() => {});
        } catch (err) {
          if (req.signal.aborted || attempt === 3) throw err;
        }
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
      return lastRes!;
    };

    const response = await fetchUpstream();

    const contentType = response.headers.get("content-type") || "";
    const isM3u8 =
      targetUrl.includes(".m3u8") ||
      contentType.includes("mpegurl") ||
      contentType.includes("application/x-mpegURL");

    // If it's an M3U8 manifest, rewrite relative segment & sub-playlist URLs through proxy
    if (isM3u8 && response.ok) {
      const text = await response.text();
      const baseUrl = targetUrl;

      const rewritten = text
        .split("\n")
        .map((line) => {
          const trimmed = line.trim();
          if (!trimmed) return line;

          // Rewrite URI in #EXT-X-KEY
          if (trimmed.startsWith("#EXT-X-KEY") && trimmed.includes('URI="')) {
            return trimmed.replace(/URI="([^"]+)"/, (_, uri) => {
              const fullKeyUrl = new URL(uri, baseUrl).href;
              const proxiedKey = `/api/proxy?url=${encodeURIComponent(fullKeyUrl)}&referer=${encodeURIComponent(referer || "")}`;
              return `URI="${proxiedKey}"`;
            });
          }

          // If it's a comment or directive, leave untouched
          if (trimmed.startsWith("#")) return line;

          // Otherwise, it's a segment (.ts) or sub-playlist (.m3u8) URL
          const fullMediaUrl = new URL(trimmed, baseUrl).href;
          return `/api/proxy?url=${encodeURIComponent(fullMediaUrl)}&referer=${encodeURIComponent(referer || "")}`;
        })
        .join("\n");

      return new NextResponse(rewritten, {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.apple.mpegurl",
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "*",
          "Cache-Control": "no-cache",
        },
      });
    }

    // Jika mode download dan upstream gagal, jangan kirim error body sebagai file video
    if (isDownload && !response.ok) {
      return new NextResponse(`Download gagal dari sumber (HTTP ${response.status}). Coba putar ulang video dulu.`, {
        status: response.status,
      });
    }

    // For standard binary/ts/mp4 files, stream the body with Range headers
    const responseHeaders = new Headers();
    responseHeaders.set("Access-Control-Allow-Origin", "*");
    responseHeaders.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    responseHeaders.set("Access-Control-Allow-Headers", "*");

    [
      "content-type",
      "content-length",
      "content-range",
      "accept-ranges",
      "content-disposition",
      "cache-control",
    ].forEach((header) => {
      const val = response.headers.get(header);
      if (val) responseHeaders.set(header, val);
    });

    if (isDownload) {
      const safeName = rawFilename
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
        .trim() || "video.mp4";
      const finalName = /\.(mp4|webm|mkv|mov)$/i.test(safeName) ? safeName : `${safeName}.mp4`;
      const ct = responseHeaders.get("content-type") || "";
      if (!ct.startsWith("video/")) {
        responseHeaders.set("Content-Type", finalName.endsWith(".webm") ? "video/webm" : "video/mp4");
      }
      responseHeaders.set(
        "Content-Disposition",
        `attachment; filename="${finalName.replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(finalName)}`
      );
    }

    return new NextResponse(response.body, {
      status: response.status,
      headers: responseHeaders,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : "Proxy error";
    return new NextResponse(`Proxy error: ${msg}`, { status: 502 });
  }
}
