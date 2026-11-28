"use client";

import React, { useEffect, useRef, useState, useCallback } from "react";
import Hls from "hls.js";
import {
  Play, Pause, Volume2, VolumeX, Maximize, Minimize,
  RotateCcw, Settings, AlertTriangle, ChevronLeft, ChevronRight,
} from "lucide-react";

interface VideoPlayerProps {
  src: string;
  type?: "hls" | "mp4" | "webm" | "iframe";
  title?: string;
  poster?: string;
  formats?: Array<{ format_id?: string; url: string; resolution?: string; quality?: string; ext?: string }>;
  onFallbackToSandbox?: () => void;
  onRefreshSource?: () => Promise<string | null>;
}

export default function VideoPlayer({ src, type = "mp4", title, poster, formats = [], onFallbackToSandbox, onRefreshSource }: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const [currentSrc, setCurrentSrc] = useState(src);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const [showSpeedMenu, setShowSpeedMenu] = useState(false);
  const [showQualityMenu, setShowQualityMenu] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showControls, setShowControls] = useState(true);
  const [skipAnim, setSkipAnim] = useState<{ dir: "left" | "right"; show: boolean }>({ dir: "right", show: false });
  const [isLoading, setIsLoading] = useState(false);

  const controlsTimer = useRef<NodeJS.Timeout | null>(null);
  const clickTimer = useRef<NodeJS.Timeout | null>(null);
  const skipTimer = useRef<NodeJS.Timeout | null>(null);
  const lastTap = useRef<{ x: number; time: number } | null>(null);
  const retryCountRef = useRef(0);
  const refreshedTokenRef = useRef(false);
  const resumeTimeRef = useRef<number | null>(null);
  const shouldResumePlayRef = useRef(false);
  const recoveringRef = useRef(false);

  useEffect(() => {
    setCurrentSrc(src);
    setError(null);
    retryCountRef.current = 0;
    refreshedTokenRef.current = false;
    recoveringRef.current = false;
  }, [src]);

  // Fullscreen sync
  useEffect(() => {
    const onFs = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFs);
    document.addEventListener("webkitfullscreenchange", onFs);
    return () => { document.removeEventListener("fullscreenchange", onFs); document.removeEventListener("webkitfullscreenchange", onFs); };
  }, []);

  // HLS setup
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !currentSrc) return;
    let hls: Hls | null = null;
    const isHls = type === "hls" || currentSrc.includes(".m3u8");

    if (isHls && Hls.isSupported()) {
      hls = new Hls({ enableWorker: true, lowLatencyMode: true });
      hls.loadSource(currentSrc);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => { setError(null); video.play().catch(() => {}); });
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            if (!currentSrc.includes("/api/proxy")) setCurrentSrc(`/api/proxy?url=${encodeURIComponent(currentSrc)}`);
            else hls?.startLoad();
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls?.recoverMediaError();
          } else { hls?.destroy(); setError("Gagal memutar video."); }
        }
      });
    } else {
      video.src = currentSrc;
    }
    return () => { hls?.destroy(); };
  }, [currentSrc, type]);

  const showCtrl = useCallback((ms = 3000) => {
    setShowControls(true);
    if (controlsTimer.current) clearTimeout(controlsTimer.current);
    controlsTimer.current = setTimeout(() => {
      if (videoRef.current && !videoRef.current.paused) setShowControls(false);
    }, ms);
  }, []);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) { v.play().catch(e => setError(e.message)); }
    else { v.pause(); }
    showCtrl();
  }, [showCtrl]);

  const skipTime = useCallback((sec: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + sec));
    setSkipAnim({ dir: sec > 0 ? "right" : "left", show: true });
    if (skipTimer.current) clearTimeout(skipTimer.current);
    skipTimer.current = setTimeout(() => setSkipAnim(s => ({ ...s, show: false })), 700);
    showCtrl();
  }, [showCtrl]);

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const t = parseFloat(e.target.value);
    if (videoRef.current) { videoRef.current.currentTime = t; setCurrentTime(t); }
  };

  const toggleMute = () => {
    if (!videoRef.current) return;
    const m = !isMuted;
    videoRef.current.muted = m;
    setIsMuted(m);
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const v = parseFloat(e.target.value);
    setVolume(v);
    if (videoRef.current) { videoRef.current.volume = v; videoRef.current.muted = v === 0; setIsMuted(v === 0); }
  };

  const changeSpeed = (spd: number) => {
    setPlaybackSpeed(spd);
    if (videoRef.current) videoRef.current.playbackRate = spd;
    setShowSpeedMenu(false);
  };

  const toggleFullscreen = () => {
    const v = videoRef.current;
    const c = containerRef.current;
    if (!c) return;
    // iOS: use video element fullscreen
    type IOSVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void };
    if (v && !document.fullscreenElement && typeof (v as IOSVideo).webkitEnterFullscreen === "function") {
      (v as IOSVideo).webkitEnterFullscreen!();
      return;
    }
    if (!document.fullscreenElement) {
      c.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  };

  const handleVideoError = async () => {
    if (recoveringRef.current) return;

    const v = videoRef.current;
    if (v && v.currentTime > 0) {
      resumeTimeRef.current = v.currentTime;
    } else if (currentTime > 0) {
      resumeTimeRef.current = currentTime;
    }
    shouldResumePlayRef.current = true;

    // 1. Jika belum lewat proxy, bungkus lewat proxy dulu
    if (!currentSrc.includes("/api/proxy")) {
      let ref = "";
      if (/overfetch\.video/i.test(currentSrc)) ref = "https://filecoaster.com/";
      setCurrentSrc(`/api/proxy?url=${encodeURIComponent(currentSrc)}&referer=${encodeURIComponent(ref)}`);
      return;
    }

    // 2. Auto-retry singkat (untuk 503/network glitch sementara saat seek)
    if (retryCountRef.current < 2) {
      retryCountRef.current += 1;
      recoveringRef.current = true;
      setIsLoading(true);
      setTimeout(() => {
        recoveringRef.current = false;
        const vid = videoRef.current;
        if (!vid) return;
        vid.load();
        if (resumeTimeRef.current !== null && resumeTimeRef.current > 0) {
          vid.currentTime = resumeTimeRef.current;
        }
        vid.play().catch(() => {});
      }, 600 * retryCountRef.current);
      return;
    }

    // 3. Jika masih gagal (misal token expired), re-extract link baru secara otomatis
    if (onRefreshSource && !refreshedTokenRef.current) {
      refreshedTokenRef.current = true;
      recoveringRef.current = true;
      setIsLoading(true);
      const freshUrl = await onRefreshSource();
      recoveringRef.current = false;
      if (freshUrl) {
        retryCountRef.current = 0;
        setCurrentSrc(freshUrl);
        return;
      }
    }

    setIsLoading(false);
    setError("Video gagal dimuat. Coba Reload.");
  };

  const handleManualReload = async () => {
    setError(null);
    setIsLoading(true);
    if (currentTime > 0) resumeTimeRef.current = currentTime;
    shouldResumePlayRef.current = true;
    retryCountRef.current = 0;

    if (onRefreshSource) {
      const freshUrl = await onRefreshSource();
      if (freshUrl) {
        refreshedTokenRef.current = false;
        setCurrentSrc(freshUrl);
        return;
      }
    }
    videoRef.current?.load();
    videoRef.current?.play().catch(() => {});
  };

  const fmt = (s: number) => {
    if (isNaN(s) || s < 0) return "0:00";
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
    return `${m}:${String(sec).padStart(2, "0")}`;
  };

  // Touch tap handler (video area)
  const handleTap = (e: React.TouchEvent<HTMLDivElement>) => {
    e.preventDefault();
    const touch = e.changedTouches[0];
    const now = Date.now();
    const rect = e.currentTarget.getBoundingClientRect();
    const isLeft = touch.clientX - rect.left < rect.width / 2;

    if (lastTap.current && now - lastTap.current.time < 280) {
      // double tap → skip
      if (clickTimer.current) { clearTimeout(clickTimer.current); clickTimer.current = null; }
      lastTap.current = null;
      skipTime(isLeft ? -10 : 10);
    } else {
      lastTap.current = { x: touch.clientX, time: now };
      if (!showControls) {
        showCtrl();
      } else {
        if (clickTimer.current) { clearTimeout(clickTimer.current); clickTimer.current = null; }
        clickTimer.current = setTimeout(() => { clickTimer.current = null; togglePlay(); }, 230);
      }
    }
  };

  // Desktop click handler
  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("[data-controls]")) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const isLeft = e.clientX - rect.left < rect.width / 2;
    if (clickTimer.current) {
      clearTimeout(clickTimer.current); clickTimer.current = null;
      skipTime(isLeft ? -10 : 10);
    } else {
      clickTimer.current = setTimeout(() => { clickTimer.current = null; togglePlay(); }, 230);
    }
  };

  const pct = duration > 0 ? (currentTime / duration) * 100 : 0;

  return (
    <div
      ref={containerRef}
      onMouseMove={() => showCtrl(2500)}
      onMouseLeave={() => { if (isPlaying) setShowControls(false); }}
      className="relative w-full aspect-video bg-black overflow-hidden select-none"
    >
      {/* Video */}
      <video
        ref={videoRef}
        poster={poster}
        playsInline
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onTimeUpdate={() => { if (videoRef.current) { setCurrentTime(videoRef.current.currentTime); setDuration(videoRef.current.duration || 0); } }}
        onLoadedMetadata={() => {
          const vid = videoRef.current;
          if (!vid) return;
          setDuration(vid.duration || 0);
          if (resumeTimeRef.current !== null && resumeTimeRef.current > 0) {
            vid.currentTime = resumeTimeRef.current;
            resumeTimeRef.current = null;
          }
          if (shouldResumePlayRef.current) {
            shouldResumePlayRef.current = false;
            vid.play().catch(() => {});
          }
        }}
        onWaiting={() => setIsLoading(true)}
        onCanPlay={() => setIsLoading(false)}
        onError={handleVideoError}
        className="w-full h-full object-contain"
      />

      {/* Tap/click overlay (video area only, not controls) */}
      <div
        onClick={handleClick}
        onTouchEnd={handleTap}
        className="absolute inset-x-0 top-0 cursor-pointer z-10"
        style={{ bottom: "72px" }}
      />

      {/* Loading spinner */}
      {isLoading && !error && (
        <div className="absolute inset-0 flex items-center justify-center z-10 pointer-events-none">
          <div className="w-10 h-10 border-3 border-white/30 border-t-white rounded-full animate-spin" />
        </div>
      )}

      {/* Skip indicator */}
      {skipAnim.show && (
        <div className={`absolute top-1/2 -translate-y-1/2 z-20 pointer-events-none ${skipAnim.dir === "right" ? "right-6" : "left-6"}`}>
          <div className="bg-black/70 rounded-2xl px-5 py-3 text-white text-sm font-bold flex items-center gap-1 backdrop-blur-sm">
            {skipAnim.dir === "right"
              ? <><ChevronRight className="w-4 h-4" /><ChevronRight className="w-4 h-4 -ml-2" /> +10s</>
              : <><ChevronLeft className="w-4 h-4" /><ChevronLeft className="w-4 h-4 -ml-2" /> -10s</>}
          </div>
        </div>
      )}

      {/* Error overlay */}
      {error && (
        <div className="absolute inset-0 bg-black/90 flex flex-col items-center justify-center p-4 text-center z-30">
          <AlertTriangle className="w-9 h-9 text-amber-400 mb-3" />
          <p className="text-zinc-200 text-sm font-semibold max-w-xs mb-4">{error}</p>
          <div className="flex flex-wrap gap-2 justify-center">
            {onFallbackToSandbox && (
              <button onClick={onFallbackToSandbox} className="px-4 py-2.5 bg-zinc-800 text-white rounded-xl text-sm font-bold border border-zinc-700 active:scale-95 transition-all min-h-[44px]">
                Sandboxed Frame
              </button>
            )}
            <button onClick={handleManualReload} className="px-4 py-2.5 bg-white text-black rounded-xl text-sm font-bold flex items-center gap-1.5 active:scale-95 transition-all min-h-[44px]">
              <RotateCcw className="w-4 h-4" /> Reload
            </button>
          </div>
        </div>
      )}

      {/* Title gradient top */}
      {title && (
        <div className={`absolute top-0 inset-x-0 pt-safe px-4 pt-3 pb-8 bg-gradient-to-b from-black/80 to-transparent z-20 pointer-events-none transition-opacity duration-300 ${showControls ? "opacity-100" : "opacity-0"}`}>
          <p className="text-white text-xs font-semibold truncate drop-shadow">{title}</p>
        </div>
      )}

      {/* Center play button */}
      {!isPlaying && !error && (
        <button
          onClick={togglePlay}
          className="absolute z-20 w-16 h-16 bg-white/90 text-black rounded-full flex items-center justify-center shadow-[0_4px_24px_rgba(0,0,0,0.5)] active:scale-90 transition-all"
        >
          <Play className="w-7 h-7 ml-1 fill-current" />
        </button>
      )}

      {/* Controls bar */}
      <div
        data-controls
        className={`absolute bottom-0 inset-x-0 z-30 pb-safe px-4 pb-3 pt-10 bg-gradient-to-t from-black/95 via-black/60 to-transparent transition-opacity duration-300 flex flex-col gap-2 ${showControls ? "opacity-100" : "opacity-0"}`}
      >
        {/* Seek bar */}
        <div className="flex items-center gap-2 w-full">
          <span className="text-white text-[11px] font-mono whitespace-nowrap tabular-nums">{fmt(currentTime)}</span>
          <div className="relative flex-1 h-5 flex items-center">
            <div className="absolute inset-x-0 h-1 bg-white/20 rounded-full overflow-hidden">
              <div className="h-full bg-white rounded-full transition-all" style={{ width: `${pct}%` }} />
            </div>
            <input
              type="range" min={0} max={duration || 100} value={currentTime}
              onChange={handleSeek}
              className="absolute inset-x-0 w-full h-full opacity-0 cursor-pointer"
              style={{ touchAction: "none" }}
            />
          </div>
          <span className="text-white/60 text-[11px] font-mono whitespace-nowrap tabular-nums">{fmt(duration)}</span>
        </div>

        {/* Button row */}
        <div className="flex items-center justify-between">
          {/* Left: play + volume */}
          <div className="flex items-center gap-1">
            <button onClick={togglePlay} className="p-2.5 text-white active:scale-90 transition-all min-w-[44px] min-h-[44px] flex items-center justify-center">
              {isPlaying ? <Pause className="w-5 h-5 fill-current" /> : <Play className="w-5 h-5 fill-current" />}
            </button>
            <button onClick={toggleMute} className="p-2.5 text-white active:scale-90 transition-all min-w-[44px] min-h-[44px] flex items-center justify-center">
              {isMuted || volume === 0 ? <VolumeX className="w-5 h-5 text-white/50" /> : <Volume2 className="w-5 h-5" />}
            </button>
            {/* Volume slider — desktop only */}
            <input
              type="range" min={0} max={1} step={0.05} value={isMuted ? 0 : volume}
              onChange={handleVolumeChange}
              className="hidden sm:block w-16 h-1 bg-white/20 rounded accent-white cursor-pointer"
            />
          </div>

          {/* Right: speed + quality + fullscreen */}
          <div className="flex items-center gap-1">
            {/* Speed */}
            <div className="relative">
              <button
                onClick={() => { setShowSpeedMenu(v => !v); setShowQualityMenu(false); }}
                className="px-3 py-1 text-[12px] font-bold text-white bg-white/10 rounded-lg min-w-[44px] min-h-[44px] flex items-center justify-center active:scale-90 transition-all"
              >
                {playbackSpeed}x
              </button>
              {showSpeedMenu && (
                <div className="absolute bottom-14 right-0 bg-zinc-900 border border-white/10 rounded-2xl shadow-2xl p-1.5 flex flex-col gap-0.5 min-w-[80px] z-50">
                  {[0.5, 0.75, 1, 1.25, 1.5, 2].map(spd => (
                    <button key={spd} onClick={() => changeSpeed(spd)}
                      className={`px-3 py-2 rounded-xl text-sm text-left transition-all min-h-[40px] ${playbackSpeed === spd ? "bg-white text-black font-bold" : "text-white hover:bg-white/10 active:bg-white/20"}`}>
                      {spd}x
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Quality */}
            {formats.length > 0 && (
              <div className="relative">
                <button
                  onClick={() => { setShowQualityMenu(v => !v); setShowSpeedMenu(false); }}
                  className="p-2.5 text-white active:scale-90 transition-all min-w-[44px] min-h-[44px] flex items-center justify-center"
                >
                  <Settings className="w-5 h-5" />
                </button>
                {showQualityMenu && (
                  <div className="absolute bottom-14 right-0 bg-zinc-900 border border-white/10 rounded-2xl shadow-2xl p-1.5 flex flex-col gap-0.5 min-w-[110px] z-50">
                    {formats.map((f, i) => (
                      <button key={i} onClick={() => { setCurrentSrc(f.url); setShowQualityMenu(false); }}
                        className="px-3 py-2 rounded-xl text-sm text-left text-white hover:bg-white/10 active:bg-white/20 min-h-[40px]">
                        {f.resolution || `Kualitas ${i + 1}`}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Fullscreen */}
            <button
              onClick={toggleFullscreen}
              className="p-2.5 text-white active:scale-90 transition-all min-w-[44px] min-h-[44px] flex items-center justify-center"
            >
              {isFullscreen ? <Minimize className="w-5 h-5" /> : <Maximize className="w-5 h-5" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
