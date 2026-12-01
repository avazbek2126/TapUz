import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronCluster, TapHandIcon } from './Icons';

interface FloatingTap {
  id: number;
  x: number;
  y: number;
  value: number;
}

interface CoinStageProps {
  tapPower: number;
  isLowEnergy: boolean;
  animationsEnabled: boolean;
  onTap: () => boolean;
}

/**
 * Memoized Enlarged 3D Obsidian & Molten-Gold Lightning TAP Coin SVG.
 * Uses layered glowing orange & golden neon concentric rings, dual futuristic
 * orbital swooshes, and crisp lightweight gradients (zero expensive SVG blur
 * filters) so mobile Telegram WebViews stay silky smooth at 60fps.
 */
const CoinArtwork = React.memo(({ animationsEnabled }: { animationsEnabled: boolean }) => (
  <svg
    viewBox="0 0 400 360"
    className="w-full h-full overflow-visible"
    fill="none"
    aria-hidden="true"
  >
    <defs>
      {/* Molten golden rim gradient */}
      <linearGradient id="coinGoldEdge" x1="72" y1="44" x2="320" y2="312" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#FFF5B8" />
        <stop offset="26%" stopColor="#FFBF36" />
        <stop offset="58%" stopColor="#FF7A00" />
        <stop offset="86%" stopColor="#FFC84A" />
        <stop offset="100%" stopColor="#FFF2A6" />
      </linearGradient>

      {/* 3D Extruded thickness rim */}
      <linearGradient id="coinExtrude" x1="196" y1="36" x2="322" y2="306" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#FFE680" />
        <stop offset="32%" stopColor="#FF960E" />
        <stop offset="64%" stopColor="#E65200" />
        <stop offset="86%" stopColor="#FFB82E" />
        <stop offset="100%" stopColor="#FFF5B8" />
      </linearGradient>

      {/* Radiant neon aura halo behind coin */}
      <radialGradient id="coinUnderHalo" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor="#FF9500" stopOpacity="0.46" />
        <stop offset="48%" stopColor="#FF6B00" stopOpacity="0.22" />
        <stop offset="76%" stopColor="#E64A00" stopOpacity="0.07" />
        <stop offset="100%" stopColor="#FF6B00" stopOpacity="0" />
      </radialGradient>

      {/* Outer neon ring stroke gradient */}
      <linearGradient id="neonRingOuter" x1="34" y1="34" x2="366" y2="326" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#FFE066" stopOpacity="0.95" />
        <stop offset="35%" stopColor="#FF8800" stopOpacity="0.82" />
        <stop offset="70%" stopColor="#FF5500" stopOpacity="0.45" />
        <stop offset="100%" stopColor="#FFD24D" stopOpacity="0.95" />
      </linearGradient>

      {/* Glossy obsidian coin face */}
      <radialGradient id="obsidianFace" cx="38%" cy="30%" r="74%">
        <stop offset="0%" stopColor="#2F251D" />
        <stop offset="36%" stopColor="#130E0B" />
        <stop offset="74%" stopColor="#070504" />
        <stop offset="100%" stopColor="#1E1108" />
      </radialGradient>

      {/* Specular reflection streak across upper-left of obsidian face */}
      <linearGradient id="obsidianSheen" x1="100" y1="62" x2="275" y2="256" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.18" />
        <stop offset="38%" stopColor="#FFD080" stopOpacity="0.07" />
        <stop offset="56%" stopColor="#000000" stopOpacity="0" />
        <stop offset="100%" stopColor="#FF8800" stopOpacity="0.16" />
      </linearGradient>

      {/* Recessed inner gold neon ring */}
      <linearGradient id="innerRingGrad" x1="105" y1="66" x2="288" y2="288" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#C97422" stopOpacity="0.82" />
        <stop offset="44%" stopColor="#FFE787" />
        <stop offset="78%" stopColor="#FF7A00" />
        <stop offset="100%" stopColor="#943E09" stopOpacity="0.9" />
      </linearGradient>

      {/* Center lightning bolt molten stroke */}
      <linearGradient id="boltMoltenStroke" x1="150" y1="92" x2="245" y2="264" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#FFF6BA" />
        <stop offset="32%" stopColor="#FFBE30" />
        <stop offset="70%" stopColor="#FF6B00" />
        <stop offset="100%" stopColor="#FFE473" />
      </linearGradient>

      {/* Lightning core warm sheen */}
      <linearGradient id="boltCoreFill" x1="168" y1="106" x2="228" y2="244" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#241509" />
        <stop offset="50%" stopColor="#120A05" />
        <stop offset="100%" stopColor="#1D0F06" />
      </linearGradient>

      {/* Orbital swoosh gradient */}
      <linearGradient id="orbitGold" x1="16" y1="265" x2="384" y2="95" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#FF6A00" stopOpacity="0.28" />
        <stop offset="22%" stopColor="#FFBA30" />
        <stop offset="50%" stopColor="#FFF7BD" />
        <stop offset="78%" stopColor="#FF860A" />
        <stop offset="100%" stopColor="#FF5500" stopOpacity="0.24" />
      </linearGradient>
    </defs>

    {/* RADIANT AMBIENT NEON HALO BEHIND COIN */}
    <ellipse cx="200" cy="180" rx="176" ry="172" fill="url(#coinUnderHalo)" />

    {/* CONCENTRIC GLOWING ORANGE & GOLDEN NEON RINGS */}
    {/* Outer soft neon orange glow track */}
    <circle
      cx="200"
      cy="180"
      r="164"
      stroke="#FF7B00"
      strokeWidth="9"
      strokeOpacity="0.14"
    />
    <circle
      cx="200"
      cy="180"
      r="164"
      stroke="url(#neonRingOuter)"
      strokeWidth="1.6"
      strokeOpacity="0.72"
    />

    {/* Mid luminous golden neon halo ring */}
    <circle
      cx="200"
      cy="180"
      r="148"
      stroke="#FF9914"
      strokeWidth="12"
      strokeOpacity="0.18"
    />
    <circle
      cx="200"
      cy="180"
      r="148"
      stroke="url(#neonRingOuter)"
      strokeWidth="2.8"
      strokeOpacity="0.92"
    />

    {/* Futuristic subtle tick/arc ring */}
    <circle
      cx="200"
      cy="180"
      r="138"
      stroke="#FFD45C"
      strokeWidth="1.2"
      strokeOpacity="0.48"
      strokeDasharray="24 14 6 14"
      strokeLinecap="round"
    />

    {/* BACK HALF OF DUAL FUTURISTIC ORBITAL RINGS (behind coin) */}
    <g
      className={animationsEnabled ? 'animate-orbit-pulse' : undefined}
      transform="rotate(-22 200 180)"
    >
      <path
        d="M 10 180 A 190 56 0 0 1 390 180"
        stroke="url(#orbitGold)"
        strokeWidth="2.4"
        strokeOpacity="0.6"
        strokeLinecap="round"
      />
      <path
        d="M 28 180 A 172 46 0 0 1 372 180"
        stroke="#FF8A00"
        strokeWidth="11"
        strokeOpacity="0.22"
        strokeLinecap="round"
      />
      <path
        d="M 28 180 A 172 46 0 0 1 372 180"
        stroke="url(#orbitGold)"
        strokeWidth="4.4"
        strokeLinecap="round"
      />
    </g>

    {/* Secondary counter-angled faint energy orbit (back) */}
    <g
      className={animationsEnabled ? 'animate-orbit-pulse' : undefined}
      transform="rotate(18 200 180)"
    >
      <path
        d="M 24 180 A 176 48 0 0 1 376 180"
        stroke="#FFB52E"
        strokeWidth="1.8"
        strokeOpacity="0.34"
        strokeLinecap="round"
      />
    </g>

    {/* 3D EXTRUDED GOLD COIN THICKNESS (significantly larger) */}
    <ellipse cx="209" cy="184" rx="122" ry="126" fill="url(#coinExtrude)" />

    {/* Dark metallic groove along extruded side edge */}
    <ellipse
      cx="205"
      cy="182"
      rx="121"
      ry="125"
      fill="#1A0C05"
      stroke="url(#coinGoldEdge)"
      strokeWidth="5"
    />

    {/* MAIN FRONT OBSIDIAN COIN FACE */}
    <ellipse
      cx="196"
      cy="179"
      rx="118"
      ry="122"
      fill="url(#obsidianFace)"
      stroke="url(#coinGoldEdge)"
      strokeWidth="5.2"
    />

    {/* Specular gloss reflection on obsidian face */}
    <ellipse cx="196" cy="179" rx="113" ry="117" fill="url(#obsidianSheen)" />

    {/* Recessed dark bevel ring */}
    <ellipse
      cx="196"
      cy="179"
      rx="97"
      ry="100"
      fill="none"
      stroke="#040303"
      strokeWidth="9.5"
    />

    {/* Inner glowing gold neon ring (soft underlay + crisp bright rim) */}
    <ellipse
      cx="196"
      cy="179"
      rx="93"
      ry="96"
      fill="none"
      stroke="#FF8A00"
      strokeWidth="10"
      strokeOpacity="0.26"
    />
    <ellipse
      cx="196"
      cy="179"
      rx="93"
      ry="96"
      fill="none"
      stroke="url(#innerRingGrad)"
      strokeWidth="3.8"
    />
    <ellipse
      cx="196"
      cy="179"
      rx="93"
      ry="96"
      fill="none"
      stroke="#FFF3AE"
      strokeWidth="1"
      strokeOpacity="0.65"
    />

    {/* Inner recessed center cavity */}
    <ellipse cx="196" cy="179" rx="87" ry="90" fill="#080504" fillOpacity="0.68" />

    {/* SCULPTED OBSIDIAN & MOLTEN-GOLD LIGHTNING BOLT (enlarged & crisp) */}
    <g transform="translate(196, 179) scale(1.24)">
      {/* Deep drop shadow */}
      <path
        d="M 10 -50 L -36 7 H -2 L -16 52 L 38 -8 H 3 L 10 -50 Z"
        transform="translate(4.5, 5.5)"
        fill="#000000"
        fillOpacity="0.88"
      />
      {/* Warm orange neon under-glow stroke */}
      <path
        d="M 10 -50 L -36 7 H -2 L -16 52 L 38 -8 H 3 L 10 -50 Z"
        fill="none"
        stroke="#FF7B00"
        strokeWidth="11.5"
        strokeOpacity="0.28"
        strokeLinejoin="round"
      />
      {/* Main molten gold outline + obsidian body */}
      <path
        d="M 10 -50 L -36 7 H -2 L -16 52 L 38 -8 H 3 L 10 -50 Z"
        fill="url(#boltCoreFill)"
        stroke="url(#boltMoltenStroke)"
        strokeWidth="4.6"
        strokeLinejoin="round"
      />
      {/* Crisp sunlit specular edge highlight */}
      <path
        d="M 10 -50 L -36 7 H -2 L -16 52 L 38 -8 H 3 L 10 -50 Z"
        fill="none"
        stroke="#FFF7C4"
        strokeWidth="1.25"
        strokeLinejoin="round"
        strokeOpacity="0.9"
      />
    </g>

    {/* FRONT HALF OF ORBITAL RINGS (sweeping across lower coin) */}
    <g
      className={animationsEnabled ? 'animate-orbit-pulse' : undefined}
      transform="rotate(-22 200 180)"
    >
      <path
        d="M 28 180 A 172 46 0 0 0 132 222"
        stroke="#FF8A00"
        strokeWidth="11"
        strokeOpacity="0.26"
        strokeLinecap="round"
      />
      <path
        d="M 28 180 A 172 46 0 0 0 132 222"
        stroke="url(#orbitGold)"
        strokeWidth="4.6"
        strokeLinecap="round"
      />
      <path
        d="M 28 180 A 172 46 0 0 0 112 218"
        stroke="#FFF7C2"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      <path
        d="M 286 218 A 172 46 0 0 0 372 180"
        stroke="url(#orbitGold)"
        strokeWidth="4"
        strokeLinecap="round"
      />
    </g>

    {/* Luminous orbital spark accents */}
    <circle cx="54" cy="126" r="3" fill="#FFE88A" />
    <circle cx="54" cy="126" r="7" fill="#FF981A" fillOpacity="0.32" />
    <circle cx="348" cy="236" r="2.6" fill="#FFE88A" />
    <circle cx="348" cy="236" r="6.5" fill="#FF8C00" fillOpacity="0.3" />
    <circle cx="332" cy="76" r="2" fill="#FFD166" fillOpacity="0.85" />
    <circle cx="72" cy="282" r="2.2" fill="#FFAE34" fillOpacity="0.8" />
  </svg>
));

