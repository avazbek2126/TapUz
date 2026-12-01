import React from 'react';

export const BrandEmblem: React.FC<{ size?: number; className?: string }> = ({
  size = 46,
  className = '',
}) => (
  <div
    className={`relative flex items-center justify-center rounded-full shrink-0 ${className}`}
    style={{
      width: size,
      height: size,
      background: 'radial-gradient(circle at 35% 30%, #241409 0%, #090605 70%, #050303 100%)',
      boxShadow:
        '0 0 0 2px rgba(255, 148, 25, 0.92), 0 0 18px rgba(255, 118, 0, 0.65), inset 0 0 10px rgba(255, 120, 0, 0.35)',
    }}
  >
    {/* Inner crisp thin ring */}
    <div
      className="absolute rounded-full pointer-events-none"
      style={{
        inset: 4,
        border: '1.25px solid rgba(255, 175, 58, 0.55)',
      }}
    />
    <svg
      width={size * 0.54}
      height={size * 0.54}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="brandBoltGrad" x1="8" y1="2" x2="24" y2="30" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFE169" />
          <stop offset="50%" stopColor="#FF9D18" />
          <stop offset="100%" stopColor="#FF5900" />
        </linearGradient>
      </defs>
      <path
        d="M18.6 3.2L7.8 17.1H15.2L12.9 28.8L24.2 14.3H16.6L18.6 3.2Z"
        fill="#140A04"
        stroke="url(#brandBoltGrad)"
        strokeWidth="2.2"
        strokeLinejoin="round"
        style={{ filter: 'drop-shadow(0 0 5px rgba(255,140,0,0.85))' }}
      />
    </svg>
  </div>
);

export const GoldCoinIcon: React.FC<{ size?: number; className?: string }> = ({
  size = 38,
  className = '',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 48 48"
    fill="none"
    className={`shrink-0 ${className}`}
    aria-hidden="true"
    style={{ filter: 'drop-shadow(0 0 8px rgba(255, 165, 25, 0.48))' }}
  >
    <defs>
      <linearGradient id="coinRim" x1="6" y1="4" x2="42" y2="44" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#FFF2A1" />
        <stop offset="40%" stopColor="#FFBA26" />
        <stop offset="100%" stopColor="#C95F00" />
      </linearGradient>
      <radialGradient id="coinFace" cx="35%" cy="30%" r="72%">
        <stop offset="0%" stopColor="#FFE578" />
        <stop offset="55%" stopColor="#FFA71A" />
        <stop offset="100%" stopColor="#CE5B00" />
      </radialGradient>
      <linearGradient id="coinBolt" x1="18" y1="11" x2="30" y2="37" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#FFF7C2" />
        <stop offset="100%" stopColor="#FFD24C" />
      </linearGradient>
    </defs>
    <circle cx="24" cy="24" r="22" fill="url(#coinRim)" />
    <circle cx="24" cy="24" r="18.2" fill="url(#coinFace)" stroke="#FFE88A" strokeWidth="1" strokeOpacity="0.65" />
    <path
      d="M26.8 11.5L16.2 25.4H23.2L21.1 36.5L31.8 22.6H24.8L26.8 11.5Z"
      fill="url(#coinBolt)"
      stroke="#B34A00"
      strokeWidth="0.9"
      strokeLinejoin="round"
    />
  </svg>
);

export const GlowingBoltIcon: React.FC<{ size?: number; className?: string }> = ({
  size = 24,
  className = '',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 28 28"
    fill="none"
    className={`shrink-0 ${className}`}
    aria-hidden="true"
    style={{ filter: 'drop-shadow(0 0 7px rgba(255, 136, 0, 0.72))' }}
  >
    <defs>
      <linearGradient id="glowBoltFill" x1="7" y1="2" x2="21" y2="26" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#FFE066" />
        <stop offset="55%" stopColor="#FF9B15" />
        <stop offset="100%" stopColor="#FF5E00" />
      </linearGradient>
    </defs>
    <path
      d="M16.2 2.5L6.5 15.2H13.1L11.2 25.5L21.5 12.6H14.8L16.2 2.5Z"
      fill="url(#glowBoltFill)"
      stroke="#FFE999"
      strokeWidth="0.5"
      strokeLinejoin="round"
    />
  </svg>
);

export const TapHandIcon: React.FC<{ size?: number }> = ({ size = 28 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 36 36"
    fill="none"
    className="shrink-0"
    aria-hidden="true"
    style={{ filter: 'drop-shadow(0 0 7px rgba(255, 135, 0, 0.65))' }}
  >
    <defs>
      <linearGradient id="tapHandGrad" x1="8" y1="4" x2="28" y2="33" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#FFE169" />
        <stop offset="50%" stopColor="#FF9E1B" />
        <stop offset="100%" stopColor="#FF6000" />
      </linearGradient>
    </defs>
    {/* Ripple arcs around fingertip */}
    <path
      d="M11 11.5C9.4 9.5 9.6 6.4 11.8 4.8C14 3.2 17.4 3.4 19.2 5.4"
      stroke="#FFB830"
      strokeWidth="1.8"
      strokeLinecap="round"
      opacity="0.85"
    />
    <path
      d="M13.2 9.8C12.3 8.7 12.5 7 13.7 6.2C14.9 5.4 16.5 5.6 17.3 6.7"
      stroke="#FFE27A"
      strokeWidth="1.5"
      strokeLinecap="round"
    />
    {/* Hand silhouette */}
    <path
      d="M15.4 9.2C15.4 8 16.4 7 17.6 7C18.8 7 19.8 8 19.8 9.2V17.2H20.4C21.5 17.2 22.4 18.1 22.4 19.2V19.6H23.1C24.2 19.6 25.1 20.5 25.1 21.6V22.1H25.7C26.7 22.1 27.6 23 27.6 24V26.4C27.6 29.8 24.9 32.5 21.5 32.5H17.2C14.7 32.5 12.5 31.1 11.4 28.9L8.9 23.8C8.3 22.6 8.8 21.1 10 20.5C11.1 19.9 12.5 20.3 13.2 21.4L15.4 24.4V9.2Z"
      fill="url(#tapHandGrad)"
    />
  </svg>
);

export const ChevronCluster: React.FC<{ direction: 'left' | 'right' }> = ({ direction }) => {
  const isLeft = direction === 'left';
  return (
    <div
      className={`flex items-center ${isLeft ? '' : 'rotate-180'} select-none pointer-events-none`}
      aria-hidden="true"
    >
      {[0.38, 0.68, 1].map((opacity, i) => (
        <svg
          key={i}
          width="11"
          height="16"
          viewBox="0 0 12 18"
          fill="none"
          className="-mx-0.5"
          style={{ opacity }}
        >
          <path
            d="M9.5 2.5L3 9L9.5 15.5"
            stroke="#FF9A1F"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ))}
    </div>
  );
};
