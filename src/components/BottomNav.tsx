import React from 'react';
import { ClipboardCheck, Home, User, Users } from 'lucide-react';
import { TabId } from '../types';

interface BottomNavProps {
  activeTab: TabId;
  onSelectTab: (tab: TabId) => void;
  onCenterTap: () => void;
  pendingTasksCount: number;
}

export const BottomNav: React.FC<BottomNavProps> = ({
  activeTab,
  onSelectTab,
  onCenterTap,
  pendingTasksCount,
}) => {
  const renderNavItem = (
    id: TabId,
    label: string,
    Icon: React.ComponentType<{ className?: string; strokeWidth?: number }>,
    badgeCount?: number,
  ) => {
    const isActive = activeTab === id;
    return (
      <button
        type="button"
        onClick={() => onSelectTab(id)}
        aria-current={isActive ? 'page' : undefined}
        className={`relative flex flex-col items-center justify-center min-h-[54px] px-1.5 rounded-[22px] transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 ${
          isActive
            ? 'tapuz-nav-active-pill text-amber-400'
            : 'text-stone-400 hover:text-stone-200'
        }`}
      >
        <div className="relative">
          <Icon
            className={`w-[21px] h-[21px] transition-colors ${
              isActive
                ? 'text-amber-400 drop-shadow-[0_0_8px_rgba(255,155,20,0.85)]'
                : 'text-stone-400'
            }`}
            strokeWidth={isActive ? 2.2 : 1.8}
          />
          {badgeCount && badgeCount > 0 && !isActive ? (
            <span className="absolute -top-1 -right-2 min-w-[15px] h-[15px] px-1 rounded-full bg-amber-500 text-[#090605] text-[9px] font-bold flex items-center justify-center tabular-nums">
              {badgeCount}
            </span>
          ) : null}
        </div>
        <span
          className={`mt-1 text-[10.5px] font-medium leading-none whitespace-nowrap ${
            isActive ? 'text-amber-400 font-semibold' : 'text-stone-400'
          }`}
        >
          {label}
        </span>
      </button>
    );
  };

  return (
    <nav
      aria-label="Asosiy navigatsiya"
      className="sticky bottom-0 z-30 w-full px-3 pt-2 pb-[max(0.65rem,env(safe-area-inset-bottom))] bg-gradient-to-t from-[#040303] via-[#040303]/95 to-transparent"
    >
      <div className="tapuz-dock relative grid grid-cols-5 items-center h-[62px] rounded-[28px] px-1.5">
        {renderNavItem('home', 'Bosh sahifa', Home)}
        {renderNavItem('tasks', 'Vazifalar', ClipboardCheck, pendingTasksCount)}

        {/* Center Elevated Glowing Lightning Medallion */}
        <div className="relative flex items-center justify-center h-full">
          <button
            type="button"
            onClick={onCenterTap}
            aria-label="Asosiy tanga sahifasi"
            className="absolute -top-[14px] flex items-center justify-center w-[68px] h-[68px] rounded-full cursor-pointer active:scale-95 transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
            style={{
              background:
                'radial-gradient(circle at 38% 30%, #2B1709 0%, #0D0704 68%, #060403 100%)',
              boxShadow:
                '0 0 0 2.5px rgba(255, 165, 38, 0.96), 0 0 24px rgba(255, 122, 0, 0.8), 0 0 42px rgba(255, 100, 0, 0.35), inset 0 0 14px rgba(255, 130, 0, 0.42)',
            }}
          >
            {/* Inner thin fiery ring */}
            <span
              className="pointer-events-none absolute rounded-full"
              style={{
                inset: 6,
                border: '1.25px solid rgba(255, 182, 66, 0.55)',
              }}
            />
            <svg width="32" height="32" viewBox="0 0 32 32" fill="none" aria-hidden="true">
              <defs>
                <linearGradient id="dockBolt" x1="8" y1="2" x2="24" y2="30" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#FFE47A" />
                  <stop offset="50%" stopColor="#FF9E18" />
                  <stop offset="100%" stopColor="#FF5900" />
                </linearGradient>
              </defs>
              <path
                d="M18.6 3.2L7.8 17.1H15.2L12.9 28.8L24.2 14.3H16.6L18.6 3.2Z"
                fill="#160B04"
                stroke="url(#dockBolt)"
                strokeWidth="2.3"
                strokeLinejoin="round"
                style={{ filter: 'drop-shadow(0 0 6px rgba(255,140,0,0.92))' }}
              />
            </svg>
          </button>
        </div>

        {renderNavItem('friends', "Do'stlar", Users)}
        {renderNavItem('profile', 'Profil', User)}
      </div>
    </nav>
  );
};