CoinArtwork.displayName = 'CoinArtwork';

export const CoinStage: React.FC<CoinStageProps> = React.memo(
  ({ tapPower, isLowEnergy, animationsEnabled, onTap }) => {
    const stageRef = useRef<HTMLDivElement | null>(null);
    const nextId = useRef(1);
    const tiltTimer = useRef<number | null>(null);
    const shakeTimer = useRef<number | null>(null);
    const floaterTimers = useRef<Set<number>>(new Set());

    const [tilt, setTilt] = useState({ rx: 0, ry: 0, scale: 1 });
    const [pulseKey, setPulseKey] = useState(0);
    const [floatingTaps, setFloatingTaps] = useState<FloatingTap[]>([]);
    const [noEnergyShake, setNoEnergyShake] = useState(false);

    useEffect(() => {
      return () => {
        if (tiltTimer.current) window.clearTimeout(tiltTimer.current);
        if (shakeTimer.current) window.clearTimeout(shakeTimer.current);
        floaterTimers.current.forEach((id) => window.clearTimeout(id));
        floaterTimers.current.clear();
      };
    }, []);

    const triggerTapFeedback = useCallback(
      (clientX: number, clientY: number) => {
        const container = stageRef.current;
        if (!container) return;

        const rect = container.getBoundingClientRect();
        const relX = clientX - rect.left;
        const relY = clientY - rect.top;

        const didEarn = onTap();

        if (!didEarn) {
          setNoEnergyShake(true);
          if (shakeTimer.current) window.clearTimeout(shakeTimer.current);
          shakeTimer.current = window.setTimeout(() => setNoEnergyShake(false), 260);
          return;
        }

        // Fast, lightweight compositor-only press & subtle 3D tilt (settles in <=105ms)
        const nx = (relX / rect.width - 0.5) * 2;
        const ny = (relY / rect.height - 0.5) * 2;
        setTilt({
          rx: Math.max(-10, Math.min(10, -ny * 9)),
          ry: Math.max(-10, Math.min(10, nx * 9)),
          scale: 0.945,
        });

        if (tiltTimer.current) {
          window.clearTimeout(tiltTimer.current);
        }
        tiltTimer.current = window.setTimeout(() => {
          setTilt({ rx: 0, ry: 0, scale: 1 });
        }, 100);

        if (!animationsEnabled) return;

        setPulseKey((k) => k + 1);

        // Capped pool of at most 6 floating +N indicators for zero DOM bloat on older phones
        const tapId = nextId.current++;
        setFloatingTaps((prev) => [
          ...prev.slice(-5),
          { id: tapId, x: relX, y: relY - 14, value: tapPower },
        ]);

        const timerId = window.setTimeout(() => {
          floaterTimers.current.delete(timerId);
          setFloatingTaps((prev) => prev.filter((item) => item.id !== tapId));
        }, 620);
        floaterTimers.current.add(timerId);
      },
      [animationsEnabled, onTap, tapPower],
    );

    const handlePointerDown = useCallback(
      (e: React.PointerEvent<HTMLButtonElement>) => {
        e.preventDefault();
        triggerTapFeedback(e.clientX, e.clientY);
      },
      [triggerTapFeedback],
    );

    const handleKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLButtonElement>) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          const rect = stageRef.current?.getBoundingClientRect();
          if (rect) {
            triggerTapFeedback(rect.left + rect.width / 2, rect.top + rect.height / 2);
          }
        }
      },
      [triggerTapFeedback],
    );

    return (
      <section
        ref={stageRef}
        className="relative flex-1 flex flex-col items-center justify-center py-2 sm:py-3 select-none overflow-visible min-h-[395px]"
        aria-label="TapCoin bosish maydoni"
      >
        {/* Atmospheric fiery golden-orange nebula backdrop */}
        <div
          className={`pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[390px] h-[390px] rounded-full ${
            animationsEnabled ? 'animate-neon-breathe' : ''
          }`}
          style={{
            background:
              'radial-gradient(circle at 50% 50%, rgba(255, 130, 0, 0.36) 0%, rgba(215, 78, 0, 0.16) 40%, rgba(15, 7, 3, 0) 72%)',
          }}
        />

        {/* Subtle futuristic rotating outer neon energy arcs */}
        <div
          className={`pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[min(90vw,366px)] aspect-square rounded-full flex items-center justify-center`}
          aria-hidden="true"
        >
          <div
            className={`w-full h-full rounded-full border border-amber-500/20 ${
              animationsEnabled ? 'animate-ring-spin-slow' : ''
            }`}
            style={{
              boxShadow:
                '0 0 38px -8px rgba(255, 128, 0, 0.38), inset 0 0 28px -8px rgba(255, 160, 30, 0.25)',
              borderTopColor: 'rgba(255, 210, 82, 0.72)',
              borderRightColor: 'rgba(255, 122, 0, 0.4)',
              borderBottomColor: 'rgba(255, 140, 20, 0.12)',
              borderLeftColor: 'rgba(255, 180, 45, 0.5)',
            }}
          />
        </div>

        <div
          className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[min(81vw,330px)] aspect-square rounded-full flex items-center justify-center"
          aria-hidden="true"
        >
          <div
            className={`w-full h-full rounded-full border border-dashed border-orange-400/25 ${
              animationsEnabled ? 'animate-ring-spin-reverse' : ''
            }`}
          />
        </div>

        {/* Diagonal framing stage light rays & floor neon ripples */}
        <svg
          className="pointer-events-none absolute inset-x-0 bottom-2 w-full h-[146px] overflow-visible"
          viewBox="0 0 420 146"
          fill="none"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="beamL" x1="0" y1="0" x2="90" y2="124" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFA426" stopOpacity="0.88" />
              <stop offset="100%" stopColor="#FF5900" stopOpacity="0" />
            </linearGradient>
            <linearGradient id="beamR" x1="420" y1="0" x2="330" y2="124" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFA426" stopOpacity="0.88" />
              <stop offset="100%" stopColor="#FF5900" stopOpacity="0" />
            </linearGradient>
            <radialGradient id="floorGlow" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#FF9D1A" stopOpacity="0.48" />
              <stop offset="55%" stopColor="#FF6200" stopOpacity="0.16" />
              <stop offset="100%" stopColor="#000000" stopOpacity="0" />
            </radialGradient>
          </defs>

          <line x1="-10" y1="10" x2="64" y2="108" stroke="url(#beamL)" strokeWidth="2.2" />
          <line x1="430" y1="10" x2="356" y2="108" stroke="url(#beamR)" strokeWidth="2.2" />

          <ellipse cx="210" cy="112" rx="212" ry="38" fill="url(#floorGlow)" />
          <ellipse cx="210" cy="114" rx="200" ry="30" stroke="#FF7B00" strokeWidth="1.4" strokeOpacity="0.72" />
          <ellipse cx="210" cy="114" rx="158" ry="22" stroke="#FF9B1A" strokeWidth="1.2" strokeOpacity="0.58" />
          <ellipse cx="210" cy="114" rx="116" ry="15" stroke="#FFB833" strokeWidth="1.1" strokeOpacity="0.55" />
          <ellipse cx="210" cy="114" rx="74" ry="9.5" stroke="#FFD666" strokeWidth="1" strokeOpacity="0.52" />
        </svg>

        {/* Top glowing "+N TapCoin" reward indicator */}
        <div className="relative z-20 flex items-center gap-2 mb-1">
          <svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true" className="opacity-95">
            <path
              d="M10 1L11.4 8.6L19 10L11.4 11.4L10 19L8.6 11.4L1 10L8.6 8.6L10 1Z"
              fill="#FFD266"
            />
          </svg>
          <span className="font-display text-[25px] font-bold tracking-tight text-gold-glow tabular-nums">
            +{tapPower} TapCoin
          </span>
          <svg width="11" height="11" viewBox="0 0 20 20" fill="none" aria-hidden="true" className="opacity-80">
            <path
              d="M10 1L11.4 8.6L19 10L11.4 11.4L10 19L8.6 11.4L1 10L8.6 8.6L10 1Z"
              fill="#FFB02E"
            />
          </svg>
        </div>

        {/* Enlarged Interactive 3D Lightning TAP Coin Button (entire coin & inner neon ring area clickable) */}
        <div className="relative z-10 flex items-center justify-center my-1" style={{ perspective: '1000px' }}>
          {/* Lightweight Compositor-Only Tap Shockwave Ring */}
          {pulseKey > 0 && animationsEnabled && (
            <div
              key={pulseKey}
              className="pointer-events-none absolute w-[min(78vw,310px)] h-[min(78vw,310px)] rounded-full border-2 border-amber-400/80 animate-tap-ripple"
            />
          )}

          <button
            type="button"
            onPointerDown={handlePointerDown}
            onKeyDown={handleKeyDown}
            aria-label={`TapCoin tangasini bosing. Har bosishda +${tapPower} TapCoin`}
            className={`relative group w-[min(88vw,364px)] h-[min(80vw,328px)] flex items-center justify-center cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/75 rounded-full touch-manipulation ${
              noEnergyShake ? 'translate-x-1' : ''
            }`}
            style={{
              transform: `rotateX(${tilt.rx}deg) rotateY(${tilt.ry}deg) scale(${tilt.scale})`,
              transition: 'transform 95ms cubic-bezier(0.16, 1, 0.3, 1)',
              willChange: 'transform',
            }}
          >
            <CoinArtwork animationsEnabled={animationsEnabled} />
          </button>
        </div>

        {/* Floating +N TapCoin Numbers (capped & compositor-only) */}
        {floatingTaps.map((item) => (
          <div
            key={item.id}
            className="pointer-events-none absolute z-30 font-display text-3xl font-extrabold text-amber-300 animate-float-up tabular-nums"
            style={{
              left: item.x,
              top: item.y,
            }}
          >
            +{item.value}
          </div>
        ))}

        {/* Bottom Prompt: <<< [Hand Icon] Ishlash uchun bosing >>> */}
        <div className="relative z-20 flex items-center justify-center gap-4 mt-1">
          <ChevronCluster direction="left" />
          <div className="flex items-center gap-2">
            <TapHandIcon size={25} />
            <span
              className={`font-display text-[18px] font-bold tracking-tight transition-colors ${
                isLowEnergy ? 'text-amber-300/90' : 'text-white'
              }`}
            >
              {isLowEnergy ? 'Energiya tiklanmoqda...' : 'Ishlash uchun bosing'}
            </span>
          </div>
          <ChevronCluster direction="right" />
        </div>
      </section>
    );
  },
);

CoinStage.displayName = 'CoinStage';
