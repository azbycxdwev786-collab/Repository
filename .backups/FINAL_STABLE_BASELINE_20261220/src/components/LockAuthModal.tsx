import { useCallback, useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  Film,
  Image as ImageIcon,
  ShieldCheck,
  X,
} from "lucide-react";
import type { LockScope, ScopeLockConfig } from "../types/app";

const SCOPE_STYLES: Record<
  LockScope,
  {
    title: string;
    icon: typeof ShieldCheck;
    glow: string;
    badgeBg: string;
    ringColor: string;
    lineStart: string;
    lineEnd: string;
  }
> = {
  app: {
    title: "App Lock",
    icon: ShieldCheck,
    glow: "from-[#00E676]/25 via-cyan-500/10 to-transparent",
    badgeBg: "from-[#00E676] to-[#00BFA5] text-[#04140D]",
    ringColor: "ring-[#00E676]/40",
    lineStart: "#00F580",
    lineEnd: "#06B6D4",
  },
  video: {
    title: "Video Lock",
    icon: Film,
    glow: "from-amber-400/25 via-orange-500/10 to-transparent",
    badgeBg: "from-amber-400 to-orange-500 text-[#1A0E02]",
    ringColor: "ring-amber-400/40",
    lineStart: "#FBBF24",
    lineEnd: "#F97316",
  },
  picture: {
    title: "Picture Lock",
    icon: ImageIcon,
    glow: "from-sky-400/25 via-indigo-500/10 to-transparent",
    badgeBg: "from-sky-400 to-indigo-500 text-[#051024]",
    ringColor: "ring-sky-400/40",
    lineStart: "#38BDF8",
    lineEnd: "#818CF8",
  },
};

function FullScreenPatternPad({
  lineStart,
  lineEnd,
  errorFlash,
  successFlash,
  onComplete,
}: {
  lineStart: string;
  lineEnd: string;
  errorFlash?: boolean;
  successFlash?: boolean;
  onComplete: (patternCode: string) => void;
}) {
  const padRef = useRef<HTMLDivElement | null>(null);
  const [activeDots, setActiveDots] = useState<number[]>([]);
  const [pointerPt, setPointerPt] = useState<{ x: number; y: number } | null>(null);
  const draggingRef = useRef(false);
  const dotsRef = useRef<number[]>([]);

  const dotCenter = (idx: number) => {
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    return {
      x: (col * 2 + 1) * (100 / 6),
      y: (row * 2 + 1) * (100 / 6),
    };
  };

  const hitDot = useCallback((clientX: number, clientY: number) => {
    const el = padRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const px = ((clientX - rect.left) / Math.max(1, rect.width)) * 100;
    const py = ((clientY - rect.top) / Math.max(1, rect.height)) * 100;
    setPointerPt({
      x: Math.max(0, Math.min(100, px)),
      y: Math.max(0, Math.min(100, py)),
    });

    for (let i = 0; i < 9; i++) {
      const c = dotCenter(i);
      if (Math.hypot(px - c.x, py - c.y) <= 11.5) {
        return i;
      }
    }
    return null;
  }, []);

  const pushDot = useCallback((dot: number | null) => {
    if (dot === null) return;
    if (!dotsRef.current.includes(dot)) {
      dotsRef.current = [...dotsRef.current, dot];
      setActiveDots(dotsRef.current);
    }
  }, []);

  const finishDrag = useCallback(() => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setPointerPt(null);
    const chosen = [...dotsRef.current];
    dotsRef.current = [];
    setTimeout(() => setActiveDots([]), 220);
    if (chosen.length >= 1) {
      onComplete(chosen.join("-"));
    }
  }, [onComplete]);

  const gradId = `patGrad_${lineStart.replace("#", "")}`;
  const activeStroke = errorFlash ? "#EF4444" : successFlash ? "#00F580" : `url(#${gradId})`;

  return (
    <div
      ref={padRef}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        draggingRef.current = true;
        dotsRef.current = [];
        setActiveDots([]);
        pushDot(hitDot(e.clientX, e.clientY));
      }}
      onPointerMove={(e) => {
        if (!draggingRef.current) return;
        pushDot(hitDot(e.clientX, e.clientY));
      }}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      className="relative w-72 h-72 sm:w-80 sm:h-80 touch-none select-none cursor-crosshair"
    >
      <svg viewBox="0 0 100 100" className="absolute inset-0 w-full h-full pointer-events-none">
        <defs>
          <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor={lineStart} />
            <stop offset="100%" stopColor={lineEnd} />
          </linearGradient>
        </defs>
        {activeDots.map((dot, idx) => {
          if (idx === 0) return null;
          const a = dotCenter(activeDots[idx - 1]);
          const b = dotCenter(dot);
          return (
            <line
              key={`${activeDots[idx - 1]}-${dot}`}
              x1={a.x}
              y1={a.y}
              x2={b.x}
              y2={b.y}
              stroke={activeStroke}
              strokeWidth="2.6"
              strokeLinecap="round"
            />
          );
        })}
        {draggingRef.current && activeDots.length > 0 && pointerPt && (
          <line
            x1={dotCenter(activeDots[activeDots.length - 1]).x}
            y1={dotCenter(activeDots[activeDots.length - 1]).y}
            x2={pointerPt.x}
            y2={pointerPt.y}
            stroke={activeStroke}
            strokeOpacity="0.5"
            strokeWidth="2"
            strokeLinecap="round"
          />
        )}
      </svg>

      <div className="grid grid-cols-3 grid-rows-3 w-full h-full">
        {Array.from({ length: 9 }, (_, i) => {
          const active = activeDots.includes(i);
          return (
            <div key={i} className="flex items-center justify-center">
              <div
                className={`w-12 h-12 rounded-full flex items-center justify-center transition-all duration-150 ${
                  active
                    ? errorFlash
                      ? "bg-red-500/25 ring-2 ring-red-400 scale-105"
                      : "bg-white/15 ring-2 ring-[#00F580] scale-105 shadow-[0_0_24px_rgba(0,245,128,0.4)]"
                    : "bg-white/[0.04] hover:bg-white/[0.08]"
                }`}
              >
                <div
                  className={`w-3.5 h-3.5 rounded-full transition-transform duration-150 ${
                    active
                      ? errorFlash
                        ? "bg-red-400 scale-125"
                        : "bg-[#00F580] scale-125"
                      : "bg-slate-400/80"
                  }`}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface LockAuthModalProps {
  open: boolean;
  scope: LockScope;
  mode: "setup" | "verify" | "change";
  existingConfig?: ScopeLockConfig;
  actionTitle?: string;
  actionSubtitle?: string;
  onClose?: () => void;
  allowClose?: boolean;
  onSaveConfig: (scope: LockScope, config: ScopeLockConfig) => void;
  onVerified: () => void;
}

export function LockAuthModal({
  open,
  scope,
  mode,
  existingConfig,
  actionTitle,
  onClose,
  allowClose = true,
  onSaveConfig,
  onVerified,
}: LockAuthModalProps) {
  const style = SCOPE_STYLES[scope];
  const ScopeIcon = style.icon;
  const hasPattern = Boolean(existingConfig && existingConfig.method === "pattern");

  const [phase, setPhase] = useState<"verify_old" | "create" | "confirm" | "verify">(
    mode === "setup" || !hasPattern ? "create" : mode === "change" ? "verify_old" : "verify"
  );
  const [firstPattern, setFirstPattern] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [errorFlash, setErrorFlash] = useState(false);
  const [successFlash, setSuccessFlash] = useState(false);

  useEffect(() => {
    if (!open) return;
    const validPattern = Boolean(existingConfig && existingConfig.method === "pattern");
    setPhase(
      mode === "setup" || !validPattern
        ? "create"
        : mode === "change"
        ? "verify_old"
        : "verify"
    );
    setFirstPattern("");
    setErrorMsg("");
    setErrorFlash(false);
    setSuccessFlash(false);
  }, [open, scope, mode, existingConfig]);

  if (!open) return null;

  const triggerError = (msg: string) => {
    setErrorMsg(msg);
    setErrorFlash(true);
    setTimeout(() => setErrorFlash(false), 500);
  };

  const handlePatternComplete = (pattern: string) => {
    const dotsCount = pattern.split("-").filter(Boolean).length;

    if (phase === "create") {
      if (dotsCount < 4) {
        triggerError("4+ dots");
        return;
      }
      setErrorMsg("");
      setFirstPattern(pattern);
      setPhase("confirm");
      return;
    }

    if (phase === "confirm") {
      if (pattern !== firstPattern) {
        triggerError("Pattern did not match");
        return;
      }
      setErrorMsg("");
      setSuccessFlash(true);
      onSaveConfig(scope, {
        method: "pattern",
        secret: pattern,
        updatedAt: new Date().toISOString(),
      });
      setTimeout(() => {
        setSuccessFlash(false);
        onVerified();
      }, 220);
      return;
    }

    if (!existingConfig) return;
    if (pattern === existingConfig.secret) {
      setErrorMsg("");
      setSuccessFlash(true);
      setTimeout(() => {
        setSuccessFlash(false);
        if (phase === "verify_old") {
          setPhase("create");
        } else {
          onVerified();
        }
      }, 200);
    } else {
      triggerError("Wrong pattern");
    }
  };

  const heading =
    actionTitle ||
    (phase === "verify_old"
      ? "Draw Current Pattern"
      : phase === "create"
      ? "Draw New Pattern"
      : phase === "confirm"
      ? "Confirm Pattern"
      : style.title);

  return (
    <div className="fixed inset-0 z-50 bg-[#05070C] flex flex-col items-center justify-between px-6 py-8 overflow-hidden select-none">
      {/* Full-Screen 4K Ambient Glow */}
      <div
        className={`pointer-events-none absolute inset-0 bg-radial bg-gradient-to-b ${style.glow}`}
      />
      <div className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[420px] h-[420px] rounded-full bg-[#00E676]/10 blur-[110px]" />

      {/* Top Strip: Close button only */}
      <div className="relative z-10 w-full max-w-md flex items-center justify-between">
        <span className="text-xs font-bold uppercase tracking-widest text-slate-400">
          {style.title}
        </span>
        {allowClose && onClose ? (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="w-10 h-10 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-white cursor-pointer transition"
          >
            <X className="w-5 h-5" />
          </button>
        ) : (
          <div className="w-10 h-10" />
        )}
      </div>

      {/* Center Fullscreen Lock Stage */}
      <div className="relative z-10 flex flex-col items-center justify-center gap-6 my-auto">
        <div
          className={`w-16 h-16 rounded-2xl bg-gradient-to-br ${style.badgeBg} flex items-center justify-center shadow-[0_12px_36px_rgba(0,0,0,0.6)]`}
        >
          <ScopeIcon className="w-8 h-8" />
        </div>

        <div className="text-center space-y-2">
          <h2 className="text-2xl font-bold tracking-tight text-white">{heading}</h2>
          <div className="h-5 flex items-center justify-center">
            {errorMsg ? (
              <span className="text-xs font-semibold text-red-400">{errorMsg}</span>
            ) : successFlash ? (
              <span className="text-xs font-semibold text-[#00F580] flex items-center gap-1">
                <CheckCircle2 className="w-4 h-4" />
                <span>Unlocked</span>
              </span>
            ) : null}
          </div>
        </div>

        <FullScreenPatternPad
          lineStart={style.lineStart}
          lineEnd={style.lineEnd}
          errorFlash={errorFlash}
          successFlash={successFlash}
          onComplete={handlePatternComplete}
        />
      </div>

      {/* Bottom Action */}
      <div className="relative z-10 h-8 flex items-center justify-center">
        {phase === "confirm" && (
          <button
            type="button"
            onClick={() => {
              setPhase("create");
              setFirstPattern("");
              setErrorMsg("");
            }}
            className="text-xs font-semibold text-slate-400 hover:text-white cursor-pointer"
          >
            Reset Pattern
          </button>
        )}
      </div>
    </div>
  );
}
